import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { makeLinearFetcher } from './helpers/linear-fake';
import { commentShape, issueShape, WORKFLOW_STATES } from './fixtures/linear-documented-shapes';
import { LinearService, mergeSkippedIssues } from '../src/integrations/linear.service';

/**
 * A Linear issue the mirror does not hold yet is created at Linear's own number. When that number is already held by another record
 * of the Issues database (one made in StoryOS, or one in the trash), the issue is left out and listed in the run summary; the rest of
 * the team keeps importing, and the holder is not touched. Before this, the one refusal stopped the whole team on every run.
 *
 * The Linear side is a DOCUMENTED-SHAPE fixture (test/fixtures/linear-documented-shapes.ts), not a live capture.
 */
const empty = { labels: { nodes: [] as unknown[] }, cycles: { nodes: [] as unknown[] }, projects: { nodes: [] as unknown[] } };
const TEAM = { id: 'team-eng', key: 'ISSUE', name: 'Engineering' };

const { db: rawDb } = connectTestDb();
let app: NestFastifyApplication;
let owner: { token: string };
let ws: string;
let issuesDbId: string;
const adm = (method: string, url: string, payload?: unknown) => call(app, owner.token, method, url, payload);
const rows = async (q: ReturnType<typeof sql>) => (await rawDb.execute(q)).rows as Array<Record<string, unknown>>;
const sync = () => adm('POST', `/workspaces/${ws}/integrations/linear/sync`);
const use = (issues: unknown[], comments: unknown[] = [], attachments: unknown[] = []) => {
  app.get(LinearService).fetcher = makeLinearFetcher([
    // `attachments` is read by the attachment half of the fake (helpers/linear-attachments-fake.ts), which the team type does not name.
    { ...TEAM, data: { ...empty, issues: { nodes: issues as never }, states: WORKFLOW_STATES, comments: comments as never, attachments } as never },
  ]).fetcher;
};
const attachmentOn = (id: string, issueId: string) => ({
  id, issueId, title: `Link ${id}`, subtitle: null, url: `https://example.test/${id}`, sourceType: 'api', metadata: {}, createdAt: '2025-05-03T00:00:00Z', updatedAt: '2025-05-03T00:00:00Z',
});
/** The stored sync status, as the scheduler and the page read it. */
const storedStatus = async () => (await rows(sql`select settings->'linear'->'sync_status' as s from workspaces where id = ${ws}`))[0]!.s as Record<string, any>;
const recordAt = async (number: number) =>
  (await rows(sql`select id, title, deleted_at, values from records where database_id = ${issuesDbId} and number = ${number}`))[0];
/** A stored record's `linear_id` (values are keyed by field id), or null. */
const linearIdOf = async (row: Record<string, unknown> | undefined) => {
  const field = (await rows(sql`select id from fields where database_id = ${issuesDbId} and api_name = 'linear_id'`))[0]!.id as string;
  return ((row?.values ?? {}) as Record<string, unknown>)[field] ?? null;
};

beforeAll(async () => {
  app = await createTestApp();
  owner = await signUpUser(app, 'Collision Owner');
  ws = (await adm('POST', '/workspaces', { name: 'Collision WS' })).json().id;
  expect((await adm('POST', `/workspaces/${ws}/integrations/linear`, { api_key: 'lin_api_test', import_options: { scope: 'all', include_history: false }, team_keys: ['ISSUE'] })).statusCode).toBe(201);
}, 240_000);
afterAll(async () => { await app.close(); });

describe('a Linear issue whose number another record already holds', () => {
  let native: { id: string; title: string };
  let trashed: { id: string; title: string };

  it('the first import numbers by Linear, and records made in StoryOS afterwards take the next numbers', async () => {
    use([issueShape(TEAM, 5201)]);
    const res = await sync();
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().numbering).toEqual([{ key: 'ISSUE', mode: 'linear_numbers', identifier_prefix: 'ISSUE' }]);
    const dbs = (await adm('GET', `/workspaces/${ws}/databases`)).json() as Array<{ id: string; name: string }>;
    issuesDbId = dbs.find((d) => d.name === 'Issues')!.id;

    // The holders: one made natively in StoryOS (5202), one made natively and then trashed (5203). Neither carries a linear_id.
    const made = (await adm('POST', `/workspaces/${ws}/databases/${issuesDbId}/records`, { values: { name: 'Plan written in StoryOS' } })).json();
    expect(made.number).toBe(5202);
    native = { id: made.id, title: 'Plan written in StoryOS' };
    const gone = (await adm('POST', `/workspaces/${ws}/databases/${issuesDbId}/records`, { values: { name: 'Old plan, trashed' } })).json();
    expect(gone.number).toBe(5203);
    trashed = { id: gone.id, title: 'Old plan, trashed' };
    const del = await adm('DELETE', `/workspaces/${ws}/databases/${issuesDbId}/records/${trashed.id}`);
    expect(del.statusCode, del.body).toBeLessThan(300);
  });

  it('completes, skips the colliding issues, reports each one, and still imports the issue that does not collide', async () => {
    const i5202 = issueShape(TEAM, 5202, { title: 'Linear issue 5202' });
    const i5203 = issueShape(TEAM, 5203, { title: 'Linear issue 5203' });
    use(
      [issueShape(TEAM, 5201), i5202, i5203, issueShape(TEAM, 5204)],
      [commentShape(1, i5202.id, { name: 'Someone', email: 'someone@elsewhere.test' })],
      [attachmentOn('att-on-5202', i5202.id)],
    );
    const res = await sync();
    expect(res.statusCode, res.body).toBe(201);
    const report = res.json() as Record<string, any>;

    expect(report.skipped_issues).toEqual([
      { identifier: 'ISSUE-5202', holder_title: 'Plan written in StoryOS', reason: expect.stringMatching(/^number 5202 is already held by another record, and an import never reuses/) },
      { identifier: 'ISSUE-5203', holder_title: 'Old plan, trashed', reason: expect.stringMatching(/^number 5203 is already held by a record in the trash/) },
    ]);
    expect(report.warnings.filter((w: string) => / was not imported: number 520[23] /.test(w))).toHaveLength(2);
    expect(report.comments, 'the comment on the skipped issue has nowhere to go and is not counted as read').toMatchObject({ fetched: 0, created: 0 });
    expect(report.comments_left_out).toBe(1);
    expect(report.warnings).toContain('team ISSUE: comment lin-c-1 on ISSUE-5202 was not imported: that issue is left out because another record holds its number');
    expect(report.attachments, 'the attachment on the skipped issue is not imported either, and not fatal').toMatchObject({ fetched: 1, unplaced: 1, links: 0 });
    expect(report.warnings.find((w: string) => w.includes('att-on-5202')), 'and the warning says why, not "the next run picks it up"').toMatch(/is on ISSUE-5202, which is left out because another record holds its number/);

    // The issue that does not collide was imported, at its own number.
    const fresh = await recordAt(5204);
    expect(fresh?.title).toBe('Issue 5204');
    expect(await linearIdOf(fresh)).toBe('lin-issue-5204');

    // The holders were not touched: same record, same title, still no linear_id, the trashed one still in the trash.
    const held = await recordAt(5202);
    expect(held).toMatchObject({ id: native.id, title: native.title, deleted_at: null });
    expect(await linearIdOf(held)).toBeNull();
    const binned = await recordAt(5203);
    expect(binned).toMatchObject({ id: trashed.id, title: trashed.title });
    expect(binned!.deleted_at).not.toBeNull();
    expect(await linearIdOf(binned)).toBeNull();
    expect((await rows(sql`select count(*)::int as n from records where database_id = ${issuesDbId}`))[0]!.n, 'nothing created beside them').toBe(4);

    // The run that the hourly schedule records says the same.
    const status = (await adm('GET', `/workspaces/${ws}/integrations/linear`)).json() as { sync: { last_run: Record<string, any>; last_error: string | null } };
    expect(status.sync.last_error).toBeNull();
    expect(status.sync.last_run.skipped_issues.map((s: { identifier: string }) => s.identifier)).toEqual(['ISSUE-5202', 'ISSUE-5203']);
  });

  it('a second run skips the same issues again and changes nothing else', async () => {
    const res = await sync();
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().skipped_issues.map((s: { identifier: string }) => s.identifier)).toEqual(['ISSUE-5202', 'ISSUE-5203']);
    expect((await rows(sql`select count(*)::int as n from records where database_id = ${issuesDbId}`))[0]!.n).toBe(4);
    expect((await recordAt(5202))?.title).toBe('Plan written in StoryOS');
    expect((await storedStatus()).skipped_issues.map((s: { linear_id: string; team: string }) => `${s.team}:${s.linear_id}`), 'kept across runs, by Linear id').toEqual(['ISSUE:lin-issue-5202', 'ISSUE:lin-issue-5203']);
  });

  it('an hourly incremental run that reads only a new comment on a left-out issue completes, reports the comment, and still lists the issue', async () => {
    const linear = app.get(LinearService);
    expect((await adm('POST', `/workspaces/${ws}/integrations/linear`, { auto_sync: { enabled: true } })).statusCode).toBe(201);
    // Nothing about the issues changed since the last read (their updatedAt is old), so this read returns none of them: only the new
    // comment on ISSUE-5202, which the fake counts as changed because it carries no updatedAt.
    use([issueShape(TEAM, 5201), issueShape(TEAM, 5202), issueShape(TEAM, 5203), issueShape(TEAM, 5204)], [commentShape(2, 'lin-issue-5202', { name: 'Someone', email: 'someone@elsewhere.test' })]);
    // runSync is private; spying on it is how this test reads the summary of a run that the scheduler, not a request, started.
    const runSync = vi.spyOn(linear as unknown as { runSync: () => Promise<unknown> }, 'runSync');
    try {
      await linear.tick(new Date(Date.now() + 61 * 60_000));
      expect(runSync).toHaveBeenCalledTimes(1);
      const summary = (await runSync.mock.results[0]!.value) as Record<string, any>;
      expect(summary.mode).toBe('incremental');
      expect(summary.issues, 'no issue was read').toBe(0);
      expect(summary.comments_left_out).toBe(1);
      expect(summary.warnings).toContain('team ISSUE: comment lin-c-2 on ISSUE-5202 was not imported: that issue is left out because another record holds its number');
    } finally {
      runSync.mockRestore();
    }
    const status = (await adm('GET', `/workspaces/${ws}/integrations/linear`)).json() as { sync: { last_run: Record<string, any>; last_error: string | null; consecutive_failures: number } };
    expect(status.sync.last_error, 'the team was not stopped').toBeNull();
    expect(status.sync.consecutive_failures).toBe(0);
    expect(status.sync.last_run.mode).toBe('incremental');
    expect(status.sync.last_run.skipped_issues.map((s: { identifier: string }) => s.identifier), 'the incremental run still names what is left out').toEqual(['ISSUE-5202', 'ISSUE-5203']);
    expect((await storedStatus()).skipped_issues).toHaveLength(2);
    expect((await recordAt(5202))?.title).toBe('Plan written in StoryOS');
    expect((await rows(sql`select count(*)::int as n from records where database_id = ${issuesDbId}`))[0]!.n).toBe(4);
  });
});

describe('the left-out list across runs', () => {
  const entry = (linear_id: string, team = 'ISSUE') => ({ linear_id, team, identifier: `${team}-${linear_id}`, holder_title: 'Holder', reason: 'held' });
  it('a whole-team read replaces that team, any other read only the issues it read, and other teams are kept', () => {
    const prior = [entry('a'), entry('b'), entry('x', 'OTHER')];
    expect(mergeSkippedIssues(prior, 'ISSUE', new Set(['a']), true, []), 'full read: a and b are no longer left out').toEqual([entry('x', 'OTHER')]);
    expect(mergeSkippedIssues(prior, 'ISSUE', new Set(['a']), false, []), 'incremental: a was read and imported, b was not read').toEqual([entry('b'), entry('x', 'OTHER')]);
    expect(mergeSkippedIssues(prior, 'ISSUE', new Set(['a']), false, [entry('a')]), 'a read again and still held').toEqual([entry('b'), entry('x', 'OTHER'), entry('a')]);
    expect(mergeSkippedIssues(undefined, 'ISSUE', new Set(), false, [entry('c')])).toEqual([entry('c')]);
  });
});
