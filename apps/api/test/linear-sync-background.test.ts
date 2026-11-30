import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { connectTestDb } from './helpers/db';
import { makeLinearFetcher, manyIssues } from './helpers/linear-fake';
import { LinearService } from '../src/integrations/linear.service';
import type { LinearFetcher } from '../src/integrations/linear.service';

/**
 * Ticket #1396 - Import pressed in production answered "The server sent an unexpected response (524)": the whole run happened inside the
 * HTTP request and the edge proxy ends any request at 100 s, so a real import (79 to 5712 issues) ended in a 524 even when the run was
 * healthy on the server. The endpoint now answers 202 `{ started_at }` once the run holds the lock, and the run goes on in the background.
 *
 * These tests use the fastify instance's own `inject`, NOT `app.inject`: the shared test app waits for a sync to finish and answers in
 * the old shape so the other Linear suites keep checking what an import does (helpers/app.ts). Here the raw contract is the subject.
 * No live data: the Linear side is the in-repo fake.
 */
const empty = { labels: { nodes: [] as unknown[] }, cycles: { nodes: [] as unknown[] }, projects: { nodes: [] as unknown[] } };
const TEAM = { id: 'team-b', key: 'BG', name: 'Background' };
const { db } = connectTestDb();
let app: NestFastifyApplication;
let linear: LinearService;
let admin: { token: string };
let member: { token: string };
let ws: string;

const raw = (method: string, url: string, payload?: unknown, token = admin.token) =>
  app.getHttpAdapter().getInstance().inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
const SYNC = () => `/workspaces/${ws}/integrations/linear/sync`;
const status = async () => (await raw('GET', `/workspaces/${ws}/integrations/linear`)).json().sync as {
  running: boolean; running_since: string | null; last_success_at: string | null; last_error: string | null; consecutive_failures: number;
  last_run: { issues: number; sprints?: number; projects?: number; comments_created?: number; duration_ms: number } | null;
};
const lockInDb = async () => ((await db.execute(sql`SELECT settings->'linear'->'sync_status'->>'running_since' AS r FROM workspaces WHERE id = ${ws}`)) as unknown as { rows: Array<{ r: string | null }> }).rows[0]!.r;
const waitFor = async (cond: () => Promise<boolean>, ms = 8000) => {
  const start = Date.now();
  while (Date.now() - start < ms) { if (await cond()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('condition not met in time');
};

/** A Linear that answers like the fake but holds every call until `release()`: a workspace too big to read inside one request. */
function gatedLinear(issues = 3) {
  const inner = makeLinearFetcher([{ ...TEAM, data: { ...empty, issues: { nodes: manyIssues(issues) } } }]);
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let calls = 0;
  const fetcher: LinearFetcher = async (query, variables, apiKey) => { calls++; await gate; return inner.fetcher(query, variables, apiKey); };
  return { fetcher, release: open, calls: () => calls };
}

beforeAll(async () => {
  app = await createTestApp();
  linear = app.get(LinearService);
  admin = await signUpUser(app, 'Background Admin');
  member = await signUpUser(app, 'Background Member');
  ws = (await raw('POST', '/workspaces', { name: 'Background WS' })).json().id;
  expect((await raw('POST', `/workspaces/${ws}/integrations/linear`, { api_key: 'lin_api_test', team_keys: ['BG'], import_options: { scope: 'all', include_history: true } })).statusCode).toBe(201);
}, 120_000);
afterAll(async () => { await app.close(); });

describe('#1396 the import runs in the background', () => {
  it('answers 202 with { started_at } while Linear is still being read, and the status says running, since then, until the run is over', async () => {
    const slow = gatedLinear();
    linear.fetcher = slow.fetcher;

    const t0 = Date.now();
    const res = await raw('POST', SYNC());
    const took = Date.now() - t0;
    expect(res.statusCode, res.body).toBe(202);
    expect(Object.keys(res.json()), 'only what a poller needs; the result is read from the status').toEqual(['started_at']);
    expect(Number.isNaN(Date.parse(res.json().started_at))).toBe(false);

    // The request is over while the run is still waiting on Linear: the gate has not been opened.
    await waitFor(async () => slow.calls() > 0);
    expect(took, 'answered at once, not after the import').toBeLessThan(1500);
    const mid = await status();
    expect(mid.running).toBe(true);
    expect(mid.running_since, "the status's `running_since` is the `started_at` the POST returned").toBe(res.json().started_at);
    expect(mid.last_success_at, 'nothing is final yet').toBeNull();

    slow.release();
    await waitFor(async () => !(await status()).running);
    const done = await status();
    expect(done.last_success_at).not.toBeNull();
    expect(done.last_error).toBeNull();
    expect(done.running_since).toBeNull();
    expect(done.last_run).toMatchObject({ issues: 3 });
    expect(typeof done.last_run!.sprints, 'what the page reports at the end is in the status, since the POST no longer returns it').toBe('number');
    expect(typeof done.last_run!.projects).toBe('number');
    expect(typeof done.last_run!.comments_created).toBe('number');
    expect(await lockInDb(), 'the lock is released').toBeNull();
  });

  it('a second press while a run is going is 409 and starts nothing; once it ends a press is accepted again', async () => {
    const slow = gatedLinear();
    linear.fetcher = slow.fetcher;
    expect((await raw('POST', SYNC())).statusCode).toBe(202);
    await waitFor(async () => slow.calls() > 0);
    const readsBefore = slow.calls();

    const again = await raw('POST', SYNC());
    expect(again.statusCode, again.body).toBe(409);
    expect(again.body).toContain('already running');
    expect(slow.calls(), 'the refused press did not read from Linear').toBe(readsBefore);

    slow.release();
    await waitFor(async () => !(await status()).running);
    linear.fetcher = makeLinearFetcher([{ ...TEAM, data: { ...empty, issues: { nodes: manyIssues(3) } } }]).fetcher;
    const next = await raw('POST', SYNC());
    expect(next.statusCode, next.body).toBe(202);
    await waitFor(async () => !(await status()).running);
  });

  it('a run that FAILS in the background is recorded on the status (not lost with the request), releases the lock, and the next press is accepted', async () => {
    linear.fetcher = async () => { throw new Error('Linear API unavailable'); };
    const res = await raw('POST', SYNC());
    expect(res.statusCode, 'the POST has already been answered; it cannot carry a failure that has not happened yet').toBe(202);
    await waitFor(async () => !(await status()).running);
    const failed = await status();
    expect(failed.last_error).toContain('Linear API unavailable');
    expect(failed.consecutive_failures).toBeGreaterThanOrEqual(1);
    expect(await lockInDb(), 'a failed run releases the lock').toBeNull();

    linear.fetcher = makeLinearFetcher([{ ...TEAM, data: { ...empty, issues: { nodes: manyIssues(3) } } }]).fetcher;
    expect((await raw('POST', SYNC())).statusCode, 'a failure does not wedge the button').toBe(202);
    await waitFor(async () => !(await status()).running);
    const recovered = await status();
    expect(recovered.last_error, 'the next success clears the error').toBeNull();
    expect(recovered.consecutive_failures).toBe(0);
  });

  it('invalid options are a 400 BEFORE the lock is taken or Linear is called', async () => {
    const slow = gatedLinear();
    linear.fetcher = slow.fetcher;
    const res = await raw('POST', SYNC(), { scope: 'everything-ever' });
    expect(res.statusCode, res.body).toBe(400);
    expect(await lockInDb(), 'no lock was taken').toBeNull();
    expect(slow.calls()).toBe(0);
    slow.release();
  });

  it('only an admin can start it (a member is refused before anything runs)', async () => {
    const slow = gatedLinear();
    linear.fetcher = slow.fetcher;
    // not a member of this workspace at all: refused, and nothing was started
    const res = await raw('POST', SYNC(), undefined, member.token);
    expect([403, 404], res.body).toContain(res.statusCode);
    expect(await lockInDb()).toBeNull();
    expect(slow.calls()).toBe(0);
    slow.release();
  });

  it('a run that goes on past the lock timeout keeps its lock (its heartbeat is fresh), so a second press and the scheduler cannot start a second run on top of it', async () => {
    const slow = gatedLinear();
    linear.fetcher = slow.fetcher;
    linear.heartbeatMs = 25;
    try {
      expect((await raw('POST', SYNC())).statusCode).toBe(202);
      await waitFor(async () => slow.calls() > 0);
      // The run "began" 11 minutes ago and its last beat is just as old (only the timer can bring it back): with a lock measured from its start (the old rule: 60 minutes) it would be dead by now.
      const longAgo = new Date(Date.now() - 11 * 60_000).toISOString();
      await db.execute(sql`UPDATE workspaces SET settings = jsonb_set(jsonb_set(settings, '{linear,sync_status,running_since}', to_jsonb(${longAgo}::text)), '{linear,sync_status,heartbeat_at}', to_jsonb(${longAgo}::text)) WHERE id = ${ws}`);
      await new Promise((r) => setTimeout(r, 150)); // several heartbeats
      expect((await status()).running, 'still running: the heartbeat is fresh').toBe(true);
      const again = await raw('POST', SYNC());
      expect(again.statusCode, again.body).toBe(409);
      expect(await linear.claimRun(ws, new Date(), 1), 'nor can the scheduler claim it').toBe(false);
      slow.release();
      await waitFor(async () => !(await status()).running);
      expect(await lockInDb()).toBeNull();
      const row = ((await db.execute(sql`SELECT settings->'linear'->'sync_status'->>'heartbeat_at' AS h FROM workspaces WHERE id = ${ws}`)) as unknown as { rows: Array<{ h: string | null }> }).rows[0]!;
      expect(row.h, 'a released lock leaves no heartbeat behind').toBeNull();
    } finally {
      linear.heartbeatMs = 60_000;
    }
  });

  it('a lock whose heartbeat stopped (a dead process) is free after the timeout; a lock with a fresh heartbeat is held however old it started', async () => {
    const setLock = (since: Date, beat: Date | null) =>
      db.execute(sql`UPDATE workspaces SET settings = jsonb_set(settings, '{linear,sync_status}', (settings->'linear'->'sync_status') || jsonb_build_object('running_since', ${since.toISOString()}::text) ${beat ? sql`|| jsonb_build_object('heartbeat_at', ${beat.toISOString()}::text)` : sql``}) WHERE id = ${ws}`);
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    linear.fetcher = makeLinearFetcher([{ ...TEAM, data: { ...empty, issues: { nodes: manyIssues(3) } } }]).fetcher;

    await setLock(ago(300), ago(1));
    expect((await status()).running, 'started 5 hours ago, alive a minute ago').toBe(true);
    expect((await raw('POST', SYNC())).statusCode).toBe(409);

    await setLock(ago(300), ago(11));
    expect((await status()).running, 'no heartbeat for 11 minutes: dead').toBe(false);
    expect((await raw('POST', SYNC())).statusCode, 'a dead lock does not block the next run').toBe(202);
    await waitFor(async () => !(await status()).running);

    await setLock(ago(11), null); // a lock taken before heartbeats existed falls back to when it was taken
    expect((await status()).running).toBe(false);
  });
});
