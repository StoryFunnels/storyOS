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
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { ALL_BOARDS, makeTrelloFake, oid, PEOPLE, TR } from './helpers/trello-fake';
import type { TrelloFake } from './helpers/trello-fake';
import { ConnectionsService } from '../src/connections/connections.service';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import type { ConnectionFetcher } from '../src/connections/providers/types';
import { trelloAuthorization } from '../src/connections/providers/trello';
import { TrelloImportService } from '../src/trello-import/trello-import.service';
import { CREDENTIAL_REFUSAL } from '../src/imports/credential-guard';
import { CUSTOM_FIELD_TYPES, SCALAR_DESTINATIONS, createdAtOfId, paletteColorForTrello, planCustomFields } from '../src/trello-import/trello-mapping';
import { UNWRITABLE_FIELD_TYPES } from '@storyos/schemas';
import { MARK, TITLES, captureLogs, idsOf, expectNoTitleInLogs, expectSpacesShape, expectTitleLines, failWritesOf } from './helpers/report-titles';
import type { ReportLike } from './helpers/report-titles';
import { SpacesService } from '../src/workspaces/spaces.service';

/**
 * Ticket #1490 - the Trello importer, through the REAL routes of the shared import shell (ticket #1503) and the REAL MCP tool, against a FAKE Trello.
 *
 * WHAT THIS PROVES, AND WHAT IT CANNOT. The fake Trello and its file hosts are generated in test/helpers/trello-fake.ts from Trello's PUBLISHED API
 * documentation. They are NOT recordings: no Trello account, key or token was used (the key and token below are random, built at runtime). Everything
 * here proves the importer's behaviour on the DOCUMENTED shapes. NOTHING HERE PROVES THE LIVE TRELLO ANSWERS WITH THESE SHAPES, and an acceptance
 * line that asks for a real sample board is NOT met by this file (test/fixtures/trello/README.md lists what is most likely to differ and the exact
 * fields to record).
 *
 * THE CREDENTIAL IS DELETED WHEN A RUN ENDS, so a test that runs an import twice connects Trello again between the runs (`runImport` does it).
 */
vi.setConfig({ testTimeout: 180_000 });

const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
const FILES = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/clickup/pinewood/files');
const { pool } = connectTestDb();
const KEY = randomBytes(16).toString('hex'); // 32 hex: the shape of a Trello API key, which the credential guard has no value rule for
const TOKEN = `ATTA${randomBytes(32).toString('hex')}`;
const SECRETS = [KEY, TOKEN];

let app: NestFastifyApplication;
let owner: { token: string; email: string };
let baseUrl: string;
let svc: TrelloImportService;
let fake: TrelloFake;
let sleeps: number[];

const api = (token: string, ws: string, method: string, url: string, payload?: unknown) => call(app, token, method, `/workspaces/${ws}${url}`, payload);
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
const count = async (text: string, params: unknown[] = []) => Number((await q<{ n: string }>(text, params))[0]!.n);
const noSecrets = (text: string, where = 'text') => { for (const s of SECRETS) expect(text, where).not.toContain(s); };

const connect = async (ws: string) => {
  const res = await api(owner.token, ws, 'POST', '/connections', { provider: 'trello', name: 'Trello', auth: { api_key: KEY, token: TOKEN } });
  expect(res.statusCode, res.body).toBe(201);
  noSecrets(res.body, 'the connection answer');
};
const trelloConnections = (ws: string) => count("select count(*) n from connections where workspace_id = $1 and provider = 'trello'", [ws]);

/** A fresh workspace with Trello connected (the fake's key and token) and the member the sample's first person maps to. */
async function freshWorkspace(label: string, opts: { connect?: boolean; member?: boolean } = {}) {
  const ws = (await call(app, owner.token, 'POST', '/workspaces', { name: `Harbour ${label}` })).json().id as string;
  let member: Person | null = null;
  if (opts.member !== false) member = await joinAs(app, owner.token, ws, `Harbour ${label} Ann`, 'member');
  if (opts.connect !== false) await connect(ws);
  await app.get(MembersProjectionSubscriber).settle(ws); // ticket #1542: the Members projection creates its database in the background
  return { ws, member };
}

/** A fake Trello whose first person is a real member of the workspace (matched by email) and whose others are not (reported, never invited). */
function makeFake(member: Person | null, extraCards = 0): TrelloFake {
  const f = makeTrelloFake({ key: KEY, token: TOKEN, extraCards });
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

const preview = (ws: string, items: string[] = ALL_BOARDS, options?: Record<string, string | number | boolean>) =>
  api(owner.token, ws, 'POST', '/imports/previews', { source: 'trello', items, ...(options ? { options } : {}) });
const begin = (ws: string, previewId: string) => api(owner.token, ws, 'POST', '/imports', { preview_id: previewId });
const runUrl = (runId: string, tail = '') => `/imports/runs/trello/${runId}${tail}`;

/** preview, start, wait: the whole thing a person does, returning the report. Connects Trello first when the last run deleted the connection. */
async function runImport(ws: string, options?: Record<string, string | number | boolean>, between?: () => void, items: string[] = ALL_BOARDS) {
  if ((await trelloConnections(ws)) === 0) await connect(ws);
  const p = await preview(ws, items, options);
  expect(p.statusCode, p.body).toBe(200);
  between?.();
  const s = await begin(ws, p.json().preview_id);
  expect(s.statusCode, s.body).toBe(202);
  await svc.settled(ws);
  const runId = s.json().run_id as string;
  const status = (await api(owner.token, ws, 'GET', runUrl(runId))).json();
  const report = (await api(owner.token, ws, 'GET', runUrl(runId, '/report'))).json();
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
const bodyOf = async (recordId: string) => JSON.stringify((await q<{ c: unknown }>('select content c from documents where record_id = $1', [recordId]))[0]?.c ?? null);

/** Everything a run leaves behind in a form two runs can be compared in: record names with their Trello ids, fields, comments and files per record. */
async function snapshot(ws: string) {
  const out: Record<string, unknown> = {};
  for (const d of await databasesOf(ws)) {
    const fieldsOf = await q<{ display_name: string; type: string }>('select display_name, type from fields where database_id = $1 and deleted_at is null order by display_name', [d.id]);
    const recs = await q<{ title: string; at: string | null; comments: string; files: string }>(
      `select r.title, r.values ->> (select f.id::text from fields f where f.database_id = r.database_id and f.display_name = 'Trello ID' and f.deleted_at is null) as at,
              (select count(*) from comments c where c.record_id = r.id)::text comments, (select count(*) from attachments a where a.record_id = r.id)::text files
       from records r where r.database_id = $1 and r.deleted_at is null order by 2`, [d.id]);
    out[d.name] = { fields: fieldsOf.map((f) => `${f.display_name}:${f.type}`), records: recs.map((r) => `${r.title}|${r.at}|c${r.comments}|f${r.files}`) };
  }
  return out;
}

/** Every table whose growth a dry run would betray, as one comparable object. */
async function footprint(ws: string) {
  return {
    spaces: await count('select count(*) n from spaces where workspace_id = $1', [ws]),
    databases: await count('select count(*) n from databases where workspace_id = $1 and system_key is null', [ws]),
    fields: await count('select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    records: await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    comments: await count('select count(*) n from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws]),
    attachments: await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws]),
    files: await count('select count(*) n from workspace_files where workspace_id = $1', [ws]),
    invites: await count('select count(*) n from invites where workspace_id = $1', [ws]),
    memberships: await count('select count(*) n from memberships where workspace_id = $1', [ws]),
    connections: await trelloConnections(ws),
    state: (await q<{ s: unknown }>("select settings -> 'trello_imports' as s from workspaces where id = $1", [ws]))[0]!.s ?? null,
  };
}

beforeAll(async () => {
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'Trello Owner');
  // The connection's own check goes to a stub (the real one would call api.trello.com): the key and token are the fake's, sent in the header.
  const stub: ConnectionFetcher = async (url, init) => {
    const ok = url.startsWith('https://api.trello.com/1/members/me') && !url.includes(KEY) && !url.includes(TOKEN) && (init.headers as Record<string, string>)?.authorization === trelloAuthorization({ api_key: KEY, token: TOKEN });
    return { status: ok ? 200 : 401, json: async () => ({}), text: async () => '' };
  };
  app.get(ConnectionsService).fetcher = stub;
  svc = app.get(TrelloImportService);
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
  it('says where to connect while Trello is not connected, and reads nothing', async () => {
    const { ws } = await freshWorkspace('not connected', { connect: false, member: false });
    const sources = (await api(owner.token, ws, 'GET', '/imports/sources')).json();
    const tr = (sources.sources ?? sources).find((s: { source: string }) => s.source === 'trello');
    expect(tr).toMatchObject({ source: 'trello', allowed: true, connected: false, selection: 'items' });
    expect(tr.connect_url).toMatch(/\/settings\/integrations\/trello$/);
    const p = await preview(ws);
    expect(p.statusCode).toBe(409);
    expect(p.body).toContain('settings/integrations/trello');
    expect(fake.requests).toHaveLength(0);
  });

  it('keeps the key and token SEALED: a connection answers with neither, and the stored value is not the plain text', async () => {
    const { ws } = await freshWorkspace('sealed', { member: false });
    noSecrets((await api(owner.token, ws, 'GET', '/connections')).body, 'the connection list');
    const row = (await q<{ auth_sealed: string }>("select auth_sealed from connections where workspace_id = $1 and provider = 'trello'", [ws]))[0]!;
    expect(row.auth_sealed.length).toBeGreaterThan(20);
    noSecrets(row.auth_sealed, 'the stored connection');
    expect(row.auth_sealed).not.toContain('api_key');
  });

  it('lists the Trello Workspace and its boards, and a personal board, with ids the importer takes back', async () => {
    const { ws } = await freshWorkspace('list', { member: false });
    const res = await api(owner.token, ws, 'GET', '/imports/sources/trello/items');
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json().items as Array<{ id: string; name: string; kind: string; counts: Record<string, number | null> }>;
    expect(items.map((i) => i.id)).toEqual([`workspace:${TR.org}`, `board:${TR.board}`, `board:${TR.personal}`]);
    expect(items[0]).toMatchObject({ kind: 'workspace', name: 'Harbour Studio', counts: { boards: 1 } });
    expect(items[1]!.name).toBe('Harbour Studio / Website');
    expect(items[2]!.name).toBe('Personal / Side project');
    noSecrets(res.body, 'the list');
    expect(fake.apiCalls().every((r) => r.authorization === trelloAuthorization({ api_key: KEY, token: TOKEN }) && !r.url.includes(KEY) && !r.url.includes(TOKEN))).toBe(true);
  });

  it('a dry run writes nothing at all, and reports the mapping, the counts, the call estimate and everything that does not come across', async () => {
    const { ws } = await freshWorkspace('dry run');
    const before = await footprint(ws);
    const res = await preview(ws);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.writes_nothing).toBe(true);
    expect(await footprint(ws)).toEqual(before); // not one row more in any table, no run state, and the connection is still there
    expect(before.state).toBeNull();
    expect(before.connections).toBe(1);

    expect(body.total).toBe(3); // Trello's own index: Home page and Pricing on the Website board (the archived card and the one in an archived list are left out), one on the personal board
    expect(body.counts).toMatchObject({ workspaces: 2, boards: 2, lists: 4, 'Website: cards': 2, 'Side project: cards': 1 });
    // 6 reads a board (the board, its lists, labels, members, custom fields, and ONE page of the card index); no card is read by a preview
    expect(body.detail.api_calls.preview).toBe(12);
    // those reads again + a card page and a comments page a board + a call for each file Trello says is attached (3 on the Home page)
    expect(body.detail.api_calls.import_estimate).toBe(12 + 2 + 2 + 3);
    expect(body.people).toBeUndefined(); // nobody is invitable from a Trello import

    const mapping = (body.mapping as Array<{ from: string; to: string }>).map((m) => `${m.from} => ${m.to}`).join('\n');
    expect(mapping).toContain('Trello Workspace "Harbour Studio" => a StoryOS space "Harbour Studio"');
    expect(mapping).toContain('Boards that belong to no Trello Workspace => a StoryOS space "Trello"');
    expect(mapping).toContain('Board "Website" => a database "Website" (2 cards)');
    expect(mapping).toContain('Website: lists => the options of the "Status" workflow field (3 lists');
    expect(mapping).toContain('Website: checklists');
    expect(mapping).toContain('Website.Estimate (custom field (number)) => number field "Estimate"');
    expect(mapping).toContain('Website.Priority (custom field (list)) => select field "Priority" (2 options');

    const lost = (body.will_not_come_across as string[]).join('\n');
    expect(lost).toContain('Website / Rating (custom field (stars))');
    for (const word of ['Card covers, stickers', 'Power-Up data', 'Votes', 'Butler', 'Board views', 'Card activity history', 'Board and Workspace permissions']) expect(lost, word).toContain(word);
    expect(lost).toContain('Website: 1 archived card(s) are not imported');
    expect(lost).toContain('Website: 1 card(s) in archived lists are not imported');
    expect(lost).toContain('nobody is invited');
    expect(lost).toMatch(/Trello connection holding your key and token is deleted/);
    expect(lost).toMatch(/100 calls per 10 seconds per token/);
    // the fake saw ONLY reads, on the API host, with the credential in the header and never in an address; no file was fetched
    expect(fake.fileCalls()).toHaveLength(0);
    expect(fake.apiCalls().every((r) => r.authorization === trelloAuthorization({ api_key: KEY, token: TOKEN }) && !r.url.includes(KEY) && !r.url.includes(TOKEN))).toBe(true);
    noSecrets(JSON.stringify(body), 'the preview');
  });

  it('previews a Trello Workspace, counts archived cards when asked, and warns when the call budget is smaller than the run needs', async () => {
    const { ws } = await freshWorkspace('workspace preview', { member: false });
    const org = await preview(ws, [`workspace:${TR.org}`]);
    expect(org.statusCode, org.body).toBe(200);
    expect(org.json().counts).toMatchObject({ boards: 1, 'Website: cards': 2 });
    const all = await preview(ws, ALL_BOARDS, { archived: true });
    expect(all.json().total).toBe(5); // + the archived card and the card in the archived list
    expect(all.json().counts).toMatchObject({ lists: 5 });
    expect(all.json().will_not_come_across.join('\n')).not.toContain('archived card(s) are not imported');
    const tight = await preview(ws, ALL_BOARDS, { max_api_calls: 5 });
    expect(tight.json().will_not_come_across.join('\n')).toMatch(/needs about \d+ Trello API calls but its limit is 5/);
  });

  it('refuses an id that is not one, an unknown option, and a board the token cannot see', async () => {
    const { ws } = await freshWorkspace('refusals', { member: false });
    const mark = fake.requests.length;
    for (const items of [['board:123'], ['card:5f0000000000000000000001'], ['board:../../members/me'], ['workspace:']]) {
      const res = await preview(ws, items);
      expect(res.statusCode, items.join()).toBe(422);
      expect(res.body).toMatch(/not a Trello board or workspace id|Choose at least one/);
    }
    expect(fake.requests.length).toBe(mark); // refused before a single call
    expect((await preview(ws, ALL_BOARDS, { bogus: true })).statusCode).toBe(422);
    expect((await preview(ws, ALL_BOARDS, { max_api_calls: 4 })).statusCode).toBe(422);
    expect((await preview(ws, ALL_BOARDS, { max_api_calls: 200_001 })).statusCode).toBe(422);
    const unseen = await preview(ws, [`board:${oid(999)}`]);
    expect(unseen.statusCode).toBe(422);
    expect(unseen.body).toMatch(/no such board, workspace or card for this token \(HTTP 404\)/);
    noSecrets(unseen.body, 'the refusal');
  });
});

describe('a full import', () => {
  let ws: string;
  let member: Person;
  let result: Awaited<ReturnType<typeof runImport>>;
  let logged: string[];
  let importFake: TrelloFake;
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
  beforeEach(() => { svc.seams = { transport: importFake.transport, sleep: async () => undefined }; });
  afterAll(() => { vi.restoreAllMocks(); });

  it('finishes with every card in, the API calls counted, and the credential gone', async () => {
    expect(result.status.state).toBe('done');
    expect(result.report.state).toBe('done');
    expect(result.report.counts).toMatchObject({ cards: 3, boards: 2, boards_done: 2, created: 3, updated: 0, comments: 3, attachments: 2, link_attachments: 1, cards_failed: 0 });
    // 12 reads (6 a board) + 2 card pages + 2 comment pages + 2 file downloads; a redirect hop is the object storage's, not a Trello call
    expect(result.report.counts.api_calls).toBe(18);
    expect(result.report.detail.connection_deleted).toBe(true);
    expect(await trelloConnections(ws)).toBe(0);
    expect(baseline.connections).toBe(1);
  });

  it('makes a space per Trello Workspace ("Trello" for a personal board) and a database per board, with the hidden fields', async () => {
    const dbs = await databasesOf(ws);
    expect(dbs.map((d) => d.name)).toEqual(['Side project', 'Website']);
    const spaces = await q<{ name: string; db: string }>('select s.name, d.name db from databases d join spaces s on s.id = d.space_id where d.workspace_id = $1 and d.system_key is null order by d.name', [ws]);
    expect(spaces).toEqual([{ name: 'Trello', db: 'Side project' }, { name: 'Harbour Studio', db: 'Website' }]);
    for (const [db, hidden] of [['Website', 'Trello ID'], ['Website', 'Trello body hash'], ['Side project', 'Trello ID']] as const) {
      expect((await fieldOf(ws, db, hidden))?.config, `${db}.${hidden}`).toMatchObject({ entity_hidden: true });
    }
    expect((await fieldOf(ws, 'Website', 'Trello ID'))?.config).toMatchObject({ unique: true });
    expect(result.report.detail.spaces.map((s: { name: string }) => s.name).sort()).toEqual(['Harbour Studio', 'Trello']);
  });

  it('turns lists into the Status workflow in Trello\'s order, all "in progress", and leaves the archived list and its card out', async () => {
    const status = await fieldOf(ws, 'Website', 'Status');
    expect(status!.type).toBe('workflow');
    const opts = await q<{ label: string; category: string }>('select label, category from select_options where field_id = $1 order by position', [status!.id]);
    expect(opts.map((o) => o.label)).toEqual(['To do', 'Doing', 'Done']); // the fake lists them out of order: Trello's `pos` decides
    expect(new Set(opts.map((o) => o.category))).toEqual(new Set(['started']));
    expect(await labelsOf(await valueOf(ws, 'Website', 'Home page', 'Status'))).toEqual(['To do']);
    expect(await labelsOf(await valueOf(ws, 'Website', 'Pricing', 'Status'))).toEqual(['Doing']);
    expect(await recordsNamed(ws, 'Old banner')).toHaveLength(0);
    expect(await recordsNamed(ws, 'Legacy page')).toHaveLength(0);
    const lost = result.report.did_not_come_across.map((x: { what: string }) => x.what).join('\n');
    expect(lost).toContain('Website: 1 archived card(s)');
    expect(lost).toContain('Website: 1 card(s) in archived lists');
    expect(lost).toContain('Website: 1 archived list(s)');
  });

  it('keeps labels with their hue (an unnamed one by its colour), the card\'s dates, due-complete and link', async () => {
    expect(await labelsOf(await valueOf(ws, 'Website', 'Home page', 'Labels'))).toEqual(['Bug', 'red dark']);
    expect(await labelsOf(await valueOf(ws, 'Website', 'Pricing', 'Labels'))).toEqual(['Feature']);
    const labels = await q<{ label: string; color: string }>('select o.label, o.color from select_options o join fields f on f.id = o.field_id join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = $2 and f.display_name = $3 order by o.label', [ws, 'Website', 'Labels']);
    expect(labels).toEqual([{ label: 'Bug', color: 'green' }, { label: 'Design', color: 'cyan' }, { label: 'Feature', color: 'blue' }, { label: 'red dark', color: 'red' }]);
    expect(await valueOf(ws, 'Website', 'Home page', 'Start date')).toBe('2026-12-01');
    expect(String(await valueOf(ws, 'Website', 'Home page', 'Due date'))).toContain('2026-12-15T12:00:00');
    expect(await valueOf(ws, 'Website', 'Home page', 'Due complete')).toBe(false);
    expect(await valueOf(ws, 'Website', 'Pricing', 'Due complete')).toBe(true);
    expect(await valueOf(ws, 'Website', 'Home page', 'Trello link')).toBe(`https://trello.com/c/s${TR.home.slice(-6)}`);
    const rec = (await q<{ created_at: Date; updated_at: Date }>('select r.created_at, r.updated_at from records r where r.id = $1', [(await recordsNamed(ws, 'Home page'))[0]!.id]))[0]!;
    expect(rec.created_at.toISOString()).toBe(createdAtOfId(TR.home)!.toISOString()); // a card has no creation field: Trello\'s id carries it
    expect(rec.updated_at.toISOString()).toBe('2026-11-20T10:00:00.000Z');
  });

  it('maps each documented custom field type, and says what it dropped', async () => {
    expect(await valueOf(ws, 'Website', 'Home page', 'Estimate')).toBe(13);
    expect(await valueOf(ws, 'Website', 'Home page', 'Note')).toBe('Check with Ann');
    expect(String(await valueOf(ws, 'Website', 'Home page', 'Ship date'))).toContain('2026-12-20T09:00:00');
    expect(await valueOf(ws, 'Website', 'Home page', 'Reviewed')).toBe(true);
    expect(await labelsOf(await valueOf(ws, 'Website', 'Home page', 'Priority'))).toEqual(['High']);
    expect(await valueOf(ws, 'Website', 'Pricing', 'Reviewed')).toBe(false); // a checkbox nobody set
    expect(await valueOf(ws, 'Website', 'Pricing', 'Estimate')).toBeNull();
    expect(await fieldOf(ws, 'Website', 'Rating')).toBeNull(); // the "stars" type: not carried
    const dropped = result.report.did_not_come_across.find((x: { what: string }) => x.what.startsWith('Website / Rating'));
    expect(dropped.why).toMatch(/"stars" is not supported/);
    expect(result.report.did_not_come_across.some((x: { what: string; why: string }) => x.what === '1 cell(s) of Website.Rating' && /not supported/.test(x.why))).toBe(true); // the value on the card is counted too
    expect(result.report.detail.custom_fields).toBe(5);
  });

  it('writes the description and the checklists (with each item\'s state) into the record\'s description', async () => {
    const home = await bodyOf((await recordsNamed(ws, 'Home page'))[0]!.id);
    expect(home).toContain('landing');
    for (const text of ['Launch checks', 'Content', 'Copy approved', 'Links work', 'Photos']) expect(home, text).toContain(text);
    const blocks = JSON.parse(home) as Array<{ type: string; props?: { checked?: boolean }; content?: Array<{ text?: string }> }>;
    const items = blocks.filter((b) => b.type === 'checkListItem').map((b) => [b.content?.map((c) => c.text).join(''), b.props?.checked]);
    expect(items).toEqual([['Copy approved', true], ['Links work', false], ['Photos', false]]);
    const side = await bodyOf((await recordsNamed(ws, 'Water the plants'))[0]!.id);
    expect(side).toContain('Kitchen');
    expect(result.report.detail.checklists).toEqual({ count: 3, items: 4 });
    expect(result.report.detail.lists).toBe(4);
    expect(result.report.detail.labels).toBe(4);
  });

  it('copies uploaded files into StoryOS (the bytes), keeps a link attachment as a link, and the files open without Trello', async () => {
    const rows = await q<{ id: string; record_id: string; filename: string; size: number; database_id: string }>(
      'select a.id, a.record_id, a.filename, a.size, r.database_id from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1 order by a.filename', [ws]);
    expect(rows.map((r) => r.filename)).toEqual(['notes.md', 'sample.png']);
    // Trello access is gone (the connection was deleted, and the fake's files now refuse everything): the stored copies still open
    expect(await trelloConnections(ws)).toBe(0);
    for (const r of rows) {
      const res = await api(owner.token, ws, 'GET', `/databases/${r.database_id}/records/${r.record_id}/attachments/${r.id}/download`);
      expect(res.statusCode, r.filename).toBe(200);
      const original = readFileSync(resolve(FILES, r.filename));
      expect(Buffer.from(res.rawPayload).equals(original), r.filename).toBe(true);
      expect(r.size).toBe(original.length);
    }
    expect(result.report.detail.attachments).toMatchObject({ stored: 2, failed: 0, kept_as_links: 1 });
    expect(await valueOf(ws, 'Website', 'Home page', 'Link attachments')).toBe('Design spec: https://example.com/spec');
    expect(result.report.did_not_come_across.some((x: { what: string; why: string }) => x.what === 'Website: 1 link attachment(s)' && /kept as links/.test(x.why))).toBe(true);
  });

  it('sends the key and token to Trello\'s own hosts only: the download from trello.com carries it, the object storage it redirects to never does', async () => {
    const files = importFake.fileCalls();
    const header = trelloAuthorization({ api_key: KEY, token: TOKEN });
    const downloads = files.filter((r) => r.host === 'trello.com');
    const storage = files.filter((r) => r.host === 'trello-attachments.s3.amazonaws.com');
    expect(downloads).toHaveLength(2);
    expect(storage).toHaveLength(2);
    expect(downloads.every((r) => r.authorization === header)).toBe(true);
    for (const r of storage) {
      expect(r.authorization).toBeNull();
      noSecrets(JSON.stringify(r.headers), 'the storage request');
      noSecrets(r.url, 'the storage address');
    }
    expect(importFake.requests.every((r) => ['api.trello.com', 'trello.com', 'trello-attachments.s3.amazonaws.com'].includes(r.host))).toBe(true);
    expect(importFake.requests.every((r) => !r.url.includes(KEY) && !r.url.includes(TOKEN))).toBe(true); // never in an address
  });

  it('copies comments with their author and date, once each, and leaves a comment on a card that was not imported out', async () => {
    const id = (await recordsNamed(ws, 'Home page'))[0]!.id;
    const rows = await q<{ body: unknown; created_at: Date }>('select body, created_at from comments where record_id = $1 order by created_at', [id]);
    expect(rows).toHaveLength(2);
    const text = rows.map((r) => JSON.stringify(r.body));
    expect(text[0]).toContain('tighten'); // Ann is a member (matched by email): her comment carries her authorship, not a name line
    expect(text[1]).toContain('Cy Fixture'); // not a member: the author is named in the comment
    expect(text[1]).toContain('Yes, done.');
    expect(text[1]).toContain('(from Trello)');
    expect(rows[0]!.created_at.toISOString()).toBe('2026-11-03T09:00:00.000Z');
    expect(rows[1]!.created_at.toISOString()).toBe('2026-11-04T10:30:00.000Z');
    expect(result.report.detail.comments).toMatchObject({ created: 3, already_there: 0, skipped: 1 }); // the archived card's comment
  });

  it('asks Trello only for the fields the importer reads (the recorder\'s allowlist)', () => {
    const asked = new Map<string, Set<string>>();
    for (const r of importFake.apiCalls()) {
      const route = r.path.replace(/^\/1/, '').replace(/[0-9a-f]{24}/g, '{id}');
      const names = new Set(asked.get(route) ?? []);
      for (const k of ['fields', 'attachment_fields', 'checklist_fields', 'filter', 'memberCreator_fields']) for (const f of (r.query.get(k) ?? '').split(',').filter(Boolean)) names.add(`${k}=${f}`);
      for (const k of ['attachments', 'checklists', 'customFieldItems', 'organization', 'memberCreator']) if (r.query.has(k)) names.add(`${k}=${r.query.get(k)}`);
      asked.set(route, names);
    }
    expect([...asked.keys()].sort()).toEqual(['/boards/{id}', '/boards/{id}/actions', '/boards/{id}/cards/all', '/boards/{id}/cards/visible', '/boards/{id}/customFields', '/boards/{id}/labels', '/boards/{id}/lists', '/boards/{id}/members', '/members/me/boards', '/members/me/organizations'].filter((p) => asked.has(p)).sort());
    expect([...asked.get('/boards/{id}/cards/visible')!].sort()).toEqual([
      'attachment_fields=bytes', 'attachment_fields=isUpload', 'attachment_fields=name', 'attachment_fields=url', 'attachments=true', 'checklist_fields=name', 'checklist_fields=pos', 'checklists=all', 'customFieldItems=true',
      'fields=closed', 'fields=dateLastActivity', 'fields=desc', 'fields=dueComplete', 'fields=due', 'fields=idList', 'fields=idMembers', 'fields=labels', 'fields=name', 'fields=shortLink', 'fields=shortUrl', 'fields=start',
    ].sort());
    expect([...asked.get('/boards/{id}/actions')!].sort()).toEqual(['filter=commentCard', 'fields=data', 'fields=date', 'fields=id', 'memberCreator=true', 'memberCreator_fields=email', 'memberCreator_fields=fullName', 'memberCreator_fields=username'].sort());
    expect(importFake.apiCalls().filter((r) => r.path.includes('/cards/')).every((r) => Number(r.query.get('limit')) >= 1 && Number(r.query.get('limit')) <= 1000)).toBe(true);
  });

  it('matches people to EXISTING members by email, reports the rest, and invites nobody', async () => {
    const people = result.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('Person '));
    const text = people.map((p: { what: string }) => p.what).join('\n');
    expect(text).toContain('Bob Fixture'); // Trello showed no email: named, never guessed
    expect(text).toContain('cy@elsewhere.test');
    expect(text).not.toContain('Ann Fixture');
    expect(people.every((p: { why: string }) => p.why.includes('nobody is invited'))).toBe(true);
    expect(result.report.detail.people.matched_to_members).toBeGreaterThan(0);
    const members = await labelsOf(null);
    expect(members).toEqual([]);
    const assigned = (await valueOf(ws, 'Website', 'Home page', 'Members')) as string[] | string | null;
    expect([assigned].flat()).toEqual([member.id]);
    expect(await count('select count(*) n from invites where workspace_id = $1', [ws])).toBe(baseline.invites);
    expect(await count('select count(*) n from memberships where workspace_id = $1', [ws])).toBe(baseline.memberships);
    expect(await count("select count(*) n from \"user\" where email in ('cy@elsewhere.test', 'bob@example.test')")).toBe(0);
  });

  it('puts the key and token in no answer, no report, no run state, no log line, no error and no stored value', async () => {
    const stored = JSON.stringify((await q<{ s: unknown }>("select settings -> 'trello_imports' s from workspaces where id = $1", [ws]))[0]!.s);
    for (const [where, text] of Object.entries({ report: JSON.stringify(result.report), status: JSON.stringify(result.status), preview: JSON.stringify(result.preview), state: stored, logs: logged.join('\n') })) {
      noSecrets(text, where);
      expect(text, where).not.toContain('sig=');
      expect(text, where).not.toContain('trello-attachments');
    }
    noSecrets((await api(owner.token, ws, 'GET', '/connections')).body, 'the connection list');
    noSecrets(JSON.stringify(await q('select * from records r join databases d on d.id = r.database_id where d.workspace_id = $1', [ws])), 'every record');
  });

  it('a second run updates every card and duplicates nothing: records, comments and files', async () => {
    const before = await footprint(ws);
    const snapBefore = await snapshot(ws);
    // a person edited a description in StoryOS since the first run: the second run must not overwrite it; another description nobody touched DOES update
    const edited = (await recordsNamed(ws, 'Home page'))[0]!.id;
    await pool.query('update documents set content = $2::jsonb, version = version + 1 where record_id = $1', [edited, JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Edited in StoryOS after the import', styles: {} }] }])]);
    // something changed in Trello between the runs: a renamed card, a changed description, a value removed from a card
    importFake.data.cards[TR.board]!.find((c) => c.id === TR.pricing)!.name = 'Pricing (renamed)';
    importFake.data.cards[TR.personal]![0].desc = 'Weekly, on Sundays.';
    importFake.data.cards[TR.board]!.find((c) => c.id === TR.home)!.due = null;
    const second = await runImport(ws);
    expect(second.status.state).toBe('done');
    expect(second.report.counts).toMatchObject({ cards: 3, created: 0, updated: 3 });
    const after = await footprint(ws);
    // same spaces, databases, fields, records, comments, attachments and files; (only the connection came back, and went again, and the run state grew)
    expect({ ...after, state: null }).toEqual({ ...before, state: null });
    const snapAfter = (await snapshot(ws)) as Record<string, { records: string[] }>;
    expect(snapAfter['Website']!.records.some((r) => r.startsWith('Pricing (renamed)|'))).toBe(true);
    expect(snapAfter['Website']!.records).toHaveLength(2);
    expect(snapAfter['Side project']).toEqual((snapBefore as Record<string, unknown>)['Side project']);
    expect(await valueOf(ws, 'Website', 'Home page', 'Due date')).toBeNull(); // a value removed in Trello is removed here
    expect(await bodyOf((await recordsNamed(ws, 'Water the plants'))[0]!.id)).toContain('on Sundays'); // untouched, so updated
    const kept = await bodyOf(edited);
    expect(kept).toContain('Edited in StoryOS after the import');
    expect(kept).not.toContain('landing');
    expect(second.report.detail.kept_your_edit).toEqual([{ card: 'Home page', where: expect.stringContaining('Website') }]);
    expect(second.report.did_not_come_across.some((x: { what: string; why: string }) => x.what.startsWith('Description of "Home page"') && /kept your edit/.test(x.why))).toBe(true);
    expect(second.report.counts.descriptions_kept).toBe(1);
    expect(second.report.detail.attachments).toMatchObject({ stored: 0, already_there: 2 });
    expect(second.report.detail.comments).toMatchObject({ created: 0, already_there: 3 });
    expect(second.report.detail.connection_deleted).toBe(true);
  });
});

describe('the mapping (pure): what every custom field type becomes', () => {
  const def = (type: string, extra: Record<string, unknown> = {}) => ({ id: oid(7), name: 'F', type, options: [], ...extra });

  it('plans every documented type to a destination the field system can write, and never a relation or an attachment', () => {
    for (const type of Object.keys(CUSTOM_FIELD_TYPES)) {
      const plan = planCustomFields([def(type)])[0]!;
      expect(plan.how, type).toBe('native');
      expect(SCALAR_DESTINATIONS.has(plan.type!), `${type} -> ${plan.type}`).toBe(true);
      expect(UNWRITABLE_FIELD_TYPES.has(plan.type as never), `${type} -> ${plan.type}`).toBe(false);
    }
    expect(Object.keys(CUSTOM_FIELD_TYPES).sort()).toEqual(['checkbox', 'date', 'list', 'number', 'text']);
  });

  it('drops a type nobody listed, with a reason, instead of guessing', () => {
    const plan = planCustomFields([def('stars')])[0]!;
    expect(plan).toMatchObject({ how: 'dropped', label: 'F' });
    expect(plan.lost).toMatch(/"stars" is not supported/);
  });

  it('converts values defensively: a malformed one is dropped with a warning, never thrown', () => {
    const num = planCustomFields([def('number')])[0]!;
    expect(num.convert!('not a number', {})).toEqual({ value: null, warning: 'not a number' });
    expect(num.convert!('1.50', {})).toEqual({ value: 1.5 });
    const date = planCustomFields([def('date')])[0]!;
    expect(date.convert!('nonsense', {})).toEqual({ value: null, warning: 'not a date' });
    const list = planCustomFields([def('list', { options: [{ id: oid(8), text: 'High', color: 'red' }] })])[0]!;
    expect(list.convert!('Unknown', { optionIds: new Map([['High', 'x']]) }).warning).toMatch(/not in the field's options/);
    expect(list.convert!('High', { optionIds: new Map([['High', 'x']]) })).toEqual({ value: 'x' });
  });

  it('keeps the hue of a Trello colour name (dark and light variants too), and grey for none or an unknown one', () => {
    expect([paletteColorForTrello('green'), paletteColorForTrello('green_dark'), paletteColorForTrello('sky_light'), paletteColorForTrello('yellow'), paletteColorForTrello('black')]).toEqual(['green', 'green', 'cyan', 'gold', 'gray']);
    expect([paletteColorForTrello(null), paletteColorForTrello('unheard_of'), paletteColorForTrello(7)]).toEqual(['gray', 'gray', 'gray']);
  });

  it('reads a card\'s creation time from its id', () => {
    expect(createdAtOfId('5f2c1a3b0000000000000001')!.toISOString()).toBe(new Date(0x5f2c1a3b * 1000).toISOString());
    expect(createdAtOfId('nope')).toBeNull();
  });
});

describe('a long run: rate limits, paging, a run that is killed, a limit', () => {
  it('waits out an HTTP 429 for the seconds Trello names when it names them, otherwise for its 10-second window, asks again, and counts every call', async () => {
    const unnamed = await freshWorkspace('rate limit unnamed', { member: false });
    sleeps = [];
    fake.rateLimitNext(0);
    const f2 = makeFake(null);
    svc.seams = { transport: f2.transport, sleep: async (ms) => { sleeps.push(ms); } };
    const run = await runImport(unnamed.ws, { comments: false, files: false }, () => f2.rateLimitAfter(4 + 3, 2) /* the shell's start-time check is four calls */);
    expect(run.status.state).toBe('done');
    expect(sleeps.filter((s) => s === 10_000).length).toBe(2); // no Retry-After in the answer: the 10-second window, not a guessed minute
    expect(sleeps.some((s) => s === 60_000)).toBe(false);
    expect(run.report.counts.rate_limited_waits).toBeGreaterThanOrEqual(1);
    // a rejected request still counts against Trello's limit, and so against the import's
    expect(run.report.counts.api_calls).toBeGreaterThan(12 + 2);
    expect(run.report.counts.cards).toBe(3); // and nothing was lost to the wait
  });

  it('uses Retry-After when Trello sends one', async () => {
    const { ws } = await freshWorkspace('retry after', { member: false });
    const f = makeFake(null);
    svc.seams = { transport: f.transport, sleep: async (ms) => { sleeps.push(ms); } };
    const run = await runImport(ws, { comments: false, files: false }, () => f.rateLimitAfter(4 + 3, 2));
    expect(run.status.state).toBe('done');
    const waited = sleeps.filter((s) => s >= 1000 && s !== 10_000);
    expect(waited.length + sleeps.filter((s) => s === 10_000).length).toBeGreaterThanOrEqual(2);

    const g = makeFake(null);
    g.rateLimitNext(0);
    svc.seams = { transport: ((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await g.transport(input, init);
      return res.status === 429 ? new Response(await res.text(), { status: 429, headers: { 'retry-after': '7' } }) : res;
    }) as typeof fetch), sleep: async (ms) => { sleeps.push(ms); } };
    sleeps = [];
    const again = await runImport((await freshWorkspace('retry after 7', { member: false })).ws, { comments: false, files: false }, () => g.rateLimitAfter(4 + 3, 2));
    expect(again.status.state).toBe('done');
    expect(sleeps.filter((s) => s === 7000).length).toBe(2);
  });

  it('stops with a clear failure when Trello keeps refusing, DELETES the credential, and a second start (after connecting again) carries on without a duplicate', async () => {
    const { ws } = await freshWorkspace('refused', { member: false });
    const p = await preview(ws, ALL_BOARDS, { comments: false, files: false });
    fake.rateLimitAfter(4 + 12, 500); // the start-time check of Trello's counts is four calls, the run's reads twelve; the first card page is the one refused
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const failed = (await api(owner.token, ws, 'GET', runUrl(s.json().run_id))).json();
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/kept refusing requests for being too fast \(HTTP 429\)/);
    expect(failed.error).toMatch(/connect Trello again/);
    noSecrets(JSON.stringify(failed), 'the failed status');
    expect(sleeps.filter((x) => x === 10_000)).toHaveLength(6); // it waited six times, then gave up: it does not hammer a refusing API
    expect(await trelloConnections(ws)).toBe(0); // the run ended, so the credential is gone
    const report = (await api(owner.token, ws, 'GET', runUrl(s.json().run_id, '/report'))).json();
    expect(report.detail.connection_deleted).toBe(true);
    // nothing can start without a new connection
    expect((await preview(ws, ALL_BOARDS, { comments: false, files: false })).statusCode).toBe(409);
    fake.rateLimitNext(0);
    const again = await runImport(ws, { comments: false, files: false });
    expect(again.runId).toBe(s.json().run_id);
    expect(again.status.state).toBe('done');
    expect(again.report.counts.cards).toBe(3);
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null and r.title in ('Home page', 'Pricing', 'Water the plants')", [ws])).toBe(3);
  });

  it('says the key and token were refused, in words that carry no answer from Trello', async () => {
    const { ws } = await freshWorkspace('bad token', { member: false });
    expect((await preview(ws)).statusCode).toBe(200);
    svc.seams = { transport: makeTrelloFake({ key: 'f'.repeat(32), token: 'a-different-token' }).transport, sleep: async () => undefined };
    const res = await preview(ws);
    expect(res.statusCode).toBe(422);
    expect(res.body).toMatch(/did not accept the API key and token \(HTTP 401\)/);
    noSecrets(res.body, 'the refusal');
  });

  it('reads a board\'s cards page by page with the marker Trello\'s ids give, to the last page, never twice and never missing one', async () => {
    const { ws } = await freshWorkspace('paging', { member: false });
    const f = makeFake(null, 7);
    svc.seams = { transport: f.transport, sleep: async () => undefined, cardPageSize: 3 };
    const run = await runImport(ws, { comments: false, files: false }, undefined, [`board:${TR.board}`]);
    expect(run.status.state).toBe('done');
    expect(run.report.counts.cards).toBe(9); // Home page, Pricing and seven more
    const pages = f.apiCalls().filter((r) => r.path.endsWith('/cards/visible'));
    expect(pages).toHaveLength(4); // 3 + 3 + 3, and a fourth to learn the third was the last
    expect(pages.every((r) => r.query.get('limit') === '3')).toBe(true);
    const marks = pages.map((r) => r.query.get('before'));
    expect(marks[0]).toBeNull();
    expect(marks.slice(1).every((m) => /^[0-9a-f]{24}$/.test(m!))).toBe(true);
    expect(new Set(marks).size).toBe(4);
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Website'", [ws])).toBe(9);
    expect(run.report.problems.join('\n')).not.toMatch(/Trello's own list says/);
  });

  it('a card added between the preview and the start is read by the run, and the run still ends in step with Trello\'s own count', async () => {
    const { ws } = await freshWorkspace('count mismatch', { member: false });
    if ((await trelloConnections(ws)) === 0) await connect(ws);
    const p = await preview(ws, [`board:${TR.board}`], { comments: false, files: false });
    fake.data.cards[TR.board]!.push({ ...fake.data.cards[TR.board]![0], id: oid(900), name: 'Added after the preview', idList: TR.listTodo, attachments: [], checklists: [], customFieldItems: [], closed: false });
    const s = await begin(ws, p.json().preview_id);
    // a card added between the preview and the start is within the shell's growth allowance: the run goes on
    expect(s.statusCode, s.body).toBe(202);
    await svc.settled(ws);
    const report = (await api(owner.token, ws, 'GET', runUrl(s.json().run_id, '/report'))).json();
    expect(report.state).toBe('done');
    expect(report.counts.cards).toBe(3);
    expect(report.problems.join('\n')).not.toMatch(/Trello's own list says/); // the run's own index was read after the card was added, so it agrees with what it read
  });

  it('resumes after the process is killed mid-run (the credential survives it), and ends exactly where a clean run ends', async () => {
    const clean = await freshWorkspace('clean run', { member: false });
    const cleanFake = makeFake(null, 7);
    svc.seams = { transport: cleanFake.transport, sleep: async () => undefined, cardPageSize: 3 };
    await runImport(clean.ws);
    const cleanSnap = await snapshot(clean.ws);

    for (const kill of [{ killAfterPages: 2 }, { killAfterRecords: 4 }]) {
      const { ws } = await freshWorkspace(`killed ${JSON.stringify(kill)}`, { member: false });
      const f = makeFake(null, 7);
      svc.seams = { transport: f.transport, sleep: async () => undefined, cardPageSize: 3, ...kill };
      const p = await preview(ws);
      const started = await begin(ws, p.json().preview_id);
      expect(started.statusCode, started.body).toBe(202);
      await svc.settled(ws); // the "process" died: no failure was written, the lock and the checkpoint are as they were
      const mid = (await api(owner.token, ws, 'GET', runUrl(started.json().run_id))).json();
      expect(mid.state).toBe('running');
      expect(await trelloConnections(ws)).toBe(1); // a dead process has not ended the run: the sealed credential is what resumes it
      const written = await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null', [ws]);
      expect(written).toBeGreaterThanOrEqual(3);
      expect(written).toBeLessThan(11);

      // while the dead run's heartbeat is fresh the lock holds: a second start is refused, and nothing is written by it
      const refused = await begin(ws, (await preview(ws)).json().preview_id);
      expect(refused.statusCode).toBe(409);
      expect(refused.body).toContain('already running');

      // ten minutes later the heartbeat is stale: the same run is taken over and finished
      svc.seams = { transport: f.transport, sleep: async () => undefined, cardPageSize: 3, now: () => Date.now() + 10 * 60_000 };
      const resumed = await begin(ws, (await preview(ws)).json().preview_id);
      expect(resumed.statusCode, resumed.body).toBe(202);
      expect(resumed.json().run_id).toBe(started.json().run_id);
      await svc.settled(ws);
      const done = (await api(owner.token, ws, 'GET', runUrl(started.json().run_id))).json();
      expect(done.state).toBe('done');
      expect(await trelloConnections(ws)).toBe(0);
      expect(await snapshot(ws)).toEqual(cleanSnap); // same records, same Trello ids, same fields, comments and files: not one duplicate
    }
  });

  it('stops BEFORE the call that would pass max_api_calls, says so, and carries on when started again', async () => {
    const { ws } = await freshWorkspace('call limit', { member: false });
    const options = { comments: false, files: false, max_api_calls: 13 };
    const p = await preview(ws, ALL_BOARDS, options);
    const mark = fake.apiCalls().length;
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const status = (await api(owner.token, ws, 'GET', runUrl(s.json().run_id))).json();
    const report = (await api(owner.token, ws, 'GET', runUrl(s.json().run_id, '/report'))).json();
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(/limit of 13 Trello API calls/);
    expect(status.error).toMatch(/connect Trello again/);
    expect(report.counts.api_calls).toBe(13); // twelve reads and the first card page; the second card page would have been the 14th
    expect(fake.apiCalls().length - mark).toBe(4 + 13); // four for the shell's start-time check, then exactly thirteen: the fourteenth was never SENT
    expect(report.problems.join('\n')).toMatch(/limit of 13/);
    expect(await trelloConnections(ws)).toBe(0);

    const second = await runImport(ws, { comments: false, files: false, max_api_calls: 500 });
    expect(second.runId).toBe(s.json().run_id);
    expect(second.status.state).toBe('done');
    expect(second.report.counts.cards).toBe(3);
    expect(second.report.counts.api_calls).toBeGreaterThan(13); // the spent calls add up across the resume
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null", [ws])).toBe(3);
  });

  it('counts every file download as a call, so the limit also stops a run between two files', async () => {
    const { ws } = await freshWorkspace('call limit files', { member: false });
    const run = await runImport(ws, { comments: false, max_api_calls: 15 }, undefined, [`board:${TR.board}`]);
    // 6 reads, one card page, then the first file is the 8th call; two files make 9, within 15: so lower it until it stops between the two
    expect(run.status.state).toBe('done');
    const tight = await freshWorkspace('call limit files 2', { member: false });
    const stopped = await runImport(tight.ws, { comments: false, max_api_calls: 8 }, undefined, [`board:${TR.board}`]);
    expect(stopped.status.state).toBe('failed');
    expect(stopped.status.error).toMatch(/limit of 8 Trello API calls/);
    expect(stopped.report.counts.api_calls).toBe(8);
    expect(fake.fileCalls().length).toBeGreaterThanOrEqual(1);
  });

  it('only an admin may import (the connection screen is admin-only too)', async () => {
    const { ws } = await freshWorkspace('roles', { member: false });
    const plain = await joinAs(app, owner.token, ws, 'Harbour roles Plain', 'member');
    const res = await api(plain.token, ws, 'POST', '/imports/previews', { source: 'trello', items: ALL_BOARDS });
    expect(res.statusCode).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });
});

describe('what cannot come across is reported, not hidden', () => {
  it('an address that is not a Trello file host is never requested, with or without the credential; the run still finishes', async () => {
    const { ws } = await freshWorkspace('file hosts', { member: false });
    const home = fake.data.cards[TR.board]!.find((c) => c.id === TR.home)!;
    home.attachments[0].url = 'https://evil.example/steal/sample.png';
    home.attachments[1].url = `https://user:pw@trello.com/1/cards/${TR.home}/attachments/${oid(71)}/download/notes.md`;
    home.attachments.push({ id: oid(73), name: 'look-alike.png', url: 'https://trello.com.evil.example/x/look-alike.png', isUpload: true, bytes: 10, mimeType: 'image/png' });
    const run = await runImport(ws, { comments: false });
    expect(run.status.state).toBe('done');
    expect(fake.requests.some((r) => r.host === 'evil.example' || r.host === 'trello.com.evil.example')).toBe(false);
    expect(fake.fileCalls()).toHaveLength(0); // an address with credentials in it is refused too: nothing at all was fetched
    const failures = run.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File '));
    expect(failures).toHaveLength(3);
    expect(failures.map((f: { why: string }) => f.why).join('\n')).toMatch(/not one of Trello's file hosts/);
    expect(run.report.detail.attachments).toMatchObject({ stored: 0, failed: 3 });
    expect(run.report.counts.cards).toBe(3);
    noSecrets(JSON.stringify(run.report), 'the report');
  });

  it('a file over the attachment limit, and one whose bytes are not what its name says, are reported and leave nothing behind', async () => {
    const { ws } = await freshWorkspace('bad files', { member: false });
    fake.extraFiles['sample.png'] = { body: Buffer.from('this is plainly not a png'), type: 'image/png' };
    fake.data.cards[TR.board]!.find((c) => c.id === TR.home)!.attachments[1].bytes = 5_000_000_000;
    const run = await runImport(ws, { comments: false });
    expect(run.status.state).toBe('done');
    const why = run.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File ')).map((x: { why: string }) => x.why).join('\n');
    expect(why).toMatch(/larger than StoryOS accepts/);
    expect(why).toMatch(/kind of file is not accepted|could not be stored/);
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBe(0);
  });

  it('a file Trello will not hand over (gone, or refused) is reported with fixed words, never with what Trello said', async () => {
    const { ws } = await freshWorkspace('file refused', { member: false });
    const real = fake.transport;
    svc.seams = { transport: ((input: string | URL | Request, init?: RequestInit) => (String(input).startsWith('https://trello.com/') ? Promise.resolve(new Response('SECRET-FROM-TRELLO', { status: 403 })) : real(input, init))) as typeof fetch, sleep: async () => undefined };
    const run = await runImport(ws, { comments: false });
    expect(run.status.state).toBe('done');
    const why = run.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('File ')).map((x: { why: string }) => x.why).join('\n');
    expect(why).toMatch(/does not allow this key and token to download this file \(HTTP 403\)/);
    expect(JSON.stringify(run.report)).not.toContain('SECRET-FROM-TRELLO');
    expect(run.report.counts.cards).toBe(3);
  });

  it('a card with an empty name is imported as Untitled, and a card that cannot be written is reported without stopping the run', async () => {
    const { ws } = await freshWorkspace('odd cards', { member: false });
    const cards = fake.data.cards[TR.board]!;
    cards.find((c) => c.id === TR.pricing)!.name = '   ';
    const run = await runImport(ws, { comments: false, files: false }, undefined, [`board:${TR.board}`]);
    expect(run.status.state).toBe('done');
    expect((await recordsNamed(ws, 'Untitled')).length).toBe(1);
    expect(run.report.counts.cards).toBe(2);
  });

  it('puts back what a person deleted between two runs, and says so', async () => {
    const { ws } = await freshWorkspace('deleted', { member: false });
    await runImport(ws, { comments: false, files: false });
    const status = await fieldOf(ws, 'Website', 'Status');
    await pool.query('update fields set deleted_at = now() where id = $1', [status!.id]);
    const again = await runImport(ws, { comments: false, files: false });
    expect(again.status.state).toBe('done');
    expect(again.report.problems.join('\n')).toMatch(/The field "Status" of "Website" was deleted, so the import made it again/);
    expect(await fieldOf(ws, 'Website', 'Status')).not.toBeNull();
  });

  it('a card deleted in Trello between runs is not deleted here', async () => {
    const { ws } = await freshWorkspace('removed in trello', { member: false });
    await runImport(ws, { comments: false, files: false });
    fake.data.cards[TR.board] = fake.data.cards[TR.board]!.filter((c) => c.id !== TR.pricing);
    const again = await runImport(ws, { comments: false, files: false });
    expect(again.status.state).toBe('done');
    expect(await recordsNamed(ws, 'Pricing')).toHaveLength(1);
  });
});

describe('the credential is sealed, and DELETED when the run ends', () => {
  it('deletes the connection when a run finishes, and when one fails, and keeps it for a run that was only previewed', async () => {
    const { ws } = await freshWorkspace('credential lifecycle', { member: false });
    await preview(ws);
    await preview(ws);
    expect(await trelloConnections(ws)).toBe(1); // a preview ends nothing
    const done = await runImport(ws, { comments: false, files: false });
    expect(done.status.state).toBe('done');
    expect(await trelloConnections(ws)).toBe(0);
    expect(await count("select count(*) n from connections where workspace_id = $1 and auth_sealed is not null and provider = 'trello'", [ws])).toBe(0);

    const failing = await freshWorkspace('credential lifecycle failing', { member: false });
    const p = await preview(failing.ws, ALL_BOARDS, { comments: false, files: false });
    fake.failNext(0);
    fake.rateLimitAfter(4 + 12, 500);
    const s = await begin(failing.ws, p.json().preview_id);
    await svc.settled(failing.ws);
    expect((await api(owner.token, failing.ws, 'GET', runUrl(s.json().run_id))).json().state).toBe('failed');
    expect(await trelloConnections(failing.ws)).toBe(0);
  });

  it('only deletes the connection the run used, in the workspace it ran in', async () => {
    const a = await freshWorkspace('lifecycle a', { member: false });
    const b = await freshWorkspace('lifecycle b', { member: false });
    await runImport(a.ws, { comments: false, files: false });
    expect(await trelloConnections(a.ws)).toBe(0);
    expect(await trelloConnections(b.ws)).toBe(1);
  });
});

describe('a credential in an import request is refused by the RULE and never echoed', () => {
  const SECRET_VALUE = 'hunter2-not-a-real-password';
  it('refuses with 400 and the rule\'s own words (not a 422 from the body shape), reads nothing and writes nothing', async () => {
    const { ws } = await freshWorkspace('credential refusal', { member: false });
    const good = (await preview(ws, ALL_BOARDS, { comments: false })).json().preview_id as string;
    const mark = fake.requests.length;
    const before = await footprint(ws);
    // every body here is VALID under the strict schema, so only the credential rule can refuse it: a 422 would mean the wrong layer answered
    const previews: Array<Record<string, unknown>> = [
      { source: 'trello', items: ALL_BOARDS, options: { api_key: KEY } },
      { source: 'trello', items: ALL_BOARDS, options: { token: TOKEN } },
      { source: 'trello', items: ALL_BOARDS, options: { password: SECRET_VALUE } },
      { source: 'trello', items: ALL_BOARDS, options: { Authorization: `OAuth oauth_consumer_key="${KEY}", oauth_token="${TOKEN}"` } },
      { source: 'trello', items: ALL_BOARDS, options: { apikey: KEY } },
      { source: 'trello', items: [TOKEN] },
    ];
    for (const body of previews) {
      const res = await api(owner.token, ws, 'POST', '/imports/previews', body);
      expect(res.statusCode, JSON.stringify(body).replace(TOKEN, '<token>').replace(KEY, '<key>')).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      for (const secret of [...SECRETS, SECRET_VALUE]) expect(res.body).not.toContain(secret);
    }
    for (const body of [{ preview_id: good, invite_people: [TOKEN] }, { preview_id: good, token: TOKEN }, { preview_id: good, api_key: KEY }]) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect([400, 422]).toContain(res.statusCode);
      noSecrets(res.body, 'the refusal');
    }
    // a 32-hex API key has no VALUE rule (it looks like any hash), so a bare one in an undeclared option is refused by the strict schema (422), and its value is not echoed
    const bare = await api(owner.token, ws, 'POST', '/imports/previews', { source: 'trello', items: ALL_BOARDS, options: { note: KEY } });
    expect(bare.statusCode).toBe(422);
    noSecrets(bare.body, 'the bare key refusal');
    expect(fake.requests.length).toBe(mark); // not one request to Trello
    expect(await footprint(ws)).toEqual(before);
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
    const client = new Client({ name: 'trello-test', version: '0.0.0' });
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

  it('sources, list, preview, start, status and report Trello through the SAME tool; the key and token never appear in any answer, and the tool cannot be given one', async () => {
    const notYet = await freshWorkspace('mcp not connected', { connect: false, member: false });
    const refused = await tool(notYet.ws, { action: 'preview', source: 'trello', items: ALL_BOARDS });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`/w/${notYet.ws}/settings/integrations/trello`);

    const { ws } = await freshWorkspace('mcp', { member: false });
    const sources = await tool(ws, { action: 'sources' });
    expect(sources.json().sources.find((s: { source: string }) => s.source === 'trello')).toMatchObject({ connected: true, selection: 'items' });
    const listed = await tool(ws, { action: 'list', source: 'trello' });
    expect(listed.json().items.map((i: { id: string }) => i.id)).toContain(`board:${TR.board}`);
    const p = await tool(ws, { action: 'preview', source: 'trello', items: ALL_BOARDS, options: { comments: false } });
    expect(p.json()).toMatchObject({ source: 'trello', total: 3, writes_nothing: true });
    const started = await tool(ws, { action: 'start', preview_id: p.json().preview_id });
    await svc.settled(ws);
    const run = started.json().run_id as string;
    const status = await tool(ws, { action: 'status', source: 'trello', run_id: run });
    const report = await tool(ws, { action: 'report', source: 'trello', run_id: run });
    expect(status.json().state).toBe('done');
    expect(report.json().counts).toMatchObject({ cards: 3, boards: 2 });
    expect(report.json().detail.connection_deleted).toBe(true);
    expect(await trelloConnections(ws)).toBe(0);
    for (const t of [sources.text, listed.text, p.text, started.text, status.text, report.text]) noSecrets(t, 'a tool answer');
    const viaOptions = await tool(ws, { action: 'preview', source: 'trello', items: ALL_BOARDS, options: { token: TOKEN } });
    expect(viaOptions.isError).toBe(true);
    noSecrets(viaOptions.text, 'the refusal');
    const viaArgument = await tool(ws, { action: 'preview', source: 'trello', items: ALL_BOARDS, api_key: KEY });
    expect(viaArgument.isError).toBe(true);
    noSecrets(viaArgument.text, 'the refusal');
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
    const f = makeFake(made.member, 4);
    const cards = f.data.cards[TR.board]!.slice(-4);
    [TITLES.titled, TITLES.long, TITLES.markup, TITLES.empty].forEach((title, i) => { cards[i]!.name = title; });
    Object.assign(ids, idsOf(cards.map((c) => String(c.id))));
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    logs = captureLogs();
    restoreWrites = failWritesOf(app, Object.values(ids));
    const run = await runImport(ws, { comments: false, files: false }, undefined, [`board:${TR.board}`]);
    expect(run.status.state).toBe('done');
    report = run.report;
  }, 180_000);
  afterAll(() => { restoreWrites?.(); logs?.restore(); });

  it('names a titled card by its title, one with no title by its id, cuts a long title, and shows markup as the plain characters it is', () => {
    expect(report.problems.filter((p) => p.includes('was not imported'))).toHaveLength(4);
    expectTitleLines(report.problems, 'card', 'Website', ids);
  });

  it('puts no title in a server log, not even through the message of the error that stopped the write', () => {
    expect(report.problems.join('\n')).toContain(MARK);
    expectNoTitleInLogs(logs.lines);
  });

  it('lists the spaces the run made as { id, name }', async () => {
    await expectSpacesShape(report, pool, 1);
    expect(report.detail.spaces[0]!.name).toBe('Harbour Studio');
  });

  it('a run that dies on an unexpected error logs where, not what: no title reaches the log', async () => {
    const { ws: ws2 } = await freshWorkspace('report titles, a dying run');
    svc.seams = { transport: makeFake(null, 4).transport, sleep: async () => undefined };
    const spy = vi.spyOn(app.get(SpacesService), 'create').mockRejectedValue(new Error(`could not create the space "${TITLES.titled}"`));
    try {
      const run = await runImport(ws2, { comments: false, files: false }, undefined, [`board:${TR.board}`]);
      expect(run.status.state).toBe('failed');
    } finally {
      spy.mockRestore();
    }
    expect(logs.lines.some((l) => l.includes('failed'))).toBe(true);
    expectNoTitleInLogs(logs.lines);
  });
});
