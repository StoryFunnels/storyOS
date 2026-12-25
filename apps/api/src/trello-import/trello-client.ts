import { guardedFetch } from '../common/net-guard';
import { TRELLO_API_HOST, trelloAuthorization } from '../connections/providers/trello';
import type { TrelloAuth } from '../connections/providers/trello';
import { fetchRemoteFile } from '../files/remote-file-fetch';
import type { RemoteFileResult } from '../files/remote-file-fetch';
import { trelloFilePolicy } from './trello-files';
import { isRecord } from './trello-types';
import type { TrAttachment, TrBoard, TrBoardRef, TrCard, TrChecklist, TrComment, TrCustomFieldDef, TrLabel, TrList, TrMember, TrOrganization } from './trello-types';

/**
 * Ticket #1490 - the Trello REST API (version 1), read-only, and the ONLY code that ever holds the key and token.
 *
 * THE CREDENTIAL RULES
 *  - The key and token are sent to `api.trello.com` and nowhere else (a file download may also go to `trello.com`: trello-files.ts), in the
 *    `Authorization` header, NEVER in the address, so they cannot end up in a URL that is logged or quoted in an error. Every URL is built
 *    here from that one host and the ids are shape-checked. A redirect answer is never followed (`followRedirects: false`), so the header
 *    cannot be carried elsewhere.
 *  - Nothing the other side answered is put in an error: the reason is one of a fixed set of words and the HTTP status.
 *  - The credential is not logged, not returned, and not part of any object this file hands out.
 *
 * THE RATE RULES (developer.atlassian.com/cloud/trello, Rate limits): 300 requests per 10 seconds per API key, 100 per 10 seconds per
 * token, and the `/1/members/` route 100 per 900 seconds on top. Exceeding one is an HTTP 429. The page names NO Retry-After header, so a
 * 429 is waited out for `Retry-After` seconds when Trello sends one and otherwise for the 10-second window (clamped to 1 s .. 2 min), then
 * asked again; after `maxRateLimitWaits` refusals in a row the call fails and the run stops with a clear message. Requests are at least
 * `minIntervalMs` apart (150 ms, about 66 per 10 seconds, under the per-token limit) and one at a time. Every request is COUNTED, a retried
 * one and a file download included.
 */
export type TrelloFailure = 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'http_error' | 'network' | 'bad_response' | 'call_limit' | 'bad_id';

export class TrelloApiError extends Error {
  constructor(readonly failure: TrelloFailure, message: string, readonly status?: number) {
    super(message);
    this.name = 'TrelloApiError';
  }
}

/** A Trello object id: 24 hexadecimal characters. */
const OBJECT_ID = /^[0-9a-f]{24}$/;
export const isTrelloId = (id: string): boolean => OBJECT_ID.test(id);

export interface TrelloClientOptions {
  auth: TrelloAuth;
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  rateLimitFallbackMs?: number;
  maxRateLimitWaits?: number;
  maxCalls?: number;
  /** Cards (and card ids) per page. Trello allows 1 to 1000 on a nested request; the nested checklists and attachments make 200 the default. */
  cardPageSize?: number;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 120_000;
export const CARD_PAGE_SIZE = 200;
export const CARD_INDEX_PAGE_SIZE = 1000;
export const COMMENT_PAGE_SIZE = 1000;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

/** The card fields the importer asks for (the fixtures README lists the same names). */
export const CARD_FIELDS = 'name,desc,closed,idList,idMembers,labels,due,dueComplete,start,dateLastActivity,shortUrl,shortLink';
export const CARD_QUERY: Record<string, string> = {
  fields: CARD_FIELDS,
  attachments: 'true',
  attachment_fields: 'name,url,bytes,isUpload',
  checklists: 'all',
  checklist_fields: 'name,pos',
  customFieldItems: 'true',
};
export const CARD_INDEX_FIELDS = 'id,closed,idList,badges';

export interface CardIndexRow {
  id: string;
  closed: boolean;
  idList: string | null;
  /** Trello's own badge counts (upper bounds for the estimate: `attachments` counts links as well as uploads). */
  attachments: number;
  comments: number;
}

export interface Page<T> {
  items: T[];
  /** The `before` marker of the next page, or null on the last one. */
  next: string | null;
}

export class TrelloClient {
  private calls = 0;
  private rateLimited = 0;
  private lastCallAt: number | undefined;
  private readonly auth: TrelloAuth;
  private readonly opts: Required<Pick<TrelloClientOptions, 'minIntervalMs' | 'rateLimitFallbackMs' | 'maxRateLimitWaits' | 'cardPageSize'>> & TrelloClientOptions;

  constructor(options: TrelloClientOptions) {
    this.auth = options.auth;
    this.opts = { minIntervalMs: 150, rateLimitFallbackMs: 10_000, maxRateLimitWaits: 6, cardPageSize: CARD_PAGE_SIZE, ...options };
  }

  get callCount(): number {
    return this.calls;
  }
  get rateLimitedCount(): number {
    return this.rateLimited;
  }
  get cardPageSize(): number {
    return this.opts.cardPageSize;
  }

  private sleep(ms: number): Promise<void> {
    return (this.opts.sleep ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms);
  }
  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** How long to wait after a 429: `Retry-After` seconds when Trello sends one, else the fallback (the 10-second window). Clamped. */
  private waitFor(headers: Headers): number {
    const retry = Number(headers.get('retry-after'));
    const ms = Number.isFinite(retry) && retry > 0 ? retry * 1000 : this.opts.rateLimitFallbackMs;
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
  }

  /** Counts one request against the run's limit and spaces it from the last. Throws `call_limit` BEFORE the call that would pass the limit. */
  private async admit(): Promise<void> {
    if (this.opts.maxCalls !== undefined && this.calls >= this.opts.maxCalls) {
      throw new TrelloApiError('call_limit', `Stopped at the limit of ${this.opts.maxCalls} Trello API calls for this import. The progress is kept: connect Trello again and start the import again to carry on from where it stopped.`);
    }
    if (this.lastCallAt !== undefined) {
      const wait = this.lastCallAt + this.opts.minIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
    }
    this.lastCallAt = this.now();
    this.calls++;
  }

  /** One GET: the parsed JSON body. */
  private async get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const url = new URL(`https://${TRELLO_API_HOST}/1${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.append(k, v);
    if (url.host !== TRELLO_API_HOST || url.protocol !== 'https:') throw new TrelloApiError('bad_id', 'The request address is not a Trello address');

    for (let waits = 0; ; ) {
      await this.admit();
      let res: Awaited<ReturnType<typeof guardedFetch>>;
      try {
        res = await guardedFetch(
          this.opts.transport,
          url.toString(),
          { method: 'GET', headers: { authorization: trelloAuthorization(this.auth), accept: 'application/json', 'user-agent': 'StoryOS-TrelloImport/1' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
          { followRedirects: false, maxBodyBytes: 24 * 1024 * 1024 },
        );
      } catch {
        throw new TrelloApiError('network', 'Trello did not answer (the connection failed or timed out)');
      }

      if (res.status === 429) {
        this.rateLimited++;
        if (waits >= this.opts.maxRateLimitWaits) throw new TrelloApiError('rate_limited', 'Trello kept refusing requests for being too fast (HTTP 429), so the import stopped. The progress is kept: wait a few minutes, connect Trello again and start the import again.', 429);
        waits++;
        await this.sleep(this.waitFor(res.headers));
        this.lastCallAt = this.now();
        continue;
      }
      if (res.status === 401) throw new TrelloApiError('unauthorized', 'Trello did not accept the API key and token (HTTP 401). Connect Trello again with a new token.', 401);
      if (res.status === 403) throw new TrelloApiError('forbidden', 'The Trello token is not allowed to read this (HTTP 403). The person who made the token needs access to it.', 403);
      if (res.status === 404) throw new TrelloApiError('not_found', 'Trello has no such board, workspace or card for this token (HTTP 404).', 404);
      if (res.status < 200 || res.status >= 300) throw new TrelloApiError('http_error', `Trello answered with HTTP ${res.status}`, res.status);
      if (res.truncated) throw new TrelloApiError('bad_response', 'Trello answered with more than the importer reads in one call');
      try {
        return JSON.parse(res.text);
      } catch {
        throw new TrelloApiError('bad_response', 'Trello answered with something that is not JSON');
      }
    }
  }

  private id(id: string, what: string): string {
    if (!OBJECT_ID.test(id)) throw new TrelloApiError('bad_id', `That is not a Trello ${what} id`);
    return id;
  }

  private async list(path: string, query: Record<string, string>): Promise<Array<Record<string, unknown>>> {
    const body = await this.get(path, query);
    if (!Array.isArray(body)) throw new TrelloApiError('bad_response', 'Trello\'s list was not in the shape the importer reads');
    return body.filter(isRecord);
  }

  /** `GET /members/me`: the person the key and token belong to (a cheap check that they work). Counts against the `/members/` route's own limit. */
  async me(): Promise<{ id: string; username: string }> {
    const m = await this.get('/members/me', { fields: 'username' });
    if (!isRecord(m) || !str(m['id'])) throw new TrelloApiError('bad_response', 'Trello\'s member was not in the shape the importer reads');
    return { id: str(m['id'])!, username: str(m['username']) ?? '' };
  }

  /** `GET /members/me/boards`: the open boards the token can see. */
  async getMyBoards(): Promise<TrBoardRef[]> {
    return (await this.list('/members/me/boards', { fields: 'name,closed,idOrganization', filter: 'open' })).flatMap((b) => (str(b['id']) && OBJECT_ID.test(str(b['id'])!) && str(b['name']) !== null ? [{ id: str(b['id'])!, name: str(b['name'])!, closed: b['closed'] === true, orgId: str(b['idOrganization']) }] : []));
  }

  /** `GET /members/me/organizations`: the Trello Workspaces the token belongs to. */
  async getMyOrganizations(): Promise<TrOrganization[]> {
    return (await this.list('/members/me/organizations', { fields: 'displayName' })).flatMap((o) => (str(o['id']) && OBJECT_ID.test(str(o['id'])!) ? [{ id: str(o['id'])!, name: str(o['displayName']) ?? 'Trello workspace' }] : []));
  }

  /** `GET /organizations/{id}/boards`: the open boards of one Trello Workspace. */
  async getOrganizationBoards(orgId: string): Promise<TrBoardRef[]> {
    return (await this.list(`/organizations/${this.id(orgId, 'workspace')}/boards`, { fields: 'name,closed,idOrganization', filter: 'open' })).flatMap((b) => (str(b['id']) && OBJECT_ID.test(str(b['id'])!) && str(b['name']) !== null ? [{ id: str(b['id'])!, name: str(b['name'])!, closed: b['closed'] === true, orgId: str(b['idOrganization']) ?? orgId }] : []));
  }

  /** `GET /boards/{id}`: one board, with the name of its Trello Workspace. */
  async getBoard(boardId: string): Promise<TrBoard> {
    const b = await this.get(`/boards/${this.id(boardId, 'board')}`, { fields: 'name,desc,closed,url,idOrganization', organization: 'true', organization_fields: 'displayName' });
    if (!isRecord(b) || !str(b['id']) || str(b['name']) === null) throw new TrelloApiError('bad_response', 'Trello\'s board was not in the shape the importer reads');
    const org = isRecord(b['organization']) ? b['organization'] : null;
    return { id: str(b['id'])!, name: str(b['name'])!, desc: typeof b['desc'] === 'string' ? b['desc'] : '', closed: b['closed'] === true, url: str(b['url']), orgId: str(b['idOrganization']), orgName: org ? str(org['displayName']) : null };
  }

  /** `GET /boards/{id}/lists?filter=all`: every list, archived ones included (the importer decides), in board order. */
  async getLists(boardId: string): Promise<TrList[]> {
    const rows = await this.list(`/boards/${this.id(boardId, 'board')}/lists`, { filter: 'all', fields: 'name,closed,pos' });
    return rows.flatMap((l) => (str(l['id']) ? [{ id: str(l['id'])!, name: str(l['name']) ?? '', closed: l['closed'] === true, pos: typeof l['pos'] === 'number' ? l['pos'] : 0 }] : [])).sort((a, b) => a.pos - b.pos);
  }

  /** `GET /boards/{id}/labels`: the board's labels. */
  async getLabels(boardId: string): Promise<TrLabel[]> {
    return (await this.list(`/boards/${this.id(boardId, 'board')}/labels`, { fields: 'name,color', limit: '1000' })).flatMap((l) => (str(l['id']) ? [{ id: str(l['id'])!, name: str(l['name']) ?? '', color: str(l['color']) }] : []));
  }

  /** `GET /boards/{id}/members`: the board's members. An email is present only where Trello shows one. */
  async getMembers(boardId: string): Promise<TrMember[]> {
    return (await this.list(`/boards/${this.id(boardId, 'board')}/members`, { fields: 'fullName,username,email' })).flatMap((m) => (str(m['id']) ? [{ id: str(m['id'])!, fullName: str(m['fullName']) ?? str(m['username']) ?? 'Unnamed', username: str(m['username']), email: str(m['email']) }] : []));
  }

  /** `GET /boards/{id}/customFields`: the board's custom field definitions. */
  async getCustomFields(boardId: string): Promise<TrCustomFieldDef[]> {
    return (await this.list(`/boards/${this.id(boardId, 'board')}/customFields`, {})).flatMap((f) => {
      const id = str(f['id']);
      const name = str(f['name']);
      if (!id || !name) return [];
      const options = (Array.isArray(f['options']) ? f['options'] : []).filter(isRecord).flatMap((o) => {
        const oid = str(o['id']);
        const text = isRecord(o['value']) ? str(o['value']['text']) : null;
        return oid && text ? [{ id: oid, text, color: str(o['color']) }] : [];
      });
      return [{ id, name, type: str(f['type']) ?? 'unknown', options }];
    });
  }

  /** `GET /boards/{id}/cards/{filter}`: ONE page of cards (newest first), read by the `before` marker, with checklists, attachments and custom field values. */
  async getCardsPage(boardId: string, filter: 'all' | 'visible', before: string | null): Promise<Page<TrCard>> {
    const rows = await this.list(`/boards/${this.id(boardId, 'board')}/cards/${filter}`, { ...CARD_QUERY, limit: String(this.opts.cardPageSize), ...(before ? { before: this.id(before, 'card') } : {}) });
    const items = rows.flatMap((c) => (str(c['id']) && OBJECT_ID.test(str(c['id'])!) ? [{ ...c, id: str(c['id'])!, name: typeof c['name'] === 'string' ? c['name'] : '' } as TrCard] : []));
    return { items, next: rows.length >= this.opts.cardPageSize && items.length > 0 ? items.map((c) => c.id).reduce((a, b) => (a < b ? a : b)) : null };
  }

  /** The cheap index of a board's cards (id, archived, list), a thousand to a page: how the preview counts. */
  async getCardIndexPage(boardId: string, before: string | null): Promise<Page<CardIndexRow>> {
    const rows = await this.list(`/boards/${this.id(boardId, 'board')}/cards/all`, { fields: CARD_INDEX_FIELDS, limit: String(CARD_INDEX_PAGE_SIZE), ...(before ? { before: this.id(before, 'card') } : {}) });
    const items = rows.flatMap((c) => {
      if (!str(c['id']) || !OBJECT_ID.test(str(c['id'])!)) return [];
      const badges = isRecord(c['badges']) ? c['badges'] : {};
      const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
      return [{ id: str(c['id'])!, closed: c['closed'] === true, idList: str(c['idList']), attachments: n(badges['attachments']), comments: n(badges['comments']) }];
    });
    return { items, next: rows.length >= CARD_INDEX_PAGE_SIZE && items.length > 0 ? items.map((c) => c.id).reduce((a, b) => (a < b ? a : b)) : null };
  }

  /** `GET /boards/{id}/actions?filter=commentCard`: ONE page of the board's comments, newest first, a thousand at most, read by the `before` action id. */
  async getCommentsPage(boardId: string, before: string | null): Promise<Page<TrComment>> {
    const rows = await this.list(`/boards/${this.id(boardId, 'board')}/actions`, {
      filter: 'commentCard', limit: String(COMMENT_PAGE_SIZE), fields: 'id,date,data', memberCreator: 'true', memberCreator_fields: 'fullName,username,email', ...(before ? { before: this.id(before, 'comment') } : {}),
    });
    const items: TrComment[] = rows.flatMap((a) => {
      const id = str(a['id']);
      const data = isRecord(a['data']) ? a['data'] : null;
      const card = data && isRecord(data['card']) ? str(data['card']['id']) : null;
      if (!id || !card || !data) return [];
      const who = isRecord(a['memberCreator']) ? a['memberCreator'] : null;
      return [{ id, date: str(a['date']), text: typeof data['text'] === 'string' ? data['text'] : '', cardId: card, cardShortLink: isRecord(data['card']) ? str(data['card']['shortLink']) : null, authorName: (who && (str(who['fullName']) ?? str(who['username']))) || 'Unknown author', authorEmail: who ? str(who['email']) : null }];
    });
    return { items, next: rows.length >= COMMENT_PAGE_SIZE && items.length > 0 ? items.map((c) => c.id).reduce((a, b) => (a < b ? a : b)) : null };
  }

  /** A card's checklists, read from the card object the page returned (no call). */
  static checklistsOf(card: TrCard): TrChecklist[] {
    return (Array.isArray(card['checklists']) ? card['checklists'] : []).filter(isRecord).flatMap((c) => {
      const id = str(c['id']);
      if (!id) return [];
      const items = (Array.isArray(c['checkItems']) ? c['checkItems'] : []).filter(isRecord).flatMap((i) => (str(i['id']) ? [{ id: str(i['id'])!, name: str(i['name']) ?? '', done: i['state'] === 'complete' }] : []));
      return [{ id, name: str(c['name']) ?? 'Checklist', items }];
    });
  }

  /** A card's attachments, read from the card object the page returned (no call). */
  static attachmentsOf(card: TrCard): TrAttachment[] {
    return (Array.isArray(card['attachments']) ? card['attachments'] : []).filter(isRecord).flatMap((a) => {
      const id = str(a['id']);
      const url = str(a['url']);
      if (!id || !url) return [];
      return [{ id, name: str(a['name']) ?? id, url, isUpload: a['isUpload'] === true, bytes: typeof a['bytes'] === 'number' ? a['bytes'] : null }];
    });
  }

  /**
   * One file download. Counted as ONE call against the run's limit (and spaced like any call); the shared file fetch does the redirect, address and
   * 429 handling. The credential is added by `trelloFilePolicy` only for `trello.com` and `api.trello.com`.
   */
  async fetchFile(url: string, maxBytes: number): Promise<RemoteFileResult> {
    await this.admit();
    return fetchRemoteFile(url, trelloFilePolicy(this.auth), { maxBytes, transport: this.opts.transport, sleep: this.opts.sleep, now: this.opts.now });
  }
}
