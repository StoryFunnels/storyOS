import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';

/**
 * Ticket #1480 — what `get_record(include: [...])`, the relation cut and `query_records(fields)` may show, read through the REAL MCP server
 * (packages/mcp over its in-memory transport, against the real API on a listening port). The MCP tools are thin over the REST routes, so this
 * proves the claim the ticket makes — "comments, description and relations respect the same access as the underlying calls" — for the one
 * path the REST suite cannot reach. It would fail if an included comment, a relation total or a chip title ever came from anywhere that
 * skipped the caller's own access.
 *
 * The fixture is the one that matters: a GUEST with PARTIAL access. The guest holds a database grant on Issues, and record-scoped grants on
 * 12 of the 15 Sprints one issue links to. A fixture where the guest sees all or none of them would prove nothing about a cut that happens
 * AFTER the API narrowed the chips (the total must be what the caller can see, never what exists).
 *
 * The MCP package is loaded from its source by absolute path on purpose, as teams-access-mcp.test.ts does: `@storyos/api` does not depend on
 * `@storyos/mcp`, and adding the edge would change the lockfile and the API image for a test.
 */
const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');

let app: NestFastifyApplication;
let baseUrl: string;
let owner: { token: string };
let ws: string;
let issues: string, sprints: string, vault: string;
let issueA: string, issueLong: string, vaultRec: string;
let partial: Person; // Issues grant + 12 of 15 sprints, record-scoped
let blind: Person; // Issues grant only: no Sprints at all
let outsider: Person; // no grant on the Vault database
let sprintIds: string[] = [];
const VISIBLE = 12;
const SPRINTS = 15;
const COMMENT_TEXT = 'Reproduced on the second grinder';
const VAULT_COMMENT = 'Vault comment nobody outside may read';
const DESC_TEXT = 'Steps to reproduce the jam';
const sprintTitle = (i: number) => `Sprint-${String(i).padStart(2, '0')}-title`;
const adm = (method: string, url: string, payload?: unknown) => call(app, owner.token, method, url, payload);

type Mcp = { callTool(a: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>; close(): Promise<void> };

async function connect(token: string): Promise<Mcp> {
  const dyn = (p: string) => import(/* @vite-ignore */ p);
  const { buildServer } = await dyn(`${MCP}/src/server.ts`);
  const { makeClientFor } = await dyn(`${MCP}/src/client.ts`);
  const sdk = `${MCP}/node_modules/@modelcontextprotocol/sdk/dist/esm`;
  const { Client } = await dyn(`${sdk}/client/index.js`);
  const { InMemoryTransport } = await dyn(`${sdk}/inMemory.js`);
  const server = await buildServer(makeClientFor(token, baseUrl));
  const client = new Client({ name: 'read-shape-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client as Mcp;
}
const say = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('\n');
async function tool(p: { token: string }, name: string, args: Record<string, unknown>) {
  const c = await connect(p.token);
  try {
    const res = await c.callTool({ name, arguments: { workspace: ws, ...args } });
    return { isError: !!res.isError, text: say(res), json: res.isError ? null : JSON.parse(say(res)) };
  } finally {
    await c.close();
  }
}

beforeAll(async () => {
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'Read Shape Owner');
  ws = (await adm('POST', '/workspaces', { name: 'Pinewood Reads' })).json().id;
  const space = (await adm('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  const mkDb = async (name: string) => (await adm('POST', `/workspaces/${ws}/databases`, { space_id: space, name })).json().id as string;
  issues = await mkDb('Issues');
  sprints = await mkDb('Sprints');
  vault = await mkDb('Vault');
  const rel = await adm('POST', `/workspaces/${ws}/relations`, { database_a_id: issues, database_b_id: sprints, cardinality: 'many_to_many', field_a_name: 'Sprint' });
  expect(rel.statusCode, rel.body).toBe(201);
  const relFieldId = rel.json().field_a.id as string;

  for (let i = 0; i < SPRINTS; i++) {
    const r = await adm('POST', `/workspaces/${ws}/databases/${sprints}/records`, { values: { name: sprintTitle(i) } });
    expect(r.statusCode, r.body).toBe(201);
    sprintIds.push(r.json().id);
  }
  issueA = (await adm('POST', `/workspaces/${ws}/databases/${issues}/records`, { values: { name: 'Grinder jams' } })).json().id;
  const link = await adm('PUT', `/workspaces/${ws}/databases/${issues}/records/${issueA}/links/${relFieldId}`, { record_ids: sprintIds });
  expect(link.statusCode, link.body).toBeLessThan(300);

  for (let i = 0; i < 7; i++) {
    const c = await adm('POST', `/workspaces/${ws}/databases/${issues}/records/${issueA}/comments`, { body: [{ type: 'text', text: `${COMMENT_TEXT} ${i}` }] });
    expect(c.statusCode, c.body).toBe(201);
  }
  const doc = await adm('PUT', `/workspaces/${ws}/databases/${issues}/records/${issueA}/document`, {
    content: [{ type: 'paragraph', content: [{ type: 'text', text: DESC_TEXT, styles: {} }] }],
    expected_version: 0,
  });
  expect(doc.statusCode, doc.body).toBeLessThan(300);

  // A thread longer than the API's page (100): `total` must be the real count, not the length of the page that came back.
  issueLong = (await adm('POST', `/workspaces/${ws}/databases/${issues}/records`, { values: { name: 'Long thread' } })).json().id;
  for (let i = 0; i < 102; i++) {
    const c = await adm('POST', `/workspaces/${ws}/databases/${issues}/records/${issueLong}/comments`, { body: [{ type: 'text', text: `long ${i}` }] });
    expect(c.statusCode, c.body).toBe(201);
  }

  vaultRec = (await adm('POST', `/workspaces/${ws}/databases/${vault}/records`, { values: { name: 'Vault entry' } })).json().id;
  await adm('POST', `/workspaces/${ws}/databases/${vault}/records/${vaultRec}/comments`, { body: [{ type: 'text', text: VAULT_COMMENT }] });

  partial = await joinAs(app, owner.token, ws, 'Partial Guest', 'guest', [{ database_id: issues, role: 'viewer' }]);
  for (let i = 0; i < VISIBLE; i++) {
    const g = await adm('POST', `/workspaces/${ws}/grants`, { user_id: partial.id, record_id: sprintIds[i], role: 'viewer' });
    expect(g.statusCode, g.body).toBeLessThan(300);
  }
  blind = await joinAs(app, owner.token, ws, 'Blind Guest', 'guest', [{ database_id: issues, role: 'viewer' }]);
  outsider = await joinAs(app, owner.token, ws, 'Outside Guest', 'guest', [{ database_id: issues, role: 'viewer' }]);
}, 240_000);
afterAll(async () => { await app.close(); });

const args = (extra: Record<string, unknown> = {}) => ({ database: issues, record: issueA, ...extra });

describe('ticket #1480 — the owner reads the whole issue in one call', () => {
  it('include description + comments returns both; the cut reports the exact total of 15', async () => {
    const r = await tool(owner, 'get_record', args({ include: ['description', 'comments'] }));
    expect(r.isError, r.text).toBe(false);
    expect(r.json.description.content).toContain(DESC_TEXT);
    expect(r.json.comments).toMatchObject({ total: 7, returned: 5, truncated: true });
    expect(r.json.comments.items[0].text).toContain(COMMENT_TEXT);
    expect(r.json.values.sprint).toHaveLength(10);
    expect(r.json.relations_truncated).toEqual([{ field: 'sprint', shown: 10, total: SPRINTS }]);
  });

  it('relation_limit 0 is the old behaviour: every link, no truncation keys', async () => {
    const r = await tool(owner, 'get_record', args({ relation_limit: 0 }));
    expect(r.json.values.sprint).toHaveLength(SPRINTS);
    expect(r.json).not.toHaveProperty('relations_truncated');
  });

  it('a thread of 102: the API page is 100, the total is 102, and both MCP reads say so', async () => {
    const res = await adm('GET', `/workspaces/${ws}/databases/${issues}/records/${issueLong}/comments`);
    expect(res.json().data).toHaveLength(100);
    expect(res.json().total).toBe(102);
    const inc = await tool(owner, 'get_record', { database: issues, record: issueLong, include: ['comments'], comments_limit: 50 });
    expect(inc.json.comments).toMatchObject({ total: 102, returned: 50, truncated: true });
    const listed = await tool(owner, 'list_comments', { database: issues, record: issueLong });
    expect(listed.json).toMatchObject({ total: 102, truncated: true });
    expect(listed.json.comments).toHaveLength(100);
  });

  it('the API carries the exact comment total next to the page', async () => {
    const res = await adm('GET', `/workspaces/${ws}/databases/${issues}/records/${issueA}/comments`);
    expect(res.json().total).toBe(7);
    expect(res.json().data).toHaveLength(7);
  });
});

describe('ticket #1480 — a guest with PARTIAL access', () => {
  it('the cut reports what the guest can see (12), never what exists (15), and no hidden sprint title is anywhere in the text', async () => {
    const r = await tool(partial, 'get_record', args());
    expect(r.isError, r.text).toBe(false);
    expect(r.json.relations_truncated).toEqual([{ field: 'sprint', shown: 10, total: VISIBLE }]);
    expect(r.json.values.sprint).toHaveLength(10);
    const everything = await tool(partial, 'get_record', args({ relation_limit: 0 }));
    expect(everything.json.values.sprint).toHaveLength(VISIBLE);
    for (let i = VISIBLE; i < SPRINTS; i++) {
      expect(r.text).not.toContain(sprintTitle(i));
      expect(everything.text).not.toContain(sprintTitle(i));
    }
    expect(everything.text).not.toContain(`"total": ${SPRINTS}`);
  });

  it('a guest with no access to Sprints sees no sprint chips and no cut marker, so nothing reveals that links exist', async () => {
    const r = await tool(blind, 'get_record', args());
    expect(r.isError, r.text).toBe(false);
    expect(r.json).not.toHaveProperty('relations_truncated');
    expect(r.json.values.sprint ?? []).toEqual([]);
    expect(r.text).not.toContain('Sprint-');
  });

  it('query_records with fields hands a guest the same chips the unprojected call would, never more', async () => {
    const lean = await tool(partial, 'query_records', { database: issues, fields: ['sprint'] });
    expect(lean.isError, lean.text).toBe(false);
    const rec = lean.json.records.find((x: { id: string }) => x.id === issueA);
    expect(rec.relations_truncated).toEqual([{ field: 'sprint', shown: 10, total: VISIBLE }]);
    for (let i = VISIBLE; i < SPRINTS; i++) expect(lean.text).not.toContain(sprintTitle(i));
  });

  it('included comments are exactly what list_comments returns to the same guest: same ids, same text, nothing extra', async () => {
    const inc = await tool(partial, 'get_record', args({ include: ['comments'], comments_limit: 50 }));
    const listed = await tool(partial, 'list_comments', { database: issues, record: issueA });
    expect(inc.isError, inc.text).toBe(false);
    if (listed.isError) {
      // the guest may not read comments at all: then the include must say so and carry no comment text
      expect(inc.json.comments.unavailable).toBeTruthy();
      expect(inc.text).not.toContain(COMMENT_TEXT);
    } else {
      expect(inc.json.comments.items.map((c: { id: string }) => c.id)).toEqual(listed.json.comments.map((c: { id: string }) => c.id));
      expect(inc.json.comments.total).toBe(listed.json.comments.length);
    }
  });
});

describe('ticket #1480 — a record the caller cannot read gives up nothing through include', () => {
  it('get_record on the Vault with include comments + description is refused and no comment text is in the response', async () => {
    const r = await tool(outsider, 'get_record', { database: vault, record: vaultRec, include: ['comments', 'description'] });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(VAULT_COMMENT);
    expect(r.text).not.toContain('Vault entry');
  });

  it('the include path reads through the caller\'s own token: an outsider cannot read the Vault comments through list_comments either', async () => {
    const r = await tool(outsider, 'list_comments', { database: vault, record: vaultRec });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(VAULT_COMMENT);
  });
});
