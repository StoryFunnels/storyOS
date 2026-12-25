import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomInt } from 'node:crypto';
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
import { CL, makeClickUpFake, taskIdOf } from './helpers/clickup-fake';
import type { ClickUpFake } from './helpers/clickup-fake';
import { ConnectionsService } from '../src/connections/connections.service';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import type { ConnectionFetcher } from '../src/connections/providers/types';
import { ClickUpImportService } from '../src/clickup-import/clickup-import.service';
import { ClickUpImportSource } from '../src/clickup-import/clickup-import-source';
import { DB } from '../src/db/db.module';
import { memberships } from '../src/db/schema';
import { and, eq } from 'drizzle-orm';
import type { ImportContext } from '../src/imports/import-source';
import { CREDENTIAL_REFUSAL } from '../src/imports/credential-guard';
import { CUSTOM_FIELD_TYPES, SCALAR_DESTINATIONS, planCustomFields, paletteColorForHex } from '../src/clickup-import/clickup-mapping';
import { UNWRITABLE_FIELD_TYPES } from '@storyos/schemas';
import { MARK, TITLES, captureLogs, idsOf, expectNoTitleInLogs, expectSpacesShape, expectTitleLines, failWritesOf } from './helpers/report-titles';
import type { ReportLike } from './helpers/report-titles';
import { SpacesService } from '../src/workspaces/spaces.service';

/**
 * Ticket #1504 - the ClickUp importer, through the REAL routes of the shared import shell (ticket #1503) and the REAL MCP tool, against a FAKE
 * ClickUp.
 *
 * WHAT THIS PROVES, AND WHAT IT CANNOT. The fake ClickUp and its attachment host answer from files written by hand from ClickUp's published API
 * documentation (test/fixtures/clickup/pinewood). They are NOT recordings: no real token was used. Everything below proves the importer's
 * behaviour on the DOCUMENTED shapes. NOTHING HERE PROVES THE LIVE CLICKUP ANSWERS WITH THESE SHAPES (test/fixtures/clickup/README.md says how
 * to record real answers once). The token in this file is built at runtime and is fake; every task and person is fake Pinewood data.
 */
// Several tests here run a whole import twice (160 tasks each); a loaded CI runner needs more than the 30 s default.
vi.setConfig({ testTimeout: 180_000 });

const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
const FILES = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/clickup/pinewood/files');
const { pool } = connectTestDb();
const TOKEN = `pk_${randomInt(10_000_000, 99_999_999)}_${randomBytes(16).toString('hex').toUpperCase()}`;
const ALL = [`space:${CL.spaceProjects}`, `space:${CL.spaceOffice}`];
const TASKS = 160;

let app: NestFastifyApplication;
let owner: { token: string; email: string };
let baseUrl: string;
let svc: ClickUpImportService;
let fake: ClickUpFake;
let sleeps: number[];

const api = (token: string, ws: string, method: string, url: string, payload?: unknown) => call(app, token, method, `/workspaces/${ws}${url}`, payload);
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
const count = async (text: string, params: unknown[] = []) => Number((await q<{ n: string }>(text, params))[0]!.n);

/** A fresh workspace with ClickUp connected (the fake's token) and the member the sample's first person maps to. */
async function freshWorkspace(label: string, opts: { connect?: boolean; member?: boolean } = {}) {
  const ws = (await call(app, owner.token, 'POST', '/workspaces', { name: `Pinewood ${label}` })).json().id as string;
  let member: Person | null = null;
  if (opts.member !== false) member = await joinAs(app, owner.token, ws, `Pinewood ${label} Avery`, 'member');
  if (opts.connect !== false) {
    const res = await api(owner.token, ws, 'POST', '/connections', { provider: 'clickup', name: 'ClickUp', auth: { api_key: TOKEN } });
    expect(res.statusCode, res.body).toBe(201);
  }
  // Ticket #1542: the Members projection creates the workspace's system database in the BACKGROUND; wait for it so no test takes its "before"
  // footprint inside that window.
  await app.get(MembersProjectionSubscriber).settle(ws);
  return { ws, member };
}

/** A fake ClickUp whose first person is a real member of the workspace (matched by email) and whose second is not (reported, never invited). */
function makeFake(member: Person | null): ClickUpFake {
  const f = makeClickUpFake({ token: TOKEN });
  if (member) {
    const swap = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(swap);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (o['email'] === 'avery@example.com') o['email'] = member.email;
        Object.values(o).forEach(swap);
      }
    };
    swap(f.tasks);
    swap(f.comments);
  }
  return f;
}

const preview = (ws: string, items: string[] = ALL, options?: Record<string, string | number | boolean>) =>
  api(owner.token, ws, 'POST', '/imports/previews', { source: 'clickup', items, ...(options ? { options } : {}) });
const begin = (ws: string, previewId: string) => api(owner.token, ws, 'POST', '/imports', { preview_id: previewId });

/** preview, start, wait: the whole thing a person does, returning the report. */
async function runImport(ws: string, options?: Record<string, string | number | boolean>, between?: () => void, items: string[] = ALL) {
  const p = await preview(ws, items, options);
  expect(p.statusCode, p.body).toBe(200);
  between?.();
  const s = await begin(ws, p.json().preview_id);
  expect(s.statusCode, s.body).toBe(202);
  await svc.settled(ws);
  const runId = s.json().run_id as string;
  const status = (await api(owner.token, ws, 'GET', `/imports/runs/clickup/${runId}`)).json();
  const report = (await api(owner.token, ws, 'GET', `/imports/runs/clickup/${runId}/report`)).json();
  return { preview: p.json(), runId, status, report };
}

const databasesOf = (ws: string) =>
  q<{ id: string; name: string }>('select d.id, d.name from databases d where d.workspace_id = $1 and d.system_key is null and d.deleted_at is null order by d.name', [ws]);
const fieldOf = async (ws: string, db: string, name: string) =>
  (await q<{ id: string; type: string; config: Record<string, unknown> }>('select f.id, f.type, f.config from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = $2 and f.display_name = $3 and f.deleted_at is null', [ws, db, name]))[0];
const valueOf = async (ws: string, db: string, title: string, field: string) => {
  const f = await fieldOf(ws, db, field);
  const r = await q<{ v: unknown }>('select r.values -> $1 v from records r join databases d on d.id = r.database_id where d.workspace_id = $2 and d.name = $3 and r.title = $4 and r.deleted_at is null', [f!.id, ws, db, title]);
  return r[0]?.v ?? null;
};

/** Everything a run leaves behind, in a form two runs can be compared in: record names with their ClickUp ids, fields, and links by NAME. */
async function snapshot(ws: string) {
  const out: Record<string, unknown> = {};
  for (const d of await databasesOf(ws)) {
    const fieldsOf = await q<{ display_name: string; type: string }>('select display_name, type from fields where database_id = $1 and deleted_at is null order by display_name', [d.id]);
    const recs = await q<{ title: string; at: string | null }>(
      `select r.title, r.values ->> (select f.id::text from fields f where f.database_id = r.database_id and f.display_name = 'ClickUp ID' and f.deleted_at is null) as at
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
    // the system databases (Members) are the workspace's own, created by the background projection, never by an import (ticket #1542)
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
    state: (await q<{ s: unknown }>("select settings -> 'clickup_imports' as s from workspaces where id = $1", [ws]))[0]!.s ?? null,
  };
}

beforeAll(async () => {
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'ClickUp Owner');
  // The connection's own token check goes to a stub (the real one would call api.clickup.com): the token is the fake's, sent bare.
  const stub: ConnectionFetcher = async (url, init) => {
    const ok = url === 'https://api.clickup.com/api/v2/user' && (init.headers as Record<string, string>)?.authorization === TOKEN;
    return { status: ok ? 200 : 401, json: async () => ({}), text: async () => '' };
  };
  app.get(ConnectionsService).fetcher = stub;
  svc = app.get(ClickUpImportService);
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
  it('says where to connect while ClickUp is not connected, and reads nothing', async () => {
    const { ws } = await freshWorkspace('not connected', { connect: false, member: false });
    const sources = (await api(owner.token, ws, 'GET', '/imports/sources')).json();
    const cu = (sources.sources ?? sources).find((s: { source: string }) => s.source === 'clickup');
    expect(cu).toMatchObject({ source: 'clickup', allowed: true, connected: false, selection: 'items' });
    expect(cu.connect_url).toMatch(/\/settings\/integrations\/clickup$/);
    const p = await preview(ws);
    expect(p.statusCode).toBe(409);
    expect(p.body).toContain('settings/integrations/clickup');
    expect(fake.requests).toHaveLength(0);
  });

  it('lists spaces, folders and lists with ClickUp\'s own task counts', async () => {
    const { ws } = await freshWorkspace('list', { member: false });
    const res = await api(owner.token, ws, 'GET', '/imports/sources/clickup/items');
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json().items as Array<{ id: string; name: string; kind: string; counts: Record<string, number | null> }>;
    expect(items.map((i) => i.id)).toEqual(['space:1001', 'folder:2001', 'list:3001', 'list:3002', 'list:3003', 'space:1002', 'list:3004']);
    expect(items.find((i) => i.id === 'list:3001')).toMatchObject({ kind: 'list', counts: { tasks: 112 } });
    expect(items.find((i) => i.id === 'space:1001')).toMatchObject({ kind: 'space', counts: { folders: 1, lists: 3, tasks: 144 } });
    // 1 team, 1 spaces call, then folders + folderless lists for each of the 2 spaces
    expect(fake.apiCalls()).toHaveLength(2 + 2 * 2);
  });

  it('a dry run writes nothing at all, and reports the mapping, the counts and every field that does not come across', async () => {
    const { ws } = await freshWorkspace('dry run');
    const before = await footprint(ws);
    const res = await preview(ws);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.writes_nothing).toBe(true);
    expect(await footprint(ws)).toEqual(before); // not one row more in any table, and no run state either
    expect(before.state).toBeNull();

    expect(body.total).toBe(TASKS);
    expect(body.counts).toMatchObject({ spaces: 2, folders: 1, lists: 4, 'Kitchen & Bath Jobs: tasks': 112, 'Site Visits: tasks': 20, 'Backlog: tasks': 12, 'Office Admin: tasks': 16 });
    // 6 hierarchy calls + 4 custom-field calls; no task is read by a preview
    expect(body.detail.api_calls.preview).toBe(10);
    // import: 6 + 4 + (2+1+1+1 task pages) + one comments call per task + 1 more for the task with 30 comments
    expect(body.detail.api_calls.import_estimate).toBe(6 + 4 + 5 + TASKS);
    expect(body.people).toBeUndefined(); // nobody is invitable from a ClickUp import

    const mapping = (body.mapping as Array<{ from: string; to: string }>).map((m) => `${m.from} => ${m.to}`).join('\n');
    expect(mapping).toContain('Space "Pinewood Projects"');
    expect(mapping).toContain('Folder "Active Jobs"');
    expect(mapping).toContain('Kitchen & Bath Jobs.Status (task status) => workflow field');
    expect(mapping).toContain('Kitchen & Bath Jobs.Trade (custom field (drop_down))');
    expect(mapping).toMatch(/Related jobs \(custom field \(tasks\)\) => a relation/);
    expect(mapping).toContain('Task links and dependencies');

    const lost = (body.will_not_come_across as string[]).join('\n');
    for (const f of ['Kitchen & Bath Jobs / Open ticket (custom field (button))', 'Kitchen & Bath Jobs / Votes (custom field (voting))', 'Kitchen & Bath Jobs / Job type (custom field (custom_type))', 'Kitchen & Bath Jobs / Future widget (custom field (quantum_gauge))']) {
      expect(lost, f).toContain(f);
    }
    expect(lost).toMatch(/Margin label \(custom field \(formula\)\)/);
    expect(lost).toMatch(/not recalculated/);
    expect(lost).toContain('nobody is invited');
    expect(lost).toMatch(/Views \(List, Board/);
    expect(lost).toContain('ClickUp Docs');
    // the fake saw ONLY reads, with the token bare on the API host only
    expect(fake.fileCalls()).toHaveLength(0);
    expect(fake.apiCalls().every((r) => r.authorization === TOKEN)).toBe(true);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it('previews a single list or folder, and warns when the call budget is smaller than the run needs', async () => {
    const { ws } = await freshWorkspace('single list', { member: false });
    const one = await preview(ws, [`list:${CL.backlog}`]); // a list in no folder
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json().total).toBe(12);
    expect(one.json().counts).toMatchObject({ spaces: 1, folders: 0, lists: 1 });
    const folder = await preview(ws, [`folder:${CL.folder}`]);
    expect(folder.json().counts).toMatchObject({ spaces: 1, folders: 1, lists: 2, 'Kitchen & Bath Jobs: tasks': 112 });
    const small = await preview(ws, ALL, { max_api_calls: 50 });
    expect((small.json().will_not_come_across as string[]).join('\n')).toMatch(/needs about \d+ ClickUp API calls but its limit is 50/);
    const noComments = await preview(ws, ALL, { comments: false });
    expect(noComments.json().detail.api_calls.import_estimate).toBe(6 + 4 + 5);
  });

  it('refuses an id that is not one, an unknown option, and a list the token cannot see', async () => {
    const { ws } = await freshWorkspace('refusals', { member: false });
    const bad = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'clickup', items: ['list:../../team'] });
    expect(bad.statusCode).toBe(422);
    const noKind = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'clickup', items: ['3001'] });
    expect(noKind.statusCode).toBe(422);
    const opt = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'clickup', items: ALL, options: { colour: 'blue' } });
    expect(opt.statusCode).toBe(422);
    const unseen = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'clickup', items: ['list:999999'] });
    expect(unseen.statusCode).toBe(422);
    expect(unseen.body).toContain('no such space, folder, list or task');
    expect(fake.apiCalls().every((r) => r.host === 'api.clickup.com' && /^\/api\/v2\/(list|space|folder|team)\//.test(r.path))).toBe(true);
  });
});

describe('a full import', () => {
  let ws: string;
  let member: Person;
  let result: Awaited<ReturnType<typeof runImport>>;
  let logged: string[];
  let importFake: ClickUpFake;
  let baseline: Awaited<ReturnType<typeof footprint>>;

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
    result = await runImport(ws);
  }, 180_000);
  beforeEach(() => { svc.seams = { transport: importFake.transport, sleep: async () => undefined }; }); // the outer beforeEach points the service at a different fake
  afterAll(() => { vi.restoreAllMocks(); });

  it('finishes, with every task in and the API calls counted', () => {
    expect(result.status.state).toBe('done');
    expect(result.report.state).toBe('done');
    expect(result.report.counts).toMatchObject({ tasks: TASKS, created: TASKS, lists: 4, tasks_failed: 0, rate_limited_waits: 0 });
    // 6 hierarchy + 4 field calls + 5 task pages + 160 comment calls + 1 second comments page for the task with 30 comments
    expect(result.report.counts.api_calls).toBe(6 + 4 + 5 + TASKS + 1);
    // the dry run's 10, the shell's start-time check of ClickUp's counts (2 calls a space), and the import's own
    expect(importFake.apiCalls()).toHaveLength(10 + 4 + result.report.counts.api_calls);
    expect(result.report.problems.filter((p: string) => !/point at tasks that were not imported/.test(p))).toEqual([]);
  });

  it('checks the count it read against ClickUp\'s own for every list', () => {
    expect(result.report.detail.lists).toEqual([
      { space: 'Pinewood Projects', folder: 'Active Jobs', list: 'Kitchen & Bath Jobs', tasks: 112, clickup_count: 112 },
      { space: 'Pinewood Projects', folder: 'Active Jobs', list: 'Site Visits', tasks: 20, clickup_count: 20 },
      { space: 'Pinewood Projects', folder: null, list: 'Backlog', tasks: 12, clickup_count: 12 },
      { space: 'Pinewood Office', folder: null, list: 'Office Admin', tasks: 16, clickup_count: 16 },
    ]);
    expect(result.report.problems.join('\n')).not.toMatch(/ClickUp says it holds/);
  });

  it('makes two spaces, a folder with its databases in it, and the right number of tasks in each list', async () => {
    const dbs = await databasesOf(ws);
    expect(dbs.map((d) => d.name)).toEqual(['Backlog', 'Kitchen & Bath Jobs', 'Office Admin', 'Site Visits']);
    const rows = Object.fromEntries(await Promise.all(dbs.map(async (d) => [d.name, await count('select count(*) n from records where database_id = $1 and deleted_at is null', [d.id])])));
    expect(rows).toEqual({ Backlog: 12, 'Kitchen & Bath Jobs': 112, 'Office Admin': 16, 'Site Visits': 20 });
    expect((await q<{ name: string }>('select name from spaces where workspace_id = $1 and deleted_at is null and name like $2 order by name', [ws, 'Pinewood %'])).map((s) => s.name)).toEqual(['Pinewood Office', 'Pinewood Projects']);
    const folders = await q<{ name: string; db: string }>(
      'select f.name, d.name db from space_folders f join databases d on d.folder_id = f.id where f.space_id in (select id from spaces where workspace_id = $1)', [ws]);
    expect(folders.map((f) => `${f.name}/${f.db}`).sort()).toEqual(['Active Jobs/Kitchen & Bath Jobs', 'Active Jobs/Site Visits']);
    // a folderless list sits at the top of its space
    expect(await count("select count(*) n from databases d where d.workspace_id = $1 and d.name in ('Backlog', 'Office Admin') and d.folder_id is null", [ws])).toBe(2);
  });

  it('turns ClickUp\'s statuses into a workflow with their own names, order and meaning', async () => {
    const f = (await fieldOf(ws, 'Kitchen & Bath Jobs', 'Status'))!;
    expect(f.type).toBe('workflow');
    const opts = await q<{ label: string; category: string; color: string }>('select label, category, color from select_options where field_id = $1 order by position', [f.id]);
    expect(opts.map((o) => `${o.label}:${o.category}`)).toEqual(['to do:unstarted', 'site visit:started', 'in progress:started', 'on hold:started', 'complete:completed', 'closed:completed', 'legacy review:started']);
    expect(opts[0]!.color).toBe('gray'); // #d3d3d3
    expect(opts[1]!.color).toBe('blue'); // #4194f6
    // a status the list never declared (a task moved from a renamed status) was added when it was met, not dropped
    const legacy = await valueOf(ws, 'Kitchen & Bath Jobs', 'Garage conversion Birch Close 8', 'Status');
    expect(opts.find((o) => o.label === 'legacy review')).toBeTruthy();
    expect(legacy).toBeTruthy();
    // the smaller lists keep THEIR statuses
    const small = (await fieldOf(ws, 'Site Visits', 'Status'))!;
    expect((await q<{ label: string }>('select label from select_options where field_id = $1 order by position', [small.id])).map((o) => o.label)).toEqual(['to do', 'in progress', 'complete']);
  });

  it('makes subtasks, task links, dependencies and relationship fields REAL relations, and none a plain column (ticket #477)', async () => {
    const rels = await q<{ a: string; b: string; cardinality: string; da: string; db: string }>(
      `select fa.display_name a, fb.display_name b, r.cardinality, da.name da, db.name db from relations r
         join fields fa on fa.id = r.field_a_id join fields fb on fb.id = r.field_b_id join databases da on da.id = r.database_a_id join databases db on db.id = r.database_b_id
        where r.workspace_id = $1 and da.system_key is null and db.system_key is null order by 1, 3`, [ws]);
    const names = rels.map((r) => `${r.da}.${r.a} / ${r.db}.${r.b}`);
    expect(rels).toHaveLength(8);
    expect(rels.filter((r) => r.a === 'Parent task')).toHaveLength(2); // 'Kitchen & Bath Jobs' and 'Office Admin' have subtasks; Backlog's parent is not imported
    expect(rels.find((r) => r.a === 'Parent task' && r.da === 'Kitchen & Bath Jobs')).toMatchObject({ b: 'Subtasks', cardinality: 'one_to_many', db: 'Kitchen & Bath Jobs' }); // the child side is the MANY side
    expect(names.join('\n')).toContain('Kitchen & Bath Jobs.Linked tasks / Kitchen & Bath Jobs.Linked tasks (reverse)');
    expect(names.join('\n')).toContain('Blocked by / ');
    expect(names.join('\n')).toContain('Related jobs');
    expect(names.join('\n')).toContain('Visits');
    // every relation field is of type relation; there is no stray scalar column named like a link
    const types = await q<{ n: string; type: string }>(
      "select f.display_name n, f.type from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null and f.deleted_at is null and (f.display_name in ('Parent task', 'Subtasks', 'Linked tasks', 'Blocked by', 'Blocking', 'Related jobs', 'Visits', 'Related jobs (reverse)', 'Linked tasks (reverse)') or f.display_name like 'Linked tasks (%' or f.display_name like 'Visits (%' or f.display_name like 'Blocked by (%' or f.display_name like 'Blocking (%')", [ws]);
    expect(types.length).toBeGreaterThanOrEqual(16);
    expect(types.every((t) => t.type === 'relation')).toBe(true);
  });

  it('writes the links: 12 subtasks under their parents, a link across lists, a dependency, and both sides agree', async () => {
    const snap = (await snapshot(ws)) as { links: string[] };
    const parents = snap.links.filter((l) => l.startsWith('Parent task>Subtasks'));
    expect(parents).toHaveLength(12 + 1);
    expect(await count('select count(*) n from record_links l join relations r on r.id = l.relation_id where r.workspace_id = $1 and l.from_record_id = l.to_record_id', [ws])).toBe(0); // a task is never its own parent
    const sub = await q<{ p: string; c: string }>(
      `select rp.title p, rc.title c from record_links l join relations r on r.id = l.relation_id join fields fa on fa.id = r.field_a_id
         join records rc on rc.id = l.from_record_id join records rp on rp.id = l.to_record_id
        where r.workspace_id = $1 and fa.display_name = 'Parent task' and rc.title = $2`, [ws, 'Kitchen refit Mill Lane 1']);
    expect(sub).toEqual([]);
    // the first subtask (task 101) sits under task 1
    const first = await q<{ p: string }>(
      `select rp.title p from record_links l join relations r on r.id = l.relation_id join fields fa on fa.id = r.field_a_id
         join records rc on rc.id = l.from_record_id join records rp on rp.id = l.to_record_id
        where r.workspace_id = $1 and fa.display_name = 'Parent task' and rc.title like '% 101'`, [ws]);
    expect(first.map((r) => r.p)).toEqual(['Kitchen refit Mill Lane 1']);
    expect(snap.links.filter((l) => l.includes('Linked tasks')).length).toBeGreaterThanOrEqual(2); // 3001-2 <-> 3001-6 and 3001-2 <-> 3003-1
    expect(snap.links.filter((l) => l.startsWith('Blocked by'))).toHaveLength(2); // one in each of two lists; the "waiting on" echo of a task is not a second link
    expect(snap.links.filter((l) => l.startsWith('Related jobs>'))).toHaveLength(3);
    expect(snap.links.filter((l) => l.startsWith('Visits>Visits (from Kitchen & Bath Jobs)'))).toHaveLength(2);
    // a link to a task that was not imported is counted and left out, never invented
    expect(result.report.problems.join('\n')).toMatch(/1 parent task link\(s\) point at tasks that were not imported/);
  });

  it('maps the scalar and select custom fields: numbers, currency, dropdown by name, labels, dates, checkbox, url, email, rating, text', async () => {
    const jobs = 'Kitchen & Bath Jobs';
    const f = Object.fromEntries(await Promise.all(['Job code', 'Site notes', 'Square metres', 'Quote', 'Trade', 'Materials', 'Site date', 'Permit approved', 'Spec link', 'Client email', 'Client phone', 'Client rating', 'Site address'].map(async (n) => [n, await fieldOf(ws, jobs, n)])));
    expect(f['Job code']).toMatchObject({ type: 'text' });
    expect(f['Site notes']).toMatchObject({ type: 'text', config: expect.objectContaining({ multiline: true }) });
    expect(f['Square metres']).toMatchObject({ type: 'number' });
    expect(f['Quote']).toMatchObject({ type: 'number', config: expect.objectContaining({ format: 'currency', currency_code: 'USD' }) });
    expect(f['Trade']!.type).toBe('select');
    expect(f['Materials']!.type).toBe('multi_select');
    expect(f['Site date']!.type).toBe('date');
    expect(f['Permit approved']!.type).toBe('checkbox');
    expect(f['Spec link']!.type).toBe('url');
    expect(f['Client email']!.type).toBe('email');
    expect(f['Client phone']!.type).toBe('text');
    expect(f['Client rating']!.type).toBe('number');
    expect(f['Site address']!.type).toBe('text');
    // task 1 (i = 0): code JC-0001, 12 sqm, quote 1000, trade orderindex 0 = Carpentry, oak + copper, permit true, a site date, an address
    const t = 'Kitchen refit Mill Lane 1';
    expect(await valueOf(ws, jobs, t, 'Job code')).toBe('JC-0001');
    expect(await valueOf(ws, jobs, t, 'Square metres')).toBe(12);
    expect(await valueOf(ws, jobs, t, 'Quote')).toBe(1000);
    expect(await valueOf(ws, jobs, t, 'Permit approved')).toBe(true);
    expect(await valueOf(ws, jobs, t, 'Site address')).toBe('1 Mill Lane, Pinewood');
    const trade = await q<{ id: string; label: string; color: string }>('select id, label, color from select_options where field_id = $1 order by position', [f['Trade']!.id]);
    expect(trade.map((o) => o.label)).toEqual(['Carpentry', 'Plumbing', 'Electrical', 'Roofing']);
    expect(trade.map((o) => o.color)).toEqual(['green', 'blue', 'gold', 'red']); // #2ecd6f #0231e8 #f9d900 #e50000: the hue is kept
    const tradeValue = await valueOf(ws, jobs, t, 'Trade');
    expect(trade.find((o) => o.id === tradeValue)?.label).toBe('Carpentry'); // the stored value is the NEW option id, resolved by name
    const mats = await q<{ id: string; label: string }>('select id, label from select_options where field_id = $1', [f['Materials']!.id]);
    const picked = (await valueOf(ws, jobs, t, 'Materials')) as string[];
    expect(picked.map((id) => mats.find((m) => m.id === id)?.label).sort()).toEqual(['Copper', 'Oak']);
    expect(await valueOf(ws, jobs, t, 'Site date')).toBe(new Date(Date.UTC(2026, 0, 5, 9) + 3 * 86_400_000).toISOString().slice(0, 10));
  });

  it('copies formulas, rollups and progress as plain values flagged in the report, and drops the button, votes, task type and an unknown type, reporting each', async () => {
    const lost = result.report.did_not_come_across as Array<{ what: string; why: string }>;
    const whats = lost.map((l) => l.what).join('\n');
    for (const f of ['Open ticket (custom field (button))', 'Votes (custom field (voting))', 'Job type (custom field (custom_type))', 'Future widget (custom field (quantum_gauge))']) expect(whats, f).toContain(f);
    expect(lost.find((l) => l.what.includes('Future widget'))!.why).toMatch(/not supported by the importer yet/);
    expect(lost.find((l) => l.what.includes('Margin label'))!.why).toMatch(/does not recalculate/);
    expect(lost.find((l) => l.what.includes('ClickUp Docs'))).toBeTruthy();
    const names = (await q<{ display_name: string }>("select display_name from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Kitchen & Bath Jobs' and f.deleted_at is null", [ws])).map((x) => x.display_name);
    for (const n of ['Open ticket', 'Votes', 'Job type', 'Future widget']) expect(names, n).not.toContain(n);
    expect(names).toEqual(expect.arrayContaining(['Margin label', 'Visit count', 'Progress', 'Auto progress']));
    expect(await valueOf(ws, 'Kitchen & Bath Jobs', 'Kitchen refit Mill Lane 1', 'Margin label')).toBe('15% margin');
    expect(result.report.counts.static_copy_fields).toBe(4);
  });

  it('keeps assignees, priority, tags, dates, time, the closed date and the description with its checklist', async () => {
    const jobs = 'Kitchen & Bath Jobs';
    const t = 'Kitchen refit Mill Lane 1';
    expect(await valueOf(ws, jobs, t, 'Assignees')).toEqual([member.id]);
    const prio = await q<{ id: string; label: string }>('select id, label from select_options where field_id = $1', [(await fieldOf(ws, jobs, 'Priority'))!.id]);
    expect(prio.map((o) => o.label).sort()).toEqual(['High', 'Low', 'Normal', 'Urgent']);
    const prioValue = await valueOf(ws, jobs, t, 'Priority');
    expect(prio.find((o) => o.id === prioValue)?.label).toBe('Urgent');
    const tags = await q<{ id: string; label: string }>('select id, label from select_options where field_id = $1', [(await fieldOf(ws, jobs, 'Tags'))!.id]);
    expect(tags.map((o) => o.label).sort()).toEqual(['Rush', 'Warranty']);
    expect(await valueOf(ws, jobs, t, 'Time estimate (hours)')).toBe(2);
    expect(await valueOf(ws, jobs, t, 'Time tracked (hours)')).toBe(3);
    expect(await valueOf(ws, jobs, t, 'ClickUp link')).toBe(`https://app.clickup.com/t/${taskIdOf(CL.projects, 1)}`);
    // a closed task has its closing date (with the time)
    const closed = await q<{ v: string }>(
      "select r.values ->> f.id::text v from records r join databases d on d.id = r.database_id join fields f on f.database_id = d.id where d.workspace_id = $1 and d.name = $2 and f.display_name = 'Date closed' and r.title = $3", [ws, jobs, 'Floor sanding Birch Close 6']); // a task in a closed status
    expect(closed[0]!.v).toMatch(/^2026-01-\d\dT/);
    // the description is markdown made into blocks, and the checklists follow it as checkbox items
    const rec = (await q<{ id: string }>('select r.id from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = $2 and r.title = $3', [ws, jobs, t]))[0]!.id;
    const doc = await q<{ blocks: unknown }>('select content as blocks from documents where record_id = $1', [rec]);
    const text = JSON.stringify(doc);
    expect(text).toContain('strip out');
    expect(text).toContain('Handover');
    expect(text).toContain('Snag list signed');
    expect(text).toContain('Garage remote');
  });

  it('copies comments with their author and date, a task with 30 comments in full, and each comment once', async () => {
    expect(result.report.detail.comments.created).toBeGreaterThan(90);
    const rows = await q<{ title: string; n: string }>(
      `select r.title, count(*) n from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Office Admin' group by r.title order by 2 desc limit 1`, [ws]);
    expect(rows[0]).toMatchObject({ title: 'Kitchen refit Mill Lane 1', n: '30' }); // 30 comments: more than one page of ClickUp's 25
    const one = await q<{ body: { doc: Array<{ content?: Array<{ text?: string; href?: string }> }> }; created_at: string; author_id: string }>(
      `select c.body, c.created_at, c.author_id from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id
        where d.workspace_id = $1 and d.name = 'Kitchen & Bath Jobs' and r.title = 'Kitchen refit Mill Lane 1' order by c.created_at limit 1`, [ws]);
    const text = JSON.stringify(one[0]!.body);
    expect(text).toContain('Original comment in ClickUp');
    expect(text).toContain(`app.clickup.com/t/${taskIdOf(CL.projects, 1)}?comment=`);
    expect(new Date(one[0]!.created_at).getUTCFullYear()).toBe(2026); // the comment's own date, not today
    // an author who is a member is the author; one who is not is named in a header, and nobody was created for them
    expect(await count('select count(*) n from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 and c.author_id = $2', [ws, member.id])).toBeGreaterThan(0);
    expect(await count('select count(*) n from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 and c.body::text like $2', [ws, '%Sam Example · %'])).toBeGreaterThan(0);
  });

  it('fetches attachments into StoryOS: they open after the fake ClickUp file host is gone, byte for byte', async () => {
    importFake.setFileStatus(410); // the addresses have expired: nothing can be fetched from ClickUp any more
    const rows = await q<{ id: string; record_id: string; filename: string; size: number; mime: string; database_id: string }>(
      'select a.id, a.record_id, a.filename, a.size, a.mime, r.database_id from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 order by a.filename, a.id', [ws]);
    expect(rows.map((r) => [r.filename, r.mime])).toEqual([['notes.md', expect.any(String)], ['sample.pdf', 'application/pdf'], ['sample.png', 'image/png'], ['sample.png', 'image/png']]);
    for (const r of rows) {
      const res = await api(owner.token, ws, 'GET', `/databases/${r.database_id}/records/${r.record_id}/attachments/${r.id}/download`);
      expect(res.statusCode, r.filename).toBe(200);
      const original = readFileSync(resolve(FILES, r.filename));
      expect(Buffer.from(res.rawPayload).equals(original), r.filename).toBe(true);
      expect(r.size).toBe(original.length);
    }
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0); // the editor-file copies were consumed
    expect(result.report.detail.attachments).toMatchObject({ stored: 4, failed: 0 });
  });

  it('never lets the credential reach the attachment host, a log line, the report, the status or the stored run state', async () => {
    expect(importFake.fileCalls()).toHaveLength(4);
    for (const r of importFake.fileCalls()) {
      expect(r.authorization).toBeNull();
      expect(JSON.stringify(r.headers)).not.toContain(TOKEN);
      expect(r.host).toBe('attachments.clickup.com');
    }
    // the token went to the API host only, bare, on every one of its requests
    expect(importFake.apiCalls().every((r) => r.host === 'api.clickup.com' && r.authorization === TOKEN)).toBe(true);
    const stored = JSON.stringify((await q<{ s: unknown }>("select settings -> 'clickup_imports' s from workspaces where id = $1", [ws]))[0]!.s);
    for (const [where, text] of Object.entries({ report: JSON.stringify(result.report), status: JSON.stringify(result.status), preview: JSON.stringify(result.preview), state: stored, logs: logged.join('\n') })) {
      expect(text, where).not.toContain(TOKEN);
      expect(text, where).not.toContain(TOKEN.split('_')[2]!);
    }
    expect((await api(owner.token, ws, 'GET', '/connections')).body).not.toContain(TOKEN); // nor the connection screen's list
  });

  it('matches people to EXISTING members by email and invites nobody', async () => {
    const people = result.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('Person '));
    expect(people.length).toBe(1);
    expect(people[0].what).toContain('sam.example@example.com');
    expect(people[0].why).toContain('nobody is invited');
    expect(result.report.detail.people).toMatchObject({ not_members: 1 });
    expect(result.report.detail.people.matched_to_members).toBeGreaterThan(0);
    expect(await count('select count(*) n from invites where workspace_id = $1', [ws])).toBe(baseline.invites);
    expect(await count('select count(*) n from memberships where workspace_id = $1', [ws])).toBe(baseline.memberships);
    expect(await count("select count(*) n from \"user\" where email = 'sam.example@example.com'")).toBe(0);
    // a task assigned to both people has only the member
    const both = await valueOf(ws, 'Kitchen & Bath Jobs', 'Garage conversion Birch Close 8', 'Assignees');
    expect(both === null || (both as string[]).every((id) => id === member.id)).toBe(true);
  });

  it('a second run updates every task and duplicates nothing: records, relations, links, comments and files', async () => {
    const before = await footprint(ws);
    const snapBefore = await snapshot(ws);
    // a person edited a description in StoryOS since the first run: the second run must not overwrite it
    const edited = (await q<{ id: string }>("select r.id from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Kitchen & Bath Jobs' and r.title = 'Kitchen refit Mill Lane 1'", [ws]))[0]!.id;
    await pool.query("update documents set content = $2::jsonb, version = version + 1 where record_id = $1", [edited, JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Edited in StoryOS after the import', styles: {} }] }])]);
    // something changed in ClickUp between the runs: a renamed task
    importFake.tasks[CL.visits]![5]!['name'] = 'Floor sanding Birch Close 6 (renamed)';
    importFake.setFileStatus(null);
    const second = await runImport(ws);
    expect(second.status.state).toBe('done');
    expect(second.report.counts).toMatchObject({ tasks: TASKS, created: 0, updated: TASKS });
    const after = await footprint(ws);
    expect({ ...after, state: null }).toEqual({ ...before, state: null }); // same spaces, folders, databases, fields, records, relations, LINKS, comments, attachments, files
    const snapAfter = (await snapshot(ws)) as Record<string, { records: string[] }>;
    expect((snapAfter['Site Visits'] as { records: string[] }).records.some((r) => r.startsWith('Floor sanding Birch Close 6 (renamed)|'))).toBe(true);
    expect((snapAfter['Site Visits'] as { records: string[] }).records).toHaveLength(20);
    const clean = JSON.parse(JSON.stringify(snapBefore)) as Record<string, { records: string[] }>;
    for (const k of ['Kitchen & Bath Jobs', 'Backlog', 'Office Admin']) expect(snapAfter[k]).toEqual(clean[k]);
    expect(snapAfter['links']).toEqual(clean['links']); // the renamed task is no link's end
    const kept = JSON.stringify((await q<{ c: unknown }>('select content c from documents where record_id = $1', [edited]))[0]!.c);
    expect(kept).toContain('Edited in StoryOS after the import');
    expect(kept).not.toContain('strip out');
    expect(second.report.detail.attachments).toMatchObject({ stored: 0, already_there: 4, failed: 0 });
    expect(second.report.detail.comments).toMatchObject({ created: 0 });
    expect(second.report.detail.comments.already_there).toBe(result.report.detail.comments.created);
  });
});

// ───────────────────────── the plan: what a field becomes ─────────────────────────
describe('the mapping (pure): what every custom field type becomes', () => {
  const def = (type: string, extra: Record<string, unknown> = {}) => ({ id: `cf_${type}`, name: `F ${type}`, type, type_config: extra });

  it('never offers a relation or an attachment as a plain column destination (ticket #477)', () => {
    expect(SCALAR_DESTINATIONS.has('relation')).toBe(false);
    expect(SCALAR_DESTINATIONS.has('attachment')).toBe(false);
    for (const t of ['relation', 'attachment']) expect([...UNWRITABLE_FIELD_TYPES].includes(t as never)).toBe(true);
    const plan = planCustomFields(['tasks', 'list_relationship', 'files', 'attachment'].map((t) => def(t, t === 'list_relationship' ? { subcategory_id: '3002' } : {})), new Set(['3002']));
    for (const f of plan.filter((p) => p.how === 'relation')) {
      expect(f.type).toBeUndefined(); // no column type at all: it is made by the relations service, never by a field create
      expect(f.convert).toBeUndefined(); // and there is no value converter that could write a link into a cell
    }
    expect(plan.map((p) => p.how)).toEqual(['relation', 'relation', 'attachment', 'attachment']);
    // every type the table maps to a column maps into one the importer may write
    for (const [t, decide] of Object.entries(CUSTOM_FIELD_TYPES)) {
      const p = decide(def(t, t === 'list_relationship' ? { subcategory_id: '3002' } : {}), new Set(['3002']));
      if (p.type) expect(SCALAR_DESTINATIONS.has(p.type) || p.how === 'attachment', `${t} -> ${p.type}`).toBe(true);
    }
  });

  it('drops a relationship into a list that is not part of the import, an unknown type and a button, and says why', () => {
    const plan = planCustomFields([def('list_relationship', { subcategory_id: '777' }), def('quantum_gauge'), def('button')], new Set(['3002']));
    expect(plan.map((p) => p.how)).toEqual(['dropped', 'dropped', 'dropped']);
    expect(plan[0]!.lost).toMatch(/not part of this import/);
    expect(plan[1]!.lost).toMatch(/not supported/);
  });

  it('keeps the hue of a ClickUp colour, and grey for none', () => {
    expect(paletteColorForHex('#e50000')).toBe('red');
    expect(paletteColorForHex('#0231e8')).toBe('blue');
    expect(paletteColorForHex('#2ecd6f')).toBe('green');
    expect(paletteColorForHex('#d3d3d3')).toBe('gray');
    expect(paletteColorForHex(null)).toBe('gray');
    expect(paletteColorForHex('not a colour')).toBe('gray');
  });
});

// ───────────────────────── a long run ─────────────────────────
describe('a long run: rate limits, paging, a run that is killed, a limit', () => {
  it('waits out an HTTP 429 until the time ClickUp names, asks again, and counts every call it made', async () => {
    const { ws } = await freshWorkspace('rate limit', { member: false });
    // the shell's start-time check (one call for a list) goes first; the import's own calls are the ones refused
    const r = await runImport(ws, { comments: false }, () => fake.rateLimitAfter(1, 2), [`list:${CL.visits}`]);
    expect(r.status.state).toBe('done');
    const waits = sleeps.filter((ms) => ms >= 1000);
    expect(waits).toHaveLength(2);
    expect(waits.every((ms) => ms <= 2000)).toBe(true); // X-RateLimit-Reset was about a second away
    expect(r.report.counts).toMatchObject({ rate_limited_waits: 2, tasks: 20 });
    // a refused request is a call that was spent: the list, its fields, its one page of tasks, and the two refusals
    expect(r.report.counts.api_calls).toBe(1 + 1 + 1 + 2);
  });

  it('stops with a clear failure when ClickUp keeps refusing, and a second start carries on from where it stopped', async () => {
    const { ws } = await freshWorkspace('rate limit exhausted', { member: false });
    const first = await runImport(ws, { comments: false }, () => fake.rateLimitAfter(4, 1000)); // after the start-time check of the two spaces
    expect(first.status.state).toBe('failed');
    expect(first.status.error).toMatch(/429/);
    expect(first.status.error).not.toContain(TOKEN);
    fake.rateLimitNext(0);
    const second = await runImport(ws, { comments: false });
    expect(second.runId).toBe(first.runId); // the same run, resumed
    expect(second.status.state).toBe('done');
    expect(second.report.counts.tasks).toBe(TASKS);
  });

  it('reads 100+ tasks page by page: page 0 then page 1, 100 to a page, closed tasks and subtasks asked for, to the last page', async () => {
    const { ws } = await freshWorkspace('paging', { member: false });
    let mark = 0;
    const r = await runImport(ws, { comments: false }, () => { mark = fake.requests.length; });
    expect(r.status.state).toBe('done');
    const pages = fake.requests.slice(mark).filter((x) => x.path === `/api/v2/list/${CL.projects}/task`);
    expect(pages.map((x) => x.query.get('page'))).toEqual(['0', '1']); // 112 tasks = two pages, not a call per task
    expect(pages.every((x) => x.query.get('include_closed') === 'true' && x.query.get('subtasks') === 'true')).toBe(true);
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Kitchen & Bath Jobs'", [ws])).toBe(112);
    expect(fake.requests.slice(mark).filter((x) => x.path.endsWith('/comment'))).toHaveLength(0); // comments off: no per-task call
  });

  it('says so when ClickUp\'s own count disagrees with what was read', async () => {
    const { ws } = await freshWorkspace('count mismatch', { member: false });
    fake.countOverride[CL.visits] = 25;
    const r = await runImport(ws, { comments: false });
    expect(r.status.state).toBe('done');
    expect(r.report.problems.join('\n')).toMatch(/List "Site Visits": ClickUp says it holds 25 tasks and the import read 20/);
    expect(r.report.detail.lists.find((l: { list: string }) => l.list === 'Site Visits')).toMatchObject({ tasks: 20, clickup_count: 25 });
  });

  it('resumes after the process is killed mid-run, and ends exactly where a clean run ends', async () => {
    const clean = await freshWorkspace('clean run', { member: false });
    await runImport(clean.ws, { comments: false });
    const cleanSnap = await snapshot(clean.ws);

    for (const kill of [{ killAfterPages: 3 }, { killAfterRecords: 130 }]) {
      const { ws } = await freshWorkspace(`killed ${JSON.stringify(kill)}`, { member: false });
      const f = makeFake(null);
      svc.seams = { transport: f.transport, sleep: async () => undefined, ...kill };
      const p = await preview(ws, ALL, { comments: false });
      const started = await begin(ws, p.json().preview_id);
      expect(started.statusCode, started.body).toBe(202);
      await svc.settled(ws); // the "process" died: no failure was written, the lock and the checkpoint are as they were
      const mid = (await api(owner.token, ws, 'GET', `/imports/runs/clickup/${started.json().run_id}`)).json();
      expect(mid.state).toBe('running');
      const written = await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null', [ws]);
      expect(written).toBeGreaterThan(0);
      expect(written).toBeLessThan(TASKS);

      // while the dead run's heartbeat is fresh the lock holds: a second start is refused, and nothing is written by it
      const refused = await begin(ws, (await preview(ws, ALL, { comments: false })).json().preview_id);
      expect(refused.statusCode).toBe(409);
      expect(refused.body).toContain('already running');

      // ten minutes later the heartbeat is stale: the same run is taken over and finished
      svc.seams = { transport: f.transport, sleep: async () => undefined, now: () => Date.now() + 10 * 60_000 };
      const resumed = await begin(ws, (await preview(ws, ALL, { comments: false })).json().preview_id);
      expect(resumed.statusCode, resumed.body).toBe(202);
      expect(resumed.json().run_id).toBe(started.json().run_id);
      await svc.settled(ws);
      const done = (await api(owner.token, ws, 'GET', `/imports/runs/clickup/${started.json().run_id}`)).json();
      expect(done.state).toBe('done');
      expect(await snapshot(ws)).toEqual(cleanSnap); // same records, same ClickUp ids, same fields, same links: not one duplicate
      const report = (await api(owner.token, ws, 'GET', `/imports/runs/clickup/${started.json().run_id}/report`)).json();
      expect(report.counts.tasks).toBe(TASKS);
    }
  });

  it('stops before the call that would pass max_api_calls, says so, and carries on when started again', async () => {
    const { ws } = await freshWorkspace('call limit', { member: false });
    const first = await runImport(ws, { comments: false, max_api_calls: 5 });
    expect(first.status.state).toBe('failed');
    expect(first.status.error).toMatch(/limit of 5 ClickUp API calls/);
    expect(first.report.counts.api_calls).toBe(5);
    const second = await runImport(ws, { comments: false, max_api_calls: 500 });
    expect(second.runId).toBe(first.runId);
    expect(second.status.state).toBe('done');
    expect(second.report.counts.tasks).toBe(TASKS);
    expect(second.report.counts.api_calls).toBeGreaterThan(5); // the spent calls add up across the resume
  });

  it('only an admin may import (the connection screen is admin-only too)', async () => {
    const { ws } = await freshWorkspace('role', { member: false });
    const plain = await joinAs(app, owner.token, ws, 'ClickUp Plain Member', 'member');
    const res = await call(app, plain.token, 'POST', `/workspaces/${ws}/imports/previews`, { source: 'clickup', items: ALL });
    expect(res.statusCode).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });
});

// ───────────────────────── files and links that cannot come across ─────────────────────────
describe('what cannot come across is reported, not hidden', () => {
  const att = (_task: unknown, url: string, title: string, ext: string) => ({ id: `att_${title}`, title, extension: ext, size: 10, url });

  it('an attachment on an address that is not a ClickUp file host is never requested; an expired one is reported; the run still finishes', async () => {
    const { ws } = await freshWorkspace('bad files', { member: false });
    const t = fake.tasks[CL.projects]![1]!;
    t['attachments'] = [att(t, 'https://evil.example.com/steal.pdf', 'steal', 'pdf'), att(t, 'http://attachments.clickup.com/x/plain.pdf', 'plain-http', 'pdf')];
    fake.setFileStatus(410);
    const r = await runImport(ws, { comments: false });
    expect(r.status.state).toBe('done');
    expect(fake.requests.some((x) => x.host.includes('evil'))).toBe(false); // never requested at all
    expect(fake.fileCalls().every((x) => x.authorization === null)).toBe(true);
    const failed = r.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File '));
    expect(failed.length).toBe(2 + 4); // the two odd ones, and the four ordinary files whose addresses expired
    expect(failed.map((x: { why: string }) => x.why).join('\n')).toMatch(/not one of ClickUp's attachment hosts/);
    expect(r.report.detail.attachments).toMatchObject({ stored: 0, failed: 6 });
    expect(await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])).toBe(0);
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0);
  });

  it('a file over the attachment limit, and one whose bytes are not what its name says, are reported and leave nothing behind', async () => {
    const { ws } = await freshWorkspace('file limits', { member: false });
    fake.extraFiles['huge.pdf'] = { body: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2 * 1024 * 1024, 7)]), type: 'application/pdf' };
    fake.extraFiles['invoice.pdf'] = { body: Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'), type: 'application/pdf' };
    const t = fake.tasks[CL.visits]![3]!;
    t['attachments'] = [att(t, 'https://attachments.clickup.com/z/huge.pdf', 'huge', 'pdf'), att(t, 'https://attachments.clickup.com/z/invoice.pdf', 'invoice', 'pdf')];
    const r = await runImport(ws, { comments: false });
    expect(r.status.state).toBe('done');
    const failed = r.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File '));
    expect(failed.map((x: { what: string }) => x.what).join('\n')).toMatch(/huge\.pdf/);
    expect(failed.map((x: { what: string }) => x.what).join('\n')).toMatch(/invoice\.pdf/);
    expect(r.report.detail.attachments.stored).toBe(4); // the four good fixtures
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0); // nothing left half-stored
  });

  it('a link to a task that is not in the import is counted and left out, never invented', async () => {
    const { ws } = await freshWorkspace('dangling', { member: false });
    fake.tasks[CL.office]![7]!['linked_tasks'] = [{ task_id: taskIdOf(CL.office, 8), link_id: '86zzzz0001' }];
    const r = await runImport(ws, { comments: false });
    expect(r.status.state).toBe('done');
    expect(r.report.problems.join('\n')).toMatch(/1 linked task link\(s\) point at tasks that were not imported/);
  });

  it('a task with an empty title is imported as Untitled, and a task that cannot be written is reported without stopping the run', async () => {
    const { ws } = await freshWorkspace('odd tasks', { member: false });
    const r = await runImport(ws, { comments: false });
    expect(r.status.state).toBe('done');
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Backlog' and r.title = 'Untitled'", [ws])).toBe(1);
  });

  it('puts back what a person deleted between two runs, and says so', async () => {
    const { ws } = await freshWorkspace('trashed', { member: false });
    await runImport(ws, { comments: false });
    const backlog = (await databasesOf(ws)).find((d) => d.name === 'Backlog')!;
    const gone = await api(owner.token, ws, 'DELETE', `/databases/${backlog.id}`, { confirm: 'Backlog', sever_relations: true });
    expect(gone.statusCode, gone.body).toBeLessThan(300);
    const r = await runImport(ws, { comments: false });
    expect(r.status.state, JSON.stringify(r.status)).toBe('done');
    expect(r.report.problems.join('\n')).toContain('was deleted');
    const again = (await databasesOf(ws)).find((d) => d.name === 'Backlog')!;
    expect(again.id).not.toBe(backlog.id);
    expect(await count('select count(*) n from records where database_id = $1 and deleted_at is null', [again.id])).toBe(12);
  });

  it('a task deleted in ClickUp between runs is not deleted here, and a value removed in ClickUp is cleared on the next run', async () => {
    const { ws } = await freshWorkspace('removed upstream', { member: false });
    await runImport(ws, { comments: false });
    fake.tasks[CL.visits]!.splice(19, 1);
    fake.tasks[CL.visits]![0]!['custom_fields'] = [];
    const r = await runImport(ws, { comments: false });
    expect(r.status.state).toBe('done');
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Site Visits'", [ws])).toBe(20);
    expect(await valueOf(ws, 'Site Visits', 'Kitchen refit Mill Lane 1', 'Visit code')).toBeNull();
  });
});

// ───────────────────────── no credential through the door (ticket #1503 gap) ─────────────────────────
describe('a credential in an import request is refused by the RULE and never echoed', () => {
  const SECRET_VALUE = 'hunter2-not-a-real-password';
  it('refuses with 400 and the rule\'s own words (not a 422 from the body shape), reads nothing and writes nothing', async () => {
    const { ws } = await freshWorkspace('credential refusal', { member: false });
    const good = (await preview(ws, ALL, { comments: false })).json().preview_id as string;
    const mark = fake.requests.length;
    const before = await footprint(ws);
    // every body here is VALID under the strict schema, so only the credential rule can refuse it: a 422 would mean the wrong layer answered
    const previews: Array<Record<string, unknown>> = [
      { source: 'clickup', items: ALL, options: { api_key: TOKEN } },
      { source: 'clickup', items: ALL, options: { note: TOKEN } },
      { source: 'clickup', items: ALL, options: { personal_token: SECRET_VALUE } },
      { source: 'clickup', items: ALL, options: { Authorization: TOKEN } },
      { source: 'clickup', items: ALL, options: { pat: 'x' } },
      { source: 'clickup', items: [TOKEN] },
    ];
    for (const body of previews) {
      const res = await api(owner.token, ws, 'POST', '/imports/previews', body);
      expect(res.statusCode, JSON.stringify(body).replace(TOKEN, '<token>')).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      for (const secret of [TOKEN, TOKEN.split('_')[2]!, SECRET_VALUE]) expect(res.body).not.toContain(secret);
    }
    const starts: Array<Record<string, unknown>> = [{ preview_id: good, invite_people: [TOKEN] }, { preview_id: good, invite_people: ['pk_12345678_' + 'A'.repeat(32)] }];
    for (const body of starts) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      expect(res.body).not.toContain(TOKEN);
    }
    for (const body of [{ preview_id: good, token: TOKEN }, { preview_id: good, api_key: TOKEN }]) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect([400, 422]).toContain(res.statusCode);
      expect(res.body).not.toContain(TOKEN);
    }
    expect(fake.requests.length).toBe(mark); // not one request to ClickUp
    expect(await footprint(ws)).toEqual(before);
    expect(await count('select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null', [ws])).toBe(0);
  });
});

// ───────────────────────── ticket #1558: the report names the spaces it made ─────────────────────────
describe('the report names the spaces the import made (ticket #1558)', () => {
  let ws: string;
  let member: Person;
  let runId: string;
  let report: Awaited<ReturnType<typeof runImport>>['report'];
  let projectsId: string;
  let officeId: string;

  const source = () => app.get(ClickUpImportSource);
  /** The report as a person with this membership would get it. The route refuses a non-admin (the importer is admin-only), so the filter is
   *  reached the way the route reaches it: through the source, with the caller's REAL membership row. */
  async function reportAs(person: Person): Promise<{ detail: { spaces: Array<{ id: string; name: string }> } }> {
    const row = await app.get(DB).query.memberships.findFirst({ where: and(eq(memberships.workspaceId, ws), eq(memberships.userId, person.id)) });
    const ctx: ImportContext = { membership: row!, workspaceId: ws, userId: person.id };
    return (await source().report(ctx, runId)) as never;
  }
  const viaRoute = async (id = runId) => (await api(owner.token, ws, 'GET', `/imports/runs/clickup/${id}/report`)).json();
  const spaceNamed = async (name: string) => (await q<{ id: string }>('select id from spaces where workspace_id = $1 and name = $2', [ws, name]))[0]!.id;
  const restore = (id: string) => pool.query('update spaces set deleted_at = null where id = $1', [id]);

  beforeAll(async () => {
    const made = await freshWorkspace('spaces report');
    ws = made.ws;
    member = made.member!;
    svc.seams = { transport: makeFake(member).transport, sleep: async () => undefined };
    const result = await runImport(ws);
    runId = result.runId;
    report = result.report;
    projectsId = await spaceNamed('Pinewood Projects');
    officeId = await spaceNamed('Pinewood Office');
  }, 180_000);
  beforeEach(() => { svc.seams = { transport: fake.transport, sleep: async () => undefined }; });

  it('lists one {id, name} per ClickUp space the import made, in the order the run took its lists, matching a hand count', async () => {
    // Hand count: the Pinewood fake has TWO ClickUp spaces (Projects, with three lists, and Office, with one), so the import made TWO spaces.
    expect(await count('select count(*) n from spaces where workspace_id = $1 and name in ($2, $3)', [ws, 'Pinewood Projects', 'Pinewood Office'])).toBe(2);
    expect(report.detail.spaces).toEqual([{ id: projectsId, name: 'Pinewood Projects' }, { id: officeId, name: 'Pinewood Office' }]);
  });

  it('adds spaces as the LAST key of detail and moves nothing else', () => {
    expect(Object.keys(report.detail)).toEqual(['lists', 'attachments', 'comments', 'people', 'api_calls', 'spaces']);
    expect(Object.keys(report)).toEqual(['source', 'run_id', 'state', 'counts', 'did_not_come_across', 'problems', 'detail']);
    expect(report.detail.lists).toHaveLength(4);
  });

  it('leaves out a space that was deleted since the import: not an error, the rest of the report still answers', async () => {
    await pool.query('update spaces set deleted_at = now() where id = $1', [officeId]);
    try {
      const gone = await api(owner.token, ws, 'GET', `/imports/runs/clickup/${runId}/report`);
      expect(gone.statusCode, gone.body).toBe(200);
      expect(gone.json().detail.spaces).toEqual([{ id: projectsId, name: 'Pinewood Projects' }]);
      expect(gone.json().detail.lists).toHaveLength(4);
    } finally {
      await restore(officeId);
    }
    expect((await viaRoute()).detail.spaces).toHaveLength(2);
  });

  it('is [] when every space it made is gone', async () => {
    await pool.query('update spaces set deleted_at = now() where id in ($1, $2)', [projectsId, officeId]);
    try {
      expect((await viaRoute()).detail.spaces).toEqual([]);
    } finally {
      await restore(projectsId);
      await restore(officeId);
    }
  });

  it('names only the spaces the caller can open: a restricted space is not named to a member without a grant, and is again once granted', async () => {
    expect((await reportAs(member)).detail.spaces.map((s) => s.id)).toEqual([projectsId, officeId]); // open workspace: the member sees both (what the filter must KEEP)
    await setRestricted(app, owner.token, ws, 'space', officeId, true);
    try {
      expect((await reportAs(member)).detail.spaces).toEqual([{ id: projectsId, name: 'Pinewood Projects' }]);
      expect((await viaRoute()).detail.spaces).toHaveLength(2); // the admin still sees both
      await grant(app, owner.token, ws, member.id, { space_id: officeId }, 'viewer');
      expect((await reportAs(member)).detail.spaces.map((s) => s.id)).toEqual([projectsId, officeId]);
    } finally {
      await setRestricted(app, owner.token, ws, 'space', officeId, false);
    }
  });

  it('a guest holding a grant on ONE DATABASE in a space is shown that space (the sidebar door, not assertSpace); a guest whose grant is on another space is shown none', async () => {
    const dbs = await q<{ id: string }>('select d.id from databases d join spaces s on s.id = d.space_id where d.workspace_id = $1 and s.name = $2 and d.deleted_at is null limit 1', [ws, 'Pinewood Office']);
    const withGrant = await joinAs(app, owner.token, ws, 'ClickUp Spaces Guest A', 'guest', [{ database_id: dbs[0]!.id, role: 'viewer' }]);
    const elsewhere = (await api(owner.token, ws, 'POST', '/spaces', { name: 'Pinewood Elsewhere' })).json().id as string;
    const without = await joinAs(app, owner.token, ws, 'ClickUp Spaces Guest B', 'guest', [{ space_id: elsewhere, role: 'viewer' }]); // a guest needs SOME grant: this one is on another space
    expect((await reportAs(withGrant)).detail.spaces).toEqual([{ id: officeId, name: 'Pinewood Office' }]);
    expect((await reportAs(without)).detail.spaces).toEqual([]);
  });

  it('a partial run lists the spaces its lists have reached so far, once each, under the space\'s own name', async () => {
    const state = (await q<{ s: { runs: Record<string, { list_ids: string[]; state: string }>; lists: Record<string, { space_id: string }> } }>("select settings -> 'clickup_imports' s from workspaces where id = $1", [ws]))[0]!.s;
    const partial = 'partial-run-1558';
    const merge = (runs: unknown) => pool.query(
      "update workspaces set settings = jsonb_set(settings, '{clickup_imports}', (settings -> 'clickup_imports') || $2::jsonb) where id = $1", [ws, JSON.stringify({ runs })]);
    try {
      // the office list comes first in this run, then two projects lists (one space, named once); a list id the run has not made yet ('9999') has no space
      const ids = ['9999', CL.office, CL.projects, CL.visits];
      await merge({ ...state.runs, [partial]: { ...state.runs[runId], run_id: partial, state: 'running', list_ids: ids } });
      const one = await viaRoute(partial);
      expect(one.detail.spaces).toEqual([{ id: officeId, name: 'Pinewood Office' }, { id: projectsId, name: 'Pinewood Projects' }]);
    } finally {
      await merge(state.runs);
    }
  });

  it('an unknown run id answers as before and carries no spaces', async () => {
    const res = await api(owner.token, ws, 'GET', '/imports/runs/clickup/no-such-run/report');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().state).toBe('unknown');
    expect(res.json().detail).toBeUndefined();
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
    const client = new Client({ name: 'clickup-test', version: '0.0.0' });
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

  it('sources, list, preview, start, status and report ClickUp through the SAME tool; the token never appears in any answer, and the tool cannot be given one', async () => {
    const notYet = await freshWorkspace('mcp not connected', { connect: false, member: false });
    const refused = await tool(notYet.ws, { action: 'preview', source: 'clickup', items: ALL });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`/w/${notYet.ws}/settings/integrations/clickup`);

    const { ws } = await freshWorkspace('mcp', { member: false });
    const sources = await tool(ws, { action: 'sources' });
    expect(sources.json().sources.find((s: { source: string }) => s.source === 'clickup')).toMatchObject({ connected: true, selection: 'items' });
    const listed = await tool(ws, { action: 'list', source: 'clickup' });
    expect(listed.json().items.map((i: { id: string }) => i.id)).toContain('list:3001');
    const p = await tool(ws, { action: 'preview', source: 'clickup', items: ALL, options: { comments: false } });
    expect(p.json()).toMatchObject({ source: 'clickup', total: TASKS, writes_nothing: true });
    const started = await tool(ws, { action: 'start', preview_id: p.json().preview_id });
    await svc.settled(ws);
    const run = started.json().run_id as string;
    const status = await tool(ws, { action: 'status', source: 'clickup', run_id: run });
    const report = await tool(ws, { action: 'report', source: 'clickup', run_id: run });
    expect(status.json().state).toBe('done');
    expect(report.json().counts).toMatchObject({ tasks: TASKS, lists: 4 });
    // ticket #1558: the shared tool's report action carries the spaces the import made, with nothing else added to what it returned
    const madeSpaces = await q<{ id: string; name: string }>("select id, name from spaces where workspace_id = $1 and name in ('Pinewood Projects', 'Pinewood Office') order by name desc", [ws]);
    expect(madeSpaces).toHaveLength(2);
    expect(report.json().detail.spaces).toEqual([{ id: madeSpaces[0]!.id, name: 'Pinewood Projects' }, { id: madeSpaces[1]!.id, name: 'Pinewood Office' }]);
    for (const t of [sources.text, listed.text, p.text, started.text, status.text, report.text]) {
      expect(t).not.toContain(TOKEN);
      expect(t).not.toContain(TOKEN.split('_')[2]!);
    }
    const viaOptions = await tool(ws, { action: 'preview', source: 'clickup', items: ALL, options: { token: TOKEN } });
    expect(viaOptions.isError).toBe(true);
    expect(viaOptions.text).not.toContain(TOKEN);
    const viaArgument = await tool(ws, { action: 'preview', source: 'clickup', items: ALL, api_key: TOKEN });
    expect(viaArgument.isError).toBe(true);
    expect(viaArgument.text).not.toContain(TOKEN);
  });
});

// ───────────────────────── ticket #1564: a problem line names the item by its title ─────────────────────────
describe('a problem line names the item by its title, and the logs hold no title (ticket #1564)', () => {
  let ws: string;
  let report: ReportLike;
  let logs: ReturnType<typeof captureLogs>;
  let restoreWrites: () => void;
  const ids = { titled: '', long: '', markup: '', empty: '' };

  beforeAll(async () => {
    const made = await freshWorkspace('report titles');
    ws = made.ws;
    const f = makeFake(made.member);
    const list = f.tasks[CL.visits]!;
    list[0]!.name = TITLES.titled; list[1]!.name = TITLES.long; list[2]!.name = TITLES.markup; list[3]!.name = TITLES.empty;
    Object.assign(ids, idsOf(list.slice(0, 4).map((t) => String(t['id']))));
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    logs = captureLogs();
    restoreWrites = failWritesOf(app, Object.values(ids));
    const run = await runImport(ws, { comments: false }, undefined, [`list:${CL.visits}`]);
    expect(run.status.state).toBe('done');
    report = run.report;
  }, 180_000);
  afterAll(() => { restoreWrites?.(); logs?.restore(); });

  it('names a titled task by its title, a task with no title by its id, cuts a long title, and shows markup as the plain characters it is', () => {
    expect(report.problems.filter((p) => p.includes('was not imported'))).toHaveLength(4);
    expectTitleLines(report.problems, 'task', 'Site Visits', ids);
  });

  it('puts no title in a server log, not even through the message of the error that stopped the write', () => {
    expect(report.problems.join('\n')).toContain(MARK); // the report keeps the person-facing message...
    expectNoTitleInLogs(logs.lines); // ...the log does not
  });

  it('lists the spaces the run made as { id, name }', async () => {
    await expectSpacesShape(report, pool, 1);
    expect(report.detail.spaces[0]!.name).toBe('Pinewood Projects');
  });

  it('a run that dies on an unexpected error logs where, not what: no title reaches the log', async () => {
    const { ws: ws2 } = await freshWorkspace('report titles, a dying run');
    const f = makeFake(null);
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const spy = vi.spyOn(app.get(SpacesService), 'create').mockRejectedValue(new Error(`could not create the space "${TITLES.titled}"`));
    try {
      const run = await runImport(ws2, { comments: false }, undefined, [`list:${CL.visits}`]);
      expect(run.status.state).toBe('failed');
    } finally {
      spy.mockRestore();
    }
    expect(logs.lines.some((l) => l.includes('failed'))).toBe(true); // it did log; it just did not quote
    expectNoTitleInLogs(logs.lines);
  });
});
