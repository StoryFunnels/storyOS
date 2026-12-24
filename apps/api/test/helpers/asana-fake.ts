import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Ticket #1505 - a fake Asana API (and the host that serves its attachments), built in code from Asana's PUBLISHED API documentation
 * (developers.asana.com). THESE ARE NOT RECORDINGS: no real token or workspace was used, and nothing here proves the live API answers with
 * these shapes (test/fixtures/asana/README.md lists the answers most likely to differ, and the exact fields the importer reads).
 *
 * The data is generated here, not stored as one file per record, so the whole PR stays small and a recording can be loaded over it.
 *
 * What it does like the real thing:
 *  - `Authorization: Bearer <token>` on app.asana.com only; anything else is a 401.
 *  - `opt_fields` is HONOURED: a field the importer did not ask for is absent from the answer (Asana returns only gid, resource_type and what
 *    was asked for), so a test fails if the importer reads a field it never requested.
 *  - Offset paging: `limit` (at most 100, and `pageCap` makes it smaller), `next_page.offset` an opaque string, null on the last page, and an
 *    offset can be made to expire (HTTP 400).
 *  - Project tasks are the TOP-LEVEL tasks of the project; subtasks come from /tasks/{gid}/subtasks.
 *  - A 429 carries `Retry-After` in seconds.
 *  - An attachment's `download_url` is short-lived: it stops working after `urlTtlRequests` more requests (a stand-in for "about two
 *    minutes"), and the file host records every header it was sent, so a test can prove no credential ever reached it.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the fake serves documents whose shape is Asana's, edited freely by tests */
const HERE = dirname(fileURLToPath(import.meta.url));
const FILES = resolve(HERE, '../fixtures/clickup/pinewood/files');

export interface FakeRequest { host: string; path: string; query: URLSearchParams; authorization: string | null; headers: Record<string, string>; seq: number }

export const AS = {
  workspace: '1100', teamDelivery: '1200', teamOffice: '1201',
  website: '2001', brand: '2002', office: '2003',
  multi: '5002', blocker: '5003', dependent: '5004', root: '5001', subA: '5101', subB: '5102', subDeep: '5201',
  fieldTypes: { text: '3001', number: '3002', enum: '3003', multi: '3004', date: '3005', people: '3006', formula: '3007', reference: '3008', unknown: '3009', customId: '3010' },
} as const;
export const ALL_PROJECTS = [`project:${AS.website}`, `project:${AS.brand}`, `project:${AS.office}`];

export interface AsanaFake {
  transport: typeof fetch;
  requests: FakeRequest[];
  apiCalls(): FakeRequest[];
  fileCalls(): FakeRequest[];
  token: string;
  /** Answer the next `n` API requests with HTTP 429 and `Retry-After: secs`. */
  rateLimitNext(n: number, secs?: number): void;
  /** Let `k` more API requests through, THEN answer the next `n` with HTTP 429. */
  rateLimitAfter(k: number, n: number): void;
  failNext(n: number): void;
  /** The attachment host answers this status for every file (410 = expired), or null for normal. */
  setFileStatus(status: number | null): void;
  /** A download address stops working once this many requests (API or file) have happened since it was issued. */
  setUrlTtl(requests: number): void;
  /** At most this many rows per page whatever `limit` says (Asana's limit is a maximum). */
  setPageCap(n: number | null): void;
  /** Every offset handed out SO FAR stops being accepted (HTTP 400); new ones work. */
  expireOffsets(): void;
  extraFiles: Record<string, { body: Buffer; type: string }>;
  data: {
    projects: Record<string, any>;
    sections: Record<string, any[]>;
    projectTasks: Record<string, string[]>;
    tasks: Record<string, any>;
    stories: Record<string, any[]>;
    attachments: Record<string, any[]>;
  };
  /** Tell the hierarchy a project holds this many tasks whatever the tasks say. */
  countOverride: Record<string, number | null>;
  /** The addresses issued so far (so a test can say what an address looked like without storing one). */
  issuedUrls: string[];
}

const MIME: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', md: 'text/markdown' };
/** Templates: every fake gets its OWN copies, because a test swaps Ann's email for a real member's. */
export const PEOPLE = {
  ann: { gid: '9001', name: 'Ann Fixture', email: 'ann@example.test' },
  bob: { gid: '9002', name: 'Bob Fixture', email: 'bob@example.test' },
  cy: { gid: '9003', name: 'Cy Fixture' } as { gid: string; name: string; email?: string }, // Asana did not share an email
};

const cfDef = (gid: string, name: string, resource_subtype: string, extra: Record<string, unknown> = {}) => ({
  gid, name, resource_subtype, resource_type: 'custom_field', enum_options: [], ...extra,
});
const opt = (gid: string, name: string, color: string, enabled = true) => ({ gid, name, color, enabled, resource_type: 'enum_option' });
const DEFS = {
  text: cfDef(AS.fieldTypes.text, 'Client ref', 'text', { description: 'Who it is for' }),
  number: cfDef(AS.fieldTypes.number, 'Budget', 'number', { precision: 2, format: 'currency', currency_code: 'EUR' }),
  enum: cfDef(AS.fieldTypes.enum, 'Priority', 'enum', { enum_options: [opt('4001', 'High', 'red'), opt('4002', 'Medium', 'yellow-orange'), opt('4003', 'Low', 'blue-green'), opt('4004', 'Retired', 'none', false)] }),
  multi: cfDef(AS.fieldTypes.multi, 'Channels', 'multi_enum', { enum_options: [opt('4011', 'Web', 'blue'), opt('4012', 'Print', 'warm-gray'), opt('4013', 'Social', 'hot-pink')] }),
  date: cfDef(AS.fieldTypes.date, 'Go-live', 'date'),
  people: cfDef(AS.fieldTypes.people, 'Reviewers', 'people'),
  formula: cfDef(AS.fieldTypes.formula, 'Weighted budget', 'number', { is_formula_field: true, precision: 2, format: 'number' }),
  reference: cfDef(AS.fieldTypes.reference, 'Related', 'reference'),
  unknown: cfDef(AS.fieldTypes.unknown, 'Client rating', 'star_rating'),
  customId: cfDef(AS.fieldTypes.customId, 'Ticket ID', 'text', { id_prefix: 'WEB' }),
};

const setting = (def: any) => ({ gid: `s${def.gid}`, resource_type: 'custom_field_setting', custom_field: def });
const mem = (project: string, section: string, sectionName: string, projectName: string) => ({ project: { gid: project, name: projectName, resource_type: 'project' }, section: { gid: section, name: sectionName, resource_type: 'section' } });
const task = (gid: string, name: string, extra: Record<string, unknown> = {}) => ({
  gid, resource_type: 'task', name, notes: '', completed: false, completed_at: null, created_at: '2026-10-01T09:00:00.000Z', modified_at: '2026-11-02T10:30:00.000Z',
  due_on: null, start_on: null, num_subtasks: 0, resource_subtype: 'default_task', assignee: null, tags: [], memberships: [], parent: null, dependencies: [], custom_fields: [],
  permalink_url: `https://app.asana.com/0/0/${gid}`, ...extra,
});
const story = (gid: string, text: string, by: any, at: string, sub = 'comment_added') => ({ gid, resource_type: 'story', type: sub === 'comment_added' ? 'comment' : 'system', resource_subtype: sub, text, created_at: at, created_by: { gid: by.gid, name: by.name, ...(by.email ? { email: by.email } : {}) } });

/** The generated workspace: 3 projects, 7 tasks, a task in two projects, a subtask tree, a dependency across projects, comments, files. */
function build(extraTasks: number): AsanaFake['data'] {
  const ann = { ...PEOPLE.ann };
  const bob = { ...PEOPLE.bob };
  const cy = { ...PEOPLE.cy };
  const P = { website: 'Website relaunch', brand: 'Brand refresh', office: 'Office admin' };
  const projects: Record<string, any> = {
    [AS.website]: { gid: AS.website, resource_type: 'project', name: P.website, notes: 'Everything for the new site.', color: 'light-green', start_on: '2026-10-01', due_on: '2027-03-01', owner: { ...ann }, team: { gid: AS.teamDelivery, name: 'Delivery' }, workspace: { gid: AS.workspace, name: 'Harbour Studio' }, custom_field_settings: [DEFS.text, DEFS.number, DEFS.enum, DEFS.multi, DEFS.date, DEFS.people, DEFS.formula, DEFS.reference, DEFS.unknown, DEFS.customId].map(setting) },
    [AS.brand]: { gid: AS.brand, resource_type: 'project', name: P.brand, notes: '', color: 'none', start_on: null, due_on: null, owner: null, team: { gid: AS.teamDelivery, name: 'Delivery' }, workspace: { gid: AS.workspace, name: 'Harbour Studio' }, custom_field_settings: [setting(DEFS.enum)] },
    [AS.office]: { gid: AS.office, resource_type: 'project', name: P.office, notes: '', color: null, start_on: null, due_on: null, owner: null, team: { gid: AS.teamOffice, name: 'Back office' }, workspace: { gid: AS.workspace, name: 'Harbour Studio' }, custom_field_settings: [] },
  };
  const sec = (gid: string, name: string) => ({ gid, name, resource_type: 'section' });
  const sections = {
    [AS.website]: [sec('2101', 'Backlog'), sec('2102', 'In progress'), sec('2103', 'Review'), sec('2104', 'Done')],
    [AS.brand]: [sec('2111', 'To do'), sec('2112', 'Doing')],
    [AS.office]: [sec('2121', 'Open')],
  };
  const w = (s: string, n: string) => mem(AS.website, s, n, P.website);
  const b = (s: string, n: string) => mem(AS.brand, s, n, P.brand);
  const o = (s: string, n: string) => mem(AS.office, s, n, P.office);
  const cf = (def: any, extra: Record<string, unknown>) => ({ gid: def.gid, resource_type: 'custom_field', name: def.name, resource_subtype: def.resource_subtype, ...extra });
  const tasks: Record<string, any> = {
    [AS.root]: task(AS.root, 'Sitemap and wireframes', {
      notes: 'Plan the sitemap.\n\nThen the wireframes.', assignee: ann, due_on: '2027-01-15', start_on: '2027-01-04', tags: [{ gid: '6001', name: 'design', color: 'dark-pink', resource_type: 'tag' }], memberships: [w('2102', 'In progress')],
      num_subtasks: 2, dependencies: [{ gid: AS.blocker, resource_type: 'task' }],
      custom_fields: [
        cf(DEFS.text, { text_value: 'ACME-7', display_value: 'ACME-7' }),
        cf(DEFS.number, { number_value: 12500.5, display_value: '12500.50' }),
        cf(DEFS.enum, { enum_value: { gid: '4001', name: 'High', color: 'red' }, display_value: 'High' }),
        cf(DEFS.multi, { multi_enum_values: [{ gid: '4011', name: 'Web', color: 'blue' }, { gid: '4013', name: 'Social', color: 'hot-pink' }], display_value: 'Web, Social' }),
        cf(DEFS.date, { date_value: { date: '2027-02-01' }, display_value: '2027-02-01' }),
        cf(DEFS.people, { people_value: [ann, bob], display_value: 'Ann Fixture, Bob Fixture' }),
        cf(DEFS.formula, { number_value: 15000.6, display_value: '15000.60' }),
        cf(DEFS.reference, { display_value: 'Brand refresh' }),
        cf(DEFS.unknown, { number_value: 4, display_value: '4' }),
        cf(DEFS.customId, { display_value: 'WEB-12', text_value: null }),
        { gid: '3099', resource_type: 'custom_field', name: 'Internal flag', resource_subtype: 'text', text_value: 'x', display_value: 'x' },
      ],
    }),
    [AS.subA]: task(AS.subA, 'Homepage wireframe', { completed: true, completed_at: '2026-12-01T08:00:00.000Z', parent: { gid: AS.root }, memberships: [w('2102', 'In progress')], num_subtasks: 1, assignee: ann }),
    [AS.subB]: task(AS.subB, 'Footer wireframe', { parent: { gid: AS.root }, assignee: cy }),
    [AS.subDeep]: task(AS.subDeep, 'Hero variants', { parent: { gid: AS.subA }, notes: 'Three options.' }),
    [AS.multi]: task(AS.multi, 'Brand colours in the CMS', { notes: 'Use the new palette.', memberships: [w('2103', 'Review'), b('2112', 'Doing')], assignee: bob, custom_fields: [cf(DEFS.enum, { enum_value: { gid: '4002', name: 'Medium', color: 'yellow-orange' }, display_value: 'Medium' })] }),
    [AS.blocker]: task(AS.blocker, 'Content audit', { completed: true, completed_at: '2026-12-20T10:00:00.000Z', memberships: [w('2104', 'Done')] }),
    [AS.dependent]: task(AS.dependent, 'Logo variants', { memberships: [b('2111', 'To do')], dependencies: [{ gid: AS.multi, resource_type: 'task' }], custom_fields: [cf(DEFS.enum, { enum_value: { gid: '4003', name: 'Low', color: 'blue-green' }, display_value: 'Low' })] }),
    '5005': task('5005', 'Renew insurance', { notes: 'Call the broker.', memberships: [o('2121', 'Open')], due_on: '2027-01-31' }),
    '5006': task('5006', 'Order stationery', { memberships: [o('2121', 'Open')], assignee: cy }),
  };
  const projectTasks: Record<string, string[]> = { [AS.website]: [AS.root, AS.multi, AS.blocker], [AS.brand]: [AS.multi, AS.dependent], [AS.office]: ['5005', '5006'] };
  for (let i = 0; i < extraTasks; i++) {
    const gid = String(7000 + i);
    tasks[gid] = task(gid, `Filing ${i + 1}`, { memberships: [o('2121', 'Open')] });
    projectTasks[AS.office]!.push(gid);
  }
  const stories: Record<string, any[]> = {
    [AS.multi]: [
      story('8001', 'Bob assigned this to you', bob, '2026-11-03T09:00:00.000Z', 'assigned'),
      story('8002', 'Is the contrast on the palette checked?', ann, '2026-11-04T09:30:00.000Z'),
      story('8003', 'Yes, AA on every pair.', bob, '2026-11-04T11:00:00.000Z'),
      story('8004', 'Great, ship it.', ann, '2026-11-05T08:15:00.000Z'),
    ],
    [AS.root]: [story('8010', 'Kick-off notes are in the folder.', ann, '2026-10-02T09:00:00.000Z')],
  };
  const attachments: Record<string, any[]> = {
    [AS.multi]: [
      { gid: '8501', resource_type: 'attachment', name: 'sample.png', resource_subtype: 'asana', size: 0, file: 'sample.png' },
      { gid: '8502', resource_type: 'attachment', name: 'sample.pdf', resource_subtype: 'asana', size: 0, file: 'sample.pdf' },
      { gid: '8503', resource_type: 'attachment', name: 'Brand folder', resource_subtype: 'gdrive', size: null, file: null },
    ],
    [AS.dependent]: [{ gid: '8511', resource_type: 'attachment', name: 'notes.md', resource_subtype: 'asana', size: 0, file: 'notes.md' }],
  };
  for (const list of Object.values(attachments)) for (const a of list) if (a.file) a.size = readFileSync(resolve(FILES, a.file)).length;
  return { projects, sections, projectTasks, tasks, stories, attachments };
}

/** Asana's `opt_fields`: keep gid and resource_type, and only the dotted paths asked for. */
function pick(value: any, paths: string[]): any {
  if (Array.isArray(value)) return value.map((v) => pick(v, paths));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, any> = {};
  for (const k of ['gid', 'resource_type']) if (k in value) out[k] = value[k];
  const byHead = new Map<string, string[]>();
  for (const p of paths) {
    const [head, ...rest] = p.split('.');
    byHead.set(head!, [...(byHead.get(head!) ?? []), ...(rest.length ? [rest.join('.')] : [])]);
  }
  for (const [head, rest] of byHead) {
    if (!(head in value)) continue;
    const v = value[head];
    out[head] = rest.length && v !== null && typeof v === 'object' ? pick(v, rest) : v;
  }
  return out;
}

export function makeAsanaFake(opts: { token: string; extraTasks?: number }): AsanaFake {
  const data = build(opts.extraTasks ?? 0);
  const countOverride: AsanaFake['countOverride'] = {};
  const requests: FakeRequest[] = [];
  const extraFiles: AsanaFake['extraFiles'] = {};
  const issuedUrls: string[] = [];
  const issuedAt = new Map<string, number>();
  let limited = 0;
  let retryAfter = 2;
  let letThrough = 0;
  let failing = 0;
  let fileStatus: number | null = null;
  let urlTtl = 3;
  let pageCap: number | null = null;
  let offsetGen = 0;
  let seq = 0;

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const errors = (status: number, message: string) => json({ errors: [{ message, help: 'For more information on API status codes and how to handle them, read the docs on errors: https://developers.asana.com/docs/errors' }] }, status);
  const fields = (url: URL) => (url.searchParams.get('opt_fields') ?? '').split(',').filter(Boolean);

  /** One page of a list, by Asana's rules. */
  const paged = (url: URL, all: any[]) => {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 100) || 100, 100, pageCap ?? 100);
    const off = url.searchParams.get('offset');
    const parsed = off === null ? null : /^off_(\d+)_g(\d+)$/.exec(off);
    if (off !== null && (!parsed || Number(parsed[2]) !== offsetGen)) return errors(400, 'offset: Your pagination token is invalid or has expired.');
    const start = parsed ? Number(parsed[1]) : 0;
    const slice = all.slice(start, start + limit);
    const more = start + limit < all.length;
    const f = fields(url);
    return json({ data: slice.map((x) => pick(x, f)), next_page: more ? { offset: `off_${start + limit}_g${offsetGen}`, path: `${url.pathname}?offset=off_${start + limit}_g${offsetGen}`, uri: `https://app.asana.com${url.pathname}?offset=off_${start + limit}_g${offsetGen}` } : null });
  };
  const taskCount = (gid: string) => (gid in countOverride ? countOverride[gid] : (data.projectTasks[gid]?.length ?? 0));

  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const req: FakeRequest = { host: url.host, path: url.pathname, query: url.searchParams, authorization: headers['authorization'] ?? null, headers, seq: ++seq };
    requests.push(req);

    if (url.host === 'attachments.asana.com') {
      if (fileStatus) return new Response('gone', { status: fileStatus });
      const issued = issuedAt.get(`${url.pathname}${url.search}`);
      if (issued === undefined || seq - issued > urlTtl) return new Response('<Error>Request has expired</Error>', { status: 403 });
      const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const extra = extraFiles[name];
      if (extra) return new Response(new Uint8Array(extra.body), { status: 200, headers: { 'content-type': extra.type } });
      try {
        const ext = name.split('.').pop() ?? '';
        return new Response(new Uint8Array(readFileSync(resolve(FILES, name))), { status: 200, headers: { 'content-type': MIME[ext] ?? 'application/octet-stream' } });
      } catch {
        return new Response('not found', { status: 404 });
      }
    }
    if (url.host !== 'app.asana.com') return new Response('unexpected host', { status: 500 });

    if (failing > 0) { failing--; throw new TypeError('fake network failure'); }
    if (req.authorization !== `Bearer ${opts.token}`) return errors(401, 'Not Authorized');
    if (letThrough > 0) letThrough--;
    else if (limited > 0) { limited--; return json({ errors: [{ message: 'You have exceeded the rate limit.' }] }, 429, { 'retry-after': String(retryAfter) }); }

    const p = url.pathname.replace(/^\/api\/1\.0/, '');
    if (p === '/users/me') return json({ data: pick({ gid: PEOPLE.ann.gid, resource_type: 'user', name: PEOPLE.ann.name }, fields(url)) });
    if (p === '/workspaces') return paged(url, [{ gid: AS.workspace, resource_type: 'workspace', name: 'Harbour Studio', is_organization: true }]);
    let m = p.match(/^\/organizations\/(\d+)\/teams$/);
    if (m) return m[1] === AS.workspace ? paged(url, [{ gid: AS.teamDelivery, resource_type: 'team', name: 'Delivery' }, { gid: AS.teamOffice, resource_type: 'team', name: 'Back office' }]) : errors(404, 'organization: Unknown object');
    m = p.match(/^\/workspaces\/(\d+)\/projects$/);
    if (m) return m[1] === AS.workspace ? paged(url, Object.values(data.projects)) : errors(403, 'workspace: Not a recognized ID');
    m = p.match(/^\/teams\/(\d+)\/projects$/);
    if (m) return paged(url, Object.values(data.projects).filter((x: any) => x.team?.gid === m![1]));
    m = p.match(/^\/projects\/(\d+)$/);
    if (m) return data.projects[m[1]!] ? json({ data: pick(data.projects[m[1]!], fields(url)) }) : errors(404, 'project: Unknown object');
    m = p.match(/^\/projects\/(\d+)\/sections$/);
    if (m) return data.sections[m[1]!] ? paged(url, data.sections[m[1]!]!) : errors(404, 'project: Unknown object');
    m = p.match(/^\/projects\/(\d+)\/task_counts$/);
    if (m) return data.projects[m[1]!] ? json({ data: pick({ num_tasks: taskCount(m[1]!) }, fields(url)) }) : errors(404, 'project: Unknown object');
    m = p.match(/^\/projects\/(\d+)\/tasks$/);
    if (m) return data.projectTasks[m[1]!] ? paged(url, data.projectTasks[m[1]!]!.map((g) => data.tasks[g])) : errors(404, 'project: Unknown object');
    m = p.match(/^\/tasks\/(\d+)\/subtasks$/);
    if (m) return data.tasks[m[1]!] ? paged(url, Object.values(data.tasks).filter((t: any) => t.parent?.gid === m![1])) : errors(404, 'task: Unknown object');
    m = p.match(/^\/tasks\/(\d+)\/stories$/);
    if (m) return data.tasks[m[1]!] ? paged(url, data.stories[m[1]!] ?? []) : errors(404, 'task: Unknown object');
    if (p === '/attachments') {
      const parent = url.searchParams.get('parent') ?? '';
      if (!data.tasks[parent]) return errors(404, 'parent: Unknown object');
      const rows = (data.attachments[parent] ?? []).map((a: any) => {
        const download = a.url ? a.url : a.resource_subtype === 'asana' && a.file ? `https://attachments.asana.com/files/${a.gid}/${encodeURIComponent(a.file)}?sig=${seq}` : null;
        if (download) { issuedUrls.push(download); issuedAt.set(`${new URL(download).pathname}${new URL(download).search}`, seq); }
        return { gid: a.gid, resource_type: 'attachment', name: a.name, resource_subtype: a.resource_subtype, ...(a.resource_subtype === 'asana' ? { size: a.size } : {}), download_url: download, host: a.resource_subtype };
      });
      return paged(url, rows);
    }
    return errors(404, 'Route not found');
  }) as typeof fetch;

  return {
    transport, requests, token: opts.token, data, countOverride, issuedUrls, extraFiles,
    apiCalls: () => requests.filter((r) => r.host === 'app.asana.com'),
    fileCalls: () => requests.filter((r) => r.host !== 'app.asana.com'),
    rateLimitNext: (n, secs = 2) => { limited = n; retryAfter = secs; letThrough = 0; },
    rateLimitAfter: (k, n) => { letThrough = k; limited = n; },
    failNext: (n) => { failing = n; },
    setFileStatus: (s) => { fileStatus = s; },
    setUrlTtl: (n) => { urlTtl = n; },
    setPageCap: (n) => { pageCap = n; },
    expireOffsets: () => { offsetGen++; },
  };
}
