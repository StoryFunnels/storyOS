import { guardedFetch } from '../common/net-guard';
import { CLICKUP_API_HOST } from '../connections/providers/clickup';
import { isRecord } from './clickup-types';
import type { CuComment, CuFieldDef, CuFolder, CuList, CuPerson, CuSpace, CuStatus, CuTask, CuTeam } from './clickup-types';

/**
 * Ticket #1504 - the ClickUp API (v2), read-only, and the ONLY code that ever holds the token.
 *
 * THE CREDENTIAL RULES
 *  - The token is sent to `api.clickup.com` and nowhere else: every URL is built here from that one host and the ids are shape-checked (an
 *    id typed by a person must not become a path or another host). A redirect answer is never followed (the guard runs with
 *    `followRedirects: false`), so the Authorization header cannot be carried to another address.
 *  - ClickUp wants the token bare in the Authorization header (no "Bearer").
 *  - Nothing the other side answered is put in an error: the reason is one of a fixed set of words and the HTTP status.
 *  - The token is not logged, not returned, and not part of any object this file hands out.
 *
 * THE RATE RULES (ClickUp's published limit: 100 requests a minute per token on the common plans, answered with 429 and `X-RateLimit-*`
 * headers, `X-RateLimit-Reset` being the Unix second the allowance returns): requests are at least `minIntervalMs` apart (650 ms, about 92 a
 * minute), and a 429 waits until the reset the answer names (never less than a second, never more than two minutes) and asks again, up to
 * `maxRateLimitWaits` times. Every request is COUNTED, a retried one included. Tasks are read 100 to a page; nothing is asked per task
 * except what ClickUp offers no list call for (a task's comments).
 */
export type ClickUpFailure = 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'http_error' | 'network' | 'bad_response' | 'call_limit' | 'bad_id';

export class ClickUpApiError extends Error {
  constructor(readonly failure: ClickUpFailure, message: string, readonly status?: number) {
    super(message);
    this.name = 'ClickUpApiError';
  }
}

export const CLICKUP_PAGE_SIZE = 100;
const NUMERIC_ID = /^\d{1,20}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,40}$/;

export const isClickUpNumericId = (id: string): boolean => NUMERIC_ID.test(id);
export const isClickUpTaskId = (id: string): boolean => TASK_ID.test(id);

export interface ClickUpClientOptions {
  token: string;
  /** Swappable in tests: the transport (the address guard still runs), the sleep and the clock. */
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Least time between two requests. Default 650 ms (about 92 a minute, under ClickUp's 100). */
  minIntervalMs?: number;
  /** The wait after a 429 when the answer names no reset. */
  rateLimitFallbackMs?: number;
  maxRateLimitWaits?: number;
  /** Stop BEFORE a request that would pass this many. */
  maxCalls?: number;
  /** Told after every request (the run keeps its running total). */
  onCall?: (counts: { calls: number; rate_limited: number }) => void;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 120_000;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

export class ClickUpClient {
  private calls = 0;
  private rateLimited = 0;
  private lastCallAt: number | undefined;
  private readonly token: string;
  private readonly opts: Required<Pick<ClickUpClientOptions, 'minIntervalMs' | 'rateLimitFallbackMs' | 'maxRateLimitWaits'>> & ClickUpClientOptions;

  constructor(options: ClickUpClientOptions) {
    this.token = options.token;
    this.opts = { minIntervalMs: 650, rateLimitFallbackMs: 60_000, maxRateLimitWaits: 6, ...options };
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

  /** How long to wait after a 429: until `X-RateLimit-Reset` (Unix seconds), else `Retry-After` (seconds), else the fallback. Clamped. */
  private waitFor(headers: Headers): number {
    const reset = Number(headers.get('x-ratelimit-reset'));
    const retry = Number(headers.get('retry-after'));
    let ms = this.opts.rateLimitFallbackMs;
    if (Number.isFinite(reset) && reset > 0) ms = reset * 1000 - this.now();
    else if (Number.isFinite(retry) && retry > 0) ms = retry * 1000;
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
  }

  /** One GET. */
  private async get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const url = new URL(`https://${CLICKUP_API_HOST}${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.append(k, v);
    if (url.host !== CLICKUP_API_HOST || url.protocol !== 'https:') throw new ClickUpApiError('bad_id', 'The request address is not a ClickUp address');

    for (let waits = 0; ; ) {
      if (this.opts.maxCalls !== undefined && this.calls >= this.opts.maxCalls) {
        throw new ClickUpApiError('call_limit', `Stopped at the limit of ${this.opts.maxCalls} ClickUp API calls for this import. Start it again to carry on from where it stopped.`);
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
          { method: 'GET', headers: { authorization: this.token, accept: 'application/json', 'user-agent': 'StoryOS-ClickUpImport/1' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
          { followRedirects: false, maxBodyBytes: 24 * 1024 * 1024 },
        );
      } catch {
        this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });
        throw new ClickUpApiError('network', 'ClickUp did not answer (the connection failed or timed out)');
      }
      this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });

      if (res.status === 429) {
        this.rateLimited++;
        if (waits >= this.opts.maxRateLimitWaits) throw new ClickUpApiError('rate_limited', 'ClickUp kept refusing requests for being too fast (HTTP 429)', 429);
        waits++;
        await this.sleep(this.waitFor(res.headers));
        this.lastCallAt = this.now();
        continue;
      }
      if (res.status === 401) throw new ClickUpApiError('unauthorized', 'ClickUp did not accept the token (HTTP 401). Replace it on the ClickUp connection page.', 401);
      if (res.status === 403) throw new ClickUpApiError('forbidden', 'The ClickUp token is not allowed to read this (HTTP 403). The person who made the token needs access to the space.', 403);
      if (res.status === 404) throw new ClickUpApiError('not_found', 'ClickUp has no such space, folder, list or task for this token (HTTP 404).', 404);
      if (res.status < 200 || res.status >= 300) throw new ClickUpApiError('http_error', `ClickUp answered with HTTP ${res.status}`, res.status);
      if (res.truncated) throw new ClickUpApiError('bad_response', 'ClickUp answered with more than the importer reads in one call');
      try {
        return JSON.parse(res.text);
      } catch {
        throw new ClickUpApiError('bad_response', 'ClickUp answered with something that is not JSON');
      }
    }
  }

  private numeric(id: string, what: string): string {
    if (!NUMERIC_ID.test(id)) throw new ClickUpApiError('bad_id', `That is not a ClickUp ${what} id`);
    return id;
  }

  private static list(raw: unknown): CuList | null {
    if (!isRecord(raw)) return null;
    const id = str(raw['id']);
    const name = str(raw['name']);
    if (!id || !name) return null;
    const statuses: CuStatus[] = (Array.isArray(raw['statuses']) ? raw['statuses'] : []).filter(isRecord).flatMap((s, i) => {
      const status = str(s['status']);
      return status ? [{ status, type: str(s['type']) ?? 'custom', orderindex: typeof s['orderindex'] === 'number' ? s['orderindex'] : i, ...(str(s['color']) ? { color: str(s['color'])! } : {}) }] : [];
    });
    const space = isRecord(raw['space']) && str(raw['space']['id']) ? { id: str(raw['space']['id'])!, ...(str(raw['space']['name']) ? { name: str(raw['space']['name'])! } : {}) } : undefined;
    const folder = isRecord(raw['folder']) && str(raw['folder']['id']) ? { id: str(raw['folder']['id'])!, ...(str(raw['folder']['name']) ? { name: str(raw['folder']['name'])! } : {}), ...(raw['folder']['hidden'] === true ? { hidden: true } : {}) } : undefined;
    return {
      id, name,
      task_count: typeof raw['task_count'] === 'number' ? raw['task_count'] : typeof raw['task_count'] === 'string' && /^\d+$/.test(raw['task_count']) ? Number(raw['task_count']) : null,
      statuses: statuses.sort((a, b) => a.orderindex - b.orderindex),
      ...(space ? { space } : {}), ...(folder ? { folder } : {}),
    };
  }

  /** `GET /team`: the Workspaces (ClickUp's "teams") the token can see. */
  async getTeams(): Promise<CuTeam[]> {
    const body = await this.get('/api/v2/team');
    if (!isRecord(body) || !Array.isArray(body['teams'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s list of workspaces was not in the shape the importer reads');
    return body['teams'].filter(isRecord).flatMap((t) => (str(t['id']) && str(t['name']) ? [{ id: str(t['id'])!, name: str(t['name'])! }] : []));
  }

  /** `GET /team/{id}/space`. */
  async getSpaces(teamId: string): Promise<CuSpace[]> {
    const body = await this.get(`/api/v2/team/${this.numeric(teamId, 'workspace')}/space`, { archived: 'false' });
    if (!isRecord(body) || !Array.isArray(body['spaces'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s list of spaces was not in the shape the importer reads');
    return body['spaces'].filter(isRecord).flatMap((s) => (str(s['id']) && str(s['name']) ? [{ id: str(s['id'])!, name: str(s['name'])! }] : []));
  }

  /** `GET /space/{id}`: one space (its name). */
  async getSpace(spaceId: string): Promise<CuSpace> {
    const body = await this.get(`/api/v2/space/${this.numeric(spaceId, 'space')}`);
    if (!isRecord(body) || !str(body['id']) || !str(body['name'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s space was not in the shape the importer reads');
    return { id: str(body['id'])!, name: str(body['name'])! };
  }

  /** `GET /space/{id}/folder`: the folders of a space, each with its lists (and their statuses and task counts). */
  async getFolders(spaceId: string): Promise<CuFolder[]> {
    const body = await this.get(`/api/v2/space/${this.numeric(spaceId, 'space')}/folder`, { archived: 'false' });
    if (!isRecord(body) || !Array.isArray(body['folders'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s list of folders was not in the shape the importer reads');
    return body['folders'].filter(isRecord).flatMap((f) => (str(f['id']) && str(f['name']) ? [{ id: str(f['id'])!, name: str(f['name'])!, lists: (Array.isArray(f['lists']) ? f['lists'] : []).map(ClickUpClient.list).filter((l): l is CuList => l !== null) }] : []));
  }

  /** `GET /folder/{id}`: one folder with its lists. */
  async getFolder(folderId: string): Promise<CuFolder & { spaceId: string | null }> {
    const body = await this.get(`/api/v2/folder/${this.numeric(folderId, 'folder')}`);
    if (!isRecord(body) || !str(body['id']) || !str(body['name'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s folder was not in the shape the importer reads');
    return { id: str(body['id'])!, name: str(body['name'])!, lists: (Array.isArray(body['lists']) ? body['lists'] : []).map(ClickUpClient.list).filter((l): l is CuList => l !== null), spaceId: isRecord(body['space']) ? str(body['space']['id']) : null };
  }

  /** `GET /space/{id}/list`: the lists of a space that are in no folder. */
  async getFolderlessLists(spaceId: string): Promise<CuList[]> {
    const body = await this.get(`/api/v2/space/${this.numeric(spaceId, 'space')}/list`, { archived: 'false' });
    if (!isRecord(body) || !Array.isArray(body['lists'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s list of lists was not in the shape the importer reads');
    return body['lists'].map(ClickUpClient.list).filter((l): l is CuList => l !== null);
  }

  /** `GET /list/{id}`: one list, with the space and folder it sits in. */
  async getList(listId: string): Promise<CuList> {
    const body = await this.get(`/api/v2/list/${this.numeric(listId, 'list')}`);
    const list = ClickUpClient.list(body);
    if (!list) throw new ClickUpApiError('bad_response', 'ClickUp\'s list was not in the shape the importer reads');
    return list;
  }

  /** `GET /list/{id}/field`: the custom fields a list shows (workspace, space, folder and list level alike). */
  async getFields(listId: string): Promise<CuFieldDef[]> {
    const body = await this.get(`/api/v2/list/${this.numeric(listId, 'list')}/field`);
    if (!isRecord(body) || !Array.isArray(body['fields'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s custom fields were not in the shape the importer reads');
    return body['fields'].filter(isRecord).flatMap((f) => (str(f['id']) && str(f['name']) && str(f['type']) ? [{ id: str(f['id'])!, name: str(f['name'])!, type: str(f['type'])!, type_config: isRecord(f['type_config']) ? f['type_config'] : {} }] : []));
  }

  /**
   * `GET /list/{id}/task`: ONE page of up to 100 tasks, subtasks and closed tasks included, descriptions as markdown. `last` says there is no
   * page after this one: ClickUp's own `last_page` when it sends one, else a short page.
   */
  async getTasksPage(listId: string, page: number): Promise<{ tasks: CuTask[]; last: boolean }> {
    if (!Number.isInteger(page) || page < 0 || page > 100_000) throw new ClickUpApiError('bad_id', 'That is not a page number');
    const body = await this.get(`/api/v2/list/${this.numeric(listId, 'list')}/task`, {
      page: String(page), include_closed: 'true', subtasks: 'true', include_markdown_description: 'true', order_by: 'created', reverse: 'true',
    });
    if (!isRecord(body) || !Array.isArray(body['tasks'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s tasks were not in the shape the importer reads');
    const tasks = body['tasks'].filter(isRecord).filter((t): t is CuTask => str(t['id']) !== null && TASK_ID.test(str(t['id'])!) && typeof t['name'] === 'string').map((t) => ({ ...t, id: str(t['id'])! }) as CuTask);
    const last = typeof body['last_page'] === 'boolean' ? body['last_page'] : tasks.length < CLICKUP_PAGE_SIZE;
    return { tasks, last: last || tasks.length === 0 };
  }

  /** `GET /task/{id}/comment`: the comments of one task (the newest 25; ClickUp pages older ones by the date of the oldest seen). */
  async getComments(taskId: string): Promise<CuComment[]> {
    if (!TASK_ID.test(taskId)) throw new ClickUpApiError('bad_id', 'That is not a ClickUp task id');
    const out: CuComment[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 400; guard++) {
      const body = await this.get(`/api/v2/task/${taskId}/comment`, before ? { start: before } : {});
      if (!isRecord(body) || !Array.isArray(body['comments'])) throw new ClickUpApiError('bad_response', 'ClickUp\'s comments were not in the shape the importer reads');
      const rows = body['comments'].filter(isRecord);
      let oldest: string | undefined;
      for (const c of rows) {
        const id = str(c['id']);
        if (!id) continue;
        const text = typeof c['comment_text'] === 'string' ? c['comment_text'] : '';
        const u = isRecord(c['user']) ? c['user'] : null;
        const user: CuPerson | null = u ? { ...(u['id'] !== undefined ? { id: u['id'] as string | number } : {}), ...(typeof u['username'] === 'string' ? { username: u['username'] } : {}), ...(typeof u['email'] === 'string' ? { email: u['email'] } : {}) } : null;
        const date = str(c['date']);
        out.push({ id, text, user, date });
        if (date && (oldest === undefined || Number(date) < Number(oldest))) oldest = date;
      }
      // ClickUp answers 25 comments at most and the next page starts before the oldest one seen; a short page is the last.
      if (rows.length < 25 || !oldest || oldest === before) break;
      before = oldest;
    }
    return out;
  }
}
