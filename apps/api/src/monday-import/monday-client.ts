import { guardedFetch } from '../common/net-guard';
import { MONDAY_API_HOST, MONDAY_API_VERSION } from '../connections/providers/monday';
import { isRecord } from './monday-types';
import type { MdAsset, MdBoard, MdCell, MdColumn, MdGroup, MdItem, MdReply, MdUpdate, MdUser, MdWorkspaceRef } from './monday-types';

/**
 * Ticket #1506 - the monday.com GraphQL API, read-only, and the ONLY code that ever holds the token.
 *
 * THE CREDENTIAL RULES
 *  - The token is sent to `api.monday.com` and nowhere else: the URL is built here from that one host, and every id that goes into a query
 *    is shape-checked and passed as a GraphQL VARIABLE (an id typed by a person must not become query text or another host). A redirect
 *    answer is never followed (`followRedirects: false`), so the Authorization header cannot be carried to another address.
 *  - monday wants the personal token bare in the Authorization header, and the version in `API-Version` (required on every request).
 *  - Nothing the other side answered is put in an error: the reason is one of a fixed set of words, the HTTP status and (for a GraphQL error)
 *    the error CODE after it is checked to be a plain identifier.
 *  - The token is not logged, not returned, and not part of any object this file hands out.
 *
 * THE RATE RULES (developer.monday.com, Rate limits; every sentence below is from that page unless it says otherwise)
 *  - monday's limit is a COMPLEXITY BUDGET, not a request rate: a personal token has 10 million points a minute (1 million on a free, trial or
 *    NGO account) on a sliding window that resets 60 seconds after the first call, one query may cost at most 5 million, and a `complexity`
 *    field in a query answers with `query` (what it cost), `before` and `after` (what was left). Every query here asks for it.
 *  - On top of that there is a DAILY call limit that resets at midnight UTC (200 free; 1,000 standard; 10,000 pro; 25,000 enterprise), a
 *    per-minute call limit, a concurrency limit and an IP limit. Each rate-limit error carries `retry_in_seconds`; the page does not say
 *    where (this client looks in the error's `extensions`, on the error itself and at the top of the body) and the Retry-After header is
 *    honoured too. WHAT THE DOCS DO NOT SAY: whether a rate-limited answer is HTTP 429 or HTTP 200 with `errors`; this client handles both.
 *  - So a request is made only when the budget left (from the last answer) is more than the last query cost; if it is not, the client WAITS
 *    a minute for the window to reset instead of spending a failed call. A rate-limit answer is waited out for the time monday names (never
 *    less than a second, never more than two minutes) and asked again, up to `maxRateLimitWaits` times in a row. Every request is COUNTED,
 *    a retried one included. A daily-limit answer cannot be waited out in a run: the run stops, says so, and resumes when started again.
 *  - A query over the single-query limit (`REQUEST_MAX_COMPLEXITY_EXCEEDED`, `maxComplexityExceeded` on versions up to 2025-07) is raised as
 *    `too_complex` so the caller can ask for a smaller page.
 */
export type MondayFailure =
  | 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'daily_limit' | 'too_complex' | 'cursor_expired' | 'graphql_error'
  | 'http_error' | 'network' | 'bad_response' | 'call_limit' | 'bad_id';

export class MondayApiError extends Error {
  constructor(readonly failure: MondayFailure, message: string, readonly status?: number) {
    super(message);
    this.name = 'MondayApiError';
  }
}

const NUMERIC_ID = /^\d{1,20}$/;
export const isMondayNumericId = (id: string): boolean => NUMERIC_ID.test(id);

export interface MondayClientOptions {
  token: string;
  /** Swappable in tests: the transport (the address guard still runs), the sleep and the clock. */
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Least time between two requests. Default 120 ms. */
  minIntervalMs?: number;
  /** The wait after a rate-limit answer that names no time. */
  rateLimitFallbackMs?: number;
  /** How long to wait for the budget to come back when the last answer said it is nearly spent. */
  budgetWindowMs?: number;
  maxRateLimitWaits?: number;
  /** Stop BEFORE a request that would pass this many. */
  maxCalls?: number;
  /** Told after every request (the run keeps its running total). */
  onCall?: (counts: { calls: number; rate_limited: number; budget_pauses: number; complexity: number }) => void;
}

const REQUEST_TIMEOUT_MS = 60_000;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 120_000;
const SERVER_RETRIES = 3;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null);

/** The fields read from an item. One string so the page query, the subitem part and the allowlist test in the fake all agree. */
const CELL_FIELDS = 'id type text value ... on BoardRelationValue { linked_item_ids } ... on DependencyValue { linked_item_ids } ... on MirrorValue { display_value } ... on FormulaValue { display_value }';
const ASSET_FIELDS = 'id name public_url file_extension file_size';
const ITEM_CORE = `id name created_at updated_at group { id title } column_values { ${CELL_FIELDS} } assets { ${ASSET_FIELDS} }`;
const ITEM_FIELDS = (subitems: boolean) => (subitems ? `${ITEM_CORE} subitems { ${ITEM_CORE} }` : ITEM_CORE);
const COMPLEXITY = 'complexity { query before after }';
const USER_FIELDS = 'id name email';
const REPLY_FIELDS = `id text_body created_at creator { ${USER_FIELDS} }`;

export const MONDAY_QUERIES = {
  me: `query MondayMe { me { id name } ${COMPLEXITY} }`,
  boards: `query MondayBoards($limit: Int, $page: Int) { boards(limit: $limit, page: $page, state: active, order_by: created_at) { id name type items_count workspace { id name } } ${COMPLEXITY} }`,
  board: `query MondayBoard($ids: [ID!]) { boards(ids: $ids) { id name type items_count workspace { id name } groups { id title color } columns { id title type settings_str archived } } ${COMPLEXITY} }`,
  itemsFirst: (subitems: boolean) => `query MondayItemsFirst($board: [ID!], $limit: Int) { boards(ids: $board) { items_page(limit: $limit) { cursor items { ${ITEM_FIELDS(subitems)} } } } ${COMPLEXITY} }`,
  itemsNext: (subitems: boolean) => `query MondayItemsNext($cursor: String!, $limit: Int) { next_items_page(limit: $limit, cursor: $cursor) { cursor items { ${ITEM_FIELDS(subitems)} } } ${COMPLEXITY} }`,
  /** The light read the links step uses: only the relation columns and the ids of the subitems. */
  edgesFirst: `query MondayEdgesFirst($board: [ID!], $limit: Int, $columns: [String!]) { boards(ids: $board) { items_page(limit: $limit) { cursor items { id column_values(ids: $columns) { id type ... on BoardRelationValue { linked_item_ids } ... on DependencyValue { linked_item_ids } } subitems { id } } } } ${COMPLEXITY} }`,
  edgesNext: `query MondayEdgesNext($cursor: String!, $limit: Int, $columns: [String!]) { next_items_page(limit: $limit, cursor: $cursor) { cursor items { id column_values(ids: $columns) { id type ... on BoardRelationValue { linked_item_ids } ... on DependencyValue { linked_item_ids } } subitems { id } } } ${COMPLEXITY} }`,
  updates: `query MondayUpdates($ids: [ID!], $limit: Int, $page: Int) { items(ids: $ids) { id updates(limit: $limit, page: $page) { ${REPLY_FIELDS} replies { ${REPLY_FIELDS} } assets { ${ASSET_FIELDS} } } } ${COMPLEXITY} }`,
  users: `query MondayUsers($ids: [ID!]) { users(ids: $ids) { ${USER_FIELDS} } ${COMPLEXITY} }`,
  asset: `query MondayAsset($ids: [ID!]) { assets(ids: $ids) { id public_url } ${COMPLEXITY} }`,
} as const;

export const UPDATES_PER_PAGE = 100;
export const UPDATE_BATCH_ITEMS = 25;
export const USER_BATCH = 50;

interface Answer {
  data: Record<string, unknown>;
}

export class MondayClient {
  private calls = 0;
  private rateLimited = 0;
  private budgetPauses = 0;
  private complexity = 0;
  private lastCallAt: number | undefined;
  private lastAfter: number | undefined;
  private lastCost = 0;
  private readonly token: string;
  private readonly opts: Required<Pick<MondayClientOptions, 'minIntervalMs' | 'rateLimitFallbackMs' | 'budgetWindowMs' | 'maxRateLimitWaits'>> & MondayClientOptions;

  constructor(options: MondayClientOptions) {
    this.token = options.token;
    this.opts = { minIntervalMs: 120, rateLimitFallbackMs: 60_000, budgetWindowMs: 60_000, maxRateLimitWaits: 8, ...options };
  }

  get callCount(): number {
    return this.calls;
  }
  get rateLimitedCount(): number {
    return this.rateLimited;
  }
  get budgetPauseCount(): number {
    return this.budgetPauses;
  }
  /** The complexity points monday said the queries cost, summed. */
  get complexitySpent(): number {
    return this.complexity;
  }

  private sleep(ms: number): Promise<void> {
    return (this.opts.sleep ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms);
  }
  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
  private report(): void {
    this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited, budget_pauses: this.budgetPauses, complexity: this.complexity });
  }

  /** How long monday asked to wait: `retry_in_seconds` (where it is), else `Retry-After`, else the fallback. Clamped. */
  private waitFor(body: unknown, headers: Headers, errors: unknown[]): number {
    let seconds: number | null = null;
    const look = (o: unknown) => {
      if (seconds === null && isRecord(o)) seconds = num(o['retry_in_seconds']);
    };
    for (const e of errors) {
      look(e);
      if (isRecord(e)) look(e['extensions']);
    }
    look(body);
    if (isRecord(body)) look(body['extensions']);
    if (seconds === null) {
      const retry = Number(headers.get('retry-after'));
      if (Number.isFinite(retry) && retry > 0) seconds = retry;
    }
    const ms = seconds !== null ? seconds * 1000 : this.opts.rateLimitFallbackMs;
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
  }

  /** One GraphQL request, with the budget respected and rate-limit answers waited out. Returns `data`. */
  async query(query: string, variables: Record<string, unknown> = {}): Promise<Answer> {
    const url = new URL(`https://${MONDAY_API_HOST}/v2`);
    if (url.host !== MONDAY_API_HOST || url.protocol !== 'https:') throw new MondayApiError('bad_id', 'The request address is not a monday.com address');

    let waits = 0;
    let serverTries = 0;
    for (;;) {
      if (this.opts.maxCalls !== undefined && this.calls >= this.opts.maxCalls) {
        throw new MondayApiError('call_limit', `Stopped at the limit of ${this.opts.maxCalls} monday.com API calls for this import. Start it again to carry on from where it stopped.`);
      }
      // The last answer said the budget is nearly spent: let the window reset rather than spend a call that will be refused.
      if (this.lastAfter !== undefined && this.lastAfter < this.lastCost * 1.2) {
        this.budgetPauses++;
        this.lastAfter = undefined;
        this.report();
        await this.sleep(this.opts.budgetWindowMs);
        this.lastCallAt = undefined;
      }
      if (this.lastCallAt !== undefined) {
        const wait = this.lastCallAt + this.opts.minIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
      }
      this.lastCallAt = this.now();
      this.calls++;
      let res: Awaited<ReturnType<typeof guardedFetch>>;
      try {
        res = await guardedFetch(
          this.opts.transport,
          url.toString(),
          {
            method: 'POST',
            headers: { authorization: this.token, 'api-version': MONDAY_API_VERSION, 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'StoryOS-MondayImport/1' },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
          { followRedirects: false, maxBodyBytes: 32 * 1024 * 1024 },
        );
      } catch {
        this.report();
        if (serverTries++ < SERVER_RETRIES) { await this.sleep(2_000 * serverTries); continue; }
        throw new MondayApiError('network', 'monday.com did not answer (the connection failed or timed out)');
      }
      this.report();

      if (res.status >= 500 && res.status < 600 && serverTries++ < SERVER_RETRIES) { await this.sleep(2_000 * serverTries); continue; }
      let body: unknown;
      if (res.status !== 429) {
        if (res.status === 401) throw new MondayApiError('unauthorized', 'monday.com did not accept the token (HTTP 401). Replace it on the monday.com connection page.', 401);
        if (res.status === 403) throw new MondayApiError('forbidden', 'The monday.com token is not allowed to read this (HTTP 403).', 403);
        if (res.status === 400 && !res.text.trim().startsWith('{')) throw new MondayApiError('http_error', 'monday.com refused the request (HTTP 400), for example because the API version is not accepted', 400);
        if (res.status < 200 || (res.status >= 300 && res.status !== 400)) throw new MondayApiError('http_error', `monday.com answered with HTTP ${res.status}`, res.status);
        if (res.truncated) throw new MondayApiError('bad_response', 'monday.com answered with more than the importer reads in one call');
        try {
          body = JSON.parse(res.text);
        } catch {
          throw new MondayApiError('bad_response', 'monday.com answered with something that is not JSON');
        }
      } else {
        try { body = JSON.parse(res.text); } catch { body = null; }
      }

      const errors = isRecord(body) && Array.isArray(body['errors']) ? (body['errors'] as unknown[]) : [];
      const codes = errors.map((e) => (isRecord(e) && isRecord(e['extensions']) ? str(e['extensions']['code']) : null) ?? (isRecord(e) ? str(e['code']) : null) ?? '');
      const messages = errors.map((e) => (isRecord(e) ? (str(e['message']) ?? '') : ''));
      const has = (re: RegExp) => codes.some((c) => re.test(c)) || messages.some((m) => re.test(m));

      if (has(/DAILY_LIMIT_EXCEEDED|daily limit/i)) {
        throw new MondayApiError('daily_limit', 'monday.com\'s daily limit of API calls for this account is used up (it resets at midnight UTC, and depends on the monday.com plan). Start the import again after it resets to carry on from where it stopped.', 429);
      }
      if (has(/REQUEST_MAX_COMPLEXITY_EXCEEDED|maxComplexityExceeded/i)) throw new MondayApiError('too_complex', 'monday.com refused one query as too large');
      const limited = res.status === 429 || has(/COMPLEXITY_BUDGET_EXHAUSTED|ComplexityException|RateLimitExceeded|rate limit|minute limit|IP_RATE_LIMIT_EXCEEDED|maxConcurrencyExceeded|concurrency limit/i);
      if (limited) {
        this.rateLimited++;
        this.lastAfter = undefined;
        this.report();
        if (waits >= this.opts.maxRateLimitWaits) throw new MondayApiError('rate_limited', 'monday.com kept refusing requests for being too fast or too costly', res.status === 429 ? 429 : 200);
        waits++;
        await this.sleep(this.waitFor(body, res.headers, errors));
        this.lastCallAt = this.now();
        continue;
      }
      if (errors.length > 0) {
        if (has(/cursor/i)) throw new MondayApiError('cursor_expired', 'monday.com no longer accepts the page cursor');
        if (has(/ResourceNotFound|not found/i)) throw new MondayApiError('not_found', 'monday.com has no such board or item for this token.');
        if (has(/UserUnauthorized|unauthorized|not authorized|permission/i)) throw new MondayApiError('forbidden', 'The monday.com token is not allowed to read this.', 403);
        const code = codes.find((c) => /^[A-Za-z_][A-Za-z0-9_]{0,59}$/.test(c));
        throw new MondayApiError('graphql_error', `monday.com refused the query${code ? ` (${code})` : ''}`);
      }
      if (!isRecord(body) || !isRecord(body['data'])) throw new MondayApiError('bad_response', 'monday.com\'s answer was not in the shape the importer reads');
      const cx = body['data']['complexity'];
      if (isRecord(cx)) {
        const cost = num(cx['query']);
        const after = num(cx['after']);
        if (cost !== null) { this.lastCost = cost; this.complexity += cost; }
        this.lastAfter = after ?? undefined;
      }
      return { data: body['data'] };
    }
  }

  private checkIds(ids: string[], what: string): string[] {
    for (const id of ids) if (!NUMERIC_ID.test(id)) throw new MondayApiError('bad_id', `That is not a monday.com ${what} id`);
    return ids;
  }

  // ───── parsers (loose on purpose) ─────

  private static workspace(raw: unknown): MdWorkspaceRef {
    if (isRecord(raw) && str(raw['id']) && str(raw['name'])) return { id: str(raw['id'])!, name: str(raw['name'])! };
    return { id: 'main', name: 'Main workspace' };
  }

  private static json(raw: unknown): unknown {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  private static cell(raw: Record<string, unknown>): MdCell | null {
    const id = str(raw['id']);
    if (!id) return null;
    const linked = Array.isArray(raw['linked_item_ids']) ? (raw['linked_item_ids'] as unknown[]).map(str).filter((s): s is string => s !== null) : undefined;
    return {
      id, type: str(raw['type']) ?? 'unknown', text: typeof raw['text'] === 'string' ? raw['text'] : null, value: MondayClient.json(raw['value']),
      ...(linked ? { linked_item_ids: linked } : {}),
      ...(typeof raw['display_value'] === 'string' || raw['display_value'] === null ? { display_value: raw['display_value'] as string | null } : {}),
    };
  }

  private static asset(raw: unknown): MdAsset | null {
    if (!isRecord(raw) || !str(raw['id'])) return null;
    return { id: str(raw['id'])!, name: str(raw['name']) ?? 'file', public_url: typeof raw['public_url'] === 'string' ? raw['public_url'] : null, file_extension: str(raw['file_extension']), file_size: num(raw['file_size']) };
  }

  private static user(raw: unknown): MdUser | null {
    if (!isRecord(raw) || !str(raw['id'])) return null;
    return { id: str(raw['id'])!, name: str(raw['name']) ?? 'Unknown', email: typeof raw['email'] === 'string' && raw['email'].trim() ? raw['email'].trim() : null };
  }

  private static item(raw: unknown): MdItem | null {
    if (!isRecord(raw) || !str(raw['id'])) return null;
    const g = raw['group'];
    return {
      id: str(raw['id'])!,
      name: typeof raw['name'] === 'string' ? raw['name'] : '',
      created_at: str(raw['created_at']),
      updated_at: str(raw['updated_at']),
      group: isRecord(g) && str(g['id']) ? { id: str(g['id'])!, title: str(g['title']) ?? str(g['id'])! } : null,
      cells: (Array.isArray(raw['column_values']) ? raw['column_values'] : []).filter(isRecord).map(MondayClient.cell).filter((c): c is MdCell => c !== null),
      assets: (Array.isArray(raw['assets']) ? raw['assets'] : []).map(MondayClient.asset).filter((a): a is MdAsset => a !== null),
      subitems: (Array.isArray(raw['subitems']) ? raw['subitems'] : []).map(MondayClient.item).filter((i): i is MdItem => i !== null),
    };
  }

  private static reply(raw: unknown): MdReply | null {
    if (!isRecord(raw) || !str(raw['id'])) return null;
    return { id: str(raw['id'])!, text: typeof raw['text_body'] === 'string' ? raw['text_body'] : '', created_at: str(raw['created_at']), creator: MondayClient.user(raw['creator']) };
  }

  private static board(raw: unknown): MdBoard | null {
    if (!isRecord(raw) || !str(raw['id']) || typeof raw['name'] !== 'string') return null;
    const groups: MdGroup[] = (Array.isArray(raw['groups']) ? raw['groups'] : []).filter(isRecord).flatMap((g) => (str(g['id']) ? [{ id: str(g['id'])!, title: str(g['title']) ?? str(g['id'])!, ...(str(g['color']) ? { color: str(g['color'])! } : {}) }] : []));
    const columns: MdColumn[] = (Array.isArray(raw['columns']) ? raw['columns'] : []).filter(isRecord).flatMap((c) => {
      const id = str(c['id']);
      if (!id) return [];
      const settings = MondayClient.json(c['settings_str']);
      return [{ id, title: str(c['title']) ?? id, type: str(c['type']) ?? 'unknown', settings: isRecord(settings) ? settings : {}, archived: c['archived'] === true }];
    });
    return { id: str(raw['id'])!, name: raw['name'], type: str(raw['type']) ?? 'board', workspace: MondayClient.workspace(raw['workspace']), items_count: num(raw['items_count']), groups, columns };
  }

  // ───── the calls ─────

  /** `me`: proves the token works (one call). */
  async me(): Promise<void> {
    await this.query(MONDAY_QUERIES.me);
  }

  /** ONE page of the account's boards (names and counts, no columns). Documents and the hidden subitem boards are left out. */
  async boardsPage(page: number, limit = 100): Promise<{ boards: Array<Pick<MdBoard, 'id' | 'name' | 'workspace' | 'items_count'>>; last: boolean }> {
    if (!Number.isInteger(page) || page < 1 || page > 10_000) throw new MondayApiError('bad_id', 'That is not a page number');
    const { data } = await this.query(MONDAY_QUERIES.boards, { limit, page });
    if (!Array.isArray(data['boards'])) throw new MondayApiError('bad_response', 'monday.com\'s list of boards was not in the shape the importer reads');
    const all = data['boards'];
    const boards = all.map(MondayClient.board).filter((b): b is MdBoard => b !== null && b.type === 'board').map(({ id, name, workspace, items_count }) => ({ id, name, workspace, items_count }));
    return { boards, last: all.length < limit };
  }

  /** The boards by id, with their groups and columns. */
  async getBoards(ids: string[]): Promise<MdBoard[]> {
    this.checkIds(ids, 'board');
    const { data } = await this.query(MONDAY_QUERIES.board, { ids });
    if (!Array.isArray(data['boards'])) throw new MondayApiError('bad_response', 'monday.com\'s boards were not in the shape the importer reads');
    return data['boards'].map(MondayClient.board).filter((b): b is MdBoard => b !== null);
  }

  /**
   * ONE page of a board's items (subitems inside each item when asked for): the first page when `cursor` is null, else the page `cursor`
   * names. `cursor` in the answer is null on the last page. Archived and deleted items are not returned by monday unless asked for.
   */
  async itemsPage(boardId: string, cursor: string | null, limit: number, subitems: boolean): Promise<{ items: MdItem[]; cursor: string | null; cost: number }> {
    this.checkIds([boardId], 'board');
    const before = this.complexity;
    const { data } = cursor === null
      ? await this.query(MONDAY_QUERIES.itemsFirst(subitems), { board: [boardId], limit })
      : await this.query(MONDAY_QUERIES.itemsNext(subitems), { cursor, limit });
    const page = cursor === null ? (Array.isArray(data['boards']) && isRecord(data['boards'][0]) ? data['boards'][0]['items_page'] : null) : data['next_items_page'];
    if (!isRecord(page) || !Array.isArray(page['items'])) throw new MondayApiError('bad_response', 'monday.com\'s items were not in the shape the importer reads');
    const items = page['items'].map(MondayClient.item).filter((i): i is MdItem => i !== null);
    const next = typeof page['cursor'] === 'string' && page['cursor'] !== '' ? page['cursor'] : null;
    return { items, cursor: items.length === 0 ? null : next, cost: this.complexity - before };
  }

  /** Like `itemsPage` but only the relation columns named and the subitem ids (the links step). */
  async edgesPage(boardId: string, cursor: string | null, limit: number, columnIds: string[]): Promise<{ items: MdItem[]; cursor: string | null }> {
    this.checkIds([boardId], 'board');
    const { data } = cursor === null
      ? await this.query(MONDAY_QUERIES.edgesFirst, { board: [boardId], limit, columns: columnIds })
      : await this.query(MONDAY_QUERIES.edgesNext, { cursor, limit, columns: columnIds });
    const page = cursor === null ? (Array.isArray(data['boards']) && isRecord(data['boards'][0]) ? data['boards'][0]['items_page'] : null) : data['next_items_page'];
    if (!isRecord(page) || !Array.isArray(page['items'])) throw new MondayApiError('bad_response', 'monday.com\'s items were not in the shape the importer reads');
    const items = page['items'].map(MondayClient.item).filter((i): i is MdItem => i !== null);
    const next = typeof page['cursor'] === 'string' && page['cursor'] !== '' ? page['cursor'] : null;
    return { items, cursor: items.length === 0 ? null : next };
  }

  /** The updates of up to 25 items, one page of up to 100 updates each (replies nested). `more` names the items that may hold another page. */
  async updatesPage(itemIds: string[], page: number): Promise<{ byItem: Map<string, MdUpdate[]>; more: string[] }> {
    this.checkIds(itemIds, 'item');
    const { data } = await this.query(MONDAY_QUERIES.updates, { ids: itemIds, limit: UPDATES_PER_PAGE, page });
    if (!Array.isArray(data['items'])) throw new MondayApiError('bad_response', 'monday.com\'s updates were not in the shape the importer reads');
    const byItem = new Map<string, MdUpdate[]>();
    const more: string[] = [];
    for (const it of data['items'].filter(isRecord)) {
      const id = str(it['id']);
      if (!id) continue;
      const rows = (Array.isArray(it['updates']) ? it['updates'] : []).filter(isRecord);
      const updates: MdUpdate[] = [];
      for (const u of rows) {
        const base = MondayClient.reply(u);
        if (!base) continue;
        updates.push({
          ...base,
          replies: (Array.isArray(u['replies']) ? u['replies'] : []).map(MondayClient.reply).filter((r): r is MdReply => r !== null),
          assets: (Array.isArray(u['assets']) ? u['assets'] : []).map(MondayClient.asset).filter((a): a is MdAsset => a !== null),
        });
      }
      byItem.set(id, updates);
      if (rows.length >= UPDATES_PER_PAGE) more.push(id);
    }
    return { byItem, more };
  }

  /** The users by id (name and email), for matching people to members. */
  async getUsers(ids: string[]): Promise<MdUser[]> {
    this.checkIds(ids, 'user');
    const { data } = await this.query(MONDAY_QUERIES.users, { ids });
    if (!Array.isArray(data['users'])) throw new MondayApiError('bad_response', 'monday.com\'s users were not in the shape the importer reads');
    return data['users'].map(MondayClient.user).filter((u): u is MdUser => u !== null);
  }

  /** A fresh `public_url` for one asset (the one read earlier has expired). null when monday no longer has it. */
  async freshAssetUrl(assetId: string): Promise<string | null> {
    this.checkIds([assetId], 'asset');
    const { data } = await this.query(MONDAY_QUERIES.asset, { ids: [assetId] });
    const a = Array.isArray(data['assets']) ? data['assets'].map(MondayClient.asset).find((x) => x?.id === assetId) : null;
    return a?.public_url ?? null;
  }
}
