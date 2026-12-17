import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { makeLinearFetcher } from './helpers/linear-fake';
import { issueShape } from './fixtures/linear-documented-shapes';
import { LinearService } from '../src/integrations/linear.service';

/**
 * Ticket #1424 - the cutover's final read is a BACKGROUND job, not the HTTP request.
 *
 * It ran inside the request, so a team of ~5,400 issues got the edge proxy's 524 after about two minutes while the read carried on
 * unobserved, and when it failed the error went to a response nobody was reading: the owner stayed `linear`, `cut_over_at` stayed
 * null, and Health said "Last error: none". These tests pin the new contract:
 *
 *   1. PUT owner:storyos answers 202 at once; the read is polled (`GET .../linear/ownership` -> `cutover`) and ends `done` or `failed`.
 *   2. A final read that throws leaves the owner at `linear` and says why in the ownership status, in sync health and in the audit log.
 *   3. StoryOS-native records on numbers Linear also used (its copies cancelled there) do not stop the cutover, and are NAMED.
 *   4. A read that came back short still saves what it read, and the cutover is still refused.
 *   5. Status write-back can be switched on afterwards, as before.
 *
 * Linear's side is a DOCUMENTED-SHAPE fixture, not a live capture. Pinewood-style fake data only.
 */
const empty = { labels: { nodes: [] as unknown[] }, cycles: { nodes: [] as unknown[] }, projects: { nodes: [] as unknown[] } };
const TEAM = { id: 'team-issue', key: 'ISSUE', name: 'Issue Tracker' };
const STATES = [
  { id: 'st-todo', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 'st-prog', name: 'In Progress', type: 'started', position: 2 },
  { id: 'st-review', name: 'Ready To Review', type: 'started', position: 3 },
  { id: 'st-merged', name: 'PR Merged', type: 'completed', position: 4 },
  { id: 'st-cancel', name: 'Canceled', type: 'canceled', position: 5 },
];
const BASE_ISSUES = 40;

const { db: rawDb } = connectTestDb();
let app: NestFastifyApplication;
let linear: LinearService;
let admin: { token: string };
let ws: string;
let issuesDbId: string;
const adm = (method: string, url: string, payload?: unknown) => call(app, admin.token, method, url, payload);
/**
 * The fastify instance's own `inject`, NOT `app.inject`: the shared test app waits for a cutover to finish and answers in the shape the
 * endpoint had when it ran inside the request (helpers/app.ts), so the other cutover suites keep checking what a cutover DOES. The 202
 * contract is the subject here, so every PUT owner:storyos goes through this one.
 */
const raw = (method: string, url: string, payload?: unknown) =>
  app.getHttpAdapter().getInstance().inject({ method: method as never, url: `/api/v1${url}`, headers: authed(admin.token), payload: payload as never });
const rows = async (q: ReturnType<typeof sql>) => (await rawDb.execute(q)).rows as Array<Record<string, unknown>>;
const ownerUrl = (key = 'ISSUE') => `/workspaces/${ws}/integrations/linear/teams/${key}/ownership`;
const readUrl = () => `/workspaces/${ws}/linear/ownership`;
const team = async () => ((await adm('GET', readUrl())).json().data as Array<Record<string, any>>).find((t) => t.team_key === 'ISSUE')!;
const health = async () => (await adm('GET', `/workspaces/${ws}/integrations/linear`)).json().sync as Record<string, any>;
const nodes = (from: number, to: number, over: (n: number) => Record<string, unknown> = () => ({})) => Array.from({ length: to - from + 1 }, (_, i) => issueShape(TEAM, from + i, { state: { type: 'started', name: 'In Progress' }, ...over(from + i) }));
const use = (issues: unknown[], opts: Parameters<typeof makeLinearFetcher>[1] = {}) => {
  linear.fetcher = makeLinearFetcher([{ ...TEAM, data: { ...empty, issues: { nodes: issues as never }, states: STATES } }], opts).fetcher;
};
/** Hold every Linear read until `release()`, so a test can look at the job while it is still going. */
const gated = () => {
  const inner = linear.fetcher;
  let release!: () => void;
  const open = new Promise<void>((r) => { release = r; });
  linear.fetcher = async (q, v, k) => { await open; return inner(q, v, k); };
  return { release, restore: () => { linear.fetcher = inner; } };
};
const recordAt = async (number: number) => (await rows(sql`select id, title, deleted_at, values from records where database_id = ${issuesDbId} and number = ${number}`))[0];
const auditOf = async (type: string) => (await rows(sql`select actor_id, payload from activity_events where workspace_id = ${ws} and type = ${type} order by created_at`));
/** Wait for the job to end, however it ends: the outcome is read from the API, like a person would. */
const settle = async () => { await linear.settledCutover(ws, 'ISSUE')?.then(() => undefined, () => undefined); };

beforeAll(async () => {
  app = await createTestApp();
  linear = app.get(LinearService);
  admin = await signUpUser(app, 'Cutover Background Admin');
  ws = (await adm('POST', '/workspaces', { name: 'Cutover Background WS' })).json().id;
  expect((await adm('POST', `/workspaces/${ws}/integrations/linear`, { api_key: 'lin_api_test', team_keys: ['ISSUE'], import_options: { scope: 'all', include_history: false } })).statusCode).toBe(201);
  use(nodes(1, BASE_ISSUES));
  const first = await adm('POST', `/workspaces/${ws}/integrations/linear/sync`);
  expect(first.statusCode, first.body).toBe(201);
  issuesDbId = ((await rows(sql`select d.id from databases d join spaces s on s.id = d.space_id where s.workspace_id = ${ws} and d.name = 'Issues' and d.deleted_at is null`))[0]!.id) as string;
}, 240_000);
afterAll(async () => { await app.close(); });

describe('the request does not wait for the final read (acceptance criterion 1)', () => {
  it('PUT owner:storyos answers 202 while the read is still going; polling shows running, then done with cut_over_at', async () => {
    use(nodes(1, BASE_ISSUES, (n) => (n === 7 ? { title: 'Moved on in Linear', state: { type: 'completed', name: 'PR Merged' } } : {})));
    const gate = gated();

    const started = Date.now();
    const res = await raw('PUT', ownerUrl(), { owner: 'storyos' });
    const took = Date.now() - started;
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toMatchObject({ team_key: 'ISSUE', owner: 'linear', cutover: { state: 'running' } });
    expect(took, 'the response did not wait for the read, which is held shut').toBeLessThan(5_000);

    const during = await team();
    expect(during).toMatchObject({ owner: 'linear', cut_over_at: null, cutover: { state: 'running' } });
    expect(during.cutover.started_at).toBeTruthy();
    expect((await health()).running, 'sync health says a run is in progress').toBe(true);

    gate.release();
    await settle();
    const after = await team();
    expect(after).toMatchObject({ owner: 'storyos', cutover: { state: 'done' } });
    expect(after.cut_over_at).toBeTruthy();
    expect(after.cutover.finished_at).toBeTruthy();
    expect(after.cutover.error).toBeUndefined();
    expect((await health()).running, 'the lock is released').toBe(false);
    // And the final read persisted what Linear moved on to while it ran.
    expect((await recordAt(7))?.title).toBe('Moved on in Linear');
    expect((await auditOf('linear_ownership.changed')).at(-1)?.payload).toMatchObject({ from: 'linear', to: 'storyos' });
  });

  it('a second PUT while the job runs is a 409, not a second job', async () => {
    // Hand it back first so there is something to cut over again.
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    let open!: () => void;
    const gateOpen = new Promise<void>((r) => { open = r; });
    const inner = linear.fetcher;
    linear.fetcher = async (q, v, k) => { await gateOpen; return inner(q, v, k); };
    try {
      expect((await raw('PUT', ownerUrl(), { owner: 'storyos' })).statusCode).toBe(202);
      const again = await raw('PUT', ownerUrl(), { owner: 'storyos' });
      expect(again.statusCode, again.body).toBe(409);
    } finally {
      open();
      await settle();
      linear.fetcher = inner;
    }
    expect((await team()).owner).toBe('storyos');
  });
});

describe('a final read that throws (acceptance criterion 2)', () => {
  it('leaves the owner at linear and says why in the ownership status, in sync health and in the audit log', async () => {
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    const inner = linear.fetcher;
    linear.fetcher = async () => { throw new Error('Linear API 500: upstream went away'); };
    try {
      const res = await raw('PUT', ownerUrl(), { owner: 'storyos' });
      expect(res.statusCode, res.body).toBe(202);
      await settle();
    } finally {
      linear.fetcher = inner;
    }
    const t = await team();
    expect(t).toMatchObject({ owner: 'linear', cut_over_at: null, cutover: { state: 'failed' } });
    expect(t.cutover.error).toMatch(/Linear API 500: upstream went away/);
    expect(t.cutover.finished_at).toBeTruthy();

    const h = await health();
    expect(h.last_error, 'sync health no longer says "Last error: none"').toMatch(/ISSUE.*Linear API 500: upstream went away/);
    expect(h.last_error_at).toBeTruthy();
    expect(h.running, 'the lock is released').toBe(false);

    const failed = await auditOf('linear_ownership.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.actor_id, 'attributed to the admin who asked').toBeTruthy();
    expect(failed[0]!.payload).toMatchObject({ from: 'linear', to: 'storyos', object: { id: 'ISSUE' } });
    expect(String((failed[0]!.payload as Record<string, unknown>).error)).toMatch(/Linear API 500/);
    const log = (await adm('GET', `/workspaces/${ws}/audit-log?limit=50`)).json().data as Array<{ type: string }>;
    expect(log.map((e) => e.type)).toContain('linear_ownership.failed');
  });

  it('is retried by the same switch: the lock was released, and a success replaces the failure', async () => {
    use(nodes(1, BASE_ISSUES));
    const res = await raw('PUT', ownerUrl(), { owner: 'storyos' });
    expect(res.statusCode, res.body).toBe(202);
    await settle();
    const t = await team();
    expect(t).toMatchObject({ owner: 'storyos', cutover: { state: 'done' } });
    expect(t.cutover.error).toBeUndefined();
    expect((await health()).last_error, 'the cutover failure is not left standing after the retry worked').toBeNull();
  });

  it('a job whose process died (state running, no live lock) reads as failed, never as running forever', async () => {
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    const long = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await rawDb.execute(sql`UPDATE workspaces SET settings = jsonb_set(settings, '{linear,team_cutover}', jsonb_build_object('ISSUE', jsonb_build_object('state', 'running', 'started_at', ${long}::text, 'requested_by', 'u'))) WHERE id = ${ws}`);
    const t = await team();
    expect(t.cutover.state).toBe('failed');
    expect(t.cutover.error).toMatch(/interrupted|stopped/i);
  });
});

describe('the final read runs under the own import choice of the workspace, and keeps its lock alive', () => {
  it('a workspace that imported everything before the choice existed is read in full, not under the defaults of a first import', async () => {
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    // No stored choice, a successful run on record: what the importer has always read for it is EVERYTHING.
    await rawDb.execute(sql`UPDATE workspaces SET settings = jsonb_set(settings #- '{linear,import_options}', '{linear,sync_status,last_success_at}', to_jsonb(${new Date().toISOString()}::text)) WHERE id = ${ws}`);
    use(nodes(1, BASE_ISSUES, (n) => (n === 5 ? { title: 'Closed long ago, retitled in Linear', state: { type: 'completed', name: 'PR Merged' }, completedAt: '2024-01-02T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' } : {})));
    expect((await raw('PUT', ownerUrl(), { owner: 'storyos' })).statusCode).toBe(202);
    await settle();
    expect(await team()).toMatchObject({ owner: 'storyos', cutover: { state: 'done' } });
    expect((await recordAt(5))?.title, 'an issue closed outside the recent window was still refreshed').toBe('Closed long ago, retitled in Linear');
  });

  it('refreshes the lock\'s heartbeat while the job runs, so a long read is never mistaken for a dead one', async () => {
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    const was = linear.heartbeatMs;
    linear.heartbeatMs = 25;
    use(nodes(1, BASE_ISSUES));
    const gate = gated();
    const beat = async () => String((await rows(sql`select settings->'linear'->'sync_status'->>'heartbeat_at' as b from workspaces where id = ${ws}`))[0]!.b);
    try {
      expect((await raw('PUT', ownerUrl(), { owner: 'storyos' })).statusCode).toBe(202);
      const first = await beat();
      await new Promise((r) => setTimeout(r, 200));
      expect(await beat(), 'the heartbeat moved while the read was held').not.toBe(first);
    } finally {
      linear.heartbeatMs = was;
      gate.release();
      await settle();
    }
  });
});

describe('StoryOS-native records on numbers Linear also used (acceptance criterion 3)', () => {
  it('the cutover completes, the native records are untouched, and the numbers Linear\'s copies could not take are NAMED', async () => {
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    // The native records: made in StoryOS at 41 and 42, the counter having moved past the mirror.
    const a = (await adm('POST', `/workspaces/${ws}/databases/${issuesDbId}/records`, { values: { name: 'Native plan A' } })).json();
    const b = (await adm('POST', `/workspaces/${ws}/databases/${issuesDbId}/records`, { values: { name: 'Native plan B' } })).json();
    expect(b.number).toBe(a.number + 1);
    const [n1, n2] = [a.number as number, b.number as number];
    // Linear has the same two numbers, CANCELLED there (a copy of what was re-created here), plus everything it had.
    use([...nodes(1, BASE_ISSUES), ...nodes(n1, n2, () => ({ state: { type: 'canceled', name: 'Canceled' }, canceledAt: '2025-06-02T00:00:00.000Z' }))]);
    const res = await raw('PUT', ownerUrl(), { owner: 'storyos' });
    expect(res.statusCode, res.body).toBe(202);
    await settle();
    const t = await team();
    expect(t, JSON.stringify(t.cutover)).toMatchObject({ owner: 'storyos', cutover: { state: 'done' } });
    expect(t.cutover.skipped_issues).toEqual([
      expect.objectContaining({ identifier: `ISSUE-${n1}`, holder_title: 'Native plan A' }),
      expect.objectContaining({ identifier: `ISSUE-${n2}`, holder_title: 'Native plan B' }),
    ]);
    expect((await recordAt(n1))).toMatchObject({ id: a.id, title: 'Native plan A' });
    expect((await recordAt(n2))).toMatchObject({ id: b.id, title: 'Native plan B' });
  });
});

describe('a read that came back short still saves what it read (fix 3)', () => {
  it('writes the issues it did read, refuses the cutover, and says so', async () => {
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    // Linear's own total says 40 issues; the walk returns 39 of them (issue 40 is mirrored here, but this read did not see it).
    use(nodes(1, BASE_ISSUES - 1, (n) => (n === 9 ? { title: 'Moved on, short read', state: { type: 'completed', name: 'PR Merged' } } : {})), { issueCount: () => BASE_ISSUES });
    const res = await raw('PUT', ownerUrl(), { owner: 'storyos' });
    expect(res.statusCode, res.body).toBe(202);
    await settle();
    const t = await team();
    expect(t).toMatchObject({ owner: 'linear', cut_over_at: null, cutover: { state: 'failed' } });
    expect(t.cutover.error).toMatch(/40 issues but 39 were fetched/);
    expect(t.cutover.error).toMatch(/saved|written/i);
    expect((await recordAt(9))?.title, 'what was read is saved, not left stale').toBe('Moved on, short read');
    expect((await health()).last_error).toMatch(/40 issues but 39 were fetched/);
    // And the issue it could not see was NOT marked as having left Linear: an absent issue proves nothing on a read that came back short.
    expect((await recordAt(BASE_ISSUES))?.values && JSON.stringify((await recordAt(BASE_ISSUES))!.values)).not.toMatch(/Left Linear scope/);
    const gone = await rows(sql`select count(*)::int as n from records where database_id = ${issuesDbId} and values::text like '%Left Linear scope%'`);
    expect(gone[0]!.n).toBe(0);
  });
});

describe('a team that changes while its long final read walks it (ticket #1424, a candidate cause of the ISSUE failure)', () => {
  it('a total that moved between the start and the end of the walk is asked again, and the cutover completes when the walk agrees with it now', async () => {
    expect((await adm('PUT', `/workspaces/${ws}/integrations/linear/teams/ISSUE/status-write-back`, { enabled: false })).statusCode).toBe(200);
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    let asked = 0;
    // The first answer is the total as it stood when the read began (one issue was made after, which the walk never sees); the next is the total now.
    use(nodes(1, BASE_ISSUES), { issueCount: () => (asked++ === 0 ? BASE_ISSUES + 1 : BASE_ISSUES) });
    expect((await raw('PUT', ownerUrl(), { owner: 'storyos' })).statusCode).toBe(202);
    await settle();
    expect(await team()).toMatchObject({ owner: 'storyos', cutover: { state: 'done' } });
    expect(asked, 'the total was asked for twice').toBe(2);
  });

  it('but a walk that still disagrees with the total as it stands now is refused, as before', async () => {
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    use(nodes(1, BASE_ISSUES), { issueCount: () => BASE_ISSUES + 3 });
    expect((await raw('PUT', ownerUrl(), { owner: 'storyos' })).statusCode).toBe(202);
    await settle();
    const t = await team();
    expect(t).toMatchObject({ owner: 'linear', cutover: { state: 'failed' } });
    expect(t.cutover.error).toMatch(/43 issues but 40 were fetched/);
  });
});

describe('status write-back after the cutover (acceptance criterion 5)', () => {
  it('can still be switched on for a team that was cut over by the background job', async () => {
    use(nodes(1, BASE_ISSUES));
    expect((await raw('PUT', ownerUrl(), { owner: 'storyos' })).statusCode).toBe(202);
    await settle();
    expect((await team()).owner).toBe('storyos');
    const res = await adm('PUT', `/workspaces/${ws}/integrations/linear/teams/ISSUE/status-write-back`, { enabled: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ team_key: 'ISSUE', enabled: true });
    expect((await team()).status_write_back).toMatchObject({ enabled: true });
  });
});

describe('a large team (the rig check)', () => {
  const LARGE = Number(process.env.CUTOVER_RIG_ISSUES ?? 600);
  it(`PUT returns fast for ${LARGE} fake issues and the job completes`, async () => {
    expect((await adm('PUT', `/workspaces/${ws}/integrations/linear/teams/ISSUE/status-write-back`, { enabled: false })).statusCode).toBe(200);
    expect((await adm('PUT', ownerUrl(), { owner: 'linear', confirm_overwrite: true })).statusCode).toBe(200);
    use(nodes(1, LARGE));
    const started = Date.now();
    const res = await raw('PUT', ownerUrl(), { owner: 'storyos' });
    const took = Date.now() - started;
    expect(res.statusCode, res.body).toBe(202);
    expect(took, `the request took ${took} ms`).toBeLessThan(2_000);
    // Progress is visible while it runs.
    const seen = new Set<string>();
    const poll = setInterval(() => void team().then((t) => { if (t.cutover?.progress?.stage) seen.add(String(t.cutover.progress.stage)); }).catch(() => undefined), 200);
    try { await settle(); } finally { clearInterval(poll); }
    const t = await team();
    expect(t).toMatchObject({ owner: 'storyos', cutover: { state: 'done' } });
    expect(Number((await rows(sql`select count(*)::int as n from records where database_id = ${issuesDbId} and deleted_at is null`))[0]!.n)).toBeGreaterThanOrEqual(LARGE);
    process.stderr.write(`[rig] PUT returned in ${took} ms; the job for ${LARGE} issues finished in ${Date.parse(t.cutover.finished_at) - Date.parse(t.cutover.started_at)} ms; progress stages seen while polling: ${[...seen].join(', ') || 'none'}\n`);
  }, 900_000);
});
