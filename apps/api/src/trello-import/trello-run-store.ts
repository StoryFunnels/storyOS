import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';

/**
 * Ticket #1490 - where a Trello import keeps its state, WITHOUT a migration: one key of the workspace's `settings` jsonb, the same place the
 * Asana, ClickUp and Notion importers keep theirs.
 *
 *   settings.trello_imports = {
 *     spaces: { [spaceKey]: SpaceMap },   what the importer made, by Trello id: the next run finds it and updates instead of duplicating
 *     boards: { [boardId]: BoardMap },
 *     runs:   { [runId]: RunState },      the last few runs: progress, the checkpoint a resume continues from, the report
 *     lock:   { run_id, heartbeat_at } | null
 *   }
 *
 * Every write is ONE atomic UPDATE that merges top-level keys of that sub-object (`||`), so nothing else in `settings` is rewritten. The run
 * lock is a conditional UPDATE: of two concurrent starts exactly one gets a row back.
 *
 * NOTHING SECRET IS STORED HERE. The key and token live only in the sealed connection (which is deleted when the run ends); this state holds
 * ids, counts and report text.
 */
export interface FieldMap {
  field_id: string;
  /** The field's api_name: the key a record write uses. */
  api_name: string;
  type: string;
  /** Select options: option label to the StoryOS option id (values are resolved by name). */
  options?: Record<string, string>;
}

export interface BoardMap {
  name: string;
  space_id: string;
  database_id: string;
  /** The hidden unique text field that holds the Trello card id: the idempotency key. */
  id_field_id: string;
  id_api_name: string;
  /** The hidden text field that holds the hash of the description the importer last wrote, so a description a person edited since is left alone. */
  hash_field_id: string;
  hash_api_name: string;
  /** Fields by plan key (`status`, `labels`, `cf:<id>`). */
  fields: Record<string, FieldMap>;
}

export interface SpaceMap {
  name: string;
  space_id: string;
}

export type RunPhase = 'schema' | 'records' | 'done';
export type BoardStage = 'cards' | 'comments';

export interface ReportLine {
  what: string;
  why: string;
}

export interface RunProgress {
  phase: RunPhase;
  /** Boards whose cards and comments are all written. */
  boards_done: string[];
  /** Where the current board resumes from: its stage and the `before` marker of the page to read NEXT (null: the first page). */
  cursor?: { board_id: string; stage: BoardStage; before: string | null };
  /** Per board, how many cards this run has written (saved with the cursor, so a resume does not count a page twice). */
  written: Record<string, number>;
  /** Per board, how many cards the importer was handed (written or failed). */
  seen: Record<string, number>;
  /** Per board, how many checklists and checklist items went into descriptions (saved with the cursor). */
  checklists: Record<string, number>;
  checklist_items: Record<string, number>;
  /** Per board, how many cards Trello's own index said it holds (what the import should read). */
  expected: Record<string, number | null>;
}

export interface RunState {
  run_id: string;
  state: 'running' | 'done' | 'failed';
  /** What the person selected (`board:<id>`, `workspace:<id>`). */
  items: string[];
  /** The boards those resolved to when the run began, in order. A resumed run works through the same ones. */
  board_ids: string[];
  started_by: string;
  options: Record<string, string | number | boolean>;
  started_at: string;
  heartbeat_at: string;
  finished_at?: string | null;
  error?: string | null;
  /** True once the Trello connection this run used was deleted (it is, whenever the run ends in `done` or `failed`). */
  credential_deleted?: boolean;
  progress: RunProgress;
  counts: Record<string, number>;
  api_calls: number;
  rate_limited: number;
  report: {
    did_not_come_across: ReportLine[];
    problems: string[];
    boards: Array<{ space: string; board: string; cards: number; trello_count: number | null; lists: number; labels: number; checklists: number; custom_fields: number }>;
    people: { seen: number; matched: number; unmatched: Array<{ email: string | null; name: string; count: number }> };
    attachments: { stored: number; skipped_existing: number; failed: number; links_kept: number; links_by_board: Record<string, number>; failures: ReportLine[] };
    comments: { created: number; already_there: number; skipped: number };
    kept_your_edit: Array<{ card: string; where: string }>;
    cells_not_written: Array<{ field: string; reason: string; count: number }>;
    /** What the plan made, for the report's totals. */
    totals: { lists: number; labels: number; checklists: number; checklist_items: number; custom_fields: number };
  };
}

export interface TrelloState {
  spaces: Record<string, SpaceMap>;
  boards: Record<string, BoardMap>;
  runs: Record<string, RunState>;
  lock: { run_id: string; heartbeat_at: string } | null;
}

export const RUNS_KEPT = 10;
/** A lock whose heartbeat is older than this belongs to a run that died (the server stopped, or the run crashed past its own error handling). */
export const LOCK_STALE_MS = 5 * 60_000;

@Injectable()
export class TrelloRunStore {
  constructor(@Inject(DB) private readonly db: Db) {}

  async read(workspaceId: string): Promise<TrelloState> {
    const res = await this.db.execute(sql`SELECT settings->'trello_imports' AS state FROM workspaces WHERE id = ${workspaceId}`);
    const raw = (res.rows[0] as { state?: unknown } | undefined)?.state;
    const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<TrelloState>;
    return { spaces: s.spaces ?? {}, boards: s.boards ?? {}, runs: s.runs ?? {}, lock: s.lock ?? null };
  }

  /** Merge top-level keys of the sub-object, atomically. Only the lock holder calls this for `runs`, `spaces` and `boards`. */
  async merge(workspaceId: string, patch: Partial<TrelloState>): Promise<void> {
    const json = JSON.stringify(patch);
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{trello_imports}', COALESCE(settings->'trello_imports', '{}'::jsonb) || ${json}::jsonb, true)
      WHERE id = ${workspaceId}`);
  }

  /** Take the workspace's run lock, or say who has it. One UPDATE with the condition inside it: free, or its heartbeat is older than `staleMs`. */
  async claim(workspaceId: string, runId: string, now: Date, staleMs = LOCK_STALE_MS): Promise<{ claimed: boolean; tookOver: { run_id: string; heartbeat_at: string } | null }> {
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: now.toISOString() });
    const before = await this.read(workspaceId);
    const res = await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{trello_imports}', COALESCE(settings->'trello_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId}
        AND (
          settings->'trello_imports'->'lock' IS NULL
          OR jsonb_typeof(settings->'trello_imports'->'lock') = 'null'
          OR (settings->'trello_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz
        )
      RETURNING id`);
    const claimed = res.rows.length > 0;
    return { claimed, tookOver: claimed && before.lock && before.lock.run_id !== runId ? before.lock : null };
  }

  async heartbeat(workspaceId: string, runId: string, now: Date): Promise<void> {
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: now.toISOString() });
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{trello_imports}', COALESCE(settings->'trello_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'trello_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Release the lock, but only if this run still holds it (a run that was taken over must not free its successor's lock). */
  async release(workspaceId: string, runId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{trello_imports}', COALESCE(settings->'trello_imports', '{}'::jsonb) || jsonb_build_object('lock', 'null'::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'trello_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Workspaces whose lock is stale: runs a restart interrupted. */
  async staleLocks(now: Date, staleMs = LOCK_STALE_MS): Promise<Array<{ workspace_id: string; run_id: string }>> {
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const res = await this.db.execute(sql`
      SELECT id AS workspace_id, settings->'trello_imports'->'lock'->>'run_id' AS run_id
      FROM workspaces
      WHERE jsonb_typeof(settings->'trello_imports'->'lock') = 'object'
        AND (settings->'trello_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz`);
    return res.rows as Array<{ workspace_id: string; run_id: string }>;
  }
}
