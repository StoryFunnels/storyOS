import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Ticket #1504 - a fake ClickUp API (and the host that serves task attachments), served from JSON files in test/fixtures/clickup/<set>/.
 *
 * THE FIXTURES ARE HAND-WRITTEN FROM CLICKUP'S PUBLISHED API DOCUMENTATION (developer.clickup.com). THEY ARE NOT RECORDINGS: no real token was
 * used. They prove the importer's behaviour on the documented shapes, not that the live API answers with them. To record real answers once
 * (read-only, the token from an environment variable only), see test/fixtures/clickup/README.md; the fake serves whatever files are in the
 * folder under the same names, so a recording drops in without a code change.
 *
 * What it does like the real thing: the token bare in `Authorization` (no "Bearer") on api.clickup.com only; 100 tasks to a page with the
 * 0-based `page` parameter and `last_page`; subtasks and closed tasks only when asked for; a comments page of the newest 25 with `start`
 * (a Unix-ms date) paging backwards; a 429 with `X-RateLimit-Reset`; an attachment host that records every header it was sent, so a test can
 * prove no credential ever reached it.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the fake serves JSON files whose shape is ClickUp's, edited freely by tests; typing every key would restate the fixtures */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../fixtures/clickup');

export interface FakeRequest { host: string; path: string; query: URLSearchParams; authorization: string | null; headers: Record<string, string> }

export interface ClickUpFake {
  /** Pass as the importer's transport (`ClickUpImportService.seams.transport`). */
  transport: typeof fetch;
  requests: FakeRequest[];
  apiCalls(): FakeRequest[];
  fileCalls(): FakeRequest[];
  /** Answer the next `n` API requests with HTTP 429 and the reset a second away. */
  rateLimitNext(n: number): void;
  /** Let `k` more API requests through, THEN answer the next `n` with HTTP 429 (the import's start-time check is a request too). */
  rateLimitAfter(k: number, n: number): void;
  /** Make the attachment host answer this status for every file (410 = the address expired), or null for normal. */
  setFileStatus(status: number | null): void;
  /** Throw a network error for the next `n` API requests. */
  failNext(n: number): void;
  /** Files the attachment host serves IN ADDITION to the fixtures' `files/`, by file name. */
  extraFiles: Record<string, { body: Buffer; type: string }>;
  token: string;
  /** Mutable data: edit between runs. Tasks and comments by list / task id. */
  tasks: Record<string, Array<Record<string, any>>>;
  comments: Record<string, Array<Record<string, any>>>;
  fields: Record<string, Array<Record<string, any>>>;
  /** Tell the hierarchy a list holds this many tasks whatever the tasks say (a count that disagrees). */
  countOverride: Record<string, number | null>;
  /** The answer for each kind of hierarchy call, by id. */
  raw: Record<string, any>;
}

const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const MIME: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', md: 'text/markdown' };
export const CLICKUP_TEAM_ID = '9001';
export const CL = { projects: '3001', visits: '3002', backlog: '3003', office: '3004', spaceProjects: '1001', spaceOffice: '1002', folder: '2001' } as const;
export const LIST_IDS = [CL.projects, CL.visits, CL.backlog, CL.office] as const;
export const taskIdOf = (list: string, n: number) => `86${Number(list) - 3000}a${String(n).padStart(4, '0')}`;

export function makeClickUpFake(opts: { set?: string; token: string }): ClickUpFake {
  const dir = join(ROOT, opts.set ?? 'pinewood');
  const raw: Record<string, any> = {};
  for (const name of ['team', 'spaces-9001', 'space-1001', 'space-1002', 'folders-1001', 'folders-1002', 'folderless-1001', 'folderless-1002', 'folder-2001']) raw[name] = readJson(join(dir, `${name}.json`));
  const tasks: ClickUpFake['tasks'] = {};
  const fields: ClickUpFake['fields'] = {};
  for (const id of LIST_IDS) {
    raw[`list-${id}`] = readJson(join(dir, `list-${id}.json`));
    tasks[id] = readJson(join(dir, `tasks-${id}.json`));
    fields[id] = readJson(join(dir, `fields-${id}.json`)).fields;
  }
  const comments: ClickUpFake['comments'] = readJson(join(dir, 'comments.json'));
  const countOverride: ClickUpFake['countOverride'] = {};
  const requests: FakeRequest[] = [];
  const extraFiles: ClickUpFake['extraFiles'] = {};
  let limited = 0;
  let letThrough = 0;
  let failing = 0;
  let fileStatus: number | null = null;

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  /** A list as the hierarchy shows it: its own count, unless a test says ClickUp counts differently. */
  const listView = (id: string) => {
    const base = (raw[`list-${id}`] ?? {}) as Record<string, any>;
    const count = id in countOverride ? countOverride[id] : tasks[id]?.length ?? 0;
    return { id: base['id'], name: base['name'], task_count: count, statuses: base['statuses'] };
  };

  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const req: FakeRequest = { host: url.host, path: url.pathname, query: url.searchParams, authorization: headers['authorization'] ?? null, headers };
    requests.push(req);

    if (url.host === 'attachments.clickup.com') {
      if (fileStatus) return new Response('gone', { status: fileStatus });
      const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const extra = extraFiles[name];
      if (extra) return new Response(new Uint8Array(extra.body), { status: 200, headers: { 'content-type': extra.type } });
      const file = join(dir, 'files', name);
      if (!existsSync(file)) return new Response('not found', { status: 404 });
      const ext = name.split('.').pop() ?? '';
      return new Response(new Uint8Array(readFileSync(file)), { status: 200, headers: { 'content-type': MIME[ext] ?? 'application/octet-stream' } });
    }
    if (url.host !== 'api.clickup.com') return new Response('unexpected host', { status: 500 });

    if (failing > 0) { failing--; throw new TypeError('fake network failure'); }
    // ClickUp wants the token bare: "Bearer pk_..." is refused.
    if (req.authorization !== opts.token) return json({ err: 'Token invalid', ECODE: 'OAUTH_019' }, 401);
    if (letThrough > 0) letThrough--;
    else if (limited > 0) {
      limited--;
      return json({ err: 'Rate limit reached', ECODE: 'APP_002' }, 429, { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 1) });
    }

    const p = url.pathname;
    if (p === '/api/v2/team') return json(raw['team']);
    let m = p.match(/^\/api\/v2\/team\/(\d+)\/space$/);
    if (m) return m[1] === CLICKUP_TEAM_ID ? json(raw['spaces-9001']) : json({ err: 'Team not authorized', ECODE: 'OAUTH_023' }, 401);
    m = p.match(/^\/api\/v2\/space\/(\d+)$/);
    if (m) return raw[`space-${m[1]}`] ? json(raw[`space-${m[1]}`]) : json({ err: 'Space not found', ECODE: 'SPACE_015' }, 404);
    m = p.match(/^\/api\/v2\/space\/(\d+)\/folder$/);
    if (m) {
      const f = raw[`folders-${m[1]}`];
      if (!f) return json({ err: 'Space not found' }, 404);
      return json({ folders: f.folders.map((fo: any) => ({ ...fo, lists: fo.lists.map((l: any) => listView(l.id)) })) });
    }
    m = p.match(/^\/api\/v2\/space\/(\d+)\/list$/);
    if (m) {
      const f = raw[`folderless-${m[1]}`];
      return f ? json({ lists: f.lists.map((l: any) => listView(l.id)) }) : json({ err: 'Space not found' }, 404);
    }
    m = p.match(/^\/api\/v2\/folder\/(\d+)$/);
    if (m) {
      const f = raw[`folder-${m[1]}`];
      return f ? json({ ...f, lists: f.lists.map((l: any) => listView(l.id)) }) : json({ err: 'Folder not found' }, 404);
    }
    m = p.match(/^\/api\/v2\/list\/(\d+)$/);
    if (m) return raw[`list-${m[1]}`] ? json({ ...raw[`list-${m[1]}`], ...listView(m[1]!) }) : json({ err: 'List not found' }, 404);
    m = p.match(/^\/api\/v2\/list\/(\d+)\/field$/);
    if (m) return fields[m[1]!] ? json({ fields: fields[m[1]!] }) : json({ err: 'List not found' }, 404);
    m = p.match(/^\/api\/v2\/list\/(\d+)\/task$/);
    if (m) {
      const all = tasks[m[1]!];
      if (!all) return json({ err: 'List not found' }, 404);
      const page = Number(url.searchParams.get('page') ?? 0);
      const closed = url.searchParams.get('include_closed') === 'true';
      const subs = url.searchParams.get('subtasks') === 'true';
      const visible = all.filter((t) => (closed || !['done', 'closed'].includes(t['status']?.type)) && (subs || !t['parent']));
      const slice = visible.slice(page * 100, page * 100 + 100);
      return json({ tasks: slice, last_page: (page + 1) * 100 >= visible.length });
    }
    m = p.match(/^\/api\/v2\/task\/([A-Za-z0-9_-]+)\/comment$/);
    if (m) {
      const all = [...(comments[m[1]!] ?? [])].sort((a, b) => Number(b['date']) - Number(a['date']));
      const start = url.searchParams.get('start');
      const older = start ? all.filter((c) => Number(c['date']) < Number(start)) : all;
      return json({ comments: older.slice(0, 25) });
    }
    return json({ err: 'Route not found' }, 404);
  }) as typeof fetch;

  return {
    transport, requests,
    apiCalls: () => requests.filter((r) => r.host === 'api.clickup.com'),
    fileCalls: () => requests.filter((r) => r.host === 'attachments.clickup.com'),
    rateLimitNext: (n) => { limited = n; letThrough = 0; },
    rateLimitAfter: (k, n) => { letThrough = k; limited = n; },
    setFileStatus: (s) => { fileStatus = s; },
    failNext: (n) => { failing = n; },
    extraFiles, token: opts.token, tasks, comments, fields, countOverride, raw,
  };
}
