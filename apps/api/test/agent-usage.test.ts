import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call, grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { AgentUsageService } from '../src/runners/agent-usage.service';
import { USAGE_PERIODS, usagePeriod, weekStart, weeksOf } from '../src/runners/agent-usage';
import { addCost } from '../src/runners/run-record';
import type { Membership } from '../src/workspaces/workspace-access.guard';

/**
 * ticket #1486 — what agents used and what it was worth: cost and model on every Runner run, and ONE read that totals them by agent,
 * by model and by week. Real fixtures: an admin, the Runner's owner (a member who owns the agents), another member, a guest with
 * only an Agents grant, a guest with Agents + Runs grants and a guest with nothing. Every run is the real thing (a wake, a claim and
 * a completion over HTTP); only the Run's creation time is moved, in SQL, so the hand-computed sample below falls where it says.
 */
let app: NestFastifyApplication;
let ws: string;
let agentsDbId: string;
let runsDbId: string;
let admin: { token: string; email: string };
let owner: Person;
let other: Person;
let agentsOnlyGuest: Person;
let agentsAndRunsGuest: Person;
let noGrantGuest: Person;
let adminId = '';
let runner: { token: string; id: string };
let aiOwn = '';
let scopeWrite = '';
const { pool } = connectTestDb();
vi.setConfig({ testTimeout: 120_000 });

const TOOLS = [{ id: 'claude-code', name: 'Claude Code', installed: true, version: '2.1.104', logged_in: true }];
const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const asRunner = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
type Claimed = { id: string; nonce: string; run_id: string };
const claimOne = async (): Promise<Claimed> => {
  const res = await asRunner(runner.token, 'POST', '/runner/v1/claim', { wait_seconds: 0, max: 1 });
  expect(res.statusCode, res.body).toBe(200);
  const wakes = (res.json() as { wakes: Claimed[] }).wakes;
  expect(wakes, 'the agent should have been given the wake').toHaveLength(1);
  return wakes[0]!;
};
const complete = (w: Claimed, body: Record<string, unknown>) => asRunner(runner.token, 'POST', `/runner/v1/wakes/${w.id}/complete`, { nonce: w.nonce, exit: 'ok', summary: 'x', ...body });
const runRecord = async (runId: string) => (await as(admin.token, 'GET', `/workspaces/${ws}/databases/${runsDbId}/records/${runId}`)).json() as { values: Record<string, unknown> };

async function mkAgent(name: string): Promise<string> {
  const res = await as(owner.token, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/records`, { values: { name, enabled: true, ai_mode: aiOwn, scopes: [scopeWrite] } });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().id as string;
  expect((await as(owner.token, 'PUT', `/workspaces/${ws}/runner-assignments/${id}`, { runner_id: runner.id })).statusCode).toBe(200);
  return id;
}
async function wake(agent: string) {
  await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where agent_id = $1 and status in ('queued','claimed')", [agent]);
  const res = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agent}/run`);
  expect(res.statusCode, res.body).toBe(201);
}
/** One whole run, then its Run record moved to `created`. `body` is exactly what a Runner sends in its completion; null = never completed (still in progress). */
async function mkRun(agent: string, created: string, body: Record<string, unknown> | null): Promise<string> {
  await wake(agent);
  const w = await claimOne();
  if (body) {
    const res = await complete(w, body);
    expect(res.statusCode, res.body).toBe(200);
  }
  await pool.query('update records set created_at = $1::timestamptz where id = $2', [created, w.run_id]);
  return w.run_id;
}
const usage = async (who: { token: string }, query = '') => as(who.token, 'GET', `/workspaces/${ws}/agent-runs/usage${query}`);

// ── the hand-computed sample ──────────────────────────────────────────────────────────────────────────────────────────────────────
// "now" is Wednesday 17 June 2026 09:00 UTC. The current ISO week starts Monday 15 June; twelve weeks back starts Monday 30 March.
const NOW = new Date('2026-06-17T09:00:00.000Z');
let alpha = '';
let beta = '';
let gamma = '';
const adminMembership = () => ({ workspaceId: ws, userId: adminId, role: 'admin' }) as unknown as Membership;
const read = async (period: (typeof USAGE_PERIODS)[number], agentId?: string) => {
  const out = await app.get(AgentUsageService).usage(adminMembership(), { period, agentId }, NOW);
  expect(out, 'the admin must see usage').not.toBeNull();
  return out!;
};

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'UsageAdmin');
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'Usage WS' })).json().id;
  const ensured = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json();
  agentsDbId = ensured.agentsDb.id;
  runsDbId = ensured.runsDb.id;
  const opt = async (dbId: string, field: string) =>
    Object.fromEntries((await pool.query('select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = $2', [dbId, field])).rows.map((r: { label: string; id: string }) => [r.label, r.id]));
  aiOwn = (await opt(agentsDbId, 'ai_mode'))['Your own AI']!;
  scopeWrite = (await opt(agentsDbId, 'scopes')).write!;
  adminId = (await as(admin.token, 'GET', '/me')).json().id;
  owner = await joinAs(app, admin.token, ws, 'UsageOwner', 'member');
  other = await joinAs(app, admin.token, ws, 'UsageOther', 'member');
  agentsOnlyGuest = await joinAs(app, admin.token, ws, 'UsageGuestA', 'guest', [{ database_id: agentsDbId, role: 'viewer' }]);
  agentsAndRunsGuest = await joinAs(app, admin.token, ws, 'UsageGuestAR', 'guest', [{ database_id: agentsDbId, role: 'viewer' }, { database_id: runsDbId, role: 'viewer' }]);
  // "No grant on agents or runs": a guest whose only grant is on an unrelated database.
  const spaceId = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  const otherDb = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name: 'Unrelated' })).json().id as string;
  noGrantGuest = await joinAs(app, admin.token, ws, 'UsageGuestN', 'guest', [{ database_id: otherDb, role: 'viewer' }]);
  const code = (await as(owner.token, 'POST', `/workspaces/${ws}/runners/pairing-codes`)).json() as { code: string };
  const paired = await asRunner('x', 'POST', '/runner/v1/pair', { code: code.code, machine_name: "Owner's MacBook", tools: TOOLS, runner_version: '0.1.0', protocol_version: 1 });
  expect(paired.statusCode, paired.body).toBe(201);
  const { token, runner: r } = paired.json() as { token: string; runner: { id: string } };
  expect((await as(owner.token, 'POST', `/workspaces/${ws}/runners/${r.id}/activate`, { tool: 'claude-code' })).statusCode).toBe(200);
  runner = { token, id: r.id };

  alpha = await mkAgent('Usage Alpha');
  beta = await mkAgent('Usage Beta');
  gamma = await mkAgent('Usage Gamma');
  // Each line: agent, when the Run was created, and EXACTLY what the Runner sent. The Runs that follow are the whole sample.
  await mkRun(alpha, '2026-06-17T08:00:00.000Z', { usage: { tokens_in: 100, tokens_out: 50 }, estimated_cost_usd: 0.1, model: 'claude-sonnet-5-6' }); // R1
  await mkRun(alpha, '2026-06-15T00:00:00.000Z', { usage: { tokens_in: 200, tokens_out: 100 }, estimated_cost_usd: 0.2, model: 'claude-sonnet-5-6' }); // R2: Monday 00:00 exactly
  await mkRun(alpha, '2026-06-14T23:59:59.999Z', { usage: { tokens_in: 1000, tokens_out: 500 }, estimated_cost_usd: 1.5, model: 'claude-opus-5-6' }); // R3: Sunday's last millisecond
  await mkRun(beta, '2026-06-01T00:00:00.000Z', { usage: { tokens_in: 10, tokens_out: 5 }, estimated_cost_usd: 0.0123, model: 'claude-haiku-4-5-20251001' }); // R4: the first of June
  await mkRun(beta, '2026-05-31T23:59:59.999Z', { usage: { tokens_in: 20, tokens_out: 10 } }); // R5: an older Runner: tokens, no cost, no model
  await mkRun(beta, '2026-05-01T00:00:00.000Z', {}); // R6: no usage at all
  await mkRun(alpha, '2026-04-30T23:59:59.999Z', { usage: { tokens_in: 5, tokens_out: 5 }, estimated_cost_usd: 0.3, model: 'claude-sonnet-5-6' }); // R7
  await mkRun(alpha, '2026-03-30T00:00:00.000Z', { usage: { tokens_in: 7, tokens_out: 7 }, estimated_cost_usd: 7, model: 'claude-sonnet-5-6' }); // R8: the window's first instant
  await mkRun(alpha, '2026-03-29T23:59:59.999Z', { usage: { tokens_in: 9, tokens_out: 9 }, estimated_cost_usd: 9, model: 'claude-sonnet-5-6' }); // R9: one millisecond before it
  await mkRun(gamma, '2026-06-17T08:30:00.000Z', null); // R10: started, never finished
}, 600_000);

beforeEach(async () => {
  await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where workspace_id = $1 and status in ('queued','claimed')", [ws]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('AC1: a Runner run stores its cost and the model, exactly as sent', () => {
  it('the Run record carries the estimated cost and the model verbatim, version and all (never mapped, shortened or rounded up)', async () => {
    const id = await mkRun(alpha, new Date().toISOString(), { usage: { tokens_in: 1, tokens_out: 1 }, estimated_cost_usd: 0.0421337, model: 'claude-opus-5-6[1m]' });
    const v = (await runRecord(id)).values;
    expect(v.estimated_cost_usd).toBe(0.0421337);
    expect(v.model).toBe('claude-opus-5-6[1m]');
    const f = (await pool.query("select api_name, type, display_name from fields where database_id = $1 and api_name in ('estimated_cost_usd','model') order by api_name", [runsDbId])).rows;
    expect(f).toEqual([
      { api_name: 'estimated_cost_usd', type: 'number', display_name: 'Estimated cost (USD)' },
      { api_name: 'model', type: 'text', display_name: 'Model' },
    ]);
  });

  it('a person, and the agent itself, cannot write them: the runtime owns both', async () => {
    const id = await mkRun(alpha, new Date().toISOString(), { usage: { tokens_in: 1, tokens_out: 1 } });
    for (const [key, value] of [['estimated_cost_usd', 5], ['model', 'forged']] as const) {
      const res = await as(admin.token, 'PATCH', `/workspaces/${ws}/databases/${runsDbId}/records/${id}`, { values: { [key]: value } });
      expect(res.statusCode, `${key}: ${res.body}`).toBe(422);
    }
    expect((await runRecord(id)).values.estimated_cost_usd ?? null).toBeNull();
  });

  it('two attempts of one Run add their reported costs up with no float dust (0.1 + 0.2 is 0.3), and the model is the latest one named', async () => {
    expect(addCost(null, null)).toBeNull();
    expect(addCost(null, 0.1)).toBe(0.1);
    expect(addCost(0.1, 0.2)).toBe(0.3);
    expect(addCost(0.1, null)).toBe(0.1); // an attempt that reported none leaves the total, it does not become 0
    const agent = await mkAgent('Usage Resumer');
    await wake(agent);
    const w = await claimOne();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect((await complete(w, { exit: 'limit_reached', limit_reached_until: until, usage: { tokens_in: 10, tokens_out: 5 }, estimated_cost_usd: 0.1, model: 'claude-sonnet-5-6' })).statusCode).toBe(200);
    await pool.query("update agent_wakes set not_before = now() - interval '1 minute' where id = $1", [w.id]);
    await pool.query('update runners set paused_until = null, pause_reason = null where id = $1', [runner.id]);
    const again = await claimOne();
    expect(again.run_id).toBe(w.run_id); // the same Run
    expect((await complete(again, { usage: { tokens_in: 1, tokens_out: 1 }, estimated_cost_usd: 0.2, model: 'claude-sonnet-5-6' })).statusCode).toBe(200);
    const v = (await runRecord(w.run_id)).values;
    expect(v.estimated_cost_usd).toBe(0.3);
    expect(v.tokens_in).toBe(11);
  });
});

describe('AC2: a Runner on the previous version still completes runs, and its run has no cost (empty, never 0)', () => {
  it('a completion with no cost and no model (the old body) is accepted, and the Run has neither', async () => {
    const id = await mkRun(beta, new Date().toISOString(), { usage: { tokens_in: 40, tokens_out: 2 } });
    const v = (await runRecord(id)).values;
    expect(v.tokens_in).toBe(40);
    expect(v.estimated_cost_usd ?? null).toBeNull();
    expect(v.model ?? null).toBeNull();
  });

  it('a new Runner that spells "not reported" as null is accepted too, and a bad cost is refused instead of stored', async () => {
    await wake(beta);
    const w = await claimOne();
    for (const bad of [-1, 2_000_000, 'free']) {
      const res = await complete(w, { estimated_cost_usd: bad });
      expect(res.statusCode, `${bad}: ${res.body}`).toBe(422);
    }
    const ok = await complete(w, { estimated_cost_usd: null, model: null, usage: { tokens_in: 1, tokens_out: 1 } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await runRecord(w.run_id)).values.estimated_cost_usd ?? null).toBeNull();
    await pool.query('update records set created_at = $1::timestamptz where id = $2', ['2000-01-01T00:00:00Z', w.run_id]); // out of every window
  });
});

describe('AC3: totals by agent, by model and by week match the hand-added sample', () => {
  // The expected numbers are added up by hand from the ten Runs listed in beforeAll (R1..R10), never read back from the code under test.
  // Window for 12 weeks: Monday 30 March 00:00:00.000Z up to Monday 22 June (exclusive). R9 is one millisecond before it and is NOT counted.
  const zero = { runs: 0, tokens_in: null, tokens_out: null, estimated_cost_usd: null, runs_without_cost: 0, runs_without_tokens: 0, runs_unfinished: 0 };

  it('12 weeks: the whole period, counting only what the tools reported and saying how much is missing', async () => {
    const out = await read('last_12_weeks');
    expect(out.period).toEqual({ key: 'last_12_weeks', from: '2026-03-30T00:00:00.000Z', to: '2026-06-22T00:00:00.000Z', timezone: 'UTC', week_starts_on: 'monday' });
    // runs R1..R8 and R10 = 9. tokens in 100+200+1000+10+20+5+7 = 1342, out 50+100+500+5+10+5+7 = 677. cost 0.1+0.2+1.5+0.0123+0.3+7 = 9.1123.
    // No cost: R5 (older Runner), R6 (no usage), R10 (not finished) = 3. No tokens: R6, R10 = 2. Not finished: R10 = 1.
    expect(out.totals).toEqual({ runs: 9, tokens_in: 1342, tokens_out: 677, estimated_cost_usd: 9.1123, runs_without_cost: 3, runs_without_tokens: 2, runs_unfinished: 1 });
    expect(out.cost_note).toContain('not a bill');
  });

  it('by agent: most estimated cost first, an agent with no cost last; a missing cost is null, never 0', async () => {
    const out = await read('last_12_weeks');
    expect(out.by_agent.map((a) => a.agent.name)).toEqual(['Usage Alpha', 'Usage Beta', 'Usage Gamma']);
    // Alpha R1 R2 R3 R7 R8: 5 runs, in 100+200+1000+5+7 = 1312, out 50+100+500+5+7 = 662, cost 0.1+0.2+1.5+0.3+7 = 9.1.
    expect(out.by_agent[0]).toMatchObject({ agent: { id: alpha, deleted: false }, runs: 5, tokens_in: 1312, tokens_out: 662, estimated_cost_usd: 9.1, runs_without_cost: 0, runs_without_tokens: 0, runs_unfinished: 0 });
    // Beta R4 R5 R6: 3 runs, in 10+20 = 30, out 5+10 = 15, cost 0.0123 (R5 and R6 reported none), R6 reported no tokens.
    expect(out.by_agent[1]).toMatchObject({ agent: { id: beta }, runs: 3, tokens_in: 30, tokens_out: 15, estimated_cost_usd: 0.0123, runs_without_cost: 2, runs_without_tokens: 1, runs_unfinished: 0 });
    // Gamma R10: one run, started and not finished: nothing reported, and that is null, not 0.
    expect(out.by_agent[2]).toMatchObject({ agent: { id: gamma }, runs: 1, tokens_in: null, tokens_out: null, estimated_cost_usd: null, runs_without_cost: 1, runs_without_tokens: 1, runs_unfinished: 1 });
    expect(out.by_agent.reduce((n, a) => n + a.runs, 0)).toBe(out.totals.runs);
  });

  it('by model: each model as the Runner named it, a run that named none in a group of its own', async () => {
    const out = await read('last_12_weeks');
    expect(out.by_model.map((m) => m.model)).toEqual(['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-4-5-20251001', null]);
    // sonnet R1 R2 R7 R8: in 100+200+5+7 = 312, out 50+100+5+7 = 162, cost 0.1+0.2+0.3+7 = 7.6.
    expect(out.by_model[0]).toMatchObject({ runs: 4, tokens_in: 312, tokens_out: 162, estimated_cost_usd: 7.6, runs_without_cost: 0 });
    expect(out.by_model[1]).toMatchObject({ runs: 1, tokens_in: 1000, tokens_out: 500, estimated_cost_usd: 1.5 });
    expect(out.by_model[2]).toMatchObject({ runs: 1, tokens_in: 10, tokens_out: 5, estimated_cost_usd: 0.0123 });
    // no model: R5 R6 R10, in 20, out 10, no cost at all, R6 and R10 no tokens, R10 not finished.
    expect(out.by_model[3]).toEqual({ model: null, runs: 3, tokens_in: 20, tokens_out: 10, estimated_cost_usd: null, runs_without_cost: 3, runs_without_tokens: 2, runs_unfinished: 1 });
    expect(out.by_model.reduce((n, m) => n + m.runs, 0)).toBe(out.totals.runs);
  });

  it('by week: every one of the twelve Mondays is there, in order, empty weeks included; a run on Monday 00:00 is in that week and one a millisecond earlier is in the week before', async () => {
    const out = await read('last_12_weeks');
    expect(out.by_week.map((w) => w.week_start)).toEqual(['2026-03-30', '2026-04-06', '2026-04-13', '2026-04-20', '2026-04-27', '2026-05-04', '2026-05-11', '2026-05-18', '2026-05-25', '2026-06-01', '2026-06-08', '2026-06-15']);
    const by = Object.fromEntries(out.by_week.map((w) => [w.week_start, w]));
    expect(by['2026-03-30']).toEqual({ week_start: '2026-03-30', runs: 1, tokens_in: 7, tokens_out: 7, estimated_cost_usd: 7, runs_without_cost: 0, runs_without_tokens: 0, runs_unfinished: 0 }); // R8, the window's first instant
    expect(by['2026-04-27']).toEqual({ week_start: '2026-04-27', runs: 2, tokens_in: 5, tokens_out: 5, estimated_cost_usd: 0.3, runs_without_cost: 1, runs_without_tokens: 1, runs_unfinished: 0 }); // R7 Thursday 30 April, R6 Friday 1 May
    expect(by['2026-05-25']).toEqual({ week_start: '2026-05-25', runs: 1, tokens_in: 20, tokens_out: 10, estimated_cost_usd: null, runs_without_cost: 1, runs_without_tokens: 0, runs_unfinished: 0 }); // R5, Sunday 31 May 23:59:59.999
    expect(by['2026-06-01']).toMatchObject({ runs: 1, estimated_cost_usd: 0.0123 }); // R4, Monday 1 June 00:00 exactly
    expect(by['2026-06-08']).toMatchObject({ runs: 1, tokens_in: 1000, estimated_cost_usd: 1.5 }); // R3, Sunday 14 June 23:59:59.999
    // R1 0.1 + R2 0.2 = 0.3 exactly (no 0.30000000000000004), R10 is in progress.
    expect(by['2026-06-15']).toEqual({ week_start: '2026-06-15', runs: 3, tokens_in: 300, tokens_out: 150, estimated_cost_usd: 0.3, runs_without_cost: 1, runs_without_tokens: 1, runs_unfinished: 1 });
    for (const w of ['2026-04-06', '2026-04-13', '2026-04-20', '2026-05-04', '2026-05-11', '2026-05-18']) expect(by[w]).toEqual({ week_start: w, ...zero });
    expect(out.by_week.reduce((n, w) => n + w.runs, 0)).toBe(out.totals.runs);
  });

  it('this month (June): from the 1st 00:00 UTC, to the 1st of July; weeks are listed whole even where the month cuts them', async () => {
    const out = await read('this_month');
    expect(out.period).toMatchObject({ key: 'this_month', from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' });
    // R1 R2 R3 R4 R10: 5 runs, in 100+200+1000+10 = 1310, out 50+100+500+5 = 655, cost 0.1+0.2+1.5+0.0123 = 1.8123, R10 has none.
    expect(out.totals).toEqual({ runs: 5, tokens_in: 1310, tokens_out: 655, estimated_cost_usd: 1.8123, runs_without_cost: 1, runs_without_tokens: 1, runs_unfinished: 1 });
    expect(out.by_week.map((w) => w.week_start)).toEqual(['2026-06-01', '2026-06-08', '2026-06-15', '2026-06-22', '2026-06-29']);
  });

  it('last month (May): R5 (31 May 23:59:59.999) is in, R6 (1 May 00:00) is in, R7 (30 April) is not; neither reported a cost, so the cost is null and both are counted as missing', async () => {
    const out = await read('last_month');
    expect(out.period).toMatchObject({ key: 'last_month', from: '2026-05-01T00:00:00.000Z', to: '2026-06-01T00:00:00.000Z' });
    expect(out.totals).toEqual({ runs: 2, tokens_in: 20, tokens_out: 10, estimated_cost_usd: null, runs_without_cost: 2, runs_without_tokens: 1, runs_unfinished: 0 });
    expect(out.by_week.map((w) => w.week_start)).toEqual(['2026-04-27', '2026-05-04', '2026-05-11', '2026-05-18', '2026-05-25']);
  });

  it('one agent: only its runs, the same rules', async () => {
    const out = await read('last_12_weeks', beta);
    expect(out.totals).toEqual({ runs: 3, tokens_in: 30, tokens_out: 15, estimated_cost_usd: 0.0123, runs_without_cost: 2, runs_without_tokens: 1, runs_unfinished: 0 });
    expect(out.by_agent.map((a) => a.agent.name)).toEqual(['Usage Beta']);
    expect(out.by_model.map((m) => m.model)).toEqual(['claude-haiku-4-5-20251001', null]);
  });

  it('a period with no runs is a true zero in runs and null in the rest, with every week still listed', async () => {
    const out = await app.get(AgentUsageService).usage(adminMembership(), { period: 'this_month' }, new Date('2025-01-10T00:00:00Z'));
    expect(out!.totals).toEqual(zero);
    expect(out!.by_agent).toEqual([]);
    expect(out!.by_week).toHaveLength(5);
  });

  it('the same numbers over HTTP, for the real clock: the default period is this month and an unknown period is refused', async () => {
    const res = await usage(admin);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().period.key).toBe('this_month');
    expect(res.json()).toEqual(expect.objectContaining({ totals: expect.any(Object), by_agent: expect.any(Array), by_model: expect.any(Array), by_week: expect.any(Array), cost_note: expect.any(String) }));
    expect([400, 422]).toContain((await usage(admin, '?period=forever')).statusCode);
  });
});

describe('the periods and the weeks, as pure rules', () => {
  it('weeks start on Monday, UTC, whatever day it is', () => {
    expect(weekStart(new Date('2026-06-14T23:59:59.999Z')).toISOString()).toBe('2026-06-08T00:00:00.000Z'); // Sunday
    expect(weekStart(new Date('2026-06-15T00:00:00.000Z')).toISOString()).toBe('2026-06-15T00:00:00.000Z'); // Monday
    expect(weekStart(new Date('2026-06-17T09:00:00.000Z')).toISOString()).toBe('2026-06-15T00:00:00.000Z');
    expect(weekStart(new Date('2027-01-01T12:00:00.000Z')).toISOString()).toBe('2026-12-28T00:00:00.000Z'); // across the new year
  });

  it('twelve weeks end with the current part-week, and a month is a UTC calendar month, across a year end too', () => {
    expect(weeksOf(usagePeriod('last_12_weeks', new Date('2026-06-17T09:00:00Z')))).toHaveLength(12);
    const jan = usagePeriod('last_month', new Date('2027-01-05T00:00:00Z'));
    expect([jan.startsAt.toISOString(), jan.endsAt.toISOString()]).toEqual(['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
    const sunday = usagePeriod('last_12_weeks', new Date('2026-06-21T23:59:59.999Z')); // the last instant of the week
    expect(sunday.endsAt.toISOString()).toBe('2026-06-22T00:00:00.000Z');
    expect(usagePeriod('last_12_weeks', new Date('2026-06-22T00:00:00.000Z')).endsAt.toISOString()).toBe('2026-06-29T00:00:00.000Z');
  });
});

describe('AC4: a person sees only runs they may already see', () => {
  it('an admin and a member (an open Runs database) see it; the agent filter narrows it to one agent', async () => {
    for (const who of [admin, owner, other]) {
      const res = await usage(who, '?period=this_month');
      expect(res.statusCode, res.body).toBe(200);
    }
    const one = await usage(owner, `?period=this_month&agent=${beta}`);
    expect(one.statusCode).toBe(200);
    expect(one.json().by_agent.every((a: { agent: { id: string } }) => a.agent.id === beta)).toBe(true);
  });

  it('a guest with only an Agents grant, a guest with only a Runs grant and a guest with nothing get the 404 a missing id gets, not an empty total', async () => {
    const runsOnly = await joinAs(app, admin.token, ws, 'UsageGuestR', 'guest', [{ database_id: runsDbId, role: 'viewer' }]);
    for (const who of [agentsOnlyGuest, runsOnly, noGrantGuest]) {
      const res = await usage(who, '?period=this_month');
      expect(res.statusCode, res.body).toBe(404);
    }
    expect((await usage(admin, '?agent=00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await usage(admin, '?agent=not-an-id')).statusCode).toBe(404);
    // A record that exists but is not an agent (a Run) is not an agent either.
    const someRun = (await pool.query('select id from records where database_id = $1 limit 1', [runsDbId])).rows[0].id as string;
    expect((await usage(admin, `?agent=${someRun}`)).statusCode).toBe(404);
  });

  it('a guest is closed out of the system databases whatever it is granted: holding BOTH grants still gets the 404, never the admin\'s numbers', async () => {
    const g = await usage(agentsAndRunsGuest, '?period=this_month');
    expect(g.statusCode, g.body).toBe(404);
    expect(g.body).not.toContain('estimated_cost_usd');
  });

  it('the run credential of an agent acts as the agent\'s owner and sees exactly what that member sees, no more (the same door as GET /agents/{agent}/budget)', async () => {
    await wake(alpha);
    const w = (await asRunner(runner.token, 'POST', '/runner/v1/claim', { wait_seconds: 0, max: 1 })).json().wakes[0] as Claimed & { credential: { token: string } };
    const viaCredential = await usage({ token: w.credential.token });
    const viaOwner = await usage(owner);
    expect(viaCredential.statusCode, viaCredential.body).toBe(200);
    expect(viaCredential.json().totals).toEqual(viaOwner.json().totals);
    expect((await complete(w, { usage: { tokens_in: 1, tokens_out: 1 } })).statusCode).toBe(200);
    await pool.query('update records set created_at = $1::timestamptz where id = $2', ['2000-01-01T00:00:00Z', w.run_id]); // out of every window
  });

  it('a person\'s token bound to a space does not open them either, and the same person with an unbound token does', async () => {
    const spaceId = (await as(owner.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id as string;
    const minted = await as(owner.token, 'POST', `/workspaces/${ws}/tokens`, { name: 'usage-bound', scope: 'read', space_ids: [spaceId] });
    if (minted.statusCode === 201) {
      const tok = (minted.json() as { token: string }).token;
      expect((await usage({ token: tok })).statusCode).toBe(404);
    }
    expect((await usage(owner)).statusCode).toBe(200);
  });

  it('no token is a 401', async () => {
    expect((await usage({ token: '' })).statusCode).toBe(401);
  });
});

describe('a workspace whose Runs database predates the two fields (runs last: it removes the fields)', () => {
  it('counts its old runs as having no cost and no model, instead of 0, and ensure puts the fields back once', async () => {
    const before = await read('last_12_weeks');
    expect(before.totals.estimated_cost_usd).not.toBeNull();
    await pool.query("delete from fields where database_id = $1 and api_name in ('estimated_cost_usd','model')", [runsDbId]);
    const legacy = await read('last_12_weeks');
    expect(legacy.totals.estimated_cost_usd).toBeNull();
    expect(legacy.totals.runs).toBe(before.totals.runs);
    expect(legacy.totals.runs_without_cost).toBe(legacy.totals.runs);
    expect(legacy.by_model).toHaveLength(1);
    expect(legacy.by_model[0]!.model).toBeNull();
    for (let i = 0; i < 2; i++) expect((await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).statusCode).toBeLessThan(300);
    expect((await pool.query("select count(*)::int n from fields where database_id = $1 and api_name in ('estimated_cost_usd','model')", [runsDbId])).rows[0].n).toBe(2);
  });
});
