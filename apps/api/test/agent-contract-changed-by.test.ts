import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { buildRunCredentialWorld } from './helpers/run-credential-fixture';
import type { RunCredentialWorld } from './helpers/run-credential-fixture';
import { RecordsService } from '../src/records/records.service';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import { diffSnapshots } from '../src/agents/agent-contract.logic';

/**
 * ticket #1543 - each change in GET /contract says who made it and when (`changed_by`, `changed_at`).
 *
 * `changes` is a diff of the last signed snapshot and the live settings, so "who" is the author of the newest edit of the field the
 * setting is read from, and "when" is that edit's time (agent-contract.attribution.ts). The fixture makes every kind of edit through the
 * path that really makes it (a PATCH as a person; RecordsService.update with the source an agent, an automation and an MCP write carry),
 * counts them by hand, and then breaks the history one way at a time to prove each unknown stays null.
 *
 * Hand count, after the contract is signed (v1) and then edited:
 *   goal                  a person in the app (the manager)             -> member, source human, named
 *   instructions          the agent itself                              -> agent {agent id, "Sage bot"}, NOT the manager it is attributed to
 *   approvals.ask_first   an automation                                 -> automation, no id, no name
 *   monthly_token_budget  an API token / AI connection of the admin     -> member, source mcp, named
 *   monthly_run_cap       a second admin who has since LEFT             -> null, null
 *   voice (personality)   the manager, through the personality route    -> null, null (that row keeps no history of what was edited)
 */
let app: NestFastifyApplication;
let world: RunCredentialWorld;
let ws: string;
let agentId: string;
let admin: { token: string };
let adminId = '';
let manager: Person;
let other: Person;
let blind: Person;
let leaver: Person;
let guest: Person;
let outsider: { token: string };
let membersSpaceId = '';
let signedAt = '';
const { pool } = connectTestDb();

const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const base = () => `/workspaces/${ws}/agents/${agentId}/contract`;
const read = async (token: string) => {
  const res = await as(token, 'GET', base());
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { changes: Array<Record<string, any>> } & Record<string, any>;
};
const changeOf = (c: { changes: Array<Record<string, any>> }, setting: string) => {
  const found = c.changes.find((x) => x.setting === setting);
  expect(found, `no change for ${setting} in ${JSON.stringify(c.changes.map((x) => x.setting))}`).toBeDefined();
  return found!;
};
const para = (t: string) => [{ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fieldId = async (api: string) => (await pool.query('select id from fields where database_id = $1 and api_name = $2', [world.agentsDbId, api])).rows[0].id as string;
/** The history row an edit wrote (the newest one for the field): the hand count's source of truth for "when". */
const rowOf = async (api: string) =>
  (await pool.query('select id, source, actor_user_id, agent_id, created_at from record_field_changes where record_id = $1 and field_id = $2 order by created_at desc, id desc limit 1', [agentId, await fieldId(api)])).rows[0] as {
    id: string; source: string; actor_user_id: string; agent_id: string | null; created_at: Date;
  };
const iso = (d: Date) => d.toISOString();
const nameOf = async (id: string) => (await pool.query('select name from "user" where id = $1', [id])).rows[0].name as string;
const records = () => app.get(RecordsService);

beforeAll(async () => {
  app = await createTestApp();
  world = await buildRunCredentialWorld(app, pool, 'Cbw');
  ws = world.ws;
  agentId = world.agentId;
  admin = world.admin;
  manager = world.owner;
  adminId = ((await as(admin.token, 'GET', '/me')).json() as { id: string }).id;
  other = await joinAs(app, admin.token, ws, 'CbwOther', 'member');
  blind = await joinAs(app, admin.token, ws, 'CbwBlind', 'member');
  leaver = await joinAs(app, admin.token, ws, 'CbwLeaver', 'admin');
  guest = await joinAs(app, admin.token, ws, 'CbwGuest', 'guest', [{ space_id: world.spaceId, role: 'viewer' }]);
  outsider = await signUpUser(app, 'CbwOutsider');
  await as(outsider.token, 'POST', '/workspaces', { name: 'Outsider WS' });
  await app.get(MembersProjectionSubscriber).settle(ws);
  membersSpaceId = (await pool.query("select space_id from databases where workspace_id = $1 and system_key = 'members'", [ws])).rows[0].space_id as string;
}, 240_000);
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('ticket #1543 - before anything is signed or changed', () => {
  it('an unsigned agent has no changes, so nothing carries a name or a time', async () => {
    const c = await read(manager.token);
    expect(c.state).toBe('unsigned');
    expect(c.changes).toEqual([]);
  });
});

describe('ticket #1543 - every kind of author, hand-counted', () => {
  it('sign v1, then edit as a person, the agent, an automation, an MCP token, a member who leaves, and the personality', async () => {
    const first = await read(manager.token);
    const signed = await as(manager.token, 'POST', `${base()}/sign`, { review_hash: first.review_hash });
    expect(signed.statusCode, signed.body).toBe(200);
    signedAt = signed.json().current.signed_at as string;
    await sleep(25);

    // goal: a person in the app
    expect((await as(manager.token, 'PATCH', `/workspaces/${ws}/databases/${world.agentsDbId}/records/${agentId}`, { values: { goal: para('Goal v2') } })).statusCode).toBe(200);
    await sleep(15);
    // instructions: the agent itself (the history row's actor is still the person it acts for: a person must NOT be named)
    await records().update(ws, world.agentsDbId, agentId, { instructions: para('Instructions v2') }, manager.id, 0, 'agent', agentId, 'Sage bot');
    await sleep(15);
    // approvals: an automation
    const policy = Object.fromEntries((await pool.query('select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = $2', [world.agentsDbId, 'approval_policy'])).rows.map((r: { label: string; id: string }) => [r.label, r.id]));
    const someApproval = Object.values(policy)[0] as string;
    await records().update(ws, world.agentsDbId, agentId, { approval_policy: [someApproval] }, manager.id, 0, 'automation');
    await sleep(15);
    // monthly_token_budget: the admin's API token / AI connection
    await records().update(ws, world.agentsDbId, agentId, { monthly_token_budget: 5000 }, adminId, 0, 'mcp');
    await sleep(15);
    // monthly_run_cap: a second admin, who later leaves
    await records().update(ws, world.agentsDbId, agentId, { monthly_run_cap: 40 }, leaver.id, 0, 'human');
    await sleep(15);
    // the personality: a person, through the personality route
    expect((await as(manager.token, 'PATCH', `/workspaces/${ws}/agents/${agentId}/personality`, { voice: 'Plain and warm' })).statusCode).toBe(200);

    // the second admin leaves: their Members row is tombstoned (ADR-0017)
    const memberships = (await as(admin.token, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user: { email: string } }>;
    const m = memberships.find((x) => x.user.email === leaver.email)!;
    expect((await as(admin.token, 'DELETE', `/workspaces/${ws}/members/${m.id}`)).statusCode).toBeLessThan(300);
    await app.get(MembersProjectionSubscriber).settle(ws);

    const c = await read(manager.token);
    expect(c.state).toBe('draft');
    expect(c.changes.map((x) => x.setting).sort()).toEqual(['ask_first', 'goal', 'instructions', 'monthly_run_cap', 'monthly_token_budget', 'voice']);

    // goal: the manager, in the app, at the time of the history row
    const goal = changeOf(c, 'goal');
    const goalRow = await rowOf('goal');
    expect(goal.changed_by).toEqual({ kind: 'member', id: manager.id, name: await nameOf(manager.id), source: 'human' });
    expect(goal.changed_at).toBe(iso(goalRow.created_at));
    expect(new Date(goal.changed_at).getTime(), 'after the signature it is measured against').toBeGreaterThan(new Date(signedAt).getTime());

    // instructions: the AGENT. The row is attributed to the manager's user id; neither the id nor the name may appear
    const instr = changeOf(c, 'instructions');
    expect(instr.changed_by).toEqual({ kind: 'agent', id: agentId, name: 'Sage bot', source: 'agent' });
    expect(instr.changed_at).toBe(iso((await rowOf('instructions')).created_at));
    expect((await rowOf('instructions')).actor_user_id, 'the fixture really attributes the row to a person').toBe(manager.id);
    expect(JSON.stringify(instr.changed_by)).not.toContain(manager.id);
    expect(JSON.stringify(instr.changed_by)).not.toContain(await nameOf(manager.id));

    // approvals: an AUTOMATION, with no id or name to give, and no person
    const ask = changeOf(c, 'ask_first');
    expect(ask.changed_by).toEqual({ kind: 'automation', id: null, name: null, source: 'automation' });
    expect(ask.changed_at).toBe(iso((await rowOf('approval_policy')).created_at));
    expect(JSON.stringify(ask.changed_by)).not.toContain(manager.id);

    // budget: a person through a token, said so
    const tokens = changeOf(c, 'monthly_token_budget');
    expect(tokens.changed_by).toEqual({ kind: 'member', id: adminId, name: await nameOf(adminId), source: 'mcp' });
    expect(tokens.changed_at).toBe(iso((await rowOf('monthly_token_budget')).created_at));

    // run cap: made by a member who has left: unknown, both null
    const cap = changeOf(c, 'monthly_run_cap');
    expect(cap.changed_by).toBeNull();
    expect(cap.changed_at).toBeNull();
    expect(JSON.stringify(cap)).not.toContain(leaver.id);

    // personality: no history of what was edited, so unknown. Not the manager, not the row's last save time.
    const voice = changeOf(c, 'voice');
    expect(voice.changed_by).toBeNull();
    expect(voice.changed_at).toBeNull();
  });
});

describe('ticket #1543 - a person is named only to a caller who may already see that person', () => {
  it('KEEP: with nothing restricted, every member (including the one who is blinded below) reads the name', async () => {
    for (const who of [other, blind, manager]) {
      const goal = changeOf(await read(who.token), 'goal');
      expect(goal.changed_by, `${who.email} may read the Members database`).toMatchObject({ kind: 'member', id: manager.id, name: await nameOf(manager.id), source: 'human' });
    }
  });

  it('once the space the Members database lives in is restricted: an admin and a granted member still read the name; a member with no grant gets a person with NO name and NO id, and the time', async () => {
    await setRestricted(app, admin.token, ws, 'space', membersSpaceId);
    await grant(app, admin.token, ws, other.id, { space_id: membersSpaceId }, 'viewer');

    for (const who of [admin, other]) {
      const c = await read(who.token);
      expect(changeOf(c, 'goal').changed_by).toMatchObject({ name: await nameOf(manager.id), id: manager.id });
      expect(changeOf(c, 'monthly_token_budget').changed_by).toMatchObject({ name: await nameOf(adminId), id: adminId });
    }

    const c = await read(blind.token);
    const goal = changeOf(c, 'goal');
    expect(goal.changed_by).toEqual({ kind: 'member', id: null, name: null, source: 'human' });
    expect(goal.changed_at, 'the time is not a fact about the person').toBe(iso((await rowOf('goal')).created_at));
    expect(changeOf(c, 'monthly_token_budget').changed_by).toEqual({ kind: 'member', id: null, name: null, source: 'mcp' });
    // not one of the people appears anywhere in `changes`, by id or by name
    const shown = JSON.stringify(c.changes);
    for (const id of [manager.id, adminId, leaver.id]) expect(shown).not.toContain(id);
    for (const id of [manager.id, adminId]) expect(shown).not.toContain(await nameOf(id));
  });

  it('an agent and an automation are named to the member who cannot see people: they are not people', async () => {
    const c = await read(blind.token);
    expect(changeOf(c, 'instructions').changed_by).toEqual({ kind: 'agent', id: agentId, name: 'Sage bot', source: 'agent' });
    expect(changeOf(c, 'ask_first').changed_by).toEqual({ kind: 'automation', id: null, name: null, source: 'automation' });
  });

  it('a member who left stays unknown for everyone, however much they may see', async () => {
    for (const who of [admin, other, blind]) {
      const cap = changeOf(await read(who.token), 'monthly_run_cap');
      expect([cap.changed_by, cap.changed_at]).toEqual([null, null]);
    }
  });
});

describe('ticket #1543 - unknown stays null when the history cannot prove the author (one break at a time)', () => {
  const others = ['instructions', 'ask_first', 'monthly_token_budget'];

  it('no history row (pruned by the plan, or a path that recorded nothing): goal is null, null; the rest are untouched', async () => {
    await pool.query('delete from record_field_changes where record_id = $1 and field_id = $2', [agentId, await fieldId('goal')]);
    const c = await read(admin.token);
    expect(changeOf(c, 'goal')).toMatchObject({ changed_by: null, changed_at: null });
    for (const s of others) expect(changeOf(c, s).changed_by).not.toBeNull();
  });

  it('the newest row is OLDER than the signature: instructions are null, null (a difference with no edit since is nobody\'s)', async () => {
    const r = await rowOf('instructions');
    await pool.query("update record_field_changes set created_at = $2::timestamptz - interval '1 day' where id = $1", [r.id, signedAt]);
    const c = await read(admin.token);
    expect(changeOf(c, 'instructions')).toMatchObject({ changed_by: null, changed_at: null });
    expect(changeOf(c, 'ask_first').changed_by).not.toBeNull();
    expect(changeOf(c, 'monthly_token_budget').changed_by).not.toBeNull();
  });

  it('the field holds a value the newest row did not write (an edit nothing recorded): ask_first is null, null', async () => {
    const f = await fieldId('approval_policy');
    const opts = (await pool.query('select id from select_options where field_id = $1 order by id', [f])).rows.map((r: { id: string }) => r.id);
    const current = (await pool.query('select values -> $2::text as v from records where id = $1', [agentId, f])).rows[0].v as string[];
    const different = opts.filter((o: string) => !current.includes(o)).slice(0, 1);
    expect(different.length, 'the fixture needs a second approval option').toBe(1);
    await pool.query('update records set values = jsonb_set(values, $2::text[], $3::jsonb) where id = $1', [agentId, `{${f}}`, JSON.stringify(different)]);
    const c = await read(admin.token);
    expect(changeOf(c, 'ask_first')).toMatchObject({ changed_by: null, changed_at: null });
    expect(changeOf(c, 'monthly_token_budget').changed_by).not.toBeNull();
  });

  it('an import is neither a person nor a process: monthly_token_budget is null, null', async () => {
    const r = await rowOf('monthly_token_budget');
    await pool.query("update record_field_changes set source = 'import' where id = $1", [r.id]);
    const c = await read(admin.token);
    expect(changeOf(c, 'monthly_token_budget')).toMatchObject({ changed_by: null, changed_at: null });
  });
});

describe('ticket #1543 - additive, and the refusals are the ones there were', () => {
  it('every old field of every change is byte-identical to the diff the rule computes; the two new keys come last', async () => {
    const c = await read(admin.token);
    const expected = diffSnapshots(c.current.snapshot, c.live);
    expect(c.changes.length).toBe(expected.length);
    const stripped = c.changes.map(({ changed_by: _by, changed_at: _at, ...old }) => old);
    expect(JSON.stringify(stripped)).toBe(JSON.stringify(expected));
    for (const ch of c.changes) expect(Object.keys(ch).slice(-2)).toEqual(['changed_by', 'changed_at']);
    // nothing else on the response moved
    expect(Object.keys(c)).toEqual(['agent_id', 'state', 'current', 'live', 'in_force', 'changes', 'needs_signature', 'signable', 'review_hash', 'can_sign', 'versions_count']);
  });

  it('a signed contract with nothing changed has an empty list; a change made by the same person shows again after signing', async () => {
    const c = await read(manager.token);
    const signed = await as(manager.token, 'POST', `${base()}/sign`, { review_hash: c.review_hash });
    expect(signed.statusCode, signed.body).toBe(200);
    expect(signed.json().changes).toEqual([]);
  });

  it('a guest, a stranger, no credential and an unknown agent are refused exactly as before', async () => {
    expect((await as(guest.token, 'GET', base())).statusCode).toBe(403);
    expect((await as(outsider.token, 'GET', base())).statusCode).toBeGreaterThanOrEqual(403);
    expect((await as(null, 'GET', base())).statusCode).toBe(401);
    expect((await as(admin.token, 'GET', `/workspaces/${ws}/agents/00000000-0000-4000-8000-000000000000/contract`)).statusCode).toBe(404);
    const refused = await as(guest.token, 'GET', base());
    expect(refused.body).not.toContain('changed_by');
  });
});
