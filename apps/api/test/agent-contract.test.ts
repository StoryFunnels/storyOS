import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { buildRunCredentialWorld } from './helpers/run-credential-fixture';
import type { RunCredentialWorld } from './helpers/run-credential-fixture';
import { AgentContractService, AGENT_CONTRACT_MANAGER_ONLY, AGENT_CONTRACT_PERSON_ONLY } from '../src/agents/agent-contract.service';
import { authed } from './helpers/users';

/**
 * ticket #1517 - an agent's contract: a signed snapshot the owner signs, with versions.
 *
 * The people the rules name, over HTTP: the MANAGER (the member who hired the agent), an ADMIN who did not, another MEMBER, a GUEST,
 * an OUTSIDER, and every kind of credential that is NOT a person at a keyboard: an agent's own token, a personal API token (which is what
 * an MCP connection carries), and a REAL per-run credential. Every guard is a rejection and each is checked to LEAVE THE VERSIONS UNCHANGED.
 *
 * Runs are observed the two ways production hands settings to a run: the Runner CLAIM (goal, personality block, databases, scope) and the
 * server-run DISPATCH (the your-own-AI handoff), plus the budget and the approval gate a run's credential meets.
 */
let app: NestFastifyApplication;
let world: RunCredentialWorld;
let ws: string;
let agentId: string;
let admin: { token: string };
let manager: Person;
let other: Person;
let guest: Person;
let outsider: { token: string };
let agentPat = '';
let managerPat = '';
let adminPat = '';
let adminAgentPat = '';
let spareDbId = '';
let scopeIds: Record<string, string> = {};
let policyIds: Record<string, string> = {};
let aiOwnId = '';
const { pool } = connectTestDb();

const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const base = (a = agentId, w = ws) => `/workspaces/${w}/agents/${a}/contract`;
const get = (token: string | null, a = agentId) => as(token, 'GET', base(a));
const read = async (token = manager.token, a = agentId) => {
  const res = await get(token, a);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const post = (token: string | null, hash: string, a = agentId) => as(token, 'POST', `${base(a)}/sign`, { review_hash: hash });
/** Read the contract and sign what it says, the way the app does. */
const signNow = async (token = manager.token, a = agentId) => {
  const c = await read(token, a);
  if (!c.signable) return c; // already matches: nothing to record
  const res = await post(token, c.review_hash, a);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const versionsCount = async (a = agentId) => (await read(admin.token, a)).versions_count as number;
const optionIds = async (dbId: string, field: string) =>
  Object.fromEntries((await pool.query('select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = $2', [dbId, field])).rows.map((r: { label: string; id: string }) => [r.label, r.id])) as Record<string, string>;
const para = (t: string) => [{ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }];
/** Change the agent's settings the way a person does: an ordinary record update, as the manager. */
const setAgent = async (values: Record<string, unknown>, token = manager.token, a = agentId) => {
  const res = await as(token, 'PATCH', `/workspaces/${ws}/databases/${world.agentsDbId}/records/${a}`, { values });
  expect(res.statusCode, res.body).toBe(200);
};
const setPersonality = async (body: unknown, a = agentId) => {
  const res = await as(manager.token, 'PATCH', `/workspaces/${ws}/agents/${a}/personality`, body);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
let currentRunCredential = '';
const runCred = () => currentRunCredential;
const freshCred = async () => void (currentRunCredential = (await claimAnother()).credential.token);
const level = (l: string[]) => ({ scopes: l.map((x) => scopeIds[x]) });
const policy = (l: string[]) => ({ approval_policy: l.map((x) => policyIds[x]) });

/** One more wake for the world's agent, claimed over HTTP by its Runner: what the Runner is handed. */
let spare = 0;
async function claimAnother(): Promise<{ agent: Record<string, any>; credential: { token: string } }> {
  const t = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${world.ticketsDbId}/records`, { values: { name: `Contract ticket ${++spare}`, [world.notesApi]: 'x' } });
  expect(t.statusCode, t.body).toBe(201);
  const d = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agentId}/delegate`, { record_id: t.json().id });
  expect(d.statusCode, d.body).toBe(201);
  const c = await app.inject({ method: 'POST', url: '/api/v1/runner/v1/claim', headers: authed(world.runnerToken), payload: { wait_seconds: 0 } });
  expect(c.statusCode, c.body).toBe(200);
  return (c.json() as { wakes: Array<{ agent: Record<string, any>; credential: { token: string } }> }).wakes[0]!;
}

beforeAll(async () => {
  app = await createTestApp();
  world = await buildRunCredentialWorld(app, pool, 'Ctr');
  ws = world.ws;
  agentId = world.agentId;
  admin = world.admin;
  manager = world.owner; // the member who hired the agent
  other = await joinAs(app, admin.token, ws, 'CtrOther', 'member');
  guest = await joinAs(app, admin.token, ws, 'CtrGuest', 'guest', [{ space_id: world.spaceId, role: 'viewer' }]);
  outsider = await signUpUser(app, 'CtrOutsider');
  await as(outsider.token, 'POST', '/workspaces', { name: 'Outsider WS' });
  scopeIds = await optionIds(world.agentsDbId, 'scopes');
  policyIds = await optionIds(world.agentsDbId, 'approval_policy');
  aiOwnId = (await optionIds(world.agentsDbId, 'ai_mode'))['Your own AI']!;
  spareDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: world.spaceId, name: 'Spare board' })).json().id as string;
  const mk = async (who: string, scope: string, extra: Record<string, unknown> = {}) => {
    const r = await as(who, 'POST', '/me/tokens', { name: `ctr ${scope}`, workspace_id: ws, scope, ...extra });
    expect(r.statusCode, r.body).toBeLessThan(300);
    return r.json().token as string;
  };
  agentPat = await mk(manager.token, 'write', { agent_id: agentId });
  adminAgentPat = await mk(admin.token, 'admin', { agent_id: agentId });
  managerPat = await mk(manager.token, 'admin');
  adminPat = await mk(admin.token, 'admin');
}, 240_000);

// A wake a previous test left queued would be claimed first and the run under test would never start.
beforeEach(async () => {
  await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where workspace_id = $1 and status in ('queued','claimed')", [ws]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('reading an agent that never had a contract', () => {
  it('is `unsigned`: no version, no change, what runs use is exactly its live settings, and the manager and an admin could sign', async () => {
    const c = await read();
    expect(c).toMatchObject({ agent_id: agentId, state: 'unsigned', current: null, changes: [], needs_signature: false, signable: true, can_sign: true, versions_count: 0 });
    expect(c.live.access.level).toBe('write');
    expect(c.in_force).toEqual({ ...c.live, access: { ...c.live.access, bound: false } });
    expect((await read(admin.token)).can_sign).toBe(true);
    expect((await read(other.token)).can_sign).toBe(false);
    expect(typeof c.review_hash).toBe('string');
  });

  it('the version list is empty and version 1 does not exist', async () => {
    const v = await as(other.token, 'GET', `${base()}/versions`);
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json()).toEqual({ agent_id: agentId, versions: [] });
    expect((await as(other.token, 'GET', `${base()}/versions/1`)).statusCode).toBe(404);
    expect((await as(other.token, 'GET', `${base()}/versions/0`)).statusCode).toBe(404);
  });

  it('a guest, a stranger and no one at all cannot read it; an unknown agent and another workspace\'s agent are 404', async () => {
    expect((await get(guest.token)).statusCode).toBe(403);
    expect((await get(outsider.token)).statusCode).toBeGreaterThanOrEqual(403);
    expect((await get(null)).statusCode).toBe(401);
    expect((await get(admin.token, randomUUID())).statusCode).toBe(404);
    const wsB = (await as(outsider.token, 'GET', '/workspaces')).json()[0].id as string;
    expect((await as(outsider.token, 'GET', base(agentId, wsB))).statusCode).toBe(404);
  });

  it('a member with no access to the Agents database gets the 404 an unknown agent gets', async () => {
    const agentsSpace = (await pool.query('select space_id from databases where id = $1', [world.agentsDbId])).rows[0].space_id as string;
    await setRestricted(app, admin.token, ws, 'space', agentsSpace, true);
    try {
      for (const path of ['', '/versions', '/versions/1']) expect((await as(other.token, 'GET', `${base()}${path}`)).statusCode, path).toBe(404);
      expect((await get(admin.token)).statusCode).toBe(200);
    } finally {
      await setRestricted(app, admin.token, ws, 'space', agentsSpace, false);
    }
    expect((await get(other.token)).statusCode).toBe(200);
  });
});

describe('who may sign (criterion 1): never an agent, never a token; each refusal leaves the versions unchanged', () => {
  it('a member who neither manages the agent nor is an admin: 403 with the manager-only sentence', async () => {
    const c = await read();
    const res = await post(other.token, c.review_hash);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.message).toBe(AGENT_CONTRACT_MANAGER_ONLY);
    expect(await versionsCount()).toBe(0);
  });

  it('a guest, a stranger and no one at all cannot', async () => {
    const c = await read();
    expect((await post(guest.token, c.review_hash)).statusCode).toBe(403);
    expect((await post(outsider.token, c.review_hash)).statusCode).toBeGreaterThanOrEqual(403);
    expect((await post(null, c.review_hash)).statusCode).toBe(401);
    expect(await versionsCount()).toBe(0);
  });

  const credentials: Array<[string, () => string]> = [
    ["an agent's own TOKEN", () => agentPat],
    ["an agent token minted by an ADMIN", () => adminAgentPat],
    ["the MANAGER's own personal API token (what an MCP connection carries), admin scope", () => managerPat],
    ["an ADMIN's personal API token, admin scope", () => adminPat],
    ['a real PER-RUN credential', () => 'CLAIM'],
  ];
  it.each(credentials)('%s is refused (403) and nothing is signed', async (_name, token) => {
    const c = await read();
    // a per-run credential is claimed the only way production mints one, inside the test (a queued wake is cancelled between tests)
    const t = token() === 'CLAIM' ? (await claimAnother()).credential.token : token();
    const res = await post(t, c.review_hash);
    expect(res.statusCode, res.body).toBe(403);
    expect(await versionsCount()).toBe(0);
    expect((await read()).state).toBe('unsigned');
  });

  it('the SERVICE refuses on its own, whatever the route let through (the second lock): an agent-sourced or token credential, even held by an admin', async () => {
    const service = app.get(AgentContractService);
    const c = await read();
    const membership = { workspaceId: ws, userId: manager.id, role: 'admin' } as never;
    const auths = [
      { via: 'token', source: 'mcp', tokenId: 't1' },
      { via: 'session', source: 'agent' },
      { via: 'session', source: 'human', agentId: agentId },
      { via: 'oauth', source: 'mcp' },
      undefined,
    ];
    for (const auth of auths) {
      await expect(service.sign(membership, auth as never, agentId, { review_hash: c.review_hash }), JSON.stringify(auth)).rejects.toMatchObject({ message: AGENT_CONTRACT_PERSON_ONLY });
    }
    expect(await versionsCount()).toBe(0);
  });

  it('a token may READ a contract (that is what MCP does) and sees that it cannot sign', async () => {
    const res = await get(managerPat);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().can_sign).toBe(false);
    expect((await get(agentPat)).json().can_sign).toBe(false);
  });
});

describe('signing, versions, and the stale-signature guard', () => {
  it('a change made after the person looked is refused (409 draft_changed) and nothing is signed', async () => {
    await setAgent({ goal: para('Qualify the leads') });
    const looked = await read();
    await setAgent({ goal: para('Qualify the leads AND email them') }); // someone edits while the person is reading
    const res = await post(manager.token, looked.review_hash);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('draft_changed');
    expect((await post(manager.token, 'f'.repeat(64))).statusCode).toBe(409);
    expect(await versionsCount()).toBe(0);
    await setAgent({ goal: para('Qualify the leads') });
  });

  it('the manager signs: version 1, who and when, in force, readable by anyone who can read the agent', async () => {
    await setAgent({ ...level(['write']), target_databases: 'Tickets', monthly_token_budget: 1_000_000, monthly_run_cap: 100, ...policy(['delete']) });
    await setPersonality({ traits: { formality: 20 }, voice: 'Plain and kind.', always: ['Name the next step.'], never: [], examples: { good: [{ text: 'Good one', reason: 'Because' }], bad: [] } });
    const before = await read();
    expect(before.state).toBe('unsigned');
    const signed = await signNow();
    expect(signed).toMatchObject({ state: 'signed', needs_signature: false, signable: false, changes: [], versions_count: 1 });
    expect(signed.current).toMatchObject({ version: 1, status: 'signed', agent_id: agentId, signed_by: { id: manager.id }, changed_from_previous: [] });
    expect(typeof signed.current.signed_by.name).toBe('string');
    expect(Date.parse(signed.current.signed_at)).toBeGreaterThan(Date.now() - 60_000);
    const s = signed.current.snapshot;
    expect(s.role.goal).toEqual(para('Qualify the leads'));
    expect(s.access).toEqual({ level: 'write', databases: ['Tickets'], spaces: [] });
    expect(s.budget).toEqual({ monthly_token_budget: 1_000_000, monthly_run_cap: 100 });
    expect(s.approvals.ask_first).toEqual(['delete']);
    expect(s.personality).toEqual({ traits: { formality: 20 }, voice: 'Plain and kind.', always: ['Name the next step.'], never: [] });
    expect(JSON.stringify(s)).not.toContain('Because'); // examples are not signed

    const list = (await as(other.token, 'GET', `${base()}/versions`)).json();
    expect(list.versions).toHaveLength(1);
    expect(list.versions[0]).toMatchObject({ version: 1, status: 'signed', signed_by: { id: manager.id } });
    expect(list.versions[0].snapshot).toBeUndefined();
    const one = await as(other.token, 'GET', `${base()}/versions/1`);
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json().snapshot).toEqual(s);
  });

  it('signing the same settings again is 409 nothing_to_sign', async () => {
    const c = await read();
    const res = await post(manager.token, c.review_hash);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('nothing_to_sign');
    expect(await versionsCount()).toBe(1);
  });

  it('an ADMIN who did not hire the agent signs the next version: v1 is superseded, never edited, and the change list names what changed', async () => {
    await setAgent({ goal: para('Qualify the leads, then book a call') });
    const draft = await read(admin.token);
    expect(draft.state).toBe('draft');
    const res = await signNow(admin.token);
    expect(res.state).toBe('signed');
    expect(res.current).toMatchObject({ version: 2, status: 'signed', signed_by: { id: expect.any(String) }, changed_from_previous: [{ section: 'role', setting: 'goal' }] });
    expect(res.current.signed_by.id).not.toBe(manager.id);
    const list = (await as(manager.token, 'GET', `${base()}/versions`)).json().versions as Array<{ version: number; status: string }>;
    expect(list.map((v) => [v.version, v.status])).toEqual([[2, 'signed'], [1, 'superseded']]);
    const v1 = (await as(manager.token, 'GET', `${base()}/versions/1`)).json();
    expect(v1.snapshot.role.goal).toEqual(para('Qualify the leads')); // the old one is exactly as it was signed
    const rows = (await pool.query("select count(*)::int as n from agent_contracts where agent_id = $1 and status = 'signed'", [agentId])).rows[0].n;
    expect(rows).toBe(1);
  });

  it('two signatures of the same draft cannot both win (the second is refused, not duplicated)', async () => {
    await setAgent({ goal: para('Qualify the leads, then book a call, then thank them') });
    const c = await read();
    const [a, b] = await Promise.all([post(manager.token, c.review_hash), post(admin.token, c.review_hash)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const v = (await as(manager.token, 'GET', `${base()}/versions`)).json().versions as Array<{ version: number }>;
    expect(v.map((x) => x.version)).toEqual([3, 2, 1]);
  });
});

describe('a draft changes nothing in a run (criterion 2): the Runner claim', () => {
  it('goal, personality, databases: the claim is handed the SIGNED ones while the change waits; examples are live at once; signing starts the new ones', async () => {
    await setAgent({ goal: para('SIGNED-GOAL'), target_databases: 'Tickets' });
    await setPersonality({ voice: 'SIGNED-VOICE', always: ['SIGNED-ALWAYS'] });
    await signNow();

    await setAgent({ goal: para('DRAFT-GOAL'), target_databases: 'Tickets, Spare board' });
    await setPersonality({ voice: 'DRAFT-VOICE', always: ['DRAFT-ALWAYS'], examples: { good: [{ text: 'LIVE-EXAMPLE', reason: 'live at once' }], bad: [] } });
    const c = await read();
    expect(c.state).toBe('draft');
    expect(c.changes.map((x: { setting: string }) => x.setting).sort()).toEqual(['always', 'databases', 'goal', 'voice']);

    const wake = await claimAnother();
    expect(wake.agent.goal).toBe('SIGNED-GOAL');
    expect(wake.agent.target_databases).toBe('Tickets');
    expect(wake.agent.personality_block).toContain('SIGNED-VOICE');
    expect(wake.agent.personality_block).toContain('SIGNED-ALWAYS');
    expect(wake.agent.personality_block).not.toContain('DRAFT-VOICE');
    expect(wake.agent.personality_block).not.toContain('DRAFT-ALWAYS');
    expect(wake.agent.personality_block).toContain('LIVE-EXAMPLE');
    expect(wake.agent.scope.databases.map((d: { name: string }) => d.name)).toEqual(['Tickets']);

    // The personality screen says the same: the block is the signed text and it says a signature is waiting.
    const pers = (await as(manager.token, 'GET', `/workspaces/${ws}/agents/${agentId}/personality`)).json();
    expect(pers.awaiting_signature).toBe(true);
    expect(pers.personality.voice).toBe('DRAFT-VOICE');
    expect(pers.prompt_block.text).toContain('SIGNED-VOICE');

    await signNow();
    const after = await claimAnother();
    expect(after.agent.goal).toBe('DRAFT-GOAL');
    expect(after.agent.target_databases).toBe('Tickets, Spare board');
    expect(after.agent.personality_block).toContain('DRAFT-VOICE');
    expect(after.agent.scope.databases.map((d: { name: string }) => d.name).sort()).toEqual(['Spare board', 'Tickets']);
    expect((await as(manager.token, 'GET', `/workspaces/${ws}/agents/${agentId}/personality`)).json().awaiting_signature).toBe(false);
  });
});

describe('a draft changes nothing in a run: the server-run dispatch (the your-own-AI handoff)', () => {
  it('the handoff is built from the SIGNED goal; after signing it is built from the new one', async () => {
    const mk = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${world.agentsDbId}/records`, { values: { name: 'Ctr handoff bot', enabled: true, ai_mode: aiOwnId, goal: para('HANDOFF-SIGNED') } });
    expect(mk.statusCode, mk.body).toBe(201);
    const id = mk.json().id as string;
    await signNow(manager.token, id);
    await setAgent({ goal: para('HANDOFF-DRAFT') }, manager.token, id);
    const run = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${id}/run`);
    expect(run.statusCode, run.body).toBe(201);
    const steps = JSON.stringify(run.json().values.steps);
    expect(steps).toContain('HANDOFF-SIGNED');
    expect(steps).not.toContain('HANDOFF-DRAFT');

    // After a signature the draft is what a NEW agent's run is built from (a second agent: an unfinished run is the same run).
    const mk2 = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${world.agentsDbId}/records`, { values: { name: 'Ctr handoff bot 2', enabled: true, ai_mode: aiOwnId, goal: para('HANDOFF-OLD') } });
    const id2 = mk2.json().id as string;
    await signNow(manager.token, id2);
    await setAgent({ goal: para('HANDOFF-NEW') }, manager.token, id2);
    await signNow(manager.token, id2);
    const run2 = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${id2}/run`);
    expect(run2.statusCode, run2.body).toBe(201);
    const steps2 = JSON.stringify(run2.json().values.steps);
    expect(steps2).toContain('HANDOFF-NEW');
    expect(steps2).not.toContain('HANDOFF-OLD');
  });
});

describe('tightening is at once, even with an unsigned draft (criterion 3)', () => {
  it('removing a database, lowering the budget and adding an approval take effect with no signature, while a widening in the same draft waits', async () => {
    await setAgent({ target_databases: 'Tickets, Spare board', monthly_token_budget: 1_000_000, monthly_run_cap: 100, ...policy(['delete']) });
    await signNow();
    // a draft that widens (goal) AND tightens (everything else)
    await setAgent({ goal: para('A DRAFT THAT NEEDS A SIGNATURE'), target_databases: 'Tickets', monthly_token_budget: 500_000, ...policy(['delete', 'email']) });
    const c = await read();
    expect(c.state).toBe('draft');
    expect(c.needs_signature).toBe(true);
    const by = Object.fromEntries(c.changes.map((x: { setting: string; kind: string }) => [x.setting, x.kind]));
    expect(by).toMatchObject({ databases: 'tightens', monthly_token_budget: 'tightens', ask_first: 'tightens', goal: 'changes' });

    // the Runner is handed the narrower scope at once, and the old goal
    const wake = await claimAnother();
    expect(wake.agent.scope.databases.map((d: { name: string }) => d.name)).toEqual(['Tickets']);
    expect(wake.agent.goal).not.toBe('A DRAFT THAT NEEDS A SIGNATURE');
    // the budget the claim and the page show is the lower one
    const b = (await as(manager.token, 'GET', `/workspaces/${ws}/agents/${agentId}/budget`)).json();
    expect(b.limits).toEqual({ tokens: 500_000, runs: 100 });
    // a pure tightening needs no signature at all
    await setAgent({ goal: c.current.snapshot.role.goal });
    const only = await read();
    expect(only.needs_signature).toBe(false);
    expect(only.state).toBe('signed');
    expect(only.signable).toBe(true); // signing would record the lower ceiling, but nothing is held back
    await signNow();
  });

  it('switching the agent OFF is at once and needs no signature: `enabled` is never part of the contract', async () => {
    const before = await versionsCount();
    await setAgent({ enabled: false });
    const c = await read();
    expect(c.changes).toEqual([]);
    expect(JSON.stringify(c.live)).not.toContain('enabled');
    const t = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${world.ticketsDbId}/records`, { values: { name: 'While off', [world.notesApi]: 'x' } });
    const d = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agentId}/delegate`, { record_id: t.json().id });
    expect(d.statusCode).toBeGreaterThanOrEqual(400); // a switched-off agent is not woken
    await setAgent({ enabled: true });
    expect(await versionsCount()).toBe(before);
  });
});

describe('widening waits for a signature, and the contract never grants more than the settings already allow', () => {
  it('level: raising it does nothing until signed; lowering it is at once; a level the live settings do not have is never in force', async () => {
    await setAgent(level(['write']));
    await signNow();
    await setAgent(level(['admin']));
    let c = await read();
    expect(c.changes).toMatchObject([{ setting: 'level', kind: 'widens', signed: 'write', live: 'admin', in_force: 'write' }]);
    expect(c.in_force.access.level).toBe('write');
    await setAgent(level(['read']));
    c = await read();
    expect(c.changes).toMatchObject([{ setting: 'level', kind: 'tightens', in_force: 'read' }]);
    expect(c.in_force.access.level).toBe('read');
    await setAgent(level(['write']));
    expect((await read()).changes).toEqual([]);
  });

  it('databases: adding one waits; removing EVERY one does not unbind the agent until signed (the credential stays bound)', async () => {
    await setAgent({ target_databases: 'Tickets' });
    await signNow();
    await setAgent({ target_databases: 'Tickets, Spare board' });
    expect((await as(admin.token, 'GET', `/workspaces/${ws}/agents/${agentId}/scope`)).json().databases.map((d: { name: string }) => d.name)).toEqual(['Tickets']);
    await setAgent({ target_databases: '' });
    const scope = (await as(admin.token, 'GET', `/workspaces/${ws}/agents/${agentId}/scope`)).json();
    expect(scope.enforced).toBe(true);
    expect(scope.databases.map((d: { name: string }) => d.name)).toEqual(['Tickets']);
    expect((await read()).changes).toMatchObject([{ setting: 'databases', kind: 'widens' }]);
    // the run credential the Runner holds cannot reach the database that was only in the draft
    await freshCred();
    const r = await as(runCred(), 'GET', `/workspaces/${ws}/databases/${spareDbId}`);
    expect(r.statusCode).toBeGreaterThanOrEqual(403);
    await setAgent({ target_databases: 'Tickets' });
    expect((await read()).changes).toEqual([]);
  });

  it('budget: raising or removing a limit waits; the lower one holds', async () => {
    await setAgent({ monthly_token_budget: 1_000_000, monthly_run_cap: 100 });
    await signNow();
    const limits = async () => (await as(manager.token, 'GET', `/workspaces/${ws}/agents/${agentId}/budget`)).json().limits;
    await setAgent({ monthly_token_budget: 9_000_000 });
    expect(await limits()).toEqual({ tokens: 1_000_000, runs: 100 });
    await setAgent({ monthly_token_budget: null });
    expect(await limits()).toEqual({ tokens: 1_000_000, runs: 100 });
    expect((await read()).changes).toMatchObject([{ setting: 'monthly_token_budget', kind: 'widens' }]);
    await setAgent({ monthly_token_budget: 1_000_000 });
  });

  it('approvals: removing one waits; the gate still holds a run credential\'s delete until a person signs', async () => {
    await setAgent(policy(['delete']));
    await signNow();
    const ticket = async () => (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${world.ticketsDbId}/records`, { values: { name: `To delete ${++spare}`, [world.notesApi]: 'x' } })).json().id as string;
    await freshCred();
    const del = (id: string) => as(runCred(), 'DELETE', `/workspaces/${ws}/databases/${world.ticketsDbId}/records/${id}`);
    await setAgent(policy([])); // the draft removes the gate
    expect((await read()).changes).toMatchObject([{ setting: 'ask_first', kind: 'widens', removed: ['delete'], in_force: ['delete'] }]);
    const held = await del(await ticket());
    expect(held.statusCode, held.body).toBe(202); // still held for approval
    await signNow(); // a person signs the removal
    const id2 = await ticket();
    const gone = await del(id2);
    expect(gone.statusCode, gone.body).toBeLessThan(300);
    expect(gone.statusCode).not.toBe(202);
    await setAgent(policy(['delete']));
    await signNow();
  });

  it("an admin's write gate still holds a signed agent's write: the contract is not a second permission system", async () => {
    const g = await as(admin.token, 'POST', `/workspaces/${ws}/agent-write-gates`, { agent_id: agentId, operations: ['update'], database_id: world.ticketsDbId });
    expect(g.statusCode, g.body).toBe(201);
    const c = await read();
    expect(c.in_force.access.level).toBe('write');
    await freshCred();
    const t = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${world.ticketsDbId}/records`, { values: { name: 'Gated', [world.notesApi]: 'x' } });
    const upd = await as(runCred(), 'PATCH', `/workspaces/${ws}/databases/${world.ticketsDbId}/records/${t.json().id}`, { values: { [world.notesApi]: 'changed by the agent' } });
    expect(upd.statusCode, upd.body).toBe(202);
    await as(admin.token, 'DELETE', `/workspaces/${ws}/agent-write-gates/${g.json().id}`);
  });
});

describe('agents from before run as before (criterion 5)', () => {
  it('an agent that never signed: every change is in force at once, nothing is held back, state stays unsigned', async () => {
    const mk = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${world.agentsDbId}/records`, { values: { name: 'Ctr old bot', enabled: true, ai_mode: aiOwnId, ...level(['read']), monthly_token_budget: 100 } });
    const id = mk.json().id as string;
    await setAgent({ ...level(['admin']), monthly_token_budget: 900, target_databases: 'Tickets, Spare board', goal: para('NEW GOAL') }, manager.token, id);
    const c = await read(manager.token, id);
    expect(c).toMatchObject({ state: 'unsigned', changes: [], needs_signature: false, versions_count: 0 });
    expect(c.in_force.access).toMatchObject({ level: 'admin', databases: ['Spare board', 'Tickets'], bound: true });
    const b = (await as(manager.token, 'GET', `/workspaces/${ws}/agents/${id}/budget`)).json();
    expect(b.limits.tokens).toBe(900);
    const scope = (await as(admin.token, 'GET', `/workspaces/${ws}/agents/${id}/scope`)).json();
    expect(scope.databases.map((d: { name: string }) => d.name).sort()).toEqual(['Spare board', 'Tickets']);
  });

  it('reading a contract writes nothing: no row appears for an agent that never signed', async () => {
    const count = async () => (await pool.query('select count(*)::int as n from agent_contracts where workspace_id = $1', [ws])).rows[0].n as number;
    const before = await count();
    const mk = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${world.agentsDbId}/records`, { values: { name: 'Ctr read-only bot', enabled: true } });
    for (const path of ['', '/versions']) await as(admin.token, 'GET', `${base(mk.json().id)}${path}`);
    expect(await count()).toBe(before);
  });
});

describe('every way of changing a setting shows up as a draft (the draft cannot be missed)', () => {
  const sets: Array<[string, (a: string) => Promise<void>, string]> = [
    ['an ordinary record update by the manager', (a) => setAgent({ goal: para('via record update') }, manager.token, a), 'goal'],
    ['an ordinary record update by an admin', (a) => setAgent({ goal: para('via admin update') }, admin.token, a), 'goal'],
    ['the bulk update route', async (a) => {
      const res = await as(manager.token, 'PATCH', `/workspaces/${ws}/databases/${world.agentsDbId}/records/batch`, { record_ids: [a], values: { goal: para('via bulk') } });
      expect(res.statusCode, res.body).toBeLessThan(300);
    }, 'goal'],
    ['the personality route', async (a) => void (await setPersonality({ voice: 'via personality' }, a)), 'voice'],
  ];
  it.each(sets)('%s', async (_name, change, setting) => {
    const mk = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${world.agentsDbId}/records`, { values: { name: `Ctr path ${++spare}`, enabled: true, ai_mode: aiOwnId, ...policy(['delete']) } });
    const id = mk.json().id as string;
    await signNow(manager.token, id);
    await change(id);
    expect((await read(manager.token, id)).changes.map((x: { setting: string }) => x.setting)).toContain(setting);
  });
});
