import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Pool, PoolClient } from 'pg';
import { DB, PG_POOL } from '../db/db.module';
import type { Db } from '../db/client';
import { backfillStatusHistory, emptyPhaseBreakdown, type BackfillCursor, type PhaseBreakdown } from './backfill';

/**
 * Ticket #1521 — the status-history backfill (ticket #1511) runs BY ITSELF, once per installation, and the two purges wait for it.
 *
 * WHY: #1511 shipped the backfill as an operator command, and the documented command could not run where it was needed (its script
 * started with `nest build`; the runtime image is installed with `--prod` and carries `dist` only). A self-hoster would also have had to
 * know about it before 2026-12-27, or lose the history the purge then deletes. So: the server does it, in the background, after it has
 * started listening; and `ActivityRetentionService` / `VersionHistoryRetentionService` delete NOTHING until it has FINISHED.
 *
 * WHAT IS REMEMBERED (one row of `installation_state`, key {@link BACKFILL_KEY}): the position after every batch (a restart continues,
 * it does not start again), the counts so far, how many attempts failed, and WHEN IT FINISHED. "Finished" is that timestamp and nothing
 * else: the purges read it, the admin overview reports it, and a fresh install or one with nothing to backfill gets it after two empty
 * batches. Counts only, never a row of anyone's data.
 *
 * ONE COPY AT A TIME: a session-level Postgres advisory lock held on a dedicated connection for the whole walk. A second server that
 * starts together finds it taken and waits; if the first dies, Postgres drops the lock with its connection and the second takes over from
 * the saved position. The lock is an efficiency and a courtesy, not what keeps the data right: every batch is
 * `INSERT ... ON CONFLICT DO NOTHING` on the table's natural key, so even two walkers at once would write the same rows once.
 *
 * IF IT FAILS: it tries again with a growing pause (30 s, doubling, at most 30 min), says so in the log with the error CODE and the
 * counts (never the message: a database error can quote a value), and the purges stay on hold the whole time with their own log line.
 * Held is the safe side of every failure: nothing is deleted that the backfill had not yet had the chance to read.
 *
 * The walk itself is {@link backfillStatusHistory} (backfill.ts), unchanged: same batches, same pauses.
 */
export const BACKFILL_KEY = 'status_history_backfill';
/** `pg_try_advisory_lock` key: arbitrary but fixed, and distinct from the `hashtext(...)` keys the other jobs derive. */
const BACKFILL_LOCK_KEY = 1521_000_001;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 30 * 60_000;
/** While another node holds the lock, look again this often (cheap: one row read). */
const BUSY_RECHECK_MS = 60_000;
const BATCH_SIZE = 5_000;
const PAUSE_MS = 100;

export type BackfillCounts = { batches: number; matched: number; inserted: number; skippedUnusable: number };
/**
 * Ticket #1537 — the two reasons a matched event was dropped (see `PhaseCounts` in backfill.ts), whole and per phase. Kept apart from
 * `counts` on purpose: a run that STARTED before this field existed has walked batches nobody counted these in, and a partial tally is
 * worse than none, so it carries `null` for the rest of its life (shown as "not counted", never as 0) and an operator's dry run
 * (`backfill-cli --dry-run`) is how to get the whole-table numbers. A run that starts after this ships carries them from batch one.
 */
export type DroppedCounts = { deletedRecordEvents: number; movedRecordEvents: number; phases: PhaseBreakdown };
export type BackfillState = {
  cursor: BackfillCursor | null;
  counts: BackfillCounts;
  /** Null: this run began before the numbers were kept, so it cannot report them (never reported as 0). */
  dropped: DroppedCounts | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Failed attempts since the last success of a batch; reset when a batch completes. */
  failedAttempts: number;
  lastFailureAt: string | null;
  /** The error CODE (`ECONNRESET`, `57014`) or class name, never a message. */
  lastFailureCode: string | null;
};
const emptyState = (): BackfillState => ({
  cursor: null,
  counts: { batches: 0, matched: 0, inserted: 0, skippedUnusable: 0 },
  dropped: null,
  startedAt: null,
  finishedAt: null,
  failedAttempts: 0,
  lastFailureAt: null,
  lastFailureCode: null,
});

/** What an admin (and the log) is told. Counts only. */
export type BackfillStatus = {
  state: 'finished' | 'in_progress' | 'not_started';
  startedAt: string | null;
  finishedAt: string | null;
  batches: number;
  matched: number;
  written: number;
  unusable: number;
  /**
   * Ticket #1537. Matched events whose record is gone / now lives in another database (counts only; per-phase breakdown below). `null`
   * = not counted: the run began before these existed, or has not started. Run `backfill-cli --dry-run` for the whole-table figures.
   */
  deletedRecordEvents: number | null;
  movedRecordEvents: number | null;
  phases: PhaseBreakdown | null;
  failedAttempts: number;
  lastFailureAt: string | null;
  lastFailureCode: string | null;
  /** True while the activity and version-history purges are on hold because of this. */
  purgesHeld: boolean;
};

export type RunOutcome = 'finished' | 'already_finished' | 'busy';
export type RunResult = {
  outcome: RunOutcome;
  /** Where this run continued from: null = it started at the beginning. */
  resumedFrom: BackfillCursor | null;
  /** Batches THIS run walked (not the total across restarts). */
  batches: number;
};
export type RunOptions = {
  batchSize?: number;
  pauseMs?: number;
  /**
   * TEST SEAMS (nothing in `src` passes them): `beforeSave` runs after a batch has written its rows and before the position is saved
   * (a crash there repeats one batch, which writes nothing new); `afterSave` runs once the position is saved (a crash there continues
   * exactly after it). A throw from either stops the run like any failure.
   */
  beforeSave?: (batch: number) => void | Promise<void>;
  afterSave?: (batch: number) => void | Promise<void>;
};

/** Never provided in `src`: a test constructs the service itself with one, to get its own state row and lock. */
export const BACKFILL_CONFIG = Symbol('BACKFILL_CONFIG');
export type BackfillRunnerConfig = {
  /** TEST SEAM: another key gives a test its own state row, so it never disturbs the shared one. */
  key?: string;
  /** TEST SEAM: another advisory-lock key, for the same reason. */
  lockKey?: number;
  /** TEST SEAMS: the first pause after a failure, and the pause while another node holds the lock (defaults: 30 s and 60 s). */
  retryBaseMs?: number;
  busyRecheckMs?: number;
};

const addPhase = (a: PhaseBreakdown['activity'], b: PhaseBreakdown['activity']): PhaseBreakdown['activity'] => ({
  matched: a.matched + b.matched,
  deletedRecordEvents: a.deletedRecordEvents + b.deletedRecordEvents,
  movedRecordEvents: a.movedRecordEvents + b.movedRecordEvents,
});

const errorCode = (error: unknown): string => {
  const e = error as { code?: unknown; name?: unknown } | null;
  if (e && typeof e.code === 'string' && e.code) return e.code;
  if (e && typeof e.name === 'string' && e.name) return e.name;
  return 'unknown';
};

@Injectable()
export class StatusHistoryBackfillService implements OnModuleDestroy {
  private readonly logger = new Logger(StatusHistoryBackfillService.name);
  private readonly key: string;
  private readonly lockKey: number;
  private readonly retryBaseMs: number;
  private readonly busyRecheckMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private loopRunning = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Optional() @Inject(BACKFILL_CONFIG) config?: BackfillRunnerConfig,
  ) {
    this.key = config?.key ?? BACKFILL_KEY;
    this.lockKey = config?.lockKey ?? BACKFILL_LOCK_KEY;
    this.retryBaseMs = config?.retryBaseMs ?? FIRST_RETRY_MS;
    this.busyRecheckMs = config?.busyRecheckMs ?? BUSY_RECHECK_MS;
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  // ---- reading -------------------------------------------------------------------------------------------------------------------

  private async read(): Promise<BackfillState> {
    const res = (await this.db.execute(sql`SELECT value FROM installation_state WHERE key = ${this.key}`)) as unknown as { rows: Array<{ value: Partial<BackfillState> }> };
    const v = res.rows[0]?.value;
    if (!v) return emptyState();
    return { ...emptyState(), ...v, counts: { ...emptyState().counts, ...(v.counts ?? {}) }, dropped: v.dropped ?? null };
  }

  private async save(state: BackfillState): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO installation_state (key, value, updated_at) VALUES (${this.key}, ${JSON.stringify(state)}::jsonb, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `);
  }

  /** True once the backfill has finished on this installation. The purges ask this before they delete anything. A read error throws: no answer is not "finished". */
  async isFinished(): Promise<boolean> {
    return (await this.read()).finishedAt !== null;
  }

  async status(): Promise<BackfillStatus> {
    const s = await this.read();
    return {
      state: s.finishedAt ? 'finished' : s.startedAt ? 'in_progress' : 'not_started',
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      batches: s.counts.batches,
      matched: s.counts.matched,
      written: s.counts.inserted,
      unusable: s.counts.skippedUnusable,
      deletedRecordEvents: s.dropped?.deletedRecordEvents ?? null,
      movedRecordEvents: s.dropped?.movedRecordEvents ?? null,
      phases: s.dropped?.phases ?? null,
      failedAttempts: s.failedAttempts,
      lastFailureAt: s.lastFailureAt,
      lastFailureCode: s.lastFailureCode,
      purgesHeld: s.finishedAt === null,
    };
  }

  /** The line a held purge logs: why it waits and how far the backfill is. Counts only. */
  async holdReason(): Promise<string | null> {
    const s = await this.status();
    if (!s.purgesHeld) return null;
    const failing = s.failedAttempts > 0 ? `; ${s.failedAttempts} failed attempts, last error code ${s.lastFailureCode ?? 'unknown'}` : '';
    return `the status-history backfill has not finished (${s.state === 'not_started' ? 'not started' : 'in progress'}: ${s.batches} batches, ${s.written} rows written${failing})`;
  }

  // ---- running -------------------------------------------------------------------------------------------------------------------

  /**
   * Start the background run and return AT ONCE. Called by `main.ts` after the server is listening, so neither the start-up nor the
   * health check waits for it. Never throws: whatever goes wrong is logged and retried.
   */
  start(opts: RunOptions = {}): void {
    if (this.loopRunning || this.stopped) return;
    this.loopRunning = true;
    this.schedule(0, this.retryBaseMs, opts);
  }

  private schedule(delayMs: number, nextRetryMs: number, opts: RunOptions) {
    if (this.stopped) {
      this.loopRunning = false;
      return;
    }
    this.timer = setTimeout(() => void this.tick(nextRetryMs, opts), delayMs);
    this.timer.unref();
  }

  private async tick(retryMs: number, opts: RunOptions) {
    try {
      const result = await this.runOnce(opts);
      if (result.outcome === 'busy') return this.schedule(this.busyRecheckMs, this.retryBaseMs, opts);
      this.loopRunning = false;
    } catch (error) {
      const code = errorCode(error);
      try {
        const state = await this.read();
        await this.save({ ...state, failedAttempts: state.failedAttempts + 1, lastFailureAt: new Date().toISOString(), lastFailureCode: code });
      } catch {
        // The database itself is the problem: the log line below is all there is to say, and the next attempt is already scheduled.
      }
      this.logger.warn(`status-history backfill failed (error code ${code}); trying again in ${Math.round(retryMs / 1000)} s. The activity and version-history purges stay on hold until it finishes`);
      this.schedule(retryMs, Math.min(retryMs * 2, MAX_RETRY_MS), opts);
    }
  }

  /** One attempt: take the lock, continue from the saved position, save after every batch, mark finished. Throws on failure; the caller retries. */
  async runOnce(opts: RunOptions = {}): Promise<RunResult> {
    if ((await this.read()).finishedAt) return { outcome: 'already_finished', resumedFrom: null, batches: 0 };
    const client: PoolClient = await this.pool.connect();
    let broken: Error | undefined;
    let locked = false;
    try {
      const got = (await client.query('SELECT pg_try_advisory_lock($1) AS locked', [this.lockKey])).rows[0] as { locked: boolean };
      locked = got.locked === true;
      if (!locked) return { outcome: 'busy', resumedFrom: null, batches: 0 };

      // Under the lock: another node may have finished between our first read and now.
      let state = await this.read();
      if (state.finishedAt) return { outcome: 'already_finished', resumedFrom: null, batches: 0 };
      const resumedFrom = state.cursor;
      const base = state.counts;
      // Ticket #1537: a run that has never walked a batch starts its tally of dropped events from zero; one that already walked batches
      // without it keeps `null` (it cannot be completed). `base` is what was saved before this attempt, so a repeated batch is added once.
      const baseDropped: DroppedCounts | null = state.dropped ?? (resumedFrom === null && base.batches === 0 ? { deletedRecordEvents: 0, movedRecordEvents: 0, phases: emptyPhaseBreakdown() } : null);
      state = { ...state, startedAt: state.startedAt ?? new Date().toISOString(), dropped: baseDropped };
      await this.save(state);
      this.logger.log(
        resumedFrom
          ? `status-history backfill: continuing (${base.batches} batches and ${base.inserted} rows written so far)`
          : 'status-history backfill: starting (it fills the status history from older activity; the activity and version-history purges wait for it)',
      );

      let batches = 0;
      const result = await backfillStatusHistory(this.db, {
        batchSize: opts.batchSize ?? BATCH_SIZE,
        pauseMs: opts.pauseMs ?? PAUSE_MS,
        from: resumedFrom ?? undefined,
        onBatch: async (p) => {
          batches = p.batch;
          await opts.beforeSave?.(p.batch);
          state = {
            ...state,
            cursor: p.cursor,
            counts: { batches: base.batches + p.batch, matched: base.matched + p.matched, inserted: base.inserted + p.inserted, skippedUnusable: base.skippedUnusable + p.skippedUnusable },
            dropped: baseDropped && {
              deletedRecordEvents: baseDropped.deletedRecordEvents + p.deletedRecordEvents,
              movedRecordEvents: baseDropped.movedRecordEvents + p.movedRecordEvents,
              phases: {
                activity: addPhase(baseDropped.phases.activity, p.phases.activity),
                field_changes: addPhase(baseDropped.phases.field_changes, p.phases.field_changes),
              },
            },
            failedAttempts: 0,
          };
          await this.save(state);
          await opts.afterSave?.(p.batch);
        },
      });
      if (result.cursor.phase !== 'done') throw new Error('the backfill stopped before it was done');
      // `finishedAt` is written last and alone decides "finished": a crash before this line leaves the position at `done`, the next
      // start finds nothing left to read and marks it then.
      state = { ...state, cursor: result.cursor, finishedAt: new Date().toISOString() };
      await this.save(state);
      this.logger.log(
        `status-history backfill: finished (${state.counts.batches} batches, matched ${state.counts.matched}, written ${state.counts.inserted}, unusable ${state.counts.skippedUnusable}, record deleted ${state.dropped ? state.dropped.deletedRecordEvents : 'not counted'}, record moved ${state.dropped ? state.dropped.movedRecordEvents : 'not counted'}); the activity and version-history purges may now run`,
      );
      return { outcome: 'finished', resumedFrom, batches };
    } catch (error) {
      broken = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      // An unlock on a connection that broke fails; the lock went with the connection, so destroying it is the release.
      if (locked && !broken) await client.query('SELECT pg_advisory_unlock($1)', [this.lockKey]).catch((e: Error) => (broken = e));
      client.release(broken);
    }
  }
}
