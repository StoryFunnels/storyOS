import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { B, FILE_HOST, WS_PINEWOOD, makeMondayFake } from './helpers/monday-fake';
import type { MondayFake } from './helpers/monday-fake';
import { ConnectionsService } from '../src/connections/connections.service';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import type { ConnectionFetcher } from '../src/connections/providers/types';
import { MondayImportService } from '../src/monday-import/monday-import.service';
import { MondayImportSource } from '../src/monday-import/monday-import-source';
import { DB } from '../src/db/db.module';
import { memberships } from '../src/db/schema';
import { and, eq } from 'drizzle-orm';
import type { ImportContext } from '../src/imports/import-source';
import { DocumentsService } from '../src/documents/documents.service';
import { CREDENTIAL_REFUSAL } from '../src/imports/credential-guard';
import { COLUMN_TYPES, NOT_IMPORTED, SCALAR_DESTINATIONS, planColumns } from '../src/monday-import/monday-mapping';
import { relationSpecsOf } from '../src/monday-import/monday-plan';
import type { BoardPlan } from '../src/monday-import/monday-plan';
import { MARK, TITLES, captureLogs, idsOf, expectNoTitleInLogs, expectSpacesShape, expectTitleLines, failWritesOf } from './helpers/report-titles';
import type { ReportLike } from './helpers/report-titles';
import { SpacesService } from '../src/workspaces/spaces.service';
import type { MdColumn } from '../src/monday-import/monday-types';

/**
 * Ticket #1506 - the monday.com importer, through the REAL routes of the shared import shell (ticket #1503) and the REAL MCP tool, against a FAKE
 * monday.com generated in code from monday.com's PUBLIC developer documentation (test/helpers/monday-fake.ts).
 *
 * WHAT THIS PROVES, AND WHAT IT CANNOT. The fake answers the DOCUMENTED shapes and the documented limits, with a clock the test owns. NO REAL
 * monday.com ACCOUNT, TOKEN OR WORKSPACE WAS USED: "tested against a real sample workspace" is NOT met. Everything below proves the importer's
 * behaviour on documented shapes; NOTHING HERE PROVES THE LIVE API ANSWERS WITH THESE SHAPES (test/fixtures/monday/README.md lists the answers most
 * likely to differ). The token is built at runtime and is fake; every item and person is invented Pinewood data.
 */
vi.setConfig({ testTimeout: 180_000 });

const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
const { pool } = connectTestDb();
const TOKEN = `mdy-${randomBytes(24).toString('base64url')}`;
const SMALL = [`workspace:${WS_PINEWOOD}`, `board:${B.office}`];
const BIG = [`board:${B.big}`];

let app: NestFastifyApplication;
let owner: { token: string; email: string };
let baseUrl: string;
let svc: MondayImportService;
let fake: MondayFake;

const api = (token: string, ws: string, method: string, url: string, payload?: unknown) => call(app, token, method, `/workspaces/${ws}${url}`, payload);
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
const count = async (text: string, params: unknown[] = []) => Number((await q<{ n: string }>(text, params))[0]!.n);

async function freshWorkspace(label: string, opts: { connect?: boolean; member?: boolean } = {}) {
  const ws = (await call(app, owner.token, 'POST', '/workspaces', { name: `Pinewood ${label}` })).json().id as string;
  let member: Person | null = null;
  if (opts.member !== false) member = await joinAs(app, owner.token, ws, `Pinewood ${label} Avery`, 'member');
  if (opts.connect !== false) {
    const res = await api(owner.token, ws, 'POST', '/connections', { provider: 'monday', name: 'monday.com', auth: { api_key: TOKEN } });
    expect(res.statusCode, res.body).toBe(201);
  }
  await app.get(MembersProjectionSubscriber).settle(ws); // the Members projection creates its system database in the background (ticket #1542)
  if (member) fake.users[11]!.email = member.email; // the fake's first person IS this member (matched by email); the second is not
  return { ws, member };
}

const preview = (ws: string, items: string[] = SMALL, options?: Record<string, string | number | boolean>) =>
  api(owner.token, ws, 'POST', '/imports/previews', { source: 'monday', items, ...(options ? { options } : {}) });
const begin = (ws: string, previewId: string) => api(owner.token, ws, 'POST', '/imports', { preview_id: previewId });

/** preview, start, wait: the whole thing a person does, returning the report. */
async function runImport(ws: string, options?: Record<string, string | number | boolean>, between?: () => void, items: string[] = SMALL) {
  const p = await preview(ws, items, options);
  expect(p.statusCode, p.body).toBe(200);
  between?.();
  const s = await begin(ws, p.json().preview_id);
  expect(s.statusCode, s.body).toBe(202);
  await svc.settled(ws);
  const runId = s.json().run_id as string;
  const status = (await api(owner.token, ws, 'GET', `/imports/runs/monday/${runId}`)).json();
  const report = (await api(owner.token, ws, 'GET', `/imports/runs/monday/${runId}/report`)).json();
  return { preview: p.json(), runId, status, report };
}

const databasesOf = (ws: string) => q<{ id: string; name: string }>('select d.id, d.name from databases d where d.workspace_id = $1 and d.system_key is null and d.deleted_at is null order by d.name', [ws]);
const fieldOf = async (ws: string, db: string, name: string) =>
  (await q<{ id: string; type: string; config: Record<string, unknown> }>('select f.id, f.type, f.config from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = $2 and f.display_name = $3 and f.deleted_at is null', [ws, db, name]))[0];
const valueOf = async (ws: string, db: string, title: string, field: string) => {
  const f = await fieldOf(ws, db, field);
  const r = await q<{ v: unknown }>('select r.values -> $1 v from records r join databases d on d.id = r.database_id where d.workspace_id = $2 and d.name = $3 and r.title = $4 and r.deleted_at is null', [f!.id, ws, db, title]);
  return r[0]?.v ?? null;
};
const recordCount = (ws: string, db: string) => count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = $2 and r.deleted_at is null', [ws, db]);
const optionLabels = async (fieldId: string) => (await q<{ label: string; category: string | null }>('select label, category from select_options where field_id = $1 order by position', [fieldId]));

/** Everything a run leaves behind, in a form two runs can be compared in: record names with their monday ids, fields, and links by NAME. */
async function snapshot(ws: string) {
  const out: Record<string, unknown> = {};
  for (const d of await databasesOf(ws)) {
    const fieldsOf = await q<{ display_name: string; type: string }>('select display_name, type from fields where database_id = $1 and deleted_at is null order by display_name', [d.id]);
    const recs = await q<{ title: string; at: string | null }>(
      `select r.title, r.values ->> (select f.id::text from fields f where f.database_id = r.database_id and f.display_name = 'monday ID' and f.deleted_at is null) as at
       from records r where r.database_id = $1 and r.deleted_at is null order by 2`, [d.id]);
    out[d.name] = { fields: fieldsOf.map((f) => `${f.display_name}:${f.type}`), records: recs.map((r) => `${r.title}|${r.at}`) };
  }
  const links = await q<{ a: string; b: string; rel: string }>(
    `select fa.display_name || '>' || fb.display_name as rel, ra.title || '#' || ra.number as a, rb.title || '#' || rb.number as b
       from record_links l join relations rel on rel.id = l.relation_id join fields fa on fa.id = rel.field_a_id join fields fb on fb.id = rel.field_b_id
       join records ra on ra.id = l.from_record_id join records rb on rb.id = l.to_record_id
      where rel.workspace_id = $1 and ra.deleted_at is null order by 1, 2, 3`, [ws]);
  out['links'] = links.map((l) => `${l.rel}: ${l.a} -> ${l.b}`);
  return out;
}

/** Every table whose growth a dry run would betray, as one comparable object. */
async function footprint(ws: string) {
  return {
    spaces: await count('select count(*) n from spaces where workspace_id = $1', [ws]),
    databases: await count('select count(*) n from databases where workspace_id = $1 and system_key is null', [ws]),
    fields: await count('select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    records: await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    relations: await count('select count(*) n from relations where workspace_id = $1', [ws]),
    links: await count('select count(*) n from record_links l join relations r on r.id = l.relation_id where r.workspace_id = $1', [ws]),
    comments: await count('select count(*) n from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws]),
    attachments: await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws]),
    files: await count('select count(*) n from workspace_files where workspace_id = $1', [ws]),
    invites: await count('select count(*) n from invites where workspace_id = $1', [ws]),
    memberships: await count('select count(*) n from memberships where workspace_id = $1', [ws]),
    state: (await q<{ s: unknown }>("select settings -> 'monday_imports' as s from workspaces where id = $1", [ws]))[0]!.s ?? null,
  };
}

beforeAll(async () => {
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'monday Owner');
  // The connection's own token check goes to a stub (the real one would call api.monday.com): the token is the fake's, sent bare.
  const stub: ConnectionFetcher = async (url, init) => {
    const ok = url === 'https://api.monday.com/v2' && (init.headers as Record<string, string>)?.authorization === TOKEN;
    return { status: ok ? 200 : 401, json: async () => ({ data: { me: { id: '1' } } }), text: async () => '' };
  };
  app.get(ConnectionsService).fetcher = stub;
  svc = app.get(MondayImportService);
}, 240_000);
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  fake = makeMondayFake({ token: TOKEN });
  svc.seams = { transport: fake.transport, sleep: fake.sleep, now: () => fake.clock.now, minIntervalMs: 0 };
});

describe('connecting, listing and the dry run', () => {
  it('says where to connect while monday.com is not connected, and reads nothing', async () => {
    const { ws } = await freshWorkspace('not connected', { connect: false, member: false });
    const sources = (await api(owner.token, ws, 'GET', '/imports/sources')).json();
    const m = (sources.sources ?? sources).find((s: { source: string }) => s.source === 'monday');
    expect(m).toMatchObject({ source: 'monday', allowed: true, connected: false, selection: 'items' });
    expect(m.connect_url).toMatch(/\/settings\/integrations\/monday$/);
    const p = await preview(ws);
    expect(p.statusCode).toBe(409);
    expect(p.body).toContain('settings/integrations/monday');
    expect(fake.requests).toHaveLength(0);
  });

  it('lists workspaces and boards with monday.com\'s own item counts, leaves out the hidden subitem board, and sends the token bare to api.monday.com only, with the API version', async () => {
    const { ws } = await freshWorkspace('list', { member: false });
    const res = await api(owner.token, ws, 'GET', '/imports/sources/monday/items');
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json().items as Array<{ id: string; name: string; kind: string; counts: Record<string, number | null> }>;
    expect(items.map((i) => i.id)).toEqual([`workspace:${WS_PINEWOOD}`, `board:${B.projects}`, `board:${B.visits}`, 'workspace:main', `board:${B.office}`, `board:${B.big}`]);
    expect(items.find((i) => i.id === `board:${B.projects}`)).toMatchObject({ kind: 'board', counts: { items: 4 } });
    expect(items.find((i) => i.id === 'workspace:main')).toMatchObject({ kind: 'workspace', name: 'Main workspace', counts: { boards: 2, items: 233 } });
    expect(fake.apiCalls().length).toBeGreaterThan(0);
    for (const r of fake.requests) {
      expect(r.host).toBe('api.monday.com');
      expect(r.authorization).toBe(TOKEN);
      expect(r.apiVersion).toBe('2026-10');
    }
  });

  it('a dry run writes nothing at all, and reports the mapping, the counts, the standing not-imported list and an API-call and complexity estimate', async () => {
    const { ws } = await freshWorkspace('dry run');
    const before = await footprint(ws);
    const res = await preview(ws);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(await footprint(ws)).toEqual(before);
    expect(body).toMatchObject({ source: 'monday', total: 10, writes_nothing: true });
    expect(body.counts).toMatchObject({ workspaces: 2, boards: 3, 'Projects: items': 4, 'Visits: items': 3, 'Office: items': 3 });
    const mapped = (body.mapping as Array<{ from: string; to: string }>).map((m) => `${m.from} => ${m.to}`).join('\n');
    expect(mapped).toContain('Workspace "Pinewood Studio" => a StoryOS space');
    expect(mapped).toContain('workflow field "Stage"');
    expect(mapped).toContain('Projects subitems');
    const wont = (body.will_not_come_across as string[]).join('\n');
    for (const n of NOT_IMPORTED) expect(wont).toContain(n.what);
    expect(wont).toContain('Mystery gadget');
    expect(wont).toContain('Approve');
    expect(wont).toContain('Old notes');
    expect(wont).toMatch(/Total with VAT[^\n]*not recalculated/);
    expect(body.detail.api_calls.import_estimate).toBeGreaterThan(body.detail.api_calls.preview);
    expect(body.detail.complexity.sample).toMatchObject({ board: 'Projects' });
    expect(body.detail.complexity.estimated_points_for_the_import).toBeGreaterThan(0);
    expect(body.detail.daily_call_limits).toContain('Free 200');
  });

  it('refuses an id that is not one without echoing it, an unknown option, a board of subitems and a board the token cannot see', async () => {
    const { ws } = await freshWorkspace('refusals', { member: false });
    const bad = await preview(ws, ['board:12; drop']);
    expect(bad.statusCode).toBe(422);
    expect(bad.body).not.toContain('drop');
    expect((await preview(ws, [`board:${B.projects}`], { nope: 1 })).statusCode).toBe(422);
    const sub = await preview(ws, [`board:${B.projectSubs}`]);
    expect(sub.statusCode).toBe(422);
    expect(sub.body).toContain('subitems');
    expect((await preview(ws, ['board:424242'])).statusCode).toBe(422);
    expect((await preview(ws, ['board:main'])).statusCode).toBe(422);
  });

  it('warns when the call budget is smaller than the run needs', async () => {
    const { ws } = await freshWorkspace('budget warning', { member: false });
    const p = await preview(ws, BIG, { max_api_calls: 5 });
    expect(p.statusCode, p.body).toBe(200);
    expect((p.json().will_not_come_across as string[]).join('\n')).toMatch(/its limit is 5/);
  });
});

describe('a full import', () => {
  let ws: string;
  let member: Person;
  let runId: string;
  let report: any;
  let status: any;
  let first: Awaited<ReturnType<typeof footprint>>;
  let preRun: Awaited<ReturnType<typeof footprint>>;
  let ran: MondayFake;
  const noToken = (v: unknown) => expect(JSON.stringify(v)).not.toContain(TOKEN);

  beforeAll(async () => {
    fake = makeMondayFake({ token: TOKEN });
    ran = fake;
    svc.seams = { transport: fake.transport, sleep: fake.sleep, now: () => fake.clock.now, minIntervalMs: 0 };
    const made = await freshWorkspace('full');
    ws = made.ws;
    member = made.member!;
    preRun = await footprint(ws);
    const result = await runImport(ws);
    runId = result.runId;
    report = result.report;
    status = result.status;
    first = await footprint(ws);
  }, 180_000);

  it('finishes, with every item in, the API calls counted, and monday.com\'s own count checked for every board', () => {
    expect(status.state).toBe('done');
    expect(report.state).toBe('done');
    expect(report.counts).toMatchObject({ items: 10, subitems: 3, boards: 3 });
    expect(report.counts.api_calls).toBeGreaterThan(5);
    expect(report.counts.complexity_points_charged).toBeGreaterThan(0);
    expect(report.counts.boards_count_mismatch).toBeUndefined();
    expect(report.problems.filter((p: string) => /monday.com says it holds/.test(p))).toEqual([]);
    expect(report.detail.boards).toEqual(expect.arrayContaining([{ workspace: 'Pinewood Studio', board: 'Projects', items: 4, subitems: 3, monday_count: 4 }]));
  });

  it('makes a space per monday.com workspace and a database per board, one more for the subitems, and names the spaces in the report (ticket #1558)', async () => {
    expect((await databasesOf(ws)).map((d) => d.name)).toEqual(['Office', 'Projects', 'Projects subitems', 'Visits']);
    const spaces = await q<{ id: string; name: string }>("select id, name from spaces where workspace_id = $1 and name in ('Pinewood Studio', 'Main workspace') order by name desc", [ws]);
    expect(spaces).toHaveLength(2);
    expect(report.detail.spaces).toEqual([{ id: spaces[1]!.id, name: 'Main workspace' }, { id: spaces[0]!.id, name: 'Pinewood Studio' }]); // the order the run took its boards: board 5003 (main workspace) sorts before workspace 7001
    expect(Object.keys(report.detail)).toEqual(['boards', 'attachments', 'comments', 'people', 'api_calls', 'spaces']);
  });

  it('turns the first status column into a workflow (done is finished, everything else in progress), the second into a select, groups into a select', async () => {
    const stage = await fieldOf(ws, 'Projects', 'Stage');
    expect(stage!.type).toBe('workflow');
    expect(await optionLabels(stage!.id)).toEqual([{ label: 'Working on it', category: 'started' }, { label: 'Done', category: 'completed' }, { label: 'Stuck', category: 'started' }, { label: 'Not started', category: 'started' }]);
    expect((await fieldOf(ws, 'Projects', 'Health'))!.type).toBe('select');
    const group = await fieldOf(ws, 'Projects', 'Group');
    expect(group!.type).toBe('select');
    expect((await optionLabels(group!.id)).map((o) => o.label)).toEqual(['Active', 'Later']);
    const stageId = await valueOf(ws, 'Projects', 'Bridge survey', 'Stage');
    expect((await q<{ label: string }>('select label from select_options where id = $1', [stageId]))[0]!.label).toBe('Working on it');
  });

  it('maps the scalar columns: numbers, dates (time cut and counted), timeline as two dates, tags, dropdown, checkbox, link, email, phone, rating, long text', async () => {
    const v = (field: string) => valueOf(ws, 'Projects', 'Bridge survey', field);
    expect(await v('Budget')).toBe(1000.5);
    expect(await v('Due')).toBe('2026-03-01');
    expect(await v('Schedule (start)')).toBe('2026-01-05');
    expect(await v('Schedule (end)')).toBe('2026-02-10');
    expect(await v('Urgent')).toBe(true);
    expect(await v('Site')).toBe('https://example.com/site');
    expect(await v('Contact')).toBe('client@example.com');
    expect(await v('Phone')).toBe('+15550100');
    expect(await v('Stars')).toBe(4);
    expect(await v('Notes')).toBe('Notes for Bridge survey');
    expect((await fieldOf(ws, 'Projects', 'Tags'))!.type).toBe('multi_select');
    const tags = (await v('Tags')) as string[];
    expect((await q<{ label: string }>('select label from select_options where id = any($1)', [tags])).map((t) => t.label).sort()).toEqual(['alpha', 'beta']);
    expect((await fieldOf(ws, 'Projects', 'Kind'))!.type).toBe('multi_select');
    expect(report.counts.dates_with_a_time_cut_to_the_day).toBe(1);
  });

  it('copies formulas and mirrors as plain text flagged in the report, and drops the button, an unknown type and an archived column BY NAME', async () => {
    expect((await fieldOf(ws, 'Projects', 'Total with VAT'))!.type).toBe('text');
    expect(await valueOf(ws, 'Projects', 'Bridge survey', 'Total with VAT')).toBe('1200.6');
    expect(await valueOf(ws, 'Projects', 'Bridge survey', 'Last visit')).toBe('Visit 1');
    const dropped = (report.did_not_come_across as Array<{ what: string; why: string }>).map((d) => `${d.what} :: ${d.why}`).join('\n');
    expect(dropped).toContain('Total with VAT');
    expect(dropped).toMatch(/Mystery gadget[^\n]*mystery_widget/);
    expect(dropped).toContain('Approve');
    expect(dropped).toContain('Old notes');
    for (const n of NOT_IMPORTED) expect(dropped).toContain(n.what);
    for (const gone of ['Mystery gadget', 'Approve', 'Old notes']) expect(await fieldOf(ws, 'Projects', gone)).toBeUndefined();
  });

  it('makes ONE relation for the Projects/Visits pair of mirrored connect-boards columns, a dependency relation and a parent relation, none a plain column (ticket #477)', async () => {
    const rels = await q<{ a: string; b: string; card: string }>(
      'select fa.display_name a, fb.display_name b, r.cardinality card from relations r join fields fa on fa.id = r.field_a_id join fields fb on fb.id = r.field_b_id where r.workspace_id = $1 order by 1', [ws]);
    expect(rels.map((r) => `${r.a}|${r.b}`).sort()).toEqual(['Parent item|Subitems', 'Runs after|Runs after (reverse)', 'Visits|Project'].sort());
    expect(rels.find((r) => r.a === 'Parent item')!.card).toBe('one_to_many');
    for (const name of ['Visits', 'Runs after']) expect(await q('select 1 from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = \'Projects\' and f.display_name = $2 and f.type <> \'relation\' and f.deleted_at is null', [ws, name])).toEqual([]);
    expect(SCALAR_DESTINATIONS.has('relation')).toBe(false);
  });

  it('writes the links, and both sides agree: Visits to Projects, a dependency, and each subitem under its parent', async () => {
    const links = (await snapshot(ws))['links'] as string[];
    const names = (s: string) => s.replace(/#\d+/g, '');
    const set = new Set(links.map(names));
    for (const l of ['Visits>Project: Bridge survey -> Visit 1', 'Visits>Project: Bridge survey -> Visit 2', 'Visits>Project: Harbour tender -> Visit 3', 'Runs after>Runs after (reverse): Harbour tender -> Bridge survey', 'Runs after>Runs after (reverse): Kitchen refit -> Bridge survey', 'Runs after>Runs after (reverse): Kitchen refit -> Harbour tender', 'Parent item>Subitems: Survey step 1 -> Bridge survey', 'Parent item>Subitems: Order units -> Kitchen refit']) expect(set.has(l), l).toBe(true);
    expect(links.filter((l) => l.startsWith('Parent item')).length).toBe(3);
    expect(await recordCount(ws, 'Projects subitems')).toBe(3);
    expect(await valueOf(ws, 'Projects subitems', 'Survey step 1', 'Hours')).toBe(3);
  });

  it('matches people to EXISTING members by email and invites nobody: an outsider, a guest without an email and a team are reported', async () => {
    const owners = (await valueOf(ws, 'Projects', 'Bridge survey', 'Owner')) as string[];
    expect(owners).toEqual([member.id]);
    expect(first.invites).toBe(preRun.invites); // the one invite is the member's own, made before the run
    expect(first.memberships).toBe(2); // the workspace owner and the one member: the import added nobody
    const text = JSON.stringify(report.did_not_come_across);
    expect(text).toContain('Blake Outsider');
    expect(text).toContain('Guest Without Email');
    expect(text).toMatch(/team/);
    expect(report.detail.people).toMatchObject({ matched_to_members: 1 });
  });

  it('copies updates and replies as comments with their author and date, each once, and a note from an unknown author says so', async () => {
    const rows = await q<{ body: string }>("select c.body::text body from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Projects' and r.title = 'Bridge survey'", [ws]);
    const all = rows.map((r) => r.body).join('\n');
    for (const t of ['First note from Avery', 'Second note from Blake', 'Reply from Avery']) expect(all).toContain(t);
    expect(all).toContain('Blake Outsider');
    expect(all).toContain('from monday.com');
    expect(rows).toHaveLength(3);
    expect(report.detail.comments).toMatchObject({ created: 5, already_there: 0 });
    expect(await count('select count(*) n from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])).toBe(5);
  });

  it('fetches files into StoryOS, byte for byte; a file monday.com listed but did not return is counted; the token never reaches the file host', async () => {
    expect(report.detail.attachments).toMatchObject({ stored: 3, failed: 0 });
    expect(await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])).toBe(3);
    expect(ran.fileCalls().length).toBe(3);
    for (const r of ran.fileCalls()) {
      expect(r.host).toBe(FILE_HOST);
      expect(r.authorization).toBeNull();
      expect(JSON.stringify(r.headers)).not.toContain(TOKEN);
    }
    const cells = JSON.stringify(report.did_not_come_across);
    expect(cells).toMatch(/1 cell\(s\) of Projects\.Drawings/);
  });

  it('never lets the credential reach a log line, the report, the status, the stored run state or any answer', async () => {
    noToken(report);
    noToken(status);
    noToken(first.state);
    noToken((await api(owner.token, ws, 'GET', '/imports/sources')).json());
    expect(JSON.stringify(first.state)).not.toMatch(/X-Amz|public_url|exp=/); // an expiring file address is never stored
  });

  it('writes no description, so one a person wrote in StoryOS survives a second run; a second run updates every item and duplicates nothing: records, relations, links, comments, files', async () => {
    const rec = (await q<{ id: string; database_id: string }>("select r.id, r.database_id from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Projects' and r.title = 'Harbour tender'", [ws]))[0]!;
    await app.get(DocumentsService).put(ws, rec.database_id, rec.id, [{ type: 'paragraph', content: [{ type: 'text', text: 'Written in StoryOS', styles: {} }] }], 0, owner.email ? (await q<{ id: string }>('select id from "user" where email = $1', [owner.email]))[0]!.id : '', 'human');
    const snap = await snapshot(ws);
    fake = makeMondayFake({ token: TOKEN }); // a fresh monday.com holding the same data
    svc.seams = { transport: fake.transport, sleep: fake.sleep, now: () => fake.clock.now, minIntervalMs: 0 };
    fake.users[11]!.email = member.email;
    const again = await runImport(ws);
    expect(again.status.state).toBe('done');
    expect(await snapshot(ws)).toEqual(snap);
    const now = await footprint(ws);
    expect({ ...now, state: null }).toEqual({ ...first, state: null });
    expect(again.report.counts).toMatchObject({ created: 0, updated: 13 });
    expect(again.report.detail.comments).toMatchObject({ created: 0, already_there: 5 });
    expect(again.report.detail.attachments).toMatchObject({ stored: 0, already_there: 3 });
    const doc = await app.get(DocumentsService).get(rec.id);
    expect(JSON.stringify(doc.content)).toContain('Written in StoryOS');
    expect(doc.version).toBe(1);
  });
});

describe('the mapping (pure): what every column type becomes', () => {
  const col = (type: string, extra: Partial<MdColumn> = {}): MdColumn => ({ id: `c_${type}`, title: `T ${type}`, type, settings: {}, archived: false, ...extra });
  const plan = (columns: MdColumn[], ids: string[] = ['1']) => planColumns(columns, { importedBoardIds: new Set(ids), subitems: true });

  it('maps every supported type to what the design says, and a type nobody listed is dropped and named', () => {
    const how = (type: string) => plan([col(type, type === 'board_relation' ? { settings: { boardIds: [1] } } : {})]).fields.map((f) => `${f.how}:${f.type ?? '-'}`);
    expect(how('text')).toEqual(['native:text']);
    expect(how('numbers')).toEqual(['native:number']);
    expect(how('checkbox')).toEqual(['native:checkbox']);
    expect(how('timeline')).toEqual(['native:date', 'native:date']);
    expect(how('link')).toEqual(['native:url']);
    expect(how('email')).toEqual(['native:email']);
    expect(how('people')).toEqual(['collaborator:user']);
    expect(how('file')).toEqual(['attachment:attachment']);
    expect(how('formula')).toEqual(['static_copy:text']);
    expect(how('mirror')).toEqual(['static_copy:text']);
    expect(how('board_relation')).toEqual(['relation:-']);
    expect(how('dependency')).toEqual(['relation:-']);
    for (const t of ['button', 'vote', 'doc', 'auto_number', 'progress', 'creation_log', 'last_updated', 'integration', 'team']) expect(how(t), t).toEqual(['dropped:-']);
    const unknown = plan([col('brand_new_type')]).fields[0]!;
    expect(unknown.how).toBe('dropped');
    expect(unknown.lost).toContain('brand_new_type');
    expect(Object.keys(COLUMN_TYPES).length).toBeGreaterThan(30);
  });

  it('never offers a relation as a plain column destination, and the second status column is a select, a one-choice dropdown a select', () => {
    expect(SCALAR_DESTINATIONS.has('relation')).toBe(false);
    const p = plan([col('status', { id: 's1' }), col('status', { id: 's2', title: 'Second' }), col('dropdown', { id: 'd1', settings: { limit_select: true, limit: 1, labels: [{ id: 1, name: 'A' }] } })]);
    expect(p.fields.map((f) => f.type)).toEqual(['workflow', 'select', 'select']);
  });

  it('drops a connect-boards column to a board that is not part of the import, and says which board', () => {
    const f = plan([col('board_relation', { settings: { boardIds: [777] } })]).fields[0]!;
    expect(f.how).toBe('dropped');
    expect(f.lost).toContain('777');
  });

  const boardPlan = (id: string, cols: MdColumn[]): BoardPlan => ({ info: { id, name: `B${id}`, workspaceId: 'w', workspaceName: 'W', itemsCount: 1 }, fields: planColumns(cols, { importedBoardIds: new Set(['1', '2', '3']), subitems: true }).fields, archived: [], sub: null, subitemsUnreachable: false });
  const rel = (id: string, to: number) => col('board_relation', { id, title: `to ${to}`, settings: { boardIds: [to] } });

  it('pairs two columns that point at each other into ONE relation, and keeps a one-way column, a self relation and two columns between the same pair apart', () => {
    expect(relationSpecsOf([boardPlan('1', [rel('x', 2)]), boardPlan('2', [rel('y', 1)])])).toHaveLength(1);
    expect(relationSpecsOf([boardPlan('1', [rel('x', 2)]), boardPlan('2', [])])).toHaveLength(1);
    expect(relationSpecsOf([boardPlan('1', [rel('x', 1)])]).map((s) => s.cardinality)).toEqual(['many_to_many']);
    expect(relationSpecsOf([boardPlan('1', [rel('x', 2), rel('x2', 2)]), boardPlan('2', [rel('y', 1)])])).toHaveLength(3);
  });
});

describe('a long run: rate limits, paging, a run that is killed, a limit', () => {
  const bigIds = async (ws: string) => (await q<{ at: string }>("select r.values ->> (select f.id::text from fields f where f.database_id = r.database_id and f.display_name = 'monday ID') as at from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Big backlog' and r.deleted_at is null order by 1", [ws])).map((r) => r.at);

  it('reads 230 items in pages of 100 with the cursor monday.com hands back, to the last page, and checks the count', async () => {
    const { ws } = await freshWorkspace('paging', { member: false });
    const p = await preview(ws, BIG, { updates: false });
    const mark = fake.apiCalls().length; // the dry run read one sample page of its own
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const r = { status: (await api(owner.token, ws, 'GET', `/imports/runs/monday/${s.json().run_id}`)).json(), report: (await api(owner.token, ws, 'GET', `/imports/runs/monday/${s.json().run_id}/report`)).json() };
    expect(r.status.state, JSON.stringify(r.status)).toBe('done');
    expect(await recordCount(ws, 'Big backlog')).toBe(230);
    const ops = fake.apiCalls().slice(mark).map((c) => c.op);
    expect(ops.filter((o) => o === 'MondayItemsFirst')).toHaveLength(1);
    expect(ops.filter((o) => o === 'MondayItemsNext')).toHaveLength(2); // 100 + 100 + 30
    expect(r.report.problems).toEqual([]);
  });

  it('waits out a rate-limited answer for the time monday.com names (HTTP 429 or HTTP 200 with errors), asks again, and counts every call it made', async () => {
    const { ws } = await freshWorkspace('rate limit', { member: false });
    const r = await runImport(ws, { updates: false }, () => fake.rateLimitNext(2, 'graphql', 7, 1), [`board:${B.office}`]);
    expect(r.status.state).toBe('done');
    expect(r.report.counts.rate_limited_waits).toBe(2);
    expect(fake.sleeps.filter((s) => s === 7000)).toHaveLength(2); // the wait monday.com asked for, measured on the fake clock, never slept
    expect(r.report.counts.api_calls).toBeGreaterThanOrEqual(fake.apiCalls().length - 5); // every attempt, the refused ones too
    fake.sleeps.length = 0;
    const second = await freshWorkspace('rate limit 429', { member: false });
    const h = await runImport(second.ws, { updates: false }, () => fake.rateLimitNext(1, 'http', 3, 1), [`board:${B.office}`]);
    expect(h.status.state).toBe('done');
    expect(fake.sleeps).toContain(3000);
  });

  it('stays inside the complexity budget: it waits for the window to reset instead of spending calls that would be refused', async () => {
    const { ws } = await freshWorkspace('budget', { member: false });
    svc.seams = { ...svc.seams, pageLimit: 50 };
    const r = await runImport(ws, { updates: false }, () => fake.setBudget(9000), BIG);
    expect(r.status.state, JSON.stringify(r.status)).toBe('done');
    expect(await recordCount(ws, 'Big backlog')).toBe(230);
    expect(fake.maxPointsInWindow()).toBeLessThanOrEqual(9000);
    expect(fake.sleeps.filter((s) => s >= 60_000).length).toBeGreaterThan(0);
    expect(r.report.counts.budget_pauses).toBeGreaterThan(0);
    expect(r.report.counts.rate_limited_waits).toBe(0);
  });

  it('halves the page when one query is over monday.com\'s ceiling, and still brings every item', async () => {
    const { ws } = await freshWorkspace('too complex', { member: false });
    const r = await runImport(ws, { updates: false }, () => fake.setMaxQueryPoints(1500), BIG);
    expect(r.status.state, JSON.stringify(r.status)).toBe('done');
    expect(await recordCount(ws, 'Big backlog')).toBe(230);
    expect(r.report.counts.page_size_reductions).toBeGreaterThanOrEqual(2);
  });

  it('reads a board again from its first page when the saved cursor stops being accepted, and writes nothing twice', async () => {
    const { ws } = await freshWorkspace('cursor', { member: false });
    svc.seams = { ...svc.seams, killAfterPages: 2 };
    const p = await preview(ws, BIG, { updates: false });
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const written = await recordCount(ws, 'Big backlog');
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(230);
    fake.expireCursors(); // the cursor monday.com gave the killed run is no longer accepted
    svc.seams = { ...svc.seams, killAfterPages: undefined };
    fake.clock.now += 10 * 60_000;
    expect(await svc.resumeInterrupted()).toBe(1);
    await svc.settled(ws);
    const status = (await api(owner.token, ws, 'GET', `/imports/runs/monday/${s.json().run_id}`)).json();
    const report = (await api(owner.token, ws, 'GET', `/imports/runs/monday/${s.json().run_id}/report`)).json();
    expect(status.state, JSON.stringify(status)).toBe('done');
    expect(await recordCount(ws, 'Big backlog')).toBe(230);
    expect(new Set(await bigIds(ws)).size).toBe(230);
    expect(report.counts.cursor_restarts).toBe(1);
  });

  it('stops with a clear failure when monday.com keeps refusing, and a second start carries on from where it stopped', async () => {
    const { ws } = await freshWorkspace('keeps refusing', { member: false });
    const p = await preview(ws, BIG, { updates: false });
    fake.rateLimitNext(1000, 'graphql', 1, 1); // let start's own read of the board list through
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const failed = (await api(owner.token, ws, 'GET', `/imports/runs/monday/${s.json().run_id}`)).json();
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/too fast or too costly/);
    fake.rateLimitNext(0);
    const again = await runImport(ws, { updates: false }, undefined, BIG);
    expect(again.status.state).toBe('done');
    expect(again.runId).toBe(s.json().run_id); // the same run, continued
    expect(await recordCount(ws, 'Big backlog')).toBe(230);
  });

  it('stops cleanly at monday.com\'s DAILY limit, says when to carry on, and carries on without a duplicate', async () => {
    const { ws } = await freshWorkspace('daily', { member: false });
    svc.seams = { ...svc.seams, pageLimit: 25 };
    const p = await preview(ws, BIG, { updates: false });
    fake.setDailyAllowance(3);
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const failed = (await api(owner.token, ws, 'GET', `/imports/runs/monday/${s.json().run_id}`)).json();
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/daily limit/i);
    expect(failed.error).toMatch(/midnight UTC/);
    fake.resetDaily();
    const again = await runImport(ws, { updates: false }, undefined, BIG);
    expect(again.status.state).toBe('done');
    expect(new Set(await bigIds(ws)).size).toBe(230);
    expect(await recordCount(ws, 'Big backlog')).toBe(230);
  });

  it('resumes after the process is killed mid-run, and ends exactly where a clean run ends', async () => {
    const clean = await freshWorkspace('clean', { member: false });
    await runImport(clean.ws, { updates: false }, undefined, [...BIG, `board:${B.office}`]);
    const cleanSnap = await snapshot(clean.ws);
    const { ws } = await freshWorkspace('killed', { member: false });
    svc.seams = { ...svc.seams, killAfterPages: 3 };
    const p = await preview(ws, [...BIG, `board:${B.office}`], { updates: false });
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    expect(await recordCount(ws, 'Big backlog')).toBeLessThan(230); // the process died part-way
    const dead = (await q<{ s: { lock: unknown } }>("select settings -> 'monday_imports' s from workspaces where id = $1", [ws]))[0]!.s;
    expect(dead.lock).toBeTruthy();
    svc.seams = { ...svc.seams, killAfterPages: undefined };
    // a restart: the lock's heartbeat is older than the staleness window
    fake.clock.now += 10 * 60_000;
    const resumed = await svc.resumeInterrupted();
    expect(resumed).toBe(1);
    await svc.settled(ws);
    const status = (await api(owner.token, ws, 'GET', `/imports/runs/monday/${s.json().run_id}`)).json();
    expect(status.state).toBe('done');
    expect(await snapshot(ws)).toEqual(cleanSnap);
  });

  it('stops before the call that would pass max_api_calls, says so, and carries on when started again', async () => {
    const { ws } = await freshWorkspace('max calls', { member: false });
    svc.seams = { ...svc.seams, pageLimit: 25 };
    const first = await runImport(ws, { updates: false, max_api_calls: 5 }, undefined, BIG);
    expect(first.status.state).toBe('failed');
    expect(first.status.error).toMatch(/limit of 5/);
    expect(first.report.counts.api_calls).toBeLessThanOrEqual(5);
    const again = await runImport(ws, { updates: false, max_api_calls: 200 }, undefined, BIG);
    expect(again.status.state).toBe('done');
    expect(await recordCount(ws, 'Big backlog')).toBe(230);
  });

  it('says so when monday.com\'s own count disagrees with what was read', async () => {
    const { ws } = await freshWorkspace('mismatch', { member: false });
    fake.boards[B.big]!.items_count = 999;
    const r = await runImport(ws, { updates: false }, undefined, BIG);
    expect(r.report.problems.join('\n')).toMatch(/says it holds 999 items and the import read 230/);
    expect(r.report.counts.boards_count_mismatch).toBe(1);
  });

  it('only an admin may import (the connection screen is admin-only too)', async () => {
    const { ws, member } = await freshWorkspace('roles');
    const res = await api(member!.token, ws, 'POST', '/imports/previews', { source: 'monday', items: BIG });
    expect(res.statusCode).toBe(403);
  });
});

describe('what cannot come across is reported, not hidden', () => {
  it('a file on an address that is not a monday.com file host is never requested, and the run still finishes', async () => {
    const { ws } = await freshWorkspace('foreign host', { member: false });
    fake.setAssetHost('evil.example.net');
    const r = await runImport(ws, { updates: false }, undefined, [`board:${B.projects}`]);
    expect(r.status.state).toBe('done');
    expect(fake.requests.filter((x) => x.host === 'evil.example.net')).toHaveLength(0);
    expect(r.report.detail.attachments.failed).toBe(2);
    expect(JSON.stringify(r.report.did_not_come_across)).toMatch(/not one of monday.com's file hosts/);
  });

  it('a look-alike file host is listed in the report, never requested, and no request outside api.monday.com carries the token', async () => {
    const { ws } = await freshWorkspace('lookalike host', { member: false });
    fake.setAssetHost('files.evilmonday.app');
    const r = await runImport(ws, { updates: false }, undefined, [`board:${B.projects}`]);
    expect(r.status.state).toBe('done');
    expect(fake.requests.filter((x) => x.host === 'files.evilmonday.app')).toHaveLength(0);
    expect(r.report.detail.attachments.failed).toBe(2);
    const listed = (r.report.did_not_come_across as Array<{ what: string; why: string }>).filter((d) => d.what.startsWith('File Projects.Drawings'));
    expect(listed.length).toBe(2);
    expect(listed.every((d) => /not one of monday.com's file hosts/.test(d.why))).toBe(true);
    for (const x of fake.requests.filter((q) => q.host !== 'api.monday.com')) expect(x.authorization, x.host).toBeNull();
    expect(JSON.stringify(fake.requests.filter((q) => q.host !== 'api.monday.com'))).not.toContain(TOKEN);
    expect(JSON.stringify(r.report)).not.toContain(TOKEN);
  });

  it('an expired file address is replaced by a fresh one asked for ONCE, and the file still arrives; the token goes to the API for that, never to the file host', async () => {
    const { ws } = await freshWorkspace('expired url', { member: false });
    const r = await runImport(ws, { updates: false }, () => fake.issueExpiredUrls(1), [`board:${B.projects}`]);
    expect(r.report.detail.attachments).toMatchObject({ stored: 2, failed: 0 });
    expect(fake.apiCalls().filter((c) => c.op === 'MondayAsset')).toHaveLength(1);
    for (const f of fake.fileCalls()) expect(f.authorization).toBeNull();
  });

  it('a file host that refuses everything is reported per file; the run finishes', async () => {
    const { ws } = await freshWorkspace('gone files', { member: false });
    fake.setFileStatus(410);
    const r = await runImport(ws, { updates: false }, undefined, [`board:${B.projects}`]);
    expect(r.status.state).toBe('done');
    expect(r.report.detail.attachments.failed).toBe(2);
    expect(r.report.did_not_come_across.some((d: { what: string }) => d.what.startsWith('File Projects.Drawings'))).toBe(true);
  });

  it('a connect-boards column into a board that was not chosen is not imported, and its links are not invented', async () => {
    const { ws } = await freshWorkspace('one board', { member: false });
    const r = await runImport(ws, { updates: false }, undefined, [`board:${B.projects}`]);
    expect(await fieldOf(ws, 'Projects', 'Visits')).toBeUndefined();
    expect(JSON.stringify(r.report.did_not_come_across)).toContain('Projects / Visits');
    expect(JSON.stringify(r.report.did_not_come_across)).toMatch(/not part of this import/);
    expect(await count('select count(*) n from record_links l join relations r on r.id = l.relation_id where r.workspace_id = $1', [ws])).toBe(6) // 3 subitem links and 3 dependency links; none through the Visits column;
  });

  it('an item with an empty title is imported as Untitled', async () => {
    const { ws } = await freshWorkspace('untitled', { member: false });
    fake.boards[B.office]!.items[0]!.name = '   ';
    await runImport(ws, { updates: false }, undefined, [`board:${B.office}`]);
    expect(await recordCount(ws, 'Office')).toBe(3);
    expect(await q("select 1 from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and r.title = 'Untitled'", [ws])).toHaveLength(1);
  });

  it('puts back what a person deleted between two runs, and says so', async () => {
    const { ws } = await freshWorkspace('deleted field', { member: false });
    await runImport(ws, { updates: false }, undefined, [`board:${B.office}`]);
    await pool.query("update fields set deleted_at = now() where display_name = 'Note' and database_id in (select id from databases where workspace_id = $1)", [ws]);
    const again = await runImport(ws, { updates: false }, undefined, [`board:${B.office}`]);
    expect(await fieldOf(ws, 'Office', 'Note')).toBeTruthy();
    expect(again.report.problems.join('\n')).toMatch(/field "Note" of "Office" was deleted/);
  });

  it('a value removed in monday.com is cleared on the next run; an item deleted there is not deleted here', async () => {
    const { ws } = await freshWorkspace('removed', { member: false });
    await runImport(ws, { updates: false }, undefined, [`board:${B.office}`]);
    expect(await valueOf(ws, 'Office', 'Office task 1', 'Note')).toBe('Plain text 1');
    fake.boards[B.office]!.items[0]!.cells['note'] = { value: null, text: '' };
    fake.boards[B.office]!.items.pop();
    fake.boards[B.office]!.items_count = 2;
    await runImport(ws, { updates: false }, undefined, [`board:${B.office}`]);
    expect(await valueOf(ws, 'Office', 'Office task 1', 'Note')).toBeNull();
    expect(await recordCount(ws, 'Office')).toBe(3);
  });

  it('a subitem board that monday.com does not name is reported, and items still import', async () => {
    const { ws } = await freshWorkspace('subitems unnamed', { member: false });
    const sub = fake.boards[B.projects]!.columns.find((c) => c.type === 'subtasks')!;
    sub.settings = {};
    const r = await runImport(ws, { updates: false }, undefined, [`board:${B.projects}`]);
    expect(r.status.state).toBe('done');
    expect(JSON.stringify(r.report.did_not_come_across)).toMatch(/did not say which board holds the subitems/);
    expect(await recordCount(ws, 'Projects')).toBe(4);
  });

  it('the options switch updates and subitems off, and the report says so', async () => {
    const { ws } = await freshWorkspace('options off', { member: false });
    const r = await runImport(ws, { updates: false, subitems: false }, undefined, [`board:${B.projects}`]);
    expect(await q("select 1 from databases where workspace_id = $1 and name = 'Projects subitems'", [ws])).toHaveLength(0);
    expect(r.report.detail.comments.created).toBe(0);
    const dropped = r.report.did_not_come_across as Array<{ what: string; why: string }>;
    expect(dropped.find((d) => d.what.startsWith('Updates (comments)'))!.why).toMatch(/switched off/);
    expect(dropped.find((d) => d.what === 'Subitems')!.why).toMatch(/switched off/);
  });
});

describe('a credential in an import request is refused by the RULE and never echoed', () => {
  it('refuses with 400 and the rule\'s own words, reads nothing and writes nothing', async () => {
    const { ws } = await freshWorkspace('credential refusal', { member: false });
    const good = (await preview(ws, BIG, { updates: false })).json().preview_id as string;
    const mark = fake.requests.length;
    const before = await footprint(ws);
    const previews: Array<Record<string, unknown>> = [
      { source: 'monday', items: BIG, options: { api_key: TOKEN } },
      { source: 'monday', items: BIG, options: { personal_token: TOKEN } },
      { source: 'monday', items: BIG, options: { Authorization: TOKEN } },
    ];
    for (const body of previews) {
      const res = await api(owner.token, ws, 'POST', '/imports/previews', body);
      expect(res.statusCode, JSON.stringify(body).replace(TOKEN, '<token>')).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      expect(res.body).not.toContain(TOKEN);
    }
    for (const body of [{ preview_id: good, token: TOKEN }, { preview_id: good, api_key: TOKEN }]) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect([400, 422]).toContain(res.statusCode);
      expect(res.body).not.toContain(TOKEN);
    }
    const asItem = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'monday', items: [TOKEN] }); // no shape rule exists for this token: the item id check must not echo it
    expect(asItem.statusCode).toBe(422);
    expect(asItem.body).not.toContain(TOKEN);
    expect(fake.requests.length).toBe(mark);
    expect(await footprint(ws)).toEqual(before);
  });
});

describe('the report names the spaces the import made (ticket #1558)', () => {
  let ws: string;
  let member: Person;
  let runId: string;
  let studioId: string;
  let mainId: string;
  /** The report as a person with this membership would get it: through the source with the caller's REAL membership row (the route itself is admin-only). */
  const reportAs = async (p: Person) => {
    const row = await app.get(DB).query.memberships.findFirst({ where: and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)) });
    const ctx: ImportContext = { membership: row!, workspaceId: ws, userId: p.id };
    return (await app.get(MondayImportSource).report(ctx, runId)) as unknown as { detail: { spaces: Array<{ id: string; name: string }> } };
  };

  beforeAll(async () => {
    fake = makeMondayFake({ token: TOKEN });
    svc.seams = { transport: fake.transport, sleep: fake.sleep, now: () => fake.clock.now, minIntervalMs: 0 };
    const made = await freshWorkspace('spaces');
    ws = made.ws;
    member = made.member!;
    runId = (await runImport(ws, { updates: false })).runId;
    const rows = await q<{ id: string; name: string }>("select id, name from spaces where workspace_id = $1 and name in ('Pinewood Studio', 'Main workspace')", [ws]);
    studioId = rows.find((r) => r.name === 'Pinewood Studio')!.id;
    mainId = rows.find((r) => r.name === 'Main workspace')!.id;
  }, 180_000);

  it('lists one {id, name} per monday.com workspace the import made, in the order the run took its boards, matching a hand count', async () => {
    // Hand count: the chosen items are the Pinewood Studio workspace (Projects, Visits) and the Office board of the main workspace: TWO spaces.
    expect((await reportAs(member)).detail.spaces).toEqual([{ id: mainId, name: 'Main workspace' }, { id: studioId, name: 'Pinewood Studio' }]);
  });

  it('names only the spaces the caller can open, and leaves out one deleted since', async () => {
    await setRestricted(app, owner.token, ws, 'space', mainId, true);
    try {
      expect((await reportAs(member)).detail.spaces).toEqual([{ id: studioId, name: 'Pinewood Studio' }]);
      await grant(app, owner.token, ws, member.id, { space_id: mainId }, 'viewer');
      expect((await reportAs(member)).detail.spaces).toHaveLength(2);
    } finally {
      await setRestricted(app, owner.token, ws, 'space', mainId, false);
    }
    await pool.query('update spaces set deleted_at = now() where id = $1', [mainId]);
    try {
      const gone = await api(owner.token, ws, 'GET', `/imports/runs/monday/${runId}/report`);
      expect(gone.statusCode).toBe(200);
      expect(gone.json().detail.spaces).toEqual([{ id: studioId, name: 'Pinewood Studio' }]);
    } finally {
      await pool.query('update spaces set deleted_at = null where id = $1', [mainId]);
    }
  });

  it('an unknown run id answers as before and carries no spaces', async () => {
    const res = await api(owner.token, ws, 'GET', '/imports/runs/monday/no-such-run/report');
    expect(res.json().state).toBe('unknown');
    expect(res.json().detail).toBeUndefined();
  });
});

describe('through the one MCP tool', () => {
  type Mcp = { callTool(a: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>; close(): Promise<void> };
  async function connectMcp(token: string): Promise<Mcp> {
    const dyn = (p: string) => import(/* @vite-ignore */ p);
    const { buildServer } = await dyn(`${MCP}/src/server.ts`);
    const { makeClientFor } = await dyn(`${MCP}/src/client.ts`);
    const sdk = `${MCP}/node_modules/@modelcontextprotocol/sdk/dist/esm`;
    const { Client } = await dyn(`${sdk}/client/index.js`);
    const { InMemoryTransport } = await dyn(`${sdk}/inMemory.js`);
    const server = await buildServer(makeClientFor(token, baseUrl));
    const client = new Client({ name: 'monday-test', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client as Mcp;
  }
  const tool = async (ws: string, args: Record<string, unknown>) => {
    const c = await connectMcp(owner.token);
    try {
      const r = await c.callTool({ name: 'import_from_tool', arguments: { workspace: ws, ...args } });
      const text = r.content.map((x) => x.text ?? '').join('\n');
      return { text, isError: Boolean(r.isError), json: () => JSON.parse(text) };
    } finally {
      await c.close();
    }
  };

  it('sources, list, preview, start, status and report monday.com through the SAME tool; the token never appears in any answer, and the tool cannot be given one', async () => {
    const notYet = await freshWorkspace('mcp not connected', { connect: false, member: false });
    const refused = await tool(notYet.ws, { action: 'preview', source: 'monday', items: SMALL });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`/w/${notYet.ws}/settings/integrations/monday`);

    const { ws } = await freshWorkspace('mcp', { member: false });
    const sources = await tool(ws, { action: 'sources' });
    expect(sources.json().sources.find((s: { source: string }) => s.source === 'monday')).toMatchObject({ connected: true, selection: 'items' });
    const listed = await tool(ws, { action: 'list', source: 'monday' });
    expect(listed.json().items.map((i: { id: string }) => i.id)).toContain(`board:${B.projects}`);
    const p = await tool(ws, { action: 'preview', source: 'monday', items: SMALL, options: { updates: false } });
    expect(p.json()).toMatchObject({ source: 'monday', total: 10, writes_nothing: true });
    const started = await tool(ws, { action: 'start', preview_id: p.json().preview_id });
    await svc.settled(ws);
    const run = started.json().run_id as string;
    const status = await tool(ws, { action: 'status', source: 'monday', run_id: run });
    const report = await tool(ws, { action: 'report', source: 'monday', run_id: run });
    expect(status.json().state).toBe('done');
    expect(report.json().counts).toMatchObject({ items: 10, boards: 3 });
    expect(report.json().detail.spaces).toHaveLength(2);
    for (const t of [sources.text, listed.text, p.text, started.text, status.text, report.text]) expect(t).not.toContain(TOKEN);
    for (const args of [{ options: { token: TOKEN } }, { api_key: TOKEN }]) {
      const res = await tool(ws, { action: 'preview', source: 'monday', items: SMALL, ...args });
      expect(res.isError).toBe(true);
      expect(res.text).not.toContain(TOKEN);
    }
  });
});

// ───────────────────────── ticket #1564: a problem line names the item by its title ─────────────────────────
describe('a problem line names the item by its title, and the logs hold no title (ticket #1564)', () => {
  let ws: string;
  let report: ReportLike;
  let logs: ReturnType<typeof captureLogs>;
  let restoreWrites: () => void;
  const ids = { titled: '', long: '', markup: '', empty: '' };
  const seams = () => ({ transport: fake.transport, sleep: fake.sleep, now: () => fake.clock.now, minIntervalMs: 0 });

  beforeAll(async () => {
    fake = makeMondayFake({ token: TOKEN });
    const items = fake.boards[B.projects]!.items;
    [TITLES.titled, TITLES.long, TITLES.markup, TITLES.empty].forEach((title, i) => { items[i]!.name = title; });
    Object.assign(ids, idsOf(items.slice(0, 4).map((i) => i.id)));
    svc.seams = seams();
    const made = await freshWorkspace('report titles');
    ws = made.ws;
    logs = captureLogs();
    restoreWrites = failWritesOf(app, Object.values(ids));
    const run = await runImport(ws, { updates: false, subitems: false }, undefined, [`board:${B.projects}`]);
    expect(run.status.state).toBe('done');
    report = run.report;
  }, 180_000);
  afterAll(() => { restoreWrites?.(); logs?.restore(); });

  it('names a titled item by its title, an item with no title by its id, cuts a long title, and shows markup as the plain characters it is', () => {
    expect(report.problems.filter((p) => p.includes('was not imported'))).toHaveLength(4);
    expectTitleLines(report.problems, 'item', 'Projects', ids);
  });

  it('puts no title in a server log, not even through the message of the error that stopped the write', () => {
    expect(report.problems.join('\n')).toContain(MARK);
    expectNoTitleInLogs(logs.lines);
  });

  it('lists the spaces the run made as { id, name }', async () => {
    await expectSpacesShape(report, pool, 1);
    expect(report.detail.spaces[0]!.name).toBe('Pinewood Studio');
  });

  it('a run that dies on an unexpected error logs where, not what: no title reaches the log', async () => {
    const { ws: ws2 } = await freshWorkspace('report titles, a dying run');
    fake = makeMondayFake({ token: TOKEN });
    svc.seams = seams();
    const spy = vi.spyOn(app.get(SpacesService), 'create').mockRejectedValue(new Error(`could not create the space "${TITLES.titled}"`));
    try {
      const run = await runImport(ws2, { updates: false, subitems: false }, undefined, [`board:${B.projects}`]);
      expect(run.status.state).toBe('failed');
    } finally {
      spy.mockRestore();
    }
    expect(logs.lines.some((l) => l.includes('failed'))).toBe(true);
    expectNoTitleInLogs(logs.lines);
  });
});
