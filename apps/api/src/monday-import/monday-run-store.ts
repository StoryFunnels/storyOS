import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';

/**
 * Ticket #1506 - where a monday.com import keeps its state, WITHOUT a migration: one key of the workspace's `settings` jsonb, the same place the
 * ClickUp, Linear and Airtable importers keep theirs.
 *
 *   settings.monday_imports = {
 *     spaces:    { [mondayWorkspaceId | 'main']: SpaceMap },   what the importer made, by monday id: the next run finds it and updates
 *     tables:    { [boardId | `sub:${boardId}`]: TableMap },  instead of duplicating (a board's subitems are a table of their own)
 *     relations: { [relationKey]: RelationMap },
 *     runs:      { [runId]: RunState },                        the last few runs: progress, the checkpoint a resume continues from, the report
 *     lock:      { run_id, heartbeat_at } | null
 *   }
 *
 * Every write is ONE atomic UPDATE that merges top-level keys of that sub-object (`||`), so nothing else in `settings` is ever rewritten.
 * The run lock is a conditional UPDATE: of two concurrent starts exactly one gets a row back.
 *
 * NOTHING SECRET IS STORED HERE. The token lives only in the sealed connection; this state holds ids, counts and report text. An asset address
 * (monday's `public_url`, which expires after an hour) is never stored either: files are fetched while the run reads them.
 */

export interface FieldMap {
  field_id: string;
  /** The field's api_name: the key a record write uses. */
  api_name: string;
  type: string;
  /** Select options: option NAME to the StoryOS option id (values are resolved by name). */
  options?: Record<string, string>;
}

export interface TableMap {
  name: string;
  space_id: string;
  database_id: string;
  /** The hidden unique text field that holds the monday item id: the idempotency key. */
  id_field_id: string;
  id_api_name: string;
  /** Fields by plan key (`group`, `col:<id>`, `col:<id>:from`, `updates_files`). */
  fields: Record<string, FieldMap>;
}

export interface SpaceMap {
  name: string;
  /** The StoryOS space id. */
  space_id: string;
}

export interface RelationMap {
  relation_id: string;
  kind: string;
  /** The tables (board ids, or `sub:<board id>`) the links are written from and point at. */
  src_table: string;
  dst_table: string;
  /** The StoryOS relation field ids on the source and the target database. */
  src_field_id: string;
  dst_field_id: string;
  label: string;
}

export type RunPhase = 'schema' | 'records' | 'links' | 'done';

export interface ReportLine {
  what: string;
  why: string;
}

export interface RunProgress {
  phase: RunPhase;
  /** Boards whose items are all written (monday board ids). */
  boards_done: string[];
  /** Where the current board's items resume from: the board and the cursor of the page to read NEXT (null: the first page). */
  cursor?: { board_id: string; cursor: string | null };
  /** Per board, how many top-level items this run has written so far (saved with the cursor, so a resume does not count a page twice). */
  written: Record<string, number>;
  /** Per board, how many subitems were written. */
  written_sub: Record<string, number>;
  /** Per board, the item count monday's own `items_count` said (null: it did not say). */
  expected: Record<string, number | null>;
}

export interface RunState {
  run_id: string;
  state: 'running' | 'done' | 'failed';
  /** What the person selected (`workspace:..`, `board:..`). */
  items: string[];
  /** The boards those resolved to when the run began, in order. A resumed run works through the same ones. */
  board_ids: string[];
  /** Who started it: a resumed run writes as the same person. */
  started_by: string;
  options: Record<string, string | number | boolean>;
  started_at: string;
  heartbeat_at: string;
  finished_at?: string | null;
  error?: string | null;
  progress: RunProgress;
  counts: Record<string, number>;
  api_calls: number;
  rate_limited: number;
  /** Complexity points monday said the run's queries cost. */
  complexity: number;
  report: {
    did_not_come_across: ReportLine[];
    /** What was imported as a static copy (computed in monday.com). */
    static_copies: ReportLine[];
    problems: string[];
    boards: Array<{ workspace: string; board: string; items: number; subitems: number; monday_count: number | null }>;
    /** People in monday.com who matched no existing member, with how many cells named them. Never invited. */
    people: { seen: number; matched: number; unmatched: Array<{ email: string | null; name: string; count: number }> };
    attachments: { stored: number; skipped_existing: number; failed: number; failures: ReportLine[] };
    comments: { created: number; already_there: number; skipped: number };
    cells_not_written: Array<{ field: string; reason: string; count: number }>;
  };
}

export interface MondayState {
  spaces: Record<string, SpaceMap>;
  tables: Record<string, TableMap>;
  relations: Record<string, RelationMap>;
  runs: Record<string, RunState>;
  lock: { run_id: string; heartbeat_at: string } | null;
}

export const RUNS_KEPT = 10;
/** A lock whose heartbeat is older than this belongs to a run that died (the server stopped, or the run crashed past its own error handling). */
export const LOCK_STALE_MS = 5 * 60_000;

@Injectable()
export class MondayRunStore {
  constructor(@Inject(DB) private readonly db: Db) {}

  async read(workspaceId: string): Promise<MondayState> {
    const res = await this.db.execute(sql`SELECT settings->'monday_imports' AS state FROM workspaces WHERE id = ${workspaceId}`);
    const raw = (res.rows[0] as { state?: unknown } | undefined)?.state;
    const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<MondayState>;
    return { spaces: s.spaces ?? {}, tables: s.tables ?? {}, relations: s.relations ?? {}, runs: s.runs ?? {}, lock: s.lock ?? null };
  }

  /** Merge top-level keys of the sub-object, atomically. Only the lock holder calls this for `runs`, `spaces`, `tables` and `relations`. */
  async merge(workspaceId: string, patch: Partial<MondayState>): Promise<void> {
    const json = JSON.stringify(patch);
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{monday_imports}', COALESCE(settings->'monday_imports', '{}'::jsonb) || ${json}::jsonb, true)
      WHERE id = ${workspaceId}`);
  }

  /**
   * Take the workspace's run lock, or say who has it. One UPDATE with the condition inside it: free, or its heartbeat is older than `staleMs`.
   * Two starts at the same instant cannot both win. `tookOver` is the lock this call REPLACED when it took over a stale one.
   */
  async claim(workspaceId: string, runId: string, now: Date, staleMs = LOCK_STALE_MS): Promise<{ claimed: boolean; tookOver: { run_id: string; heartbeat_at: string } | null }> {
    const heartbeat = now.toISOString();
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: heartbeat });
    const before = await this.read(workspaceId);
    const res = await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{monday_imports}', COALESCE(settings->'monday_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId}
        AND (
          settings->'monday_imports'->'lock' IS NULL
          OR jsonb_typeof(settings->'monday_imports'->'lock') = 'null'
          OR (settings->'monday_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz
        )
      RETURNING id`);
    const claimed = res.rows.length > 0;
    return { claimed, tookOver: claimed && before.lock && before.lock.run_id !== runId ? before.lock : null };
  }

  async heartbeat(workspaceId: string, runId: string, now: Date): Promise<void> {
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: now.toISOString() });
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{monday_imports}', COALESCE(settings->'monday_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'monday_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Release the lock, but only if this run still holds it (a run that was taken over must not free its successor's lock). */
  async release(workspaceId: string, runId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{monday_imports}', COALESCE(settings->'monday_imports', '{}'::jsonb) || jsonb_build_object('lock', 'null'::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'monday_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Workspaces whose lock is stale: runs a restart interrupted. */
  async staleLocks(now: Date, staleMs = LOCK_STALE_MS): Promise<Array<{ workspace_id: string; run_id: string }>> {
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const res = await this.db.execute(sql`
      SELECT id AS workspace_id, settings->'monday_imports'->'lock'->>'run_id' AS run_id
      FROM workspaces
      WHERE jsonb_typeof(settings->'monday_imports'->'lock') = 'object'
        AND (settings->'monday_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz`);
    return res.rows as Array<{ workspace_id: string; run_id: string }>;
  }
}
