import { randomUUID } from 'node:crypto';
import { and, eq, lte, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../../src/db/client';
import { automationJobs } from '../../src/db/schema';
import type { JobRunnerService } from '../../src/automations/job-runner.service';

/**
 * Ticket #1454 — JobRunnerService.claimBatch() claims DB-WIDE: the oldest 10 due queued rows, whoever's workspace they are in.
 * Test files share one database and almost none delete the jobs they queue, so a test that ticks once and then asserts on its OWN
 * job can be starved when 10 or more older due rows are lying around (it reads `queued` after the tick). A test cannot scope the
 * claim without a product change, so it scopes the QUEUE instead: `tickJobs` removes every other due queued row, then ticks.
 */

/** Delete every due, queued job that is not in `keep`; returns how many were in the way. Running / finished rows are untouched. */
export async function clearOtherDueJobs(db: Db, keep: string[]): Promise<number> {
  const due = and(eq(automationJobs.status, 'queued'), lte(automationJobs.nextAttemptAt, sql`now()`));
  const gone = await db
    .delete(automationJobs)
    .where(keep.length > 0 ? and(due, notInArray(automationJobs.id, keep)) : due)
    .returning({ id: automationJobs.id });
  return gone.length;
}

/** One worker pass in which `keep` are the only due queued jobs, so it cannot be filled by rows other tests left behind. */
export async function tickJobs(jobs: JobRunnerService, db: Db, keep: string[]): Promise<void> {
  await clearOtherDueJobs(db, keep);
  await jobs.tick();
}

/** What a polluted database looks like: `n` queued jobs, all older than anything a test queues now. Returns their ids. */
export async function leaveDueJobsBehind(db: Db, workspaceId: string, n = 12): Promise<string[]> {
  const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await db
    .insert(automationJobs)
    .values(
      Array.from({ length: n }, () => ({
        workspaceId,
        ruleId: null,
        actionIndex: 0,
        kind: 'http_request',
        payload: { action: { type: 'http_request', method: 'GET', url: 'https://example.invalid/leftover' } },
        idempotencyKey: randomUUID(),
        nextAttemptAt: longAgo,
      })),
    )
    .returning({ id: automationJobs.id });
  return rows.map((r) => r.id);
}
