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
import { AIRTABLE_BASE_ID, AT, FID, makeAirtableFake } from './helpers/airtable-fake';
import type { AirtableFake } from './helpers/airtable-fake';
import { ConnectionsService } from '../src/connections/connections.service';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import type { ConnectionFetcher } from '../src/connections/providers/types';
import { AirtableImportService } from '../src/airtable-import/airtable-import.service';
import { AirtableImportSource } from '../src/airtable-import/airtable-import-source';
import { DB } from '../src/db/db.module';
import { memberships } from '../src/db/schema';
import { and, eq } from 'drizzle-orm';
import type { ImportContext } from '../src/imports/import-source';
import { CREDENTIAL_REFUSAL } from '../src/imports/credential-guard';
import { planBase } from '../src/airtable-import/airtable-plan';
import { SCALAR_DESTINATIONS } from '../src/airtable-import/airtable-mapping';
import { UNWRITABLE_FIELD_TYPES } from '@storyos/schemas';

/**
 * Ticket #548 - the Airtable importer, through the REAL routes of the shared import shell (ticket #1503) and the REAL MCP tool, against a FAKE
 * Airtable.
 *
 * WHAT THIS PROVES, AND WHAT IT CANNOT. The fake Airtable and its attachment host answer from files written by hand from Airtable's published
 * Web API documentation (test/fixtures/airtable/pinewood). They are NOT recordings: no token existed when this was written. Everything below
 * proves the importer's behaviour on the documented shapes. NOTHING HERE PROVES THE LIVE AIRTABLE ANSWERS WITH THESE SHAPES (test/fixtures/
 * airtable/README.md says how to record real answers once). The token in this file is built at runtime and is fake; every record is fake Pinewood data.
 */
const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
const { pool } = connectTestDb();
const TOKEN = `pat${randomBytes(7).toString('hex')}.${randomBytes(32).toString('hex')}`;
const SPACE_NAME = 'Pinewood Import Test';

let app: NestFastifyApplication;
let owner: { token: string; email: string };
let baseUrl: string;
let svc: AirtableImportService;
let fake: AirtableFake;
let sleeps: number[];

const api = (token: string, ws: string, method: string, url: string, payload?: unknown) => call(app, token, method, `/workspaces/${ws}${url}`, payload);
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
const count = async (text: string, params: unknown[] = []) => Number((await q<{ n: string }>(text, params))[0]!.n);

/** A fresh workspace with Airtable connected (the fake's token) and the members the sample's owners map to. */
async function freshWorkspace(label: string, opts: { connect?: boolean; member?: boolean } = {}) {
  const ws = (await call(app, owner.token, 'POST', '/workspaces', { name: `Pinewood ${label}` })).json().id as string;
  let member: Person | null = null;
  if (opts.member !== false) member = await joinAs(app, owner.token, ws, `Pinewood ${label} Avery`, 'member');
  if (opts.connect !== false) {
    const res = await api(owner.token, ws, 'POST', '/connections', { provider: 'airtable', name: 'Airtable', auth: { api_key: TOKEN } });
    expect(res.statusCode, res.body).toBe(201);
  }
  // Ticket #1542: creating the workspace (and each person joining it) starts the Members projection in the BACKGROUND, and that creates the
  // workspace's system Members database a few milliseconds later. A test that took its "before" footprint inside that window saw one database
  // appear during a request that wrote nothing. Waiting here means no test starts while the workspace is still being set up behind its back.
  await app.get(MembersProjectionSubscriber).settle(ws);
  return { ws, member };
}

/** A fake Airtable whose first collaborator is a real member of the workspace (matched by email) and whose second is not (reported, never invited). */
function makeFake(member: Person | null): AirtableFake {
  const f = makeAirtableFake({ token: TOKEN });
  if (member) for (const r of f.records[AT.projects]!) {
    const owner = r.fields[FID('Powner')] as { email: string } | undefined;
    if (owner?.email === 'avery@example.com') owner.email = member.email;
  }
  return f;
}

const preview = (ws: string, options?: Record<string, string | number | boolean>) =>
  api(owner.token, ws, 'POST', '/imports/previews', { source: 'airtable', items: [AIRTABLE_BASE_ID], ...(options ? { options } : {}) });
const begin = (ws: string, previewId: string) => api(owner.token, ws, 'POST', '/imports', { preview_id: previewId });

/** preview, start, wait: the whole thing a person does, returning the report. */
async function runImport(ws: string, options?: Record<string, string | number | boolean>, between?: () => void) {
  const p = await preview(ws, options);
  expect(p.statusCode, p.body).toBe(200);
  between?.();
  const s = await begin(ws, p.json().preview_id);
  expect(s.statusCode, s.body).toBe(202);
  await svc.settled(ws);
  const runId = s.json().run_id as string;
  const status = (await api(owner.token, ws, 'GET', `/imports/runs/airtable/${runId}`)).json();
  const report = (await api(owner.token, ws, 'GET', `/imports/runs/airtable/${runId}/report`)).json();
  return { preview: p.json(), runId, status, report };
}

const databasesOf = (ws: string) =>
  q<{ id: string; name: string }>('select d.id, d.name from databases d join spaces s on s.id = d.space_id where d.workspace_id = $1 and s.name = $2 and d.deleted_at is null order by d.name', [ws, SPACE_NAME]);

/** Everything a run leaves behind, in a form that two runs can be compared in: record names, their Airtable ids and their links by NAME. */
async function snapshot(ws: string) {
  const dbs = await databasesOf(ws);
  const out: Record<string, unknown> = {};
  for (const d of dbs) {
    const fieldsOf = await q<{ display_name: string; type: string }>('select display_name, type from fields where database_id = $1 and deleted_at is null order by display_name', [d.id]);
    const recs = await q<{ title: string; at: string | null }>(
      `select r.title, r.values ->> (select f.id::text from fields f where f.database_id = r.database_id and f.display_name = 'Airtable ID' and f.deleted_at is null) as at
       from records r where r.database_id = $1 and r.deleted_at is null order by r.title, 2`, [d.id]);
    out[d.name] = { fields: fieldsOf.map((f) => `${f.display_name}:${f.type}`), records: recs.map((r) => `${r.title}|${r.at}`) };
  }
  const links = await q<{ a: string; b: string; rel: string }>(
    `select fa.display_name || '>' || fb.display_name as rel, ra.title as a, rb.title as b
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
    // the system databases (Members) are the workspace's own, created by the background projection, never by an import: counting them made this
    // footprint move on its own (ticket #1542). fields and records below already leave them out the same way.
    databases: await count('select count(*) n from databases where workspace_id = $1 and system_key is null', [ws]),
    fields: await count('select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    records: await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    relations: await count('select count(*) n from relations where workspace_id = $1', [ws]),
    links: await count('select count(*) n from record_links l join relations r on r.id = l.relation_id where r.workspace_id = $1', [ws]),
    attachments: await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws]),
    files: await count('select count(*) n from workspace_files where workspace_id = $1', [ws]),
    invites: await count('select count(*) n from invites where workspace_id = $1', [ws]),
    memberships: await count('select count(*) n from memberships where workspace_id = $1', [ws]),
    state: (await q<{ s: unknown }>("select settings -> 'airtable_imports' as s from workspaces where id = $1", [ws]))[0]!.s ?? null,
  };
}

beforeAll(async () => {
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'Airtable Owner');
  // The connection's own token check goes to a stub (the real one would call api.airtable.com): the token is the fake's.
  const stub: ConnectionFetcher = async (url, init) => {
    const ok = url === 'https://api.airtable.com/v0/meta/whoami' && (init.headers as Record<string, string>)?.authorization === `Bearer ${TOKEN}`;
    return { status: ok ? 200 : 401, json: async () => ({}), text: async () => '' };
  };
  app.get(ConnectionsService).fetcher = stub;
  svc = app.get(AirtableImportService);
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
  it('says where to connect while Airtable is not connected, and reads nothing', async () => {
    const { ws } = await freshWorkspace('not connected', { connect: false, member: false });
    const sources = (await api(owner.token, ws, 'GET', '/imports/sources')).json();
    const at = (sources.sources ?? sources).find((s: { source: string }) => s.source === 'airtable');
    expect(at).toMatchObject({ source: 'airtable', allowed: true, connected: false, selection: 'items' });
    expect(at.connect_url).toMatch(/\/settings\/integrations\/airtable$/);
    const p = await preview(ws);
    expect(p.statusCode).toBe(409);
    expect(p.body).toContain('settings/integrations/airtable');
    expect(fake.requests).toHaveLength(0);
  });

  it('lists the bases with one API call and no invented sizes', async () => {
    const { ws } = await freshWorkspace('list', { member: false });
    const res = await api(owner.token, ws, 'GET', '/imports/sources/airtable/items');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().items).toEqual([{ id: AIRTABLE_BASE_ID, name: 'Pinewood Import Test', kind: 'base', counts: { tables: null, records: null } }]);
    expect(fake.apiCalls()).toHaveLength(1);
  });

  it('a dry run writes nothing at all, and reports the mapping, the row counts and every field that does not come across', async () => {
    const { ws } = await freshWorkspace('dry run');
    const before = await footprint(ws);
    const res = await preview(ws);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.writes_nothing).toBe(true);
    expect(await footprint(ws)).toEqual(before); // not one row more in any table, and no run state either
    expect(before.state).toBeNull();

    expect(body.total).toBe(12 + 155 + 40);
    expect(body.counts).toMatchObject({ bases: 1, tables: 3, relations: 3, 'Clients: rows': 12, 'Projects: rows': 155, 'Tasks: rows': 40 });
    // 1 base list + 1 schema + 1 + 2 + 1 pages of records
    expect(body.detail.api_calls.preview).toBe(6);
    expect(body.detail.api_calls.import_estimate).toBe(6);
    expect(body.people).toBeUndefined(); // nobody is invitable from an Airtable import

    const mapping = (body.mapping as Array<{ from: string; to: string }>).map((m) => `${m.from} => ${m.to}`).join('\n');
    expect(mapping).toContain('Clients.Budget (currency)');
    expect(mapping).toContain('Projects.Status (singleSelect)');
    expect(mapping).toMatch(/Client .*Projects \(linked records\).*relation/s);

    // every unmappable / lossy field is named, with a reason
    const lost = (body.will_not_come_across as string[]).join('\n');
    for (const f of ['Projects.Open (button)', 'Projects.Label (formula)', 'Projects.Client email (multipleLookupValues)', 'Projects.Task hours (rollup)', 'Projects.Task count (count)', 'Projects.Number (autoNumber)', 'Projects.Created (createdTime)', 'Projects.Code (barcode)', 'Projects.Summary (aiText)']) {
      expect(lost, f).toContain(f);
    }
    expect(lost).toMatch(/not recalculated/);
    expect(lost).toContain('nobody is invited');
    expect(lost).toMatch(/Views, filters, sorts/);
    // and the fake saw ONLY reads, with the token on the API host only
    expect(fake.fileCalls()).toHaveLength(0);
    expect(fake.apiCalls().every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it('can preview the schema alone (count_rows false): one call per base, no rows read', async () => {
    const { ws } = await freshWorkspace('schema only', { member: false });
    const res = await preview(ws, { count_rows: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().total).toBeNull();
    expect(fake.apiCalls().map((r) => r.path)).toEqual(['/v0/meta/bases', `/v0/meta/bases/${AIRTABLE_BASE_ID}/tables`]);
  });

  it('refuses a base id that is not one, an unknown option, and a base the token cannot see', async () => {
    const { ws } = await freshWorkspace('refusals', { member: false });
    const bad = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'airtable', items: ['../../meta/whoami'] });
    expect(bad.statusCode).toBe(422);
    const opt = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'airtable', items: [AIRTABLE_BASE_ID], options: { colour: 'blue' } });
    expect(opt.statusCode).toBe(422);
    const unseen = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'airtable', items: ['appSomeoneElse001'] });
    expect(unseen.statusCode).toBe(422);
    expect(unseen.body).toContain('cannot see base');
    expect(fake.apiCalls().every((r) => r.host === 'api.airtable.com' && !r.path.includes('whoami'))).toBe(true);
  });
});

describe('a full import', () => {
  let ws: string;
  let member: Person;
  let result: Awaited<ReturnType<typeof runImport>>;
  let logged: string[];
  let importFake: AirtableFake;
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
  }, 120_000);
  beforeEach(() => { svc.seams = { transport: importFake.transport, sleep: async () => undefined }; }); // the outer beforeEach points the service at a different fake
  afterAll(() => { vi.restoreAllMocks(); });

  it('finishes, with every record in and the API calls counted', () => {
    expect(result.status.state).toBe('done');
    expect(result.report.state).toBe('done');
    expect(result.report.counts).toMatchObject({ records: 207, created: 207, tables: 3, attachments: 3, api_calls: 6, rate_limited_waits: 0 });
    expect(importFake.apiCalls()).toHaveLength(6 + 6); // the dry run's 6 and the import's 6
    expect(result.report.problems).toEqual([]);
  });

  it('makes one space, three databases and the right number of rows in each', async () => {
    const dbs = await databasesOf(ws);
    expect(dbs.map((d) => d.name)).toEqual(['Clients', 'Projects', 'Tasks']);
    const rows = Object.fromEntries(await Promise.all(dbs.map(async (d) => [d.name, await count('select count(*) n from records where database_id = $1 and deleted_at is null', [d.id])])));
    expect(rows).toEqual({ Clients: 12, Projects: 155, Tasks: 40 });
    expect(await count("select count(*) n from spaces where workspace_id = $1 and name = $2", [ws, SPACE_NAME])).toBe(1);
  });

  it('turns linked records into three REAL relations, each pair made once (both Airtable directions collapsed)', async () => {
    const rels = await q<{ a: string; b: string; cardinality: string; da: string; db: string }>(
      `select fa.display_name a, fb.display_name b, r.cardinality, da.name da, db.name db from relations r
         join fields fa on fa.id = r.field_a_id join fields fb on fb.id = r.field_b_id join databases da on da.id = r.database_a_id join databases db on db.id = r.database_b_id
        where r.workspace_id = $1 order by 1`, [ws]);
    expect(rels).toHaveLength(3);
    expect(rels.find((r) => r.da === 'Projects' && r.db === 'Clients')).toMatchObject({ a: 'Client', b: 'Projects', cardinality: 'one_to_many' }); // prefersSingleRecordLink on Client
    expect(rels.find((r) => r.a === 'Depends on' || r.b === 'Depends on')).toMatchObject({ da: 'Projects', db: 'Projects', cardinality: 'many_to_many' }); // the self-link, one pair
    expect(rels.find((r) => r.a === 'Project' || r.b === 'Project')).toMatchObject({ cardinality: 'many_to_many' });
    // no link field became a plain column: every relation field is of type relation, and there is no stray text/number column named like a link
    const types = await q<{ n: string; type: string }>("select f.display_name n, f.type from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and f.display_name in ('Client','Projects','Depends on','Blocks','Tasks','Project') and f.deleted_at is null", [ws]);
    expect(types.every((t) => t.type === 'relation')).toBe(true);
    expect(types).toHaveLength(2 * 3);
  });

  it('writes the links: each project has its one client, the reverse side agrees, and the self-link and many-to-many links are all there', async () => {
    const links = await q<{ rel: string; n: string }>(
      `select fa.display_name || '>' || fb.display_name rel, count(*) n from record_links l join relations r on r.id = l.relation_id join fields fa on fa.id = r.field_a_id join fields fb on fb.id = r.field_b_id
        where r.workspace_id = $1 group by 1 order by 1`, [ws]);
    const by = Object.fromEntries(links.map((l) => [l.rel, Number(l.n)]));
    const clientEdges = importFake.records[AT.projects]!.filter((r) => (r.fields[FID('Pclient')] as string[] | undefined)?.length).length;
    expect(by['Client>Projects']).toBe(clientEdges);
    const depends = importFake.records[AT.projects]!.reduce((n, r) => n + ((r.fields[FID('Pdepends')] as string[] | undefined)?.length ?? 0), 0);
    const tasks = importFake.records[AT.tasks]!.reduce((n, r) => n + ((r.fields[FID('Tproject')] as string[] | undefined)?.length ?? 0), 0);
    expect(Object.entries(by).find(([k]) => k.includes('Depends on'))?.[1]).toBe(depends);
    expect(Object.entries(by).find(([k]) => k.includes('Project') && !k.includes('Client') && !k.includes('Depends'))?.[1]).toBe(tasks);
    // a spot check by name: Kitchen refit Mill Lane 1 belongs to Greyfriars Hotels
    const one = await q<{ c: string }>(
      `select rb.title c from record_links l join records ra on ra.id = l.from_record_id join records rb on rb.id = l.to_record_id join relations r on r.id = l.relation_id
        where r.workspace_id = $1 and ra.title = 'Kitchen refit Mill Lane 1' and rb.title = 'Greyfriars Hotels'`, [ws]);
    expect(one).toHaveLength(1);
    // the task with TWO projects keeps both
    const two = await count(`select count(*) n from record_links l join records ra on ra.id = l.from_record_id join records rb on rb.id = l.to_record_id join relations r on r.id = l.relation_id where r.workspace_id = $1 and (ra.title = 'Schedule electrician for #6' or rb.title = 'Schedule electrician for #6')`, [ws]);
    expect(two).toBe(2);
  });

  it('creates select options with their own ids, resolves values by name, and keeps the colours that have an equivalent', async () => {
    const statusField = (await q<{ id: string; type: string }>("select f.id, f.type from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Projects' and f.display_name = 'Status'", [ws]))[0]!;
    expect(statusField.type).toBe('select');
    const options = await q<{ id: string; label: string; color: string }>('select id, label, color from select_options where field_id = $1 order by position', [statusField.id]);
    expect(options.map((o) => o.label)).toEqual(['Planned', 'Active', 'Blocked', 'Done']);
    expect(options.map((o) => o.color)).toEqual(['blue', 'cyan', 'teal', 'green']); // blueLight2, cyanLight2, tealLight2, greenLight2
    const ids = new Set(options.map((o) => o.id));
    const stored = await q<{ v: string; t: string }>('select r.values ->> $1 v, r.title t from records r join databases d on d.id = r.database_id where d.workspace_id = $2 and d.name = $3', [statusField.id, ws, 'Projects']);
    expect(stored.filter((r) => r.v).every((r) => ids.has(r.v))).toBe(true); // the value is the NEW option id, never the Airtable name
    const blocked = stored.find((r) => r.t === 'Kitchen refit Mill Lane 1')!;
    expect(options.find((o) => o.id === blocked.v)?.label).toBe('Blocked'); // and it resolved to the right one
    // multi-select: the tags of a project with two
    const tags = (await q<{ id: string }>("select f.id from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Projects' and f.display_name = 'Tags'", [ws]))[0]!.id;
    const two = await q<{ v: string[] }>('select r.values -> $1 v from records r where r.title = $2 and r.database_id in (select id from databases where workspace_id = $3)', [tags, 'Roof repair Quarry Hill 1', ws]);
    expect(two[0]!.v).toHaveLength(2);
  });

  it('maps the scalar types: money, percent, rating, dates, checkbox, rich text, phone, email, url', async () => {
    const d = (await databasesOf(ws)).find((x) => x.name === 'Clients')!;
    const f = Object.fromEntries((await q<{ display_name: string; type: string; config: Record<string, unknown> }>('select display_name, type, config from fields where database_id = $1 and deleted_at is null', [d.id])).map((x) => [x.display_name, x]));
    expect(f['Budget']).toMatchObject({ type: 'number', config: expect.objectContaining({ format: 'currency', currency_code: 'USD' }) });
    expect(f['Completion']).toMatchObject({ type: 'number', config: expect.objectContaining({ format: 'percent' }) });
    expect(f['Rating']!.type).toBe('number');
    expect(f['Start date']!.type).toBe('date');
    expect(f['Active']!.type).toBe('checkbox');
    expect(f['Notes']!.type).toBe('rich_text');
    expect(f['Email']!.type).toBe('email');
    expect(f['Website']!.type).toBe('url');
    expect(f['Phone']!.type).toBe('text');
    const row = (await q<{ v: Record<string, unknown> }>("select values v from records where database_id = $1 and title = 'Alder Row Developments'", [d.id]))[0]!.v;
    expect(row[f['Budget']!.type && (await q<{ id: string }>("select id from fields where database_id = $1 and display_name = 'Budget'", [d.id]))[0]!.id]).toBe(54000);
    expect(row[(await q<{ id: string }>("select id from fields where database_id = $1 and display_name = 'Completion'", [d.id]))[0]!.id]).toBe(4); // 0.04 in Airtable is 4%
  });

  it('copies formulas, lookups, rollups and the like as plain VALUES, flagged in the report; drops the button; reports each', async () => {
    const lost = (result.report.did_not_come_across as Array<{ what: string; why: string }>);
    const whats = lost.map((l) => l.what).join('\n');
    expect(whats).toContain('Projects.Open (button)');
    for (const f of ['Label (formula)', 'Client email (multipleLookupValues)', 'Task hours (rollup)', 'Task count (count)', 'Number (autoNumber)', 'Created (createdTime)', 'Code (barcode)', 'Summary (aiText)']) expect(whats, f).toContain(f);
    expect(lost.find((l) => l.what.includes('Label (formula)'))!.why).toMatch(/not recalculated/);
    const projects = (await databasesOf(ws)).find((x) => x.name === 'Projects')!;
    const names = (await q<{ display_name: string; type: string }>('select display_name, type from fields where database_id = $1 and deleted_at is null', [projects.id])).map((x) => x.display_name);
    expect(names).not.toContain('Open'); // a button is not made
    expect(names).toEqual(expect.arrayContaining(['Label', 'Task hours', 'Task count', 'Code', 'Summary']));
    const label = (await q<{ id: string }>("select id from fields where database_id = $1 and display_name = 'Label'", [projects.id]))[0]!.id;
    const v = (await q<{ v: string }>('select values ->> $1 v from records where database_id = $2 and title = $3', [label, projects.id, 'Kitchen refit Mill Lane 1']))[0]!.v;
    expect(v).toBe('Kitchen refit Mill Lane 1 (Blocked)');
    // aiText: the generated one comes across, the errored one is an empty cell, reported as such
    expect(JSON.stringify(result.report)).toContain('Summary');
  });

  it('fetches attachments into StoryOS: they open after the fake Airtable file host is gone, byte for byte', async () => {
    importFake.setFileStatus(410); // the signed addresses have expired: nothing can be fetched from Airtable any more
    const rows = await q<{ id: string; record_id: string; filename: string; size: number; mime: string; database_id: string }>(
      'select a.id, a.record_id, a.filename, a.size, a.mime, r.database_id from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 order by a.filename', [ws]);
    expect(rows.map((r) => [r.filename, r.mime])).toEqual([['sample.mp4', 'video/mp4'], ['sample.pdf', 'application/pdf'], ['sample.png', 'image/png']]);
    for (const r of rows) {
      const res = await api(owner.token, ws, 'GET', `/databases/${r.database_id}/records/${r.record_id}/attachments/${r.id}/download`);
      expect(res.statusCode, r.filename).toBe(200);
      const original = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/airtable/pinewood/files', r.filename));
      expect(Buffer.from(res.rawPayload).equals(original), r.filename).toBe(true);
      expect(r.size).toBe(original.length);
    }
    // the editor-file copies were consumed: nothing is left over in the workspace's files
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0);
    // and the field holds them
    const field = (await q<{ id: string }>("select f.id from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Projects' and f.display_name = 'Files'", [ws]))[0]!.id;
    expect(await count("select count(*) n from records r where r.database_id = (select database_id from fields where id = $1) and jsonb_array_length(coalesce(r.values -> $2, '[]'::jsonb)) > 0", [field, field])).toBe(3);
  });

  it('never lets the credential reach the attachment host, a log line, the report, the status or the stored run state', async () => {
    expect(importFake.fileCalls()).toHaveLength(3);
    for (const r of importFake.fileCalls()) {
      expect(r.authorization).toBeNull();
      expect(JSON.stringify(r.headers)).not.toContain(TOKEN);
      expect(r.host).toBe('dl.airtable.com');
    }
    // the token went to the API host only, on every one of its requests
    expect(importFake.apiCalls().every((r) => r.host === 'api.airtable.com' && r.authorization === `Bearer ${TOKEN}`)).toBe(true);
    const stored = JSON.stringify((await q<{ s: unknown }>("select settings -> 'airtable_imports' s from workspaces where id = $1", [ws]))[0]!.s);
    for (const [where, text] of Object.entries({ report: JSON.stringify(result.report), status: JSON.stringify(result.status), preview: JSON.stringify(result.preview), state: stored, logs: logged.join('\n') })) {
      expect(text, where).not.toContain(TOKEN);
      expect(text, where).not.toContain(TOKEN.split('.')[1]!);
    }
    // nor the connection screen's list
    expect((await api(owner.token, ws, 'GET', '/connections')).body).not.toContain(TOKEN);
  });

  it('matches collaborators to EXISTING members by email and invites nobody', async () => {
    const owners = await q<{ n: string }>(
      `select r.values ->> f.id::text n from records r join fields f on f.database_id = r.database_id join databases d on d.id = r.database_id
        where d.workspace_id = $1 and d.name = 'Projects' and f.display_name = 'Owner' and r.title = 'Kitchen refit Mill Lane 1'`, [ws]);
    expect(owners[0]!.n).toBe(member.id); // avery@ in the fake was this member
    const unmatched = await q<{ n: string }>(
      `select r.values ->> f.id::text n from records r join fields f on f.database_id = r.database_id join databases d on d.id = r.database_id
        where d.workspace_id = $1 and d.name = 'Projects' and f.display_name = 'Owner' and r.title = 'Roof repair Quarry Hill 1'`, [ws]);
    expect(unmatched[0]!.n).toBeNull(); // sam.example@ is nobody here: left empty
    const people = result.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('Person '));
    expect(people.length).toBe(1);
    expect(people[0].what).toContain('sam.example@example.com');
    expect(people[0].why).toContain('nobody is invited');
    expect(result.report.detail.people).toMatchObject({ matched_to_members: 1, not_members: 1 });
    expect(await count('select count(*) n from invites where workspace_id = $1', [ws])).toBe(baseline.invites); // the one the member's own join made, and no other
    expect(await count('select count(*) n from memberships where workspace_id = $1', [ws])).toBe(baseline.memberships); // the owner and the member: no third
    expect(await count("select count(*) n from \"user\" where email = 'sam.example@example.com'")).toBe(0);
  });

  it('a second run updates every record and duplicates nothing', async () => {
    const before = await footprint(ws);
    const snapBefore = await snapshot(ws);
    // something changed in Airtable between the runs: a renamed client and a changed cell
    importFake.records[AT.clients]![0]!.fields[FID('Cname')] = 'Alder Row Developments (renamed)';
    importFake.setFileStatus(null);
    const second = await runImport(ws);
    expect(second.status.state).toBe('done');
    expect(second.report.counts).toMatchObject({ records: 207, created: 0, updated: 207 });
    const after = await footprint(ws);
    expect({ ...after, state: null }).toEqual({ ...before, state: null }); // same spaces, databases, fields, records, relations, LINKS, attachments, files
    const snapAfter = await snapshot(ws) as Record<string, { records: string[] }>;
    expect((snapAfter['Clients'] as { records: string[] }).records.slice(0, 3)).toEqual([expect.stringMatching(/^Alder Row Developments \(renamed\)\|rec/), expect.anything(), expect.anything()]);
    // everything else is unchanged
    const clean = JSON.parse(JSON.stringify(snapBefore)) as Record<string, { records: string[] }>;
    delete (snapAfter as Record<string, unknown>)['links'];
    delete (clean as Record<string, unknown>)['links'];
    expect(snapAfter['Projects']).toEqual(clean['Projects']);
    expect(snapAfter['Tasks']).toEqual(clean['Tasks']);
    expect(second.report.detail.attachments).toMatchObject({ stored: 0, already_there: 3, failed: 0 });
  });
});


// ───────────────────────── the plan: what a field becomes ─────────────────────────
const atSchema = () => makeAirtableFake({ token: TOKEN }).schema.tables as never;
const plannedBase = () => planBase({ id: AIRTABLE_BASE_ID, name: SPACE_NAME }, atSchema());

describe('the mapping (pure): what every field type becomes', () => {
  it('never offers a relation or an attachment as a plain column destination (ticket #477)', () => {
    expect(SCALAR_DESTINATIONS.has('relation')).toBe(false);
    expect(SCALAR_DESTINATIONS.has('attachment')).toBe(false);
    for (const t of ['relation', 'attachment']) expect(UNWRITABLE_FIELD_TYPES.has(t as never) || [...UNWRITABLE_FIELD_TYPES].includes(t as never)).toBe(true);
    const plan = plannedBase();
    const links = plan.tables.flatMap((t) => t.fields).filter((f) => f.airtable.type === 'multipleRecordLinks');
    expect(links).toHaveLength(6);
    for (const f of links) {
      expect(f.how).toBe('relation');
      expect(f.type).toBeUndefined(); // no column type at all: it is made by the relations service, never by a field create
      expect(f.convert).toBeUndefined(); // and there is no value converter that could write a link into a cell
    }
    const files = plan.tables.flatMap((t) => t.fields).find((f) => f.airtable.type === 'multipleAttachments')!;
    expect(files.how).toBe('attachment');
    for (const f of plan.tables.flatMap((t) => t.fields)) if (f.type) expect(SCALAR_DESTINATIONS.has(f.type) || f.how === 'attachment', `${f.airtable.name} -> ${f.type}`).toBe(true);
  });

  it('collapses both Airtable directions of a link into ONE pair, with the right cardinality', () => {
    const plan = plannedBase();
    expect(plan.relations).toHaveLength(3);
    const clientProjects = plan.relations.find((r) => [r.a.fieldName, r.b.fieldName].includes('Client'))!;
    expect(clientProjects.cardinality).toBe('one_to_many');
    expect(clientProjects.a.fieldName).toBe('Client'); // the "many" side is the one that links at most one
    expect(plan.relations.find((r) => [r.a.fieldName, r.b.fieldName].includes('Depends on'))).toMatchObject({ cardinality: 'many_to_many', a: { tableId: AT.projects }, b: { tableId: AT.projects } });
    expect(plan.relations.find((r) => [r.a.fieldName, r.b.fieldName].includes('Project'))!.cardinality).toBe('many_to_many');
    expect(plan.relations.every((r) => !r.reverseCreated)).toBe(true);
  });

  it('flags and drops a link into another base, and invents the reverse of a link that had none', () => {
    const tables = JSON.parse(JSON.stringify(atSchema())) as Array<{ id: string; fields: Array<Record<string, unknown>> }>;
    tables.find((t) => t.id === AT.tasks)!.fields.push(
      { id: FID('Txbase'), name: 'Elsewhere', type: 'multipleRecordLinks', options: { linkedTableId: 'tblSomeOtherBase1', inverseLinkFieldId: FID('Zinv'), prefersSingleRecordLink: false } },
      { id: FID('Tonly'), name: 'Related clients', type: 'multipleRecordLinks', options: { linkedTableId: AT.clients, prefersSingleRecordLink: false } },
    );
    const plan = planBase({ id: AIRTABLE_BASE_ID, name: SPACE_NAME }, tables as never);
    expect(plan.dropped.find((d) => d.field === 'Elsewhere')!.why).toMatch(/another base/);
    expect(plan.relations).toHaveLength(4);
    expect(plan.relations.find((r) => r.reverseCreated)).toMatchObject({ cardinality: 'many_to_many' });
  });

  it('reports every type that is not carried over faithfully, per field (button, barcode, aiText, autoNumber, createdTime, formula, lookup, rollup, count)', () => {
    const plan = plannedBase();
    expect(plan.dropped.map((d) => `${d.table}.${d.field}`)).toEqual(['Projects.Open']);
    expect(plan.staticCopies.map((c) => c.type).sort()).toEqual(['aiText', 'autoNumber', 'barcode', 'count', 'createdTime', 'formula', 'multipleLookupValues', 'rollup'].sort());
  });
});

// ───────────────────────── a long run ─────────────────────────
describe('a long run: rate limits, paging, a run that is killed, a limit', () => {
  it('waits out an HTTP 429 for 30 seconds, asks again, and counts every call it made', async () => {
    const { ws } = await freshWorkspace('rate limit', { member: false });
    const r = await runImport(ws, { count_rows: false }, () => fake.rateLimitNext(2));
    expect(r.status.state).toBe('done');
    expect(sleeps.filter((ms) => ms >= 30_000)).toEqual([30_000, 30_000]);
    expect(r.report.counts).toMatchObject({ rate_limited_waits: 2, api_calls: 6 + 2, records: 207 });
  });

  it('stops with a clear failure when Airtable keeps refusing, and a second start carries on from where it stopped', async () => {
    const { ws } = await freshWorkspace('rate limit exhausted', { member: false });
    const first = await runImport(ws, { count_rows: false }, () => fake.rateLimitNext(1000));
    expect(first.status.state).toBe('failed');
    expect(first.status.error).toMatch(/429/);
    expect(first.status.error).not.toContain(TOKEN);
    fake.rateLimitNext(0);
    const second = await runImport(ws, { count_rows: false });
    expect(second.runId).toBe(first.runId); // the same run, resumed
    expect(second.status.state).toBe('done');
    expect(second.report.counts.records).toBe(207);
  });

  it('reads 150+ rows page by page: pageSize 100, the cursor Airtable gave, never a call per record', async () => {
    const { ws } = await freshWorkspace('paging', { member: false });
    let mark = 0;
    const r = await runImport(ws, { count_rows: false }, () => { mark = fake.requests.length; });
    expect(r.status.state).toBe('done');
    const projectPages = fake.requests.slice(mark).filter((x) => x.path === `/v0/${AIRTABLE_BASE_ID}/${AT.projects}`);
    expect(projectPages.map((x) => x.query.get('offset'))).toEqual([null, 'itr100']); // 155 rows = two pages
    expect(fake.requests.every((x) => Number(x.query.get('pageSize') ?? 100) <= 100)).toBe(true);
    expect(fake.requests.every((x) => x.query.get('returnFieldsByFieldId') !== 'false')).toBe(true);
    expect(fake.apiCalls().length).toBe(2 + 6); // the schema-only preview (base list + schema) and the import's own six
  });

  it('resumes after the process is killed mid-run, and ends exactly where a clean run ends', async () => {
    const clean = await freshWorkspace('clean run', { member: false });
    await runImport(clean.ws, { count_rows: false });
    const cleanSnap = await snapshot(clean.ws);

    for (const kill of [{ killAfterPages: 3 }, { killAfterRecords: 30 }]) {
      const { ws } = await freshWorkspace(`killed ${JSON.stringify(kill)}`, { member: false });
      const f = makeFake(null);
      svc.seams = { transport: f.transport, sleep: async () => undefined, ...kill };
      const p = await preview(ws, { count_rows: false });
      const started = await begin(ws, p.json().preview_id);
      expect(started.statusCode, started.body).toBe(202);
      await svc.settled(ws); // the "process" died: no failure was written, the lock and the checkpoint are as they were
      const mid = (await api(owner.token, ws, 'GET', `/imports/runs/airtable/${started.json().run_id}`)).json();
      expect(mid.state).toBe('running');
      expect(await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])).toBeGreaterThan(0);
      expect(await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])).toBeLessThan(207 + 10);

      // while the dead run's heartbeat is fresh the lock holds: a second start is refused, and nothing is written by it
      const refused = await begin(ws, (await preview(ws, { count_rows: false })).json().preview_id);
      expect(refused.statusCode).toBe(409);
      expect(refused.body).toContain('already running');

      // ten minutes later the heartbeat is stale: the same run is taken over and finished
      svc.seams = { transport: f.transport, sleep: async () => undefined, now: () => Date.now() + 10 * 60_000 };
      const resumed = await begin(ws, (await preview(ws, { count_rows: false })).json().preview_id);
      expect(resumed.statusCode, resumed.body).toBe(202);
      expect(resumed.json().run_id).toBe(started.json().run_id);
      await svc.settled(ws);
      const done = (await api(owner.token, ws, 'GET', `/imports/runs/airtable/${started.json().run_id}`)).json();
      expect(done.state).toBe('done');
      expect(await snapshot(ws)).toEqual(cleanSnap); // same records, same Airtable ids, same fields, same links: not one duplicate
      const report = (await api(owner.token, ws, 'GET', `/imports/runs/airtable/${started.json().run_id}/report`)).json();
      expect(report.counts.records).toBe(207);
    }
  });

  it('stops before the call that would pass max_api_calls, says so, and carries on when started again', async () => {
    const { ws } = await freshWorkspace('call limit', { member: false });
    const first = await runImport(ws, { count_rows: false, max_api_calls: 5 });
    expect(first.status.state).toBe('failed');
    expect(first.status.error).toMatch(/limit of 5 Airtable API calls/);
    expect(first.report.counts.api_calls).toBe(5);
    const second = await runImport(ws, { count_rows: false, max_api_calls: 500 });
    expect(second.runId).toBe(first.runId);
    expect(second.status.state).toBe('done');
    expect(second.report.counts.records).toBe(207);
    expect(second.report.counts.api_calls).toBeGreaterThan(6); // the spent calls add up across the resume
  });

  it('only an admin may import (the connection screen is admin-only too)', async () => {
    const { ws } = await freshWorkspace('role', { member: false });
    const plain = await joinAs(app, owner.token, ws, 'Airtable Plain Member', 'member');
    const res = await call(app, plain.token, 'POST', `/workspaces/${ws}/imports/previews`, { source: 'airtable', items: [AIRTABLE_BASE_ID] });
    expect(res.statusCode).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });
});

// ───────────────────────── files and links that cannot come across ─────────────────────────
describe('what cannot come across is reported, not hidden', () => {
  it('an attachment on an address that is not an Airtable file host is never requested; an expired one is reported; the run still finishes', async () => {
    const { ws } = await freshWorkspace('bad files', { member: false });
    const files = fake.records[AT.projects]![1]!.fields[FID('Pfiles')] = [
      { id: 'attEvil', url: 'https://evil.example.com/steal.pdf', filename: 'steal.pdf', size: 10, type: 'application/pdf' },
      { id: 'attHttp', url: 'http://dl.airtable.com/.attachments/a/b/sample.pdf', filename: 'plain-http.pdf', size: 642, type: 'application/pdf' },
    ];
    expect(files).toHaveLength(2);
    fake.setFileStatus(410);
    const r = await runImport(ws, { count_rows: false });
    expect(r.status.state).toBe('done');
    expect(fake.requests.some((x) => x.host.includes('evil'))).toBe(false); // never requested at all
    expect(fake.fileCalls().every((x) => x.authorization === null)).toBe(true);
    expect(fake.fileCalls().every((x) => x.path.startsWith('/.attachments/'))).toBe(true);
    const failed = r.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File '));
    expect(failed.length).toBe(1 + 1 + 2); // the evil one, the http one, and the two untouched ones that expired
    expect(failed.map((x: { why: string }) => x.why).join('\n')).toMatch(/not one of Airtable's file hosts/);
    expect(r.report.detail.attachments).toMatchObject({ stored: 0, failed: 4 });
    expect(await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])).toBe(0);
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0);
  });

  it('a file over the attachment limit, and one whose bytes are not what its name says, are reported and leave nothing behind', async () => {
    const { ws } = await freshWorkspace('file limits', { member: false });
    fake.extraFiles['huge.pdf'] = { body: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2 * 1024 * 1024, 7)]), type: 'application/pdf' };
    fake.extraFiles['invoice.pdf'] = { body: Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'), type: 'application/pdf' };
    const url = (n: string) => `https://dl.airtable.com/.attachments/a/b/${n}`;
    fake.records[AT.projects]![3]!.fields[FID('Pfiles')] = [
      { id: 'attHuge', url: url('huge.pdf'), filename: 'huge.pdf', size: 2 * 1024 * 1024, type: 'application/pdf' },
      { id: 'attHtml', url: url('invoice.pdf'), filename: 'invoice.pdf', size: 70, type: 'application/pdf' },
    ];
    const r = await runImport(ws, { count_rows: false });
    expect(r.status.state).toBe('done');
    const failed = r.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File '));
    expect(failed.map((x: { what: string }) => x.what).join('\n')).toMatch(/huge\.pdf/);
    expect(failed.map((x: { what: string }) => x.what).join('\n')).toMatch(/invoice\.pdf/);
    expect(r.report.detail.attachments.stored).toBe(3); // the three good fixtures
    expect(await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])).toBe(3);
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0); // nothing left half-stored
  });

  it('a link into another base is reported and dropped; every other link still comes across', async () => {
    const { ws } = await freshWorkspace('cross base', { member: false });
    (fake.schema.tables.find((t) => t['id'] === AT.tasks)!['fields'] as Array<Record<string, unknown>>).push(
      { id: FID('Txbase'), name: 'Elsewhere', type: 'multipleRecordLinks', options: { linkedTableId: 'tblSomeOtherBase1', inverseLinkFieldId: FID('Zinv'), prefersSingleRecordLink: false } },
    );
    fake.records[AT.tasks]![0]!.fields[FID('Txbase')] = ['recElsewhere00001'];
    const r = await runImport(ws, { count_rows: false });
    expect(r.status.state).toBe('done');
    expect(r.report.did_not_come_across.map((x: { what: string }) => x.what).join('\n')).toContain('Tasks.Elsewhere (multipleRecordLinks)');
    expect(await count('select count(*) n from relations where workspace_id = $1', [ws])).toBe(3);
    expect(await count("select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and f.display_name = 'Elsewhere'", [ws])).toBe(0);
  });

  it('a link to a record that is not in the import is counted and left out, never invented', async () => {
    const { ws } = await freshWorkspace('dangling', { member: false });
    fake.records[AT.projects]![0]!.fields[FID('Ptasks')] = ['recT0000000000001', 'recGhost0000000001']; // the side the importer reads (Airtable keeps both sides alike)
    const r = await runImport(ws, { count_rows: false });
    expect(r.status.state).toBe('done');
    expect(r.report.problems.join('\n')).toMatch(/1 link\(s\) of .* point at records that were not imported/);
  });

  it('puts back what a person deleted between two runs, and says so', async () => {
    const { ws } = await freshWorkspace('trashed', { member: false });
    await runImport(ws, { count_rows: false });
    const tasks = (await databasesOf(ws)).find((d) => d.name === 'Tasks')!;
    const gone = await api(owner.token, ws, 'DELETE', `/databases/${tasks.id}`, { confirm: 'Tasks', sever_relations: true });
    expect(gone.statusCode, gone.body).toBeLessThan(300);
    const r = await runImport(ws, { count_rows: false });
    expect(r.status.state, JSON.stringify(r.status)).toBe('done');
    expect(r.report.problems.join('\n')).toContain('was deleted');
    const again = (await databasesOf(ws)).find((d) => d.name === 'Tasks')!;
    expect(again.id).not.toBe(tasks.id);
    expect(await count('select count(*) n from records where database_id = $1 and deleted_at is null', [again.id])).toBe(40);
  });
});

// ───────────────────────── no credential through the door (ticket #1503 gap) ─────────────────────────
describe('a credential in an import request is refused by the RULE and never echoed', () => {
  const SECRET_VALUE = 'hunter2-not-a-real-password';
  it('refuses with 400 and the rule\'s own words (not a 422 from the body shape), reads nothing and writes nothing', async () => {
    const { ws } = await freshWorkspace('credential refusal', { member: false });
    const good = (await preview(ws, { count_rows: false })).json().preview_id as string;
    const mark = fake.requests.length;
    const before = await footprint(ws);
    // every body here is VALID under the strict schema, so only the credential rule can refuse it: a 422 would mean the wrong layer answered
    const previews: Array<Record<string, unknown>> = [
      { source: 'airtable', items: [AIRTABLE_BASE_ID], options: { api_key: TOKEN } },
      { source: 'airtable', items: [AIRTABLE_BASE_ID], options: { note: TOKEN } },
      { source: 'airtable', items: [AIRTABLE_BASE_ID], options: { pat: 'x' } },
      { source: 'airtable', items: [AIRTABLE_BASE_ID], options: { personal_access_token: SECRET_VALUE } },
      { source: 'airtable', items: [AIRTABLE_BASE_ID], options: { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz0123' } },
      { source: 'airtable', items: [TOKEN] },
    ];
    for (const body of previews) {
      const res = await api(owner.token, ws, 'POST', '/imports/previews', body);
      expect(res.statusCode, JSON.stringify(body).replace(TOKEN, '<token>')).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      for (const secret of [TOKEN, TOKEN.split('.')[1]!, SECRET_VALUE, 'abcdefghijklmnopqrstuvwxyz0123']) expect(res.body).not.toContain(secret);
    }
    const starts: Array<Record<string, unknown>> = [
      { preview_id: good, invite_people: [TOKEN] },
      { preview_id: good, invite_people: ['pat' + 'A'.repeat(14) + '.' + 'a'.repeat(64)] },
    ];
    for (const body of starts) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      expect(res.body).not.toContain(TOKEN);
    }
    // an undeclared field is the strict body's own 422, still never echoed
    for (const body of [{ preview_id: good, token: TOKEN }, { preview_id: good, api_key: TOKEN }]) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect([400, 422]).toContain(res.statusCode);
      expect(res.body).not.toContain(TOKEN);
    }
    expect(fake.requests.length).toBe(mark); // not one request to Airtable
    // and nothing written: the workspace's own system tables (the Members projection fills in lazily on any request) are not the importer's, so
    // what is compared is everything an import could add: spaces, databases, relations, links, files, invites and the run state
    const pick = ({ spaces, databases, relations, links, attachments, files, invites, memberships, state }: Awaited<ReturnType<typeof footprint>>) => ({ spaces, databases, relations, links, attachments, files, invites, memberships, state });
    expect(pick(await footprint(ws))).toEqual(pick(before));
    expect(await count("select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null", [ws])).toBe(0);
  });
});

// ───────────────────────── ticket #1533: the report names the spaces it made ─────────────────────────
describe('the report names the spaces the import made (ticket #1533)', () => {
  let ws: string;
  let member: Person;
  let runId: string;
  let report: Awaited<ReturnType<typeof runImport>>['report'];
  let spaceId: string;

  const source = () => app.get(AirtableImportSource);
  /** The report as a person with this membership would get it. The route refuses a non-admin (the importer is admin-only), so the filter is
   *  reached the way the route reaches it: through the source, with the caller's REAL membership row. */
  async function reportAs(person: Person): Promise<{ detail: { spaces: Array<{ id: string; name: string }> } }> {
    const row = await app.get(DB).query.memberships.findFirst({ where: and(eq(memberships.workspaceId, ws), eq(memberships.userId, person.id)) });
    const ctx: ImportContext = { membership: row!, workspaceId: ws, userId: person.id };
    return (await source().report(ctx, runId)) as never;
  }
  const restore = (id: string) => pool.query('update spaces set deleted_at = null where id = $1', [id]);

  beforeAll(async () => {
    const made = await freshWorkspace('spaces report');
    ws = made.ws;
    member = made.member!;
    svc.seams = { transport: makeFake(member).transport, sleep: async () => undefined };
    const result = await runImport(ws);
    runId = result.runId;
    report = result.report;
    spaceId = (await q<{ id: string }>('select id from spaces where workspace_id = $1 and name = $2', [ws, SPACE_NAME]))[0]!.id;
  }, 120_000);
  beforeEach(() => { svc.seams = { transport: fake.transport, sleep: async () => undefined }; });

  it('lists one {id, name} for the one base the test base is, matching a hand count', async () => {
    // Hand count: the Pinewood fake is ONE Airtable base, so the import made ONE space, and the space in the database is that one.
    expect(await count('select count(*) n from spaces where workspace_id = $1 and name = $2', [ws, SPACE_NAME])).toBe(1);
    expect(report.detail.spaces).toEqual([{ id: spaceId, name: SPACE_NAME }]);
  });

  it('changes nothing the report returned before: byte for byte the same once spaces is taken out, and spaces is the last key', () => {
    const before = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/airtable/report-before-ticket-1533.json'), 'utf8');
    const { spaces, ...detail } = report.detail;
    expect(spaces).toHaveLength(1);
    expect(JSON.stringify({ ...report, run_id: '<run>', detail })).toBe(JSON.stringify(JSON.parse(before)));
    expect(Object.keys(report.detail)).toEqual(['tables', 'attachments', 'people', 'api_calls', 'spaces']);
  });

  it('leaves out a space that was deleted since the import: not an error, the rest of the report still answers', async () => {
    await pool.query('update spaces set deleted_at = now() where id = $1', [spaceId]);
    try {
      const gone = (await api(owner.token, ws, 'GET', `/imports/runs/airtable/${runId}/report`));
      expect(gone.statusCode, gone.body).toBe(200);
      expect(gone.json().detail.spaces).toEqual([]);
      expect(gone.json().detail.tables).toHaveLength(3);
    } finally {
      await restore(spaceId);
    }
    expect((await api(owner.token, ws, 'GET', `/imports/runs/airtable/${runId}/report`)).json().detail.spaces).toEqual([{ id: spaceId, name: SPACE_NAME }]);
  });

  it('names only the spaces the caller can open: a restricted space is not named to a member without a grant, and is again once granted', async () => {
    expect((await reportAs(member)).detail.spaces).toEqual([{ id: spaceId, name: SPACE_NAME }]); // open workspace: the member sees it (what the filter must KEEP)
    await setRestricted(app, owner.token, ws, 'space', spaceId, true);
    try {
      expect((await reportAs(member)).detail.spaces).toEqual([]);
      expect((await api(owner.token, ws, 'GET', `/imports/runs/airtable/${runId}/report`)).json().detail.spaces).toEqual([{ id: spaceId, name: SPACE_NAME }]); // the admin still does
      await grant(app, owner.token, ws, member.id, { space_id: spaceId }, 'viewer');
      expect((await reportAs(member)).detail.spaces).toEqual([{ id: spaceId, name: SPACE_NAME }]);
    } finally {
      await setRestricted(app, owner.token, ws, 'space', spaceId, false);
    }
  });

  it('a guest holding a grant on ONE DATABASE in the space is shown the space (the sidebar door, not assertSpace); a guest whose grant is on another space is not', async () => {
    const dbId = (await databasesOf(ws))[0]!.id;
    const withGrant = await joinAs(app, owner.token, ws, 'Spaces Report Guest A', 'guest', [{ database_id: dbId, role: 'viewer' }]);
    const elsewhere = (await api(owner.token, ws, 'POST', '/spaces', { name: 'Pinewood Elsewhere' })).json().id as string;
    const without = await joinAs(app, owner.token, ws, 'Spaces Report Guest B', 'guest', [{ space_id: elsewhere, role: 'viewer' }]); // a guest needs SOME grant: this one is on another space
    expect((await reportAs(withGrant)).detail.spaces).toEqual([{ id: spaceId, name: SPACE_NAME }]);
    expect((await reportAs(without)).detail.spaces).toEqual([]);
  });

  it('a partial run lists the spaces made so far, in the run\'s base order, once each, under the space\'s own name', async () => {
    const second = (await api(owner.token, ws, 'POST', '/spaces', { name: 'Pinewood Second Base' })).json().id as string;
    const state = (await q<{ s: { runs: Record<string, { base_ids: string[]; state: string }>; bases: Record<string, unknown> } }>("select settings -> 'airtable_imports' s from workspaces where id = $1", [ws]))[0]!.s;
    const partial = 'partial-run-1533';
    const merge = (runs: unknown, bases: unknown) => pool.query(
      "update workspaces set settings = jsonb_set(settings, '{airtable_imports}', (settings -> 'airtable_imports') || $2::jsonb) where id = $1", [ws, JSON.stringify({ runs, bases })]);
    try {
      // base two has not made its space yet (space_id ''): the partial run names only the first
      await merge({ ...state.runs, [partial]: { ...state.runs[runId], run_id: partial, state: 'running', base_ids: ['appSecondBase0001', AIRTABLE_BASE_ID, AIRTABLE_BASE_ID] } },
        { ...state.bases, appSecondBase0001: { name: 'Second', space_id: '', tables: {}, relations: {} } });
      const one = await api(owner.token, ws, 'GET', `/imports/runs/airtable/${partial}/report`);
      expect(one.statusCode, one.body).toBe(200);
      expect(one.json().detail.spaces).toEqual([{ id: spaceId, name: SPACE_NAME }]);
      await merge({ ...state.runs, [partial]: { ...state.runs[runId], run_id: partial, state: 'running', base_ids: ['appSecondBase0001', AIRTABLE_BASE_ID] } },
        { ...state.bases, appSecondBase0001: { name: 'Second', space_id: second, tables: {}, relations: {} } });
      expect((await api(owner.token, ws, 'GET', `/imports/runs/airtable/${partial}/report`)).json().detail.spaces).toEqual([{ id: second, name: 'Pinewood Second Base' }, { id: spaceId, name: SPACE_NAME }]);
    } finally {
      await merge(state.runs, state.bases);
    }
  });

  it('an unknown run id answers as before and carries no spaces', async () => {
    const res = await api(owner.token, ws, 'GET', '/imports/runs/airtable/no-such-run/report');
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
    const client = new Client({ name: 'airtable-test', version: '0.0.0' });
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

  it('previews, starts, follows and reads the report of an import; the token never appears in any answer, and the tool cannot be given one', async () => {
    const notYet = await freshWorkspace('mcp not connected', { connect: false, member: false });
    const refused = await tool(notYet.ws, { action: 'preview', source: 'airtable', items: [AIRTABLE_BASE_ID] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`/w/${notYet.ws}/settings/integrations/airtable`);

    const { ws } = await freshWorkspace('mcp', { member: false });
    const sources = await tool(ws, { action: 'sources' });
    expect(sources.json().sources.find((s: { source: string }) => s.source === 'airtable')).toMatchObject({ connected: true, selection: 'items' });
    const listed = await tool(ws, { action: 'list', source: 'airtable' });
    expect(listed.json().items[0]).toMatchObject({ id: AIRTABLE_BASE_ID, kind: 'base' });
    const p = await tool(ws, { action: 'preview', source: 'airtable', items: [AIRTABLE_BASE_ID] });
    expect(p.json()).toMatchObject({ source: 'airtable', total: 207, writes_nothing: true });
    const started = await tool(ws, { action: 'start', preview_id: p.json().preview_id });
    await svc.settled(ws);
    const run = started.json().run_id as string;
    const status = await tool(ws, { action: 'status', source: 'airtable', run_id: run });
    const report = await tool(ws, { action: 'report', source: 'airtable', run_id: run });
    expect(status.json().state).toBe('done');
    expect(report.json().counts).toMatchObject({ records: 207, api_calls: 6 });
    // ticket #1533: the shared tool's report action carries the spaces the import made, with nothing else added to what it returned
    const madeSpaces = await q<{ id: string; name: string }>('select id, name from spaces where workspace_id = $1 and name = $2', [ws, SPACE_NAME]);
    expect(madeSpaces).toHaveLength(1);
    expect(report.json().detail.spaces).toEqual(madeSpaces);
    for (const t of [sources.text, listed.text, p.text, started.text, status.text, report.text]) {
      expect(t).not.toContain(TOKEN);
      expect(t).not.toContain(TOKEN.split('.')[1]!);
    }
    const viaOptions = await tool(ws, { action: 'preview', source: 'airtable', items: [AIRTABLE_BASE_ID], options: { token: TOKEN } });
    expect(viaOptions.isError).toBe(true);
    expect(viaOptions.text).not.toContain(TOKEN);
    const viaArgument = await tool(ws, { action: 'preview', source: 'airtable', items: [AIRTABLE_BASE_ID], api_key: TOKEN });
    expect(viaArgument.isError).toBe(true);
    expect(viaArgument.text).not.toContain(TOKEN);
  });
});
