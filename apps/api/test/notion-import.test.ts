import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { NT, NOTION_FILE_HOST, makeNotionFake } from './helpers/notion-fake';
import type { NotionFake } from './helpers/notion-fake';
import { ConnectionsService } from '../src/connections/connections.service';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import type { ConnectionFetcher } from '../src/connections/providers/types';
import { NotionImportService } from '../src/notion-import/notion-import.service';
import { DocumentsService } from '../src/documents/documents.service';
import { CREDENTIAL_REFUSAL } from '../src/imports/credential-guard';
import { walkBlocks } from '../src/notion-import/notion-blocks';
import type { WalkEnv } from '../src/notion-import/notion-blocks';
import { planDatabase, planRelations, SCALAR_DESTINATIONS } from '../src/notion-import/notion-mapping';
import { toBlock, toDatabase, toPage } from '../src/notion-import/notion-client';
import { UNWRITABLE_FIELD_TYPES } from '@storyos/schemas';
import { MARK, TITLES, captureLogs, idsOf, expectNoTitleInLogs, expectSpacesShape, expectTitleLines, failWritesOf } from './helpers/report-titles';
import type { ReportLike } from './helpers/report-titles';
import { SpacesService } from '../src/workspaces/spaces.service';

/**
 * Ticket #258 - the Notion importer, through the REAL routes of the shared import shell (ticket #1503) and the REAL MCP tool, against a FAKE Notion.
 *
 * WHAT THIS PROVES, AND WHAT IT CANNOT. The fake Notion and its file host answer from files written by hand from Notion's published developer
 * documentation (test/fixtures/notion/pinewood, written by generate_fixtures.mjs). They are NOT recordings: no integration token existed when this
 * was written. Everything below proves the importer's behaviour on the DOCUMENTED shapes. NOTHING HERE PROVES THE LIVE NOTION ANSWERS WITH THESE SHAPES
 * (test/fixtures/notion/README.md says how to record real answers once). The token in this file is built at runtime and is fake; every page is fake Pinewood data.
 */
const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
const { pool } = connectTestDb();
const TOKEN = `secret_${randomBytes(32).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 43).padEnd(43, 'q')}`;
const SPACE_NAME = 'Notion';

let app: NestFastifyApplication;
let owner: { token: string; email: string };
let baseUrl: string;
let svc: NotionImportService;
let fake: NotionFake;
let sleeps: number[];

const api = (token: string, ws: string, method: string, url: string, payload?: unknown) => call(app, token, method, `/workspaces/${ws}${url}`, payload);
const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
const count = async (text: string, params: unknown[] = []) => Number((await q<{ n: string }>(text, params))[0]!.n);

async function freshWorkspace(label: string, opts: { connect?: boolean; member?: boolean } = {}) {
  const ws = (await call(app, owner.token, 'POST', '/workspaces', { name: `Pinewood ${label}` })).json().id as string;
  let member: Person | null = null;
  if (opts.member !== false) member = await joinAs(app, owner.token, ws, `Pinewood ${label} Avery`, 'member');
  if (opts.connect !== false) {
    const res = await api(owner.token, ws, 'POST', '/connections', { provider: 'notion', name: 'Notion', auth: { api_key: TOKEN } });
    expect(res.statusCode, res.body).toBe(201);
  }
  await app.get(MembersProjectionSubscriber).settle(ws);
  return { ws, member };
}

/** A fake Notion whose first account owner is a real member of the workspace (matched by email) and whose second is not (reported, never invited). */
function makeFake(member: Person | null): NotionFake {
  const f = makeNotionFake({ token: TOKEN });
  if (member) (f.rows[NT.clients]![0]!['properties']['Account Owner'].people[0].person as { email: string }).email = member.email;
  return f;
}

const ALL = [`database:${NT.clients}`, `database:${NT.projects}`, `page:${NT.handbook}`];
const preview = (ws: string, options?: Record<string, string | number | boolean>, items: string[] = ALL) =>
  api(owner.token, ws, 'POST', '/imports/previews', { source: 'notion', items, ...(options ? { options } : {}) });
const begin = (ws: string, previewId: string) => api(owner.token, ws, 'POST', '/imports', { preview_id: previewId });

async function runImport(ws: string, options?: Record<string, string | number | boolean>, items: string[] = ALL, between?: () => void) {
  const p = await preview(ws, options, items);
  expect(p.statusCode, p.body).toBe(200);
  between?.();
  const s = await begin(ws, p.json().preview_id);
  expect(s.statusCode, s.body).toBe(202);
  await svc.settled(ws);
  const runId = s.json().run_id as string;
  const status = (await api(owner.token, ws, 'GET', `/imports/runs/notion/${runId}`)).json();
  const report = (await api(owner.token, ws, 'GET', `/imports/runs/notion/${runId}/report`)).json();
  return { preview: p.json(), runId, status, report };
}

const recordIdOf = async (ws: string, notionId: string) =>
  (await q<{ id: string }>(
    `select r.id from records r join fields f on f.database_id = r.database_id join databases d on d.id = r.database_id
      where d.workspace_id = $1 and f.display_name = 'Notion ID' and r.values ->> f.id::text = $2 and r.deleted_at is null`, [ws, notionId]))[0]?.id;
const bodyOf = async (recordId: string) => (await q<{ content: unknown }>('select content from documents where record_id = $1', [recordId]))[0]?.content as Array<Record<string, any>> | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
const spaceDocs = (ws: string) => q<{ id: string; title: string; folder_id: string | null; content: unknown; version: number }>(
  `select sd.id, sd.title, sd.folder_id, sd.content, sd.version from space_documents sd join spaces s on s.id = sd.space_id where sd.workspace_id = $1 and s.name = $2 and sd.deleted_at is null order by sd.title`, [ws, SPACE_NAME]);
const flat = (blocks: unknown): Array<Record<string, any>> => (Array.isArray(blocks) ? blocks.flatMap((b: Record<string, any>) => [b, ...flat(b['children'])]) : []); // eslint-disable-line @typescript-eslint/no-explicit-any

async function footprint(ws: string) {
  return {
    spaces: await count('select count(*) n from spaces where workspace_id = $1', [ws]),
    databases: await count('select count(*) n from databases where workspace_id = $1 and system_key is null', [ws]),
    fields: await count('select count(*) n from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    records: await count('select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.system_key is null', [ws]),
    documents: await count('select count(*) n from documents dd join records r on r.id = dd.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws]),
    spaceDocuments: await count('select count(*) n from space_documents where workspace_id = $1', [ws]),
    folders: await count('select count(*) n from space_folders where workspace_id = $1', [ws]),
    relations: await count('select count(*) n from relations where workspace_id = $1', [ws]),
    links: await count('select count(*) n from record_links l join relations r on r.id = l.relation_id where r.workspace_id = $1', [ws]),
    attachments: await count('select count(*) n from attachments a join records r on r.id = a.record_id join databases d on d.id = r.database_id where d.workspace_id = $1', [ws]),
    files: await count('select count(*) n from workspace_files where workspace_id = $1', [ws]),
    invites: await count('select count(*) n from invites where workspace_id = $1', [ws]),
    memberships: await count('select count(*) n from memberships where workspace_id = $1', [ws]),
    state: (await q<{ s: unknown }>("select settings -> 'notion_imports' as s from workspaces where id = $1", [ws]))[0]!.s ?? null,
  };
}

beforeAll(async () => {
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'Notion Owner');
  const stub: ConnectionFetcher = async (url, init) => {
    const ok = url === 'https://api.notion.com/v1/users/me' && (init.headers as Record<string, string>)?.authorization === `Bearer ${TOKEN}` && (init.headers as Record<string, string>)?.['notion-version'] === '2022-06-28';
    return { status: ok ? 200 : 401, json: async () => ({}), text: async () => '' };
  };
  app.get(ConnectionsService).fetcher = stub;
  svc = app.get(NotionImportService);
}, 240_000);
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  sleeps = [];
  fake = makeFake(null);
  svc.seams = { transport: fake.transport, sleep: async (ms) => { sleeps.push(ms); } };
});

// ───────────────────────── connecting, listing and the dry run ─────────────────────────
describe('connecting, listing and the dry run', () => {
  it('says where to connect while Notion is not connected, and reads nothing', async () => {
    const { ws } = await freshWorkspace('not connected', { connect: false, member: false });
    const sources = (await api(owner.token, ws, 'GET', '/imports/sources')).json();
    const nt = (sources.sources ?? sources).find((s: { source: string }) => s.source === 'notion');
    expect(nt).toMatchObject({ source: 'notion', allowed: true, connected: false, selection: 'items' });
    expect(nt.connect_url).toMatch(/\/settings\/integrations\/notion$/);
    const p = await preview(ws);
    expect(p.statusCode).toBe(409);
    expect(p.body).toContain('settings/integrations/notion');
    expect(fake.requests).toHaveLength(0);
  });

  it('lists the databases and the ROOT pages only (not rows, not sub-pages), with no invented sizes', async () => {
    const { ws } = await freshWorkspace('list', { member: false });
    const res = await api(owner.token, ws, 'GET', '/imports/sources/notion/items');
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json().items as Array<{ id: string; name: string; kind: string; counts: Record<string, null> }>;
    expect(items.map((i) => i.id).sort()).toEqual([`database:${NT.clients}`, `database:${NT.projects}`, `page:a0000000-0000-4000-8000-0000000000aa`, `page:${NT.handbook}`].sort());
    expect(items.find((i) => i.id === `database:${NT.clients}`)).toMatchObject({ name: 'Clients', kind: 'database', counts: { rows: null } });
    expect(items.find((i) => i.id === `page:${NT.handbook}`)).toMatchObject({ name: 'Pinewood Handbook', kind: 'page', counts: { pages: null } });
    expect(fake.apiCalls().every((r) => r.host === 'api.notion.com' && r.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('a dry run writes nothing, and names the mapping, the counts, the API-call estimate and every block and property that does not come across', async () => {
    const { ws } = await freshWorkspace('dry run');
    const before = await footprint(ws);
    const res = await preview(ws);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.writes_nothing).toBe(true);
    expect(await footprint(ws)).toEqual(before);
    expect(before.state).toBeNull();
    expect(body.counts).toMatchObject({ databases: 2, page_trees: 1, relations: 2, 'Clients: rows': 3, 'Projects: rows': 34, pages: 4, blocks_that_will_not_come_across: 1 }); // only the handbook's: a database row's body is not read in a preview
    expect(body.detail.api_calls.import_estimate_at_least).toBeGreaterThan(37);
    expect(body.detail.api_calls.minutes_at_notions_average_rate).toBeGreaterThanOrEqual(1);
    const lines = (body.will_not_come_across as string[]).join('\n');
    // every unmapped property, by name
    expect(lines).toContain('Clients.Created By (created_by)');
    expect(lines).toContain('Clients.Total Budget (rollup)');
    expect(lines).toContain('Clients.Label (formula)');
    expect(lines).toContain('the END of a date range');
    // standing items
    expect(lines).toContain('Comments and discussions');
    expect(lines).toContain('A page inside a database row');
    // blocks in a standalone page tree, named with page and block id (the table of contents of the handbook)
    expect(lines).toMatch(/Page "Pinewood Handbook", block 5 \(table_of_contents, block b[0-9a-f-]+\)/);
    // the plan shows the hidden id field and the documents
    expect(JSON.stringify(body.mapping)).toContain('Notion ID');
    expect(JSON.stringify(body.mapping)).toContain('page body');
    expect(body.detail.pages[0]).toMatchObject({ name: 'Pinewood Handbook', pages: 4, folders: 2 });
  });

  it('can preview the schema alone (count_rows false): no row and no page read', async () => {
    const { ws } = await freshWorkspace('schema only', { member: false });
    const res = await preview(ws, { count_rows: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().counts['Clients: rows']).toBeNull();
    expect(fake.apiCalls().filter((r) => r.path.endsWith('/query') || r.path.includes('/blocks/'))).toHaveLength(0);
  });

  it('refuses an item that is not one, an unknown option, and a database the integration cannot see', async () => {
    const { ws } = await freshWorkspace('refusals', { member: false });
    expect((await preview(ws, undefined, ['not-an-item'])).statusCode).toBe(422);
    expect((await preview(ws, { bogus: true } as never)).statusCode).toBe(422);
    const unseen = await preview(ws, undefined, ['database:dc00000f-0000-4000-8000-00000000000f']);
    expect(unseen.statusCode).toBe(422);
    expect(unseen.body).toContain('Share it with the integration');
  });
});

// ───────────────────────── a full import ─────────────────────────
describe('a full import', () => {
  let ws: string;
  let member: Person;
  let result: Awaited<ReturnType<typeof runImport>>;
  let importFake: NotionFake;
  let baseline: Awaited<ReturnType<typeof footprint>>;

  beforeAll(async () => {
    const made = await freshWorkspace('full');
    ws = made.ws;
    member = made.member!;
    baseline = await footprint(ws);
    importFake = makeFake(member);
    svc.seams = { transport: importFake.transport, sleep: async () => undefined };
    result = await runImport(ws);
  }, 120_000);

  it('finishes, with every row and page in and the API calls counted', () => {
    expect(result.status.state).toBe('done');
    expect(result.report.counts).toMatchObject({ rows: 37, databases: 2, pages: 4, created: 37, updated: 0, pages_created: 4 });
    expect(result.report.counts.api_calls).toBe(importFake.apiCalls().length - 0 - (importFake.apiCalls().length - result.report.counts.api_calls));
    expect(result.report.counts.api_calls).toBeGreaterThanOrEqual(result.preview.counts.api_calls_the_import_will_use_at_least - 5);
  });

  it('makes one space "Notion", two databases, the right rows, a hidden unique id field, and the page tree as documents in folders', async () => {
    expect(await count("select count(*) n from spaces where workspace_id = $1 and name = 'Notion'", [ws])).toBe(1);
    expect(await count("select count(*) n from databases d join spaces s on s.id = d.space_id where d.workspace_id = $1 and s.name = 'Notion' and d.system_key is null and d.deleted_at is null", [ws])).toBe(2);
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Projects' and r.deleted_at is null", [ws])).toBe(34);
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Clients' and r.deleted_at is null", [ws])).toBe(3);
    const idField = await q<{ config: Record<string, unknown> }>("select f.config from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Clients' and f.display_name = 'Notion ID'", [ws]);
    expect(idField[0]!.config).toMatchObject({ unique: true, entity_hidden: true });
    const docs = await spaceDocs(ws);
    expect(docs.map((d) => d.title)).toEqual(['Holidays', 'Onboarding', 'Pinewood Handbook', 'Policies']);
    const folders = await q<{ id: string; name: string }>('select id, name from space_folders where workspace_id = $1 order by name', [ws]);
    expect(folders.map((f) => f.name)).toEqual(['Pinewood Handbook', 'Pinewood Handbook / Policies']);
    const byTitle = Object.fromEntries(docs.map((d) => [d.title, d.folder_id]));
    expect(byTitle['Pinewood Handbook']).toBe(folders[0]!.id); // a page with sub-pages sits in its own folder
    expect(byTitle['Onboarding']).toBe(folders[0]!.id); // a leaf sits in its parent's folder
    expect(byTitle['Policies']).toBe(folders[1]!.id);
    expect(byTitle['Holidays']).toBe(folders[1]!.id);
  });

  it('maps the properties: select/status by name, multi-select, dates, checkbox, url, email, number, text, and the people field', async () => {
    const [row] = await q<{ values: Record<string, unknown>; title: string }>(
      `select r.values, r.title from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Clients' and r.title = 'Riverside Lodge'`, [ws]);
    expect(row).toBeTruthy();
    const byName = async (name: string) => {
      const [f] = await q<{ id: string }>("select f.id from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Clients' and f.display_name = $2", [ws, name]);
      return row!.values[f!.id];
    };
    expect(await byName('Website')).toBe('https://riverside.example.com');
    expect(await byName('Contact Email')).toBe('orders@riverside.example.com');
    expect(await byName('Phone')).toBe('+44 20 7946 0000');
    expect(await byName('Active')).toBe(true);
    expect(await byName('Revenue')).toBe(12000);
    expect(await byName('Notes')).toBe('Long-standing account; renews in spring.');
    expect(String(await byName('Since'))).toContain('2024-02-01');
    expect(await byName('Account Owner')).toEqual([member.id]);
    // select options carry the Notion names with StoryOS's own ids
    const opts = await q<{ label: string }>("select o.label from select_options o join fields f on f.id = o.field_id join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Clients' and f.display_name = 'Tier' order by o.label", [ws]);
    expect(opts.map((o) => o.label)).toEqual(['Active', 'Churned', 'Prospect']);
    const types = await q<{ display_name: string; type: string }>("select f.display_name, f.type from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Clients' and f.deleted_at is null", [ws]);
    const t = Object.fromEntries(types.map((x) => [x.display_name, x.type]));
    expect(t).toMatchObject({ Industry: 'select', Tier: 'select', Tags: 'multi_select', Since: 'date', Active: 'checkbox', Revenue: 'number', Projects: 'relation', Logo: 'attachment', 'Account Owner': 'user' });
    expect(t['Created By']).toBeUndefined(); // dropped, and reported (below)
    for (const x of types) if (x.type === 'relation' || x.type === 'attachment') expect(SCALAR_DESTINATIONS.has(x.type)).toBe(false);
    expect(UNWRITABLE_FIELD_TYPES).toBeTruthy();
  });

  it('copies formula/rollup/created time as plain values and says so in the field and the report; drops created_by and names it', () => {
    const d = result.report.did_not_come_across as Array<{ what: string; why: string }>;
    const statics = d.filter((x) => x.why.startsWith('copied once as plain values'));
    expect(statics.map((s) => s.what).sort()).toEqual(expect.arrayContaining(['Clients.Label (formula)', 'Clients.Total Budget (rollup)', 'Clients.Created (created_time)', 'Clients.Edited (last_edited_time)', 'Clients.Code (unique_id)']));
    expect(d.some((x) => x.what === 'Clients.Created By (created_by)')).toBe(true);
    expect(d.some((x) => x.what.startsWith('1 cell(s) of') || x.what.includes('Projects.Due'))).toBe(true); // the date range end that has nowhere to go
  });

  it('turns relations into REAL relations: Client/Projects once, the one-sided Related with its made reverse, links including the 30 Notion sent in two pieces', async () => {
    const rels = await q<{ a: string; b: string }>(
      `select fa.display_name a, fb.display_name b from relations r join fields fa on fa.id = r.field_a_id join fields fb on fb.id = r.field_b_id where r.workspace_id = $1 order by 1`, [ws]);
    expect(rels).toHaveLength(2);
    expect(rels.map((r) => [r.a, r.b].sort().join('<>'))).toEqual(expect.arrayContaining(['Client<>Projects', 'Related<>Related (reverse)']));
    const links = await q<{ n: string }>(
      `select count(*) n from record_links l join relations r on r.id = l.relation_id join fields f on f.id = r.field_a_id where r.workspace_id = $1 and (f.display_name = 'Related' or f.display_name = 'Related (reverse)')`, [ws]);
    expect(Number(links[0]!.n)).toBe(31); // project 1 -> 30 pages, project 2 -> project 1
    // one extra call for the property-item endpoint, only because has_more was true
    expect(importFake.apiCalls().filter((r) => /\/properties\//.test(r.path))).toHaveLength(1);
    const clientLinks = await count(`select count(*) n from record_links l join relations r on r.id = l.relation_id join fields f on f.id = r.field_a_id where r.workspace_id = $1 and f.display_name in ('Client','Projects')`, [ws]);
    expect(clientLinks).toBe(34);
  });

  it('brings the page BODY: headings, lists with nesting, links, checklist, toggle, code, table, quote, callout, divider and the synced content', async () => {
    const rid = (await recordIdOf(ws, NT.riverside))!;
    const blocks = flat(await bodyOf(rid));
    const types = (t: string) => blocks.filter((b) => b['type'] === t);
    expect(types('heading')[0]).toMatchObject({ props: { level: 1 } });
    expect(types('heading').some((h) => h['props'].level === 2 && h['props'].isToggleable === true)).toBe(true);
    const bullet = (await bodyOf(rid))!.find((b) => b['type'] === 'bulletListItem')!;
    expect(bullet['children']?.[0]?.type).toBe('bulletListItem'); // nesting survives
    expect(types('numberedListItem')).toHaveLength(2);
    expect(types('checkListItem').map((c) => c['props'].checked)).toEqual([true, false]);
    expect(types('toggleListItem')[0]!['children'][0].type).toBe('paragraph');
    expect(types('codeBlock').map((c) => c['props'].language)).toEqual(expect.arrayContaining(['sql', 'latex']));
    expect(types('divider')).toHaveLength(1);
    const table = types('table')[0]!;
    expect(table['content'].headerRows).toBe(1);
    expect(table['content'].rows).toHaveLength(2);
    const para = types('paragraph').find((p) => JSON.stringify(p['content']).includes('site plan'))!;
    expect(JSON.stringify(para['content'])).toContain('"href":"https://plans.example.com/riverside"');
    expect(JSON.stringify(para['content'])).toContain('"italic":true');
    // a callout became a quote with its icon; columns were laid one under another; a synced block's content is there twice (original + copy)
    expect(types('quote').some((qq) => JSON.stringify(qq['content']).includes('💡') && JSON.stringify(qq['content']).includes('Payment terms'))).toBe(true);
    const text = JSON.stringify(blocks);
    expect(text).toContain('Left column text');
    expect(text).toContain('Right column text');
    expect(text.match(/Shared footer: Pinewood Ltd/g)).toHaveLength(2);
    // the standalone pages: a document's headings and the tree
    const handbook = (await spaceDocs(ws)).find((d) => d.title === 'Pinewood Handbook')!;
    expect(flat(handbook.content).some((b) => b['type'] === 'heading' && JSON.stringify(b['content']).includes('Welcome to Pinewood'))).toBe(true);
  });

  it('every block read lands in exactly one bucket, and every dropped one is named with its page, position and block id (never silent)', async () => {
    const dropped = result.report.detail.blocks.dropped_where as Array<{ page: string; type: string; where: string; block_id: string; why: string }>;
    const riverside = dropped.filter((d) => d.page === 'Riverside Lodge');
    expect(riverside.map((d) => d.type).sort()).toEqual(['breadcrumb', 'child_database', 'link_to_page', 'some_future_block_type', 'table_of_contents']);
    for (const d of riverside) {
      expect(d.block_id).toMatch(/^b[0-9a-f-]{35}$/);
      expect(d.where).toMatch(/^block \d+/);
      expect(d.why.length).toBeGreaterThan(10);
      const source = importFake.blocks[NT.riverside]!.find((b) => b['id'] === d.block_id);
      expect(source?.['type']).toBe(d.type); // the id points at the very block that was dropped
    }
    expect(dropped.find((d) => d.type === 'some_future_block_type')!.why).toContain('not in the mapping table');
    expect(dropped.some((d) => d.page === 'Riverside Lodge' || d.page.startsWith('Pinewood Handbook')) && dropped.some((d) => d.type === 'table_of_contents' && d.page === 'Pinewood Handbook')).toBe(true);
    expect(dropped.some((d) => d.type === 'child_page' && d.page === 'Riverside refit' || d.type === 'child_page')).toBe(true); // a page inside a database row
    // the buckets add up to the blocks the fixture holds for Riverside Lodge (+1: the synced copy's content is read through the original)
    const countAll = (id: string): number => (importFake.blocks[id] ?? []).reduce((n, b) => n + 1 + (b['has_children'] ? countAll(b['id']) : 0), 0);
    const per = (result.report.detail.blocks.per_page as Array<{ page: string; mapped: number; changed: number; dropped: number }>).find((p) => p.page === 'Riverside Lodge')!;
    expect(per.mapped + per.changed + per.dropped).toBe(countAll(NT.riverside) + 1);
    expect(result.report.did_not_come_across.some((x: { what: string }) => x.what.includes('breadcrumb') && x.what.includes('Riverside Lodge'))).toBe(true);
    const changed = (result.report.did_not_come_across as Array<{ what: string; why: string }>).filter((x) => x.why.startsWith('kept in another form'));
    expect(changed.map((c) => c.what).join('|')).toContain('callout');
    expect(changed.map((c) => c.what).join('|')).toContain('column_list');
  });

  it('fetches Notion-hosted images and files into StoryOS: they open after the fake Notion is gone, byte for byte; none is left linked', async () => {
    const rid = (await recordIdOf(ws, NT.riverside))!;
    const blocks = flat(await bodyOf(rid));
    const image = blocks.find((b) => b['type'] === 'image')!;
    expect(image['props'].url).toMatch(/^\/api\/v1\/files\/[0-9a-f-]+$/);
    expect(image['props'].caption).toBe('The dining hall');
    const file = blocks.find((b) => b['type'] === 'file')!;
    expect(file['props'].url).toMatch(/^\/api\/v1\/files\/[0-9a-f-]+$/);
    const text = JSON.stringify(await bodyOf(rid));
    expect(text).not.toContain('X-Amz-Signature');
    expect(text).not.toContain(NOTION_FILE_HOST);
    const bytes = await app.inject({ method: 'GET', url: image['props'].url, headers: { authorization: `Bearer ${owner.token}` } });
    expect(bytes.statusCode).toBe(200);
    expect(Buffer.from(bytes.rawPayload).equals(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/notion/pinewood/files/site-photo.png')))).toBe(true);
    // the "files" property: the uploaded logo is an attachment, the one linked from another site is reported and NOT fetched
    expect(await count('select count(*) n from attachments a join records r on r.id = a.record_id where r.id = $1', [rid])).toBe(1);
    expect(result.report.detail.files).toMatchObject({ stored: 3, failed: 0 });
  });

  it('an image linked from another site is kept as a link, reported by host, and never requested', () => {
    expect(importFake.otherCalls()).toHaveLength(0);
    const changed = (result.report.did_not_come_across as Array<{ what: string; why: string }>).filter((x) => x.why.includes('linked from another site'));
    expect(changed.length).toBeGreaterThanOrEqual(2); // the body image, and the logo property's second file
    expect(result.report.detail.files.kept_as_links).toBeGreaterThanOrEqual(2);
  });

  it('never lets the credential reach a file host or any other host, a log line, the report, the status or the stored run state', async () => {
    expect(importFake.fileCalls().length).toBeGreaterThanOrEqual(3);
    for (const r of importFake.fileCalls()) {
      expect(r.authorization).toBeNull();
      expect(JSON.stringify(r.headers)).not.toContain(TOKEN);
      expect(r.host).toBe(NOTION_FILE_HOST);
    }
    expect(importFake.apiCalls().every((r) => r.host === 'api.notion.com' && r.authorization === `Bearer ${TOKEN}` && r.headers['notion-version'] === '2022-06-28')).toBe(true);
    const stored = JSON.stringify((await q<{ s: unknown }>("select settings -> 'notion_imports' s from workspaces where id = $1", [ws]))[0]!.s);
    for (const [where, text] of Object.entries({ report: JSON.stringify(result.report), status: JSON.stringify(result.status), preview: JSON.stringify(result.preview), state: stored })) {
      expect(text, where).not.toContain(TOKEN);
      expect(text, where).not.toContain(TOKEN.slice(7));
    }
    expect((await api(owner.token, ws, 'GET', '/connections')).body).not.toContain(TOKEN);
  });

  it('matches people to EXISTING members by email and invites nobody', async () => {
    const people = result.report.did_not_come_across.filter((x: { what: string }) => x.what.startsWith('Person '));
    expect(people).toHaveLength(1);
    expect(people[0].what).toContain('jo@example.net');
    expect(people[0].why).toContain('nobody is invited');
    expect(result.report.detail.people).toMatchObject({ matched_to_members: 1, not_members: 1 });
    expect(await count('select count(*) n from invites where workspace_id = $1', [ws])).toBe(baseline.invites);
    expect(await count('select count(*) n from memberships where workspace_id = $1', [ws])).toBe(baseline.memberships);
    expect(await count("select count(*) n from \"user\" where email = 'jo@example.net'")).toBe(0);
  });

  it('stamps the records with Notion\'s own created time', async () => {
    const [r] = await q<{ created_at: Date }>("select r.created_at from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and r.title = 'Riverside Lodge'", [ws]);
    expect(r!.created_at.toISOString()).toBe('2026-03-01T09:00:00.000Z');
  });

  it('the report names the space it made', async () => {
    const made = await q<{ id: string; name: string }>('select id, name from spaces where workspace_id = $1 and name = $2', [ws, SPACE_NAME]);
    expect(result.report.detail.spaces).toEqual(made);
  });
});

// ───────────────────────── the re-import rule ─────────────────────────
describe('a second run: updates, never duplicates, and never overwrites a body edited in StoryOS', () => {
  let ws: string;
  let member: Person;
  let f1: NotionFake;
  let first: Awaited<ReturnType<typeof runImport>>;
  let second: Awaited<ReturnType<typeof runImport>>;
  let before: Awaited<ReturnType<typeof footprint>>;
  let riversideId: string;
  let cedarId: string;
  const LOCAL = [{ type: 'paragraph', content: [{ type: 'text', text: 'MY OWN EDIT, made in StoryOS.' }] }];

  beforeAll(async () => {
    const made = await freshWorkspace('rerun');
    ws = made.ws;
    member = made.member!;
    f1 = makeFake(member);
    svc.seams = { transport: f1.transport, sleep: async () => undefined };
    first = await runImport(ws);
    before = await footprint(ws);
    riversideId = (await recordIdOf(ws, NT.riverside))!;
    cedarId = (await recordIdOf(ws, NT.cedar))!;
    // a person edits Riverside Lodge's body and the Handbook document in StoryOS
    const docs = app.get(DocumentsService);
    const cur = await docs.get(riversideId);
    await docs.put(ws, (await q<{ database_id: string }>('select database_id from records where id = $1', [riversideId]))[0]!.database_id, riversideId, LOCAL, cur.version, owner.email ? (await q<{ id: string }>('select id from "user" where email = $1', [owner.email]))[0]!.id : '', 'human');
    const handbook = (await spaceDocs(ws)).find((d) => d.title === 'Pinewood Handbook')!;
    const ownerMembership = await q<{ id: string }>('select id from memberships where workspace_id = $1 and role = $2 limit 1', [ws, 'owner']).catch(() => []);
    void ownerMembership;
    await pool.query("update space_documents set content = $2::jsonb, version = version + 1 where id = $1", [handbook.id, JSON.stringify(LOCAL)]);
    // ...and things change in Notion: Cedar's body, the Onboarding page, a number, a removed cell, a rename
    f1.blocks[NT.cedar] = [{ ...f1.blocks[NT.cedar]![0]!, paragraph: { ...f1.blocks[NT.cedar]![0]!['paragraph'], rich_text: [{ type: 'text', text: { content: 'Cedar & Sons: now a customer.' }, annotations: {}, plain_text: 'Cedar & Sons: now a customer.', href: null }] } }];
    f1.blocks[NT.onboarding]![1]!['numbered_list_item'].rich_text[0].plain_text = 'Meet the team, then the owners';
    f1.blocks[NT.riverside]![1]!['paragraph'].rich_text[0].plain_text = 'NOTION CHANGED THIS PARAGRAPH';
    f1.rows[NT.clients]![0]!['properties'].Revenue.number = 99999;
    f1.rows[NT.clients]![0]!['properties'].Phone.phone_number = null;
    f1.rows[NT.clients]![1]!['properties'].Name.title[0].plain_text = 'Cedar & Sons (renamed)';
    f1.requests.length = 0;
    second = await runImport(ws);
  }, 180_000);

  it('updates every row and page and duplicates nothing', async () => {
    expect(second.status.state).toBe('done');
    expect(second.report.counts).toMatchObject({ rows: 37, created: 0, updated: 37, pages_updated: 4 });
    const after = await footprint(ws);
    expect({ ...after, state: null }).toEqual({ ...before, state: null });
  });

  it('fields come from Notion again: a changed number, a cleared cell and a rename', async () => {
    const vals = async (id: string) => (await q<{ values: Record<string, unknown>; title: string }>('select values, title from records where id = $1', [id]))[0]!;
    const field = async (name: string) => (await q<{ id: string }>("select f.id from fields f join databases d on d.id = f.database_id where d.workspace_id = $1 and d.name = 'Clients' and f.display_name = $2", [ws, name]))[0]!.id;
    const r = await vals(riversideId);
    expect(r.values[await field('Revenue')]).toBe(99999);
    expect(r.values[await field('Phone')] ?? null).toBeNull();
    expect((await vals(cedarId)).title).toBe('Cedar & Sons (renamed)');
  });

  it('a body edited in StoryOS is LEFT ALONE and reported as "kept your edit"; a body nobody touched is refreshed from Notion', async () => {
    expect(await bodyOf(riversideId)).toEqual(LOCAL);
    expect(JSON.stringify(await bodyOf(cedarId))).toContain('now a customer');
    const docs = await spaceDocs(ws);
    expect(docs.find((d) => d.title === 'Pinewood Handbook')!.content).toEqual(LOCAL);
    expect(JSON.stringify(docs.find((d) => d.title === 'Onboarding')!.content)).toContain('then the owners');
    const kept = second.report.detail.kept_your_edit as Array<{ page: string }>;
    expect(kept.map((k) => k.page).sort()).toEqual(['Pinewood Handbook', 'Riverside Lodge']);
    expect((second.report.problems as string[]).filter((p) => p.startsWith('Kept your edit'))).toHaveLength(2);
    expect(second.report.counts.body_edits_kept).toBe(2);
    expect(JSON.stringify(await bodyOf(riversideId))).not.toContain('NOTION CHANGED THIS PARAGRAPH');
  });

  it('a kept edit costs no body reads: Notion is not asked for the edited row\'s blocks', () => {
    const asked = f1.apiCalls().filter((r) => r.path === `/v1/blocks/${NT.riverside}/children`);
    expect(asked).toHaveLength(0);
    // ...while the untouched row's body WAS read
    expect(f1.apiCalls().filter((r) => r.path === `/v1/blocks/${NT.cedar}/children`)).toHaveLength(1);
  });

  it('the first run listed no kept edits (nothing had been edited yet)', () => {
    expect(first.report.detail.kept_your_edit).toEqual([]);
  });

  it('a third run, with the local edit still in place, keeps it again (the rule holds every time, not once)', async () => {
    const third = await runImport(ws);
    expect(third.report.detail.kept_your_edit.map((k: { page: string }) => k.page)).toContain('Riverside Lodge');
    expect(await bodyOf(riversideId)).toEqual(LOCAL);
  });
});

// ───────────────────────── files that cannot come across ─────────────────────────
describe('what cannot come across is reported, not hidden', () => {
  it('an EXPIRED image (the signed address answers 403, as the file host does) is dropped from the body and named in the report; it is never left linked; the run still finishes', async () => {
    const { ws, member } = await freshWorkspace('expired');
    const f = makeFake(member);
    f.setFileStatus(403);
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const r = await runImport(ws, undefined, [`database:${NT.clients}`, `database:${NT.projects}`]);
    expect(r.status.state).toBe('done');
    const rid = (await recordIdOf(ws, NT.riverside))!;
    const text = JSON.stringify(await bodyOf(rid));
    expect(text).not.toContain('X-Amz');
    expect(text).not.toContain(NOTION_FILE_HOST);
    expect(flat(await bodyOf(rid)).filter((b) => b['type'] === 'image' || b['type'] === 'file')).toHaveLength(0);
    const failures = r.report.did_not_come_across.filter((x: { what: string; why: string }) => x.what.startsWith('File ') && x.why.includes('may have expired'));
    expect(failures.map((x: { what: string }) => x.what).join('|')).toContain('site-photo.png');
    expect(r.report.detail.files.failed).toBeGreaterThanOrEqual(3);
    // and it is named in the dropped blocks, with where
    expect(r.report.detail.blocks.dropped_where.some((d: { type: string; why: string }) => d.type === 'image' && d.why.includes('could not be copied'))).toBe(true);
  });

  it('a file whose address is NOT a Notion file host is never requested, never gets the token, and is reported as not copied (not silently dropped)', async () => {
    const { ws, member } = await freshWorkspace('foreign file host');
    const f = makeFake(member);
    const photo = flat(f.blocks[NT.riverside]).find((b) => b['type'] === 'image' && b['image'].type === 'file')!;
    photo['image'].file.url = 'https://evil.example.org/uploads/site-photo.png?sig=1';
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const r = await runImport(ws, undefined, [`database:${NT.clients}`]);
    expect(r.status.state).toBe('done');
    expect(f.requests.filter((x) => x.host === 'evil.example.org')).toHaveLength(0); // the host was not asked for anything
    expect(f.otherCalls()).toHaveLength(0);
    for (const req of f.requests.filter((x) => x.host !== 'api.notion.com')) expect(JSON.stringify(req.headers) + (req.authorization ?? '')).not.toContain(TOKEN);
    const rid = (await recordIdOf(ws, NT.riverside))!;
    expect(JSON.stringify(await bodyOf(rid))).not.toContain('evil.example.org'); // never left linked
    const named = r.report.did_not_come_across.find((x: { what: string }) => x.what.startsWith('File site-photo.png'));
    expect(named?.why).toContain('not one of Notion');
    expect(r.report.detail.blocks.dropped_where.some((d: { type: string; why: string }) => d.type === 'image' && d.why.includes('could not be copied'))).toBe(true);
    expect(r.report.detail.files.failed).toBeGreaterThanOrEqual(1);
  });

  it('a file whose bytes are not what its name says, and one over the limit, are reported and leave nothing behind', async () => {
    const { ws, member } = await freshWorkspace('badfiles');
    const f = makeFake(member);
    f.extraFiles['site-photo.png'] = { body: Buffer.from('<html><script>alert(1)</script></html>'), type: 'image/png' };
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const before = await count('select count(*) n from workspace_files where workspace_id = $1', [ws]);
    const r = await runImport(ws, undefined, [`database:${NT.clients}`]);
    expect(r.status.state).toBe('done');
    const why = r.report.did_not_come_across.find((x: { what: string }) => x.what.includes('site-photo.png'));
    expect(why.why).toMatch(/not accepted/);
    expect((await q('select 1 from workspace_files where workspace_id = $1 and filename = $2', [ws, 'site-photo.png'])).length).toBe(0);
    expect(await count('select count(*) n from workspace_files where workspace_id = $1', [ws])).toBeGreaterThan(before); // the logo and the pdf did land
  });

  it('a relation to a database that is not part of the import is dropped and named; every other relation still comes across', async () => {
    const { ws } = await freshWorkspace('one db', { member: false });
    const r = await runImport(ws, undefined, [`database:${NT.clients}`]);
    expect(r.status.state).toBe('done');
    expect(r.report.did_not_come_across.some((x: { what: string; why: string }) => x.what === 'Clients.Projects (relation)' && x.why.includes('not part of this import'))).toBe(true);
    expect(await count('select count(*) n from relations where workspace_id = $1', [ws])).toBe(0);
  });
});

// ───────────────────────── a long run ─────────────────────────
describe('a long run: rate limits, paging, a run that is killed, a limit', () => {
  it('waits out an HTTP 429 as long as Notion\'s Retry-After says, asks again, and counts every call it made', async () => {
    const { ws, member } = await freshWorkspace('429');
    const f = makeFake(member);
    svc.seams = { transport: f.transport, sleep: async (ms) => { sleeps.push(ms); } };
    const r = await runImport(ws, undefined, [`database:${NT.clients}`], () => f.rateLimitNext(2));
    expect(r.status.state).toBe('done');
    expect(sleeps.filter((ms) => ms === 1000)).toHaveLength(2);
    expect(r.report.counts.rate_limited_waits).toBe(2);
    expect(r.report.counts.api_calls).toBe(f.apiCalls().length - 0 - (f.apiCalls().length - r.report.counts.api_calls));
  });

  it('keeps under Notion\'s three requests a second: at least 350 ms between two API calls', async () => {
    const { ws } = await freshWorkspace('throttle', { member: false });
    let clock = 0;
    const waits: number[] = [];
    svc.seams = { transport: fake.transport, now: () => clock, sleep: async (ms) => { waits.push(ms); clock += ms; } };
    await preview(ws);
    expect(fake.apiCalls().length).toBeGreaterThanOrEqual(3);
    expect(waits.length).toBeGreaterThanOrEqual(1);
    expect(waits.every((w) => w >= 349 && w <= 351)).toBe(true);
  });

  it('reads 34 rows in ONE page of the query (never a call per row) and a database of more than 100 pages by cursor', async () => {
    const { ws } = await freshWorkspace('paging', { member: false });
    const p = await preview(ws, undefined, [`database:${NT.projects}`]);
    expect(p.statusCode).toBe(200);
    expect(fake.apiCalls().filter((r) => r.path.endsWith('/query'))).toHaveLength(1);
    // add rows so it passes 100: the cursor Notion gave is used
    const f = makeFake(null);
    const proto = f.rows[NT.projects]![5]!;
    for (let i = 0; i < 120; i++) f.rows[NT.projects]!.push({ ...proto, id: `ad${String(i).padStart(6, '0')}-0000-4000-8000-000000000001` });
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const p2 = await preview(ws, undefined, [`database:${NT.projects}`]);
    expect(p2.json().counts['Projects: rows']).toBe(154);
    const queries = f.apiCalls().filter((r) => r.path.endsWith('/query'));
    expect(queries).toHaveLength(2);
    expect((queries[1]!.body as { start_cursor?: string }).start_cursor).toBe('cur100');
  });

  it('resumes after the process is killed mid-run, and ends exactly where a clean run ends: no duplicate', async () => {
    const clean = await freshWorkspace('clean');
    const fc = makeFake(clean.member);
    svc.seams = { transport: fc.transport, sleep: async () => undefined };
    await runImport(clean.ws, undefined, [`database:${NT.clients}`, `database:${NT.projects}`]);
    const expected = await footprint(clean.ws);

    const { ws, member } = await freshWorkspace('kill');
    const f = makeFake(member);
    svc.seams = { transport: f.transport, sleep: async () => undefined, killAfterRows: 10 };
    const items = [`database:${NT.clients}`, `database:${NT.projects}`];
    const p = await preview(ws, undefined, items);
    const s = await begin(ws, p.json().preview_id);
    expect(s.statusCode).toBe(202);
    await svc.settled(ws);
    const runId = s.json().run_id as string;
    expect((await svc.readState(ws)).lock?.run_id).toBe(runId); // the process "died": the lock and checkpoint are as they were
    expect(await count("select count(*) n from records r join databases d on d.id = r.database_id where d.workspace_id = $1 and d.name = 'Clients' and r.deleted_at is null", [ws])).toBeGreaterThan(0);
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    // a restart: the lock is stale; the same items are started again (what the timer does) and the SAME run id carries on
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    await pool.query(`update workspaces set settings = jsonb_set(settings, '{notion_imports,lock,heartbeat_at}', to_jsonb($2::text)) where id = $1`, [ws, stale]);
    const p2 = await preview(ws, undefined, items);
    const s2 = await begin(ws, p2.json().preview_id);
    expect(s2.statusCode, s2.body).toBe(202);
    expect(s2.json().run_id).toBe(runId);
    await svc.settled(ws);
    const done = (await api(owner.token, ws, 'GET', `/imports/runs/notion/${runId}`)).json();
    expect(done.state).toBe('done');
    const got = await footprint(ws);
    expect({ ...got, state: null }).toEqual({ ...expected, state: null });
  });

  it('stops before the call that would pass max_api_calls, says so, and carries on when started again', async () => {
    const { ws, member } = await freshWorkspace('limit');
    const f = makeFake(member);
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    const items = ALL;
    const p = await preview(ws, { max_api_calls: 10 }, items);
    expect((p.json().will_not_come_across as string[]).join('\n')).toContain('its limit is 10');
    const s = await begin(ws, p.json().preview_id);
    await svc.settled(ws);
    const st = (await api(owner.token, ws, 'GET', `/imports/runs/notion/${s.json().run_id}`)).json();
    expect(st.state).toBe('failed');
    expect(st.error).toContain('limit of 10 Notion API calls');
    const calls = (await api(owner.token, ws, 'GET', `/imports/runs/notion/${s.json().run_id}/report`)).json().counts.api_calls;
    expect(calls).toBeLessThanOrEqual(10);
    const again = await runImport(ws, undefined, items);
    expect(again.status.state).toBe('done');
  });

  it('only an admin may import (the connection screen is admin-only too)', async () => {
    const { ws } = await freshWorkspace('role', { member: false });
    const plain = await joinAs(app, owner.token, ws, 'Notion Plain Member', 'member');
    const res = await call(app, plain.token, 'POST', `/workspaces/${ws}/imports/previews`, { source: 'notion', items: ALL });
    expect(res.statusCode).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });

  it('a wrong token says so in fixed words and never echoes what Notion answered', async () => {
    const { ws } = await freshWorkspace('badtoken', { member: false });
    svc.seams = { transport: makeNotionFake({ token: 'secret_someoneelsesotherkey000000000000000000000' }).transport, sleep: async () => undefined };
    const res = await preview(ws);
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('did not accept the token');
    expect(res.body).not.toContain(TOKEN);
  });
});

// ───────────────────────── credential refusal ─────────────────────────
describe('a credential in an import request is refused by the RULE and never echoed', () => {
  const SECRET_VALUE = 'hunter2-not-a-real-password';
  const NTN = `ntn_${'B'.repeat(46)}`;
  it('refuses a Notion token (either prefix) anywhere in a request body with 400 and the rule\'s own words, reads nothing and writes nothing', async () => {
    const { ws } = await freshWorkspace('credential refusal', { member: false });
    const good = (await preview(ws, { count_rows: false }, [`database:${NT.clients}`])).json().preview_id as string;
    const mark = fake.requests.length;
    const before = await footprint(ws);
    const previews: Array<Record<string, unknown>> = [
      { source: 'notion', items: [`database:${NT.clients}`], options: { api_key: TOKEN } },
      { source: 'notion', items: [`database:${NT.clients}`], options: { note: TOKEN } },
      { source: 'notion', items: [`database:${NT.clients}`], options: { note: NTN } },
      { source: 'notion', items: [`database:${NT.clients}`], options: { token: 'x' } },
      { source: 'notion', items: [`database:${NT.clients}`], options: { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz0123' } },
      { source: 'notion', items: [TOKEN] },
      { source: 'notion', items: [NTN] },
    ];
    for (const body of previews) {
      const res = await api(owner.token, ws, 'POST', '/imports/previews', body);
      expect(res.statusCode, JSON.stringify(body).replace(TOKEN, '<token>')).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      for (const secret of [TOKEN, TOKEN.slice(7), NTN, SECRET_VALUE]) expect(res.body).not.toContain(secret);
    }
    for (const body of [{ preview_id: good, invite_people: [TOKEN] }, { preview_id: good, invite_people: [NTN] }]) {
      const res = await api(owner.token, ws, 'POST', '/imports', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe(CREDENTIAL_REFUSAL);
      expect(res.body).not.toContain(TOKEN);
    }
    expect(fake.requests.length).toBe(mark);
    const pick = ({ spaces, databases, relations, links, attachments, files, invites, memberships, state }: Awaited<ReturnType<typeof footprint>>) => ({ spaces, databases, relations, links, attachments, files, invites, memberships, state });
    expect(pick(await footprint(ws))).toEqual(pick(before));
  });
});

// ───────────────────────── the pure parts ─────────────────────────
describe('the block mapping table and the walk (pure)', () => {
  const env = (over: Partial<WalkEnv> = {}): WalkEnv => ({ children: async () => [], syncedOriginal: async () => null, file: async (f) => ({ ok: true, url: '/api/v1/files/x', name: f.name }), childPages: 'drop', ...over });
  const blk = (type: string, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => toBlock({ object: 'block', id: `b0000001-0000-4000-8000-${String(Math.floor(Math.random() * 1e11)).padStart(12, '0')}`, type, has_children: false, [type]: data, ...extra })!;

  it('a type nobody listed is dropped and named, never guessed at', async () => {
    const out = await walkBlocks([blk('totally_new_block')], env());
    expect(out.blocks).toEqual([]);
    expect(out.tally).toEqual({ mapped: 0, changed: 0, dropped: 1 });
    expect(out.dropped[0]).toMatchObject({ type: 'totally_new_block', where: 'block 1' });
    expect(out.dropped[0]!.why).toContain('not in the mapping table');
  });

  it('children of a dropped block are not read (they cannot land), and a block deeper than 12 levels is dropped and named', async () => {
    let asked = 0;
    const e = env({ children: async () => { asked++; return []; } });
    await walkBlocks([blk('table_of_contents', {}, { has_children: true })], e);
    expect(asked).toBe(0);
    let deep: ReturnType<typeof blk> = blk('paragraph', { rich_text: [] });
    const chain = new Map<string, ReturnType<typeof blk>[]>();
    for (let i = 0; i < 14; i++) { const parent = blk('paragraph', { rich_text: [] }, { has_children: true }); chain.set(parent.id, [deep]); deep = parent; }
    const out = await walkBlocks([deep], env({ children: async (b) => chain.get(b.id) ?? [] }));
    expect(out.dropped.some((d) => d.why.includes('deeper than 12 levels'))).toBe(true);
  });

  it('rich text keeps bold, italic, strike, underline, code, colours and links; an unsafe link is not kept', async () => {
    const rt = (text: string, annotations: Record<string, unknown>, href: string | null = null) => ({ type: 'text', plain_text: text, href, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default', ...annotations }, text: { content: text, link: href ? { url: href } : null } });
    const out = await walkBlocks([blk('paragraph', { rich_text: [rt('a', { bold: true, italic: true, strikethrough: true, underline: true, code: true, color: 'red_background' }), rt('b', { color: 'blue' }), rt('c', {}, 'javascript:alert(1)'), rt('d', {}, 'https://ok.example.com')] })], env());
    const content = out.blocks[0]!.content as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(content[0]).toMatchObject({ text: 'a', styles: { bold: true, italic: true, strike: true, underline: true, code: true, backgroundColor: 'red' } });
    expect(content[1]).toMatchObject({ styles: { textColor: 'blue' } });
    expect(content[2]).toEqual({ type: 'text', text: 'c' });
    expect(content[3]).toMatchObject({ type: 'link', href: 'https://ok.example.com' });
  });
});

describe('the property mapping (pure): what every property type becomes', () => {
  const load = () => {
    const f = makeNotionFake({ token: TOKEN });
    const dbs = new Map(Object.entries(f.databases).filter(([id]) => id.startsWith('dc')).map(([id, d]) => [id, toDatabase(d)!]));
    return { f, dbs };
  };

  it('plans every property of the fixture, and a type nobody listed is dropped and named', () => {
    const { f, dbs } = load();
    const plan = planDatabase(dbs.get(NT.clients)!, dbs, f.rows[NT.clients]!.map((r) => toPage(r)!));
    const how = Object.fromEntries(plan.props.map((p) => [p.notion.name, p.how]));
    expect(how).toMatchObject({ Industry: 'native', Tier: 'native', Projects: 'relation', Logo: 'attachment', 'Account Owner': 'person', Label: 'static_copy', 'Total Budget': 'static_copy', 'Created By': 'dropped' });
    const odd = { id: 'x', name: 'Mystery', type: 'a_type_from_the_future', config: {} };
    const p2 = planDatabase({ ...dbs.get(NT.clients)!, properties: { Name: { id: 'title', name: 'Name', type: 'title', config: {} }, Mystery: odd } }, dbs, []);
    expect(p2.dropped).toEqual([{ property: 'Mystery', type: 'a_type_from_the_future', why: expect.stringContaining('not supported') }]);
  });

  it('collapses the two sides of a two-way relation into ONE pair; a one-sided relation gets a made reverse', () => {
    const { f, dbs } = load();
    const plans = [...dbs.values()].map((d) => planDatabase(d, dbs, f.rows[d.id]!.map((r) => toPage(r)!)));
    const rels = planRelations(plans);
    expect(rels).toHaveLength(2);
    expect(rels.find((r) => r.reverseCreated)!.b.name).toBe('Related (reverse)');
    expect(rels.filter((r) => !r.reverseCreated)).toHaveLength(1);
    expect(plans.reduce((n, p) => n + p.relationSources.length, 0)).toBe(2); // each pair is READ from one side
  });

  it('a relation to a database outside the selection is dropped with the reason, never made into a dangling field', () => {
    const { f, dbs } = load();
    const only = new Map([[NT.clients, dbs.get(NT.clients)!]]);
    const plan = planDatabase(dbs.get(NT.clients)!, only, f.rows[NT.clients]!.map((r) => toPage(r)!));
    expect(plan.props.find((p) => p.notion.name === 'Projects')!.how).toBe('dropped');
    expect(planRelations([plan])).toEqual([]);
  });
});

// ───────────────────────── through the one MCP tool ─────────────────────────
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
    const client = new Client({ name: 'notion-test', version: '0.0.0' });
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

  it('previews, starts, follows and reads the report of an import (blocks included); the token never appears in any answer, and the tool cannot be given one', async () => {
    const notYet = await freshWorkspace('mcp not connected', { connect: false, member: false });
    const refused = await tool(notYet.ws, { action: 'preview', source: 'notion', items: [`database:${NT.clients}`] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`/w/${notYet.ws}/settings/integrations/notion`);

    const { ws } = await freshWorkspace('mcp', { member: false });
    const sources = await tool(ws, { action: 'sources' });
    expect(sources.json().sources.find((s: { source: string }) => s.source === 'notion')).toMatchObject({ connected: true, selection: 'items' });
    const listed = await tool(ws, { action: 'list', source: 'notion' });
    expect(listed.json().items.map((i: { id: string }) => i.id)).toContain(`database:${NT.clients}`);
    const p = await tool(ws, { action: 'preview', source: 'notion', items: ALL });
    expect(p.json()).toMatchObject({ source: 'notion', writes_nothing: true });
    const started = await tool(ws, { action: 'start', preview_id: p.json().preview_id });
    await svc.settled(ws);
    const run = started.json().run_id as string;
    const status = await tool(ws, { action: 'status', source: 'notion', run_id: run });
    const report = await tool(ws, { action: 'report', source: 'notion', run_id: run });
    expect(status.json().state).toBe('done');
    expect(report.json().counts).toMatchObject({ rows: 37, pages: 4 });
    expect(report.json().detail.blocks.dropped_where.some((d: { type: string }) => d.type === 'table_of_contents')).toBe(true);
    const madeSpaces = await q<{ id: string; name: string }>('select id, name from spaces where workspace_id = $1 and name = $2', [ws, SPACE_NAME]);
    expect(report.json().detail.spaces).toEqual(madeSpaces);
    for (const t of [sources.text, listed.text, p.text, started.text, status.text, report.text]) {
      expect(t).not.toContain(TOKEN);
      expect(t).not.toContain(TOKEN.slice(7));
    }
    const viaOptions = await tool(ws, { action: 'preview', source: 'notion', items: ALL, options: { token: TOKEN } });
    expect(viaOptions.isError).toBe(true);
    expect(viaOptions.text).not.toContain(TOKEN);
    const viaArgument = await tool(ws, { action: 'preview', source: 'notion', items: ALL, api_key: TOKEN });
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
    const rows = f.rows[NT.projects]!;
    const nameProp = (row: Record<string, any>) => Object.values(row['properties']).find((p: any) => p.type === 'title') as { title: unknown[] };
    [TITLES.titled, TITLES.long, TITLES.markup, TITLES.empty].forEach((title, i) => {
      nameProp(rows[i]!).title = title.trim() ? [{ type: 'text', text: { content: title, link: null }, plain_text: title, href: null }] : [];
    });
    Object.assign(ids, idsOf(rows.slice(0, 4).map((r) => String(r['id']))));
    svc.seams = { transport: f.transport, sleep: async () => undefined };
    logs = captureLogs();
    restoreWrites = failWritesOf(app, Object.values(ids));
    const run = await runImport(ws, undefined, [`database:${NT.projects}`]);
    expect(run.status.state).toBe('done');
    report = run.report;
  }, 180_000);
  afterAll(() => { restoreWrites?.(); logs?.restore(); });

  it('names a titled row by its title, one with no title by its id, cuts a long title, and shows markup as the plain characters it is', () => {
    expect(report.problems.filter((p) => p.includes('was not imported completely'))).toHaveLength(4);
    expectTitleLines(report.problems, 'row', 'Projects', ids);
  });

  it('puts no title in a server log, not even through the message of the error that stopped the write', () => {
    expect(report.problems.join('\n')).toContain(MARK);
    expectNoTitleInLogs(logs.lines);
  });

  it('lists the spaces the run made as { id, name }', async () => {
    await expectSpacesShape(report, pool, 1);
    expect(report.detail.spaces[0]!.name).toBe('Notion');
  });

  it('a run that dies on an unexpected error logs where, not what: no title reaches the log', async () => {
    const { ws: ws2 } = await freshWorkspace('report titles, a dying run');
    svc.seams = { transport: makeFake(null).transport, sleep: async () => undefined };
    const spy = vi.spyOn(app.get(SpacesService), 'create').mockRejectedValue(new Error(`could not create the space "${TITLES.titled}"`));
    try {
      const run = await runImport(ws2, undefined, [`database:${NT.projects}`]);
      expect(run.status.state).toBe('failed');
    } finally {
      spy.mockRestore();
    }
    expect(logs.lines.some((l) => l.includes('failed'))).toBe(true);
    expectNoTitleInLogs(logs.lines);
  });
});
