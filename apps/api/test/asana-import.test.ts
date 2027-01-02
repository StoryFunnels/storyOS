import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from '@nestjs/common';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { ALL_PROJECTS, AS, makeAsanaFake, PEOPLE } from './helpers/asana-fake';
import type { AsanaFake } from './helpers/asana-fake';
import { ConnectionsService } from '../src/connections/connections.service';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import type { ConnectionFetcher } from '../src/connections/providers/types';
import { AsanaImportService } from '../src/asana-import/asana-import.service';
import { CREDENTIAL_REFUSAL } from '../src/imports/credential-guard';
import { CUSTOM_FIELD_TYPES, SCALAR_DESTINATIONS, planCustomFields, paletteColorForAsana } from '../src/asana-import/asana-mapping';
import { UNWRITABLE_FIELD_TYPES } from '@storyos/schemas';
import { MARK, TITLES, captureLogs, idsOf, expectNoTitleInLogs, expectSpacesShape, expectTitleLines, failWritesOf } from './helpers/report-titles';
import type { ReportLike } from './helpers/report-titles';
import { SpacesService } from '../src/workspaces/spaces.service';
import { AsanaImportSource } from '../src/asana-import/asana-import-source';
import { DB } from '../src/db/db.module';
import { memberships } from '../src/db/schema';
import { and, eq } from 'drizzle-orm';
import type { ImportContext } from '../src/imports/import-source';

/**
 * Ticket #1505 - the Asana importer, through the REAL routes of the shared import shell (ticket #1503) and the REAL MCP tool, against a FAKE Asana.
 *
 * WHAT THIS PROVES, AND WHAT IT CANNOT. The fake Asana and its attachment host are generated in test/helpers/asana-fake.ts from Asana's PUBLISHED API
 * documentation. They are NOT recordings: no real token or workspace was used. Everything below proves the importer's behaviour on the DOCUMENTED
 * shapes. NOTHING HERE PROVES THE LIVE ASANA ANSWERS WITH THESE SHAPES, and the ticket's acceptance line "tested against a real sample workspace" is
 * NOT met by this file (test/fixtures/asana/README.md lists what is most likely to differ and the exact fields to record). The token below is
 * built at runtime and is fake; every task and person is invented.
 */
vi.setConfig({ testTimeout: 180_000 });

const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
const FILES = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/clickup/pinewood/files');
const { pool } = connectTestDb();
const TOKEN = `asana-fake-${randomBytes(18).toString('hex')}`;

let app: NestFastifyApplication;
let owner: { token: string; email: string };
let baseUrl: string;
let svc: AsanaImportService;
let fake: AsanaFake;
let sleeps: number[];

const api = (token: string, ws: string, method: string, url: string, payload?: unknown) => call(app, token, method, `/workspaces/${ws}${url}`, payload);
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
const count = async (text: string, params: unknown[] = []) => Number((await q<{ n: string }>(text, params))[0]!.n);

/** A fresh workspace with Asana connected (the fake's token) and the member the sample's first person maps to. */
async function freshWorkspace(label: string, opts: { connect?: boolean; member?: boolean } = {}) {
  const ws = (await call(app, owner.token, 'POST', '/workspaces', { name: `Harbour ${label}` })).json().id as string;
  let member: Person | null = null;
  if (opts.member !== false) member = await joinAs(app, owner.token, ws, `Harbour ${label} Ann`, 'member');
  if (opts.connect !== false) {
    const res = await api(owner.token, ws, 'POST', '/connections', { provider: 'asana', name: 'Asana', auth: { api_key: TOKEN } });
    expect(res.statusCode, res.body).toBe(201);
  }
  await app.get(MembersProjectionSubscriber).settle(ws); // ticket #1542: the Members projection creates its database in the background
  return { ws, member };
}

/** A fake Asana whose first person is a real member of the workspace (matched by email) and whose others are not (reported, never invited). */
function makeFake(member: Person | null, extraTasks = 0): AsanaFake {
  const f = makeAsanaFake({ token: TOKEN, extraTasks });
  if (member) {
    const swap = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(swap);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (o['email'] === PEOPLE.ann.email) o['email'] = member.email;
        Object.values(o).forEach(swap);
      }
    };
    swap(f.data);
  }
  return f;
}

const preview = (ws: string, items: string[] = ALL_PROJECTS, options?: Record<string, string | number | boolean>) =>
  api(owner.token, ws, 'POST', '/imports/previews', { source: 'asana', items, ...(options ? { options } : {}) });
const begin = (ws: string, previewId: string) => api(owner.token, ws, 'POST', '/imports', { preview_id: previewId });

/** preview, start, wait: the whole thing a person does, returning the report. */
async function runImport(ws: string, options?: Record<string, string | number | boolean>, between?: () => void, items: string[] = ALL_PROJECTS) {
  const p = await preview(ws, items, options);
  expect(p.statusCode, p.body).toBe(200);
  between?.();
  const s = await begin(ws, p.json().preview_id);
  expect(s.statusCode, s.body).toBe(202);
  await svc.settled(ws);
  const runId = s.json().run_id as string;
  const status = (await api(owner.token, ws, 'GET', `/imports/runs/asana/${runId}`)).json();
  const report = (await api(owner.token, ws, 'GET', `/imports/runs/asana/${runId}/report`)).json();
  return { preview: p.json(), runId, status, report };
}

const databasesOf = (ws: string) =>
  q<{ id: string; name: string }>('select d.id, d.name from databases d where d.workspace_id = $1 and d.system_key is null and d.deleted_at is null order by d.name', [ws]);
const fieldOf = async (ws: string, db: string, name: string) =>
  (await q<{ id: string; type: string; config: Record<string, unknown> }>('select f.id, f.type, f.config from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = $2 and f.display_name = $3 and f.deleted_at is null', [ws, db, name]))[0] ?? null;
const valueOf = async (ws: string, db: string, title: string, field: string) => {
  const f = await fieldOf(ws, db, field);
  const r = await q<{ v: unknown }>('select r.values -> $1 v from records r join databases d on d.id = r.database_id where d.workspace_id = $2 and d.name = $3 and r.title = $4 and r.deleted_at is null', [f!.id, ws, db, title]);
  return r[0]?.v ?? null;
};
const labelsOf = async (ids: unknown) => {
  const list = (Array.isArray(ids) ? ids : ids ? [ids] : []) as string[];
  if (!list.length) return [];
  const rows = await q<{ id: string; label: string }>('select id, label from select_options where id = any($1::uuid[])', [list]);
  return list.map((id) => rows.find((r) => r.id === id)?.label ?? `?${id}`);
};
const recordsNamed = (ws: string, title: string) =>
  q<{ db: string; id: string }>('select d.name db, r.id from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and r.title = $2 and r.deleted_at is null and d.system_key is null', [ws, title]);

/** Everything a run leaves behind in a form two runs can be compared in: record names with their Asana ids, fields, and links by NAME. */
async function snapshot(ws: string) {
  const out: Record<string, unknown> = {};
  for (const d of await databasesOf(ws)) {
    const fieldsOf = await q<{ display_name: string; type: string }>('select display_name, type from fields where database_id = $1 and deleted_at is null order by display_name', [d.id]);
    const recs = await q<{ title: string; at: string | null }>(
      `select r.title, r.values ->> (select f.id::text from fields f where f.database_id = r.database_id and f.display_name = 'Asana ID' and f.deleted_at is null) as at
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
    folders: await count('select count(*) n from space_folders f join spaces s on s.id = f.space_id where s.workspace_id = $1', [ws]),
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
    state: (await q<{ s: unknown }>("select settings -> 'asana_imports' as s from workspaces where id = $1", [ws]))[0]!.s ?? null,
  };
}

beforeAll(async () => {
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'Asana Owner');
  // The connection's own token check goes to a stub (the real one would call app.asana.com): the token is the fake's, sent as a Bearer token.
  const stub: ConnectionFetcher = async (url, init) => {
    const ok = url.startsWith('https://app.asana.com/api/1.0/users/me') && (init.headers as Record<string, string>)?.authorization === `Bearer ${TOKEN}`;
    return { status: ok ? 200 : 401, json: async () => ({}), text: async () => '' };
  };
  app.get(ConnectionsService).fetcher = stub;
  svc = app.get(AsanaImportService);
}, 240_000);
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  sleeps = [];
  fake = makeFake(null);
  svc.seams = { transport: fake.transport, sleep: async (ms) => { sleeps.push(ms); } };
});

describe('connecting, listing and the dry run', () => {
  it('says where to connect while Asana is not connected, and reads nothing', async () => {
    const { ws } = await freshWorkspace('not connected', { connect: false, member: false });
    const sources = (await api(owner.token, ws, 'GET', '/imports/sources')).json();
    const as = (sources.sources ?? sources).find((s: { source: string }) => s.source === 'asana');
    expect(as).toMatchObject({ source: 'asana', allowed: true, connected: false, selection: 'items' });
    expect(as.connect_url).toMatch(/\/settings\/integrations\/asana$/);
    const p = await preview(ws);
    expect(p.statusCode).toBe(409);
    expect(p.body).toContain('settings/integrations/asana');
    expect(fake.requests).toHaveLength(0);
  });

  it('lists the workspace, its teams and its projects with ids the importer takes back', async () => {
    const { ws } = await freshWorkspace('list', { member: false });
    const res = await api(owner.token, ws, 'GET', '/imports/sources/asana/items');
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json().items as Array<{ id: string; name: string; kind: string; counts: Record<string, number | null> }>;
    expect(items.map((i) => i.id)).toEqual([`workspace:${AS.workspace}`, `team:${AS.teamDelivery}`, `team:${AS.teamOffice}`, `project:${AS.website}`, `project:${AS.brand}`, `project:${AS.office}`]);
    expect(items.find((i) => i.id === `workspace:${AS.workspace}`)).toMatchObject({ kind: 'workspace', counts: { projects: 3 } });
    expect(items.find((i) => i.id === `team:${AS.teamDelivery}`)).toMatchObject({ kind: 'team', counts: { projects: 2 } });
    expect(items.find((i) => i.id === `project:${AS.website}`)!.name).toBe('Harbour Studio / Delivery / Website relaunch');
  });

  it('a dry run writes nothing at all, and reports the mapping, the counts, the call estimate and everything that does not come across', async () => {
    const { ws } = await freshWorkspace('dry run');
    const before = await footprint(ws);
    const res = await preview(ws);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.writes_nothing).toBe(true);
    expect(await footprint(ws)).toEqual(before); // not one row more in any table, and no run state either
    expect(before.state).toBeNull();

    expect(body.total).toBe(7); // Asana's own counts: 3 + 2 + 2 (a task in two projects is counted by both)
    expect(body.counts).toMatchObject({ workspaces: 1, teams: 2, projects: 3, 'Website relaunch: tasks': 3, 'Brand refresh: tasks': 2, 'Office admin: tasks': 2 });
    // 3 calls a project (the project, its sections, its count); no task is read by a preview
    expect(body.detail.api_calls.preview).toBe(9);
    // pages (3) + a comments call and a files call for each of the 7 listed tasks
    expect(body.detail.api_calls.import_estimate).toBe(9 + 3 + 7 * 2);
    expect(body.people).toBeUndefined(); // nobody is invitable from an Asana import

    const mapping = (body.mapping as Array<{ from: string; to: string }>).map((m) => `${m.from} => ${m.to}`).join('\n');
    expect(mapping).toContain('Workspace "Harbour Studio"');
    expect(mapping).toContain('Team "Delivery"');
    expect(mapping).toContain('Website relaunch: sections => the options of the "Status" workflow field (4 sections');
    expect(mapping).toContain('a task that is also in another project you chose');
    expect(mapping).toContain('Website relaunch.Budget (custom field (number)) => number field "Budget" shown as EUR');
    expect(mapping).toContain('Weighted budget (custom field (number, formula))');
    expect(mapping).toContain('Task dependencies');

    const lost = (body.will_not_come_across as string[]).join('\n');
    for (const f of ['Website relaunch / Related (custom field (reference))', 'Website relaunch / Client rating (custom field (star_rating))']) expect(lost, f).toContain(f);
    expect(lost).toMatch(/not recalculated/);
    expect(lost).toContain('nobody is invited');
    for (const word of ['Portfolios', 'Goals', 'Forms', 'Rules and automations', 'Timeline, Gantt', 'Time tracking', 'Followers']) expect(lost, word).toContain(word);
    expect(lost).toMatch(/150 API calls a minute on a free domain/);
    // the fake saw ONLY reads, with the token as a Bearer header on the API host only
    expect(fake.fileCalls()).toHaveLength(0);
    expect(fake.apiCalls().every((r) => r.authorization === `Bearer ${TOKEN}` && r.host === 'app.asana.com')).toBe(true);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it('previews a workspace or a team, and warns when the call budget is smaller than the run needs', async () => {
    const { ws } = await freshWorkspace('team', { member: false });
    const whole = await preview(ws, [`workspace:${AS.workspace}`]);
    expect(whole.statusCode, whole.body).toBe(200);
    expect(whole.json().counts).toMatchObject({ workspaces: 1, teams: 2, projects: 3 });
    const team = await preview(ws, [`team:${AS.teamDelivery}`]);
    expect(team.json().counts).toMatchObject({ teams: 1, projects: 2 });
    const small = await preview(ws, ALL_PROJECTS, { max_api_calls: 10 });
    expect((small.json().will_not_come_across as string[]).join('\n')).toMatch(/needs about \d+ Asana API calls but its limit is 10/);
    const bare = await preview(ws, ALL_PROJECTS, { comments: false, files: false });
    expect(bare.json().detail.api_calls.import_estimate).toBe(9 + 3);
  });

  it('refuses an id that is not one, an unknown option, and a project the token cannot see', async () => {
    const { ws } = await freshWorkspace('refusals', { member: false });
    const bad = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'asana', items: ['project:../../users'] });
    expect(bad.statusCode).toBe(422);
    const wrongKind = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'asana', items: ['portfolio:1'] });
    expect(wrongKind.statusCode).toBe(422);
    const noItems = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'asana', items: [] });
    expect([400, 422]).toContain(noItems.statusCode);
    const unknownOption = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'asana', items: ALL_PROJECTS, options: { attachments: true } });
    expect(unknownOption.statusCode).toBe(422);
    const small = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'asana', items: ALL_PROJECTS, options: { max_api_calls: 2 } });
    expect(small.statusCode).toBe(422);
    const unseen = await preview(ws, ['project:999999']);
    expect(unseen.statusCode).toBe(422);
    expect(unseen.body).toMatch(/no such workspace, team, project or task/);
    expect(unseen.body).not.toContain(TOKEN);
    // nothing was requested for the ids that are not ids
    expect(fake.apiCalls().every((r) => !r.path.includes('..'))).toBe(true);
  });
});

describe('a full import', () => {
  let ws: string;
  let member: Person;
  let result: Awaited<ReturnType<typeof runImport>>;
  let logged: string[];
  let importFake: AsanaFake;
  let baseline: Awaited<ReturnType<typeof footprint>>;
  let callsBeforeStart = 0;

  beforeAll(async () => {
    const made = await freshWorkspace('full');
    ws = made.ws;
    member = made.member!;
    importFake = makeFake(member);
    svc.seams = { transport: importFake.transport, sleep: async () => undefined };
    logged = [];
    const spy = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    vi.spyOn(Logger.prototype, 'log').mockImplementation(spy);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(spy);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(spy);
    baseline = await footprint(ws);
    result = await runImport(ws, undefined, () => { callsBeforeStart = importFake.apiCalls().length; });
  }, 180_000);
  beforeEach(() => { svc.seams = { transport: importFake.transport, sleep: async () => undefined }; });
  afterAll(() => { vi.restoreAllMocks(); });

  it('finishes, with every task in and the API calls counted', () => {
    expect(result.status.state).toBe('done');
    expect(result.report.state).toBe('done');
    // 6 top-level tasks (the one in two projects once) and 3 subtasks
    expect(result.report.counts).toMatchObject({ tasks: 9, top_level_tasks: 6, created: 9, updated: 0, projects: 3, tasks_failed: 0, rate_limited_waits: 0, tasks_in_several_projects: 1 });
    // 9 for the three projects (project, sections, count) + 3 task pages + a comments and a files call per task (9 x 2) + 2 subtask lists
    expect(result.report.counts.api_calls).toBe(9 + 3 + 18 + 2);
    // the run's own calls are exactly the calls the fake saw after the preview, less the start-time check of Asana's counts (one call a project)
    expect(importFake.apiCalls().length - callsBeforeStart - 3).toBe(result.report.counts.api_calls);
    expect(result.report.problems).toEqual([]);
  });

  it('checks the count it read against Asana\'s own for every project', () => {
    expect(result.report.detail.projects).toEqual([
      { space: 'Harbour Studio', folder: 'Delivery', project: 'Website relaunch', tasks: 3, asana_count: 3 },
      { space: 'Harbour Studio', folder: 'Delivery', project: 'Brand refresh', tasks: 1, asana_count: 2 },
      { space: 'Harbour Studio', folder: 'Back office', project: 'Office admin', tasks: 2, asana_count: 2 },
    ]);
    expect(result.report.problems.join('\n')).not.toMatch(/Asana says it holds/);
  });

  it('makes one space, a folder per team, a database per project and one for the projects themselves', async () => {
    const dbs = await databasesOf(ws);
    expect(dbs.map((d) => d.name)).toEqual(['Asana projects', 'Brand refresh', 'Office admin', 'Website relaunch']);
    const rows = Object.fromEntries(await Promise.all(dbs.map(async (d) => [d.name, await count('select count(*) n from records where database_id = $1 and deleted_at is null', [d.id])])));
    expect(rows).toEqual({ 'Asana projects': 3, 'Brand refresh': 1, 'Office admin': 2, 'Website relaunch': 6 });
    expect((await q<{ name: string }>('select name from spaces where workspace_id = $1 and deleted_at is null and name = $2', [ws, 'Harbour Studio'])).length).toBe(1);
    const folders = await q<{ name: string; db: string }>('select f.name, d.name db from space_folders f join databases d on d.folder_id = f.id where f.space_id in (select id from spaces where workspace_id = $1)', [ws]);
    expect(folders.map((f) => `${f.name}/${f.db}`).sort()).toEqual(['Back office/Office admin', 'Delivery/Brand refresh', 'Delivery/Website relaunch']);
    const project = await recordsNamed(ws, 'Website relaunch');
    expect(project.map((r) => r.db).sort()).toEqual(['Asana projects']);
    expect(await valueOf(ws, 'Asana projects', 'Website relaunch', 'Team')).toBe('Delivery');
    expect(await valueOf(ws, 'Asana projects', 'Website relaunch', 'Owner')).toBe(member.id);
    expect(await valueOf(ws, 'Asana projects', 'Website relaunch', 'Due date')).toBe('2027-03-01');
  });

  it('a task in two projects is ONE record, in the first project, linked to both', async () => {
    const hits = await recordsNamed(ws, 'Brand colours in the CMS');
    expect(hits).toEqual([{ db: 'Website relaunch', id: expect.any(String) }]); // not one more in Brand refresh
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Brand refresh' and r.title = 'Brand colours in the CMS'", [ws])).toBe(0);
    const links = await q<{ rel: string; target: string }>(
      `select fa.display_name as rel, rb.title as target from record_links l join relations rel on rel.id = l.relation_id join fields fa on fa.id = rel.field_a_id
         join records ra on ra.id = l.from_record_id join records rb on rb.id = l.to_record_id where ra.id = $1 and fa.display_name = 'Projects' order by 2`, [hits[0]!.id]);
    expect(links.map((l) => l.target)).toEqual(['Brand refresh', 'Website relaunch']);
    // its status is the section it has in its first project; the section in the other one is kept as text
    expect(await labelsOf(await valueOf(ws, 'Website relaunch', 'Brand colours in the CMS', 'Status'))).toEqual(['Review']);
    expect(await valueOf(ws, 'Website relaunch', 'Brand colours in the CMS', 'Sections in other projects')).toBe('Brand refresh: Doing');
    // the task only in the second project is linked to that project alone
    const logo = (await recordsNamed(ws, 'Logo variants'))[0]!;
    expect(logo.db).toBe('Brand refresh');
    const logoLinks = await q<{ target: string }>(`select rb.title as target from record_links l join relations rel on rel.id = l.relation_id join fields fa on fa.id = rel.field_a_id join records rb on rb.id = l.to_record_id where l.from_record_id = $1 and fa.display_name = 'Projects'`, [logo.id]);
    expect(logoLinks.map((l) => l.target)).toEqual(['Brand refresh']);
    // each Asana task id exists once across every database
    expect(await count(`select count(*) n from (select r.values ->> f.id::text k from records r join fields f on f.database_id = r.database_id and f.display_name = 'Asana ID' and f.deleted_at is null
      join databases d on d.id = r.database_id where d.workspace_id = $1 and r.deleted_at is null and d.name <> 'Asana projects' group by 1 having count(*) > 1) x`, [ws])).toBe(0);
  });

  it('turns sections into the Status workflow, in Asana\'s order and all "in progress"', async () => {
    const f = await fieldOf(ws, 'Website relaunch', 'Status');
    expect(f!.type).toBe('workflow');
    const opts = await q<{ label: string; category: string }>('select label, category from select_options where field_id = $1 order by position', [f!.id]);
    expect(opts).toEqual([{ label: 'Backlog', category: 'started' }, { label: 'In progress', category: 'started' }, { label: 'Review', category: 'started' }, { label: 'Done', category: 'started' }]);
    expect(await labelsOf(await valueOf(ws, 'Website relaunch', 'Sitemap and wireframes', 'Status'))).toEqual(['In progress']);
    expect(await labelsOf(await valueOf(ws, 'Website relaunch', 'Content audit', 'Status'))).toEqual(['Done']);
    expect(await valueOf(ws, 'Website relaunch', 'Footer wireframe', 'Status')).toBeNull(); // a task in no section has no status, nothing guessed
    expect(await valueOf(ws, 'Website relaunch', 'Content audit', 'Completed')).toBe(true);
    expect(String(await valueOf(ws, 'Website relaunch', 'Content audit', 'Completed at'))).toContain('2026-12-20');
  });

  it('Status comes from the project the task lives in, and every section it has elsewhere is COUNTED in the report, with an example (ticket #1505, condition 2)', async () => {
    expect(await labelsOf(await valueOf(ws, 'Website relaunch', 'Brand colours in the CMS', 'Status'))).toEqual(['Review']);
    expect(result.report.detail.sections_not_used_as_status).toEqual({ count: 1, examples: [{ task: 'Brand colours in the CMS', project: 'Brand refresh', section: 'Doing' }] });
    expect(result.report.counts.sections_not_used_as_status).toBe(1);
    const line = (result.report.did_not_come_across as Array<{ what: string; why: string }>).find((l) => l.what === '1 section(s) of tasks that are in several projects')!;
    expect(line.why).toMatch(/only the section in the project a task lives in drives its Status/);
    // the preview states the rule before anything is written
    const rule = (result.preview.mapping as Array<{ from: string; to: string }>).find((m) => m.from.includes('a task that is also in another project you chose'))!;
    expect(rule.to).toContain('its Status is its section in THAT project');
    expect(rule.to).toContain('detail.sections_not_used_as_status');
  });

  it('makes subtasks, project links and dependencies REAL relations, and none a plain column', async () => {
    const rels = await q<{ a: string; b: string; card: string; da: string; db: string }>(
      `select fa.display_name a, fb.display_name b, rel.cardinality card, da.name da, db.name db from relations rel join fields fa on fa.id = rel.field_a_id join fields fb on fb.id = rel.field_b_id
         join databases da on da.id = fa.database_id join databases db on db.id = fb.database_id where rel.workspace_id = $1 order by 1, 3`, [ws]);
    const names = rels.map((r) => `${r.da}.${r.a} <> ${r.db}.${r.b} (${r.card})`);
    expect(names).toContain('Website relaunch.Parent task <> Website relaunch.Subtasks (one_to_many)');
    expect(names).toContain('Website relaunch.Projects <> Asana projects.Tasks (Website relaunch) (many_to_many)');
    expect(names).toContain('Brand refresh.Blocked by (Website relaunch) <> Website relaunch.Blocking (Brand refresh) (many_to_many)');
    expect(names).toContain('Website relaunch.Blocked by <> Website relaunch.Blocking (many_to_many)');
    const links = (await snapshot(ws))['links'] as string[];
    const has = (s: string) => links.some((l) => l.startsWith(s));
    expect(has('Parent task>Subtasks: Homepage wireframe')).toBe(true);
    expect(links.some((l) => l.includes('Parent task>Subtasks: Hero variants') && l.includes('-> Homepage wireframe'))).toBe(true);
    expect(links.some((l) => l.includes('Parent task>Subtasks: Footer wireframe') && l.includes('-> Sitemap and wireframes'))).toBe(true);
    expect(links.some((l) => l.includes('Blocked by (Website relaunch)>Blocking (Brand refresh): Logo variants') && l.includes('-> Brand colours in the CMS'))).toBe(true);
    expect(links.some((l) => l.includes('Blocked by>Blocking: Sitemap and wireframes') && l.includes('-> Content audit'))).toBe(true);
  });

  it('maps each documented custom field type, and says what it dropped or copied flat', async () => {
    const type = async (name: string) => (await fieldOf(ws, 'Website relaunch', name))?.type ?? null;
    expect({
      text: await type('Client ref'), number: await type('Budget'), select: await type('Priority'), multi: await type('Channels'), date: await type('Go-live'),
      people: await type('Reviewers'), formula: await type('Weighted budget'), id: await type('Ticket ID'), reference: await type('Related'), unknown: await type('Client rating'),
    }).toEqual({ text: 'text', number: 'number', select: 'select', multi: 'multi_select', date: 'date', people: 'user', formula: 'number', id: 'text', reference: null, unknown: null });
    const t = 'Sitemap and wireframes';
    expect(await valueOf(ws, 'Website relaunch', t, 'Client ref')).toBe('ACME-7');
    expect(await valueOf(ws, 'Website relaunch', t, 'Budget')).toBe(12500.5);
    expect(await labelsOf(await valueOf(ws, 'Website relaunch', t, 'Priority'))).toEqual(['High']);
    expect((await labelsOf(await valueOf(ws, 'Website relaunch', t, 'Channels'))).sort()).toEqual(['Social', 'Web']);
    expect(await valueOf(ws, 'Website relaunch', t, 'Go-live')).toBe('2027-02-01');
    expect(await valueOf(ws, 'Website relaunch', t, 'Reviewers')).toEqual([member.id]); // Ann is a member; Bob is not
    expect(await valueOf(ws, 'Website relaunch', t, 'Weighted budget')).toBe(15000.6);
    expect(await valueOf(ws, 'Website relaunch', t, 'Ticket ID')).toBe('WEB-12');
    const budget = await fieldOf(ws, 'Website relaunch', 'Budget');
    expect(budget!.config).toMatchObject({ precision: 2, format: 'currency', currency_code: 'EUR' });
    // a retired option is not offered, a colour keeps its hue
    const prio = await q<{ label: string; color: string }>('select label, color from select_options where field_id = $1 order by position', [(await fieldOf(ws, 'Website relaunch', 'Priority'))!.id]);
    expect(prio.map((o) => o.label)).toEqual(['High', 'Medium', 'Low']);
    // the same custom field in a second project is made again, there
    expect(await labelsOf(await valueOf(ws, 'Brand refresh', 'Logo variants', 'Priority'))).toEqual(['Low']);

    const lost = result.report.did_not_come_across as Array<{ what: string; why: string }>;
    expect(lost.find((l) => l.what.startsWith('Website relaunch / Related'))!.why).toMatch(/reference field/);
    expect(lost.find((l) => l.what.startsWith('Website relaunch / Client rating'))!.why).toMatch(/"star_rating" is not supported/);
    expect(lost.find((l) => l.what.startsWith('Website relaunch / Weighted budget'))!.why).toMatch(/does not recalculate|plain values/);
    expect(lost.map((l) => l.what).join('\n')).toMatch(/Portfolios/);
    expect(lost.some((l) => /1 cell\(s\) of Website relaunch\.Internal flag/.test(l.what) && /does not use this custom field/.test(l.why))).toBe(true);
    expect(result.report.counts.static_copy_fields).toBe(1);
  });

  it('keeps the assignee, tags, dates and the description, and writes a description only where there is none', async () => {
    const t = 'Sitemap and wireframes';
    expect(await valueOf(ws, 'Website relaunch', t, 'Assignee')).toBe(member.id);
    expect(await valueOf(ws, 'Website relaunch', 'Brand colours in the CMS', 'Assignee')).toBeNull(); // Bob is not a member
    expect(await labelsOf(await valueOf(ws, 'Website relaunch', t, 'Tags'))).toEqual(['design']);
    expect(await valueOf(ws, 'Website relaunch', t, 'Due date')).toBe('2027-01-15');
    expect(await valueOf(ws, 'Website relaunch', t, 'Start date')).toBe('2027-01-04');
    expect(await valueOf(ws, 'Website relaunch', t, 'Asana link')).toBe(`https://app.asana.com/0/0/${AS.root}`);
    const id = (await recordsNamed(ws, t))[0]!.id;
    const doc = JSON.stringify((await q<{ c: unknown }>('select content c from documents where record_id = $1', [id]))[0]!.c);
    expect(doc).toContain('Plan the sitemap.');
    expect(doc).toContain('Then the wireframes.');
    const projectDoc = JSON.stringify((await q<{ c: unknown }>('select content c from documents where record_id = $1', [(await recordsNamed(ws, 'Website relaunch'))[0]!.id]))[0]!.c);
    expect(projectDoc).toContain('Everything for the new site.');
    // history: the record was created when Asana says it was
    const stamped = await q<{ c: Date }>('select created_at c from records where id = $1', [id]);
    expect(stamped[0]!.c.toISOString()).toBe('2026-10-01T09:00:00.000Z');
  });

  it('copies comments with their author and date, leaves the system stories out, and writes each comment once', async () => {
    const id = (await recordsNamed(ws, 'Brand colours in the CMS'))[0]!.id;
    const rows = await q<{ body: unknown; created_at: Date }>('select body, created_at from comments where record_id = $1 order by created_at', [id]);
    expect(rows).toHaveLength(3); // four stories, one of them "assigned" activity
    const text = rows.map((r) => JSON.stringify(r.body));
    expect(text[0]).toContain('Is the contrast on the palette checked?');
    expect(text[1]).toContain('Bob Fixture'); // not a member: the author is named in the comment
    expect(text[1]).toContain('Yes, AA on every pair.');
    expect(text[2]).toContain('Great, ship it.');
    expect(rows[0]!.created_at.toISOString()).toBe('2026-11-04T09:30:00.000Z');
    expect(result.report.detail.comments).toMatchObject({ created: 4, already_there: 0 }); // + the one on the first task
    expect(text.join('')).not.toContain('Bob assigned this to you');
  });

  it('fetches Asana-hosted files into StoryOS, and lists the one kept elsewhere', async () => {
    importFake.setFileStatus(410); // Asana\'s addresses are gone: nothing can be fetched from them any more
    const rows = await q<{ id: string; record_id: string; filename: string; size: number; mime: string; database_id: string }>(
      'select a.id, a.record_id, a.filename, a.size, a.mime, r.database_id from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 order by a.filename, a.id', [ws]);
    expect(rows.map((r) => [r.filename, r.mime])).toEqual([['notes.md', expect.any(String)], ['sample.pdf', 'application/pdf'], ['sample.png', 'image/png']]);
    for (const r of rows) {
      const res = await api(owner.token, ws, 'GET', `/databases/${r.database_id}/records/${r.record_id}/attachments/${r.id}/download`);
      expect(res.statusCode, r.filename).toBe(200);
      const original = readFileSync(resolve(FILES, r.filename));
      expect(Buffer.from(res.rawPayload).equals(original), r.filename).toBe(true);
      expect(r.size).toBe(original.length);
    }
    expect(result.report.detail.attachments).toMatchObject({ stored: 3, failed: 0, kept_elsewhere: 1 });
    const note = (result.report.did_not_come_across as Array<{ what: string; why: string }>).find((l) => l.what.includes('Brand folder'))!;
    expect(note.why).toMatch(/kept at another service \(gdrive\)/);
  });

  it('asks for each address and fetches the file at once, and never keeps an address or sends the credential to the file host', async () => {
    const files = importFake.fileCalls();
    expect(files).toHaveLength(3);
    for (const r of files) {
      expect(r.authorization).toBeNull();
      expect(JSON.stringify(r.headers)).not.toContain(TOKEN);
      expect(r.host).toBe('attachments.asana.com');
    }
    // the token went to the API host only, as a Bearer header, on every one of its requests
    expect(importFake.apiCalls().every((r) => r.host === 'app.asana.com' && r.authorization === `Bearer ${TOKEN}`)).toBe(true);
    // each file request follows its own attachments call with at most the other file requests between: the address had not expired
    for (const f of files) {
      const prior = importFake.requests.filter((r) => r.seq < f.seq).reverse().find((r) => r.host === 'app.asana.com')!;
      expect(prior.path).toBe('/api/1.0/attachments');
    }
    const stored = JSON.stringify((await q<{ s: unknown }>("select settings -> 'asana_imports' s from workspaces where id = $1", [ws]))[0]!.s);
    for (const [where, text] of Object.entries({ report: JSON.stringify(result.report), status: JSON.stringify(result.status), preview: JSON.stringify(result.preview), state: stored, logs: logged.join('\n') })) {
      expect(text, where).not.toContain(TOKEN);
      expect(text, where).not.toContain('attachments.asana.com');
      expect(text, where).not.toContain('sig=');
    }
    expect((await api(owner.token, ws, 'GET', '/connections')).body).not.toContain(TOKEN); // nor the connection screen's list
  });

  it('asks Asana only for the fields the importer reads (the recorder\'s allowlist)', () => {
    const asked = new Set<string>();
    for (const r of importFake.apiCalls()) for (const f of (r.query.get('opt_fields') ?? '').split(',').filter(Boolean)) asked.add(`${r.path.replace('/api/1.0', '').replace(/\/\d+/g, '/{gid}')}:${f}`);
    expect(importFake.apiCalls().every((r) => r.query.has('opt_fields'))).toBe(true);
    expect(importFake.apiCalls().every((r) => !r.query.has('limit') || r.query.get('limit') === '100')).toBe(true);
    const byPath = new Map<string, string[]>();
    for (const a of asked) { const [p, f] = a.split(':') as [string, string]; byPath.set(p, [...(byPath.get(p) ?? []), f]); }
    expect([...byPath.keys()].sort()).toEqual(['/attachments', '/projects/{gid}', '/projects/{gid}/sections', '/projects/{gid}/task_counts', '/projects/{gid}/tasks', '/tasks/{gid}/stories', '/tasks/{gid}/subtasks']);
    expect(byPath.get('/projects/{gid}/task_counts')).toEqual(['num_tasks']);
    expect(byPath.get('/attachments')!.sort()).toEqual(['download_url', 'name', 'resource_subtype', 'size']);
    expect(byPath.get('/tasks/{gid}/stories')!.sort()).toEqual(['created_at', 'created_by.email', 'created_by.name', 'resource_subtype', 'text', 'type']);
  });

  it('matches people to EXISTING members by email and invites nobody', async () => {
    const people = result.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('Person '));
    expect(people.map((p: { what: string }) => p.what).join('\n')).toContain('bob@example.test');
    expect(people.map((p: { what: string }) => p.what).join('\n')).toContain('Cy Fixture'); // Asana shared no email: named, never guessed
    expect(people.every((p: { why: string }) => p.why.includes('nobody is invited'))).toBe(true);
    expect(result.report.detail.people.matched_to_members).toBeGreaterThan(0);
    expect(await count('select count(*) n from invites where workspace_id = $1', [ws])).toBe(baseline.invites);
    expect(await count('select count(*) n from memberships where workspace_id = $1', [ws])).toBe(baseline.memberships);
    expect(await count("select count(*) n from \"user\" where email = 'bob@example.test'")).toBe(0);
  });

  it('a second run updates every task and duplicates nothing: records, relations, links, comments and files', async () => {
    const before = await footprint(ws);
    const snapBefore = await snapshot(ws);
    // a person edited a description in StoryOS since the first run: the second run must not overwrite it
    const edited = (await recordsNamed(ws, 'Sitemap and wireframes'))[0]!.id;
    await pool.query('update documents set content = $2::jsonb, version = version + 1 where record_id = $1', [edited, JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Edited in StoryOS after the import', styles: {} }] }])]);
    // something changed in Asana between the runs: a renamed subtask, and a value removed from a task
    importFake.data.tasks[AS.subB].name = 'Footer wireframe (renamed)';
    importFake.data.tasks[AS.blocker].completed = false;
    importFake.setFileStatus(null);
    const second = await runImport(ws);
    expect(second.status.state).toBe('done');
    expect(second.report.counts).toMatchObject({ tasks: 9, created: 0, updated: 9 });
    const after = await footprint(ws);
    expect({ ...after, state: null }).toEqual({ ...before, state: null }); // same spaces, folders, databases, fields, records, relations, LINKS, comments, attachments, files
    const snapAfter = (await snapshot(ws)) as Record<string, { records: string[] }>;
    expect(snapAfter['Website relaunch']!.records.some((r) => r.startsWith('Footer wireframe (renamed)|'))).toBe(true);
    expect(snapAfter['Website relaunch']!.records).toHaveLength(6);
    const clean = JSON.parse(JSON.stringify(snapBefore)) as Record<string, { records: string[] }>;
    for (const k of ['Brand refresh', 'Office admin', 'Asana projects']) expect(snapAfter[k]).toEqual(clean[k]);
    expect(await valueOf(ws, 'Website relaunch', 'Content audit', 'Completed')).toBe(false); // an updated value is updated
    const kept = JSON.stringify((await q<{ c: unknown }>('select content c from documents where record_id = $1', [edited]))[0]!.c);
    expect(kept).toContain('Edited in StoryOS after the import');
    expect(kept).not.toContain('Plan the sitemap.');
    expect(second.report.detail.attachments).toMatchObject({ stored: 0, already_there: 3 });
    expect(second.report.detail.comments).toMatchObject({ created: 0 });
    expect(second.report.detail.comments.already_there).toBe(result.report.detail.comments.created);
  });
});

describe('the mapping (pure): what every custom field type becomes', () => {
  const def = (resource_subtype: string, extra: Record<string, unknown> = {}) => ({ gid: '1', name: 'F', resource_subtype, enum_options: [], ...extra }) as never;

  it('plans every documented type to a destination the field system can write, and never a relation or an attachment', () => {
    for (const subtype of Object.keys(CUSTOM_FIELD_TYPES)) {
      const [plan] = planCustomFields([def(subtype)]);
      if (plan!.how === 'dropped') continue;
      expect(SCALAR_DESTINATIONS.has(plan!.type!), `${subtype} -> ${plan!.type}`).toBe(true);
      expect(UNWRITABLE_FIELD_TYPES.has(plan!.type as never)).toBe(false);
    }
    expect(Object.keys(CUSTOM_FIELD_TYPES).sort()).toEqual(['date', 'enum', 'multi_enum', 'number', 'people', 'reference', 'text']);
  });

  it('drops a reference and a type nobody listed, with a reason, and copies a formula flat', () => {
    expect(planCustomFields([def('reference')])[0]).toMatchObject({ how: 'dropped' });
    expect(planCustomFields([def('star_rating')])[0]).toMatchObject({ how: 'dropped', lost: expect.stringContaining('star_rating') });
    expect(planCustomFields([def('number', { is_formula_field: true })])[0]).toMatchObject({ how: 'static_copy', type: 'number' });
    expect(planCustomFields([def('text', { id_prefix: 'WEB' })])[0]).toMatchObject({ how: 'native', type: 'text', lost: expect.stringContaining('custom ID') });
  });

  it('converts values defensively: a malformed one is dropped with a warning, never thrown', () => {
    const [num] = planCustomFields([def('number')]);
    expect(num!.convert!('x', {})).toMatchObject({ value: null, warning: 'not a number' });
    expect(num!.convert!(null, {})).toEqual({ value: null });
    const [date] = planCustomFields([def('date')]);
    expect(date!.convert!('nope', {})).toMatchObject({ value: null });
    expect(date!.convert!('2027-02-01T10:00:00.000Z', {})).toEqual({ value: '2027-02-01' });
    const [enumPlan] = planCustomFields([def('enum')]);
    expect(enumPlan!.convert!('Missing', { optionIds: new Map() })).toMatchObject({ value: null, warning: expect.stringContaining('not in the field') });
    const [people] = planCustomFields([def('people')]);
    expect(people!.convert!('not a list', { member: () => null })).toEqual({ value: [] });
    expect(people!.convert!([{ name: 'A', email: 'a@x.test' }], { member: () => 'u1' })).toEqual({ value: ['u1'] });
  });

  it('keeps the hue of an Asana colour name, and grey for none or an unknown one', () => {
    expect(paletteColorForAsana('dark-pink')).toBe(paletteColorForAsana('pink'));
    expect(paletteColorForAsana('none')).toBe('gray');
    expect(paletteColorForAsana(null)).toBe('gray');
    expect(paletteColorForAsana('chartreuse-with-sparkles')).toBe('gray');
    expect(paletteColorForAsana('red')).not.toBe('gray');
  });
});

describe('a long run: rate limits, paging, a run that is killed, a limit', () => {
  it('waits out an HTTP 429 for exactly the seconds Asana names, asks again, and counts every call it made', async () => {
    const { ws } = await freshWorkspace('rate limit', { member: false });
    const run = await runImport(ws, { comments: false, files: false }, () => fake.rateLimitAfter(3, 2));
    expect(run.status.state).toBe('done');
    expect(sleeps.filter((s) => s === 2000).length).toBeGreaterThanOrEqual(2); // Retry-After: 2 seconds, not a guessed minute
    expect(sleeps.some((s) => s === 60_000)).toBe(false);
    expect(run.report.counts.rate_limited_waits).toBeGreaterThanOrEqual(1);
    // a rejected request still counts against Asana's limit, and so against the import's
    expect(run.report.counts.api_calls).toBeGreaterThan(9 + 3 + 2);
  });

  it('stops with a clear failure when Asana keeps refusing, and a second start carries on from where it stopped', async () => {
    const { ws } = await freshWorkspace('refused', { member: false });
    const p = await preview(ws, ALL_PROJECTS, { comments: false, files: false });
    fake.rateLimitAfter(3, 200); // the start-time check of Asana's counts is three calls; the run's own are the ones refused
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const failed = (await api(owner.token, ws, 'GET', `/imports/runs/asana/${s.json().run_id}`)).json();
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/too fast \(HTTP 429\)/);
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    fake.rateLimitNext(0);
    const again = await runImport(ws, { comments: false, files: false });
    expect(again.runId).toBe(s.json().run_id);
    expect(again.status.state).toBe('done');
    expect(again.report.counts.tasks).toBe(9);
  });

  it('says the token was refused, in words that carry no answer from Asana', async () => {
    const { ws } = await freshWorkspace('bad token', { member: false });
    const p = await preview(ws);
    expect(p.statusCode).toBe(200);
    svc.seams = { transport: makeAsanaFake({ token: 'a-different-token' }).transport, sleep: async () => undefined };
    const res = await preview(ws);
    expect(res.statusCode).toBe(422);
    expect(res.body).toMatch(/did not accept the token \(HTTP 401\)/);
    expect(res.body).not.toContain(TOKEN);
  });

  it('reads a project page by page with the offset Asana hands back, to the last page, 100 to a page', async () => {
    const { ws } = await freshWorkspace('paging', { member: false });
    const f = makeFake(null, 99); // Office admin holds 101 tasks: one page of 100 and one of 1
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const run = await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.office}`]);
    expect(run.status.state).toBe('done');
    const pages = f.apiCalls().filter((r) => r.path.endsWith(`/projects/${AS.office}/tasks`));
    expect(pages.map((r) => r.query.get('offset'))).toEqual([null, 'off_100_g0']);
    expect(pages.every((r) => r.query.get('limit') === '100')).toBe(true);
    expect(run.report.detail.projects[0]).toMatchObject({ tasks: 101, asana_count: 101 });
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Office admin'", [ws])).toBe(101);
  });

  it('keeps every task when Asana gives fewer rows than asked for (a short page is not the last page)', async () => {
    const { ws } = await freshWorkspace('short pages', { member: false });
    fake.setPageCap(1);
    const run = await runImport(ws, { comments: false, files: false });
    expect(run.status.state).toBe('done');
    expect(run.report.counts.tasks).toBe(9);
    expect(fake.apiCalls().filter((r) => r.path.endsWith(`/projects/${AS.website}/tasks`)).map((r) => r.query.get('offset'))).toEqual([null, 'off_1_g0', 'off_2_g0']);
  });

  it('says so when Asana\'s own count disagrees with what was read', async () => {
    const { ws } = await freshWorkspace('count mismatch', { member: false });
    fake.countOverride[AS.office] = 40;
    const run = await runImport(ws, { comments: false, files: false });
    expect(run.status.state).toBe('done');
    expect(run.report.problems.join('\n')).toMatch(/Project "Office admin": Asana says it holds 40 tasks and the import read 2/);
    expect(run.report.counts.projects_count_mismatch).toBe(1);
  });

  it('resumes after the process is killed mid-run, and ends exactly where a clean run ends', async () => {
    const clean = await freshWorkspace('clean run', { member: false });
    await runImport(clean.ws, { comments: false });
    const cleanSnap = await snapshot(clean.ws);

    for (const kill of [{ killAfterPages: 2 }, { killAfterRecords: 4 }]) {
      const { ws } = await freshWorkspace(`killed ${JSON.stringify(kill)}`, { member: false });
      const f = makeFake(null);
      svc.seams = { transport: f.transport, sleep: async () => undefined, ...kill };
      const p = await preview(ws, ALL_PROJECTS, { comments: false });
      const started = await begin(ws, p.json().preview_id);
      expect(started.statusCode, started.body).toBe(202);
      await svc.settled(ws); // the "process" died: no failure was written, the lock and the checkpoint are as they were
      const mid = (await api(owner.token, ws, 'GET', `/imports/runs/asana/${started.json().run_id}`)).json();
      expect(mid.state).toBe('running');
      const written = await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null', [ws]);
      expect(written).toBeGreaterThan(3); // the three project records at least
      expect(written).toBeLessThan(12);

      // while the dead run's heartbeat is fresh the lock holds: a second start is refused, and nothing is written by it
      const refused = await begin(ws, (await preview(ws, ALL_PROJECTS, { comments: false })).json().preview_id);
      expect(refused.statusCode).toBe(409);
      expect(refused.body).toContain('already running');

      // ten minutes later the heartbeat is stale: the same run is taken over and finished
      svc.seams = { transport: f.transport, sleep: async () => undefined, now: () => Date.now() + 10 * 60_000 };
      const resumed = await begin(ws, (await preview(ws, ALL_PROJECTS, { comments: false })).json().preview_id);
      expect(resumed.statusCode, resumed.body).toBe(202);
      expect(resumed.json().run_id).toBe(started.json().run_id);
      await svc.settled(ws);
      const done = (await api(owner.token, ws, 'GET', `/imports/runs/asana/${started.json().run_id}`)).json();
      expect(done.state).toBe('done');
      expect(await snapshot(ws)).toEqual(cleanSnap); // same records, same Asana ids, same fields, same links: not one duplicate
    }
  });

  it('starts a project\'s tasks again when Asana no longer accepts the page marker of a stopped run', async () => {
    const { ws } = await freshWorkspace('expired offset', { member: false });
    const f = makeFake(null, 99);
    f.setPageCap(60);
    svc.seams = { transport: f.transport, sleep: async () => undefined, killAfterRecords: 61 }; // page one is saved with its marker, then the "process" dies
    const p = await preview(ws, [`project:${AS.office}`], { comments: false, files: false });
    const started = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    f.expireOffsets();
    svc.seams = { transport: f.transport, sleep: async () => undefined, now: () => Date.now() + 10 * 60_000 };
    const resumed = await begin(ws, (await preview(ws, [`project:${AS.office}`], { comments: false, files: false })).json().preview_id);
    expect(resumed.json().run_id).toBe(started.json().run_id);
    await svc.settled(ws);
    const report = (await api(owner.token, ws, 'GET', `/imports/runs/asana/${started.json().run_id}/report`)).json();
    expect(report.state).toBe('done');
    expect(report.problems.join('\n')).toMatch(/page marker expired/);
    expect(report.counts.tasks).toBe(101);
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Office admin'", [ws])).toBe(101);
  });

  it('stops before the call that would pass max_api_calls, says so, and carries on when started again', async () => {
    const { ws } = await freshWorkspace('call limit', { member: false });
    const first = await runImport(ws, { comments: false, files: false, max_api_calls: 10 });
    expect(first.status.state).toBe('failed');
    expect(first.status.error).toMatch(/limit of 10 Asana API calls/);
    expect(first.report.counts.api_calls).toBe(10);
    const second = await runImport(ws, { comments: false, files: false, max_api_calls: 500 });
    expect(second.runId).toBe(first.runId);
    expect(second.status.state).toBe('done');
    expect(second.report.counts.tasks).toBe(9);
    expect(second.report.counts.api_calls).toBeGreaterThan(10); // the spent calls add up across the resume
  });

  it('only an admin may import (the connection screen is admin-only too)', async () => {
    const { ws } = await freshWorkspace('roles', { member: false });
    const plain = await joinAs(app, owner.token, ws, 'Harbour roles Plain', 'member');
    const res = await api(plain.token, ws, 'POST', '/imports/previews', { source: 'asana', items: ALL_PROJECTS });
    expect(res.statusCode).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });
});

describe('what cannot come across is reported, not hidden', () => {
  it('an address that is not an Asana file host is never requested; an expired one is reported; the run still finishes', async () => {
    const { ws } = await freshWorkspace('file hosts', { member: false });
    fake.data.attachments[AS.multi]![0].url = 'https://evil.example/steal/sample.png';
    fake.data.attachments[AS.multi]![1].url = `https://user:pw@attachments.asana.com/files/8502/sample.pdf`;
    const run = await runImport(ws, { comments: false });
    expect(run.status.state).toBe('done');
    expect(fake.requests.some((r) => r.host === 'evil.example')).toBe(false);
    expect(fake.fileCalls().every((r) => r.host === 'attachments.asana.com' && r.authorization === null)).toBe(true);
    expect(fake.fileCalls().some((r) => r.path.includes('8502'))).toBe(false); // an address with credentials in it is refused too
    const failures = run.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File '));
    expect(failures.map((f: { what: string; why: string }) => f.why).join('\n')).toMatch(/not one of Asana's file hosts/);

    const ttl = await freshWorkspace('expired addresses', { member: false });
    fake.data.attachments[AS.multi]![0].url = undefined;
    fake.data.attachments[AS.multi]![1].url = undefined;
    fake.setUrlTtl(0);
    const expired = await runImport(ttl.ws, { comments: false });
    expect(expired.status.state).toBe('done');
    expect(expired.report.detail.attachments).toMatchObject({ stored: 0, failed: 3 });
    expect(expired.report.did_not_come_across.some((x: { why: string }) => /address was refused/.test(x.why))).toBe(true);
    expect(expired.report.counts.tasks).toBe(9);
  });

  it('a file over the attachment limit, and one whose bytes are not what its name says, are reported and leave nothing behind', async () => {
    const { ws } = await freshWorkspace('bad files', { member: false });
    fake.extraFiles['sample.png'] = { body: Buffer.from('this is plainly not a png'), type: 'image/png' };
    fake.data.attachments[AS.multi]![1].size = 5_000_000_000;
    const run = await runImport(ws, { comments: false });
    expect(run.status.state).toBe('done');
    const why = run.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File ')).map((x: { why: string }) => x.why).join('\n');
    expect(why).toMatch(/larger than StoryOS accepts/);
    expect(why).toMatch(/kind of file is not accepted|could not be stored/);
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0);
  });

  it('a dependency on a task that is not in the import is counted and left out, never invented', async () => {
    const { ws } = await freshWorkspace('unresolved', { member: false });
    fake.data.tasks['5005'].dependencies = [{ gid: '9999', resource_type: 'task' }]; // a task nobody imported
    const run = await runImport(ws, { comments: false, files: false });
    expect(run.status.state).toBe('done');
    expect(run.report.problems.join('\n')).toMatch(/1 dependency link\(s\) point at tasks that were not imported/);
    expect(run.report.counts.tasks).toBe(9);
  });

  it('a task with an empty title is imported as Untitled, and a task that cannot be written is reported without stopping the run', async () => {
    const { ws } = await freshWorkspace('odd tasks', { member: false });
    fake.data.tasks['5005'].name = '   ';
    fake.data.tasks['5006'].custom_fields = [{ gid: '1', name: 'Weird', resource_subtype: 'text', display_value: { not: 'a string' } }];
    const run = await runImport(ws, { comments: false, files: false });
    expect(run.status.state).toBe('done');
    expect((await recordsNamed(ws, 'Untitled')).length).toBe(1);
    expect(run.report.counts.tasks_failed).toBe(0);
  });

  it('a subtask listed in a project and a task whose subtasks cannot be read do not duplicate or stop the run', async () => {
    const { ws } = await freshWorkspace('subtask edge', { member: false });
    // the subtask is also a member of the Office project: it must be written once, through its parent
    fake.data.tasks[AS.subB].memberships = fake.data.tasks['5005'].memberships;
    fake.data.projectTasks[AS.office]!.push(AS.subB);
    const run = await runImport(ws, { comments: false, files: false });
    expect(run.status.state).toBe('done');
    expect(await recordsNamed(ws, 'Footer wireframe')).toHaveLength(1);
    expect((await recordsNamed(ws, 'Footer wireframe'))[0]!.db).toBe('Website relaunch');
    expect(run.report.problems.join('\n')).toMatch(/subtask\(s\) listed directly in a project were written through their parent/);
  });

  it('puts back what a person deleted between two runs, and says so', async () => {
    const { ws } = await freshWorkspace('deleted between', { member: false });
    await runImport(ws, { comments: false, files: false });
    await pool.query("update databases set deleted_at = now() where workspace_id = $1 and name = 'Office admin'", [ws]);
    await pool.query("update fields set deleted_at = now() where display_name = 'Go-live' and database_id in (select id from databases where workspace_id = $1)", [ws]);
    const second = await runImport(ws, { comments: false, files: false });
    expect(second.status.state).toBe('done');
    expect(second.report.problems.join('\n')).toMatch(/The database made for project "Office admin" was deleted, so the import made it again/);
    expect(second.report.problems.join('\n')).toMatch(/The field "Go-live" of "Website relaunch" was deleted, so the import made it again/);
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Office admin' and d.deleted_at is null", [ws])).toBe(2);
  });

  it('a task deleted in Asana between runs is not deleted here, and a value removed in Asana is cleared on the next run', async () => {
    const { ws } = await freshWorkspace('removed in asana', { member: false });
    await runImport(ws, { comments: false, files: false });
    delete fake.data.tasks['5006'];
    fake.data.projectTasks[AS.office] = ['5005'];
    fake.data.tasks['5005'].due_on = null;
    const second = await runImport(ws, { comments: false, files: false });
    expect(second.status.state).toBe('done');
    expect(await recordsNamed(ws, 'Order stationery')).toHaveLength(1); // it stays: an import never deletes
    expect(await valueOf(ws, 'Office admin', 'Renew insurance', 'Due date')).toBeNull();
  });
});

describe('a task\'s place is decided once (ticket #1505, condition 1)', () => {
  it('a later run that adds a project with a LOWER id never moves or copies a task; it only gains the link, and re-running the same set changes nothing', async () => {
    const { ws } = await freshWorkspace('placement', { member: false });
    // run 1: only Brand refresh (2002, the HIGHER id). The task in both projects is written there.
    const first = await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.brand}`]);
    expect(first.status.state).toBe('done');
    const before = await recordsNamed(ws, 'Brand colours in the CMS');
    expect(before).toHaveLength(1);
    expect(before[0]!.db).toBe('Brand refresh');
    const linksOf = async (id: string) => (await q<{ target: string }>(
      `select rb.title as target from record_links l join relations rel on rel.id = l.relation_id join fields fa on fa.id = rel.field_a_id join records rb on rb.id = l.to_record_id
        where l.from_record_id = $1 and fa.display_name = 'Projects' order by 1`, [id])).map((r) => r.target);
    expect(await linksOf(before[0]!.id)).toEqual(['Brand refresh']);

    // run 2: Website relaunch (2001, LOWER) is added. Under "lowest id wins" the task would now be written into Website relaunch as a second copy.
    const second = await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.website}`, `project:${AS.brand}`]);
    expect(second.status.state).toBe('done');
    const after = await recordsNamed(ws, 'Brand colours in the CMS');
    expect(after).toEqual(before); // ONE record, the same id, still in Brand refresh
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Website relaunch' and r.title = 'Brand colours in the CMS'", [ws])).toBe(0);
    expect(await linksOf(after[0]!.id)).toEqual(['Brand refresh', 'Website relaunch']); // the new link to the lower-id project
    // Status is still its section in the project it lives in (Brand refresh: Doing), and the Website section is the one counted
    expect(await labelsOf(await valueOf(ws, 'Brand refresh', 'Brand colours in the CMS', 'Status'))).toEqual(['Doing']);
    expect(second.report.detail.sections_not_used_as_status).toEqual({ count: 1, examples: [{ task: 'Brand colours in the CMS', project: 'Website relaunch', section: 'Review' }] });

    // run 3: the same set again changes nothing
    const snap = await snapshot(ws);
    const counts = await footprint(ws);
    const third = await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.website}`, `project:${AS.brand}`]);
    expect(third.status.state).toBe('done');
    expect(await snapshot(ws)).toEqual(snap);
    const again = await footprint(ws);
    expect({ ...again, state: null }).toEqual({ ...counts, state: null });
    expect(await recordsNamed(ws, 'Brand colours in the CMS')).toEqual(before);
  });

  it('a task that lives in a project this run does not include is left alone, never copied into another database, and the report says so', async () => {
    const { ws } = await freshWorkspace('placement outside', { member: false });
    await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.brand}`]);
    const before = await recordsNamed(ws, 'Brand colours in the CMS');
    const run = await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.website}`]);
    expect(run.status.state).toBe('done');
    expect(await recordsNamed(ws, 'Brand colours in the CMS')).toEqual(before);
    expect(run.report.problems.join('\n')).toMatch(/1 task\(s\) were imported earlier into a project this run does not include/);
  });

  it('a task in a single project reports zero sections not used as Status', async () => {
    const { ws } = await freshWorkspace('single project sections', { member: false });
    const run = await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.office}`]);
    expect(run.status.state).toBe('done');
    expect(run.report.detail.sections_not_used_as_status).toEqual({ count: 0, examples: [] });
    expect(run.report.counts.sections_not_used_as_status).toBe(0);
    expect(run.report.did_not_come_across.some((l: { what: string }) => /section\(s\) of tasks/.test(l.what))).toBe(false);
  });
});

describe('a credential in an import request is refused by the RULE and never echoed', () => {
  const SECRET_VALUE = 'hunter2-not-a-real-password';
  it('refuses with 400 and the rule\'s own words (not a 422 from the body shape), reads nothing and writes nothing', async () => {
    const { ws } = await freshWorkspace('credential refusal', { member: false });
    const good = (await preview(ws, ALL_PROJECTS, { comments: false })).json().preview_id as string;
    const mark = fake.requests.length;
    const before = await footprint(ws);
    // every body here is VALID under the strict schema, so only the credential rule can refuse it: a 422 would mean the wrong layer answered
    const previews: Array<Record<string, unknown>> = [
      { source: 'asana', items: ALL_PROJECTS, options: { api_key: TOKEN } },
      { source: 'asana', items: ALL_PROJECTS, options: { personal_access_token: TOKEN } },
      { source: 'asana', items: ALL_PROJECTS, options: { password: SECRET_VALUE } },
      { source: 'asana', items: ALL_PROJECTS, options: { Authorization: `Bearer ${TOKEN}` } },
      { source: 'asana', items: ALL_PROJECTS, options: { pat: 'x' } },
      { source: 'asana', items: [`Bearer ${TOKEN}`] },
    ];
    for (const body of previews) {
      const res = await api(owner.token, ws, 'POST', '/imports/previews', body);
      expect(res.statusCode, JSON.stringify(body).replace(TOKEN, '<token>')).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      for (const secret of [TOKEN, SECRET_VALUE]) expect(res.body).not.toContain(secret);
    }
    for (const body of [{ preview_id: good, invite_people: [`Bearer ${TOKEN}`] }, { preview_id: good, token: TOKEN }, { preview_id: good, api_key: TOKEN }]) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect([400, 422]).toContain(res.statusCode);
      expect(res.body).not.toContain(TOKEN);
    }
    // an Asana token has no documented shape, so no VALUE rule is added for it: a bare one in an undeclared option is refused by the strict
    // schema (422), and its value is not echoed
    const bare = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'asana', items: ALL_PROJECTS, options: { note: TOKEN } });
    expect(bare.statusCode).toBe(422);
    expect(bare.body).not.toContain(TOKEN);
    expect(fake.requests.length).toBe(mark); // not one request to Asana
    expect(await footprint(ws)).toEqual(before);
    expect(await count('select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null', [ws])).toBe(0);
  });
});

// ───────────────────────── the same thing through the MCP tool ─────────────────────────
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
    const client = new Client({ name: 'asana-test', version: '0.0.0' });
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

  it('sources, list, preview, start, status and report Asana through the SAME tool; the token never appears in any answer, and the tool cannot be given one', async () => {
    const notYet = await freshWorkspace('mcp not connected', { connect: false, member: false });
    const refused = await tool(notYet.ws, { action: 'preview', source: 'asana', items: ALL_PROJECTS });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`/w/${notYet.ws}/settings/integrations/asana`);

    const { ws } = await freshWorkspace('mcp', { member: false });
    const sources = await tool(ws, { action: 'sources' });
    expect(sources.json().sources.find((s: { source: string }) => s.source === 'asana')).toMatchObject({ connected: true, selection: 'items' });
    const listed = await tool(ws, { action: 'list', source: 'asana' });
    expect(listed.json().items.map((i: { id: string }) => i.id)).toContain(`project:${AS.website}`);
    const p = await tool(ws, { action: 'preview', source: 'asana', items: ALL_PROJECTS, options: { comments: false } });
    expect(p.json()).toMatchObject({ source: 'asana', total: 7, writes_nothing: true });
    const started = await tool(ws, { action: 'start', preview_id: p.json().preview_id });
    await svc.settled(ws);
    const run = started.json().run_id as string;
    const status = await tool(ws, { action: 'status', source: 'asana', run_id: run });
    const report = await tool(ws, { action: 'report', source: 'asana', run_id: run });
    expect(status.json().state).toBe('done');
    expect(report.json().counts).toMatchObject({ tasks: 9, projects: 3 });
    for (const t of [sources.text, listed.text, p.text, started.text, status.text, report.text]) expect(t).not.toContain(TOKEN);
    const viaOptions = await tool(ws, { action: 'preview', source: 'asana', items: ALL_PROJECTS, options: { token: TOKEN } });
    expect(viaOptions.isError).toBe(true);
    expect(viaOptions.text).not.toContain(TOKEN);
    const viaArgument = await tool(ws, { action: 'preview', source: 'asana', items: ALL_PROJECTS, api_key: TOKEN });
    expect(viaArgument.isError).toBe(true);
    expect(viaArgument.text).not.toContain(TOKEN);
  });
});

// ───────────────────────── ticket #1564: a problem line names the item by its title; the report names the spaces ─────────────────────────
describe('a problem line names the item by its title, and the logs hold no title (ticket #1564)', () => {
  let ws: string;
  let report: ReportLike;
  let logs: ReturnType<typeof captureLogs>;
  let restoreWrites: () => void;
  const ids = { titled: '', long: '', markup: '', empty: '' };

  beforeAll(async () => {
    const made = await freshWorkspace('report titles');
    ws = made.ws;
    const f = makeFake(made.member, 4);
    const gids = f.data.projectTasks[AS.office]!.slice(0, 4);
    [TITLES.titled, TITLES.long, TITLES.markup, TITLES.empty].forEach((title, i) => { f.data.tasks[gids[i]!].name = title; });
    Object.assign(ids, idsOf(gids));
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    logs = captureLogs();
    restoreWrites = failWritesOf(app, Object.values(ids));
    const run = await runImport(ws, { comments: false, files: false }, undefined, [`project:${AS.office}`]);
    expect(run.status.state).toBe('done');
    report = run.report;
  }, 180_000);
  afterAll(() => { restoreWrites?.(); logs?.restore(); });

  it('names a titled task by its title, a task with no title by its id, cuts a long title, and shows markup as the plain characters it is', () => {
    expect(report.problems.filter((p) => p.includes('was not imported'))).toHaveLength(4);
    expectTitleLines(report.problems, 'task', 'Office admin', ids);
  });

  it('puts no title in a server log, not even through the message of the error that stopped the write', () => {
    expect(report.problems.join('\n')).toContain(MARK);
    expectNoTitleInLogs(logs.lines);
  });

  it('a run that dies on an unexpected error logs where, not what: no title reaches the log', async () => {
    const { ws: ws2 } = await freshWorkspace('report titles, a dying run');
    const f = makeFake(null);
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const spy = vi.spyOn(app.get(SpacesService), 'create').mockRejectedValue(new Error(`could not create the space "${TITLES.titled}"`));
    try {
      const run = await runImport(ws2, { comments: false, files: false }, undefined, [`project:${AS.office}`]);
      expect(run.status.state).toBe('failed');
    } finally {
      spy.mockRestore();
    }
    expect(logs.lines.some((l) => l.includes('failed'))).toBe(true);
    expectNoTitleInLogs(logs.lines);
  });
});

describe('the report names the spaces the import made (ticket #1564)', () => {
  let ws: string;
  let member: Person;
  let runId: string;
  let spaceId: string;
  const reportAs = async (p: Person, id = runId) => {
    const row = await app.get(DB).query.memberships.findFirst({ where: and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)) });
    const ctx: ImportContext = { membership: row!, workspaceId: ws, userId: p.id };
    return (await app.get(AsanaImportSource).report(ctx, id)) as unknown as ReportLike;
  };

  beforeAll(async () => {
    fake = makeFake(null);
    svc.seams = { transport: fake.transport, sleep: async () => undefined };
    const made = await freshWorkspace('spaces');
    ws = made.ws;
    member = made.member!;
    runId = (await runImport(ws, { comments: false, files: false })).runId;
    spaceId = (await q<{ id: string }>("select id from spaces where workspace_id = $1 and name = 'Harbour Studio'", [ws]))[0]!.id;
  }, 180_000);

  it('lists one { id, name } per Asana workspace the run made a space for, matching a hand count', async () => {
    // Hand count: the fake holds ONE Asana workspace (Harbour Studio) with three projects in two teams: ONE space.
    const r = await reportAs(member);
    expect(r.detail.spaces).toEqual([{ id: spaceId, name: 'Harbour Studio' }]);
    await expectSpacesShape(r, pool, 1);
  });

  it('adds spaces as the LAST key of detail and moves nothing else', async () => {
    expect(Object.keys((await reportAs(member)).detail)).toEqual(['projects', 'attachments', 'comments', 'sections_not_used_as_status', 'people', 'api_calls', 'spaces']);
  });

  it('carries the same list through the shared route', async () => {
    const res = await api(owner.token, ws, 'GET', `/imports/runs/asana/${runId}/report`);
    expect(res.json().detail.spaces).toEqual([{ id: spaceId, name: 'Harbour Studio' }]);
  });

  it('names only the spaces the caller can open, and leaves out one deleted since', async () => {
    await setRestricted(app, owner.token, ws, 'space', spaceId, true);
    try {
      expect((await reportAs(member)).detail.spaces).toEqual([]);
      await grant(app, owner.token, ws, member.id, { space_id: spaceId }, 'viewer');
      expect((await reportAs(member)).detail.spaces).toEqual([{ id: spaceId, name: 'Harbour Studio' }]);
    } finally {
      await setRestricted(app, owner.token, ws, 'space', spaceId, false);
    }
    await pool.query('update spaces set deleted_at = now() where id = $1', [spaceId]);
    try {
      const gone = await api(owner.token, ws, 'GET', `/imports/runs/asana/${runId}/report`);
      expect(gone.statusCode).toBe(200);
      expect(gone.json().detail.spaces).toEqual([]);
    } finally {
      await pool.query('update spaces set deleted_at = null where id = $1', [spaceId]);
    }
  });

  it('lists the same space once when the import runs again over what it made', async () => {
    svc.seams = { transport: makeFake(null).transport, sleep: async () => undefined };
    const again = await runImport(ws, { comments: false, files: false });
    expect(again.runId).not.toBe(runId);
    expect(again.report.detail.spaces).toEqual([{ id: spaceId, name: 'Harbour Studio' }]);
    expect(await count("select count(*) n from spaces where workspace_id = $1 and name = 'Harbour Studio' and deleted_at is null", [ws])).toBe(1);
  });

  it('lists the space once when a run is killed and resumed, and what a partial run holds so far', async () => {
    const { ws: ws3 } = await freshWorkspace('spaces, killed', { member: false });
    const f = makeFake(null);
    svc.seams = { transport: f.transport, sleep: async () => undefined, killAfterRecords: 4 };
    const p = await preview(ws3, ALL_PROJECTS, { comments: false });
    const started = await begin(ws3, p.json().preview_id);
    expect(started.statusCode, started.body).toBe(202);
    await svc.settled(ws3); // the "process" died: the run is still marked running
    const row = await app.get(DB).query.memberships.findFirst({ where: eq(memberships.workspaceId, ws3) }); // the workspace's only member: the person who made it
    const ctx: ImportContext = { membership: row!, workspaceId: ws3, userId: row!.userId };
    const partial = (await app.get(AsanaImportSource).report(ctx, started.json().run_id)) as unknown as ReportLike;
    expect(partial.detail.spaces).toHaveLength(1); // the space of the projects reached so far, once
    svc.seams = { transport: f.transport, sleep: async () => undefined, now: () => Date.now() + 10 * 60_000 };
    const resumed = await begin(ws3, (await preview(ws3, ALL_PROJECTS, { comments: false })).json().preview_id);
    expect(resumed.json().run_id).toBe(started.json().run_id);
    await svc.settled(ws3);
    const done = (await api(owner.token, ws3, 'GET', `/imports/runs/asana/${started.json().run_id}/report`)).json();
    expect(done.state).toBe('done');
    await expectSpacesShape(done, pool, 1);
    expect(done.detail.spaces).toEqual(partial.detail.spaces); // the resume added nothing and listed nothing twice
  });

  it('an unknown run id answers as before and carries no spaces', async () => {
    const res = await api(owner.token, ws, 'GET', '/imports/runs/asana/no-such-run/report');
    expect(res.json().state).toBe('unknown');
    expect(res.json().detail).toBeUndefined();
  });
});
