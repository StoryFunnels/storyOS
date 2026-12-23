import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';

/**
 * Ticket #548 - where an Airtable import keeps its state, WITHOUT a migration: one key of the workspace's `settings` jsonb, the same place
 * the Linear importer keeps its own run state. (A migration would have put a second one in flight beside whatever is already open; this
 * state is small, per workspace, and only the run that holds the lock writes it.)
 *
 *   settings.airtable_imports = {
 *     bases: { [baseId]: BaseMap },    what the importer made, by Airtable id: the next run finds it and updates instead of duplicating
 *     runs:  { [runId]: RunState },    the last few runs: progress, the checkpoint a resume continues from, the report
 *     lock:  { run_id, heartbeat_at } | null
 *   }
 *
 * Every write is ONE atomic UPDATE that merges top-level keys of that sub-object (`||`), so nothing else in `settings` (Slack, Linear, the
 * branding) is ever rewritten, which is what a read-modify-write of the whole bag would risk. The run lock is a conditional UPDATE: of two
 * concurrent starts exactly one gets a row back.
 *
 * NOTHING SECRET IS STORED HERE. The token lives only in the sealed connection; this state holds ids, counts and report text.
 */

/** What the importer made for one Airtable field. */
export interface FieldMap {
  field_id: string;
  /** The field's api_name: the key a record write uses. */
  api_name: string;
  type: string;
  /** Select options: Airtable choice NAME to the StoryOS option id (values are resolved by name). */
  options?: Record<string, string>;
}

export interface TableMap {
  database_id: string;
  /** The hidden unique text field that holds the Airtable record id: the idempotency key. */
  id_field_id: string;
  id_api_name: string;
  fields: Record<string, FieldMap>;
}

export interface RelationMap {
  relation_id: string;
  a_table: string;
  b_table: string;
  /** StoryOS relation field ids on each side. */
  a_field_id: string;
  b_field_id: string;
}

export interface BaseMap {
  name: string;
  space_id: string;
  tables: Record<string, TableMap>;
  relations: Record<string, RelationMap>;
}

export type RunPhase = 'schema' | 'records' | 'links' | 'done';

export interface ReportLine {
  what: string;
  why: string;
}

export interface BaseProgress {
  phase: RunPhase;
  /** Tables whose records are all written (Airtable table ids). */
  tables_done: string[];
  /** Where the current table's records resume from: the table and Airtable's offset cursor for the NEXT page (absent = from the start). */
  cursor?: { table_id: string; offset?: string };
  /** Per table, how many records this run has written so far (saved with the cursor, so a resume does not count a page twice). */
  written: Record<string, number>;
}

export interface RunState {
  run_id: string;
  state: 'running' | 'done' | 'failed';
  base_ids: string[];
  /** Who started it: a resumed run writes as the same person. */
  started_by: string;
  options: Record<string, string | number | boolean>;
  started_at: string;
  heartbeat_at: string;
  finished_at?: string | null;
  error?: string | null;
  progress: Record<string, BaseProgress>;
  counts: Record<string, number>;
  api_calls: number;
  rate_limited: number;
  report: {
    /** Fields and values that did not come across, with the reason (one line per field, not per cell). */
    did_not_come_across: ReportLine[];
    /** What was imported as a static copy (computed in Airtable). */
    static_copies: ReportLine[];
    problems: string[];
    /** Per table: records written, by base then table name. */
    tables: Array<{ base: string; table: string; records: number }>;
    /** People in Airtable who matched no existing member, with how many cells named them. Never invited. */
    people: { seen: number; matched: number; unmatched: Array<{ email: string | null; name: string; count: number }> };
    attachments: { stored: number; skipped_existing: number; failed: number; failures: ReportLine[] };
    cells_not_written: Array<{ field: string; reason: string; count: number }>;
  };
}

export interface AirtableState {
  bases: Record<string, BaseMap>;
  runs: Record<string, RunState>;
  lock: { run_id: string; heartbeat_at: string } | null;
}

export const RUNS_KEPT = 10;
/** A lock whose heartbeat is older than this belongs to a run that died (the server stopped, or the run crashed past its own error handling). */
export const LOCK_STALE_MS = 5 * 60_000;

export const emptyState = (): AirtableState => ({ bases: {}, runs: {}, lock: null });

@Injectable()
export class AirtableRunStore {
  constructor(@Inject(DB) private readonly db: Db) {}

  async read(workspaceId: string): Promise<AirtableState> {
    const res = await this.db.execute(sql`SELECT settings->'airtable_imports' AS state FROM workspaces WHERE id = ${workspaceId}`);
    const raw = (res.rows[0] as { state?: unknown } | undefined)?.state;
    const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<AirtableState>;
    return { bases: s.bases ?? {}, runs: s.runs ?? {}, lock: s.lock ?? null };
  }

  /** Merge top-level keys of the sub-object, atomically. Only the lock holder calls this for `runs` and `bases`. */
  async merge(workspaceId: string, patch: Partial<AirtableState>): Promise<void> {
    const json = JSON.stringify(patch);
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{airtable_imports}', COALESCE(settings->'airtable_imports', '{}'::jsonb) || ${json}::jsonb, true)
      WHERE id = ${workspaceId}`);
  }

  /**
   * Take the workspace's run lock, or say who has it. One UPDATE with the condition inside it: free, or its heartbeat is older than
   * `staleMs`. Two starts at the same instant cannot both win. The value returned is the lock this call REPLACED when it took over a stale
   * one (the run to resume), or null when the lock was free.
   */
  async claim(workspaceId: string, runId: string, now: Date, staleMs = LOCK_STALE_MS): Promise<{ claimed: boolean; tookOver: { run_id: string; heartbeat_at: string } | null }> {
    const heartbeat = now.toISOString();
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: heartbeat });
    const before = await this.read(workspaceId);
    const res = await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{airtable_imports}', COALESCE(settings->'airtable_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId}
        AND (
          settings->'airtable_imports'->'lock' IS NULL
          OR jsonb_typeof(settings->'airtable_imports'->'lock') = 'null'
          OR (settings->'airtable_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz
        )
      RETURNING id`);
    const claimed = res.rows.length > 0;
    return { claimed, tookOver: claimed && before.lock && before.lock.run_id !== runId ? before.lock : null };
  }

  async heartbeat(workspaceId: string, runId: string, now: Date): Promise<void> {
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: now.toISOString() });
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{airtable_imports}', COALESCE(settings->'airtable_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'airtable_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Release the lock, but only if this run still holds it (a run that was taken over must not free its successor's lock). */
  async release(workspaceId: string, runId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{airtable_imports}', COALESCE(settings->'airtable_imports', '{}'::jsonb) || jsonb_build_object('lock', 'null'::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'airtable_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Workspaces whose lock is stale: runs a restart interrupted. */
  async staleLocks(now: Date, staleMs = LOCK_STALE_MS): Promise<Array<{ workspace_id: string; run_id: string }>> {
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const res = await this.db.execute(sql`
      SELECT id AS workspace_id, settings->'airtable_imports'->'lock'->>'run_id' AS run_id
      FROM workspaces
      WHERE jsonb_typeof(settings->'airtable_imports'->'lock') = 'object'
        AND (settings->'airtable_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz`);
    return res.rows as Array<{ workspace_id: string; run_id: string }>;
  }
}
