import { guardedFetch } from '../common/net-guard';
import { NOTION_API_HOST, NOTION_VERSION } from '../connections/providers/notion';
import { isRecord } from './notion-types';
import type { Json, NtBlock, NtDatabase, NtPage, NtPropertySchema, NtSearchHit } from './notion-types';

/**
 * Ticket #258 - the Notion API, read-only, and the ONLY code that ever holds the token.
 *
 * THE CREDENTIAL RULES
 *  - The token is sent to `api.notion.com` and nowhere else: every URL is built here from that one host and the ids are shape-checked (an id
 *    typed by a person must not become a path or another host). A redirect answer is never followed (`followRedirects: false`), so the
 *    Authorization header cannot be carried to another address. Nothing here ever reads a file: files are fetched by `remote-file-fetch` under
 *    `notion-files.ts`, which has no credential at all.
 *  - Nothing the other side answered is put in an error: the reason is one of a fixed set of words and the HTTP status.
 *  - The token is not logged, not returned, and not part of any object this file hands out.
 *
 * THE RATE RULES (Notion's published limit: an average of three requests per second per integration, bursts allowed). Here: one request at
 * least `minIntervalMs` (350 ms, a little under three a second) after the last, and after a 429 the call waits as long as `Retry-After`
 * says (seconds; 2 s when it says nothing) and asks again, up to `maxRateLimitWaits` times. Every request is COUNTED, a retried one
 * included, and the report says how many this run spent. A page of up to 100 results is one call, never a call per row.
 */
export type NotionFailure = 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'http_error' | 'network' | 'bad_response' | 'call_limit' | 'bad_id';

export class NotionApiError extends Error {
  constructor(readonly failure: NotionFailure, message: string, readonly status?: number) {
    super(message);
    this.name = 'NotionApiError';
  }
}

export const NOTION_PAGE_SIZE = 100;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CURSOR = /^[A-Za-z0-9_./~=+:-]{1,300}$/;

/** A Notion id in the form the API answers with (dashed, lowercase), or null when the text is not one. Accepts the 32-character form of a page address. */
export function normalizeNotionId(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (ID.test(s)) return s;
  const bare = /^[0-9a-f]{32}$/.test(s) ? s : null;
  return bare ? `${bare.slice(0, 8)}-${bare.slice(8, 12)}-${bare.slice(12, 16)}-${bare.slice(16, 20)}-${bare.slice(20)}` : null;
}

export interface NotionClientOptions {
  token: string;
  /** Swappable in tests: the transport (the address guard still runs), the sleep and the clock. */
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Least time between two requests. Default 350 ms (under Notion's three a second). */
  minIntervalMs?: number;
  /** The wait after a 429 that carries no `Retry-After`. */
  rateLimitWaitMs?: number;
  maxRateLimitWaits?: number;
  /** Stop BEFORE a request that would pass this many (the person's own ceiling). */
  maxCalls?: number;
  /** Told after every request (the run keeps its running total). */
  onCall?: (counts: { calls: number; rate_limited: number }) => void;
}

const REQUEST_TIMEOUT_MS = 30_000;

const plain = (rich: unknown): string => (Array.isArray(rich) ? rich.filter(isRecord).map((r) => (typeof r['plain_text'] === 'string' ? r['plain_text'] : '')).join('') : '');
const parentOf = (v: unknown): { type: string; id: string | null } => {
  const p = isRecord(v) ? v : {};
  const type = typeof p['type'] === 'string' ? p['type'] : 'unknown';
  const id = typeof p[type] === 'string' ? (p[type] as string) : null;
  return { type, id };
};

export function toDatabase(raw: unknown): NtDatabase | null {
  if (!isRecord(raw) || typeof raw['id'] !== 'string' || !isRecord(raw['properties'])) return null;
  const properties: Record<string, NtPropertySchema> = {};
  for (const [name, p] of Object.entries(raw['properties'])) {
    if (!isRecord(p) || typeof p['id'] !== 'string' || typeof p['type'] !== 'string') continue;
    properties[name] = { id: p['id'], name: typeof p['name'] === 'string' ? p['name'] : name, type: p['type'], config: isRecord(p[p['type']]) ? (p[p['type']] as Json) : {} };
  }
  return {
    id: raw['id'], title: plain(raw['title']).trim() || 'Untitled', properties, archived: raw['archived'] === true || raw['in_trash'] === true,
    parent: parentOf(raw['parent']), ...(typeof raw['url'] === 'string' ? { url: raw['url'] } : {}),
  };
}

export function toPage(raw: unknown): NtPage | null {
  if (!isRecord(raw) || typeof raw['id'] !== 'string' || !isRecord(raw['properties'])) return null;
  const properties: Record<string, Json> = {};
  let title = '';
  for (const [name, p] of Object.entries(raw['properties'])) {
    if (!isRecord(p)) continue;
    properties[name] = p;
    if (p['type'] === 'title') title = plain(p['title']).trim();
  }
  return {
    id: raw['id'], title: title || 'Untitled', ...(title ? {} : { untitled: true as const }), archived: raw['archived'] === true || raw['in_trash'] === true, parent: parentOf(raw['parent']), properties,
    ...(typeof raw['created_time'] === 'string' ? { created_time: raw['created_time'] } : {}),
    ...(typeof raw['last_edited_time'] === 'string' ? { last_edited_time: raw['last_edited_time'] } : {}),
    ...(typeof raw['url'] === 'string' ? { url: raw['url'] } : {}),
  };
}

export function toBlock(raw: unknown): NtBlock | null {
  if (!isRecord(raw) || typeof raw['id'] !== 'string' || typeof raw['type'] !== 'string') return null;
  const type = raw['type'];
  return {
    id: raw['id'], type, has_children: raw['has_children'] === true, archived: raw['archived'] === true || raw['in_trash'] === true,
    ...(typeof raw['last_edited_time'] === 'string' ? { last_edited_time: raw['last_edited_time'] } : {}),
    data: isRecord(raw[type]) ? (raw[type] as Json) : {}, children: [],
  };
}

export class NotionClient {
  private calls = 0;
  private rateLimited = 0;
  private lastCallAt: number | undefined;
  private readonly token: string;
  private readonly opts: Required<Pick<NotionClientOptions, 'minIntervalMs' | 'rateLimitWaitMs' | 'maxRateLimitWaits'>> & NotionClientOptions;

  constructor(options: NotionClientOptions) {
    this.token = options.token;
    this.opts = { minIntervalMs: 350, rateLimitWaitMs: 2000, maxRateLimitWaits: 6, ...options };
  }

  get callCount(): number {
    return this.calls;
  }
  get rateLimitedCount(): number {
    return this.rateLimited;
  }

  private sleep(ms: number): Promise<void> {
    return (this.opts.sleep ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms);
  }
  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** One request. The path is built from fixed pieces and checked ids, so the host cannot change. */
  private async request(method: 'GET' | 'POST', path: string, query: Record<string, string> = {}, body?: Json): Promise<unknown> {
    const url = new URL(`https://${NOTION_API_HOST}${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.append(k, v);
    if (url.host !== NOTION_API_HOST || url.protocol !== 'https:') throw new NotionApiError('bad_id', 'The request address is not a Notion address');

    for (let waits = 0; ; ) {
      if (this.opts.maxCalls !== undefined && this.calls >= this.opts.maxCalls) {
        throw new NotionApiError('call_limit', `Stopped at the limit of ${this.opts.maxCalls} Notion API calls for this import. Start it again to carry on from where it stopped.`);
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
            method,
            headers: { authorization: `Bearer ${this.token}`, 'notion-version': NOTION_VERSION, accept: 'application/json', 'user-agent': 'StoryOS-NotionImport/1', ...(body ? { 'content-type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
          { followRedirects: false, maxBodyBytes: 24 * 1024 * 1024 },
        );
      } catch {
        this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });
        throw new NotionApiError('network', 'Notion did not answer (the connection failed or timed out)');
      }
      this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });

      if (res.status === 429) {
        this.rateLimited++;
        if (waits >= this.opts.maxRateLimitWaits) throw new NotionApiError('rate_limited', 'Notion kept refusing requests for being too fast (HTTP 429)', 429);
        waits++;
        const asked = Number(res.headers.get('retry-after'));
        await this.sleep(Number.isFinite(asked) && asked > 0 ? Math.min(asked, 120) * 1000 : this.opts.rateLimitWaitMs);
        this.lastCallAt = this.now();
        continue;
      }
      if (res.status === 401) throw new NotionApiError('unauthorized', 'Notion did not accept the token (HTTP 401). Replace it on the Notion connection page.', 401);
      if (res.status === 403) throw new NotionApiError('forbidden', 'The Notion integration is missing a capability (HTTP 403). It needs "Read content" and, to match people, "Read user information including email addresses".', 403);
      if (res.status === 404) throw new NotionApiError('not_found', 'Notion has no such page or database for this integration (HTTP 404). Share it with the integration: open it in Notion, then Connections, then add the integration.', 404);
      if (res.status < 200 || res.status >= 300) throw new NotionApiError('http_error', `Notion answered with HTTP ${res.status}`, res.status);
      if (res.truncated) throw new NotionApiError('bad_response', 'Notion answered with more than the importer reads in one call');
      try {
        return JSON.parse(res.text);
      } catch {
        throw new NotionApiError('bad_response', 'Notion answered with something that is not JSON');
      }
    }
  }

  private id(raw: string): string {
    const id = normalizeNotionId(raw);
    if (!id) throw new NotionApiError('bad_id', 'That is not a Notion id');
    return id;
  }
  private cursor(c: string | undefined): Record<string, string> {
    if (c === undefined) return {};
    if (!CURSOR.test(c)) throw new NotionApiError('bad_id', 'That is not a Notion page cursor');
    return { start_cursor: c };
  }
  private list(body: unknown, what: string): { results: unknown[]; next?: string } {
    if (!isRecord(body) || !Array.isArray(body['results'])) throw new NotionApiError('bad_response', `Notion's ${what} was not in the shape the importer reads`);
    const next = body['has_more'] === true && typeof body['next_cursor'] === 'string' && CURSOR.test(body['next_cursor']) ? body['next_cursor'] : undefined;
    return { results: body['results'], ...(next ? { next } : {}) };
  }

  /** `GET /v1/users/me`: the one cheap call that says the token works. */
  async whoami(): Promise<void> {
    await this.request('GET', '/v1/users/me');
  }

  /** `POST /v1/search` for one kind: ONE page of up to 100 hits (the pages and databases shared with the integration). */
  async search(kind: 'database' | 'page', cursor?: string): Promise<{ hits: NtSearchHit[]; next?: string }> {
    const body: Json = { filter: { property: 'object', value: kind }, page_size: NOTION_PAGE_SIZE, ...(cursor !== undefined ? this.cursor(cursor) : {}) };
    const { results, next } = this.list(await this.request('POST', '/v1/search', {}, body), 'search results');
    const hits: NtSearchHit[] = [];
    for (const r of results) {
      if (!isRecord(r) || typeof r['id'] !== 'string') continue;
      const db = kind === 'database' ? toDatabase(r) : null;
      const page = kind === 'page' ? toPage(r) : null;
      const found = db ?? page;
      if (found) hits.push({ object: kind, id: found.id, title: found.title, parent: found.parent, archived: found.archived });
    }
    return { hits, ...(next ? { next } : {}) };
  }

  async searchAll(kind: 'database' | 'page'): Promise<NtSearchHit[]> {
    const out: NtSearchHit[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.search(kind, cursor);
      out.push(...page.hits);
      cursor = page.next;
    } while (cursor);
    return out;
  }

  /** `GET /v1/databases/{id}`: the schema, in ONE call. */
  async getDatabase(id: string): Promise<NtDatabase> {
    const db = toDatabase(await this.request('GET', `/v1/databases/${this.id(id)}`));
    if (!db) throw new NotionApiError('bad_response', 'Notion\'s database was not in the shape the importer reads');
    return db;
  }

  /** `POST /v1/databases/{id}/query`: ONE page of up to 100 rows, with the cursor Notion gave for the next page. */
  async queryDatabase(id: string, cursor?: string): Promise<{ pages: NtPage[]; next?: string }> {
    const { results, next } = this.list(await this.request('POST', `/v1/databases/${this.id(id)}/query`, {}, { page_size: NOTION_PAGE_SIZE, ...this.cursor(cursor) }), 'rows');
    return { pages: results.map(toPage).filter((p): p is NtPage => p !== null), ...(next ? { next } : {}) };
  }

  /** `GET /v1/pages/{id}`. */
  async getPage(id: string): Promise<NtPage> {
    const page = toPage(await this.request('GET', `/v1/pages/${this.id(id)}`));
    if (!page) throw new NotionApiError('bad_response', 'Notion\'s page was not in the shape the importer reads');
    return page;
  }

  /** `GET /v1/blocks/{id}/children`: ONE page of up to 100 blocks (a page is a block; its content is its children). */
  async children(blockId: string, cursor?: string): Promise<{ blocks: NtBlock[]; next?: string }> {
    const { results, next } = this.list(await this.request('GET', `/v1/blocks/${this.id(blockId)}/children`, { page_size: String(NOTION_PAGE_SIZE), ...this.cursor(cursor) }), 'blocks');
    return { blocks: results.map(toBlock).filter((b): b is NtBlock => b !== null), ...(next ? { next } : {}) };
  }

  /** Every child of one block, in order (one call per 100). */
  async allChildren(blockId: string): Promise<NtBlock[]> {
    const out: NtBlock[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.children(blockId, cursor);
      out.push(...page.blocks);
      cursor = page.next;
    } while (cursor);
    return out;
  }

  /**
   * `GET /v1/pages/{page}/properties/{property}`: the WHOLE value of one property. A row carries at most 25 relation links inline
   * (`has_more: true` says there are more), so a long relation is read here, 100 a call. Returns the target page ids.
   */
  async relationIds(pageId: string, propertyId: string): Promise<string[]> {
    if (!/^[A-Za-z0-9%:_~=+-]{1,100}$/.test(propertyId)) throw new NotionApiError('bad_id', 'That is not a Notion property id');
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const body = await this.request('GET', `/v1/pages/${this.id(pageId)}/properties/${propertyId}`, { page_size: String(NOTION_PAGE_SIZE), ...this.cursor(cursor) });
      const { results, next } = this.list(body, 'property items');
      for (const r of results) if (isRecord(r) && isRecord(r['relation']) && typeof r['relation']['id'] === 'string') out.push(r['relation']['id']);
      cursor = next;
    } while (cursor);
    return out;
  }
}
