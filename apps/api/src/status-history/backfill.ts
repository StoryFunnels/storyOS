import { sql } from 'drizzle-orm';
import type { Db } from '../db/client';

/**
 * Ticket #1511 — the one-off BACKFILL of `record_status_changes` from what activity and version history still hold, to be run before
 * the activity / version-history purges may start deleting (2026-12-27, `PURGE_NOT_BEFORE`).
 *
 * WHY an operator command and not a migration step: this reads `activity_events` (1M+ rows on the hosted service). A migration runs
 * on every boot of every node and holds the deploy until it finishes. This is batched, resumable, pausable and reports as it goes, and
 * nothing in the product depends on it having run except the ONE thing it saves: older status changes of workspaces whose history the
 * purge is about to start trimming. The migration itself is schema only.
 *
 * WHAT it reads (and why exactly these two):
 *   1. `activity_events`, `record.updated`, whose diff names a state field: the longest-lived trace of a status edit (Free 30 days).
 *      A restore writes the same event, so a restore is covered too.
 *   2. `record_field_changes` on a state field: what an importer replayed at the source system's real times (Linear) has NO activity
 *      event at all; and on a self-hosted install with a shorter activity window it holds changes the events no longer do. Rows that
 *      both sources describe meet on the table's natural key (same record, field, instant, from, to) and are written once: a change's
 *      activity event and field-change row are written in one transaction, so they carry the same now().
 *
 * WHAT it never does:
 *   - invent a start. A record that never changed status inside the retained window gets NO row (its start is UNKNOWN, which the
 *     reader reports as unknown, never as zero or as "now"). `record.created` events carry no status, so a record's initial status is
 *     NOT reconstructed here; the live writer records it from the first deploy on.
 *   - write a row from an unusable value: a from/to that is not an option id (nor null) skips that one change and is counted.
 *   - touch a record that no longer exists (counted: `deletedRecordEvents`), a record that now lives in another database than the field the
 *     change names (counted: `movedRecordEvents`), or a field that is not a state field TODAY. Ticket #1537: both counts come from the SAME
 *     statement as `matched` (a `fate` CTE over the batch), numbers only, so a gap between `matched` and `written` can be explained.
 *   - lock anything the product writes to: every batch is ONE statement that reads the source tables and inserts into the new one.
 *
 * IDEMPOTENT: the insert is `ON CONFLICT DO NOTHING` on the table's natural key (the same record, field, instant, from and to), so a
 * second run - or a second run after a partial first - gives the identical table and reports 0 inserted. RESUMABLE: each batch moves a
 * (created_at, id) keyset pointer; the returned/printed cursor can be passed back in.
 *
 * Logs counts, never row data.
 *
 * HOW IT RUNS (ticket #1521): by itself, once per installation, in the background after the server has started listening
 * (`StatusHistoryBackfillService`, backfill-runner.ts: position saved after every batch, one node at a time, finished-at remembered, the
 * two purges held until it has finished). This file stays the walk itself; `backfill-cli.ts` is the operator's way to run it by hand.
 */

/** The SQL twin of `isStateField` (state-field.ts): a workflow with options, or a select whose every option carries a category. A test runs both over the same fields. */
export const STATE_FIELDS_SQL = sql`
  SELECT f.id, f.database_id
  FROM fields f
  WHERE f.deleted_at IS NULL
    AND f.type IN ('workflow', 'select')
    AND EXISTS (SELECT 1 FROM select_options o WHERE o.field_id = f.id)
    AND (f.type = 'workflow' OR NOT EXISTS (SELECT 1 FROM select_options o WHERE o.field_id = f.id AND o.category IS NULL))
`;

export type BackfillPhase = 'activity' | 'field_changes' | 'done';
export type BackfillCursor = { phase: BackfillPhase; at: string; id: string };
export type BackfillOptions = {
  batchSize?: number;
  /** Stop after this many batches (across both phases); the returned cursor continues from there. */
  maxBatches?: number;
  /** Pause between batches, so a run beside a live product leaves the database room. */
  pauseMs?: number;
  /** Continue from here. Omitted: from the start (safe: a re-run only skips what exists). */
  from?: BackfillCursor;
  /** Run the whole walk inside one transaction and roll it back: how many rows WOULD be written (exact, not an upper bound). */
  dryRun?: boolean;
  /** Called after every batch, awaited: the automatic runner saves its position here (ticket #1521), so a throw here stops the walk cleanly. */
  onBatch?: (progress: BackfillProgress) => void | Promise<void>;
};
/**
 * Ticket #1537 — what each walked phase saw, so that `matched` can be explained without reading a row. Numbers only.
 *   - `matched`: what the phase's `matched` counted (activity: events; field_changes: rows).
 *   - `deletedRecordEvents`: matched, but the record row no longer exists, so nothing can be written for it. The events table
 *     deletes an event with its record (`ON DELETE CASCADE`), so this is 0 by construction; it is counted anyway, from the same
 *     statement, so that a 0 is a measurement and not an assumption. A record only in the TRASH is NOT counted here: it still exists
 *     and its history IS written (it can come back).
 *   - `movedRecordEvents`: matched, but the record now lives in a different database than a state field the event names, so it is
 *     dropped (the field is not one of the record's). One count per event, however many fields it names; a record that is gone is
 *     counted as deleted, never as moved.
 */
export type PhaseCounts = { matched: number; deletedRecordEvents: number; movedRecordEvents: number };
export type PhaseBreakdown = Record<'activity' | 'field_changes', PhaseCounts>;
export const emptyPhaseBreakdown = (): PhaseBreakdown => ({
  activity: { matched: 0, deletedRecordEvents: 0, movedRecordEvents: 0 },
  field_changes: { matched: 0, deletedRecordEvents: 0, movedRecordEvents: 0 },
});
export type BackfillProgress = {
  phase: BackfillPhase;
  batch: number;
  matched: number;
  inserted: number;
  skippedUnusable: number;
  /** Ticket #1537: running totals of THIS walk (like the numbers above), whole and per phase. */
  deletedRecordEvents: number;
  movedRecordEvents: number;
  phases: PhaseBreakdown;
  cursor: BackfillCursor;
};
export type BackfillResult = {
  /** Events / field changes that named a state field. */
  matched: number;
  inserted: number;
  /** Changes whose from or to was neither null nor an option id: not written. */
  skippedUnusable: number;
  /** Ticket #1537: matched events whose record is gone / now lives in another database (see {@link PhaseCounts}). Both phases together. */
  deletedRecordEvents: number;
  movedRecordEvents: number;
  /** Ticket #1537: the same two numbers (and `matched`) for each phase on its own. */
  phases: PhaseBreakdown;
  batches: number;
  /** Where to continue; `phase: 'done'` when both sources are exhausted. */
  cursor: BackfillCursor;
  dryRun: boolean;
};

const EPOCH = '-infinity';
const NIL = '00000000-0000-0000-0000-000000000000';
const OPTION_ID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

type BatchRow = { matched: number; inserted: number; skipped: number; deleted: number; moved: number; last_at: string | null; last_id: string | null };

class RolledBack extends Error {
  constructor(readonly result: BackfillResult) {
    super('dry run');
  }
}

/** One activity batch: up to `n` matching events after the cursor, written (or rolled back). */
function activityBatch(n: number, at: string, id: string) {
  return sql`
    WITH state_fields AS (${STATE_FIELDS_SQL}),
    batch AS (
      SELECT e.id, e.record_id, e.created_at, e.source, e.payload -> 'diff' AS diff
      FROM activity_events e
      WHERE e.type = 'record.updated'
        AND e.record_id IS NOT NULL
        AND (e.created_at, e.id) > (${at}::timestamptz, ${id}::uuid)
        AND jsonb_typeof(e.payload -> 'diff') = 'object'
        AND (e.payload -> 'diff') ?| (SELECT COALESCE(array_agg(id::text), ARRAY[]::text[]) FROM state_fields)
      ORDER BY e.created_at, e.id
      LIMIT ${n}
    ),
    pairs AS (
      SELECT b.created_at, b.id AS event_id, COALESCE(b.source::text, 'human') AS source, r.id AS record_id, r.database_id, d.workspace_id,
             sf.id AS field_id, (b.diff -> sf.id::text ->> 'from') AS from_raw, (b.diff -> sf.id::text ->> 'to') AS to_raw
      FROM batch b
      JOIN records r ON r.id = b.record_id
      JOIN databases d ON d.id = r.database_id
      JOIN state_fields sf ON sf.database_id = r.database_id AND b.diff ? sf.id::text
    ),
    usable AS (
      SELECT * FROM pairs
      WHERE (from_raw IS NULL OR from_raw ~* ${OPTION_ID}) AND (to_raw IS NULL OR to_raw ~* ${OPTION_ID})
    ),
    -- Ticket #1537: the two ways a MATCHED event is dropped before it can become a pair, read off the same batch in the same statement
    -- (one primary-key lookup per event, no second scan). Mutually exclusive: a gone record is never also "moved".
    fate AS (
      SELECT (r.id IS NULL) AS gone,
             (r.id IS NOT NULL AND EXISTS (SELECT 1 FROM state_fields sf WHERE b.diff ? sf.id::text AND sf.database_id <> r.database_id)) AS moved
      FROM batch b
      LEFT JOIN records r ON r.id = b.record_id
    ),
    ins AS (
      INSERT INTO record_status_changes
        (workspace_id, database_id, record_id, field_id, from_option_id, to_option_id, from_label, to_label, from_category, to_category, at, source, origin)
      SELECT u.workspace_id, u.database_id, u.record_id, u.field_id, u.from_raw::uuid, u.to_raw::uuid,
             fo.label, tn.label, fo.category, tn.category, u.created_at, u.source::change_source, 'backfill'
      FROM usable u
      LEFT JOIN select_options fo ON fo.id = u.from_raw::uuid
      LEFT JOIN select_options tn ON tn.id = u.to_raw::uuid
      ON CONFLICT ON CONSTRAINT record_status_changes_key_uq DO NOTHING
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM batch)::int AS matched,
           (SELECT count(*) FROM ins)::int AS inserted,
           ((SELECT count(*) FROM pairs) - (SELECT count(*) FROM usable))::int AS skipped,
           (SELECT count(*) FROM fate WHERE gone)::int AS deleted,
           (SELECT count(*) FROM fate WHERE moved)::int AS moved,
           (SELECT created_at::text FROM batch ORDER BY created_at DESC, id DESC LIMIT 1) AS last_at,
           (SELECT id::text FROM batch ORDER BY created_at DESC, id DESC LIMIT 1) AS last_id
  `;
}

/** One field-change batch (the importer's replayed history, and what a shorter activity window lost). */
function fieldChangesBatch(n: number, at: string, id: string) {
  return sql`
    WITH state_fields AS (${STATE_FIELDS_SQL}),
    batch AS (
      SELECT c.id, c.record_id, c.database_id, c.field_id, c.created_at, c.source,
             CASE WHEN jsonb_typeof(c.old_value) = 'string' THEN c.old_value #>> '{}' END AS from_raw,
             CASE WHEN jsonb_typeof(c.new_value) = 'string' THEN c.new_value #>> '{}' END AS to_raw,
             (c.old_value IS NOT NULL AND jsonb_typeof(c.old_value) NOT IN ('string', 'null')) OR (c.new_value IS NOT NULL AND jsonb_typeof(c.new_value) NOT IN ('string', 'null')) AS odd
      FROM record_field_changes c
      WHERE c.field_id IN (SELECT id FROM state_fields)
        AND (c.created_at, c.id) > (${at}::timestamptz, ${id}::uuid)
      ORDER BY c.created_at, c.id
      LIMIT ${n}
    ),
    usable AS (
      SELECT b.*, d.workspace_id FROM batch b
      JOIN records r ON r.id = b.record_id
      JOIN databases d ON d.id = r.database_id
      JOIN state_fields sf ON sf.id = b.field_id AND sf.database_id = r.database_id
      WHERE NOT b.odd AND (b.from_raw IS NULL OR b.from_raw ~* ${OPTION_ID}) AND (b.to_raw IS NULL OR b.to_raw ~* ${OPTION_ID})
    ),
    -- Ticket #1537: see the same CTE in the activity batch. A field-change row names exactly one field.
    fate AS (
      SELECT (r.id IS NULL) AS gone,
             (r.id IS NOT NULL AND EXISTS (SELECT 1 FROM state_fields sf WHERE sf.id = b.field_id AND sf.database_id <> r.database_id)) AS moved
      FROM batch b
      LEFT JOIN records r ON r.id = b.record_id
    ),
    ins AS (
      INSERT INTO record_status_changes
        (workspace_id, database_id, record_id, field_id, from_option_id, to_option_id, from_label, to_label, from_category, to_category, at, source, origin)
      SELECT u.workspace_id, u.database_id, u.record_id, u.field_id, u.from_raw::uuid, u.to_raw::uuid,
             fo.label, tn.label, fo.category, tn.category, u.created_at, u.source, 'backfill'
      FROM usable u
      LEFT JOIN select_options fo ON fo.id = u.from_raw::uuid
      LEFT JOIN select_options tn ON tn.id = u.to_raw::uuid
      ON CONFLICT ON CONSTRAINT record_status_changes_key_uq DO NOTHING
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM batch)::int AS matched,
           (SELECT count(*) FROM ins)::int AS inserted,
           ((SELECT count(*) FROM batch b JOIN records r ON r.id = b.record_id) - (SELECT count(*) FROM usable))::int AS skipped,
           (SELECT count(*) FROM fate WHERE gone)::int AS deleted,
           (SELECT count(*) FROM fate WHERE moved)::int AS moved,
           (SELECT created_at::text FROM batch ORDER BY created_at DESC, id DESC LIMIT 1) AS last_at,
           (SELECT id::text FROM batch ORDER BY created_at DESC, id DESC LIMIT 1) AS last_id
  `;
}

type Executor = Pick<Db, 'execute'>;

async function runBatch(executor: Executor, query: ReturnType<typeof sql>): Promise<BatchRow> {
  const res = (await executor.execute(query)) as unknown as { rows: BatchRow[] };
  return res.rows[0]!;
}

export async function backfillStatusHistory(db: Db, opts: BackfillOptions = {}): Promise<BackfillResult> {
  if (opts.dryRun !== true) return walk(db, db, opts);
  // A dry run is the real run inside ONE transaction that is rolled back at the end: its counts are exact (a change both sources
  // describe is counted once, as the real run would), which per-batch rollbacks could not give.
  try {
    await db.transaction(async (tx) => {
      throw new RolledBack(await walk(db, tx as unknown as Executor, opts));
    });
  } catch (error) {
    if (error instanceof RolledBack) return error.result;
    throw error;
  }
  throw new Error('unreachable');
}

async function walk(_db: Db, executor: Executor, opts: BackfillOptions): Promise<BackfillResult> {
  const batchSize = Math.max(1, opts.batchSize ?? 5_000);
  const maxBatches = opts.maxBatches ?? Number.POSITIVE_INFINITY;
  const pauseMs = opts.pauseMs ?? 0;
  const dryRun = opts.dryRun === true;
  let cursor: BackfillCursor = opts.from ?? { phase: 'activity', at: EPOCH, id: NIL };
  const total = { matched: 0, inserted: 0, skippedUnusable: 0, deletedRecordEvents: 0, movedRecordEvents: 0, batches: 0 };
  const phases = emptyPhaseBreakdown();

  while (cursor.phase !== 'done' && total.batches < maxBatches) {
    const row = await runBatch(executor, cursor.phase === 'activity' ? activityBatch(batchSize, cursor.at, cursor.id) : fieldChangesBatch(batchSize, cursor.at, cursor.id));
    total.batches += 1;
    total.matched += row.matched;
    total.inserted += row.inserted;
    total.skippedUnusable += row.skipped;
    total.deletedRecordEvents += row.deleted;
    total.movedRecordEvents += row.moved;
    const seen = phases[cursor.phase as 'activity' | 'field_changes'];
    seen.matched += row.matched;
    seen.deletedRecordEvents += row.deleted;
    seen.movedRecordEvents += row.moved;
    // A short batch means the source is exhausted; the next phase starts from its own beginning.
    if (row.matched < batchSize || row.last_at === null || row.last_id === null) {
      cursor = cursor.phase === 'activity' ? { phase: 'field_changes', at: EPOCH, id: NIL } : { phase: 'done', at: cursor.at, id: cursor.id };
    } else {
      cursor = { phase: cursor.phase, at: row.last_at, id: row.last_id };
    }
    await opts.onBatch?.({
      phase: cursor.phase,
      batch: total.batches,
      matched: total.matched,
      inserted: total.inserted,
      skippedUnusable: total.skippedUnusable,
      deletedRecordEvents: total.deletedRecordEvents,
      movedRecordEvents: total.movedRecordEvents,
      phases: structuredClone(phases),
      cursor,
    });
    if (pauseMs > 0 && cursor.phase !== 'done') await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return { ...total, phases, cursor, dryRun };
}
