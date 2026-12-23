import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { AgentWakesService } from '../src/runners/agent-wakes.service';
import { holdFor, holdsFor } from '../src/runners/runner-sharing';
import type { SharingRunner } from '../src/runners/runner-sharing';
import { maskRunState } from '../src/runners/run-state';
import { runners } from '../src/db/schema';
import type { Db } from '../src/db/client';

/**
 * ticket #1520 — a Claude login that `claude auth status` calls fine and every run then fails with a 401. The Runner reports the run as
 * `error` with `reason: 'login_expired'` and puts `login` on the tool in its heartbeat. Here: the SERVER half. The wake goes back to the
 * queue without spending an attempt, nothing is claimed while the login is flagged, the Runner and the run both say so, and the
 * heartbeat that drops the flag is what lets the same wake run again. (The Runner half is `packages/runner/test/login-expired*.test.ts`,
 * with a fake CLI. No real Claude run was made for either.)
 */
let app: NestFastifyApplication;
let wakes: AgentWakesService;
let db: Db;
let ws: string;
let agentsDbId: string;
let admin: { token: string; email: string };
let owner: Person;
let aiModeIds: Record<string, string> = {};
const { pool } = connectTestDb();

const TOOLS = [{ id: 'claude-code', name: 'Claude Code', installed: true, version: '2.1.104', logged_in: true }];
const LOGIN = { state: 'needs_renewal', command: 'claude /login', since: '2026-12-23T10:00:00.000Z' };
const BROKEN = [{ ...TOOLS[0]!, logged_in: false, login: LOGIN }];
const report = (tools: unknown[] = TOOLS) => ({ machine_name: "Owner's MacBook", tools, runner_version: '0.1.0', protocol_version: 1 });
const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const asRunner = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
const claim = (token: string) => asRunner(token, 'POST', '/runner/v1/claim', { wait_seconds: 0 });
const beat = (token: string, tools: unknown[]) => asRunner(token, 'POST', '/runner/v1/heartbeat', report(tools));
const complete = (token: string, wakeId: string, body: unknown) => asRunner(token, 'POST', `/runner/v1/wakes/${wakeId}/complete`, body);

async function mkAgent(name: string): Promise<string> {
  const res = await as(owner.token, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/records`, { values: { name, enabled: true, ai_mode: aiModeIds['Your own AI'] } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function pairRunner(agentIds: string[]) {
  const code = (await as(owner.token, 'POST', `/workspaces/${ws}/runners/pairing-codes`)).json() as { code: string };
  const paired = await asRunner('x', 'POST', '/runner/v1/pair', { code: code.code, ...report() });
  expect(paired.statusCode, paired.body).toBe(201);
  const { token, runner } = paired.json() as { token: string; runner: { id: string } };
  expect((await as(owner.token, 'POST', `/workspaces/${ws}/runners/${runner.id}/activate`, { tool: 'claude-code' })).statusCode).toBe(200);
  for (const agent of agentIds) expect((await as(owner.token, 'PUT', `/workspaces/${ws}/runner-assignments/${agent}`, { runner_id: runner.id })).statusCode).toBe(200);
  return { token, id: runner.id };
}

async function freshWake(agent: string) {
  await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where agent_id = $1 and status in ('queued','claimed')", [agent]);
  const res = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agent}/run`);
  expect(res.statusCode, res.body).toBe(201);
  return (await pool.query("select id, run_id from agent_wakes where agent_id = $1 and status = 'queued'", [agent])).rows[0] as { id: string; run_id: string };
}

const wakeRow = async (id: string) => (await pool.query('select status, attempts, not_before, runner_id from agent_wakes where id = $1', [id])).rows[0] as { status: string; attempts: number; not_before: Date; runner_id: string | null };
const runnerRow = async (id: string) => (await db.query.runners.findFirst({ where: eq(runners.id, id) }))!;
const listed = async (id: string) => ((await as(owner.token, 'GET', `/workspaces/${ws}/runners`)).json().data as Array<Record<string, any>>).find((r) => r.id === id)!;
const runStateOf = async (agent: string, wakeId: string) => ((await as(admin.token, 'GET', `/workspaces/${ws}/agent-wakes?agent=${agent}`)).json().data as Array<any>).find((x) => x.id === wakeId).run_state;
/** The Run record's status label and its stored session id / steps log, read straight from the table. */
async function runValues(runId: string) {
  const r = (await pool.query('select r.values, r.database_id from records r where r.id = $1', [runId])).rows[0] as { values: Record<string, unknown>; database_id: string };
  const fields = (await pool.query('select id, api_name from fields where database_id = $1', [r.database_id])).rows as Array<{ id: string; api_name: string }>;
  const byName = Object.fromEntries(fields.map((f) => [f.api_name, r.values[f.id]]));
  const status = byName.status ? ((await pool.query('select label from select_options where id = $1', [byName.status])).rows[0] as { label: string } | undefined)?.label : undefined;
  return { ...byName, status } as Record<string, any>;
}

beforeAll(async () => {
  app = await createTestApp();
  wakes = app.get(AgentWakesService);
  db = (wakes as unknown as { db: Db }).db;
  admin = await signUpUser(app, 'LoginAdmin');
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'Login WS' })).json().id;
  agentsDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json().agentsDb.id;
  const opts = await pool.query("select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = 'ai_mode'", [agentsDbId]);
  aiModeIds = Object.fromEntries(opts.rows.map((r: { label: string; id: string }) => [r.label, r.id]));
  owner = await joinAs(app, admin.token, ws, 'LoginOwner', 'member');
}, 180_000);

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('ticket #1520: a run that ends because the login needs renewing', () => {
  it('goes back to the queue: no failure, no attempt used, no limit pause, no session id kept, and the Run says why', async () => {
    const agent = await mkAgent('Login bot');
    const r = await pairRunner([agent]);
    const w = await freshWake(agent);
    const got = (await claim(r.token)).json().wakes[0];
    expect(got.id).toBe(w.id);

    const done = await complete(r.token, w.id, { nonce: got.nonce, exit: 'error', reason: 'login_expired', error: 'The Claude login on this computer needs renewing: run `claude /login` and sign in.', session_id: 'sess-of-a-failed-run' });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ status: 'queued', requeued: true, repeated: false, reason: 'login_expired' });

    expect(await wakeRow(w.id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect((await runnerRow(r.id)).pausedUntil).toBeNull(); // it is not the subscription limit
    const run = await runValues(w.run_id);
    expect(run.status).toBe('Queued');
    expect(run.session_id ?? null).toBeNull(); // never kept as a session to continue (ticket #1509)
    // the retry of the same completion (a dropped response) is answered, not applied twice
    const again = await complete(r.token, w.id, { nonce: got.nonce, exit: 'error', reason: 'login_expired', error: 'x' });
    expect(again.json()).toMatchObject({ requeued: true, repeated: true });
    expect(await wakeRow(w.id)).toMatchObject({ status: 'queued', attempts: 0 });
    await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where id = $1", [w.id]);
  });

  it('is only an ERROR: the same reason on a run that succeeded changes nothing, and an error with no reason still FAILS the wake (an older Runner)', async () => {
    const agent = await mkAgent('Login negative bot');
    const r = await pairRunner([agent]);
    const w1 = await freshWake(agent);
    const g1 = (await claim(r.token)).json().wakes[0];
    const okRes = await complete(r.token, w1.id, { nonce: g1.nonce, exit: 'ok', reason: 'login_expired', summary: 'Done', session_id: 'sess-ok' });
    expect(okRes.json()).toMatchObject({ status: 'done', requeued: false });
    expect((await runValues(w1.run_id)).session_id).toBe('sess-ok'); // a run that succeeded keeps its session

    const w2 = await freshWake(agent);
    const g2 = (await claim(r.token)).json().wakes[0];
    const bad = await complete(r.token, w2.id, { nonce: g2.nonce, exit: 'error', error: 'Failed to authenticate. 401', session_id: 'sess-bad' });
    expect(bad.json()).toMatchObject({ status: 'failed', requeued: false });
    expect(await wakeRow(w2.id)).toMatchObject({ status: 'failed' });
    expect((await runValues(w2.run_id)).session_id ?? null).toBeNull(); // a failed run's session id is dropped on the server too
  });

  it('refuses a reason it does not know with 422 and leaves the wake claimed', async () => {
    const agent = await mkAgent('Login 422 bot');
    const r = await pairRunner([agent]);
    const w = await freshWake(agent);
    const got = (await claim(r.token)).json().wakes[0];
    expect((await complete(r.token, w.id, { nonce: got.nonce, exit: 'error', reason: 'something_else' })).statusCode).toBe(422);
    expect(await wakeRow(w.id)).toMatchObject({ status: 'claimed' });
    await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where id = $1", [w.id]);
  });
});

describe('ticket #1520: while the Runner says the login needs renewing', () => {
  it('claims nothing (204 with the reason, no resume time), the Runner and the waiting run both say so with the command, and the heartbeat that drops it lets the SAME wake run', async () => {
    const agent = await mkAgent('Login waiting bot');
    const r = await pairRunner([agent]);
    const w = await freshWake(agent);
    const got = (await claim(r.token)).json().wakes[0];
    await complete(r.token, w.id, { nonce: got.nonce, exit: 'error', reason: 'login_expired', error: 'x' });

    // Nothing says so yet: the wake is simply queued.
    expect((await listed(r.id)).needs_login).toBeNull();

    // The Runner's heartbeat says it (what the Runner sends when it sees the failure).
    expect((await beat(r.token, BROKEN)).statusCode).toBe(200);
    const held = await claim(r.token);
    expect(held.statusCode).toBe(204);
    expect(held.headers['x-runner-hold-reason']).toBe('login_expired');
    expect(held.headers['x-runner-resumes-at']).toBeUndefined();
    expect(await wakeRow(w.id)).toMatchObject({ status: 'queued', attempts: 0 });

    // THE RUNNER says it, with the command, and its own `logged_in` is the Runner's override (false), not the tool's old yes.
    const row = await listed(r.id);
    expect(row.needs_login).toEqual({ tool: 'claude-code', command: 'claude /login', since: LOGIN.since });
    expect(row.hold).toEqual({ reason: 'login_expired', resumes_at: null });
    expect(row.tools[0]).toMatchObject({ logged_in: false, login: LOGIN });

    // THE RUN says it, with the command, and no time.
    const state = await runStateOf(agent, w.id);
    expect(state).toMatchObject({ state: 'waiting_for_login', tool: 'claude-code', fix_command: 'claude /login', runner_name: expect.any(String) });
    expect(state.until).toBeUndefined();

    // The person signs in; the Runner's next heartbeat has no `login`: the same wake is claimed, first attempt not spent.
    expect((await beat(r.token, TOOLS)).statusCode).toBe(200);
    expect((await listed(r.id)).needs_login).toBeNull();
    const again = await claim(r.token);
    expect(again.statusCode).toBe(200);
    expect(again.json().wakes[0].id).toBe(w.id);
    expect(await wakeRow(w.id)).toMatchObject({ status: 'claimed', attempts: 0 });
    await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where id = $1", [w.id]);
  });

  it('only the CHOSEN tool counts: a login problem on a tool the Runner is not using holds nothing', async () => {
    const agent = await mkAgent('Login other tool bot');
    const r = await pairRunner([agent]);
    await beat(r.token, [...TOOLS, { id: 'cursor', installed: true, login: LOGIN }]);
    const w = await freshWake(agent);
    expect((await claim(r.token)).json().wakes[0].id).toBe(w.id);
    expect((await listed(r.id)).needs_login).toBeNull();
    await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where id = $1", [w.id]);
  });

  it('a heartbeat with a malformed login is refused (422) and stores nothing', async () => {
    const r = await pairRunner([]);
    for (const login of [{ state: 'broken', command: 'x' }, { state: 'needs_renewal', command: '' }, { state: 'needs_renewal', command: 'x'.repeat(81) }]) {
      expect((await beat(r.token, [{ ...TOOLS[0]!, login }])).statusCode).toBe(422);
    }
    expect((await listed(r.id)).needs_login).toBeNull();
  });
});

describe('ticket #1520: the hold, the order and the guest', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const runner = (over: Partial<SharingRunner> = {}): SharingRunner => ({ pausedUntil: null, chosenTool: 'claude-code', tools: [{ id: 'claude-code', installed: true, login: { state: 'needs_renewal', command: 'claude /login' } }], ...over });

  it('login_expired is the first hold and, with no time to wait for, the one shown even beside a dated limit', () => {
    const until = new Date('2026-12-23T15:00:00Z');
    expect(holdsFor(runner({ pausedUntil: until }), now).map((h) => h.reason)).toEqual(['login_expired', 'limit_reached']);
    expect(holdFor(runner({ pausedUntil: until }), now)).toEqual({ reason: 'login_expired', resumes_at: null });
    expect(holdsFor(runner({ tools: [{ id: 'claude-code', installed: true }] }), now)).toEqual([]);
  });

  it('a guest is told neither the machine nor the tool nor the command', () => {
    const masked = maskRunState({ state: 'waiting_for_login', runner_name: 'Ievgen MacBook', tool: 'claude-code', fix_command: 'claude /login', since: '2026-12-23T10:00:00.000Z' });
    expect(masked).toEqual({ state: 'waiting_for_login', runner_name: expect.not.stringContaining('MacBook'), since: '2026-12-23T10:00:00.000Z' });
    expect(JSON.stringify(masked)).not.toContain('claude');
  });
});
