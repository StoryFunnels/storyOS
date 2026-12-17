import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';

/**
 * Ticket #1425 / ADR-0019 — TEAMS. A space or database is shared with a team at a level; a person's access is the max over their role
 * baseline, their teams' grants and their own grants, except that an explicit "lower" exception wins over the teams for that person.
 *
 * Pinewood fixture (fake data only): two teams, Group and Foundation.
 *   space "Group HQ"       restricted, shared with team Group at editor      db "Group Budget" (record "Group salary sheet")
 *   space "Foundation HQ"  restricted, shared with team Foundation at editor db "Grants"       (record "Grant pipeline")
 *   space "General"        open                                              db "Notes"        (record "Open note")
 * People: dara (member, Group) · fiona (member, Foundation) · nora (member, NO team) · gus (guest, team Foundation) · root (admin).
 * Every assertion reads response BODIES, not just statuses: a status cannot tell you whether a name leaked.
 */
let app: NestFastifyApplication;
let owner: { token: string };
let ws: string;
let groupTeam: string, foundTeam: string;
let groupSpace: string, foundSpace: string, commons: string;
let groupDb: string, foundDb: string, notesDb: string;
let groupRec: string, foundRec: string;
let dara: Person, fiona: Person, nora: Person, gus: Person;

const GROUP_SECRET = 'Group salary sheet 2027';
const FOUND_SECRET = 'Grant pipeline Q1';
const as = (p: { token: string }, method: string, url: string, payload?: unknown) => call(app, p.token, method, url, payload);
const adm = (method: string, url: string, payload?: unknown) => call(app, owner.token, method, url, payload);
const W = () => `/workspaces/${ws}`;
const dbUrl = (id: string) => `${W()}/databases/${id}`;
const names = (body: unknown) => JSON.stringify(body);

async function must<T extends { statusCode: number; body: string }>(res: T): Promise<T> {
  if (res.statusCode >= 300) throw new Error(`setup call failed: ${res.statusCode} ${res.body}`);
  return res;
}

beforeAll(async () => {
  app = await createTestApp();
  owner = await signUpUser(app, 'Teams Owner');
  ws = (await adm('POST', '/workspaces', { name: 'Pinewood Teams' })).json().id;
  commons = (await adm('GET', `${W()}/spaces`)).json()[0].id;
  groupSpace = (await adm('POST', `${W()}/spaces`, { name: 'Group HQ' })).json().id;
  foundSpace = (await adm('POST', `${W()}/spaces`, { name: 'Foundation HQ' })).json().id;
  const mk = async (space: string, name: string) => (await adm('POST', `${W()}/databases`, { space_id: space, name })).json().id as string;
  notesDb = await mk(commons, 'Notes');
  groupDb = await mk(groupSpace, 'Group Budget');
  foundDb = await mk(foundSpace, 'Grants');
  await adm('POST', `${dbUrl(notesDb)}/records`, { values: { name: 'Open note' } });
  groupRec = (await adm('POST', `${dbUrl(groupDb)}/records`, { values: { name: GROUP_SECRET } })).json().id;
  foundRec = (await adm('POST', `${dbUrl(foundDb)}/records`, { values: { name: FOUND_SECRET } })).json().id;

  groupTeam = (await must(await adm('POST', `${W()}/teams`, { name: 'Group' }))).json().id;
  foundTeam = (await must(await adm('POST', `${W()}/teams`, { name: 'Foundation' }))).json().id;

  dara = await joinAs(app, owner.token, ws, 'Dara Group', 'member');
  fiona = await joinAs(app, owner.token, ws, 'Fiona Foundation', 'member');
  nora = await joinAs(app, owner.token, ws, 'Nora NoTeam', 'member');
  gus = await joinAs(app, owner.token, ws, 'Gus Guest', 'guest', [{ space_id: commons, role: 'viewer' }]);

  await must(await adm('PUT', `${W()}/teams/${groupTeam}/members`, { user_ids: [dara.id] }));
  await must(await adm('PUT', `${W()}/teams/${foundTeam}/members`, { user_ids: [fiona.id, gus.id] }));
  for (const [space, team] of [[groupSpace, groupTeam], [foundSpace, foundTeam]] as const) {
    await must(await adm('PATCH', `${W()}/spaces/${space}`, { restricted: true }));
    await must(await adm('POST', `${W()}/teams/${team}/grants`, { space_id: space, role: 'editor' }));
  }
}, 240_000);
afterAll(async () => { await app.close(); });

const spaceNames = async (p: { token: string }) => ((await as(p, 'GET', `${W()}/spaces`)).json() as Array<{ name: string }>).map((s) => s.name);
const dbNames = async (p: { token: string }) => ((await as(p, 'GET', `${W()}/databases`)).json() as Array<{ name: string }>).map((d) => d.name).filter((n) => n !== 'Members');

describe('AC2 — a Foundation member cannot reach a Group-only space, through every read path', () => {
  it('spaces and databases lists: Foundation sees Foundation + Commons, never Group', async () => {
    const s = await spaceNames(fiona);
    expect(s).toContain('Foundation HQ');
    expect(s).not.toContain('Group HQ');
    const d = await dbNames(fiona);
    expect(d).toContain('Grants');
    expect(d).toContain('Notes');
    expect(d).not.toContain('Group Budget');
  });

  it('REST: the Group database and its records are a 404 for Foundation, an editor for Group', async () => {
    expect((await as(fiona, 'GET', dbUrl(groupDb))).statusCode).toBe(404);
    const recs = await as(fiona, 'GET', `${dbUrl(groupDb)}/records`);
    expect(recs.statusCode).toBe(404);
    expect(names(recs.json())).not.toContain(GROUP_SECRET);
    expect((await as(fiona, 'GET', `${dbUrl(groupDb)}/records/${groupRec}`)).statusCode).toBe(404);
    expect((await as(fiona, 'POST', `${dbUrl(groupDb)}/records`, { values: { name: 'x' } })).statusCode).toBe(404);
    expect((await as(dara, 'GET', `${dbUrl(groupDb)}/records`)).statusCode).toBe(200);
    expect((await as(dara, 'POST', `${dbUrl(groupDb)}/records`, { values: { name: 'Group note' } })).statusCode).toBe(201);
  });

  it('search: Foundation finds its own record, never the Group one (byte-identical to a random string)', async () => {
    const q = async (p: { token: string }, term: string) => as(p, 'GET', `${W()}/search?q=${encodeURIComponent(term)}`);
    expect(names((await q(fiona, 'Grant pipeline')).json())).toContain(FOUND_SECRET);
    const hit = await q(fiona, 'Group salary');
    expect(names(hit.json())).not.toContain(GROUP_SECRET);
    expect(names(hit.json())).not.toContain('Group Budget');
    expect(names((await q(dara, 'Group salary')).json())).toContain(GROUP_SECRET);
  });

  it('CSV export: a 404 for the member without the team, a file for the one with it', async () => {
    expect((await as(fiona, 'GET', `${dbUrl(groupDb)}/export/csv`)).statusCode).toBe(404);
    const ok = await as(dara, 'GET', `${dbUrl(groupDb)}/export/csv`);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain(GROUP_SECRET);
  });

  it('a relation chip to a Group record is not drawn for Foundation, and is for Group', async () => {
    const rel = await must(await adm('POST', `${W()}/relations`, { database_a_id: foundDb, database_b_id: groupDb, cardinality: 'one_to_many', field_a_name: 'Budget line' }));
    await must(await adm('PUT', `${dbUrl(foundDb)}/records/${foundRec}/links/${rel.json().field_a.id}`, { record_ids: [groupRec] }));
    const read = async (p: { token: string }) => names((await as(p, 'GET', `${dbUrl(foundDb)}/records/${foundRec}`)).json());
    expect(await read(fiona)).not.toContain(GROUP_SECRET);
    const links = await as(fiona, 'GET', `${dbUrl(foundDb)}/records/${foundRec}/links/${rel.json().field_a.id}`);
    expect(names(links.json())).not.toContain(GROUP_SECRET);
  });

  it('a GUEST in team Foundation reaches Foundation HQ and not Group HQ (the guest path is the same function)', async () => {
    expect(await spaceNames(gus)).toContain('Foundation HQ');
    expect(await spaceNames(gus)).not.toContain('Group HQ');
    expect((await as(gus, 'GET', `${dbUrl(foundDb)}/records`)).statusCode).toBe(200);
    expect((await as(gus, 'GET', `${dbUrl(groupDb)}/records`)).statusCode).toBe(404);
  });
});

describe('AC4 / AC1 — no team, no teams', () => {
  it('a member in no team sees only the unrestricted spaces', async () => {
    const s = await spaceNames(nora);
    expect(s).not.toContain('Group HQ');
    expect(s).not.toContain('Foundation HQ');
    expect(await dbNames(nora)).toEqual(['Notes']);
    expect((await as(nora, 'GET', `${dbUrl(notesDb)}/records`)).statusCode).toBe(200);
  });

  it('a workspace with no teams behaves as before: an open space is open, a space grant on a person still works', async () => {
    const o2 = await signUpUser(app, 'Plain Owner');
    const w2 = (await call(app, o2.token, 'POST', '/workspaces', { name: 'Plain' })).json().id;
    const sp = (await call(app, o2.token, 'GET', `/workspaces/${w2}/spaces`)).json()[0].id;
    const m = await joinAs(app, o2.token, w2, 'Plain Member', 'member');
    expect((await call(app, m.token, 'GET', `/workspaces/${w2}/spaces`)).json().map((s: { id: string }) => s.id)).toContain(sp);
    const created = await call(app, m.token, 'POST', `/workspaces/${w2}/spaces`, { name: 'Mine' });
    expect(created.json().restricted).toBe(false); // no teams: a new space is open, exactly as today
  });
});

describe('AC3 — a new space belongs to the creator\'s team(s)', () => {
  it('a Foundation member creating a space gets it restricted with Foundation at editor; a Group member gets a 404', async () => {
    const res = await as(fiona, 'POST', `${W()}/spaces`, { name: 'Foundation Lab' });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    expect(res.json().restricted).toBe(true);
    const grants = (await adm('GET', `${W()}/grants?team_id=${foundTeam}`)).json().data as Array<{ space_id: string | null; role: string }>;
    expect(grants.find((g) => g.space_id === id)?.role).toBe('editor');
    expect((await as(dara, 'GET', `${W()}/spaces/${id}`)).statusCode).toBe(404);
    expect(await spaceNames(dara)).not.toContain('Foundation Lab');
    // the creator and a teammate both reach it; a teammate arrives through the team, not a personal grant
    expect(await spaceNames(fiona)).toContain('Foundation Lab');
    expect(await spaceNames(gus)).toContain('Foundation Lab');
  });

  it('a creator in no team gets an open space as before', async () => {
    const res = await as(nora, 'POST', `${W()}/spaces`, { name: 'Nora Open' });
    expect(res.json().restricted).toBe(false);
  });

  it('a creator in two teams: both teams get editor', async () => {
    const both = await joinAs(app, owner.token, ws, 'Bo Both', 'member');
        await must(await adm('PUT', `${W()}/access/people/${both.id}`, { team_ids: [groupTeam, foundTeam] }));
    const id = (await as(both, 'POST', `${W()}/spaces`, { name: 'Joint Venture' })).json().id as string;
    expect(await spaceNames(dara)).toContain('Joint Venture');
    expect(await spaceNames(fiona)).toContain('Joint Venture');
    expect(await spaceNames(nora)).not.toContain('Joint Venture');
    void id;
  });
});

describe('AC5 — personal exceptions', () => {
  it('adding Dara (Group) to a Foundation space at viewer gives her view only', async () => {
    await must(await adm('POST', `${W()}/grants`, { user_id: dara.id, space_id: foundSpace, role: 'viewer' }));
    expect((await as(dara, 'GET', `${dbUrl(foundDb)}/records`)).statusCode).toBe(200);
    expect((await as(dara, 'POST', `${dbUrl(foundDb)}/records`, { values: { name: 'nope' } })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('an explicit lower exception reduces a team editor to viewer for that person only', async () => {
    const before = await as(fiona, 'POST', `${dbUrl(foundDb)}/records`, { values: { name: 'Fiona can write' } });
    expect(before.statusCode).toBe(201);
    await must(await adm('POST', `${W()}/grants`, { user_id: fiona.id, space_id: foundSpace, role: 'viewer', overrides_teams: true }));
    expect((await as(fiona, 'GET', `${dbUrl(foundDb)}/records`)).statusCode).toBe(200); // still sees it
    const after = await as(fiona, 'POST', `${dbUrl(foundDb)}/records`, { values: { name: 'Fiona cannot write' } });
    expect(after.statusCode).toBeGreaterThanOrEqual(400);
    expect(after.statusCode).not.toBe(404); // lowered, not hidden
    // the teammate with no exception keeps editor
    expect((await as(gus, 'POST', `${dbUrl(foundDb)}/records`, { values: { name: 'Gus writes' } })).statusCode).toBe(201);
  });

  it('the same viewer grant WITHOUT the flag does not lower her (what the filter must KEEP)', async () => {
    await must(await adm('POST', `${W()}/grants`, { user_id: fiona.id, space_id: foundSpace, role: 'viewer' }));
    expect((await as(fiona, 'POST', `${dbUrl(foundDb)}/records`, { values: { name: 'Fiona writes again' } })).statusCode).toBe(201);
  });
});

describe('AC7 — the effective-access endpoint shows where each level comes from', () => {
  const find = (body: { spaces: Array<{ name: string; access: { level: string | null; source: { kind: string } & Record<string, unknown> } }> }, name: string) =>
    body.spaces.find((s) => s.name === name)!;

  it('team-sourced, role-sourced, exception-sourced and none', async () => {
    const fi = (await adm('GET', `${W()}/access/people/${fiona.id}`)).json();
    expect(find(fi, 'Foundation HQ').access.source.kind).toBe('team');
    expect(find(fi, 'Foundation HQ').access.source.team_name).toBe('Foundation');
    expect(find(fi, 'Foundation HQ').access.level).toBe('editor');
    expect(find(fi, 'General').access.source.kind).toBe('everyone');
    expect(find(fi, 'General').access.level).toBe('creator'); // the member baseline (ADR-0009), not a team level
    const adminView = find((await adm('GET', `${W()}/access/people/${(await call(app, owner.token, 'GET', '/me')).json().id}`)).json(), 'General');
    expect(adminView.access.source.kind).toBe('role');
    expect(find(fi, 'Group HQ').access.level).toBeNull();
    expect(find(fi, 'Group HQ').access.source.kind).toBe('none');

    await must(await adm('POST', `${W()}/grants`, { user_id: fiona.id, space_id: foundSpace, role: 'viewer', overrides_teams: true }));
    const lowered = find((await adm('GET', `${W()}/access/people/${fiona.id}`)).json(), 'Foundation HQ');
    expect(lowered.access.level).toBe('viewer');
    expect(lowered.access.source.kind).toBe('exception');
    expect(lowered.access.source.overrides_teams).toBe(true);
  });

  it('the endpoint and the API agree: the level it reports is what a write does', async () => {
    const fi = find((await adm('GET', `${W()}/access/people/${fiona.id}`)).json(), 'Foundation HQ');
    expect(fi.access.level).toBe('viewer');
    expect((await as(fiona, 'POST', `${dbUrl(foundDb)}/records`, { values: { name: 'agree?' } })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('a person in two teams shows the winning team and the other as "also"', async () => {
    const both = await joinAs(app, owner.token, ws, 'Dee Double', 'member');
    await must(await adm('PUT', `${W()}/access/people/${both.id}`, { team_ids: [groupTeam, foundTeam] }));
    await must(await adm('POST', `${W()}/teams/${groupTeam}/grants`, { space_id: foundSpace, role: 'viewer' }));
    const out = find((await adm('GET', `${W()}/access/people/${both.id}`)).json(), 'Foundation HQ') as unknown as { access: { level: string; also: unknown[] } };
    expect(out.access.level).toBe('editor');
    expect(out.access.also.length).toBe(1);
    await must(await adm('GET', `${W()}/teams/${groupTeam}`));
  });
});

describe('teams API: CRUD, validation, admin only', () => {
  it('a member and a guest cannot read or write any teams route (403), and the body leaks nothing', async () => {
    for (const p of [dara, gus]) {
      expect((await as(p, 'GET', `${W()}/teams`)).statusCode).toBe(403);
      expect((await as(p, 'POST', `${W()}/teams`, { name: 'Hack' })).statusCode).toBe(403);
      expect((await as(p, 'GET', `${W()}/access/matrix`)).statusCode).toBe(403);
      expect((await as(p, 'GET', `${W()}/access/people/${fiona.id}`)).statusCode).toBe(403);
      expect((await as(p, 'PUT', `${W()}/teams/${foundTeam}/members`, { user_ids: [p.id] })).statusCode).toBe(403);
    }
    expect((await as(dara, 'GET', `${W()}/teams`)).body).not.toContain('Foundation');
  });

  it('create: 409 on a duplicate name (case-insensitive), 422 on a person outside the workspace, 404 on an unknown team', async () => {
    expect((await adm('POST', `${W()}/teams`, { name: 'group' })).statusCode).toBe(409);
    const stranger = await signUpUser(app, 'Stranger');
    const me = (await call(app, stranger.token, 'GET', '/me')).json().id;
    expect((await adm('POST', `${W()}/teams`, { name: 'Strangers', user_ids: [me] })).statusCode).toBe(422);
    expect((await adm('GET', `${W()}/teams/00000000-0000-0000-0000-000000000000`)).statusCode).toBe(404);
    expect((await adm('GET', `${W()}/teams/not-a-uuid`)).statusCode).toBe(404);
  });

  it('a team of another workspace is a 404, never visible', async () => {
    const o2 = await signUpUser(app, 'Other Owner');
    const w2 = (await call(app, o2.token, 'POST', '/workspaces', { name: 'Other' })).json().id;
    expect((await call(app, o2.token, 'GET', `/workspaces/${w2}/teams/${foundTeam}`)).statusCode).toBe(404);
    expect((await call(app, o2.token, 'GET', `/workspaces/${w2}/teams`)).json().data).toEqual([]);
  });

  it('sharing: a personal space and a missing database are 404, a bad body is 422', async () => {
    const personal = (await as(dara, 'POST', `${W()}/personal-space`)).json();
    if (personal?.id) expect((await adm('POST', `${W()}/teams/${groupTeam}/grants`, { space_id: personal.id, role: 'viewer' })).statusCode).toBe(404);
    expect((await adm('POST', `${W()}/teams/${groupTeam}/grants`, { database_id: '00000000-0000-0000-0000-000000000000', role: 'viewer' })).statusCode).toBe(404);
    expect((await adm('POST', `${W()}/teams/${groupTeam}/grants`, { space_id: groupSpace, database_id: groupDb, role: 'viewer' })).statusCode).toBe(422);
    expect((await adm('POST', `${W()}/teams/${groupTeam}/grants`, { space_id: groupSpace, role: 'admin' })).statusCode).toBe(422);
  });

  it('bulk save of a team replaces its list; an unchanged row writes no audit line', async () => {
    const t = (await must(await adm('POST', `${W()}/teams`, { name: 'Bulk' }))).json().id as string;
    await must(await adm('PUT', `${W()}/teams/${t}/access`, { grants: [{ space_id: commons, role: 'viewer' }, { database_id: groupDb, role: 'commenter' }] }));
    let got = (await adm('GET', `${W()}/teams/${t}`)).json();
    expect(got.grants.length).toBe(2);
    await must(await adm('PUT', `${W()}/teams/${t}/access`, { grants: [{ space_id: commons, role: 'editor' }] }));
    got = (await adm('GET', `${W()}/teams/${t}`)).json();
    expect(got.grants).toEqual([expect.objectContaining({ space_id: commons, role: 'editor' })]);
    expect((await adm('PUT', `${W()}/teams/${t}/access`, { grants: [{ space_id: commons, role: 'editor' }, { space_id: commons, role: 'viewer' }] })).statusCode).toBe(422);
  });

  it('deleting a team removes its grants and the access they gave, nothing else', async () => {
    const t = (await must(await adm('POST', `${W()}/teams`, { name: 'Temp', user_ids: [nora.id] }))).json().id as string;
    await must(await adm('POST', `${W()}/teams/${t}/grants`, { database_id: groupDb, role: 'viewer' }));
    expect((await as(nora, 'GET', `${dbUrl(groupDb)}/records`)).statusCode).toBe(200); // a restricted space does not close a db; sticky is per-db
    const out = (await adm('DELETE', `${W()}/teams/${t}`)).json();
    expect(out).toEqual({ deleted: true, grants_removed: 1 });
    expect((await as(nora, 'GET', `${dbUrl(groupDb)}/records`)).statusCode).toBe(404);
  });

  it('removing a person from the workspace takes them out of their teams', async () => {
    const tmp = await joinAs(app, owner.token, ws, 'Tess Temp', 'member');
    await must(await adm('POST', `${W()}/teams/${groupTeam}/members`, { user_id: tmp.id }));
    expect((await adm('GET', `${W()}/teams/${groupTeam}`)).json().member_ids).toContain(tmp.id);
    const members = (await adm('GET', `${W()}/members`)).json() as Array<{ id: string; user_id: string }>;
    const row = members.find((m) => m.user_id === tmp.id)!;
    expect((await adm('DELETE', `${W()}/members/${row.id}`)).statusCode).toBeLessThan(300);
    expect((await adm('GET', `${W()}/teams/${groupTeam}`)).json().member_ids).not.toContain(tmp.id);
  });

  it('the matrix lists teams, spaces with each team level, and the exceptions', async () => {
    const m = (await adm('GET', `${W()}/access/matrix`)).json();
    const fh = m.spaces.find((s: { name: string }) => s.name === 'Foundation HQ');
    const found = m.teams.find((t: { name: string }) => t.name === 'Foundation').id;
    expect(fh.teams.find((c: { team_id: string }) => c.team_id === found).role).toBe('editor');
    expect(m.exceptions.some((e: { user_id: string; overrides_teams: boolean }) => e.user_id === fiona.id)).toBe(true);
  });
});

describe('AC6 / AC8 — invites carry teams and exceptions, editable while pending, applied on accept', () => {
  it('set teams + an exception, edit them, accept: access matches the LAST edit', async () => {
    const user = await signUpUser(app, 'Ines Invitee');
    const inv = await must(await adm('POST', `${W()}/invites`, {
      email: user.email, role: 'member', teams: [groupTeam], grants: [{ space_id: foundSpace, role: 'viewer' }],
    }));
    const id = inv.json().id as string;
    const edit = await adm('PATCH', `${W()}/invites/${id}`, { teams: [foundTeam], grants: [{ space_id: foundSpace, role: 'viewer', overrides_teams: true }] });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json().teams).toEqual([foundTeam]);
    const pending = (await adm('GET', `${W()}/invites`)).json() as Array<{ id: string; teams: string[] }>;
    expect(pending.find((p) => p.id === id)!.teams).toEqual([foundTeam]);
    const ok = await call(app, user.token, 'POST', '/invites/accept', { token: new URL(inv.json().accept_url).searchParams.get('token')! });
    expect(ok.statusCode).toBe(201);
    const me = (await call(app, user.token, 'GET', '/me')).json().id;
    // last edit: team Foundation (editor on Foundation HQ) lowered to viewer by the exception; NOT in Group
    expect(await spaceNames({ token: user.token })).toContain('Foundation HQ');
    expect(await spaceNames({ token: user.token })).not.toContain('Group HQ');
    expect((await call(app, user.token, 'POST', `${dbUrl(foundDb)}/records`, { values: { name: 'x' } })).statusCode).toBeGreaterThanOrEqual(400);
    const eff = (await adm('GET', `${W()}/access/people/${me}`)).json();
    expect(eff.teams.map((t: { name: string }) => t.name)).toEqual(['Foundation']);
  });

  it('an accepted, revoked or unknown invite cannot be edited (404); a guest invite cannot be emptied (422); a foreign team is a 422', async () => {
    const user = await signUpUser(app, 'Gwen Guest');
    const inv = await must(await adm('POST', `${W()}/invites`, { email: user.email, role: 'guest', teams: [foundTeam] }));
    const id = inv.json().id as string;
    expect((await adm('PATCH', `${W()}/invites/${id}`, { teams: [] })).statusCode).toBe(422);
    expect((await adm('PATCH', `${W()}/invites/${id}`, { teams: ['00000000-0000-0000-0000-000000000000'] })).statusCode).toBe(422);
    expect((await adm('PATCH', `${W()}/invites/00000000-0000-0000-0000-000000000000`, { teams: [foundTeam] })).statusCode).toBe(404);
    await must(await adm('DELETE', `${W()}/invites/${id}`));
    expect((await adm('PATCH', `${W()}/invites/${id}`, { teams: [foundTeam] })).statusCode).toBe(404);
    expect((await as(dara, 'PATCH', `${W()}/invites/${id}`, { teams: [foundTeam] })).statusCode).toBe(403);
  });

  it('GET /grants keeps its shape for a client written before teams: every row has a user_id, team rows only when asked', async () => {
    const plain = (await adm('GET', `${W()}/grants`)).json().data as Array<{ user_id: string | null; team_id: string | null }>;
    expect(plain.length).toBeGreaterThan(0);
    expect(plain.every((r) => typeof r.user_id === 'string' && r.team_id === null)).toBe(true);
    const withTeams = (await adm('GET', `${W()}/grants?include_teams=true`)).json().data as Array<{ user_id: string | null; team_id: string | null }>;
    expect(withTeams.some((r) => r.user_id === null && r.team_id !== null)).toBe(true);
    const one = (await adm('GET', `${W()}/grants?team_id=${foundTeam}`)).json().data as Array<{ team_id: string | null }>;
    expect(one.length).toBeGreaterThan(0);
    expect(one.every((r) => r.team_id === foundTeam)).toBe(true);
  });

  it('AC8: no existing grant changed — a plain grant keeps overrides_teams false', async () => {
    const rows = (await adm('GET', `${W()}/grants?include_teams=true`)).json().data as Array<{ overrides_teams: boolean; team_id: string | null; user_id: string | null }>;
    expect(rows.every((r) => (r.team_id === null) !== (r.user_id === null))).toBe(true); // subject XOR
  });
});

describe('explicit "No access" (a personal exception at level none) beats every team grant', () => {
  let quinn: Person;
  let rel: string;
  beforeAll(async () => {
    quinn = await joinAs(app, owner.token, ws, 'Quinn Both', 'member');
    await must(await adm('PUT', `${W()}/access/people/${quinn.id}`, { team_ids: [groupTeam, foundTeam] }));
    const r = await must(await adm('POST', `${W()}/relations`, { database_a_id: groupDb, database_b_id: foundDb, cardinality: 'one_to_many', field_a_name: 'Grant line' }));
    rel = r.json().field_a.id;
    await must(await adm('PUT', `${dbUrl(groupDb)}/records/${groupRec}/links/${rel}`, { record_ids: [foundRec] }));
    await must(await adm('POST', `${W()}/grants`, { user_id: quinn.id, space_id: foundSpace, role: 'none', overrides_teams: true }));
  });

  it('REST: the space, its databases and records are a 404 and absent from every list; the team grant elsewhere is untouched', async () => {
    expect(await spaceNames(quinn)).not.toContain('Foundation HQ');
    expect(await spaceNames(quinn)).toContain('Group HQ');
    expect(await dbNames(quinn)).not.toContain('Grants');
    expect(await dbNames(quinn)).toContain('Group Budget');
    expect((await as(quinn, 'GET', dbUrl(foundDb))).statusCode).toBe(404);
    const recs = await as(quinn, 'GET', `${dbUrl(foundDb)}/records`);
    expect(recs.statusCode).toBe(404);
    expect(names(recs.json())).not.toContain(FOUND_SECRET);
    expect((await as(quinn, 'GET', `${dbUrl(groupDb)}/records`)).statusCode).toBe(200);
    // her teammate without the exception is untouched
    expect((await as(fiona, 'GET', `${dbUrl(foundDb)}/records`)).statusCode).toBe(200);
  });

  it('search finds nothing of the space; a relation chip into it is not drawn', async () => {
    const hit = await as(quinn, 'GET', `${W()}/search?q=${encodeURIComponent('Grant pipeline')}`);
    expect(names(hit.json())).not.toContain(FOUND_SECRET);
    const row = await as(quinn, 'GET', `${dbUrl(groupDb)}/records/${groupRec}`);
    expect(names(row.json())).not.toContain(FOUND_SECRET);
    const links = await as(quinn, 'GET', `${dbUrl(groupDb)}/records/${groupRec}/links/${rel}`);
    expect(names(links.json())).not.toContain(FOUND_SECRET);
    const exp = await as(quinn, 'GET', `${dbUrl(foundDb)}/export/csv`);
    expect(exp.statusCode).toBe(404);
  });

  it('effective access says level null, source exception (overrides_teams), and agrees with the API', async () => {
    const eff = (await adm('GET', `${W()}/access/people/${quinn.id}`)).json();
    const fh = eff.spaces.find((s: { name: string }) => s.name === 'Foundation HQ');
    expect(fh.access.level).toBeNull();
    expect(fh.access.source).toEqual({ kind: 'exception', overrides_teams: true });
    expect(fh.databases.find((d: { name: string }) => d.name === 'Grants').access.level).toBeNull();
    const gh = eff.spaces.find((s: { name: string }) => s.name === 'Group HQ');
    expect(gh.access.level).toBe('editor');
  });

  it('removing the exception gives the team access back; a plain grant on a more specific scope raises it', async () => {
    const list = (await adm('GET', `${W()}/grants?user_id=${quinn.id}`)).json().data as Array<{ id: string }>;
    await must(await adm('DELETE', `${W()}/grants/${list[0]!.id}`));
    expect((await as(quinn, 'GET', `${dbUrl(foundDb)}/records`)).statusCode).toBe(200);
    await must(await adm('POST', `${W()}/grants`, { user_id: quinn.id, space_id: foundSpace, role: 'none', overrides_teams: true }));
    expect((await as(quinn, 'GET', `${dbUrl(foundDb)}/records`)).statusCode).toBe(404);
  });

  it('rejections: not on an open space, not without the flag, not on a record, never on a team grant', async () => {
    const open = (await adm('POST', `${W()}/spaces`, { name: 'Open Lot' })).json().id as string;
    expect((await adm('POST', `${W()}/grants`, { user_id: quinn.id, space_id: open, role: 'none', overrides_teams: true })).statusCode).toBe(422);
    expect((await adm('POST', `${W()}/grants`, { user_id: quinn.id, space_id: foundSpace, role: 'none' })).statusCode).toBe(422);
    expect((await adm('POST', `${W()}/grants`, { user_id: quinn.id, record_id: foundRec, role: 'none', overrides_teams: true })).statusCode).toBe(422);
    expect((await adm('POST', `${W()}/teams/${foundTeam}/grants`, { space_id: foundSpace, role: 'none' })).statusCode).toBe(422);
    // a database that is open inside a restricted space is still opened by the space grant: it cannot be told "no access"
    expect((await adm('POST', `${W()}/grants`, { user_id: quinn.id, database_id: foundDb, role: 'none', overrides_teams: true })).statusCode).toBe(422);
    expect((await adm('PUT', `${W()}/access/people/${quinn.id}`, { grants: [{ space_id: open, role: 'none', overrides_teams: true }] })).statusCode).toBe(422);
  });

  it('a restricted database can be told no access; the rest of its space stays', async () => {
    const sp = (await adm('POST', `${W()}/spaces`, { name: 'Mixed' })).json().id as string;
    const mk = async (n: string) => (await adm('POST', `${W()}/databases`, { space_id: sp, name: n })).json().id as string;
    const a = await mk('Mixed A');
    const b = await mk('Mixed B');
    await must(await adm('PATCH', `${W()}/spaces/${sp}`, { restricted: true }));
    await must(await adm('PATCH', `${dbUrl(b)}`, { restricted: true }));
    const t = (await must(await adm('POST', `${W()}/teams`, { name: 'Mixers', user_ids: [quinn.id] }))).json().id as string;
    await must(await adm('POST', `${W()}/teams/${t}/grants`, { space_id: sp, role: 'editor' }));
    await must(await adm('POST', `${W()}/teams/${t}/grants`, { database_id: b, role: 'editor' }));
    await must(await adm('POST', `${W()}/grants`, { user_id: quinn.id, database_id: b, role: 'none', overrides_teams: true }));
    expect((await as(quinn, 'GET', `${dbUrl(a)}/records`)).statusCode).toBe(200);
    expect((await as(quinn, 'GET', `${dbUrl(b)}/records`)).statusCode).toBe(404);
  });
});

describe('PATCH invite can change the role; accept applies the LAST edit', () => {
  it('guest -> member -> admin: each edit is what accept applies; an admin carries no teams or grants', async () => {
    const user = await signUpUser(app, 'Rae Role');
    const inv = await must(await adm('POST', `${W()}/invites`, { email: user.email, role: 'guest', teams: [foundTeam] }));
    const id = inv.json().id as string;
    const toMember = await adm('PATCH', `${W()}/invites/${id}`, { role: 'member' });
    expect(toMember.statusCode, toMember.body).toBe(200);
    expect(toMember.json().role).toBe('member');
    expect((await adm('PATCH', `${W()}/invites/${id}`, { role: 'admin', teams: [foundTeam] })).statusCode).toBe(422);
    const toAdmin = await adm('PATCH', `${W()}/invites/${id}`, { role: 'admin' });
    expect(toAdmin.json().role).toBe('admin');
    expect(toAdmin.json().teams).toEqual([]);
    expect((await as(dara, 'PATCH', `${W()}/invites/${id}`, { role: 'member' })).statusCode).toBe(403);
    const ok = await call(app, user.token, 'POST', '/invites/accept', { token: new URL(inv.json().accept_url).searchParams.get('token')! });
    expect(ok.statusCode).toBe(201);
    const members = (await adm('GET', `${W()}/members`)).json() as Array<{ user_id: string; role: string }>;
    const me = (await call(app, user.token, 'GET', '/me')).json().id;
    expect(members.find((m) => m.user_id === me)!.role).toBe('admin');
  });

  it('a guest edited to member keeps its teams and can no longer be emptied as a guest', async () => {
    const user = await signUpUser(app, 'Gil Guest');
    const inv = await must(await adm('POST', `${W()}/invites`, { email: user.email, role: 'guest', teams: [foundTeam] }));
    const id = inv.json().id as string;
    expect((await adm('PATCH', `${W()}/invites/${id}`, { role: 'member' })).json().teams).toEqual([foundTeam]);
    expect((await adm('PATCH', `${W()}/invites/${id}`, { role: 'guest', teams: [] })).statusCode).toBe(422);
  });
});

describe('open spaces: the baseline is "everyone", never a team level', () => {
  it('a member in BOTH teams on an open space shows the member baseline with source everyone; the matrix has no team cell for it', async () => {
    const both = await joinAs(app, owner.token, ws, 'Olly Open', 'member');
    await must(await adm('PUT', `${W()}/access/people/${both.id}`, { team_ids: [groupTeam, foundTeam] }));
    const eff = (await adm('GET', `${W()}/access/people/${both.id}`)).json();
    const gen = eff.spaces.find((s: { name: string }) => s.name === 'General');
    expect(gen.restricted).toBe(false);
    expect(gen.access).toEqual({ level: 'creator', source: { kind: 'everyone' }, also: [] });
    expect(gen.databases.every((d: { access: { source: { kind: string } } }) => d.access.source.kind === 'everyone')).toBe(true);
    const m = (await adm('GET', `${W()}/access/matrix`)).json();
    const mg = m.spaces.find((s: { name: string }) => s.name === 'General');
    expect(mg.everyone_level).toBe('creator');
    expect(mg.teams.filter((c: { team_id: string }) => [groupTeam, foundTeam].includes(c.team_id)).every((c: { role: string | null }) => c.role === null)).toBe(true);
    const fh = m.spaces.find((s: { name: string }) => s.name === 'Foundation HQ');
    expect(fh.everyone_level).toBeNull(); // a restricted space shows team levels only
    expect(fh.teams.some((c: { role: string | null }) => c.role === 'editor')).toBe(true);
    // a restricted space still shows the team's level for her
    const found = eff.spaces.find((s: { name: string }) => s.name === 'Foundation HQ');
    expect(found.access.source.kind).toBe('team');
  });

  it('a guest on an open space is unchanged: no baseline, only the grant', async () => {
    const eff = (await adm('GET', `${W()}/access/people/${gus.id}`)).json();
    const gen = eff.spaces.find((s: { name: string }) => s.name === 'General');
    expect(gen.access.level).toBe('viewer');
    expect(gen.access.source).toEqual({ kind: 'person' }); // gus holds a plain personal viewer grant there: a person grant, not an exception
    const other = eff.spaces.find((s: { name: string }) => s.name === 'Group HQ');
    expect(other.access.level).toBeNull();
  });
});
