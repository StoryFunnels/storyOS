import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';

/**
 * Ticket #1504 - where a ClickUp import keeps its state, WITHOUT a migration: one key of the workspace's `settings` jsonb, the same place the
 * Linear and Airtable importers keep theirs.
 *
 *   settings.clickup_imports = {
 *     spaces:    { [clickupSpaceId]: SpaceMap },        what the importer made, by ClickUp id: the next run finds it and updates
 *     lists:     { [clickupListId]: ListMap },          instead of duplicating
 *     relations: { [relationKey]: RelationMap },
 *     runs:      { [runId]: RunState },                 the last few runs: progress, the checkpoint a resume continues from, the report
 *     lock:      { run_id, heartbeat_at } | null
 *   }
 *
 * Every write is ONE atomic UPDATE that merges top-level keys of that sub-object (`||`), so nothing else in `settings` is ever rewritten.
 * The run lock is a conditional UPDATE: of two concurrent starts exactly one gets a row back.
 *
 * NOTHING SECRET IS STORED HERE. The token lives only in the sealed connection; this state holds ids, counts and report text.
 */

/** What the importer made for one field of a list. */
export interface FieldMap {
  field_id: string;
  /** The field's api_name: the key a record write uses. */
  api_name: string;
  type: string;
  /** Select options: option NAME to the StoryOS option id (values are resolved by name). */
  options?: Record<string, string>;
}

export interface ListMap {
  name: string;
  space_id: string;
  database_id: string;
  /** The hidden unique text field that holds the ClickUp task id: the idempotency key. */
  id_field_id: string;
  id_api_name: string;
  /** Fields by plan key (`status`, `priority`, `cf:<id>`). */
  fields: Record<string, FieldMap>;
}

export interface SpaceMap {
  name: string;
  /** The StoryOS space id. */
  space_id: string;
  /** ClickUp folder id to the StoryOS folder id. */
  folders: Record<string, { folder_id: string; name: string }>;
}

export interface RelationMap {
  relation_id: string;
  kind: string;
  /** The ClickUp lists the data is written from and points at. */
  src_list: string;
  dst_list: string;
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
  /** Lists whose tasks are all written (ClickUp list ids). */
  lists_done: string[];
  /** Where the current list's tasks resume from: the list and the page to read NEXT. */
  cursor?: { list_id: string; page: number };
  /** Per list, how many tasks this run has written so far (saved with the cursor, so a resume does not count a page twice). */
  written: Record<string, number>;
  /** Per list, how many tasks ClickUp's own count said it holds, and how many were read (so the check survives a resume). */
  expected: Record<string, number | null>;
}

export interface RunState {
  run_id: string;
  state: 'running' | 'done' | 'failed';
  /** What the person selected (`space:..`, `folder:..`, `list:..`). */
  items: string[];
  /** The lists those resolved to when the run began, in order. A resumed run works through the same ones. */
  list_ids: string[];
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
  report: {
    /** Fields and values that did not come across, with the reason (one line per field, not per cell). */
    did_not_come_across: ReportLine[];
    /** What was imported as a static copy (computed in ClickUp). */
    static_copies: ReportLine[];
    problems: string[];
    /** Per list: tasks written. */
    lists: Array<{ space: string; folder: string | null; list: string; tasks: number; clickup_count: number | null }>;
    /** People in ClickUp who matched no existing member, with how many cells named them. Never invited. */
    people: { seen: number; matched: number; unmatched: Array<{ email: string | null; name: string; count: number }> };
    attachments: { stored: number; skipped_existing: number; failed: number; failures: ReportLine[] };
    comments: { created: number; already_there: number; skipped: number };
    cells_not_written: Array<{ field: string; reason: string; count: number }>;
  };
}

export interface ClickUpState {
  spaces: Record<string, SpaceMap>;
  lists: Record<string, ListMap>;
  relations: Record<string, RelationMap>;
  runs: Record<string, RunState>;
  lock: { run_id: string; heartbeat_at: string } | null;
}

export const RUNS_KEPT = 10;
/** A lock whose heartbeat is older than this belongs to a run that died (the server stopped, or the run crashed past its own error handling). */
export const LOCK_STALE_MS = 5 * 60_000;

@Injectable()
export class ClickUpRunStore {
  constructor(@Inject(DB) private readonly db: Db) {}

  async read(workspaceId: string): Promise<ClickUpState> {
    const res = await this.db.execute(sql`SELECT settings->'clickup_imports' AS state FROM workspaces WHERE id = ${workspaceId}`);
    const raw = (res.rows[0] as { state?: unknown } | undefined)?.state;
    const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<ClickUpState>;
    return { spaces: s.spaces ?? {}, lists: s.lists ?? {}, relations: s.relations ?? {}, runs: s.runs ?? {}, lock: s.lock ?? null };
  }

  /** Merge top-level keys of the sub-object, atomically. Only the lock holder calls this for `runs`, `spaces`, `lists` and `relations`. */
  async merge(workspaceId: string, patch: Partial<ClickUpState>): Promise<void> {
    const json = JSON.stringify(patch);
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{clickup_imports}', COALESCE(settings->'clickup_imports', '{}'::jsonb) || ${json}::jsonb, true)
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
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{clickup_imports}', COALESCE(settings->'clickup_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId}
        AND (
          settings->'clickup_imports'->'lock' IS NULL
          OR jsonb_typeof(settings->'clickup_imports'->'lock') = 'null'
          OR (settings->'clickup_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz
        )
      RETURNING id`);
    const claimed = res.rows.length > 0;
    return { claimed, tookOver: claimed && before.lock && before.lock.run_id !== runId ? before.lock : null };
  }

  async heartbeat(workspaceId: string, runId: string, now: Date): Promise<void> {
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: now.toISOString() });
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{clickup_imports}', COALESCE(settings->'clickup_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'clickup_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Release the lock, but only if this run still holds it (a run that was taken over must not free its successor's lock). */
  async release(workspaceId: string, runId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{clickup_imports}', COALESCE(settings->'clickup_imports', '{}'::jsonb) || jsonb_build_object('lock', 'null'::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'clickup_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Workspaces whose lock is stale: runs a restart interrupted. */
  async staleLocks(now: Date, staleMs = LOCK_STALE_MS): Promise<Array<{ workspace_id: string; run_id: string }>> {
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const res = await this.db.execute(sql`
      SELECT id AS workspace_id, settings->'clickup_imports'->'lock'->>'run_id' AS run_id
      FROM workspaces
      WHERE jsonb_typeof(settings->'clickup_imports'->'lock') = 'object'
        AND (settings->'clickup_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz`);
    return res.rows as Array<{ workspace_id: string; run_id: string }>;
  }
}
