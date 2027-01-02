import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';

/**
 * Ticket #258 - where a Notion import keeps its state, WITHOUT a migration: one key of the workspace's `settings` jsonb
 * (`settings.notion_imports`), the same place the Airtable and Linear importers keep theirs. Every write is ONE atomic UPDATE that merges
 * top-level keys of that sub-object (`||`), so nothing else in `settings` is ever rewritten; the run lock is a conditional UPDATE, so of two
 * concurrent starts exactly one gets a row back.
 *
 *   settings.notion_imports = {
 *     space_id:   the one space the import made ("Notion"); a second run finds it
 *     databases:  { [notionDatabaseId]: DatabaseMap }   what was made per database, by Notion id
 *     relations:  { [relationKey]: RelationMap }
 *     pages:      { [notionPageId]: PageMap }            standalone pages: the document made, and the hash of the body that was written
 *     folders:    { [notionPageId]: folderId }           the sidebar folder made for a page that has sub-pages
 *     runs:       { [runId]: RunState }                  the last few runs: progress, the report
 *     lock:       { run_id, heartbeat_at } | null
 *   }
 *
 * NOTHING SECRET IS STORED HERE. The token lives only in the sealed connection; this state holds ids, hashes, counts and report text.
 */

export interface FieldMap {
  field_id: string;
  api_name: string;
  type: string;
  /** Select options: Notion option NAME to the StoryOS option id (values are resolved by name). */
  options?: Record<string, string>;
}

export interface DatabaseMap {
  name: string;
  database_id: string;
  /** The hidden unique text field that holds the Notion page id: the idempotency key. */
  id_field_id: string;
  id_api_name: string;
  /** The hidden text field that holds the hash of the body this importer last wrote: how a re-run knows a person edited it. */
  hash_field_id: string;
  hash_api_name: string;
  /** Notion property id to what was made. */
  fields: Record<string, FieldMap>;
}

export interface RelationMap {
  relation_id: string;
  a_database: string;
  b_database: string;
  a_field_id: string;
  b_field_id: string;
}

export interface PageMap {
  doc_id: string;
  title: string;
  /** Hash of the body AS THE DATABASE RETURNED IT right after this importer wrote it; null when the page had no body to write. */
  body_hash: string | null;
}

export type RunPhase = 'schema' | 'rows' | 'links' | 'pages' | 'done';

export interface ReportLine { what: string; why: string }

export interface RunState {
  run_id: string;
  state: 'running' | 'done' | 'failed';
  items: string[];
  started_by: string;
  options: Record<string, string | number | boolean>;
  started_at: string;
  heartbeat_at: string;
  finished_at?: string | null;
  error?: string | null;
  phase: RunPhase;
  /** Notion database ids whose rows are all written. */
  databases_done: string[];
  /** Notion page ids of standalone pages already written this run (a resumed run skips them). */
  pages_done: string[];
  counts: Record<string, number>;
  api_calls: number;
  rate_limited: number;
  report: {
    did_not_come_across: ReportLine[];
    static_copies: ReportLine[];
    problems: string[];
    databases: Array<{ database: string; rows: number }>;
    /** Per page whose body was read: what became of each block. */
    pages: Array<{ page: string; url: string | null; mapped: number; changed: number; dropped: number }>;
    /** Every dropped block, named, with where in which page. */
    dropped_blocks: Array<{ page: string; url: string | null; type: string; where: string; block_id: string; why: string }>;
    changed_blocks: Array<{ page: string; type: string; count: number; where_first: string; how: string }>;
    /** Pages whose body a person edited in StoryOS since the last import: left as they are. */
    kept_your_edit: Array<{ page: string; where: string }>;
    people: { seen: number; matched: number; unmatched: Array<{ email: string | null; name: string; count: number }> };
    files: { stored: number; already_there: number; failed: number; kept_as_links: number; failures: ReportLine[] };
    cells_not_written: Array<{ field: string; reason: string; count: number }>;
  };
}

export interface NotionState {
  space_id: string | null;
  databases: Record<string, DatabaseMap>;
  relations: Record<string, RelationMap>;
  pages: Record<string, PageMap>;
  folders: Record<string, string>;
  runs: Record<string, RunState>;
  lock: { run_id: string; heartbeat_at: string } | null;
}

export const RUNS_KEPT = 10;
/** A lock whose heartbeat is older than this belongs to a run that died (the server stopped, or the run crashed past its own error handling). */
export const LOCK_STALE_MS = 5 * 60_000;

export const emptyState = (): NotionState => ({ space_id: null, databases: {}, relations: {}, pages: {}, folders: {}, runs: {}, lock: null });

@Injectable()
export class NotionRunStore {
  constructor(@Inject(DB) private readonly db: Db) {}

  async read(workspaceId: string): Promise<NotionState> {
    const res = await this.db.execute(sql`SELECT settings->'notion_imports' AS state FROM workspaces WHERE id = ${workspaceId}`);
    const raw = (res.rows[0] as { state?: unknown } | undefined)?.state;
    const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<NotionState>;
    return { space_id: s.space_id ?? null, databases: s.databases ?? {}, relations: s.relations ?? {}, pages: s.pages ?? {}, folders: s.folders ?? {}, runs: s.runs ?? {}, lock: s.lock ?? null };
  }

  /** Merge top-level keys of the sub-object, atomically. Only the lock holder calls this for `runs` and `bases`. */
  async merge(workspaceId: string, patch: Partial<NotionState>): Promise<void> {
    const json = JSON.stringify(patch);
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{notion_imports}', COALESCE(settings->'notion_imports', '{}'::jsonb) || ${json}::jsonb, true)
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
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{notion_imports}', COALESCE(settings->'notion_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId}
        AND (
          settings->'notion_imports'->'lock' IS NULL
          OR jsonb_typeof(settings->'notion_imports'->'lock') = 'null'
          OR (settings->'notion_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz
        )
      RETURNING id`);
    const claimed = res.rows.length > 0;
    return { claimed, tookOver: claimed && before.lock && before.lock.run_id !== runId ? before.lock : null };
  }

  async heartbeat(workspaceId: string, runId: string, now: Date): Promise<void> {
    const lock = JSON.stringify({ run_id: runId, heartbeat_at: now.toISOString() });
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{notion_imports}', COALESCE(settings->'notion_imports', '{}'::jsonb) || jsonb_build_object('lock', ${lock}::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'notion_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Release the lock, but only if this run still holds it (a run that was taken over must not free its successor's lock). */
  async release(workspaceId: string, runId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE workspaces
      SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{notion_imports}', COALESCE(settings->'notion_imports', '{}'::jsonb) || jsonb_build_object('lock', 'null'::jsonb), true)
      WHERE id = ${workspaceId} AND settings->'notion_imports'->'lock'->>'run_id' = ${runId}`);
  }

  /** Workspaces whose lock is stale: runs a restart interrupted. */
  async staleLocks(now: Date, staleMs = LOCK_STALE_MS): Promise<Array<{ workspace_id: string; run_id: string }>> {
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const res = await this.db.execute(sql`
      SELECT id AS workspace_id, settings->'notion_imports'->'lock'->>'run_id' AS run_id
      FROM workspaces
      WHERE jsonb_typeof(settings->'notion_imports'->'lock') = 'object'
        AND (settings->'notion_imports'->'lock'->>'heartbeat_at')::timestamptz < ${cutoff}::timestamptz`);
    return res.rows as Array<{ workspace_id: string; run_id: string }>;
  }
}
