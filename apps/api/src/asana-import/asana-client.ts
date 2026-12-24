import { guardedFetch } from '../common/net-guard';
import { ASANA_API_HOST } from '../connections/providers/asana';
import { isRecord } from './asana-types';
import type { AsAttachment, AsCustomFieldDef, AsPerson, AsProject, AsProjectRef, AsSection, AsStory, AsTask, AsTeam, AsWorkspace } from './asana-types';

/**
 * Ticket #1505 - the Asana API (1.0), read-only, and the ONLY code that ever holds the token.
 *
 * THE CREDENTIAL RULES
 *  - The token is sent to `app.asana.com` and nowhere else, as `Authorization: Bearer`. Every URL is built here from that one host and the
 *    ids are shape-checked. A redirect answer is never followed (`followRedirects: false`), so the header cannot be carried elsewhere.
 *  - An offset Asana returned is passed back as a query value only, never as a path or a host.
 *  - Nothing the other side answered is put in an error: the reason is one of a fixed set of words and the HTTP status.
 *  - The token is not logged, not returned, and not part of any object this file hands out.
 *
 * THE RATE RULES (developers.asana.com/docs/rate-limits): 150 requests a minute on a free domain (1,500 paid), per token, a 429 carrying
 * `Retry-After` seconds, and "requests rejected by the limiter still count against your quota", so a 429 is waited out for exactly the time
 * named (clamped to 1 s .. 2 min), never retried early. Requests are at least `minIntervalMs` apart (450 ms, about 133 a minute, under the
 * free limit) and one at a time. Every request is COUNTED, a retried one included. Lists are read `limit=100` to a page with the `offset`
 * Asana returns in `next_page`, and every request names its `opt_fields` (Asana returns only gid and name otherwise).
 */
export type AsanaFailure = 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'http_error' | 'network' | 'bad_response' | 'call_limit' | 'bad_id' | 'bad_offset';

export class AsanaApiError extends Error {
  constructor(readonly failure: AsanaFailure, message: string, readonly status?: number) {
    super(message);
    this.name = 'AsanaApiError';
  }
}

export const ASANA_PAGE_SIZE = 100;
const GID = /^\d{1,20}$/;
export const isAsanaGid = (id: string): boolean => GID.test(id);

export interface AsanaClientOptions {
  token: string;
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  rateLimitFallbackMs?: number;
  maxRateLimitWaits?: number;
  maxCalls?: number;
  onCall?: (counts: { calls: number; rate_limited: number }) => void;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 120_000;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

/** The task fields the importer asks for, in Asana's `opt_fields` dotted form. */
export const TASK_OPT_FIELDS = [
  'name', 'notes', 'completed', 'completed_at', 'created_at', 'modified_at', 'due_on', 'start_on', 'num_subtasks', 'permalink_url', 'resource_subtype',
  'parent.gid', 'assignee.name', 'assignee.email', 'tags.name', 'tags.color', 'dependencies.gid',
  'memberships.project.gid', 'memberships.project.name', 'memberships.section.gid', 'memberships.section.name',
  'custom_fields.gid', 'custom_fields.name', 'custom_fields.resource_subtype', 'custom_fields.display_value', 'custom_fields.text_value', 'custom_fields.number_value',
  'custom_fields.enum_value.name', 'custom_fields.multi_enum_values.name', 'custom_fields.date_value', 'custom_fields.people_value.name', 'custom_fields.people_value.email',
].join(',');

const PROJECT_OPT_FIELDS = [
  'name', 'notes', 'color', 'start_on', 'due_on', 'owner.name', 'owner.email', 'team.gid', 'team.name', 'workspace.gid', 'workspace.name',
  'custom_field_settings.custom_field.gid', 'custom_field_settings.custom_field.name', 'custom_field_settings.custom_field.resource_subtype',
  'custom_field_settings.custom_field.description', 'custom_field_settings.custom_field.precision', 'custom_field_settings.custom_field.format',
  'custom_field_settings.custom_field.currency_code', 'custom_field_settings.custom_field.is_formula_field', 'custom_field_settings.custom_field.id_prefix',
  'custom_field_settings.custom_field.enum_options.gid', 'custom_field_settings.custom_field.enum_options.name', 'custom_field_settings.custom_field.enum_options.enabled',
  'custom_field_settings.custom_field.enum_options.color',
].join(',');

export interface Page<T> {
  items: T[];
  /** The offset of the next page, or null on the last one. */
  next: string | null;
}

export class AsanaClient {
  private calls = 0;
  private rateLimited = 0;
  private lastCallAt: number | undefined;
  private readonly token: string;
  private readonly opts: Required<Pick<AsanaClientOptions, 'minIntervalMs' | 'rateLimitFallbackMs' | 'maxRateLimitWaits'>> & AsanaClientOptions;

  constructor(options: AsanaClientOptions) {
    this.token = options.token;
    this.opts = { minIntervalMs: 450, rateLimitFallbackMs: 60_000, maxRateLimitWaits: 6, ...options };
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

  /** How long to wait after a 429: exactly `Retry-After` seconds when Asana sends it, else the fallback. Clamped. */
  private waitFor(headers: Headers): number {
    const retry = Number(headers.get('retry-after'));
    const ms = Number.isFinite(retry) && retry > 0 ? retry * 1000 : this.opts.rateLimitFallbackMs;
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
  }

  /** One GET: the parsed body (`{ data, next_page }`). */
  private async get(path: string, query: Record<string, string> = {}): Promise<{ data: unknown; next: string | null }> {
    const url = new URL(`https://${ASANA_API_HOST}/api/1.0${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.append(k, v);
    if (url.host !== ASANA_API_HOST || url.protocol !== 'https:') throw new AsanaApiError('bad_id', 'The request address is not an Asana address');

    for (let waits = 0; ; ) {
      if (this.opts.maxCalls !== undefined && this.calls >= this.opts.maxCalls) {
        throw new AsanaApiError('call_limit', `Stopped at the limit of ${this.opts.maxCalls} Asana API calls for this import. Start it again to carry on from where it stopped.`);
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
          { method: 'GET', headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', 'user-agent': 'StoryOS-AsanaImport/1' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
          { followRedirects: false, maxBodyBytes: 24 * 1024 * 1024 },
        );
      } catch {
        this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });
        throw new AsanaApiError('network', 'Asana did not answer (the connection failed or timed out)');
      }
      this.opts.onCall?.({ calls: this.calls, rate_limited: this.rateLimited });

      if (res.status === 429) {
        this.rateLimited++;
        if (waits >= this.opts.maxRateLimitWaits) throw new AsanaApiError('rate_limited', 'Asana kept refusing requests for being too fast (HTTP 429)', 429);
        waits++;
        await this.sleep(this.waitFor(res.headers));
        this.lastCallAt = this.now();
        continue;
      }
      if (res.status === 401) throw new AsanaApiError('unauthorized', 'Asana did not accept the token (HTTP 401). Replace it on the Asana connection page.', 401);
      if (res.status === 403) throw new AsanaApiError('forbidden', 'The Asana token is not allowed to read this (HTTP 403). The person who made the token needs access to it.', 403);
      if (res.status === 404) throw new AsanaApiError('not_found', 'Asana has no such workspace, team, project or task for this token (HTTP 404).', 404);
      if (res.status === 400 && query['offset'] !== undefined) throw new AsanaApiError('bad_offset', 'Asana no longer accepts the page marker it gave (it expires after a while)', 400);
      if (res.status < 200 || res.status >= 300) throw new AsanaApiError('http_error', `Asana answered with HTTP ${res.status}`, res.status);
      if (res.truncated) throw new AsanaApiError('bad_response', 'Asana answered with more than the importer reads in one call');
      let body: unknown;
      try {
        body = JSON.parse(res.text);
      } catch {
        throw new AsanaApiError('bad_response', 'Asana answered with something that is not JSON');
      }
      if (!isRecord(body) || !('data' in body)) throw new AsanaApiError('bad_response', 'Asana\'s answer was not in the shape the importer reads');
      const next = isRecord(body['next_page']) ? str(body['next_page']['offset']) : null;
      return { data: body['data'], next };
    }
  }

  private gid(id: string, what: string): string {
    if (!GID.test(id)) throw new AsanaApiError('bad_id', `That is not an Asana ${what} id`);
    return id;
  }

  private async page(path: string, query: Record<string, string>, offset: string | null): Promise<Page<Record<string, unknown>>> {
    const got = await this.get(path, { limit: String(ASANA_PAGE_SIZE), ...query, ...(offset ? { offset } : {}) });
    if (!Array.isArray(got.data)) throw new AsanaApiError('bad_response', 'Asana\'s list was not in the shape the importer reads');
    return { items: got.data.filter(isRecord), next: got.next };
  }

  /** Every page of a list (for the small hierarchy lists). */
  private async all(path: string, query: Record<string, string>): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let offset: string | null = null;
    for (let guard = 0; guard < 500; guard++) {
      const p = await this.page(path, query, offset);
      out.push(...p.items);
      if (!p.next) break;
      offset = p.next;
    }
    return out;
  }

  /** `GET /users/me`: the person the token belongs to (a cheap check that the token works). */
  async me(): Promise<{ gid: string; name: string }> {
    const got = await this.get('/users/me', { opt_fields: 'name' });
    if (!isRecord(got.data) || !str(got.data['gid'])) throw new AsanaApiError('bad_response', 'Asana\'s user was not in the shape the importer reads');
    return { gid: str(got.data['gid'])!, name: str(got.data['name']) ?? '' };
  }

  /** `GET /workspaces`: the workspaces and organizations the token can see. */
  async getWorkspaces(): Promise<AsWorkspace[]> {
    return (await this.all('/workspaces', { opt_fields: 'name,is_organization' })).flatMap((w) => (str(w['gid']) && str(w['name']) ? [{ gid: str(w['gid'])!, name: str(w['name'])!, is_organization: w['is_organization'] === true }] : []));
  }

  /** `GET /organizations/{gid}/teams`: the teams of an organization (a plain workspace has none). */
  async getTeams(orgGid: string): Promise<AsTeam[]> {
    return (await this.all(`/organizations/${this.gid(orgGid, 'organization')}/teams`, { opt_fields: 'name' })).flatMap((t) => (str(t['gid']) && str(t['name']) ? [{ gid: str(t['gid'])!, name: str(t['name'])! }] : []));
  }

  private static ref(p: Record<string, unknown>): AsProjectRef | null {
    const gid = str(p['gid']);
    const name = str(p['name']);
    if (!gid || !name) return null;
    const t = isRecord(p['team']) && str(p['team']['gid']) ? { gid: str(p['team']['gid'])!, name: str(p['team']['name']) ?? 'Team' } : null;
    return { gid, name, team: t };
  }

  /** `GET /workspaces/{gid}/projects`: the active (not archived) projects of a workspace. */
  async getWorkspaceProjects(wsGid: string): Promise<AsProjectRef[]> {
    return (await this.all(`/workspaces/${this.gid(wsGid, 'workspace')}/projects`, { archived: 'false', opt_fields: 'name,team.gid,team.name' })).map(AsanaClient.ref).filter((p): p is AsProjectRef => p !== null);
  }

  /** `GET /teams/{gid}/projects`: the active projects of a team. */
  async getTeamProjects(teamGid: string): Promise<AsProjectRef[]> {
    return (await this.all(`/teams/${this.gid(teamGid, 'team')}/projects`, { archived: 'false', opt_fields: 'name,team.gid,team.name' })).map(AsanaClient.ref).filter((p): p is AsProjectRef => p !== null);
  }

  /** `GET /projects/{gid}`: one project with its custom field settings. */
  async getProject(gid: string): Promise<AsProject> {
    const got = await this.get(`/projects/${this.gid(gid, 'project')}`, { opt_fields: PROJECT_OPT_FIELDS });
    const p = got.data;
    if (!isRecord(p) || !str(p['gid']) || !str(p['name'])) throw new AsanaApiError('bad_response', 'Asana\'s project was not in the shape the importer reads');
    const person = (v: unknown) => (isRecord(v) ? { ...(typeof v['name'] === 'string' ? { name: v['name'] } : {}), ...(typeof v['email'] === 'string' ? { email: v['email'] } : {}) } : null);
    const named = (v: unknown) => (isRecord(v) && str(v['gid']) ? { gid: str(v['gid'])!, name: str(v['name']) ?? '' } : null);
    const custom_fields: AsCustomFieldDef[] = (Array.isArray(p['custom_field_settings']) ? p['custom_field_settings'] : []).filter(isRecord).flatMap((s) => {
      const f = s['custom_field'];
      if (!isRecord(f) || !str(f['gid']) || !str(f['name'])) return [];
      const opts = (Array.isArray(f['enum_options']) ? f['enum_options'] : []).filter(isRecord).flatMap((o) => (str(o['gid']) && str(o['name']) ? [{ gid: str(o['gid'])!, name: str(o['name'])!, enabled: o['enabled'] !== false, color: str(o['color']) }] : []));
      return [{
        gid: str(f['gid'])!, name: str(f['name'])!, resource_subtype: str(f['resource_subtype']) ?? 'unknown',
        ...(typeof f['description'] === 'string' && f['description'] ? { description: f['description'] } : {}),
        ...(typeof f['precision'] === 'number' ? { precision: f['precision'] } : {}),
        ...(typeof f['format'] === 'string' ? { format: f['format'] } : {}),
        ...(typeof f['currency_code'] === 'string' ? { currency_code: f['currency_code'] } : {}),
        ...(f['is_formula_field'] === true ? { is_formula_field: true } : {}),
        ...(typeof f['id_prefix'] === 'string' ? { id_prefix: f['id_prefix'] } : {}),
        enum_options: opts,
      }];
    });
    return {
      gid: str(p['gid'])!, name: str(p['name'])!, notes: typeof p['notes'] === 'string' ? p['notes'] : '', color: str(p['color']),
      start_on: str(p['start_on']), due_on: str(p['due_on']), owner: person(p['owner']), team: named(p['team']), workspace: named(p['workspace']), custom_fields,
    };
  }

  /** `GET /projects/{gid}/sections`: the sections of a project, in their order. */
  async getSections(projectGid: string): Promise<AsSection[]> {
    return (await this.all(`/projects/${this.gid(projectGid, 'project')}/sections`, { opt_fields: 'name' })).flatMap((s) => (str(s['gid']) && str(s['name']) ? [{ gid: str(s['gid'])!, name: str(s['name'])! }] : []));
  }

  /** `GET /projects/{gid}/task_counts`: Asana's own count of the project's tasks; null when it did not say (never guessed as 0). */
  async getTaskCount(projectGid: string): Promise<number | null> {
    const got = await this.get(`/projects/${this.gid(projectGid, 'project')}/task_counts`, { opt_fields: 'num_tasks' });
    return isRecord(got.data) && typeof got.data['num_tasks'] === 'number' ? got.data['num_tasks'] : null;
  }

  private static task(t: Record<string, unknown>): AsTask | null {
    const gid = str(t['gid']);
    if (!gid || !GID.test(gid)) return null;
    return { ...t, gid, name: typeof t['name'] === 'string' ? t['name'] : '' } as AsTask;
  }

  /** `GET /projects/{gid}/tasks`: ONE page of top-level tasks (100, from `offset`), with every field the importer reads. */
  async getTasksPage(projectGid: string, offset: string | null): Promise<Page<AsTask>> {
    const p = await this.page(`/projects/${this.gid(projectGid, 'project')}/tasks`, { opt_fields: TASK_OPT_FIELDS }, offset);
    return { items: p.items.map(AsanaClient.task).filter((t): t is AsTask => t !== null), next: p.next };
  }

  /** `GET /tasks/{gid}/subtasks`: every subtask of a task (one level). */
  async getSubtasks(taskGid: string): Promise<AsTask[]> {
    const out: AsTask[] = [];
    let offset: string | null = null;
    for (let guard = 0; guard < 500; guard++) {
      const p = await this.page(`/tasks/${this.gid(taskGid, 'task')}/subtasks`, { opt_fields: TASK_OPT_FIELDS }, offset);
      out.push(...p.items.map(AsanaClient.task).filter((t): t is AsTask => t !== null));
      if (!p.next) break;
      offset = p.next;
    }
    return out;
  }

  /** `GET /tasks/{gid}/stories`: the comments of a task (the system activity stories are left out), oldest first as Asana lists them. */
  async getComments(taskGid: string): Promise<AsStory[]> {
    const out: AsStory[] = [];
    for (const s of await this.all(`/tasks/${this.gid(taskGid, 'task')}/stories`, { opt_fields: 'type,resource_subtype,text,created_at,created_by.name,created_by.email' })) {
      if (s['type'] !== 'comment' && s['resource_subtype'] !== 'comment_added') continue;
      const gid = str(s['gid']);
      if (!gid) continue;
      const u = isRecord(s['created_by']) ? s['created_by'] : null;
      const created_by: AsPerson | null = u ? { ...(typeof u['name'] === 'string' ? { name: u['name'] } : {}), ...(typeof u['email'] === 'string' ? { email: u['email'] } : {}) } : null;
      out.push({ gid, text: typeof s['text'] === 'string' ? s['text'] : '', created_by, created_at: str(s['created_at']) });
    }
    return out;
  }

  /** `GET /attachments?parent=`: a task's attachments, each with the short-lived `download_url` Asana gives (fetch it at once, never keep it). */
  async getAttachments(taskGid: string): Promise<AsAttachment[]> {
    return (await this.all('/attachments', { parent: this.gid(taskGid, 'task'), opt_fields: 'name,resource_subtype,size,download_url' })).flatMap((a) => {
      const gid = str(a['gid']);
      if (!gid) return [];
      return [{ gid, name: typeof a['name'] === 'string' && a['name'] ? a['name'] : gid, resource_subtype: str(a['resource_subtype']) ?? 'unknown', download_url: typeof a['download_url'] === 'string' ? a['download_url'] : null, size: typeof a['size'] === 'number' ? a['size'] : null }];
    });
  }
}
