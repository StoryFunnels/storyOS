import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';

/**
 * Ticket #1425 / AC2, MCP half — the SAME team grant, read through the real MCP server (`packages/mcp`, over its in-memory transport,
 * calling the real API on a listening port). The MCP tools are thin over the REST endpoints, so this proves nothing new about
 * the resolver; it proves the claim the ticket makes ("every read path inherits team grants") for the one path the REST suite cannot
 * reach, and would fail if an MCP tool ever grew a second access check of its own.
 *
 * The MCP package is loaded from its source by absolute path on purpose: `@storyos/api` does not depend on `@storyos/mcp` (adding the
 * edge would change the lockfile and the API image for a test), and the modules below resolve their own dependencies from where they sit.
 */
const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');

let app: NestFastifyApplication;
let baseUrl: string;
let owner: { token: string };
let ws: string;
let groupDb: string, foundDb: string, foundSpaceId: string;
let dara: Person, fiona: Person, nora: Person;
const GROUP_SECRET = 'Group salary sheet 2027';
const FOUND_SECRET = 'Grant pipeline Q1';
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
  const client = new Client({ name: 'teams-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client as Mcp;
}
const say = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('\n');

beforeAll(async () => {
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'Teams MCP Owner');
  ws = (await adm('POST', '/workspaces', { name: 'Pinewood MCP' })).json().id;
  const mkSpace = async (name: string) => (await adm('POST', `/workspaces/${ws}/spaces`, { name })).json().id as string;
  const groupSpace = await mkSpace('Group HQ');
  const foundSpace = await mkSpace('Foundation HQ');
  foundSpaceId = foundSpace;
  const mkDb = async (space: string, name: string) => (await adm('POST', `/workspaces/${ws}/databases`, { space_id: space, name })).json().id as string;
  groupDb = await mkDb(groupSpace, 'Group Budget');
  foundDb = await mkDb(foundSpace, 'Grants');
  await adm('POST', `/workspaces/${ws}/databases/${groupDb}/records`, { values: { name: GROUP_SECRET } });
  await adm('POST', `/workspaces/${ws}/databases/${foundDb}/records`, { values: { name: FOUND_SECRET } });
  const groupTeam = (await adm('POST', `/workspaces/${ws}/teams`, { name: 'Group' })).json().id;
  const foundTeam = (await adm('POST', `/workspaces/${ws}/teams`, { name: 'Foundation' })).json().id;
  dara = await joinAs(app, owner.token, ws, 'Dara Group', 'member');
  fiona = await joinAs(app, owner.token, ws, 'Fiona Foundation', 'member');
  nora = await joinAs(app, owner.token, ws, 'Nora NoTeam', 'member');
  await adm('PUT', `/workspaces/${ws}/teams/${groupTeam}/members`, { user_ids: [dara.id] });
  await adm('PUT', `/workspaces/${ws}/teams/${foundTeam}/members`, { user_ids: [fiona.id] });
  for (const [space, team] of [[groupSpace, groupTeam], [foundSpace, foundTeam]] as const) {
    await adm('PATCH', `/workspaces/${ws}/spaces/${space}`, { restricted: true });
    await adm('POST', `/workspaces/${ws}/teams/${team}/grants`, { space_id: space, role: 'editor' });
  }
}, 240_000);
afterAll(async () => { await app.close(); });

describe('AC2 through the MCP server', () => {
  it('list_databases: a Foundation member sees Grants and never Group Budget; a Group member the reverse; no team sees neither', async () => {
    const seen = async (p: Person) => {
      const c = await connect(p.token);
      try { return say(await c.callTool({ name: 'list_databases', arguments: { workspace: ws } })); } finally { await c.close(); }
    };
    const f = await seen(fiona);
    expect(f).toContain('Grants');
    expect(f).not.toContain('Group Budget');
    const d = await seen(dara);
    expect(d).toContain('Group Budget');
    expect(d).not.toContain('Grants');
    const n = await seen(nora);
    expect(n).not.toContain('Group Budget');
    expect(n).not.toContain('Grants');
  });

  it('list_records on the Group database: records for Group, an error carrying no record text for Foundation', async () => {
    const run = async (p: Person) => {
      const c = await connect(p.token);
      try { return await c.callTool({ name: 'list_records', arguments: { workspace: ws, database: groupDb } }); } finally { await c.close(); }
    };
    const ok = await run(dara);
    expect(ok.isError).toBeFalsy();
    expect(say(ok)).toContain(GROUP_SECRET);
    const denied = await run(fiona);
    expect(say(denied)).not.toContain(GROUP_SECRET);
  });

  it('search: the Group record title is found for Group and for no one else', async () => {
    const find = async (p: Person) => {
      const c = await connect(p.token);
      try { return say(await c.callTool({ name: 'search', arguments: { workspace: ws, query: 'Group salary' } })); } finally { await c.close(); }
    };
    expect(await find(dara)).toContain(GROUP_SECRET);
    expect(await find(fiona)).not.toContain(GROUP_SECRET);
    expect(await find(nora)).not.toContain(GROUP_SECRET);
  });

  it('an explicit No access beats the team grant: the member sees nothing of the space through the MCP server either', async () => {
    const quinn = await joinAs(app, owner.token, ws, 'Quinn Both', 'member');
    const teams = (await adm('GET', `/workspaces/${ws}/teams`)).json().data as Array<{ id: string }>;
    await adm('PUT', `/workspaces/${ws}/access/people/${quinn.id}`, { team_ids: teams.map((t) => t.id) });
    const run = async (name: string, args: Record<string, unknown>) => {
      const c = await connect(quinn.token);
      try { return say(await c.callTool({ name, arguments: { workspace: ws, ...args } })); } finally { await c.close(); }
    };
    expect(await run('list_databases', {})).toContain('Grants'); // before: both teams give her both spaces
    const set = await adm('POST', `/workspaces/${ws}/grants`, { user_id: quinn.id, space_id: foundSpaceId, role: 'none', overrides_teams: true });
    expect(set.statusCode).toBe(201);
    const after = await run('list_databases', {});
    expect(after).not.toContain('Grants');
    expect(after).toContain('Group Budget'); // the team grant elsewhere is untouched
    expect(await run('search', { query: 'Grant pipeline' })).not.toContain(FOUND_SECRET);
    expect(await run('list_records', { database: foundDb })).not.toContain(FOUND_SECRET);
  });
});
