import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';

/**
 * Ticket #1428 - the Teams tools, driven through the REAL MCP server (packages/mcp, over its in-memory transport) against the real API on a
 * listening port. Nothing here is faked: the team the admin makes with the tools is the team the next person's session is decided by.
 *
 * AC1  an admin can create a team, add members and share a space with it over MCP.
 * AC2  a Foundation member's MCP session cannot list, search or read a Group-only space (every read path that could name it is tried).
 * AC3  (descriptions) is proven in packages/mcp/src/teams-tools.test.ts, which can see the registry.
 *
 * The MCP package is loaded from its source by absolute path, as teams-access-mcp.test.ts does, because `@storyos/api` does not depend on it.
 * People and records are the invented Pinewood ones: two groups, Pinewood Group and Pinewood Foundation.
 */
const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');

let app: NestFastifyApplication;
let baseUrl: string;
let owner: { token: string };
let ws: string;
let groupSpace: string, foundSpace: string, groupDb: string, foundDb: string, groupRecord: string;
let dara: Person, fiona: Person, nora: Person;
let groupTeamId: string, foundTeamId: string;
const GROUP_SECRET = 'Group payroll plan 2027';
const FOUND_SECRET = 'Foundation grant pipeline Q1';
const adm = (method: string, url: string, payload?: unknown) => call(app, owner.token, method, url, payload);

type Mcp = {
  callTool(a: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  close(): Promise<void>;
};

async function connect(token: string): Promise<Mcp> {
  const dyn = (p: string) => import(/* @vite-ignore */ p);
  const { buildServer } = await dyn(`${MCP}/src/server.ts`);
  const { makeClientFor } = await dyn(`${MCP}/src/client.ts`);
  const sdk = `${MCP}/node_modules/@modelcontextprotocol/sdk/dist/esm`;
  const { Client } = await dyn(`${sdk}/client/index.js`);
  const { InMemoryTransport } = await dyn(`${sdk}/inMemory.js`);
  const server = await buildServer(makeClientFor(token, baseUrl));
  const client = new Client({ name: 'teams-tools-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client as Mcp;
}
const say = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('\n');

/** One tool call from one session; the session is closed afterwards. */
async function as(token: string, name: string, args: Record<string, unknown> = {}) {
  const c = await connect(token);
  try {
    const r = await c.callTool({ name, arguments: { workspace: ws, ...args } });
    return { text: say(r), isError: Boolean(r.isError), json: () => JSON.parse(say(r)) };
  } finally {
    await c.close();
  }
}
const admin = (name: string, args?: Record<string, unknown>) => as(owner.token, name, args);

beforeAll(async () => {
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  owner = await signUpUser(app, 'Teams Tools Owner');
  ws = (await adm('POST', '/workspaces', { name: 'Pinewood Tools' })).json().id;
  const mkSpace = async (name: string) => (await adm('POST', `/workspaces/${ws}/spaces`, { name })).json().id as string;
  groupSpace = await mkSpace('Pinewood Group HQ');
  foundSpace = await mkSpace('Pinewood Foundation HQ');
  const mkDb = async (space: string, name: string) => (await adm('POST', `/workspaces/${ws}/databases`, { space_id: space, name })).json().id as string;
  groupDb = await mkDb(groupSpace, 'Group Budget');
  foundDb = await mkDb(foundSpace, 'Foundation Grants');
  groupRecord = (await adm('POST', `/workspaces/${ws}/databases/${groupDb}/records`, { values: { name: GROUP_SECRET } })).json().id;
  await adm('POST', `/workspaces/${ws}/databases/${foundDb}/records`, { values: { name: FOUND_SECRET } });
  dara = await joinAs(app, owner.token, ws, 'Dara Pinewood', 'member');
  fiona = await joinAs(app, owner.token, ws, 'Fiona Pinewood', 'member');
  nora = await joinAs(app, owner.token, ws, 'Nora Pinewood', 'member');
}, 240_000);
afterAll(async () => { await app.close(); });

describe('AC1 - an admin builds teams and shares spaces with them, over MCP', () => {
  it('create_team with members by NAME; update_team adds a person; share_with_team shares each space', async () => {
    // Both spaces start OPEN (their creator, the admin, is in no team); closing them is an ordinary update_space.
    for (const space of ['Pinewood Group HQ', 'Pinewood Foundation HQ']) {
      expect((await admin('update_space', { space, restricted: true })).isError).toBe(false);
    }
    const g = await admin('create_team', { name: 'Pinewood Group', members: ['Dara Pinewood'] });
    expect(g.isError, g.text).toBe(false);
    groupTeamId = g.json().id;
    expect(g.json()).toMatchObject({ name: 'Pinewood Group', member_count: 1, members: [{ user_id: dara.id, name: 'Dara Pinewood' }] });
    const f = await admin('create_team', { name: 'Pinewood Foundation' });
    foundTeamId = f.json().id;
    expect(f.json().member_count).toBe(0);
    const added = await admin('update_team', { team: 'Pinewood Foundation', add_members: [fiona.id] });
    expect(added.json()).toMatchObject({ member_count: 1, members: [{ user_id: fiona.id }] });

    const shareG = await admin('share_with_team', { team: 'Pinewood Group', space: 'Pinewood Group HQ', level: 'editor' });
    expect(shareG.isError, shareG.text).toBe(false);
    expect((await admin('share_with_team', { team: 'Pinewood Foundation', space: 'Pinewood Foundation HQ', level: 'editor' })).isError).toBe(false);

    // The same facts, read back through the REST API the tools sit on.
    const team = (await adm('GET', `/workspaces/${ws}/teams/${groupTeamId}`)).json();
    expect(team.member_ids).toEqual([dara.id]);
    expect(team.grants).toEqual([expect.objectContaining({ space_id: groupSpace, role: 'editor' })]);
  });

  it('list_teams shows every team, and one team with what it is shared with by name', async () => {
    const all = (await admin('list_teams')).json();
    expect(all.teams.map((t: { name: string }) => t.name).sort()).toEqual(['Pinewood Foundation', 'Pinewood Group']);
    const one = (await admin('list_teams', { team: 'pinewood group' })).json();
    expect(one.shared_with).toEqual([expect.objectContaining({ kind: 'space', name: 'Pinewood Group HQ', level: 'editor' })]);
  });

  it('get_effective_access explains Fiona: a team share on Foundation HQ, nothing on Group HQ', async () => {
    const who = (await admin('get_effective_access', { user: 'Fiona Pinewood' })).json();
    const space = (name: string) => who.spaces.find((s: { name: string }) => s.name === name);
    expect(space('Pinewood Foundation HQ').access).toMatchObject({ level: 'editor', source: { kind: 'team', team_name: 'Pinewood Foundation' } });
    expect(space('Pinewood Group HQ').access.level).toBeNull();
    const matrix = (await admin('get_effective_access')).json();
    expect(matrix.teams.map((t: { name: string }) => t.name).sort()).toEqual(['Pinewood Foundation', 'Pinewood Group']);
  });

  it('every team tool refuses a member (admin only), and a member\'s session is not even offered them', async () => {
    const c = await connect(fiona.token);
    try {
      const offered = (await c.listTools()).tools.map((t) => t.name);
      for (const t of ['list_teams', 'create_team', 'update_team', 'delete_team', 'share_with_team', 'get_effective_access']) expect(offered, t).not.toContain(t);
    } finally {
      await c.close();
    }
    // Called anyway (a client that cached the catalogue): refused, and what came back names no team or person.
    for (const [name, args] of [['list_teams', {}], ['get_effective_access', { user: dara.id }], ['create_team', { name: 'Sneaky' }], ['share_with_team', { team: 'Pinewood Group', space: 'Pinewood Group HQ', level: 'creator' }]] as const) {
      const r = await as(fiona.token, name, args);
      expect(r.isError, `${name}: ${r.text}`).toBe(true);
      expect(r.text).not.toContain('Pinewood Group"');
    }
    expect((await adm('GET', `/workspaces/${ws}/teams`)).json().data.map((t: { name: string }) => t.name)).not.toContain('Sneaky');
  });
});

describe('AC2 - a Foundation member\'s MCP session cannot list, search or read a Group-only space', () => {
  it('list_spaces, list_databases and the get_started workspace map name Foundation and never Group', async () => {
    for (const [name, args] of [['list_spaces', {}], ['list_databases', {}], ['get_started', {}]] as const) {
      const r = await as(fiona.token, name, args);
      expect(r.isError, `${name}: ${r.text}`).toBe(false);
      expect(r.text, name).toContain('Foundation');
      expect(r.text, name).not.toContain('Group HQ');
      expect(r.text, name).not.toContain('Group Budget');
    }
  });

  it('search never returns the Group record, and does return the Foundation one (the check is not vacuous)', async () => {
    expect((await as(fiona.token, 'search', { query: 'Group payroll' })).text).not.toContain(GROUP_SECRET);
    expect((await as(fiona.token, 'search', { query: 'Foundation grant' })).text).toContain(FOUND_SECRET);
    expect((await as(dara.token, 'search', { query: 'Group payroll' })).text).toContain(GROUP_SECRET);
  });

  it('every read of the Group database or its record is refused or empty, and carries no record text', async () => {
    const reads: Array<[string, Record<string, unknown>]> = [
      ['describe_database', { database: groupDb }],
      ['list_records', { database: groupDb }],
      ['query_records', { database: groupDb }],
      ['count_records', { database: groupDb }],
      ['get_record', { database: groupDb, record: groupRecord }],
      ['list_comments', { database: groupDb, record: groupRecord }],
      ['get_history', { database: groupDb, record: groupRecord }],
    ];
    for (const [name, args] of reads) {
      const r = await as(fiona.token, name, args);
      expect(r.text, name).not.toContain(GROUP_SECRET);
      // a count must not be a confident number about a database she cannot see: it is refused, not "0" or "1"
      if (name === 'count_records') expect(r.isError, `${name}: ${r.text}`).toBe(true);
    }
    // The positive control: a Group member reads the same things.
    expect((await as(dara.token, 'list_records', { database: groupDb })).text).toContain(GROUP_SECRET);
    expect((await as(dara.token, 'get_record', { database: groupDb, record: groupRecord })).text).toContain(GROUP_SECRET);
  });

  it('a member in NO team sees neither restricted space', async () => {
    const r = await as(nora.token, 'list_spaces');
    expect(r.text).not.toContain('Foundation HQ');
    expect(r.text).not.toContain('Group HQ');
  });
});

describe('what the tools change is what the next session sees', () => {
  it('share_with_team level "remove" takes the space away from the team\'s members, and sharing again gives it back', async () => {
    expect((await as(fiona.token, 'list_spaces')).text).toContain('Foundation HQ');
    expect((await admin('share_with_team', { team: 'Pinewood Foundation', space: 'Pinewood Foundation HQ', level: 'remove' })).json()).toMatchObject({ removed: true });
    expect((await as(fiona.token, 'list_spaces')).text).not.toContain('Foundation HQ');
    expect((await admin('share_with_team', { team: 'Pinewood Foundation', space: 'Pinewood Foundation HQ', level: 'viewer' })).isError).toBe(false);
    expect((await as(fiona.token, 'list_spaces')).text).toContain('Foundation HQ');
    // a lower level really is lower: a viewer cannot write to the Foundation database
    const write = await as(fiona.token, 'create_record', { database: foundDb, values: { name: 'Should not land' } });
    expect(write.isError, write.text).toBe(true);
    await admin('share_with_team', { team: 'Pinewood Foundation', space: 'Pinewood Foundation HQ', level: 'editor' });
    expect((await as(fiona.token, 'create_record', { database: foundDb, values: { name: 'Lands as editor' } })).isError).toBe(false);
  });

  it('update_team remove_members takes the team\'s access away from that person', async () => {
    expect((await admin('update_team', { team: 'Pinewood Foundation', add_members: ['Nora Pinewood'] })).json().member_count).toBe(2);
    expect((await as(nora.token, 'list_spaces')).text).toContain('Foundation HQ');
    expect((await admin('update_team', { team: 'Pinewood Foundation', remove_members: ['Nora Pinewood'] })).json().member_count).toBe(1);
    expect((await as(nora.token, 'list_spaces')).text).not.toContain('Foundation HQ');
  });

  it('an explicit No access (set outside MCP: it is a personal grant) wins over the team share, and get_effective_access names it', async () => {
    const set = await adm('POST', `/workspaces/${ws}/grants`, { user_id: fiona.id, space_id: foundSpace, role: 'none', overrides_teams: true });
    expect(set.statusCode).toBe(201);
    try {
      expect((await as(fiona.token, 'list_spaces')).text).not.toContain('Foundation HQ');
      expect((await as(fiona.token, 'search', { query: 'Foundation grant' })).text).not.toContain(FOUND_SECRET);
      const who = (await admin('get_effective_access', { user: fiona.id })).json();
      expect(who.spaces.find((s: { name: string }) => s.name === 'Pinewood Foundation HQ').access).toMatchObject({ level: null, source: { kind: 'exception', overrides_teams: true } });
      // list_grants: person rows by default, the exception visible with overrides_teams and role none; team rows only on request
      type Row = { user_id: string | null; team_id?: string | null; role: string; overrides_teams?: boolean };
      const rows = (r: { grants: Row[] | { data?: Row[]; grants?: Row[] } }): Row[] => (Array.isArray(r.grants) ? r.grants : (r.grants.data ?? r.grants.grants ?? []));
      const plain = rows((await admin('list_grants')).json());
      expect(plain.every((g) => g.user_id)).toBe(true);
      expect(plain).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'none', overrides_teams: true })]));
      const withTeams = rows((await admin('list_grants', { include_teams: true })).json());
      expect(withTeams.some((g) => !g.user_id && g.team_id)).toBe(true);
    } finally {
      const body = (await adm('GET', `/workspaces/${ws}/grants?user_id=${fiona.id}`)).json() as { grants?: Array<{ id: string }>; data?: Array<{ id: string }> } | Array<{ id: string }>;
      const grants = Array.isArray(body) ? body : (body.grants ?? body.data ?? []);
      for (const g of grants) await adm('DELETE', `/workspaces/${ws}/grants/${g.id}`);
    }
    expect((await as(fiona.token, 'list_spaces')).text).toContain('Foundation HQ');
  });
});

describe('get_effective_access names a plain personal grant "person" and only a flagged one "exception"', () => {
  it('a plain grant is source person; the same grant with overrides_teams is source exception', async () => {
    const set = await adm('POST', `/workspaces/${ws}/grants`, { user_id: nora.id, space_id: groupSpace, role: 'viewer' });
    expect(set.statusCode).toBe(201);
    const grantId = set.json().id as string;
    const src = async () => (await admin('get_effective_access', { user: nora.id })).json().spaces.find((x: { name: string }) => x.name === 'Pinewood Group HQ').access;
    try {
      expect(await src()).toMatchObject({ level: 'viewer', source: { kind: 'person' } });
      await adm('DELETE', `/workspaces/${ws}/grants/${grantId}`);
      expect((await adm('POST', `/workspaces/${ws}/grants`, { user_id: nora.id, space_id: groupSpace, role: 'viewer', overrides_teams: true })).statusCode).toBe(201);
      expect(await src()).toMatchObject({ level: 'viewer', source: { kind: 'exception', overrides_teams: true } });
    } finally {
      const body = (await adm('GET', `/workspaces/${ws}/grants?user_id=${nora.id}`)).json() as { grants?: Array<{ id: string }>; data?: Array<{ id: string }> } | Array<{ id: string }>;
      for (const g of Array.isArray(body) ? body : (body.grants ?? body.data ?? [])) await adm('DELETE', `/workspaces/${ws}/grants/${g.id}`);
    }
  });
});

describe('the new-space rule, through create_space', () => {
  it('a member in a team creates a space: it is restricted and the creator\'s team holds it at editor; another team does not see it', async () => {
    const made = await as(fiona.token, 'create_space', { name: 'Pinewood Foundation Notes' });
    expect(made.isError, made.text).toBe(false);
    const id = made.json().id as string;
    expect((await adm('GET', `/workspaces/${ws}/spaces`)).json().find((s: { id: string }) => s.id === id).restricted).toBe(true);
    const team = (await adm('GET', `/workspaces/${ws}/teams/${foundTeamId}`)).json();
    expect(team.grants).toEqual(expect.arrayContaining([expect.objectContaining({ space_id: id, role: 'editor' })]));
    expect((await as(fiona.token, 'list_spaces')).text).toContain('Foundation Notes');
    expect((await as(dara.token, 'list_spaces')).text).not.toContain('Foundation Notes');
  });

  it('a member in no team creates an open space everyone can see', async () => {
    const made = await as(nora.token, 'create_space', { name: 'Pinewood Commons' });
    expect(made.isError, made.text).toBe(false);
    expect((await adm('GET', `/workspaces/${ws}/spaces`)).json().find((s: { id: string }) => s.id === made.json().id).restricted).toBe(false);
    expect((await as(dara.token, 'list_spaces')).text).toContain('Pinewood Commons');
  });
});

describe('delete_team', () => {
  it('without confirm: true deletes nothing; with it, the team and its shares go and its members lose what it gave', async () => {
    const refused = await admin('delete_team', { team: 'Pinewood Group' });
    expect(refused.isError).toBe(true);
    expect((await adm('GET', `/workspaces/${ws}/teams`)).json().data.map((t: { name: string }) => t.name)).toContain('Pinewood Group');
    expect((await as(dara.token, 'list_spaces')).text).toContain('Group HQ');
    const done = await admin('delete_team', { team: 'Pinewood Group', confirm: true });
    expect(done.json()).toMatchObject({ deleted: true });
    expect((await as(dara.token, 'list_spaces')).text).not.toContain('Group HQ');
  });
});
