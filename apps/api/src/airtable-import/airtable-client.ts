import { guardedFetch } from '../common/net-guard';
import { AIRTABLE_API_HOST } from '../connections/providers/airtable';
import { isRecord } from './airtable-types';
import type { AtBase, AtRecord, AtTable } from './airtable-types';

/**
 * Ticket #548 - the Airtable Web API, read-only, and the ONLY code that ever holds the token.
 *
 * THE CREDENTIAL RULES
 *  - The token is sent to `api.airtable.com` and nowhere else: every URL is built here from that one host and the ids are shape-checked
 *    (an id typed by a person must not become a path or another host). A redirect answer is never followed (the guard runs with
 *    `followRedirects: false`), so the Authorization header cannot be carried to another address.
 *  - Nothing the other side answered is put in an error: the reason is one of a fixed set of words and the HTTP status.
 *  - The token is not logged, not returned, and not part of any object this file hands out (`describe()` names the host and the counts only).
 *
 * THE RATE RULES (from Airtable's published limits): 5 requests per second per base (here: at most 4, one every 250 ms, counted per base so
 * two bases do not slow each other), and after a 429 the base answers nothing for 30 seconds, so a 429 waits 30 s and asks again (up to
 * `maxRateLimitWaits` times). Every request is COUNTED, a retried one included, because the free plan allows 1,000 calls per month per
 * workspace and the report says how many this run spent. Schema once, one call per 100 records, never a call per record.
 */
export type AirtableFailure = 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'http_error' | 'network' | 'bad_response' | 'call_limit' | 'bad_id';

export class AirtableApiError extends Error {
  constructor(readonly failure: AirtableFailure, message: string, readonly status?: number) {
    super(message);
    this.name = 'AirtableApiError';
  }
}

export const AIRTABLE_PAGE_SIZE = 100;
const BASE_ID = /^app[A-Za-z0-9]{8,24}$/;
const TABLE_ID = /^tbl[A-Za-z0-9]{8,24}$/;
const FIELD_ID = /^fld[A-Za-z0-9]{8,24}$/;
const OFFSET = /^[A-Za-z0-9_./~=+-]{1,200}$/;

export const isAirtableBaseId = (id: string): boolean => BASE_ID.test(id);

export interface AirtableClientOptions {
  token: string;
  /** Swappable in tests: the transport (the address guard still runs), the sleep and the clock. */
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Least time between two requests to one base. Default 250 ms (4 a second, under Airtable's 5). */
  minIntervalMs?: number;
  /** The wait after a 429. Airtable's documented block is 30 seconds. */
  rateLimitWaitMs?: number;
  maxRateLimitWaits?: number;
  /** Stop BEFORE a request that would pass this many (the person's own limit; the free plan has 1,000 a month). */
  maxCalls?: number;
  /** Told after every request (the run keeps its running total). */
  onCall?: (counts: { calls: number; rate_limited: number }) => void;
}

const REQUEST_TIMEOUT_MS = 30_000;

export class AirtableClient {
  private calls = 0;
  private rateLimited = 0;
  private readonly lastCallAt = new Map<string, number>();
  private readonly token: string;
  private readonly opts: Required<Pick<AirtableClientOptions, 'minIntervalMs' | 'rateLimitWaitMs' | 'maxRateLimitWaits'>> & AirtableClientOptions;

  constructor(options: AirtableClientOptions) {
    this.token = options.token;
    this.opts = { minIntervalMs: 250, rateLimitWaitMs: 30_000, maxRateLimitWaits: 6, ...options };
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

  /** One GET. `scope` is the base the throttle is counted against ('' for the account-level calls). */
  private async get(path: string, query: Record<string, string | string[]> = {}, scope = ''): Promise<unknown> {
    const url = new URL(`https://${AIRTABLE_API_HOST}${path}`);
    for (const [k, v] of Object.entries(query)) for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, item);
    if (url.host !== AIRTABLE_API_HOST || url.protocol !== 'https:') throw new AirtableApiError('bad_id', 'The request address is not an Airtable address');

    for (let waits = 0; ; ) {
      if (this.opts.maxCalls !== undefined && this.calls >= this.opts.maxCalls) {
        throw new AirtableApiError('call_limit', `Stopped at the limit of ${this.opts.maxCalls} Airtable API calls for this import. Start it again to carry on from where it stopped.`);
      }
      const last = this.lastCallAt.get(scope);
      if (last !== undefined) {
        const wait = last + this.opts.minIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
      }
      this.lastCallAt.set(scope, this.now());
      this.calls++;
      let res: Awaited<ReturnType<typeof guardedFetch>>;
      try {
        res = await guardedFetch(
          this.opts.transport,
          url.toString(),
          { method: 'GET', headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', 'user-agent': 'StoryOS-AirtableImport/1' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
          { followRedirects: false, maxBodyBytes: 24 * 1024 * 1024 },
        );
      } catch {
        this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });
        throw new AirtableApiError('network', 'Airtable did not answer (the connection failed or timed out)');
      }
      this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });

      if (res.status === 429) {
        this.rateLimited++;
        if (waits >= this.opts.maxRateLimitWaits) throw new AirtableApiError('rate_limited', 'Airtable kept refusing requests for being too fast (HTTP 429)', 429);
        waits++;
        await this.sleep(this.opts.rateLimitWaitMs);
        this.lastCallAt.set(scope, this.now());
        continue;
      }
      if (res.status === 401) throw new AirtableApiError('unauthorized', 'Airtable did not accept the token (HTTP 401). Replace it on the Airtable connection page.', 401);
      if (res.status === 403) throw new AirtableApiError('forbidden', 'The Airtable token is missing a permission or is not allowed to read this base (HTTP 403). It needs schema.bases:read and data.records:read, and the base added to it.', 403);
      if (res.status === 404) throw new AirtableApiError('not_found', 'Airtable has no such base or table for this token (HTTP 404). Check that the base was added to the token.', 404);
      if (res.status < 200 || res.status >= 300) throw new AirtableApiError('http_error', `Airtable answered with HTTP ${res.status}`, res.status);
      if (res.truncated) throw new AirtableApiError('bad_response', 'Airtable answered with more than the importer reads in one call');
      try {
        return JSON.parse(res.text);
      } catch {
        throw new AirtableApiError('bad_response', 'Airtable answered with something that is not JSON');
      }
    }
  }

  /** `GET /v0/meta/bases`: every base the token can see (follows the offset; one call per 1,000 bases). */
  async listBases(): Promise<AtBase[]> {
    const out: AtBase[] = [];
    let offset: string | undefined;
    do {
      const body = await this.get('/v0/meta/bases', offset ? { offset } : {});
      if (!isRecord(body) || !Array.isArray(body['bases'])) throw new AirtableApiError('bad_response', 'Airtable\'s list of bases was not in the shape the importer reads');
      for (const b of body['bases']) if (isRecord(b) && typeof b['id'] === 'string' && typeof b['name'] === 'string') out.push({ id: b['id'], name: b['name'], ...(typeof b['permissionLevel'] === 'string' ? { permissionLevel: b['permissionLevel'] } : {}) });
      offset = typeof body['offset'] === 'string' && OFFSET.test(body['offset']) ? body['offset'] : undefined;
    } while (offset);
    return out;
  }

  /** `GET /v0/meta/bases/{base}/tables`: the whole schema in ONE call. */
  async getSchema(baseId: string): Promise<AtTable[]> {
    if (!BASE_ID.test(baseId)) throw new AirtableApiError('bad_id', 'That is not an Airtable base id');
    const body = await this.get(`/v0/meta/bases/${baseId}/tables`, {}, baseId);
    if (!isRecord(body) || !Array.isArray(body['tables'])) throw new AirtableApiError('bad_response', 'Airtable\'s schema was not in the shape the importer reads');
    const tables: AtTable[] = [];
    for (const t of body['tables']) {
      if (!isRecord(t) || typeof t['id'] !== 'string' || typeof t['name'] !== 'string' || !Array.isArray(t['fields'])) continue;
      const fields = (t['fields'] as unknown[]).filter(isRecord).filter((f) => typeof f['id'] === 'string' && typeof f['name'] === 'string' && typeof f['type'] === 'string').map((f) => ({
        id: f['id'] as string,
        name: f['name'] as string,
        type: f['type'] as string,
        ...(typeof f['description'] === 'string' ? { description: f['description'] } : {}),
        ...(isRecord(f['options']) ? { options: f['options'] } : {}),
      }));
      const primary = typeof t['primaryFieldId'] === 'string' ? t['primaryFieldId'] : fields[0]?.id;
      if (!primary || fields.length === 0) continue;
      tables.push({ id: t['id'], name: t['name'], primaryFieldId: primary, fields });
    }
    return tables;
  }

  /**
   * `GET /v0/{base}/{table}`: ONE page of up to 100 records, keyed by FIELD ID (a renamed field is the same field), with the cursor Airtable
   * gave for the next page. `fields` limits the answer to those field ids (a link-only re-read).
   */
  async listRecords(baseId: string, tableId: string, page: { offset?: string; fields?: string[] } = {}): Promise<{ records: AtRecord[]; offset?: string }> {
    if (!BASE_ID.test(baseId) || !TABLE_ID.test(tableId)) throw new AirtableApiError('bad_id', 'That is not an Airtable base or table id');
    if (page.offset !== undefined && !OFFSET.test(page.offset)) throw new AirtableApiError('bad_id', 'That is not an Airtable page cursor');
    if (page.fields?.some((f) => !FIELD_ID.test(f))) throw new AirtableApiError('bad_id', 'That is not an Airtable field id');
    const query: Record<string, string | string[]> = { pageSize: String(AIRTABLE_PAGE_SIZE), returnFieldsByFieldId: 'true' };
    if (page.offset) query['offset'] = page.offset;
    if (page.fields) query['fields[]'] = page.fields;
    const body = await this.get(`/v0/${baseId}/${tableId}`, query, baseId);
    if (!isRecord(body) || !Array.isArray(body['records'])) throw new AirtableApiError('bad_response', 'Airtable\'s records were not in the shape the importer reads');
    const records: AtRecord[] = [];
    for (const r of body['records']) {
      if (!isRecord(r) || typeof r['id'] !== 'string' || !isRecord(r['fields'])) continue;
      records.push({ id: r['id'], ...(typeof r['createdTime'] === 'string' ? { createdTime: r['createdTime'] } : {}), fields: r['fields'] });
    }
    const next = typeof body['offset'] === 'string' && OFFSET.test(body['offset']) ? body['offset'] : undefined;
    return { records, ...(next ? { offset: next } : {}) };
  }
}
