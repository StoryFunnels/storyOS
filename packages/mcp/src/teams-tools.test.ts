import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
import { EXCLUDED, findRule } from './coverage.js';
import { ANNOTATIONS } from './tool-annotations.js';
import type { Ctx, EffectiveScope } from './client.js';

/**
 * Ticket #1428 - MCP tools for teams and effective access.
 *
 * The access DECISIONS are the API's (ticket #1425) and are proven through the real server in apps/api/test/teams-mcp-tools.test.ts. This
 * file proves what only this package can: what each tool sends, that it changes nothing when it refuses, that the scope gate hides the tools
 * from a token below admin, that the human-only line for personal grants and invites did not move, and that the descriptions say what the
 * API does (and name only tools that exist).
 */
const TEAM_TOOLS = ['list_teams', 'create_team', 'update_team', 'delete_team', 'share_with_team', 'get_effective_access'] as const;

type Call = { method: string; path: string; params?: unknown; body?: unknown };
type Result = { content: Array<{ text: string }>; isError?: boolean };

function harness(scope: EffectiveScope['scope'] = 'admin') {
  const calls: Call[] = [];
  const handlers = new Map<string, (a: unknown) => Promise<Result>>();
  const descriptions = new Map<string, string>();
  let teams = [
    { id: 't-found', name: 'Foundation', member_ids: ['u-fiona'], member_count: 1 },
    { id: 't-group', name: 'Group', member_ids: [], member_count: 0 },
  ];
  const grants = [{ id: 'g-1', space_id: 's-found', database_id: null, role: 'editor' }];
  const members = [
    { user: { id: 'u-fiona', name: 'Fiona Foundation' } },
    { user: { id: 'u-dara', name: 'Dara Group' } },
  ];
  const record = (method: string) => async (path: string, opts?: { params?: unknown; body?: unknown }) => {
    calls.push({ method, path, params: opts?.params, body: opts?.body });
    if (method === 'GET') {
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Pinewood' }] };
      if (path.endsWith('/members')) return { data: members };
      if (path.endsWith('/teams')) return { data: { data: teams } };
      if (path.endsWith('/teams/{team}')) {
        const id = (opts?.params as { path: { team: string } }).path.team;
        return { data: { ...teams.find((t) => t.id === id)!, grants } };
      }
      if (path.endsWith('/spaces')) return { data: [{ id: 's-found', name: 'Foundation HQ', slug: 'foundation_hq' }, { id: 's-group', name: 'Group HQ', slug: 'group_hq' }] };
      if (path.endsWith('/access/matrix')) return { data: { teams: [], spaces: [], exceptions: [] } };
      if (path.endsWith('/access/people/{user}')) return { data: { user_id: 'x', spaces: [] } };
      return { data: [] };
    }
    if (method === 'POST' && path.endsWith('/teams')) {
      const body = opts!.body as { name: string; user_ids?: string[] };
      return { data: { id: 't-new', name: body.name, member_ids: body.user_ids ?? [], member_count: (body.user_ids ?? []).length } };
    }
    if (method === 'DELETE' && path.endsWith('/teams/{team}')) return { data: { deleted: true, grants_removed: 1 } };
    if (method === 'POST' && path.endsWith('/grants')) return { data: { id: 'g-new', team_id: 't-found', ...(opts!.body as object) } };
    return { data: { ok: true } };
  };
  const client = { GET: record('GET'), POST: record('POST'), PATCH: record('PATCH'), PUT: record('PUT'), DELETE: record('DELETE') };
  const notes = registerTools(
    { registerTool: (n: string, c: { description?: string }, h: never) => { handlers.set(n, h as never); descriptions.set(n, c.description ?? ''); } } as never,
    { client: client as never, baseUrl: 'http://t', token: 't' } as Ctx,
    { scope, allowRunButton: true },
  );
  /** The same tools over the real MCP transport, so the declared input schema is enforced the way a client meets it. */
  const wire = async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerTools(server, { client: client as never, baseUrl: 'http://t', token: 't' } as Ctx, { scope, allowRunButton: true });
    const c = new Client({ name: 'probe', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), c.connect(b)]);
    return c;
  };
  const call = async (name: string, args: Record<string, unknown>) => handlers.get(name)!({ workspace: 'Pinewood', ...args });
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return { call, calls, writes, handlers, descriptions, notes, wire, setTeams: (t: typeof teams) => (teams = t) };
}
const say = (r: Result) => r.content[0]!.text;

describe('ticket #1428 - who is offered the team tools', () => {
  it('an admin-scoped token is offered all six', () => {
    const { handlers } = harness('admin');
    for (const t of TEAM_TOOLS) expect(handlers.has(t), t).toBe(true);
  });
  it('a write- or read-scoped token is offered none of them, reads included (who is in which team is the access model)', () => {
    for (const scope of ['write', 'read'] as const) {
      const { handlers } = harness(scope);
      for (const t of TEAM_TOOLS) expect(handlers.has(t), `${t} @ ${scope}`).toBe(false);
    }
  });
  it('every one carries an annotation and the destructive ones say so (a tool that removes access is not annotated as additive)', () => {
    for (const t of TEAM_TOOLS) expect(ANNOTATIONS[t], t).toBeDefined();
    expect(ANNOTATIONS.list_teams).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(ANNOTATIONS.get_effective_access).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(ANNOTATIONS.create_team).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    for (const t of ['update_team', 'delete_team', 'share_with_team'] as const) expect(ANNOTATIONS[t], t).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe('ticket #1428 - create_team, update_team, delete_team', () => {
  it('create_team turns member NAMES into user ids and sends them with the name', async () => {
    const h = harness();
    const r = await h.call('create_team', { name: 'Foundation 2', members: ['Dara Group', 'u-fiona'] });
    expect(r.isError).toBeUndefined();
    expect(h.writes()).toEqual([expect.objectContaining({ method: 'POST', path: '/api/v1/workspaces/{ws}/teams', body: { name: 'Foundation 2', user_ids: ['u-dara', 'u-fiona'] } })]);
    expect(JSON.parse(say(r))).toMatchObject({ name: 'Foundation 2', member_count: 2, members: [{ user_id: 'u-dara', name: 'Dara Group' }, { user_id: 'u-fiona', name: 'Fiona Foundation' }] });
  });

  it('a person who matches nobody stops the call BEFORE anything is written', async () => {
    const h = harness();
    const r = await h.call('update_team', { team: 'Foundation', add_members: ['Dara Group', 'Nobody Atall'], rename_to: 'Renamed' });
    expect(r.isError).toBe(true);
    expect(h.writes()).toEqual([]);
  });

  it('update_team renames, adds and removes with one write per change, and says who was not in the team', async () => {
    const h = harness();
    const r = await h.call('update_team', { team: 'foundation', rename_to: 'Foundation EU', add_members: ['Dara Group'], remove_members: ['Fiona Foundation'] });
    expect(r.isError).toBeUndefined();
    expect(h.writes().map((c) => `${c.method} ${c.path}`)).toEqual([
      'PATCH /api/v1/workspaces/{ws}/teams/{team}',
      'POST /api/v1/workspaces/{ws}/teams/{team}/members',
      'DELETE /api/v1/workspaces/{ws}/teams/{team}/members/{user}',
    ]);
    const h2 = harness();
    const r2 = await h2.call('update_team', { team: 'Foundation', remove_members: ['Dara Group'] });
    expect(h2.writes()).toEqual([]);
    expect(JSON.parse(say(r2))).toMatchObject({ not_in_team: ['u-dara'] });
  });

  it('the same person in add_members and remove_members, and a call that changes nothing, are refused without a write', async () => {
    const h = harness();
    expect((await h.call('update_team', { team: 'Foundation', add_members: ['Dara Group'], remove_members: ['Dara Group'] })).isError).toBe(true);
    expect((await h.call('update_team', { team: 'Foundation' })).isError).toBe(true);
    expect(h.writes()).toEqual([]);
  });

  it('an ambiguous or unknown team name is an error that lists the teams, never a guess', async () => {
    const h = harness();
    h.setTeams([
      { id: 'a', name: 'Same', member_ids: [], member_count: 0 },
      { id: 'b', name: 'same', member_ids: [], member_count: 0 },
    ]);
    const amb = await h.call('share_with_team', { team: 'Same', space: 'Group HQ', level: 'viewer' });
    expect(amb.isError).toBe(true);
    expect(say(amb)).toMatch(/matches 2 teams/);
    const none = await h.call('delete_team', { team: 'Nope', confirm: true });
    expect(say(none)).toMatch(/No team matches "Nope"/);
    expect(h.writes()).toEqual([]);
  });

  it('delete_team without confirm: true deletes nothing and says what would go; with it, one DELETE', async () => {
    const h = harness();
    for (const confirm of [undefined, false]) {
      const r = await h.call('delete_team', { team: 'Foundation', ...(confirm === undefined ? {} : { confirm }) });
      expect(r.isError).toBe(true);
      expect(say(r)).toMatch(/cannot be undone/);
    }
    expect(h.writes()).toEqual([]);
    await h.call('delete_team', { team: 'Foundation', confirm: true });
    expect(h.writes().map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /api/v1/workspaces/{ws}/teams/{team}']);
  });
});

describe('ticket #1428 - share_with_team and the reads', () => {
  it('shares a space at a level with the space id, and a database with the database id', async () => {
    const h = harness();
    await h.call('share_with_team', { team: 'Foundation', space: 'Group HQ', level: 'viewer' });
    expect(h.writes()[0]).toMatchObject({ method: 'POST', path: '/api/v1/workspaces/{ws}/teams/{team}/grants', body: { space_id: 's-group', role: 'viewer' } });
  });

  it('exactly one of space and database', async () => {
    const h = harness();
    expect((await h.call('share_with_team', { team: 'Foundation', level: 'viewer' })).isError).toBe(true);
    expect((await h.call('share_with_team', { team: 'Foundation', space: 'Group HQ', database: 'x', level: 'viewer' })).isError).toBe(true);
    expect(h.writes()).toEqual([]);
  });

  it('level "none" is not offered (a team never holds No access: that is a personal exception)', async () => {
    const h = harness();
    const c = await h.wire();
    const r = (await c.callTool({ name: 'share_with_team', arguments: { workspace: 'Pinewood', team: 'Foundation', space: 'Group HQ', level: 'none' } })) as Result;
    expect(r.isError).toBe(true);
    expect(h.writes()).toEqual([]);
  });

  it('"remove" finds the team\'s own share on that space and deletes that one grant; with none held it reports so and writes nothing', async () => {
    const h = harness();
    const r = await h.call('share_with_team', { team: 'Foundation', space: 'Foundation HQ', level: 'remove' });
    expect(JSON.parse(say(r))).toMatchObject({ removed: true });
    expect(h.writes()).toEqual([expect.objectContaining({ method: 'DELETE', path: '/api/v1/workspaces/{ws}/teams/{team}/grants/{grant}', params: { path: { ws: 'ws-1', team: 't-found', grant: 'g-1' } } })]);
    const h2 = harness();
    const none = await h2.call('share_with_team', { team: 'Foundation', space: 'Group HQ', level: 'remove' });
    expect(JSON.parse(say(none))).toMatchObject({ removed: false });
    expect(h2.writes()).toEqual([]);
  });

  it('list_teams reads only; one team shows what it is shared with by NAME', async () => {
    const h = harness();
    const one = JSON.parse(say(await h.call('list_teams', { team: 'Foundation' })));
    expect(one.shared_with).toEqual([expect.objectContaining({ kind: 'space', name: 'Foundation HQ', level: 'editor' })]);
    expect(h.writes()).toEqual([]);
  });

  it('get_effective_access reads the matrix without `user`, one person with it (a name is resolved to the id)', async () => {
    const h = harness();
    await h.call('get_effective_access', {});
    await h.call('get_effective_access', { user: 'Dara Group' });
    const paths = h.calls.filter((c) => c.path.includes('/access/')).map((c) => `${c.method} ${c.path}`);
    expect(paths).toEqual(['GET /api/v1/workspaces/{ws}/access/matrix', 'GET /api/v1/workspaces/{ws}/access/people/{user}']);
    expect(h.calls.find((c) => c.path.endsWith('/access/people/{user}'))!.params).toEqual({ path: { ws: 'ws-1', user: 'u-dara' } });
    expect(h.writes()).toEqual([]);
  });

  it('list_grants sends include_teams only when asked, so the default stays person rows', async () => {
    const h = harness();
    await h.call('list_grants', {});
    await h.call('list_grants', { include_teams: true, user: 'u-dara' });
    const q = h.calls.filter((c) => c.path.endsWith('/grants')).map((c) => (c.params as { query: unknown }).query);
    expect(q).toEqual([{}, { user_id: 'u-dara', include_teams: true }]);
  });
});

describe('ticket #1428 - the human-only line did not move', () => {
  const key = (m: string, p: string) => `${m} /api/v1/workspaces/{ws}${p}`;
  it('personal grants, invites and workspace members are still excluded', () => {
    for (const k of [
      key('POST', '/grants'),
      key('DELETE', '/grants/{grant}'),
      key('POST', '/invites'),
      key('PATCH', '/invites/{invite}'),
      key('DELETE', '/invites/{invite}'),
      key('PATCH', '/members/{member}'),
      key('DELETE', '/members/{member}'),
      key('PUT', '/access/people/{user}'),
    ]) {
      expect(findRule(k, EXCLUDED), k).toBeTruthy();
    }
  });
  it('team membership and team shares are not excluded (the tools reach them), and the bulk replace-whole routes are excluded with a reason', () => {
    for (const k of [key('POST', '/teams/{team}/members'), key('DELETE', '/teams/{team}/members/{user}'), key('POST', '/teams/{team}/grants'), key('DELETE', '/teams/{team}/grants/{grant}')]) {
      expect(findRule(k, EXCLUDED), k).toBeUndefined();
    }
    for (const k of [key('PUT', '/teams/{team}/members'), key('PUT', '/teams/{team}/access')]) {
      expect(findRule(k, EXCLUDED)?.reason, k).toMatch(/update_team|share_with_team/);
    }
  });
});

describe('ticket #1428 - the descriptions say what the API does', () => {
  const { descriptions, handlers, notes } = harness();
  // The listed lead plus, where the description was shortened for tools/list, the full text get_started returns: a claim in either is a claim.
  const text = (t: string) => `${descriptions.get(t)!}\n${notes.get(t) ?? ''}`;
  const registered = new Set(handlers.keys());
  // API words that look like tool names but are parameters or response fields.
  const WORDS = new Set(['overrides_teams', 'include_teams', 'rename_to', 'add_members', 'remove_members', 'user_id', 'team_id']);

  it('the team rule: a share adds up on a restricted space, and an open one is already open', () => {
    expect(text('list_teams')).toMatch(/shared with spaces and databases at a level/);
    expect(text('share_with_team')).toMatch(/restricted/);
    expect(text('share_with_team')).toMatch(/open one is already open to every member/);
  });

  it('the explicit exception: overrides_teams, a lower level, and No access as level none', () => {
    expect(text('get_effective_access')).toMatch(/overrides_teams/);
    expect(text('get_effective_access')).toMatch(/personal grant \(person\)/);
    expect(text('get_effective_access')).toMatch(/No access/);
    expect(text('get_effective_access')).toMatch(/level none/);
    expect(text('list_grants')).toMatch(/overrides_teams/);
    expect(text('list_grants')).toMatch(/"No access"/);
    expect(text('share_with_team')).toMatch(/overrides_teams/);
  });

  it('the new-space default, on create_space: restricted and shared with the creator\'s teams at editor; no team means open', () => {
    expect(text('create_space')).toMatch(/belongs to teams/);
    expect(text('create_space')).toMatch(/restricted/);
    expect(text('create_space')).toMatch(/at editor/);
    expect(text('create_space')).toMatch(/in no team gets an open space/);
  });

  it('invites show their teams and exceptions', () => {
    expect(text('list_invites')).toMatch(/team ids/);
    expect(text('list_invites')).toMatch(/exceptions/);
  });

  it('list_grants says it lists PERSONAL grants and that team rows need include_teams (it does: the API default is person rows)', () => {
    expect(text('list_grants')).toMatch(/Personal grants/);
    expect(text('list_grants')).toMatch(/include_teams/);
  });

  it('no description says access cannot be changed at all, now that a team can', () => {
    for (const t of ['list_members', 'list_grants', 'list_invites']) {
      expect(text(t), t).not.toMatch(/cannot invite, remove, or change anyone's access/);
      expect(text(t), t).not.toMatch(/no tool at any scope/);
    }
    expect(text('list_members')).toMatch(/update_team/);
  });

  it('every tool name these descriptions mention is a registered tool (a description that names a tool that is not there is a false claim)', () => {
    for (const t of [...TEAM_TOOLS, 'list_grants', 'list_invites', 'list_members', 'create_space']) {
      const names = text(t).match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
      const unknown = names.filter((n) => !registered.has(n) && !WORDS.has(n));
      expect(unknown, `${t} names ${unknown.join(', ')}`).toEqual([]);
    }
  });
});
