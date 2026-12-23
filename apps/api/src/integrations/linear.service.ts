import { ConflictException, HttpException, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { DEFAULT_LINEAR_IMPORT_OPTIONS, LINEAR_IMPORT_SCOPES, LINEAR_RECENT_DAYS, linearStateCategory, resolveLinearImportOptions } from '@storyos/schemas';
import type { LinearImportOptions, ResolvedLinearImportOptions, StateCategory } from '@storyos/schemas';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { VIA_STORYOS_PATTERN } from './linear-write-back.constants';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { linearCommentPushes, records as recordsTable, memberships, user, databases as databasesTable, fields as fieldsTable, relations as relationsTable, selectOptions, spaces as spacesTable, workspaces } from '../db/schema';
import { env } from '../config/env';
import { spaceCanHoldDatabases } from '../access/access.service';
import { DatabasesService } from '../databases/databases.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CommentsService } from '../comments/comments.service';
import { DocumentsService } from '../documents/documents.service';
import { FieldsService } from '../fields/fields.service';
import { RecordsService } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { SpacesService } from '../workspaces/spaces.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { DryRunBuilder } from '../migration-framework/dry-run';
import { ExternalIdUpsertService } from '../migration-framework/external-id-upsert.service';
import { runAsImportRun, setImportRunMode } from '../common/import-run-context';
import { RelationLinkerService } from '../migration-framework/relation-linker.service';
import { pickOption } from '../migration-framework/select-options';
import { markdownToBlocks } from './markdown-to-blocks';
import { IMPORT_IMAGE_CAP, ImportImages, type ImportImageReport } from './linear-import-images';
import { LinearImageCopyService } from './linear-image-copy.service';
import { LinearSourceAdapter } from './linear-source-adapter';
import { CROSS_TEAM_RELATION_POLICY, emptyRelationReport, ensureDuplicateStateCategory, ensureRelationFields, fetchTeamRelations, planIssueRelations, relationWarnings } from './linear-relations';
import type { DuplicateStateReport, RelationReport } from './linear-relations';
import { pageAll } from './linear-paging';
/** One pageAll: it lives in linear-paging.ts; re-exported so linear-milestones.ts and older importers keep their path. */
export { pageAll };
import { LinearAttachmentsService } from './linear-attachments.service';
import {
  attachmentTallyGap, classifyAttachmentUrl, documentSummaryGap, documentsForTeam, DocumentRun, fetchTeamAttachments, fetchWorkspaceDocuments,
} from './linear-attachments';
import type { PageInfo } from './linear-paging';
import { openFields, sealFields, SEALED_SETTING_FIELDS } from '../common/settings-secret';
import { AccessService } from '../access/access.service';
import { ImportHistoryService } from '../migration-framework/import-history.service';
import { DEFAULT_COUNTER_HEADROOM, MAX_COUNTER_HEADROOM, statusWriteBack, storyosOwnedKeys, teamOwnership } from './linear-ownership';
import type { TeamCutoverJob, TeamOwnershipEntry, TeamStatusWriteBackEntry } from './linear-ownership';
import { statusPushCounts, statusPushFailures } from './linear-status-pushes';
import { recordLinearOwnershipEvent, recordLinearOwnershipFailure, recordLinearStatusWriteBackEvent } from '../activity/structural-events';
import { linearDay, linearIssueNumber, linearTime, MemberMatcher, stateHistoryRows } from './linear-import-support';
import type { LinearHistoryEntry, LinearPerson } from './linear-import-support';
import {
  addTeamMilestones, ensureMilestonesPack, fetchTeamMilestones, milestonePreview, milestoneTargets, newMilestoneSummary, newMilestoneTally, syncTeamMilestones,
} from './linear-milestones';
import type { LinearMilestone } from './linear-milestones';
import { classifyLinearFailure, DEFAULT_REQUESTS_PER_MINUTE, LinearApiError, withLinearResilience } from './linear-resilience';
import {
  chunked, commentIssueFilter, countScopeIds, cutoffFor, deriveQuery, IDS_CHUNK, issueScopeFilter, LEGACY_IMPORT_OPTIONS, PREVIEW_COUNT_MAX_PAGES, sameImportOptions, scopeCutoff, teamClosedRecentlyFilter, teamOpenFilter,
} from './linear-import-scope';
import type { ScopeCount } from './linear-import-scope';

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
  /** Ticket #1367 — `Team.private`: only its members can see it in Linear, so only they may see it here. Absent reads as public. */
  private?: boolean;
}

export interface LinearLabel {
  id: string;
  name: string;
  color: string | null;
}

/** One of a team's workflow states (#904). `position` is Linear's own order. */
export interface LinearState {
  id: string;
  name: string;
  type: string;
  position: number;
}

/** One Linear comment (#903). The author is a user, or an integration/bot, or an external user; one is set. */
export interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  url: string;
  /** Ticket #1367 — the email is what maps the author to a workspace member. */
  user: { id?: string; name: string; email?: string | null } | null;
  botActor: { name: string } | null;
  externalUser: { name: string; email?: string | null } | null;
  issue: { id: string } | null;
}

export interface LinearTeamComplete extends LinearTeamData {
  /** Every comment on the team's issues, paged to the end (#903). */
  comments: { nodes: LinearComment[] };
  /** The team's real workflow states, in Linear's order (#904). These BUILD the Issues State options. */
  states: { nodes: LinearState[] };
  /** Linear's own `Team.issueCount`, fetched separately from the walk. Null for an incremental read (#1027), which has no total to compare. */
  issueTotal: number | null;
  /** Ticket #1364 — every milestone of every project of the team (always read whole, like projects), flattened with its project id. */
  milestones: LinearMilestone[];
  /** Ticket #1424 - set only when the caller asked to keep a SHORT read (see `fetchTeamData`): Linear's own total and how many issues the walk returned. */
  short?: { total: number; fetched: number };
}

export interface LinearTeamData {
  labels: { nodes: LinearLabel[] };
  cycles: { nodes: Array<{ id: string; name: string | null; number: number; startsAt: string | null; endsAt: string | null }> };
  projects: { nodes: Array<{ id: string; name: string; description: string | null; state: string; targetDate: string | null; url: string }> };
  issues: {
    nodes: Array<{
      id: string;
      identifier: string;
      title: string;
      description: string | null;
      url: string;
      estimate: number | null;
      priority: number;
      /** Ticket #1367 — the public number (`ISSUE-5201` is 5201); the dates are the issue's real ones, not the day it was imported. */
      number?: number;
      createdAt?: string;
      updatedAt?: string;
      startedAt?: string | null;
      completedAt?: string | null;
      /** A timeless date (`2026-12-01`). */
      dueDate?: string | null;
      state: { type: string; name: string };
      labels: { nodes: LinearLabel[] };
      assignee: { id?: string; name: string; email?: string | null } | null;
      parent: { id: string } | null;
      cycle: { id: string } | null;
      project: { id: string } | null;
      /** Ticket #1364 — the issue's milestone (Linear: `Issue.projectMilestone`). Optional so a read that predates it still types. */
      projectMilestone?: { id: string } | null;
    }>;
  };
}

export const DEFAULT_SYNC_INTERVAL_MINUTES = 60;
/**
 * A run whose HEARTBEAT is older than this is presumed dead (a crash) and no longer blocks the next one. Ticket #1396 - it was 60 minutes
 * measured from when the run STARTED, so an import that legitimately took longer looked dead and a second run could start on top of it,
 * both spending Linear's rate limit. The clock is now the last heartbeat (`RUN_HEARTBEAT_MS`), so it can be short: a long import stays
 * locked for as long as its process is alive, and a dead process frees the lock within these minutes.
 */
export const RUN_LOCK_TIMEOUT_MINUTES = 10;
/** Ticket #1396 - how often a running sync refreshes its heartbeat; far under the timeout so a few missed beats do not free a live run's lock. */
export const RUN_HEARTBEAT_MS = 60_000;
/** Ticket #1424 - a cutover job writes its progress every this many issues (one settings write each, so not every issue). */
const CUTOVER_PROGRESS_EVERY = 100;
/** The moment a lock was last known alive: its heartbeat, else (a lock taken before heartbeats existed) when it was taken. */
const lockAliveAt = (status: { running_since?: string; heartbeat_at?: string } | undefined): string | undefined => status?.heartbeat_at ?? status?.running_since;

/** The sync's own health, kept next to the config so an admin sees it without a log (#906). */
interface LinearSyncStatus {
  /** Set while a sync is running (manual or scheduled); cleared when it ends. Stops runs overlapping (#906). */
  running_since?: string;
  /** Ticket #1396 - refreshed every RUN_HEARTBEAT_MS while the run's process is alive; the lock is stale only when this (or running_since, if absent) is older than RUN_LOCK_TIMEOUT_MINUTES. */
  heartbeat_at?: string;
  last_attempt_at?: string;
  last_success_at?: string;
  last_error?: string;
  last_error_at?: string;
  consecutive_failures?: number;
  /** Ticket #1396 - `sprints`, `projects` and `comments_created` are what the page reports when a run ends: the POST that starts a run no longer carries the result, this does. Optional: a run recorded before it has none. */
  last_run?: { issues: number; comments: number; drift_flagged: number; left_scope: number; duration_ms: number; mode?: SyncMode; sprints?: number; projects?: number; comments_created?: number; skipped_issues?: Array<{ identifier: string; holder_title: string; reason: string }> };
  /** #1027 — when the last SUCCESSFUL run STARTED (not ended: a 19 minute run must not skip what changed while it ran). */
  cursor_at?: string;
  /** #1027 — when the last successful FULL read started; an incremental run is only planned while this is under a day old. */
  last_full_at?: string;
  /** #1027 — the team keys the last successful run covered; a changed list means a new team the cursor knows nothing about. */
  synced_teams?: string[];
  /** Ticket #1393 — the scope and history choice the last successful run used; an incremental run is only planned while it is unchanged (a widened scope needs a full read). */
  synced_options?: ResolvedLinearImportOptions;
  /** Ticket #1392 — set while the run is WAITING for Linear's rate limit to reset; cleared when the wait ends or the run does. */
  waiting?: { resume_at: string; since: string; code: string | null; message: string };
  /** Ticket #1392 — the last run stopped because Linear's rate limit would not come back in time. `until` is when it does, if Linear said. */
  paused?: { until: string | null; code: string | null; at: string };
  /** Ticket #1392 — per-team progress of a run that has not finished: the teams already imported are skipped by the next run (until it succeeds, or this goes stale). */
  resume?: LinearResumeState;
  /**
   * Linear issues left out because another record holds their number, kept ACROSS runs: an incremental run does not read an issue that did
   * not change, so without this it could not tell a comment on a left-out issue from one on an issue it lost, and the list would vanish from
   * the page an hour after it was found. Updated per team when that team's writes are done; see `mergeSkippedIssues`.
   */
  skipped_issues?: SkippedLinearIssue[];
  /**
   * Ticket #1478 (part 2) - the last import run that met Linear-hosted images: when, what was copied, and every image still pointing at Linear
   * with why and where. Kept across later runs that meet none (an hourly mirror must not wipe the list an admin is working through); the
   * repair (`POST .../images/copy`) is how the listed images get copied once the cause is gone, and its dry run says what is left.
   */
  images?: ImportImageReport & { at: string };
}

/** One Linear issue the import left out because its number is held by another record. */
export interface SkippedLinearIssue {
  linear_id: string;
  team: string;
  identifier: string;
  holder_title: string;
  reason: string;
}

/**
 * The left-out list after one team's run. A read of the WHOLE team (a full, unfiltered read) replaces that team's entries, so an issue that
 * was imported or has gone from Linear leaves the list; any other read replaces only the entries of the issues it read, and keeps the rest.
 */
export function mergeSkippedIssues(prior: SkippedLinearIssue[] | undefined, team: string, readIds: Set<string>, wholeTeamRead: boolean, now: SkippedLinearIssue[]): SkippedLinearIssue[] {
  const kept = (prior ?? []).filter((s) => s.team !== team || (!wholeTeamRead && !readIds.has(s.linear_id)));
  return [...kept, ...now];
}

/** Ticket #1392 — see `resume` above. Lives in the settings JSON next to the rest of the sync status: no table, no migration. */
export interface LinearResumeState {
  /** Ticket #1393 — the scope and history choice this import started under; continuing it keeps them, and asking for different ones starts over. Absent on a state saved before the choice existed (it was everything, with history). */
  options?: ResolvedLinearImportOptions;
  /** Ticket #1393 — where the "recent" window began for this import, so every team of one import is cut at the same instant. Absent for scope `all`. */
  cutoff?: string;
  /** When the first run of this import STARTED: the incremental cursor moves to here once the import completes, never later. */
  started_at: string;
  mode: SyncMode;
  since?: string;
  teams: string[];
  completed: Record<string, { at: string; issues: number }>;
}
/** A saved partial import is only continued while it is this fresh; older than that, the teams it skips may have changed in Linear. */
export const RESUME_MAX_AGE_HOURS = 24;

export type SyncMode = 'full' | 'incremental';
/** #1027 — an incremental run reads from this long before the cursor, so clock skew with Linear cannot drop a record. Upserts are idempotent. */
export const INCREMENTAL_OVERLAP_MINUTES = 5;
/** #1027 — the safety net: a full re-read at least this often (it is the only run that sees an issue that left scope). */
export const FULL_REFRESH_HOURS = 24;

/**
 * #1027 — full or incremental? Incremental only for a scheduled run that has a cursor, whose last full read is under a
 * day old, and that covers the SAME teams as the run that set the cursor. Anything unknown is a full read: a wrongly
 * chosen incremental run silently misses records, a wrongly chosen full one is only slow.
 */
export function planSyncMode(
  status: LinearSyncStatus | undefined,
  now: Date,
  teamKeys: string[],
  scheduled: boolean,
  /** Ticket #1393 — false when the scope or history choice differs from the run that set the cursor: what the cursor skipped was never read under the new choice. */
  sameOptions = true,
): { mode: SyncMode; since?: string } {
  if (!scheduled || !sameOptions || !status?.cursor_at || !status.last_full_at) return { mode: 'full' };
  const cursor = new Date(status.cursor_at).getTime();
  const lastFull = new Date(status.last_full_at).getTime();
  if (!Number.isFinite(cursor) || !Number.isFinite(lastFull)) return { mode: 'full' };
  if (now.getTime() - lastFull >= FULL_REFRESH_HOURS * 3_600_000) return { mode: 'full' };
  const synced = [...(status.synced_teams ?? [])].sort().join(',');
  if (!synced || synced !== [...teamKeys].sort().join(',')) return { mode: 'full' };
  return { mode: 'incremental', since: new Date(cursor - INCREMENTAL_OVERLAP_MINUTES * 60_000).toISOString() };
}

interface LinearSettings {
  api_key?: string;
  team_keys?: string[];
  auto_sync?: { enabled: boolean; interval_minutes: number; actor_id?: string; enabled_at?: string };
  /** #907 — push StoryOS comments on mirrored records to Linear. Off until an admin switches it on. */
  write_back?: { enabled: boolean; enabled_at?: string; require_approval_for_agent_comments?: boolean };
  sync_status?: LinearSyncStatus;
  /**
   * Ticket #1393 — the scope and history an admin chose for this workspace's import. Stored with the rest of the Linear settings (no table,
   * no migration) so the scheduled mirror keeps following the choice. Absent = never chosen: see `effectiveImportOptions`.
   */
  import_options?: ResolvedLinearImportOptions & { set_at?: string; set_by?: string };
  /**
   * Ticket #1367 — a PRIVATE Linear team is imported only when an admin has switched this on for the workspace. Off by default and
   * refused loudly, because restricted content is visible to every admin (ADR-0018) and a workspace's admins are not necessarily the
   * team's people: a private team must never land in a workspace that was not set up for it.
   */
  allow_private_teams?: boolean;
  /**
   * Ticket #1367 — per team key: the space it lives in (by id, so a rename never loses it) and the name to give a NEW one. The
   * mirror used to be found by the name "<Team> (Linear)", and a display name is not an identity (ADR-0017).
   */
  team_spaces?: Record<string, { space_id?: string; space_name?: string }>;
  /** Ticket #1370 — per team key, who owns its records (linear = the mirror, storyos = cut over). No entry = linear. See linear-ownership.ts. */
  team_ownership?: Record<string, TeamOwnershipEntry>;
  /** Ticket #1390 — per team key, whether a status change made in StoryOS is written to the Linear issue. Off unless an admin turned it on, and only while StoryOS owns the team. */
  status_write_back?: Record<string, TeamStatusWriteBackEntry>;
  /** Ticket #1424 - per team key, the cutover job (running, done or failed). The owner stays in `team_ownership`; this is only how the job is going. */
  team_cutover?: Record<string, TeamCutoverJob>;
}

const pickCounts = (c: { pending: number; failed: number; unmapped: number } | undefined) => ({ pending: c?.pending ?? 0, failed: c?.failed ?? 0, unmapped: c?.unmapped ?? 0 });

export type LinearFetcher = (query: string, variables: Record<string, unknown>, apiKey: string) => Promise<unknown>;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Linear rate-limit wait cancelled'));
    const onAbort = () => { clearTimeout(timer); reject(new Error('Linear rate-limit wait cancelled')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const defaultFetcher: LinearFetcher = async (query, variables, apiKey) => {
  let res: Response;
  try {
    res = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { authorization: apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw classifyLinearFailure({ status: null, networkMessage: error instanceof Error ? error.message : String(error), apiKey });
  }
  // Ticket #1392 — the body is READ before anything is decided: Linear answers a rate limit and a too-complex query with 400,
  // and the code in that body is the only thing that says which. The status alone used to be reported as "check the API key".
  const text = await res.text().catch(() => '');
  if (!res.ok) throw classifyLinearFailure({ status: res.status, bodyText: text, headers: res.headers, apiKey });
  let body: { data?: unknown; errors?: Array<{ message: string }> };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw classifyLinearFailure({ status: 502, bodyText: '', apiKey });
  }
  if (body.errors?.length) throw classifyLinearFailure({ status: res.status, bodyText: text, headers: res.headers, apiKey });
  return body.data;
};

/**
 * #902 — every Linear connection is PAGED to its end. These queries used to be one `issues(first: 250)` (and 250/50/50
 * for labels/cycles/projects) with no `pageInfo`, so a team past 250 issues imported its first 250 and reported
 * success. Page sizes are deliberately modest: Linear rejects a query whose complexity is too high, and a page of issues
 * carries nested labels. NOT measured against the live API; the page-walk does not depend on the size, only the number
 * of requests does.
 */
export const ISSUE_PAGE_SIZE = 50;
const LABEL_PAGE_SIZE = 250;
const SMALL_PAGE_SIZE = 100;
/** Nested labels on one issue are not paged; an issue with more than this many FAILS the sync instead of dropping labels. */
export const ISSUE_LABELS_CAP = 50;

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
export const TEAMS_QUERY = `query Teams($after: String) { teams(first: 50, after: $after) { nodes { id key name private } ${PAGE_INFO} } }`;
/** Ticket #1367 — a team's members (documented `Team.members`), read for a PRIVATE team only: they are who gets a grant on its restricted space. */
export const TEAM_MEMBERS_QUERY = `query TeamMembers($id: String!, $after: String) { team(id: $id) { members(first: ${SMALL_PAGE_SIZE}, after: $after) { nodes { id name email active } ${PAGE_INFO} } } }`;
export const TEAM_ISSUE_COUNT_QUERY = `query TeamIssueCount($id: String!) { team(id: $id) { issueCount } }`;
export const TEAM_LABELS_QUERY = `query TeamLabels($id: String!, $after: String) { team(id: $id) { labels(first: ${LABEL_PAGE_SIZE}, after: $after) { nodes { id name color } ${PAGE_INFO} } } }`;
export const TEAM_CYCLES_QUERY = `query TeamCycles($id: String!, $after: String) { team(id: $id) { cycles(first: ${SMALL_PAGE_SIZE}, after: $after) { nodes { id name number startsAt endsAt } ${PAGE_INFO} } } }`;
export const TEAM_PROJECTS_QUERY = `query TeamProjects($id: String!, $after: String) { team(id: $id) { projects(first: ${SMALL_PAGE_SIZE}, after: $after) { nodes { id name description state targetDate url } ${PAGE_INFO} } } }`;
export const TEAM_STATES_QUERY = `query TeamStates($id: String!, $after: String) { team(id: $id) { states(first: ${SMALL_PAGE_SIZE}, after: $after) { nodes { id name type position } ${PAGE_INFO} } } }`;
/** All comments of one team's issues, as one stream (not nested per issue: nesting would multiply query complexity). */
export const TEAM_COMMENTS_QUERY = `query TeamComments($id: ID!, $after: String) { comments(first: ${SMALL_PAGE_SIZE}, after: $after, filter: { issue: { team: { id: { eq: $id } } } }) { nodes { id body createdAt url user { id name email } botActor { name } externalUser { name email } issue { id } } ${PAGE_INFO} } }`;
export const TEAM_ISSUES_QUERY = `query TeamIssues($id: String!, $after: String) {
  team(id: $id) {
    issues(first: ${ISSUE_PAGE_SIZE}, after: $after) {
      nodes {
        id identifier number title description url estimate priority
        createdAt updatedAt startedAt completedAt dueDate
        state { type name }
        labels(first: ${ISSUE_LABELS_CAP}) { nodes { id name color } ${PAGE_INFO} }
        assignee { id name email }
        parent { id }
        cycle { id }
        project { id }
        projectMilestone { id }
      }
      ${PAGE_INFO}
    }
  }
}`;

/** #1027 — the same reads, limited to what Linear changed after `$since`. Used by an incremental run only. */
export const TEAM_ISSUES_SINCE_QUERY = TEAM_ISSUES_QUERY
  .replace('query TeamIssues($id: String!, $after: String)', 'query TeamIssuesSince($id: String!, $after: String, $since: DateTimeOrDuration!)')
  .replace(`issues(first: ${ISSUE_PAGE_SIZE}, after: $after)`, `issues(first: ${ISSUE_PAGE_SIZE}, after: $after, filter: { updatedAt: { gt: $since } })`);
if (!TEAM_ISSUES_SINCE_QUERY.includes('updatedAt') || !TEAM_ISSUES_SINCE_QUERY.includes('TeamIssuesSince')) {
  // The derivation above is textual; if the base query is ever reworded it must fail at load, not read everything silently.
  throw new Error('TEAM_ISSUES_SINCE_QUERY no longer derives from TEAM_ISSUES_QUERY');
}
export const TEAM_COMMENTS_SINCE_QUERY = `query TeamCommentsSince($id: ID!, $after: String, $since: DateTimeOrDuration!) { comments(first: ${SMALL_PAGE_SIZE}, after: $after, filter: { issue: { team: { id: { eq: $id } } }, updatedAt: { gt: $since } }) { nodes { id body createdAt url user { id name email } botActor { name } externalUser { name email } issue { id } } ${PAGE_INFO} } }`;

/**
 * Ticket #1393 — the SAME streams, narrowed to the import scope. They keep their operation names (so a log, a rate-limit trace and every
 * name-based test still reads "TeamIssues" for the issue stream) and differ only in a filter VARIABLE: `$filter` for issues (the scope,
 * plus `updatedAt` on an incremental read), `$issue` for the comment stream (this team's in-scope issues). The shapes follow Linear's
 * documented `IssueFilter`; they were not run against the live API. `CommentFilter.issue` is a `NullableIssueFilter` in Linear's schema, so
 * `$issue` is declared as that (a plain `IssueFilter!` is rejected with HTTP 400 GRAPHQL_VALIDATION_FAILED); `issues(filter:)` takes an
 * `IssueFilter`, so `$filter` stays as it is. test/linear-query-variable-types.test.ts pins both.
 */
export const TEAM_ISSUES_SCOPED_QUERY = deriveQuery(TEAM_ISSUES_QUERY, [
  ['query TeamIssues($id: String!, $after: String)', 'query TeamIssues($id: String!, $after: String, $filter: IssueFilter!)'],
  [`issues(first: ${ISSUE_PAGE_SIZE}, after: $after)`, `issues(first: ${ISSUE_PAGE_SIZE}, after: $after, filter: $filter)`],
], 'TEAM_ISSUES_SCOPED_QUERY');
export const TEAM_ISSUES_SCOPED_SINCE_QUERY = deriveQuery(TEAM_ISSUES_SCOPED_QUERY, [['query TeamIssues(', 'query TeamIssuesSince(']], 'TEAM_ISSUES_SCOPED_SINCE_QUERY');
export const TEAM_COMMENTS_SCOPED_QUERY = deriveQuery(TEAM_COMMENTS_QUERY, [
  ['query TeamComments($id: ID!, $after: String)', 'query TeamComments($after: String, $issue: NullableIssueFilter!)'],
  ['filter: { issue: { team: { id: { eq: $id } } } }', 'filter: { issue: $issue }'],
], 'TEAM_COMMENTS_SCOPED_QUERY');
export const TEAM_COMMENTS_SCOPED_SINCE_QUERY = deriveQuery(TEAM_COMMENTS_SINCE_QUERY, [
  ['query TeamCommentsSince($id: ID!, $after: String, $since: DateTimeOrDuration!)', 'query TeamCommentsSince($after: String, $issue: NullableIssueFilter!, $since: DateTimeOrDuration!)'],
  ['filter: { issue: { team: { id: { eq: $id } } }, updatedAt: { gt: $since } }', 'filter: { issue: $issue, updatedAt: { gt: $since } }'],
], 'TEAM_COMMENTS_SCOPED_SINCE_QUERY');

export async function fetchAllTeams(fetcher: LinearFetcher, apiKey: string): Promise<LinearTeam[]> {
  return pageAll<LinearTeam>(fetcher, apiKey, TEAMS_QUERY, {}, (d: { teams: { nodes: LinearTeam[]; pageInfo?: PageInfo } }) => d.teams, 'teams');
}

/**
 * Everything one team has, every connection paged to its end, plus Linear's own issue total. The total comes from a
 * SEPARATE count (`Team.issueCount`) so the comparison is between two independent answers, not the walk checking
 * itself. A mismatch throws: a copy that is short of Linear must never be reported as a success.
 */
export async function fetchTeamData(fetcher: LinearFetcher, apiKey: string, team: LinearTeam, opts: { since?: string; scopeCutoff?: string; allowShortRead?: boolean; recountOnMismatch?: boolean } = {}): Promise<LinearTeamComplete> {
  const id = team.id;
  const { since } = opts;
  // Ticket #1393 — a cutoff means the SCOPED import: the issues, their total and their comments are all read under the same filter, so the
  // completeness checks below (count against Linear's own, no comment on an unread issue) still compare like with like.
  const cutoff = opts.scopeCutoff;
  // #1027 — incremental: only issues and comments Linear changed after `since`. Labels, cycles, projects and states are
  // small and are always read whole. Nothing here can tell "complete" (no total to compare, a comment may sit on an
  // issue that did not change), so those two checks belong to the full read only.
  const [labels, cycles, projects, issues, count, states, linearComments, milestones] = await Promise.all([
    pageAll<LinearLabel>(fetcher, apiKey, TEAM_LABELS_QUERY, { id }, (d: { team: { labels: never } }) => d.team?.labels, `labels of ${team.key}`),
    pageAll<LinearTeamData['cycles']['nodes'][number]>(fetcher, apiKey, TEAM_CYCLES_QUERY, { id }, (d: { team: { cycles: never } }) => d.team?.cycles, `cycles of ${team.key}`),
    pageAll<LinearTeamData['projects']['nodes'][number]>(fetcher, apiKey, TEAM_PROJECTS_QUERY, { id }, (d: { team: { projects: never } }) => d.team?.projects, `projects of ${team.key}`),
    cutoff
      ? pageAll<LinearTeamData['issues']['nodes'][number]>(fetcher, apiKey, since ? TEAM_ISSUES_SCOPED_SINCE_QUERY : TEAM_ISSUES_SCOPED_QUERY, { id, filter: issueScopeFilter(cutoff, since) }, (d: { team: { issues: never } }) => d.team?.issues, `issues of ${team.key}`)
      : pageAll<LinearTeamData['issues']['nodes'][number]>(fetcher, apiKey, since ? TEAM_ISSUES_SINCE_QUERY : TEAM_ISSUES_QUERY, since ? { id, since } : { id }, (d: { team: { issues: never } }) => d.team?.issues, `issues of ${team.key}`),
    since
      ? Promise.resolve(undefined)
      : cutoff
        // The scope's OWN total is an id-only walk, a separate read from the one above (Team.issueCount takes no filter). No cap: this is the completeness check.
        ? countScopeIds(fetcher, apiKey, commentIssueFilter(id, cutoff), `the in-scope issues of ${team.key}`).then((r) => ({ team: { issueCount: r.count } }))
        : (fetcher(TEAM_ISSUE_COUNT_QUERY, { id }, apiKey) as Promise<{ team?: { issueCount?: number } }>),
    pageAll<LinearState>(fetcher, apiKey, TEAM_STATES_QUERY, { id }, (d: { team: { states: never } }) => d.team?.states, `workflow states of ${team.key}`),
    cutoff
      ? pageAll<LinearComment>(fetcher, apiKey, since ? TEAM_COMMENTS_SCOPED_SINCE_QUERY : TEAM_COMMENTS_SCOPED_QUERY, since ? { issue: commentIssueFilter(id, cutoff), since } : { issue: commentIssueFilter(id, cutoff) }, (d: { comments: never }) => d.comments, `comments of ${team.key}`)
      : pageAll<LinearComment>(fetcher, apiKey, since ? TEAM_COMMENTS_SINCE_QUERY : TEAM_COMMENTS_QUERY, since ? { id, since } : { id }, (d: { comments: never }) => d.comments, `comments of ${team.key}`),
    // Ticket #1364 — milestones are small and always read whole (an incremental run included), like projects.
    fetchTeamMilestones(fetcher, apiKey, team),
  ]);
  states.sort((a, b) => a.position - b.position);
  // #904: a status the team's own state list does not contain cannot be given an option, so the copy would have to
  // guess. It fails the read instead, before anything is written.
  const known = new Set(states.map((st) => st.name));
  const stray = [...new Set(issues.map((i) => i.state.name).filter((n) => !known.has(n)))];
  if (stray.length > 0) {
    throw new UnprocessableEntityException(`Linear team ${team.key} has issues in status ${stray.map((n) => `"${n}"`).join(', ')} which is not in its workflow states — refusing to map them by guesswork`);
  }
  let total: number | null = null;
  let short: { total: number; fetched: number } | undefined;
  if (!since) {
    total = count?.team?.issueCount ?? null;
    if (typeof total !== 'number') {
      throw new UnprocessableEntityException(`Linear did not report an issue total for ${team.key} — cannot verify the copy is complete`);
    }
    // Ticket #1424 - Linear's total is asked for at the START of the read, in parallel with the walk, and a real team's walk takes minutes (a
    // 5,000 issue team is read at Linear's rate limit, over ten minutes): an issue made or archived meanwhile makes the two disagree though
    // nothing is wrong with the read. The cutover's read (and only it) asks again once the walk is over; a walk that agrees with the total
    // as it stands NOW is complete as of now, which is the same check taken at the other end.
    if (total !== issues.length && opts.recountOnMismatch) {
      const again = cutoff
        ? await countScopeIds(fetcher, apiKey, commentIssueFilter(id, cutoff), `the in-scope issues of ${team.key}`).then((r) => r.count)
        : ((await fetcher(TEAM_ISSUE_COUNT_QUERY, { id }, apiKey)) as { team?: { issueCount?: number } }).team?.issueCount;
      if (again === issues.length) total = again;
    }
    // Ticket #1424 - the cutover's final read asks to KEEP a read that came back short (fewer issues than Linear's own total): the issues it
    // did read are real, and throwing them away left records stale in StoryOS while the cutover was refused anyway. The caller writes them,
    // decides nothing about what is "absent" from the read (it cannot know), and then refuses. A read with MORE than the total stays an error.
    if (total !== issues.length && opts.allowShortRead && issues.length < total) {
      short = { total, fetched: issues.length };
    } else if (total !== issues.length) {
      throw new UnprocessableEntityException(
        `Linear team ${team.key} has ${total} issues but ${issues.length} were fetched — nothing was written. Re-run; if it persists, the team may include archived issues.`,
      );
    }
  }
  // #903: a comment on an issue we did not read cannot be placed, and dropping it would be a silent loss. (An incremental
  // read may legitimately return a comment on an unchanged issue; the caller places those through the mirror, and fails if it cannot.)
  const issueIds = new Set(issues.map((i) => i.id));
  // A short read (ticket #1424) has no comment on an issue it did not read to place: those are left out here, and the caller refuses the cutover anyway.
  const orphans = since || short ? [] : linearComments.filter((c) => !c.issue || !issueIds.has(c.issue.id));
  const placedComments = short ? linearComments.filter((c) => c.issue && issueIds.has(c.issue.id)) : linearComments;
  if (orphans.length > 0) {
    throw new UnprocessableEntityException(`Linear team ${team.key} has ${orphans.length} comments on issues that were not read — refusing to copy without them`);
  }
  for (const issue of issues) {
    const l = issue.labels as { nodes: LinearLabel[]; pageInfo?: PageInfo };
    if (!l.pageInfo || l.pageInfo.hasNextPage) {
      throw new UnprocessableEntityException(`Linear issue ${issue.identifier} has more than ${ISSUE_LABELS_CAP} labels (or its label list is incomplete) — refusing to import it without them`);
    }
  }
  return { labels: { nodes: labels }, cycles: { nodes: cycles }, projects: { nodes: projects }, issues: { nodes: issues }, states: { nodes: states }, comments: { nodes: placedComments }, issueTotal: total, milestones, ...(short ? { short } : {}) };
}

/**
 * Ticket #1367 — issue history is its OWN stream, not nested in the issue query: history is a connection inside a connection, and
 * nesting it under 50 issues x 50 labels is exactly the query-complexity multiplier the comments stream was made separate to avoid.
 * Smaller issue pages, a first page of history per issue, and a follow-up query only for an issue whose history is longer.
 * (Shape follows Linear's documented `IssueHistory`: actor, fromState, toState, createdAt. The live complexity cost is what the
 * probe script measures before the first real import.)
 */
export const HISTORY_ISSUE_PAGE_SIZE = 25;
export const ISSUE_HISTORY_FIRST_PAGE = 50;
const HISTORY_NODE = 'id createdAt actor { id name email } fromState { name } toState { name }';
export const TEAM_ISSUE_HISTORY_QUERY = `query TeamIssueHistory($id: String!, $after: String) {
  team(id: $id) {
    issues(first: ${HISTORY_ISSUE_PAGE_SIZE}, after: $after) {
      nodes { id history(first: ${ISSUE_HISTORY_FIRST_PAGE}) { nodes { ${HISTORY_NODE} } ${PAGE_INFO} } }
      ${PAGE_INFO}
    }
  }
}`;
export const TEAM_ISSUE_HISTORY_SINCE_QUERY = TEAM_ISSUE_HISTORY_QUERY
  .replace('query TeamIssueHistory($id: String!, $after: String)', 'query TeamIssueHistorySince($id: String!, $after: String, $since: DateTimeOrDuration!)')
  .replace(`issues(first: ${HISTORY_ISSUE_PAGE_SIZE}, after: $after)`, `issues(first: ${HISTORY_ISSUE_PAGE_SIZE}, after: $after, filter: { updatedAt: { gt: $since } })`);
if (!TEAM_ISSUE_HISTORY_SINCE_QUERY.includes('TeamIssueHistorySince') || !TEAM_ISSUE_HISTORY_SINCE_QUERY.includes('updatedAt')) {
  throw new Error('TEAM_ISSUE_HISTORY_SINCE_QUERY no longer derives from TEAM_ISSUE_HISTORY_QUERY');
}
/** Ticket #1393 — the same stream for an explicit list of issues (`id: { in: $ids }`): exactly the issues the import read, not whatever a filter matches a moment later. */
export const TEAM_ISSUE_HISTORY_BY_IDS_QUERY = deriveQuery(TEAM_ISSUE_HISTORY_QUERY, [
  ['query TeamIssueHistory($id: String!, $after: String)', 'query TeamIssueHistory($id: String!, $after: String, $ids: [ID!]!)'],
  [`issues(first: ${HISTORY_ISSUE_PAGE_SIZE}, after: $after)`, `issues(first: ${HISTORY_ISSUE_PAGE_SIZE}, after: $after, filter: { id: { in: $ids } })`],
], 'TEAM_ISSUE_HISTORY_BY_IDS_QUERY');
export const ISSUE_HISTORY_MORE_QUERY = `query IssueHistoryMore($id: String!, $after: String) { issue(id: $id) { history(first: 100, after: $after) { nodes { ${HISTORY_NODE} } ${PAGE_INFO} } } }`;

/**
 * Every state change of the team's issues (or of those changed since `since`), by issue id. An issue whose history is longer than the
 * first page is followed to its end with its own query: truncating it would leave a timeline that looks complete and is not.
 */
export async function fetchTeamIssueHistory(
  fetcher: LinearFetcher,
  apiKey: string,
  team: LinearTeam,
  opts: { since?: string; ids?: string[] } = {},
): Promise<Map<string, LinearHistoryEntry[]>> {
  const out = new Map<string, LinearHistoryEntry[]>();
  type Page = { id: string; history: { nodes: LinearHistoryEntry[]; pageInfo?: PageInfo } };
  // Ticket #1393 — with an explicit id list (a scoped import) only those issues are asked about, in chunks; an empty list asks nothing.
  const issues: Page[] = [];
  if (opts.ids) {
    for (const ids of chunked(opts.ids, IDS_CHUNK)) {
      issues.push(...(await pageAll<Page>(fetcher, apiKey, TEAM_ISSUE_HISTORY_BY_IDS_QUERY, { id: team.id, ids }, (d: { team: { issues: never } }) => d.team?.issues, `issue history of ${team.key}`)));
    }
  } else {
    issues.push(...(await pageAll<Page>(
      fetcher, apiKey, opts.since ? TEAM_ISSUE_HISTORY_SINCE_QUERY : TEAM_ISSUE_HISTORY_QUERY, opts.since ? { id: team.id, since: opts.since } : { id: team.id },
      (d: { team: { issues: never } }) => d.team?.issues, `issue history of ${team.key}`,
    )));
  }
  for (const issue of issues) {
    const entries = [...issue.history.nodes];
    let more = issue.history.pageInfo;
    while (more?.hasNextPage && more.endCursor) {
      const next = (await fetcher(ISSUE_HISTORY_MORE_QUERY, { id: issue.id, after: more.endCursor }, apiKey)) as { issue?: { history?: { nodes: LinearHistoryEntry[]; pageInfo?: PageInfo } } };
      const page = next.issue?.history;
      if (!page) throw new UnprocessableEntityException(`Linear returned no history page for an issue of ${team.key} — refusing to import a timeline that may be short`);
      entries.push(...page.nodes);
      more = page.pageInfo;
    }
    out.set(issue.id, entries);
  }
  return out;
}

/** A team's members (for a private team's grants), paged to the end. */
export async function fetchTeamMembers(fetcher: LinearFetcher, apiKey: string, team: LinearTeam): Promise<Array<LinearPerson & { active?: boolean }>> {
  return pageAll<LinearPerson & { active?: boolean }>(fetcher, apiKey, TEAM_MEMBERS_QUERY, { id: team.id }, (d: { team: { members: never } }) => d.team?.members, `members of ${team.key}`);
}

/** Per team and per Linear project: how many issues a sync will copy (#902 AC3). `project: null` = no project. */
export function issueCountsByProject(data: LinearTeamData): Array<{ project_id: string | null; name: string; issues: number }> {
  const names = new Map(data.projects.nodes.map((p) => [p.id, p.name]));
  const counts = new Map<string | null, number>();
  for (const issue of data.issues.nodes) {
    const key = issue.project?.id ?? null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([project_id, issues]) => ({ project_id, name: project_id ? (names.get(project_id) ?? project_id) : '(no project)', issues }))
    .sort((a, b) => b.issues - a.issues);
}

/** Per team and per Linear status, in Linear's order (zero-count statuses included): the preview a person checks against Linear. */
export function issueCountsByStatus(data: LinearTeamComplete): Array<{ status: string; type: string; issues: number }> {
  const counts = new Map<string, number>();
  for (const issue of data.issues.nodes) counts.set(issue.state.name, (counts.get(issue.state.name) ?? 0) + 1);
  return data.states.nodes.map((st) => ({ status: st.name, type: st.type, issues: counts.get(st.name) ?? 0 }));
}

/** #904: State options are the team's real workflow states, by name; this only colours them. */
/** Option colour by Linear state TYPE — cosmetic only; the option's NAME is the team's own status name (#904). */
const STATE_COLOR: Record<string, string> = {
  triage: 'gold',
  backlog: 'gray',
  unstarted: 'blue',
  started: 'green',
  completed: 'brown',
  canceled: 'red',
};
const stateColor = (type: string) => STATE_COLOR[type] ?? 'gray';
/** #1014 — the category Linear's own state type says: the import SETS it, it never guesses from the name. Undefined for a type we do not know. */
const stateCategory = (type: string): StateCategory | undefined => linearStateCategory(type) ?? undefined;

/** #957 — Linear's fixed project states (`Project.state`), as Linear names them, in lifecycle order. */
const PROJECT_STATES = ['backlog', 'planned', 'started', 'paused', 'completed', 'canceled'] as const;
/** #1014 — Linear's project states as categories: planned is not begun, and a paused project is one that was started and has not finished. */
const PROJECT_STATE_CATEGORY: Record<(typeof PROJECT_STATES)[number], StateCategory> = {
  backlog: 'backlog', planned: 'unstarted', started: 'started', paused: 'started', completed: 'completed', canceled: 'canceled',
};
/** #1113 — Linear's own palette for these states (in progress yellow, paused orange, completed green), so an imported Projects list reads like Linear's; was green / gold / brown. */
const PROJECT_STATE_COLOR: Record<(typeof PROJECT_STATES)[number], string> = {
  backlog: 'gray', planned: 'blue', started: 'gold', paused: 'orange', completed: 'green', canceled: 'red',
};
/** #1113 — the option's label is the name Linear SHOWS for the state ('started' reads "In Progress"), so a grouped list reads like Linear's. Lookups accept the raw name too, for databases imported before this. */
const PROJECT_STATE_LABEL: Record<(typeof PROJECT_STATES)[number], string> = {
  backlog: 'Backlog', planned: 'Planned', started: 'In Progress', paused: 'Paused', completed: 'Completed', canceled: 'Canceled',
};
const projectStateLabel = (state: string): string => PROJECT_STATE_LABEL[state as keyof typeof PROJECT_STATE_LABEL] ?? state;

/**
 * #904 — the option whose name IS the Linear status. There is no type fallback and no 'Backlog' default: an issue whose
 * status has no option is an error (fetchTeamData already refuses a status outside the team's workflow states, and the
 * options are built from those states), never a silent "Done".
 */
function statusOptionId(options: Map<string, string>, status: string): string {
  const id = pickOption(options, status);
  if (!id) throw new UnprocessableEntityException(`No State option for Linear status "${status}" — refusing to map it by guesswork`);
  return id;
}

/** The `linear_status` an issue carries once Linear stops returning it (#906). */
const LEFT_SCOPE_PREFIX = 'Left Linear scope (archived, deleted or moved)';

const PRIORITY_MAP: Record<number, string> = { 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' };

/**
 * Resolve a select option id from a label→id map, trying each candidate in
 * order, case-insensitively (#68). Now the framework's shared `pickOption`
 * (migration-framework/select-options.ts, imported above) — re-exported here
 * so existing importers of this module keep working unchanged.
 */
export { pickOption };

/**
 * Linear importer (MN-066): leave Linear, keep your data. One-shot GraphQL
 * import — each team becomes a dev-project-shaped space (Issues + Projects +
 * Sprints from cycles), idempotent by Linear ID so re-imports update instead
 * of duplicating. Assignee names land in a text field (users must exist
 * first); parent/sub-issue, cycle and project links are preserved.
 */
@Injectable()
export class LinearService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LinearService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Swappable in tests. */
  fetcher: LinearFetcher = defaultFetcher;
  /** Swappable in tests (ticket #1392): the clock, the sleep and the jitter behind the rate-limit wait, so a test never really waits. */
  clock: () => number = () => Date.now();
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = abortableSleep;
  random: () => number = Math.random;
  /** Ticket #1392 — a run's own pace, held under Linear's published API-key limit (2,500 an hour is about 41 a minute) with headroom. */
  requestsPerMinute = env().NODE_ENV === 'test' ? 0 : DEFAULT_REQUESTS_PER_MINUTE; // 0 = unpaced: the suites run every import against fakes in real time
  private readonly shutdown = new AbortController();
  /** Swappable in tests (ticket #1396): how often a running sync refreshes its lock. */
  heartbeatMs = RUN_HEARTBEAT_MS;
  /** Ticket #1478 (part 2) - the most Linear-hosted images one import run fetches into StoryOS; past it they stay as Linear links, reported as `not_attempted`. Swappable in tests. */
  imageCopyCap = IMPORT_IMAGE_CAP;
  /** Ticket #1396 - the manual run most recently started, by workspace. A run outlives the request that started it, so this is how a test (and a caller that wants the outcome) waits for it. */
  private readonly background = new Map<string, Promise<unknown>>();
  /** Ticket #1424 - the cutover job most recently started, by workspace and team. Same reason as `background`. */
  private readonly cutovers = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly spaces: SpacesService,
    private readonly databasesService: DatabasesService,
    private readonly fields: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly relationsService: RelationsService,
    private readonly documentsService: DocumentsService,
    private readonly externalIdUpsert: ExternalIdUpsertService,
    private readonly relationLinker: RelationLinkerService,
    private readonly commentsService: CommentsService,
    private readonly notifications: NotificationsService,
    private readonly access: AccessService,
    private readonly importHistory: ImportHistoryService,
    private readonly attachmentsAndDocuments: LinearAttachmentsService,
    private readonly imageCopy: LinearImageCopyService,
  ) {}

  onModuleInit() {
    if (env().NODE_ENV !== 'test') this.timer = setInterval(() => void this.tick(), 60_000);
  }

  onModuleDestroy() {
    this.shutdown.abort(); // a run waiting on Linear's rate limit stops waiting when the process is going away
    if (this.timer) clearInterval(this.timer);
  }

  /** Everything already mirrored in an Issues database, by Linear id (paged read; ids and the three bookkeeping fields). */
  private async loadMirror(issuesDbId: string, actorId: string) {
    const out = new Map<string, { id: string; number: number; identifier: string | null; linearDescription: string | null; linearStatus: string | null }>();
    // Ticket #1479 — in a prefixed database `query()` PROJECTS the `identifier` column as the built-in prefix-number, so reading it there
    // compares a record's number with itself. The alignment check (ticket #1367) needs what Linear's import STORED, so it is read from
    // the stored values directly.
    const identifierDef = (await this.recordsService.fieldDefs(issuesDbId)).find((d) => d.api_name === 'identifier' && d.type === 'text');
    let cursor: string | undefined;
    for (;;) {
      const page = await this.recordsService.query(
        issuesDbId,
        { filter: { field: 'linear_id', op: 'not_empty' }, sorts: [], limit: 200, cursor } as never,
        actorId,
      );
      const rows = page.data as Array<{ id: string; number: number; values: Record<string, unknown> }>;
      const storedIdentifier = new Map<string, string>();
      if (identifierDef && rows.length > 0) {
        const stored = await this.db
          .select({ id: recordsTable.id, text: sql<string | null>`${recordsTable.values}->>${identifierDef.id}` })
          .from(recordsTable)
          .where(inArray(recordsTable.id, rows.map((r) => r.id)));
        for (const row of stored) if (typeof row.text === 'string') storedIdentifier.set(row.id, row.text);
      }
      for (const r of rows) {
        const linearId = r.values['linear_id'];
        if (typeof linearId !== 'string') continue;
        const d = r.values['linear_description'];
        const st = r.values['linear_status'];
        const ident = storedIdentifier.get(r.id);
        out.set(linearId, { id: r.id, number: r.number, identifier: ident ?? null, linearDescription: typeof d === 'string' ? d : null, linearStatus: typeof st === 'string' ? st : null });
      }
      if (!page.next_cursor) return out;
      cursor = page.next_cursor;
    }
  }

  /**
   * #906 — the description bookkeeping for one issue. The StoryOS description is NEVER written here (importDescription
   * only fills a blank one, and an agent may have built on the rest); this only decides what to store beside it:
   *  - new record, or a still-blank description: record the Linear text, no drift;
   *  - a description exists but we never recorded what Linear said (an import from before this field): record it as the
   *    baseline, no drift (we cannot tell what changed, and flagging every edited description would drown the real ones);
   *  - Linear's text differs from the text we recorded: store the new text and SET `description_drift`;
   *  - same text: nothing (so a person clearing the flag is not undone).
   */
  private async descriptionValues(prior: { id: string; linearDescription: string | null } | undefined, linearText: string): Promise<Record<string, unknown>> {
    if (!prior) return { linear_description: linearText, description_drift: false };
    const blank = (await this.documentsService.get(prior.id)).version === 0;
    if (blank) return { linear_description: linearText, description_drift: false };
    if (prior.linearDescription === null) return { linear_description: linearText };
    if (prior.linearDescription !== linearText) return { linear_description: linearText, description_drift: true };
    return {};
  }

  /**
   * Write a Linear body as the record's description — but only when the record
   * has no document yet (version 0), so a re-import fills blanks without ever
   * clobbering a description edited in StoryOS. Empty bodies write nothing.
   */
  private async importDescription(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    markdown: string | null | undefined,
    actorId: string,
    images?: ImportImages,
  ) {
    if (!markdown || !markdown.trim()) return;
    const current = await this.documentsService.get(recordId);
    if (current.version !== 0) return; // already has a description — leave it alone (and so no image of it is fetched again)
    // Ticket #1478 (part 2): Linear-hosted images are copied into StoryOS only now, for a description that is about to be written.
    const blocks = images ? await images.blocks(markdown, { databaseId, recordId, kind: 'description' }) : markdownToBlocks(markdown);
    if (blocks.length === 0) return;
    await this.documentsService
      .put(workspaceId, databaseId, recordId, blocks, 0, actorId)
      .catch(() => undefined);
  }

  async readLinearSettings(workspaceId: string) {
    return this.readLinear(workspaceId);
  }

  private async readLinear(workspaceId: string): Promise<LinearSettings> {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const linear = (((ws?.settings ?? {}) as Record<string, unknown>).linear as LinearSettings | undefined) ?? {};
    return openFields(linear, SEALED_SETTING_FIELDS.linear);
  }

  private async writeLinear(workspaceId: string, linear: LinearSettings) {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const settings = (ws?.settings ?? {}) as Record<string, unknown>;
    await this.db.update(workspaces).set({ settings: { ...settings, linear: sealFields(linear, SEALED_SETTING_FIELDS.linear) } }).where(eq(workspaces.id, workspaceId));
  }

  /** What an admin sees (never the key): config, the schedule, and how the mirror is doing right now (#906). */
  private present(
    linear: LinearSettings,
    now = new Date(),
    pushes: { pending: number; failed: number; last_error: string | null } = { pending: 0, failed: 0, last_error: null },
    statusOutbox: { counts: Awaited<ReturnType<typeof statusPushCounts>>; failures: Awaited<ReturnType<typeof statusPushFailures>> } | null = null,
  ) {
    const auto = linear.auto_sync;
    const interval = auto?.interval_minutes ?? DEFAULT_SYNC_INTERVAL_MINUTES;
    const status = linear.sync_status ?? {};
    const enabled = Boolean(auto?.enabled);
    // A mirror is STALE when it is meant to be refreshing and has not succeeded in 2 intervals. A mirror that has never
    // succeeded counts from when auto-sync was switched on, so "enabled and never worked" cannot look healthy.
    const since = status.last_success_at ?? auto?.enabled_at;
    const stale = enabled && (!since || now.getTime() - new Date(since).getTime() > 2 * interval * 60_000);
    const lastAttempt = status.last_attempt_at ?? auto?.enabled_at;
    return {
      team_keys: linear.team_keys ?? [],
      has_key: Boolean(linear.api_key),
      allow_private_teams: Boolean(linear.allow_private_teams),
      /** Ticket #1393 - the scope and history the next import (and the scheduled mirror) uses; `chosen` is false until an admin has picked, and then they are the defaults (or, for a workspace imported before the choice existed, what it has always got). */
      import_options: { ...this.baselineImportOptions(linear, linear.sync_status), chosen: Boolean(linear.import_options) },
      team_spaces: linear.team_spaces ?? {},
      team_ownership: Object.fromEntries((linear.team_keys ?? []).concat(Object.keys(linear.team_ownership ?? {})).map((k) => [k, teamOwnership(linear, k).owner])),
      auto_sync: { enabled, interval_minutes: interval },
      write_back: { enabled: Boolean(linear.write_back?.enabled), require_approval_for_agent_comments: Boolean(linear.write_back?.require_approval_for_agent_comments), ...pushes },
      /** Ticket #1390 — status write-back per team: the switch, what is waiting, and what needs a person (dead letters, statuses Linear has no state for). */
      status_write_back: {
        teams: Object.fromEntries(
          (linear.team_keys ?? []).concat(Object.keys(linear.status_write_back ?? {})).map((k) => [k, { enabled: statusWriteBack(linear, k).allowed, ...(statusOutbox?.counts.by_team[k] ?? { pending: 0, failed: 0, unmapped: 0, last_error: null }) }]),
        ),
        ...(statusOutbox?.counts.total ?? { pending: 0, failed: 0, unmapped: 0, last_error: null }),
        failures: statusOutbox?.failures ?? [],
      },
      sync: {
        last_success_at: status.last_success_at ?? null,
        last_attempt_at: status.last_attempt_at ?? null,
        last_error: status.last_error ?? null,
        last_error_at: status.last_error_at ?? null,
        consecutive_failures: status.consecutive_failures ?? 0,
        stale,
        next_due_at: enabled ? new Date((lastAttempt ? new Date(lastAttempt).getTime() : now.getTime()) + interval * 60_000).toISOString() : null,
        last_run: status.last_run ?? null,
        /** Ticket #1478 (part 2) - the last import that met Linear-hosted images: `copied`, `already_done`, `failed`, `not_attempted`, and `failures` (each image still pointing at Linear: its address without the query, why, and which record). Null until one did. */
        images: status.images ?? null,
        /** Ticket #1392 — non-null only while the run waits for Linear's rate limit: when it resumes, and what Linear's code was. */
        waiting: status.waiting ?? null,
        /** Ticket #1392 — non-null when the last run stopped on a rate limit; `until` is when Linear says it comes back. Cleared by the next success. */
        paused: status.paused ?? null,
        /** Ticket #1392 — an unfinished import: the teams already imported (they are not read again) out of those chosen. Null once an import completes. */
        progress: status.resume ? { started_at: status.resume.started_at, teams_done: status.resume.teams.filter((k) => status.resume!.completed[k]), teams_total: status.resume.teams } : null,
        running: Boolean(status.running_since && now.getTime() - new Date(lockAliveAt(status)!).getTime() < RUN_LOCK_TIMEOUT_MINUTES * 60_000),
        /** Ticket #1396 - when the run that is going now took the lock (null when none is): the page says "since", and it is what a started run's `started_at` echoes. */
        running_since: status.running_since && now.getTime() - new Date(lockAliveAt(status)!).getTime() < RUN_LOCK_TIMEOUT_MINUTES * 60_000 ? status.running_since : null,
      },
    };
  }

  async saveConfig(
    workspaceId: string,
    config: {
      api_key?: string; team_keys?: string[]; auto_sync?: { enabled?: boolean; interval_minutes?: number }; write_back?: { enabled?: boolean; require_approval_for_agent_comments?: boolean };
      allow_private_teams?: boolean; team_spaces?: Record<string, { space_id?: string; space_name?: string }>;
      import_options?: LinearImportOptions;
    },
    actorId?: string,
  ) {
    const existing = await this.readLinear(workspaceId);
    const linear: LinearSettings = {
      ...existing,
      api_key: config.api_key !== undefined ? config.api_key : existing.api_key,
      team_keys: config.team_keys !== undefined ? config.team_keys : (existing.team_keys ?? []),
    };
    if (config.allow_private_teams !== undefined) linear.allow_private_teams = config.allow_private_teams;
    // Ticket #1393 - the scope / history choice, saved without running an import (a field left out keeps what the workspace had).
    if (config.import_options !== undefined) {
      linear.import_options = { ...resolveLinearImportOptions(config.import_options, this.baselineImportOptions(existing, existing.sync_status)), set_at: new Date(this.clock()).toISOString(), ...(actorId ? { set_by: actorId } : {}) };
    }
    if (config.team_spaces !== undefined) {
      // A space id is only ever one of THIS workspace's live spaces that can hold databases: a pasted id from elsewhere must not point the sync there.
      for (const [key, target] of Object.entries(config.team_spaces)) {
        if (!target.space_id) continue;
        const space = await this.db.query.spaces.findFirst({ where: and(eq(spacesTable.id, target.space_id), eq(spacesTable.workspaceId, workspaceId), isNull(spacesTable.deletedAt)) });
        if (!space || !spaceCanHoldDatabases(space)) throw new UnprocessableEntityException(`team_spaces.${key}.space_id is not a space of this workspace that can hold databases`);
      }
      linear.team_spaces = config.team_spaces;
    }
    if (config.auto_sync) {
      const was = existing.auto_sync;
      const enabled = config.auto_sync.enabled ?? was?.enabled ?? false;
      linear.auto_sync = {
        enabled,
        interval_minutes: config.auto_sync.interval_minutes ?? was?.interval_minutes ?? DEFAULT_SYNC_INTERVAL_MINUTES,
        // Whoever switches it on owns what the schedule writes (the same rule as the GitHub webhook actor).
        actor_id: enabled && !was?.enabled ? (actorId ?? was?.actor_id) : was?.actor_id,
        enabled_at: enabled && !was?.enabled ? new Date().toISOString() : was?.enabled_at,
      };
    }
    if (config.write_back?.enabled !== undefined) {
      const was = existing.write_back?.enabled ?? false;
      linear.write_back = {
        ...existing.write_back,
        enabled: config.write_back.enabled,
        // Only comments written AFTER this moment are ever pushed: switching it on never replays history.
        enabled_at: config.write_back.enabled && !was ? new Date().toISOString() : existing.write_back?.enabled_at,
      };
    }
    // #1179 — hold a comment an AGENT wrote for a person's approval before it goes to Linear. Off by default (the destination is the
    // admin's own Linear, so an agent's comment goes as configured and is logged with the agent); independent of `enabled`.
    if (config.write_back?.require_approval_for_agent_comments !== undefined) {
      linear.write_back = {
        enabled: linear.write_back?.enabled ?? false,
        ...linear.write_back,
        require_approval_for_agent_comments: config.write_back.require_approval_for_agent_comments,
      };
    }
    await this.writeLinear(workspaceId, linear);
    return this.present(linear, new Date(), await this.pushCounts(workspaceId), await this.statusOutbox(workspaceId));
  }

  async getConfig(workspaceId: string) {
    return this.present(await this.readLinear(workspaceId), new Date(), await this.pushCounts(workspaceId), await this.statusOutbox(workspaceId));
  }

  /** Ticket #1390 — the status outbox as an admin sees it: counts per team and the rows that need a person. */
  private async statusOutbox(workspaceId: string) {
    return { counts: await statusPushCounts(this.db, workspaceId), failures: await statusPushFailures(this.db, workspaceId) };
  }

  /** How the comment push is doing, for the config response: what is waiting, what gave up, and the latest error. */
  private async pushCounts(workspaceId: string) {
    const rows = await this.db
      .select({ status: linearCommentPushes.status, n: sql<number>`count(*)::int`, lastError: sql<string | null>`max(${linearCommentPushes.lastError})` })
      .from(linearCommentPushes)
      .where(eq(linearCommentPushes.workspaceId, workspaceId))
      .groupBy(linearCommentPushes.status);
    const by = new Map(rows.map((r) => [r.status, r]));
    return {
      pending: (by.get('pending')?.n ?? 0) + (by.get('sending')?.n ?? 0),
      failed: by.get('failed')?.n ?? 0,
      last_error: by.get('failed')?.lastError ?? by.get('pending')?.lastError ?? null,
    };
  }

  /** MN-249: clear the stored API key + team-key filter — back to not-connected. */
  async disconnect(workspaceId: string) {
    await this.writeLinear(workspaceId, {});
    return { team_keys: [], has_key: false };
  }

  /** The stored key, for the server-side write-back only. Never returned by any endpoint or tool. */
  async apiKeyFor(workspaceId: string): Promise<string> {
    return this.apiKey(workspaceId);
  }

  private async apiKey(workspaceId: string): Promise<string> {
    const key = (await this.readLinear(workspaceId)).api_key;
    if (!key) throw new UnprocessableEntityException('Configure a Linear API key first');
    return key;
  }

  /** Create the Labels database + a many-to-many Issues↔Labels relation. Returns both. */
  private async createLabelsPack(membership: Membership, spaceId: string, issuesDbId: string) {
    const labelsDb = await this.databasesService.create(membership, { space_id: spaceId, name: 'Labels', icon: 'set:tag' });
    for (const f of [
      { display_name: 'Color', type: 'text' as const, config: {} },
      { display_name: 'Linear ID', type: 'text' as const, config: {} },
    ]) await this.fields.create(labelsDb.id, f);
    const rel = await this.relationsService.create(membership, {
      database_a_id: issuesDbId, database_b_id: labelsDb.id,
      cardinality: 'many_to_many', field_a_name: 'Labels', field_b_name: 'Issues',
    });
    return { labelsDb, labelsFieldId: (rel as { field_a: { id: string } }).field_a.id };
  }

  /** The Issues-side field of the Issues↔Labels relation (for re-imports). */
  private async findLabelsFieldId(issuesDbId: string, labelsDbId: string): Promise<string | undefined> {
    const rels = await this.db.query.relations.findMany({
      where: or(eq(relationsTable.databaseAId, issuesDbId), eq(relationsTable.databaseBId, issuesDbId)),
    });
    const rel = rels.find(
      (r) =>
        (r.databaseAId === issuesDbId && r.databaseBId === labelsDbId) ||
        (r.databaseBId === issuesDbId && r.databaseAId === labelsDbId),
    );
    if (!rel) return undefined;
    return rel.databaseAId === issuesDbId ? rel.fieldAId : rel.fieldBId;
  }

  /**
   * #904 — bring an EXISTING Issues database in line with the team's workflow states: add every status that has no
   * option (matched by name, case-insensitively), put Linear's statuses first in Linear's order (an old fixed-list
   * option such as "To Do" stays, after them, because issues may still point at it until they are re-synced), and add
   * the `Linear Status` text field if the earlier import predates it. Never deletes an option.
   */
  private async syncStatusOptions(issuesDbId: string, states: LinearState[]) {
    const stateField = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, issuesDbId), eq(fieldsTable.apiName, 'state'), isNull(fieldsTable.deletedAt)),
    });
    if (stateField) {
      const options = await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, stateField.id) });
      const byLabel = new Map(options.map((o) => [o.label.toLowerCase(), o]));
      for (const st of states) {
        const known = byLabel.get(st.name.toLowerCase());
        if (!known) {
          byLabel.set(st.name.toLowerCase(), await this.fields.addOption(issuesDbId, stateField.id, { label: st.name, color: stateColor(st.type), category: stateCategory(st.type) }));
        } else if (stateCategory(st.type) && known.category !== stateCategory(st.type)) {
          // #1014 — an earlier import has the option but no category: the team's state type says what it is, so say it (never the reverse).
          await this.fields.updateOption(issuesDbId, stateField.id, known.id, { category: stateCategory(st.type) });
        }
      }
      const inLinearOrder = new Set(states.map((st) => st.name.toLowerCase()));
      const leftovers = options.filter((o) => !inLinearOrder.has(o.label.toLowerCase()));
      const ordered = [...states.map((st) => byLabel.get(st.name.toLowerCase())!), ...leftovers];
      for (const [position, option] of ordered.entries()) {
        if (option.position !== position) await this.fields.updateOption(issuesDbId, stateField.id, option.id, { position });
      }
    }
    // The mirror's own bookkeeping fields (#904 Linear Status; #906 description drift). An earlier import lacks them.
    for (const f of [
      { apiName: 'linear_status', display_name: 'Linear Status', type: 'text' as const },
      { apiName: 'linear_description', display_name: 'Linear Description', type: 'text' as const },
      { apiName: 'description_drift', display_name: 'Description Drift', type: 'checkbox' as const },
    ]) {
      const has = await this.db.query.fields.findFirst({
        where: and(eq(fieldsTable.databaseId, issuesDbId), eq(fieldsTable.apiName, f.apiName), isNull(fieldsTable.deletedAt)),
      });
      if (!has) await this.fields.create(issuesDbId, { display_name: f.display_name, type: f.type, config: f.apiName === 'linear_description' ? { entity_hidden: true } : {} });
    }
    return this.hideMachineDescription(issuesDbId);
  }

  /**
   * #955 — `linear_description` is the importer's copy of Linear's text, kept so the next sync can tell whether the body
   * drifted (#906). Shown beside the editable description it reads as the same text twice, so it is hidden on the record
   * page (still readable over the API, MCP and table views). Applied to an existing database ONCE: only when nobody has
   * decided yet (`entity_hidden` absent), so a person who shows it again is not overruled by the next sync.
   * Returns whether this call changed anything.
   */
  private async hideMachineDescription(issuesDbId: string): Promise<boolean> {
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, issuesDbId), eq(fieldsTable.apiName, 'linear_description'), isNull(fieldsTable.deletedAt)),
    });
    const config = (field?.config ?? {}) as Record<string, unknown>;
    if (!field || config['entity_hidden'] !== undefined) return false;
    await this.fields.update(issuesDbId, field.id, { config: { ...config, entity_hidden: true } });
    return true;
  }

  /** One space per team, holding Issues + Projects + Sprints + Labels. Idempotent by space name. */
  private async ensureTeamPack(membership: Membership, team: LinearTeam, states: LinearState[], warnings: string[], settings: LinearSettings = {}) {
    const mapped = settings.team_spaces?.[team.key];
    // Ticket #1367 — the name a NEW space gets is the admin's override, else the default; the space is FOUND by the stored id first
    // (a display name is not an identity), and only then by the default name, which is how every mirror made so far is found.
    const spaceName = mapped?.space_name ?? `${team.name} (Linear)`;
    const lookupName = `${team.name} (Linear)`;
    // #959 — LIVE rows only. A trashed mirror (someone deleted the space to re-import fresh) kept being found by name, and its
    // databases' fields are gone, so every sync died on `unknown field "linear_id"`. Newest first: when a restore leaves two
    // live spaces with this name, the sync imports into the newest and says so (see `warnings`).
    const liveSpaces = (
      await this.db.query.spaces.findMany({
        where: and(eq(spacesTable.workspaceId, membership.workspaceId), isNull(spacesTable.deletedAt)),
      })
    )
      // Ticket #1173: a personal space (documents and views only) is never the team's mirror home, whatever it is named.
      .filter((s) => (s.name === spaceName || s.name === lookupName) && spaceCanHoldDatabases(s))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    // Ticket #1367 — the stored id wins over any name; it is only trusted while it is still one of THIS workspace's live spaces.
    const byId = mapped?.space_id
      ? await this.db.query.spaces.findFirst({ where: and(eq(spacesTable.id, mapped.space_id), eq(spacesTable.workspaceId, membership.workspaceId), isNull(spacesTable.deletedAt)) })
      : undefined;
    let space = byId && spaceCanHoldDatabases(byId) ? byId : liveSpaces[0];
    if (liveSpaces.length > 1) {
      warnings.push(
        `team ${team.key}: ${liveSpaces.length} live spaces are named "${spaceName}"; importing into ${space === liveSpaces[0] ? 'the newest' : 'the one this team is mapped to'} (${space!.id}). Delete or rename the others to stop seeing this.`,
      );
    }
    // Ticket #1367 — a private team's space is CLOSED before a single record is written into it. A space that exists open (the team
    // was public when it was first mirrored, or someone opened it) is closed here, first; it is never left open "until a person
    // notices", and it is never re-opened by a sync (a team going public again is an admin's decision).
    if (space && team.private === true && !space.restricted) {
      await this.spaces.update(membership.workspaceId, space.id, { restricted: true });
      warnings.push(`team ${team.key} is private in Linear: its space "${space.name}" was open and is now restricted, before anything was written to it.`);
    }
    const allDbs = await this.db.query.databases.findMany({
      where: and(eq(databasesTable.workspaceId, membership.workspaceId), isNull(databasesTable.deletedAt)),
    });
    if (space) {
      const inSpace = allDbs.filter((d) => d.spaceId === space!.id);
      const issuesDb = inSpace.find((d) => d.name === 'Issues');
      const projectsDb = inSpace.find((d) => d.name === 'Projects');
      const sprintsDb = inSpace.find((d) => d.name === 'Sprints');
      let labelsDb = inSpace.find((d) => d.name === 'Labels');
      // #959 — some but not all of the three core databases: a half-present mirror (one was trashed or renamed). Building a
      // second full set beside the survivors would duplicate them, so refuse, naming the team and what is missing.
      const present = [issuesDb, projectsDb, sprintsDb].filter(Boolean).length;
      if (present > 0 && present < 3) {
        const missing = [['Issues', issuesDb], ['Projects', projectsDb], ['Sprints', sprintsDb]].filter(([, d]) => !d).map(([n]) => n);
        throw new UnprocessableEntityException(
          `team ${team.key}: target database missing — the space "${spaceName}" has no live ${missing.join(' / ')} database (trashed or renamed?). Restore it from the trash or rename it back, or delete the space to import fresh.`,
        );
      }
      if (issuesDb && projectsDb && sprintsDb) {
        // #904 incremental upgrade: an older import built State from a fixed list of 7 and kept no status name.
        const descriptionHidden = await this.syncStatusOptions(issuesDb.id, states);
        // Incremental upgrade: an older import predates the Labels database.
        let labelsFieldId = labelsDb ? await this.findLabelsFieldId(issuesDb.id, labelsDb.id) : undefined;
        if (!labelsDb) {
          const created = await this.createLabelsPack(membership, space.id, issuesDb.id);
          labelsDb = created.labelsDb;
          labelsFieldId = created.labelsFieldId;
        }
        return { space, issuesDb, projectsDb, sprintsDb, labelsDb: labelsDb!, labelsFieldId, descriptionHidden };
      }
    }
    space = space ?? // #221: curated ref rather than an emoji (#251).
      (await this.spaces.create(membership.workspaceId, { name: spaceName, icon: 'brand:linear', restricted: team.private === true }));

    const projectsDb = await this.databasesService.create(membership, {
      space_id: space.id, name: 'Projects', icon: '🎯',
    });
    for (const f of [
      // #957: Linear's project states are a fixed set, so State is a select, not free text. The names are Linear's own.
      { display_name: 'State', type: 'select' as const, config: {}, options: PROJECT_STATES.map((st) => ({ label: PROJECT_STATE_LABEL[st], color: PROJECT_STATE_COLOR[st], category: PROJECT_STATE_CATEGORY[st] })) },
      { display_name: 'Target Date', type: 'date' as const, config: {} },
      { display_name: 'URL', type: 'url' as const, config: {} },
      { display_name: 'Linear ID', type: 'text' as const, config: {} },
    ]) await this.fields.create(projectsDb.id, f);

    const sprintsDb = await this.databasesService.create(membership, {
      space_id: space.id, name: 'Sprints', icon: '🏃',
    });
    for (const f of [
      { display_name: 'Number', type: 'number' as const, config: {} },
      { display_name: 'Start Date', type: 'date' as const, config: {} },
      { display_name: 'End Date', type: 'date' as const, config: {} },
      { display_name: 'Linear ID', type: 'text' as const, config: {} },
    ]) await this.fields.create(sprintsDb.id, f);

    const issuesDb = await this.databasesService.create(membership, {
      space_id: space.id, name: 'Issues', icon: 'set:bug',
    });
    for (const f of [
      // #904: the options ARE the team's workflow states, named as in Linear, in Linear's order.
      { display_name: 'State', type: 'select' as const, config: {}, options: states.map((st) => ({ label: st.name, color: stateColor(st.type), category: stateCategory(st.type) })) },
      { display_name: 'Priority', type: 'select' as const, config: {}, options: [
        { label: 'Urgent', color: 'red' }, { label: 'High', color: 'gold' },
        { label: 'Medium', color: 'blue' }, { label: 'Low', color: 'gray' },
      ] },
      { display_name: 'Identifier', type: 'text' as const, config: {} },
      // #904: the original status name, kept as plain text as well, so a wrong State option is visible, not silent.
      { display_name: 'Linear Status', type: 'text' as const, config: {} },
      // #906: the latest Linear description, and a flag a person or agent clears once they have reconciled it.
      // #955: machine state for drift detection (#906), not something to read: hidden on the record page from the start.
      { display_name: 'Linear Description', type: 'text' as const, config: { entity_hidden: true } },
      { display_name: 'Description Drift', type: 'checkbox' as const, config: {} },
      { display_name: 'Assignee (name)', type: 'text' as const, config: {} },
      { display_name: 'Estimate', type: 'number' as const, config: {} },
      { display_name: 'URL', type: 'url' as const, config: {} },
      { display_name: 'Linear ID', type: 'text' as const, config: {} },
    ]) await this.fields.create(issuesDb.id, f);

    await this.relationsService.create(membership, {
      database_a_id: issuesDb.id, database_b_id: sprintsDb.id,
      cardinality: 'one_to_many', field_a_name: 'Sprint', field_b_name: 'Issues',
    });
    await this.relationsService.create(membership, {
      database_a_id: issuesDb.id, database_b_id: projectsDb.id,
      cardinality: 'one_to_many', field_a_name: 'Project', field_b_name: 'Issues',
    });
    await this.relationsService.create(membership, {
      database_a_id: issuesDb.id, database_b_id: issuesDb.id,
      cardinality: 'one_to_many', field_a_name: 'Parent Issue', field_b_name: 'Sub-issues',
    });
    const { labelsDb, labelsFieldId } = await this.createLabelsPack(membership, space.id, issuesDb.id);
    return { space, issuesDb, projectsDb, sprintsDb, labelsDb, labelsFieldId, descriptionHidden: false };
  }

  /**
   * Ticket #1367 — the Issues fields the dates, the due date and the assignee land in. Idempotent and additive, like the other
   * incremental upgrades: an older mirror gains them on its next sync. A field that exists under the same name with ANOTHER type
   * is never converted or overwritten; its key is left out of `writable` (with a warning), so the run says what it did not write.
   */
  private async ensureIssueFields(issuesDbId: string, teamKey: string, warnings: string[]): Promise<Set<string>> {
    const wanted = [
      { apiName: 'started', display_name: 'Started', type: 'date' },
      { apiName: 'completed', display_name: 'Completed', type: 'date' },
      { apiName: 'due_date', display_name: 'Due Date', type: 'date' },
      { apiName: 'assignee', display_name: 'Assignee', type: 'user' },
    ] as const;
    const existing = await this.db.query.fields.findMany({ where: and(eq(fieldsTable.databaseId, issuesDbId), isNull(fieldsTable.deletedAt)) });
    const writable = new Set<string>();
    for (const w of wanted) {
      const found = existing.find((f) => f.apiName === w.apiName);
      if (!found) {
        await this.fields.create(issuesDbId, { display_name: w.display_name, type: w.type, config: {} });
        writable.add(w.apiName);
      } else if (found.type === w.type) {
        writable.add(w.apiName);
      } else {
        warnings.push(`team ${teamKey}: the Issues field "${found.displayName}" is a ${found.type} field, not ${w.type === 'user' ? 'a person' : 'a date'}; it was left alone and Linear's ${w.display_name.toLowerCase()} was not written to it.`);
      }
    }
    return writable;
  }

  /** Active members of the workspace, for matching Linear people by email. Guests are members here (ADR-0017). */
  private async memberDirectory(workspaceId: string) {
    return this.db
      .select({ id: user.id, email: user.email, role: memberships.role })
      .from(memberships)
      .innerJoin(user, eq(user.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active')));
  }

  /**
   * Ticket #1367 — whether this team's issues can be written under LINEAR'S OWN numbers, and the identifier prefix that goes with it.
   * Decided from the data, not from a flag that could drift: numbered only while no already-mirrored issue sits on a number other than
   * Linear's. A mirror made before this existed numbered its records in import order (record 1 is ISSUE-4541), and renumbering six
   * thousand records people may link to is not what a sync does (ruling, ticket #1362): it stays in import order, says so, and gets
   * no prefix, because ISSUE-4996 for the issue Linear calls ISSUE-5201 would be a wrong identifier shown with confidence.
   */
  private async resolveNumbering(
    membership: Membership,
    team: LinearTeam,
    issuesDb: { id: string; identifierPrefix: string | null },
    mirrored: Map<string, { number: number; identifier: string | null }>,
    issues: LinearTeamData['issues']['nodes'],
    warnings: string[],
  ): Promise<{ mode: 'linear_numbers' | 'import_order'; identifier_prefix: string | null; note?: string }> {
    // Judged on EVERY mirrored record, not only the issues this run read: an incremental run reads just what changed, and a new issue
    // numbered by Linear's number into an import-order mirror would collide with, or silently sit beside, records that are not.
    let misaligned = 0;
    const fresh = new Map(issues.map((i) => [i.id, i]));
    for (const [linearId, prior] of mirrored) {
      const readNow = fresh.get(linearId);
      const m = readNow ? null : /^(.+)-(\d+)$/.exec(prior.identifier ?? '');
      const linearNumber = readNow ? linearIssueNumber(readNow, team.key) : m && m[1]!.toLowerCase() === team.key.toLowerCase() ? Number(m[2]) : null;
      // A record whose number Linear's identifier cannot confirm counts as misaligned: when in doubt, never number by Linear's.
      if (linearNumber === null || prior.number !== linearNumber) misaligned++;
    }
    if (misaligned > 0) {
      const note = `${misaligned} already-imported issues of team ${team.key} are numbered in import order, not by Linear's numbers; a sync never renumbers them, so this mirror keeps import-order numbers and gets no identifier prefix. A fresh import (a new space or workspace) numbers by Linear's.`;
      warnings.push(note);
      return { mode: 'import_order', identifier_prefix: issuesDb.identifierPrefix, note };
    }
    let prefix = issuesDb.identifierPrefix;
    if (!prefix) {
      try {
        const updated = await this.databasesService.update(membership, issuesDb.id, { identifier_prefix: team.key.toUpperCase() });
        prefix = updated.identifierPrefix;
      } catch (error) {
        if (!(error instanceof ConflictException || error instanceof UnprocessableEntityException)) throw error;
        // A clash (another database already holds the prefix) or a key that is not a valid prefix. The numbers are Linear's either way
        // and nothing is renamed or taken over; an admin can set a prefix later and every identifier appears.
        const note = `team ${team.key}: the identifier prefix ${team.key} was not set (${error.message}). Issues keep Linear's numbers; set a prefix on the Issues database when it is free.`;
        warnings.push(note);
        return { mode: 'linear_numbers', identifier_prefix: null, note };
      }
    }
    return { mode: 'linear_numbers', identifier_prefix: prefix };
  }

  /**
   * Ticket #1367 — a private team's members get the grant that lets them into its restricted space. Matched by email; one that does
   * not match is LISTED in the run report and gets nothing. Never lowers a grant someone already holds, and an admin needs none.
   */
  private async grantPrivateTeam(
    workspaceId: string, spaceId: string, members: Array<LinearPerson & { active?: boolean }>, matcher: MemberMatcher, directory: Array<{ id: string; role: string }>, actorId: string,
  ) {
    const roleOf = new Map(directory.map((d) => [d.id, d.role]));
    const existing = (await this.access.listGrants(workspaceId)).data.filter((g) => g.space_id === spaceId);
    const held = new Set(existing.map((g) => g.user_id));
    let granted = 0;
    const unmatched: Array<{ name: string; email: string | null }> = [];
    for (const m of members) {
      if (m.active === false) continue;
      const id = matcher.find(m);
      if (!id) { unmatched.push({ name: m.name, email: m.email ?? null }); continue; }
      if (roleOf.get(id) === 'admin' || held.has(id)) continue;
      await this.access.createGrant(workspaceId, { space_id: spaceId, role: 'editor', user_id: id }, actorId);
      granted++;
    }
    return { granted, unmatched_total: unmatched.length, unmatched: unmatched.slice(0, 200) };
  }

  /** Remember which space a team lives in, by id. Read-modify-write on the settings, so a concurrent status write is not lost. */
  private async rememberTeamSpace(workspaceId: string, teamKey: string, spaceId: string) {
    const now = await this.readLinear(workspaceId);
    if (now.team_spaces?.[teamKey]?.space_id === spaceId) return;
    await this.writeLinear(workspaceId, { ...now, team_spaces: { ...now.team_spaces, [teamKey]: { ...now.team_spaces?.[teamKey], space_id: spaceId } } });
  }

  /** Idempotent re-import by Linear id (MN-066) — now the framework's shared
   * upsert-by-external-id primitive (ADR-0013 §3) instead of a hand-rolled
   * query-then-create/update, so every adapter gets this for free. */
  private async upsertByLinearId(
    membership: Membership,
    databaseId: string,
    linearId: string,
    values: Record<string, unknown>,
    actorId: string,
    options?: { number?: number; source?: 'import' },
  ): Promise<string> {
    const { id } = await this.externalIdUpsert.upsert(membership, databaseId, 'linear_id', linearId, values, actorId, options);
    return id;
  }

  private async fetchTeams(workspaceId: string, opts: { forSync?: boolean; fetcher?: LinearFetcher } = {}): Promise<{ teams: LinearTeam[]; apiKey: string; settings: LinearSettings; notVisible: string[]; blockedPrivate: string[] }> {
    const apiKey = await this.apiKey(workspaceId);
    const settings = await this.readLinear(workspaceId);
    const keys = settings.team_keys ?? [];
    const visible = await fetchAllTeams(opts.fetcher ?? this.fetcher, apiKey);
    let teams = visible;
    if (keys.length > 0) {
      teams = teams.filter((t) => keys.includes(t.key));
    }
    if (teams.length === 0) {
      throw new UnprocessableEntityException('No Linear teams matched — check the team keys');
    }
    // Ticket #1367 — Linear only returns the private teams the key's own user belongs to, so a configured key that is missing here is
    // either a typo or a team this key cannot see; either way it would otherwise just never import, silently.
    const notVisible = keys.filter((k) => !visible.some((t) => t.key === k));
    // A private team is imported only where an admin has said so. Refused for the WHOLE run, before anything is read or written.
    const blockedPrivate = settings.allow_private_teams ? [] : teams.filter((t) => t.private === true).map((t) => t.key);
    if (opts.forSync && blockedPrivate.length > 0) {
      throw new UnprocessableEntityException(
        `Linear team ${blockedPrivate.join(', ')} ${blockedPrivate.length > 1 ? 'are' : 'is'} private, and importing private teams is switched off for this workspace — nothing was read or written. Remove ${blockedPrivate.length > 1 ? 'them' : 'it'} from the team keys, or have an admin enable private teams for a workspace that is set up for them (their spaces are restricted, but every admin of this workspace can see restricted content).`,
      );
    }
    return { teams, apiKey, settings, notVisible, blockedPrivate };
  }

  /**
   * Counts only, writes nothing — the look-before-you-leap step. Also runs the
   * shared `LinearSourceAdapter` (the framework's `SourceAdapter` contract,
   * ADR-0013) to produce the unified dry-run report every importer now shares
   * — additive fields alongside the original per-team breakdown so existing
   * consumers of `.teams` keep working unchanged.
   */
  async dryRun(membership: Membership, opts: { detail?: 'counts' | 'full' } = {}) {
    // #1028 — a Preview reads EVERYTHING from Linear (every issue and comment, to count them against Linear's own totals), exactly
    // like a sync, and a sync on a large workspace takes ~20 minutes. Run together they fight for the same API budget and the person
    // watches "Checking…" for as long as the sync lasts. So a running sync is answered at once, in words, instead of being queued behind.
    const alive = lockAliveAt((await this.readLinear(membership.workspaceId)).sync_status);
    if (alive && Date.now() - new Date(alive).getTime() < RUN_LOCK_TIMEOUT_MINUTES * 60_000) {
      throw new ConflictException('A Linear sync is running for this workspace, so a preview would only compete with it. Try again when it finishes (the Health section shows when).');
    }
    if (this.previewsInFlight.has(membership.workspaceId)) {
      throw new ConflictException('A preview is already running for this workspace. Wait for it to finish.');
    }
    this.previewsInFlight.add(membership.workspaceId);
    try {
      return opts.detail === 'full' ? await this.dryRunUnlocked(membership) : await this.dryRunCounts(membership);
    } finally {
      this.previewsInFlight.delete(membership.workspaceId);
    }
  }

  /** Workspaces with a preview in flight in THIS process (a second one would double the reads for no new information). */
  private readonly previewsInFlight = new Set<string>();

  /**
   * Ticket #1392 — the DEFAULT preview reads COUNTS ONLY: Linear's own `Team.issueCount`, the workflow states, the labels and (for a
   * private team) the members. It never walks issues, comments, history, relations or attachments, so five teams cost
   * 1 (teams) + 3 per team (+1 per private team) requests - 16 for the five-team workspace this was written for. The walk-everything
   * preview (`detail=full`) is kept for the person who wants to check every number against Linear before a copy, and it is the one that
   * exhausts a small rate budget. Everything the counts preview does not read is `null` (never 0) and named in `not_read`.
   */
  private async dryRunCounts(membership: Membership) {
    let requests = 0;
    const base = withLinearResilience(this.fetcher, { sleep: this.sleep, now: this.clock, random: this.random, signal: this.shutdown.signal, maxWaitMs: 45_000, maxTotalWaitMs: 90_000 });
    const fetcher: LinearFetcher = async (query, variables, key) => { requests++; return base(query, variables, key); };
    const { teams, apiKey, notVisible, blockedPrivate, settings } = await this.fetchTeams(membership.workspaceId, { fetcher });
    const outboxByTeam = (await statusPushCounts(this.db, membership.workspaceId)).by_team;
    const cutoff = scopeCutoff(this.clock());
    const out: Array<Record<string, unknown>> = [];
    for (const team of teams) {
      const count = (await fetcher(TEAM_ISSUE_COUNT_QUERY, { id: team.id }, apiKey)) as { team?: { issueCount?: number } };
      const total = count.team?.issueCount;
      if (typeof total !== 'number') throw new UnprocessableEntityException(`Linear did not report an issue total for ${team.key} — refusing to preview a number it did not give`);
      const states = await pageAll<LinearState>(fetcher, apiKey, TEAM_STATES_QUERY, { id: team.id }, (d: { team: { states: never } }) => d.team?.states, `workflow states of ${team.key}`);
      const labels = await pageAll<LinearLabel>(fetcher, apiKey, TEAM_LABELS_QUERY, { id: team.id }, (d: { team: { labels: never } }) => d.team?.labels, `labels of ${team.key}`);
      const members = team.private === true ? (await fetchTeamMembers(fetcher, apiKey, team)).length : null;
      out.push({
        key: team.key, name: team.name,
        owner: teamOwnership(settings, team.key).owner,
        sync_writes: teamOwnership(settings, team.key).owner === 'linear',
        status_write_back: { enabled: statusWriteBack(settings, team.key).allowed, ...pickCounts(outboxByTeam[team.key]) },
        issues: total, linear_issue_total: total,
        /** Ticket #1393 - what each scope option would import for this team. */
        issues_by_scope: await this.scopeCounts(fetcher, apiKey, team, cutoff, total),
        labels: labels.length,
        statuses: [...states].sort((a, b) => a.position - b.position).map((st) => ({ name: st.name, type: st.type })),
        members,
        comments: null, sprints: null, projects: null,
      });
    }
    return {
      dry_run: true,
      counts_only: true,
      /** What this preview did NOT read; null in the team rows above. Ask for `detail=full` to read them (slow, and heavy on Linear's rate limit). */
      not_read: ['comments', 'sprints', 'projects', 'issues_by_project', 'issues_by_status', 'relations', 'milestones', 'attachments', 'documents', 'members_matching'],
      requests,
      import_choices: this.importChoices(settings, cutoff),
      teams_not_visible: notVisible,
      private_teams: teams.filter((t) => t.private === true).map((t) => ({ key: t.key, would_import: !blockedPrivate.includes(t.key) })),
      teams: out,
    };
  }

  /**
   * Ticket #1393 - what each import scope would bring for one team: Linear's own `Team.issueCount` for everything, and id-only walks for the
   * open issues and the recently closed ones (a count with a filter is not something `Team.issueCount` can do). The two halves cannot overlap,
   * so their sum is the default scope's count. Every count is `{ count, more_than }`: past the one-page cap it is "250 or more" ({ count: 250, more_than: true }), never null or 0.
   */
  private async scopeCounts(fetcher: LinearFetcher, apiKey: string, team: LinearTeam, cutoff: string, all: number) {
    // Team.issueCount takes no filter, so the two halves are id-only walks, each capped at one page: past it the answer is "250 or more" ({ count: 250, more_than: true }), explicitly.
    const open = await countScopeIds(fetcher, apiKey, teamOpenFilter(team.id), `the open issues of ${team.key}`, PREVIEW_COUNT_MAX_PAGES);
    const closedRecent = await countScopeIds(fetcher, apiKey, teamClosedRecentlyFilter(team.id, cutoff), `the recently closed issues of ${team.key}`, PREVIEW_COUNT_MAX_PAGES);
    return {
      all: { count: all, more_than: false },
      open_and_recent: { count: open.count + closedRecent.count, more_than: open.more_than || closedRecent.more_than },
      open,
      closed_recent: closedRecent,
    };
  }

  /** Ticket #1393 - the choices the import screen offers, so the web does not hard-code them: the options, their defaults, the window, and what the next import would use. */
  private importChoices(settings: LinearSettings, cutoff: string) {
    return {
      scopes: [...LINEAR_IMPORT_SCOPES],
      default: { ...DEFAULT_LINEAR_IMPORT_OPTIONS },
      recent_days: LINEAR_RECENT_DAYS,
      cutoff,
      current: { ...this.baselineImportOptions(settings, settings.sync_status), chosen: Boolean(settings.import_options) },
    };
  }

  private async dryRunUnlocked(membership: Membership) {
    // A preview answers an HTTP request, so it waits out only a short rate limit; a longer one is reported (paused, with the time) rather than held open.
    const fetcher = withLinearResilience(this.fetcher, { sleep: this.sleep, now: this.clock, random: this.random, signal: this.shutdown.signal, maxWaitMs: 45_000, maxTotalWaitMs: 90_000 });
    const { teams, apiKey, notVisible, blockedPrivate, settings: previewSettings } = await this.fetchTeams(membership.workspaceId, { fetcher });
    const matcher = new MemberMatcher(await this.memberDirectory(membership.workspaceId));
    const outboxByTeam = (await statusPushCounts(this.db, membership.workspaceId)).by_team;
    const previewCutoffAtStart = scopeCutoff(this.clock());
    const summary = {
      dry_run: true,
      /** Ticket #1393 - the scope and history choices, and the cutoff the per-scope counts below were taken at. */
      import_choices: this.importChoices(previewSettings, previewCutoffAtStart),
      /** Ticket #1367 — configured team keys this API key cannot see (a typo, or a private team it does not belong to): they would never import. */
      teams_not_visible: notVisible,
      /** Ticket #1367 — private teams among those chosen, and whether a sync would import them (it refuses while private teams are switched off). */
      private_teams: teams.filter((t) => t.private === true).map((t) => ({ key: t.key, would_import: !blockedPrivate.includes(t.key) })),
      teams: [] as Array<{
        key: string; name: string; owner: 'linear' | 'storyos'; sync_writes: boolean; status_write_back: { enabled: boolean; pending: number; failed: number; unmapped: number }; issues: number; linear_issue_total: number; issues_by_scope: Record<'all' | 'open_and_recent' | 'open' | 'closed_recent', ScopeCount>; comments: number; sprints: number; projects: number; labels: number;
        /** #902 — how many of this team's issues each Linear project will bring (and how many have none). */
        issues_by_project: Array<{ project_id: string | null; name: string; issues: number }>;
        /** #904 — per Linear status, in Linear's order: the numbers to check against Linear's own per-status counts. */
        issues_by_status: Array<{ status: string; type: string; issues: number }>;
        /** #1365 — what this team's relations come to: counts only, incl. the ones that cross into another team (not imported). */
        relations: RelationReport;
      }>,
      /** #1365 — distinct relations that cross two teams, over all the teams read: the number the cross-team decision waits for. */
      relations_cross_team_total: 0,
      relations_cross_team_policy: CROSS_TEAM_RELATION_POLICY as string,
    };
    const previewCrossTeam = new Map<string, string>();
    const previewCutoff = previewCutoffAtStart;
    // Every read is paged to the end and count-checked (fetchTeamData), so these counts are uncapped and the same
    // numbers the sync will act on. The adapter below is handed the data rather than re-reading it.
    const prefetched = new Map<string, LinearTeamComplete>();
    for (const team of teams) {
      const data = await fetchTeamData(fetcher, apiKey, team);
      prefetched.set(team.id, data);
      // #1365 — a preview reads the relations too (writes nothing): the counts to check against Linear, and the cross-team share.
      const relationReport = emptyRelationReport();
      for (const rel of await fetchTeamRelations(fetcher, apiKey, team, { expectIssues: data.issues.nodes.length })) {
        planIssueRelations(rel, team.key, () => true, relationReport, previewCrossTeam);
      }
      for (const issue of data.issues.nodes) matcher.match(issue.assignee);
      summary.teams.push({
        key: team.key,
        name: team.name,
        /** Ticket #1370 — who owns the team, and whether a sync would write it (it never does once StoryOS owns it; this preview only reads). */
        owner: teamOwnership(previewSettings, team.key).owner,
        sync_writes: teamOwnership(previewSettings, team.key).owner === 'linear',
        /** Ticket #1390 — whether StoryOS writes this team's status changes to Linear, and the outbox: counts only. Read-only here, like the rest of the preview. */
        status_write_back: { enabled: statusWriteBack(previewSettings, team.key).allowed, ...pickCounts(outboxByTeam[team.key]) },
        issues: data.issues.nodes.length,
        linear_issue_total: data.issueTotal ?? data.issues.nodes.length, // preview is always a full read, which always has a total
        issues_by_scope: await this.scopeCounts(fetcher, apiKey, team, previewCutoff, data.issueTotal ?? data.issues.nodes.length),
        comments: data.comments.nodes.length,
        sprints: data.cycles.nodes.length,
        projects: data.projects.nodes.length,
        labels: data.labels.nodes.length,
        issues_by_project: issueCountsByProject(data),
        issues_by_status: issueCountsByStatus(data),
        relations: relationReport,
      });
    }
    summary.relations_cross_team_total = previewCrossTeam.size;

    // Ticket #1366 — what the attachments and documents would become: counts only, nothing is written.
    const documents = await fetchWorkspaceDocuments(fetcher, apiKey);
    const attachments: Array<{ key: string; total: number; pull_requests: number; links: number; unusable: number }> = [];
    for (const team of teams) {
      const kinds = (await fetchTeamAttachments(fetcher, apiKey, team)).map((a) => classifyAttachmentUrl(a.url).kind);
      attachments.push({ key: team.key, total: kinds.length, pull_requests: kinds.filter((k) => k === 'pull_request').length, links: kinds.filter((k) => k === 'link').length, unusable: kinds.filter((k) => k === 'unusable').length });
    }
    const documentsPreview = (() => {
      const run = new DocumentRun(documents);
      for (const team of teams) for (const doc of documentsForTeam(documents, new Set(prefetched.get(team.id)!.projects.nodes.map((p) => p.id)))) run.target(doc.id);
      const s = run.summary();
      return { total: s.fetched, no_project: s.no_project, project_not_imported: s.project_not_imported, importable: s.fetched - s.no_project - s.project_not_imported };
    })();

    const adapter = new LinearSourceAdapter();
    await adapter.connect({ apiKey, teamKeys: teams.map((t) => t.key), fetcher, prefetched });
    const [schema, sourceRecords] = await Promise.all([adapter.readSchema(), adapter.readRecords()]);
    const report = new DryRunBuilder();
    for (const record of sourceRecords) {
      report.willCreate++;
      report.addSample({ container: record.container, title: record.title, ...record.fields });
    }
    const built = report.build();

    // Ticket #1364 — distinct milestones (compare THIS with Linear's count), per team, and the issues that carry one.
    const milestones = milestonePreview(teams.map((team) => {
      const data = prefetched.get(team.id)!;
      return { team, milestones: data.milestones, issues: data.issues.nodes, projectIds: data.projects.nodes.map((p) => p.id) };
    }));
    return { ...summary, members: matcher.report(), will_create: built.will_create, sample: built.sample, schema, milestones, attachments, documents: documentsPreview };
  }

  /**
   * Run a sync and record how it went (#906): manual and scheduled runs both go through here, so the "last success" an
   * admin sees is true whichever one made it. A failure is stored with its message and re-thrown, never swallowed: a
   * job that fails quietly every hour looks exactly like one with nothing to do.
   */
  async sync(membership: Membership, actorId: string, opts: { runHeld?: boolean; scheduled?: boolean; options?: LinearImportOptions } = {}) {
    const started = Date.now();
    const workspaceId = membership.workspaceId;
    // One run at a time per workspace. A scheduled run already holds the lock (claimRun took it); a manual one must take it,
    // and is refused while another run is active, instead of two syncs writing the same records at once.
    if (!opts.runHeld && !(await this.acquireRun(workspaceId, new Date(started)))) {
      throw new ConflictException('A Linear sync is already running for this workspace — try again when it finishes');
    }
    // Ticket #1396 - the lock stays fresh for as long as THIS process is running the sync (manual or scheduled: both come through here).
    // The timer dies with the process, which is exactly how a crashed run stops looking alive.
    const beat = setInterval(() => void this.heartbeatRun(workspaceId).catch(() => undefined), this.heartbeatMs);
    try {
      return await this.syncRecorded(membership, actorId, started, Boolean(opts.scheduled), opts.options);
    } finally {
      clearInterval(beat);
      await this.releaseRun(workspaceId).catch(() => undefined);
    }
  }

  /**
   * Ticket #1396 - start a MANUAL run and return as soon as it holds the lock; the import itself carries on in the background.
   *
   * The run used to happen inside the HTTP request, and the edge proxy ends any request at 100 s, so a real import (79 to 5712
   * issues) always ended in a 524 even when the run was healthy on the server. Now the request is over in milliseconds and the
   * outcome is read from the status (`sync.running`, then `last_success_at`/`last_run` or `last_error`), which `syncRecorded`
   * writes BEFORE the lock is released: `running` turning false therefore means the result is final.
   *
   * The lock is taken here, synchronously with the answer, so a second click is a 409 and never a second run. A failure is
   * recorded by `syncRecorded` (and notified once), logged here, and never an unhandled rejection; the lock is released either way.
   */
  async startSync(membership: Membership, actorId: string, opts: { options?: LinearImportOptions } = {}): Promise<{ started_at: string }> {
    const workspaceId = membership.workspaceId;
    const now = new Date();
    if (!(await this.acquireRun(workspaceId, now))) {
      throw new ConflictException('A Linear sync is already running for this workspace — try again when it finishes');
    }
    const run = this.sync(membership, actorId, { runHeld: true, options: opts.options });
    this.background.set(workspaceId, run);
    // Observed here so a failure is never an unhandled rejection; `settled()` hands the same outcome to whoever waits for it.
    run.then(
      () => undefined,
      (error) => this.logger.warn(`linear sync for ${workspaceId} failed in the background: ${String(error)}`),
    );
    return { started_at: now.toISOString() };
  }

  /**
   * The run `startSync` most recently started for this workspace, going or already over: resolves with its summary or rejects with its error.
   * Kept after it ends (one promise per workspace, replaced by the next run) so that asking cannot lose a race with a fast run.
   */
  settled(workspaceId: string): Promise<unknown> | undefined {
    return this.background.get(workspaceId);
  }

  private async syncRecorded(membership: Membership, actorId: string, started: number, scheduled: boolean, options?: LinearImportOptions) {
    const workspaceId = membership.workspaceId;
    const before = await this.readLinear(workspaceId);
    await this.writeLinear(workspaceId, { ...before, sync_status: { ...before.sync_status, last_attempt_at: new Date(started).toISOString() } });
    try {
      // #1377 - the whole run is an import run: Slack channel subscriptions post nothing for a record it creates, and a status change only for an incremental read (runSync sets the mode once it has planned it).
      const summary = await runAsImportRun(() => this.runSync(membership, actorId, { scheduled, status: before.sync_status, startedAt: new Date(started).toISOString(), options }));
      const after = await this.readLinear(workspaceId);
      await this.writeLinear(workspaceId, {
        ...after,
        sync_status: {
          last_attempt_at: new Date(started).toISOString(),
          last_success_at: new Date().toISOString(),
          consecutive_failures: 0,
          // #1027 — the cursor is when this run STARTED, and moves only here, on success: a failed run leaves it where it was.
          // Ticket #1392 — a run that continued an unfinished import started that import's clock: the teams it skipped were read then.
          cursor_at: summary.resumed?.started_at ?? new Date(started).toISOString(),
          last_full_at: summary.mode === 'full' ? (summary.resumed?.started_at ?? new Date(started).toISOString()) : before.sync_status?.last_full_at,
          synced_teams: summary.teams,
          // Ticket #1393 — what this run read under: an incremental run is planned only while the choice is unchanged.
          synced_options: { scope: summary.options.scope, include_history: summary.options.include_history },
          skipped_issues: after.sync_status?.skipped_issues,
          // Ticket #1478 (part 2): the images report is replaced by a run that met images and kept through the runs that meet none.
          images: summary.images.found > 0 ? { ...summary.images, at: new Date().toISOString() } : before.sync_status?.images,
          // The issues left out NOW (kept across runs, written per team by runSync), not only those this run read: an hourly incremental
          // run does not read an unchanged issue, and the page must not stop naming it.
          last_run: {
            issues: summary.issues, comments: summary.comments.fetched, drift_flagged: summary.drift_flagged, left_scope: summary.left_scope, duration_ms: Date.now() - started, mode: summary.mode, sprints: summary.sprints, projects: summary.projects, comments_created: summary.comments.created,
            skipped_issues: (after.sync_status?.skipped_issues ?? []).map(({ identifier, holder_title, reason }) => ({ identifier, holder_title, reason })),
          },
        },
      });
      return summary;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const after = await this.readLinear(workspaceId);
      const failures = (after.sync_status?.consecutive_failures ?? 0) + 1;
      const kept: LinearSyncStatus = { ...after.sync_status };
      delete kept.waiting;
      delete kept.paused;
      // Ticket #1392 — a run that Linear's rate limit stopped is PAUSED, with the time it comes back (the scheduler does not retry before it);
      // the per-team progress in `resume` stays, so the next run continues rather than starting over.
      const paused = error instanceof LinearApiError && error.paused ? { until: error.resetAtMs !== null ? new Date(error.resetAtMs).toISOString() : null, code: error.code, at: new Date().toISOString() } : undefined;
      await this.writeLinear(workspaceId, {
        ...after,
        sync_status: { ...kept, ...(paused ? { paused } : {}), last_attempt_at: new Date(started).toISOString(), last_error: message.slice(0, 500), last_error_at: new Date().toISOString(), consecutive_failures: failures },
      });
      // One ping when it STARTS failing (not one an hour while it stays broken); the status above stays loud meanwhile.
      if (failures === 1) {
        await this.notifications
          .notify({ workspaceId, actorId, type: 'connection_error', recipients: [actorId], snippet: `Linear mirror sync failed: ${message.slice(0, 160)}`, allowSelf: true })
          .catch(() => undefined);
      }
      throw error;
    }
  }

  /** One scheduler pass — public so tests can call it. Runs each workspace whose auto-sync is on and due. */
  async tick(now = new Date()): Promise<void> {
    const rows = (await this.db.execute(
      sql`SELECT id FROM workspaces WHERE settings->'linear'->'auto_sync'->>'enabled' = 'true'`,
    )) as unknown as { rows?: Array<{ id: string }> };
    for (const { id: workspaceId } of rows.rows ?? []) {
      let linear: LinearSettings;
      try {
        linear = await this.readLinear(workspaceId);
      } catch (error) {
        // #1239 — a key that cannot be opened (damaged, or sealed under another key) is that workspace's problem; it must not
        // stop the pass for every workspace after it.
        this.logger.warn(`linear scheduled sync for ${workspaceId} skipped: its settings cannot be read (${String(error)})`);
        continue;
      }
      const interval = linear.auto_sync?.interval_minutes ?? DEFAULT_SYNC_INTERVAL_MINUTES;
      // Due by last ATTEMPT, so a broken key is retried each interval, not every minute.
      const last = linear.sync_status?.last_attempt_at ?? null;
      if (last && now.getTime() - new Date(last).getTime() < interval * 60_000) continue; // cheap pre-check; the claim below decides
      // Ticket #1392 — Linear said when its rate limit comes back: asking sooner only spends the requests that are left.
      const pausedUntil = linear.sync_status?.paused?.until;
      if (pausedUntil && now.getTime() < new Date(pausedUntil).getTime()) continue;
      if (!(await this.claimRun(workspaceId, now, interval))) {
        if (linear.sync_status?.running_since && now.getTime() - new Date(lockAliveAt(linear.sync_status)!).getTime() < RUN_LOCK_TIMEOUT_MINUTES * 60_000) {
          this.logger.log(`linear sync for ${workspaceId} skipped: previous run still active`);
        }
        continue;
      }
      try {
        await this.runScheduled(workspaceId, linear);
      } catch (error) {
        this.logger.warn(`linear scheduled sync for ${workspaceId} failed: ${String(error)}`);
      } finally {
        await this.releaseRun(workspaceId).catch(() => undefined); // also covers a run that never reached sync()
      }
    }
  }

  /**
   * Claim a due run atomically in the workspace row: only one API instance wins the compare-and-set on last_attempt_at,
   * and there is no session-level lock to leak (a pooled connection that unlocks on a different session releases nothing).
   * Public so a test can prove the exclusion directly.
   */
  async claimRun(workspaceId: string, now: Date, intervalMinutes: number): Promise<boolean> {
    const cutoff = new Date(now.getTime() - intervalMinutes * 60_000).toISOString();
    const lockCutoff = new Date(now.getTime() - RUN_LOCK_TIMEOUT_MINUTES * 60_000).toISOString();
    const claimed = (await this.db.execute(sql`
      UPDATE workspaces
         SET settings = jsonb_set(settings, '{linear,sync_status}',
               coalesce(settings->'linear'->'sync_status', '{}'::jsonb)
                 || jsonb_build_object('last_attempt_at', ${now.toISOString()}::text, 'running_since', ${now.toISOString()}::text, 'heartbeat_at', ${now.toISOString()}::text))
       WHERE id = ${workspaceId}
         AND (settings->'linear'->'sync_status'->>'last_attempt_at' IS NULL
              OR (settings->'linear'->'sync_status'->>'last_attempt_at')::timestamptz <= ${cutoff}::timestamptz)
         -- never start while the previous run is still going: a slow Linear or a 15 minute interval must not overlap runs
         AND (settings->'linear'->'sync_status'->>'running_since' IS NULL
              OR coalesce(settings->'linear'->'sync_status'->>'heartbeat_at', settings->'linear'->'sync_status'->>'running_since')::timestamptz <= ${lockCutoff}::timestamptz)
      RETURNING id`)) as unknown as { rows?: Array<{ id: string }> };
    return Boolean(claimed.rows?.length);
  }

  /** Take the "a sync is running" mark for a MANUAL run. False while a fresh one exists. Atomic in the workspace row. */
  async acquireRun(workspaceId: string, now: Date): Promise<boolean> {
    const lockCutoff = new Date(now.getTime() - RUN_LOCK_TIMEOUT_MINUTES * 60_000).toISOString();
    const taken = (await this.db.execute(sql`
      UPDATE workspaces
         SET settings = jsonb_set(settings, '{linear,sync_status}',
               coalesce(settings->'linear'->'sync_status', '{}'::jsonb) || jsonb_build_object('running_since', ${now.toISOString()}::text, 'heartbeat_at', ${now.toISOString()}::text))
       WHERE id = ${workspaceId}
         AND (settings->'linear'->'sync_status'->>'running_since' IS NULL
              OR coalesce(settings->'linear'->'sync_status'->>'heartbeat_at', settings->'linear'->'sync_status'->>'running_since')::timestamptz <= ${lockCutoff}::timestamptz)
      RETURNING id`)) as unknown as { rows?: Array<{ id: string }> };
    return Boolean(taken.rows?.length);
  }

  /** Ticket #1396 - tell the lock its run is still alive. Touches ONLY the heartbeat key, and only while a lock is held, so it cannot resurrect a released lock or overwrite the run's own writes. */
  async heartbeatRun(workspaceId: string, now = new Date()): Promise<void> {
    await this.db.execute(sql`
      UPDATE workspaces
         SET settings = jsonb_set(settings, '{linear,sync_status,heartbeat_at}', to_jsonb(${now.toISOString()}::text))
       WHERE id = ${workspaceId} AND settings->'linear'->'sync_status'->>'running_since' IS NOT NULL`);
  }

  async releaseRun(workspaceId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE workspaces
         SET settings = jsonb_set(settings, '{linear,sync_status}', (settings->'linear'->'sync_status') - 'running_since' - 'heartbeat_at')
       WHERE id = ${workspaceId} AND settings->'linear'->'sync_status' IS NOT NULL`);
  }

  private async runScheduled(workspaceId: string, linear: LinearSettings) {
    // The admin who switched it on, else any active admin; nobody to act as means we do not invent an identity.
    const candidates = await this.db.query.memberships.findMany({ where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active')) });
    const membership = candidates.find((m) => m.userId === linear.auto_sync?.actor_id) ?? candidates.find((m) => m.role === 'admin');
    if (!membership) {
      const after = await this.readLinear(workspaceId);
      await this.writeLinear(workspaceId, { ...after, sync_status: { ...after.sync_status, last_attempt_at: new Date().toISOString(), last_error: 'No active admin to run the scheduled sync as', last_error_at: new Date().toISOString(), consecutive_failures: (after.sync_status?.consecutive_failures ?? 0) + 1 } });
      return;
    }
    await this.sync(membership, membership.userId, { runHeld: true, scheduled: true });
  }

  private async isOurOwnPush(c: LinearComment): Promise<boolean> {
    if (VIA_STORYOS_PATTERN.test(c.body ?? '')) return true;
    const [row] = await this.db.select({ id: linearCommentPushes.commentId }).from(linearCommentPushes).where(eq(linearCommentPushes.linearCommentId, c.id)).limit(1);
    return Boolean(row);
  }

  /**
   * Ticket #1370 - who owns each configured team's records, for the teams THIS caller may see (the door is the team's space, as for
   * every other surface: a member without a grant on a private team's restricted space is not told the team exists). Read straight from
   * the settings JSON, without opening the sealed key, so it cannot fail on a damaged key.
   */
  async readOwnership(membership: Membership) {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, membership.workspaceId), columns: { settings: true } });
    const linear = (((ws?.settings ?? {}) as Record<string, unknown>).linear ?? {}) as LinearSettings;
    const visible = await this.access.visibleSpaceIds(membership);
    const keys = [...new Set([...(linear.team_keys ?? []), ...Object.keys(linear.team_ownership ?? {}), ...Object.keys(linear.team_spaces ?? {})])].sort();
    const outbox = (await statusPushCounts(this.db, membership.workspaceId)).by_team;
    const data = keys
      .map((key) => {
        const own = teamOwnership(linear, key);
        // Ticket #1390 — counts only (never an error text or a record): readable by every member who can see the team.
        const { pending, failed, unmapped } = outbox[key] ?? { pending: 0, failed: 0, unmapped: 0 };
        return {
          team_key: key, owner: own.owner, space_id: linear.team_spaces?.[key]?.space_id ?? null, changed_at: own.changed_at ?? null, changed_by: own.changed_by ?? null, cut_over_at: own.cut_over_at ?? null,
          status_write_back: { enabled: statusWriteBack(linear, key).allowed, pending, failed, unmapped },
          cutover: this.cutoverView(linear, key, membership.role === 'admin'),
        };
      })
      .filter((t) => visible === null || (t.space_id !== null && visible.has(t.space_id)));
    return { data };
  }

  /**
   * Ticket #1424 - how a team's cutover job is going, as the read shows it, or null when it never had one. A job recorded as `running`
   * whose run lock is no longer alive (the process that held it died: a deploy, a crash) is shown as `failed` and says so, never as running
   * for ever. The words of an error and the titles of the records that hold a number are an ADMIN's to read, like sync health: a member
   * who can see the team gets the state, the progress and the times.
   */
  private cutoverView(linear: LinearSettings, key: string, admin: boolean, now = new Date()) {
    const found = Object.entries(linear.team_cutover ?? {}).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
    if (!found || typeof found !== 'object') return null;
    const aliveAt = lockAliveAt(linear.sync_status);
    const alive = Boolean(aliveAt) && now.getTime() - new Date(aliveAt!).getTime() < RUN_LOCK_TIMEOUT_MINUTES * 60_000;
    const dead = found.state === 'running' && !alive;
    const state = dead ? 'failed' : found.state;
    const error = dead ? 'The cutover was interrupted: the server stopped before the final read finished, so nothing was switched. Start it again.' : found.error;
    return {
      state,
      started_at: found.started_at,
      finished_at: dead ? (aliveAt ?? found.started_at) : (found.finished_at ?? null),
      progress: found.progress ?? null,
      ...(admin ? { requested_by: found.requested_by, ...(error ? { error } : {}), ...(found.skipped_issues ? { skipped_issues: found.skipped_issues } : {}) } : { ...(found.skipped_issues ? { skipped_count: found.skipped_issues.length } : {}) }),
    };
  }

  /** The Issues database of a team's mirror space, found by the stored space id (never by name). */
  async issuesDatabaseOfTeam(workspaceId: string, linear: LinearSettings, key: string) {
    const spaceId = linear.team_spaces?.[key]?.space_id;
    if (!spaceId) return null;
    // Found the way ensureTeamPack finds it: among the databases of the team's own space (a team's mirror is not a system database).
    const inSpace = await this.db.query.databases.findMany({ where: and(eq(databasesTable.workspaceId, workspaceId), eq(databasesTable.spaceId, spaceId), isNull(databasesTable.deletedAt)) });
    return inSpace.find((d) => d.name === 'Issues') ?? null;
  }

  /** Records of the team's Issues database that carry a Linear id and were changed after `since`: what handing it back would overwrite. */
  private async editedSince(issuesDbId: string, since: string): Promise<number> {
    const field = (await this.db.query.fields.findMany({ where: and(eq(fieldsTable.databaseId, issuesDbId), isNull(fieldsTable.deletedAt)) })).find((f) => f.apiName === 'linear_id');
    if (!field) return 0;
    const res = (await this.db.execute(sql`
      SELECT count(*)::int AS n FROM records r
       WHERE r.database_id = ${issuesDbId} AND r.deleted_at IS NULL AND r.updated_at > ${since}::timestamptz
         AND coalesce(r.values->>(${field.id}::text), '') <> ''`)) as unknown as { rows?: Array<{ n: number }> };
    return res.rows?.[0]?.n ?? 0;
  }

  /**
   * Ticket #1390 - turn status write-back on or off for ONE team. Admin only (the controller), logged in the audit log, and human-only
   * over MCP (coverage.ts). It can only be switched ON for a team StoryOS owns: while Linear owns a team, nothing here may write it.
   * Switching it on stamps `enabled_at`, so only records changed after that are considered; switching it off and on again is also how
   * an admin retries the dead letters and the statuses Linear had no state for (their rows are put back in the queue).
   */
  async setStatusWriteBack(membership: Membership, actorId: string, teamKey: string, input: { enabled: boolean }) {
    const workspaceId = membership.workspaceId;
    const settings = await this.readLinear(workspaceId);
    const key = [...(settings.team_keys ?? []), ...Object.keys(settings.team_spaces ?? {}), ...Object.keys(settings.team_ownership ?? {})].find((k) => k.toLowerCase() === teamKey.toLowerCase());
    if (!key) throw new NotFoundException(`${teamKey} is not one of this workspace's configured Linear teams`);
    const was = statusWriteBack(settings, key).allowed;
    if (input.enabled && teamOwnership(settings, key).owner !== 'storyos') {
      throw new ConflictException(`${key} is still owned by Linear, so StoryOS never writes to it. Hand ${key} to StoryOS first (its ownership), then switch status write-back on.`);
    }
    if (was === input.enabled) return { team_key: key, enabled: was, unchanged: true };
    const now = new Date().toISOString();
    await this.writeLinear(workspaceId, { ...settings, status_write_back: { ...settings.status_write_back, [key]: { enabled: input.enabled, ...(input.enabled ? { enabled_at: now } : {}), changed_at: now, changed_by: actorId } } });
    if (input.enabled) {
      // A fresh start for rows that were stopped for a reason a person has now had the chance to fix.
      await this.db.execute(sql`UPDATE linear_status_pushes SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, generation = generation + 1, updated_at = now()
        WHERE workspace_id = ${workspaceId} AND team_key = ${key} AND status IN ('failed', 'unmapped', 'cancelled')`);
    }
    await recordLinearStatusWriteBackEvent(this.db, { workspaceId, teamKey: key, enabled: input.enabled });
    return { team_key: key, enabled: input.enabled, ...(input.enabled ? { enabled_at: now } : {}) };
  }

  /**
   * Ticket #1370 - the switch. `storyos`: one final FULL read of this team (count-checked, like every full read), then the state
   * is stored, the Issues counter jumps ahead by the headroom, and the inbound sync never writes the team again. `linear`: hand it
   * back; refused until an admin confirms, saying how many records edited here since the cutover the next sync will overwrite.
   * Admin only (the controller), logged in the audit log, and refused while a sync runs so the two cannot interleave: the run lock is
   * held for the whole flip.
   *
   * Ticket #1424 - `storyos` is a BACKGROUND JOB (`startCutover`): the request validates, takes the lock and answers 202; the read runs on,
   * and its outcome is read from `GET .../linear/ownership` (`cutover`). It used to run inside the request, so a team of ~5,400 issues got
   * the proxy's 524 after two minutes while the read carried on unseen, and a failure went to a response nobody read. Handing back stays in
   * the request: it reads nothing from Linear.
   */
  async setOwnership(membership: Membership, actorId: string, teamKey: string, input: { owner: 'linear' | 'storyos'; confirm_overwrite?: boolean; counter_headroom?: number }) {
    const workspaceId = membership.workspaceId;
    const probe = await this.readLinear(workspaceId);
    const key = [...(probe.team_keys ?? []), ...Object.keys(probe.team_spaces ?? {}), ...Object.keys(probe.team_ownership ?? {})].find((k) => k.toLowerCase() === teamKey.toLowerCase());
    if (!key) throw new NotFoundException(`${teamKey} is not one of this workspace's configured Linear teams`);
    const current = teamOwnership(probe, key);
    if (current.owner === input.owner) return { team_key: key, owner: current.owner, unchanged: true, ...(current.cut_over_at ? { cut_over_at: current.cut_over_at } : {}) };
    if (input.owner === 'storyos') return this.startCutover(membership, actorId, key, input.counter_headroom);
    if (!(await this.acquireRun(workspaceId, new Date()))) {
      throw new ConflictException('A Linear sync is running for this workspace. Wait for it to finish, then switch ownership: the two must not interleave.');
    }
    try {
      const now = new Date().toISOString();
      const issuesDb = await this.issuesDatabaseOfTeam(workspaceId, probe, key);
      // Fail closed: when the number cannot be counted (the state lost its cut_over_at, or the Issues database cannot be found) it is
      // UNKNOWN, not zero, and an admin must confirm exactly as if edits were known to exist.
      const known = Boolean(issuesDb && current.cut_over_at);
      const edited = issuesDb && current.cut_over_at ? await this.editedSince(issuesDb.id, current.cut_over_at) : 0;
      if (!known && !input.confirm_overwrite) {
        throw new ConflictException(`The cutover state of ${key} is incomplete, so StoryOS cannot tell how many of its records were edited here since the cutover. Giving ${key} back to Linear means the next sync overwrites every one of them with what Linear holds. Send confirm_overwrite: true to do it anyway.`);
      }
      if (edited > 0 && !input.confirm_overwrite) {
        throw new ConflictException(`${edited} record${edited === 1 ? '' : 's'} of ${key} ${edited === 1 ? 'was' : 'were'} edited in StoryOS since the cutover. Giving ${key} back to Linear means the next sync overwrites ${edited === 1 ? 'it' : 'them'} with what Linear holds. Send confirm_overwrite: true to do it.`);
      }
      const fresh = await this.readLinear(workspaceId);
      // Ticket #1390 — handing the team back also switches its status write-back off, so a later cutover starts with it off.
      const wasWriting = statusWriteBack(fresh, key).allowed;
      await this.writeLinear(workspaceId, {
        ...fresh,
        team_ownership: { ...fresh.team_ownership, [key]: { owner: 'linear', changed_at: now, changed_by: actorId } },
        // Ticket #1424 - the job of the switch that was just undone says nothing true about a team that is Linear's again.
        team_cutover: Object.fromEntries(Object.entries(fresh.team_cutover ?? {}).filter(([k]) => k !== key)),
        ...(wasWriting ? { status_write_back: { ...fresh.status_write_back, [key]: { enabled: false, changed_at: now, changed_by: actorId } } } : {}),
      });
      if (wasWriting) await recordLinearStatusWriteBackEvent(this.db, { workspaceId, teamKey: key, enabled: false, extra: { reason: 'team handed back to Linear' } });
      await recordLinearOwnershipEvent(this.db, { workspaceId, teamKey: key, from: 'storyos', to: 'linear', spaceId: fresh.team_spaces?.[key]?.space_id, extra: { records_edited_since_cutover: known ? edited : null } });
      return { team_key: key, owner: 'linear' as const, records_edited_since_cutover: known ? edited : null };
    } finally {
      await this.releaseRun(workspaceId).catch(() => undefined);
    }
  }

  /**
   * Ticket #1424 - the cutover job of the team most recently started, going or over: resolves with the cutover result or rejects with
   * the error that refused it. Kept after it ends (one promise per team, replaced by the next job), as `settled` does for a sync, so that
   * asking cannot lose a race with a fast job. A test, or a caller that wants the outcome, waits on this; the HTTP answer never does.
   */
  settledCutover(workspaceId: string, teamKey: string): Promise<unknown> | undefined {
    return this.cutovers.get(`${workspaceId}:${teamKey.toLowerCase()}`);
  }

  /**
   * Ticket #1424 - start the cutover of ONE team and answer at once. Everything that can be refused WITHOUT reading Linear is refused here, in
   * the request (a bad headroom is a 422, a running sync a 409), so a 202 means the job holds the run lock and has been written down as
   * `running`. The final read, the counter, the stored state and the audit event then happen in `runCutover`, in the background.
   */
  private async startCutover(membership: Membership, actorId: string, key: string, counterHeadroom?: number) {
    const workspaceId = membership.workspaceId;
    const headroom = counterHeadroom ?? DEFAULT_COUNTER_HEADROOM;
    if (!Number.isInteger(headroom) || headroom < 0 || headroom > MAX_COUNTER_HEADROOM) throw new UnprocessableEntityException(`counter_headroom must be a whole number from 0 to ${MAX_COUNTER_HEADROOM}`);
    const startedAt = new Date();
    if (!(await this.acquireRun(workspaceId, startedAt))) {
      throw new ConflictException('A Linear sync is running for this workspace. Wait for it to finish, then switch ownership: the two must not interleave.');
    }
    const job: TeamCutoverJob = { state: 'running', started_at: startedAt.toISOString(), requested_by: actorId, progress: { stage: 'reading', issues_total: null, issues_written: 0, updated_at: startedAt.toISOString() } };
    try {
      const fresh = await this.readLinear(workspaceId);
      await this.writeLinear(workspaceId, { ...fresh, team_cutover: { ...fresh.team_cutover, [key]: job } });
    } catch (error) {
      await this.releaseRun(workspaceId).catch(() => undefined);
      throw error;
    }
    // The lock stays fresh for as long as THIS process runs the job (as for a sync, ticket #1396): a dead process frees it within minutes.
    const beat = setInterval(() => void this.heartbeatRun(workspaceId).catch(() => undefined), this.heartbeatMs);
    const run = this.runCutover(membership, actorId, key, headroom, job).finally(async () => {
      clearInterval(beat);
      await this.releaseRun(workspaceId).catch(() => undefined);
    });
    this.cutovers.set(`${workspaceId}:${key.toLowerCase()}`, run);
    // Observed here so a failure is never an unhandled rejection; `settledCutover` hands the same outcome to whoever waits for it.
    run.then(
      () => undefined,
      (error) => this.logger.warn(`linear cutover of ${key} for ${workspaceId} failed in the background: ${String(error)}`),
    );
    return { team_key: key, owner: 'linear' as const, accepted: true as const, cutover: job };
  }

  /** The cutover job's own record in the settings, changed under a fresh read; progress must never break the job, so a failed write is logged. */
  private async patchCutover(workspaceId: string, key: string, change: (job: TeamCutoverJob) => TeamCutoverJob) {
    try {
      const now = await this.readLinear(workspaceId);
      const job = now.team_cutover?.[key];
      if (!job || job.state !== 'running') return; // finished (or never started): a late progress write must not reopen it
      await this.writeLinear(workspaceId, { ...now, team_cutover: { ...now.team_cutover, [key]: change(job) } });
    } catch (error) {
      this.logger.warn(`linear cutover status write for ${workspaceId} failed: ${String(error)}`);
    }
  }

  /** The job body: the final read of the team, then (only if it all succeeded) the counter, the stored state and the audit event. Throws what refused it, after recording it. */
  private async runCutover(membership: Membership, actorId: string, key: string, headroom: number, job: TeamCutoverJob) {
    const workspaceId = membership.workspaceId;
    try {
      // The read runs under what the workspace's own syncs run under (its stored import choice, else what it has always got): without its
      // sync status it fell back to the defaults of a FIRST import (open and recent only), so older issues were not refreshed.
      const before = await this.readLinear(workspaceId);
      // The last Linear read of this team. Throws on an unverifiable read, with the state still `linear`; a read that came back SHORT is saved first.
      // An import run, like every other read of Linear: Slack subscriptions post nothing for it and history counts it as an import.
      const summary = await runAsImportRun(() => this.runSync(membership, actorId, {
        only: [key], status: before.sync_status, keepShortRead: true,
        onProgress: ({ issues_total, issues_written }) => this.patchCutover(workspaceId, key, (j) => ({ ...j, progress: { stage: 'writing', issues_total, issues_written, updated_at: new Date().toISOString() } })),
      }));
      await this.patchCutover(workspaceId, key, (j) => ({ ...j, progress: { stage: 'finishing', issues_total: j.progress?.issues_total ?? summary.issues, issues_written: summary.issues, updated_at: new Date().toISOString() } }));
      const after = await this.readLinear(workspaceId);
      const issuesDb = await this.issuesDatabaseOfTeam(workspaceId, after, key);
      let counter: TeamOwnershipEntry['counter'];
      if (issuesDb) {
        const was = issuesDb.recordCounter;
        const res = (await this.db.execute(sql`
          UPDATE databases SET record_counter = GREATEST(record_counter, coalesce((SELECT max(number) FROM records WHERE database_id = ${issuesDb.id}), 0)) + ${headroom}
           WHERE id = ${issuesDb.id} RETURNING record_counter`)) as unknown as { rows?: Array<{ record_counter: number }> };
        counter = { database_id: issuesDb.id, before: was, after: res.rows![0]!.record_counter, headroom };
      }
      const perTeam = summary.per_team.find((t) => t.key === key);
      // Taken AFTER the final read: what that read wrote is Linear's, not an edit made here, so a hand-back right after counts none of it.
      const cutAt = new Date().toISOString();
      const entry: TeamOwnershipEntry = {
        owner: 'storyos', changed_at: cutAt, changed_by: actorId, cut_over_at: cutAt,
        final_sync: { mode: summary.mode, issues: summary.issues, linear_issue_total: perTeam?.linear_issue_total ?? null },
        ...(counter ? { counter } : {}),
      };
      const skipped = summary.skipped_issues.map(({ identifier, holder_title }) => ({ identifier, holder_title }));
      const settled = await this.readLinear(workspaceId);
      // A failure this very cutover recorded in sync health on an earlier try is over: a team that is cut over is not an unhealthy mirror.
      const staleError = settled.sync_status?.last_error?.startsWith(`Cutover of ${key} failed`) === true;
      const health: LinearSyncStatus | undefined = settled.sync_status && staleError ? (({ last_error: _e, last_error_at: _a, ...rest }) => rest)(settled.sync_status) : settled.sync_status;
      await this.writeLinear(workspaceId, {
        ...settled,
        ...(health ? { sync_status: health } : {}),
        team_ownership: { ...settled.team_ownership, [key]: entry },
        team_cutover: { ...settled.team_cutover, [key]: { state: 'done', started_at: job.started_at, requested_by: job.requested_by, finished_at: cutAt, ...(skipped.length > 0 ? { skipped_issues: skipped } : {}) } },
      });
      await recordLinearOwnershipEvent(this.db, { workspaceId, teamKey: key, from: 'linear', to: 'storyos', spaceId: after.team_spaces?.[key]?.space_id, extra: { final_sync: entry.final_sync, counter_headroom: headroom, ...(skipped.length > 0 ? { skipped_issues: skipped.map((s) => s.identifier) } : {}) } });
      return { team_key: key, owner: 'storyos' as const, cut_over_at: cutAt, final_sync: entry.final_sync, ...(counter ? { counter } : {}), ...(skipped.length > 0 ? { skipped_issues: skipped } : {}), ...('warnings' in summary ? { warnings: summary.warnings } : {}) };
    } catch (error) {
      await this.recordCutoverFailure(membership, actorId, key, job, error);
      throw error;
    }
  }

  /**
   * Ticket #1424 - a cutover that did not complete says so in THREE places, each in its own try so one failing cannot hide the others: the
   * team's cutover status (`failed` + why, which is what the page and the API read), the sync health (`last_error`, which used to read
   * "none" after a failed cutover), and the audit log. The owner is not touched: it is still `linear`. Never silent.
   */
  private async recordCutoverFailure(membership: Membership, actorId: string, key: string, job: TeamCutoverJob, error: unknown) {
    const workspaceId = membership.workspaceId;
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    const at = new Date().toISOString();
    try {
      const fresh = await this.readLinear(workspaceId);
      const was = fresh.team_cutover?.[key];
      await this.writeLinear(workspaceId, {
        ...fresh,
        sync_status: { ...fresh.sync_status, last_error: `Cutover of ${key} failed: ${message}`.slice(0, 500), last_error_at: at },
        team_cutover: { ...fresh.team_cutover, [key]: { state: 'failed', started_at: job.started_at, requested_by: job.requested_by, finished_at: at, error: message, ...(was?.progress ? { progress: was.progress } : {}) } },
      });
    } catch (writeError) {
      this.logger.error(`linear cutover of ${key} for ${workspaceId} failed (${message}) and its failure could not be recorded in the settings: ${String(writeError)}`);
    }
    try {
      const space = (await this.readLinear(workspaceId)).team_spaces?.[key]?.space_id;
      await recordLinearOwnershipFailure(this.db, { workspaceId, teamKey: key, to: 'storyos', spaceId: space, error: message });
    } catch (auditError) {
      this.logger.error(`linear cutover of ${key} for ${workspaceId} failed and the audit event could not be written: ${String(auditError)}`);
    }
    await this.notifications
      .notify({ workspaceId, actorId, type: 'connection_error', recipients: [actorId], snippet: `Linear cutover of ${key} failed: ${message.slice(0, 160)}`, allowSelf: true })
      .catch(() => undefined);
  }

  /** Progress that must not break a run: a failed status write is logged, never thrown. */
  private async patchSyncStatus(workspaceId: string, change: (status: LinearSyncStatus) => LinearSyncStatus) {
    try {
      const now = await this.readLinear(workspaceId);
      await this.writeLinear(workspaceId, { ...now, sync_status: change({ ...now.sync_status }) });
    } catch (error) {
      this.logger.warn(`linear sync status write for ${workspaceId} failed: ${String(error)}`);
    }
  }

  /** Ticket #1392 — every request of a run goes through the retry policy; the wait is shown in the sync health while it lasts. */
  private runFetcher(workspaceId: string): LinearFetcher {
    return withLinearResilience(this.fetcher, {
      sleep: this.sleep, now: this.clock, random: this.random, signal: this.shutdown.signal, requestsPerMinute: this.requestsPerMinute,
      onWait: (wait) => this.patchSyncStatus(workspaceId, (status) => {
        const rest: LinearSyncStatus = { ...status };
        delete rest.waiting;
        return wait ? { ...rest, waiting: { resume_at: new Date(wait.resumeAtMs).toISOString(), since: new Date(this.clock()).toISOString(), code: wait.code, message: wait.message } } : rest;
      }),
    });
  }

  /**
   * Ticket #1393 - what a workspace imports when nobody says: the stored choice if an admin made one; otherwise, for a workspace that
   * already imported under the old importer (a successful run on record), EVERYTHING with history - what it has been getting, so an
   * upgrade does not quietly stop refreshing its older issues; otherwise the defaults (open + recent, no history).
   */
  private baselineImportOptions(settings: LinearSettings, status?: LinearSyncStatus): ResolvedLinearImportOptions {
    if (settings.import_options) return { scope: settings.import_options.scope, include_history: settings.import_options.include_history };
    return status?.last_success_at ? LEGACY_IMPORT_OPTIONS : DEFAULT_LINEAR_IMPORT_OPTIONS;
  }

  private async runSync(
    membership: Membership,
    actorId: string,
    run: {
      scheduled?: boolean; status?: LinearSyncStatus; only?: string[]; startedAt?: string; options?: LinearImportOptions;
      /** Ticket #1424 - the cutover's final read: a read that came back short is still WRITTEN (what it read is real), and then refused. */
      keepShortRead?: boolean;
      /** Ticket #1424 - told how far the writes of the team have got, so a background job can show progress. A failing callback never stops the run. */
      onProgress?: (progress: { issues_total: number; issues_written: number }) => Promise<void>;
    } = {},
  ) {
    const fetcher = this.runFetcher(membership.workspaceId);
    const fetchedTeams = await this.fetchTeams(membership.workspaceId, { forSync: true, fetcher });
    const { apiKey, settings, notVisible } = fetchedTeams;
    // Ticket #1478 (part 2): copies the Linear-hosted images of every description, comment and document this run writes (linear-import-images.ts).
    const images = new ImportImages({ db: this.db, copier: this.imageCopy, workspaceId: membership.workspaceId, actorId, apiKey, cap: this.imageCopyCap });
    // Ticket #1370 — a team StoryOS owns is not synced: not read, not written, not marked. `only` is the cutover's own final read of
    // ONE team that is still Linear's; it narrows the run, it never widens it past the ownership guard below.
    const skippedStoryosOwned = run.only ? [] : storyosOwnedKeys(settings, fetchedTeams.teams.map((t) => t.key));
    const teams = fetchedTeams.teams.filter((t) => (run.only ? run.only.includes(t.key) : !skippedStoryosOwned.includes(t.key)));
    // Ticket #1393 - the scope and history this run uses. An unfinished import continues under the choice it started with; a request that
    // asks for DIFFERENT ones is a different import and starts over. A field the request leaves out comes from the stored choice (or
    // the baseline above), never from a half-finished import it is not continuing.
    const resumable = !run.only;
    const prior = resumable ? run.status?.resume : undefined;
    const priorOptions = prior ? (prior.options ?? LEGACY_IMPORT_OPTIONS) : undefined;
    const continuesPrior = Boolean(priorOptions) && sameImportOptions(resolveLinearImportOptions(run.options, priorOptions), priorOptions!);
    const options: ResolvedLinearImportOptions = continuesPrior ? priorOptions! : resolveLinearImportOptions(run.options, this.baselineImportOptions(settings, run.status));
    const chosenNow = run.options !== undefined && (run.options.scope !== undefined || run.options.include_history !== undefined);
    // Remembered when an admin chose (a manual run that sent options), and when the FIRST import of a workspace ran under the defaults - so the
    // scheduled mirror and a later run that sends nothing follow what the import actually used. Never for a workspace that imported before the
    // choice existed: it stays on what it has always got until someone chooses, and `chosen` stays false.
    const firstEver = !settings.import_options && !run.status?.last_success_at;
    if (!run.only && ((chosenNow && !run.scheduled) || firstEver) && !(settings.import_options && sameImportOptions(settings.import_options, options))) {
      await this.writeLinear(membership.workspaceId, { ...(await this.readLinear(membership.workspaceId)), import_options: { ...options, set_at: new Date(this.clock()).toISOString(), set_by: actorId } });
    }
    // #1027 - a manual Import is always a full read; only a scheduled run with a trustworthy cursor reads just the changes.
    // Ticket #1393 - and only while the scope/history are the ones the last successful run read under (a run from before the choice read everything).
    const plan = planSyncMode(run.status, new Date(), teams.map((t) => t.key), Boolean(run.scheduled), sameImportOptions(run.status?.synced_options ?? LEGACY_IMPORT_OPTIONS, options));
    const incremental = plan.mode === 'incremental';
    setImportRunMode(plan.mode); // #1377
    // Ticket #1392 - an earlier run of this import that stopped partway (rate limit, outage, one team failing) recorded which teams it
    // finished. Those are not read again. It is only continued while fresh, and an incremental partial run never stands in for a full read.
    const resuming = Boolean(prior)
      && continuesPrior
      && this.clock() - new Date(prior!.started_at).getTime() < RESUME_MAX_AGE_HOURS * 3_600_000
      && (prior!.mode === 'full' || (plan.mode === 'incremental' && prior!.since === plan.since));
    // Ticket #1393 - where the "recent" window starts. Fixed for the whole of one import (a resumed import keeps its own), so the first team and
    // the last are cut at the same instant even when a pause sits between them. Scope `all` has none.
    const scopeStart = options.scope === 'all' ? undefined : (resuming && prior!.cutoff ? prior!.cutoff : cutoffFor(options.scope, this.clock()));
    const resumeState: LinearResumeState = resuming
      ? { ...prior!, options, cutoff: scopeStart, teams: teams.map((t) => t.key), completed: { ...prior!.completed } }
      : { options, cutoff: scopeStart, started_at: run.startedAt ?? new Date(this.clock()).toISOString(), mode: plan.mode, since: plan.since, teams: teams.map((t) => t.key), completed: {} };
    const summary = {
      dry_run: false,
      mode: plan.mode, issues: 0, sprints: 0, projects: 0, labels: 0, teams: teams.map((t) => t.key),
      /** Ticket #1393 - what this run imported: the scope, whether history was requested, and where the "recent" window began (null for everything). */
      options: { scope: options.scope, include_history: options.include_history, recent_days: scopeStart ? LINEAR_RECENT_DAYS : null, cutoff: scopeStart ?? null },
      /** Ticket #1392 — teams an earlier unfinished run had already imported, which this run did not read or write again. Null = a fresh run. */
      resumed: resuming ? { started_at: resumeState.started_at, skipped_teams: [] as string[] } : null,
      /** Ticket #1370 — teams StoryOS owns: left out of this run entirely (not read, not written). */
      skipped_storyos_owned: skippedStoryosOwned,
      /** #902 — per team, what was fetched against what Linear says it has. A mismatch never gets this far (it throws). */
      per_team: [] as Array<{ key: string; issues_fetched: number; linear_issue_total: number | null }>,
      /** #904 — issues mapped to a State by anything other than their own status name. Always 0: a non-zero would have thrown. */
      fallback_mapped: 0,
      /** #903 — fetched = created + already_present, checked below; a gap throws. Not compared with a Linear-side total (Linear reports none). */
      comments: { fetched: 0, created: 0, already_present: 0 },
      /** #906 — descriptions whose Linear text changed after import: new text stored, StoryOS body untouched. */
      drift_flagged: 0,
      /** #955 — existing Issues databases whose `linear_description` this sync hid on the record page (once; empty when nothing changed). */
      description_hidden_in: [] as string[],
      /** #906 — mirrored issues Linear no longer returns (archived, deleted, moved out): marked, never deleted. */
      left_scope: 0,
      /** Ticket #1393 - false when the read could not tell "gone" from "not asked for" (a filtered scope, or an incremental read), so `left_scope` is 0 by construction, not by finding. */
      left_scope_checked: !(plan.mode === 'incremental' || scopeStart !== undefined),
      /** #1365 — per team, what the relations came to and what was NOT imported (cross-team, unplaced, unknown type), and the Duplicate state check. */
      relations: { cross_team_policy: CROSS_TEAM_RELATION_POLICY as string, cross_team_total: 0, per_team: [] as Array<{ key: string; duplicate_state: DuplicateStateReport } & RelationReport> },
      /** Ticket #1367 — per team: written under Linear's own numbers (with the identifier prefix), or kept in import order, and why. */
      numbering: [] as Array<{ key: string; mode: 'linear_numbers' | 'import_order'; identifier_prefix: string | null; note?: string }>,
      /** Ticket #1367 — issues whose created/updated times were set to Linear's. */
      dates_stamped: 0,
      /** Ticket #1367 — state changes kept as history rows at their real times (replaces the imported rows of the issues read; people's own are untouched). */
      history: { issues: 0, rows: 0, skipped_unknown_state: 0, kept: true, /** Ticket #1393 - whether this run was asked to fetch history at all (off by default). `kept` is the plan's say. */ requested: options.include_history },
      /** Ticket #1367 — people matched to members by email; every one that did not match is listed, never dropped. */
      members: { assignees: null as ReturnType<MemberMatcher['report']> | null, comment_authors: null as ReturnType<MemberMatcher['report']> | null },
      /** Ticket #1367 — private teams imported into restricted spaces, who got a grant and who could not be matched. */
      private_teams: [] as Array<{ key: string; space_id: string; granted: number; unmatched_total: number; unmatched: Array<{ name: string; email: string | null }> }>,
      /** Ticket #1367 — configured team keys this API key cannot see. */
      teams_not_visible: notVisible,
      /** Ticket #1367 — comments already imported under the sync account that were re-authored as the member (never re-created). */
      comments_reauthored: 0,
      /** Ticket #1364 — milestones read from Linear and written; `distinct` is the number to compare with Linear's own. */
      milestones: newMilestoneSummary(),
      /** Issues not imported because their Linear number is already held by another record (made in StoryOS, or in the trash). */
      skipped_issues: [] as Array<{ identifier: string; holder_title: string; reason: string }>,
      /** Comments on such issues (this run's, or ones an earlier run left out): not imported, each one warned. Not part of `comments.fetched`. */
      comments_left_out: 0,
    };
    const milestonesSeen = new Set<string>();
    // Ticket #1392 — teams are read and written ONE AT A TIME: a team's reads are all checked (count against Linear's own total, every
    // connection paged to the end) before that team's first write, so a short or rate-limited read still leaves THAT team untouched, but
    // the teams already done are kept and remembered, and the next run continues from the first one that is not. (Before this, every
    // team was read before any was written, so one rate-limited read threw away every team's reads and a re-run started over.)
    const keepsHistory = await this.importHistory.keepsFieldHistory(membership.workspaceId);
    summary.history.kept = keepsHistory;
    const readTeam = async (team: LinearTeam) => {
      const data = await fetchTeamData(fetcher, apiKey, team, { since: plan.since, scopeCutoff: scopeStart, allowShortRead: run.keepShortRead === true, recountOnMismatch: run.keepShortRead === true });
      // Ticket #1393 - under a filtered scope everything that follows is asked for EXACTLY the issues just read (by id), never for whatever a
      // filter would match a moment later: relations, history and attachments are never fetched for an issue outside the scope.
      const inScope = scopeStart ? data.issues.nodes.map((i) => i.id) : undefined;
      // #1365 - relations are read and verified here too, before anything is written (a full read must cover every issue read).
      const relations = await fetchTeamRelations(fetcher, apiKey, team, { since: plan.since, expectIssues: incremental ? undefined : data.issues.nodes.length, ids: inScope });
      // Ticket #1367 - the rest of what the writes need: issue history (only when it was asked for AND the plan keeps field history at all) and, for a private team, its members.
      const history = keepsHistory && options.include_history ? await fetchTeamIssueHistory(fetcher, apiKey, team, { since: plan.since, ids: inScope }) : undefined;
      const members = team.private === true ? await fetchTeamMembers(fetcher, apiKey, team) : [];
      // Ticket #1366 - the team's attachments.
      const attachments = await fetchTeamAttachments(fetcher, apiKey, team, { since: plan.since, ids: inScope });
      return { data, relations, history, members, attachments };
    };
    const crossTeamEdges = new Map<string, string>();
    const directory = await this.memberDirectory(membership.workspaceId);
    const assigneeMatcher = new MemberMatcher(directory);
    const authorMatcher = new MemberMatcher(directory);
    // Ticket #1366 — documents are workspace-wide: read once, up front (a failure here writes nothing).
    const extras = new DocumentRun(await fetchWorkspaceDocuments(fetcher, apiKey, { since: plan.since }));
    // Failed links used to be silently swallowed (`.catch(() => undefined)`) —
    // every importer had that bug (ADR-0013). RelationLinkerService turns a
    // failure into a warning instead, collected here without changing the
    // summary's existing counted fields.
    const linkWarnings: string[] = [];

    let currentTeam = '';
    try {
    for (const team of teams) {
      if (resuming && resumeState.completed[team.key]) {
        summary.resumed!.skipped_teams.push(team.key);
        continue;
      }
      currentTeam = team.key;
      // Ticket #1370 — the write-path guard, read fresh before ANY write to this team: the partition above is decided from the settings
      // read at the start of the run, and this is the check that still holds for a run handed the team anyway, or one that began before
      // the switch was thrown. Nothing below this line runs for a team StoryOS owns.
      if (teamOwnership(await this.readLinear(membership.workspaceId), team.key).owner === 'storyos') {
        throw new ConflictException(`${team.key} is owned by StoryOS (cut over): the Linear sync never writes its records. Nothing was written.`);
      }
      const { data, relations: relationRows, history: historyRows, members: teamMembers, attachments: teamAttachments } = await readTeam(team);
      summary.per_team.push({ key: team.key, issues_fetched: data.issues.nodes.length, linear_issue_total: data.issueTotal });
      await run.onProgress?.({ issues_total: data.issues.nodes.length, issues_written: 0 }).catch(() => undefined);
      const { space, issuesDb, projectsDb, sprintsDb, labelsDb, labelsFieldId, descriptionHidden } = await this.ensureTeamPack(membership, team, data.states.nodes, linkWarnings, settings);
      if (descriptionHidden) summary.description_hidden_in.push(`${team.name} (Linear) / ${issuesDb.name} (${issuesDb.id})`);
      // #1365 — the three self relations (older mirrors have none) and the Duplicate state's category.
      const relationFields = await ensureRelationFields(this.db, this.relationsService, membership, issuesDb.id, linkWarnings);
      const duplicateState = await ensureDuplicateStateCategory(this.db, this.fields, issuesDb.id, data.states.nodes);
      await this.rememberTeamSpace(membership.workspaceId, team.key, space.id);
      // A private team's members are let in BEFORE any record is written; the space was created (or closed) restricted already.
      if (team.private === true) {
        const grants = await this.grantPrivateTeam(membership.workspaceId, space.id, teamMembers, assigneeMatcher, directory, actorId);
        summary.private_teams.push({ key: team.key, space_id: space.id, ...grants });
      }
      const writable = await this.ensureIssueFields(issuesDb.id, team.key, linkWarnings);
      // Ticket #1364 — the team's Milestones database (added to a mirror that predates it) and the Issue → Milestone relation.
      const milestoneDeps = {
        db: this.db, databases: this.databasesService, fields: this.fields, records: this.recordsService, relations: this.relationsService, relationLinker: this.relationLinker,
        upsert: (databaseId: string, linearId: string, values: Record<string, unknown>) => this.upsertByLinearId(membership, databaseId, linearId, values, actorId),
        describe: (databaseId: string, recordId: string, markdown: string | null) => this.importDescription(membership.workspaceId, databaseId, recordId, markdown, actorId, images),
      };
      const milestonesPack = await ensureMilestonesPack(milestoneDeps, membership, issuesDb, projectsDb);

      const issueDefs = await this.recordsService.fieldDefs(issuesDb.id);
      const stateOptions = await this.selectLabelMap(issuesDb.id, 'state');
      const priorityOptions = await this.selectLabelMap(issuesDb.id, 'priority');

      // Labels → their own database (team labels + any label seen on an issue), deduped by id.
      const labelById = new Map<string, LinearLabel>();
      for (const l of data.labels.nodes) labelById.set(l.id, l);
      for (const issue of data.issues.nodes) for (const l of issue.labels.nodes) if (!labelById.has(l.id)) labelById.set(l.id, l);
      const labelRecordIds = new Map<string, string>();
      for (const label of labelById.values()) {
        const id = await this.upsertByLinearId(membership, labelsDb.id, label.id, {
          name: label.name,
          color: label.color ?? null,
        }, actorId);
        labelRecordIds.set(label.id, id);
        summary.labels++;
      }

      const sprintIds = new Map<string, string>();
      for (const cycle of data.cycles.nodes) {
        const id = await this.upsertByLinearId(membership, sprintsDb.id, cycle.id, {
          name: cycle.name || `Cycle ${cycle.number}`,
          number: cycle.number,
          start_date: cycle.startsAt ? cycle.startsAt.slice(0, 10) : null,
          end_date: cycle.endsAt ? cycle.endsAt.slice(0, 10) : null,
        }, actorId);
        sprintIds.set(cycle.id, id);
        summary.sprints++;
      }

      const projectIds = new Map<string, string>();
      const projectState = await this.projectStateWriter(projectsDb.id);
      for (const project of data.projects.nodes) {
        const id = await this.upsertByLinearId(membership, projectsDb.id, project.id, {
          name: project.name,
          state: await projectState(project.state),
          target_date: project.targetDate,
          url: project.url,
        }, actorId);
        await this.importDescription(membership.workspaceId, projectsDb.id, id, project.description, actorId, images);
        projectIds.set(project.id, id);
        summary.projects++;
      }

      // Ticket #1364 — after the projects (a milestone links to its project), before the issues (an issue links to its milestone).
      const milestoneResult = await syncTeamMilestones(milestoneDeps, membership, actorId, { team, pack: milestonesPack, milestones: data.milestones, projectIds, warnings: linkWarnings });
      const milestoneTally = newMilestoneTally();

      const relationField = (apiName: string) =>
        issueDefs.find((d) => d.type === 'relation' && d.api_name === apiName);
      const sprintField = relationField('sprint');
      const projectField = relationField('project');
      const parentField = relationField('parent_issue');
      const milestoneField = relationField('milestone');
      const issuesLabelsField = labelsFieldId ? { id: labelsFieldId } : undefined;

      // What is already mirrored (one paged read), for drift detection and for spotting issues that have left scope.
      const mirrored = await this.loadMirror(issuesDb.id, actorId);
      const numbering = await this.resolveNumbering(membership, team, issuesDb, mirrored, data.issues.nodes, linkWarnings);
      summary.numbering.push({ key: team.key, ...numbering });
      const stateFieldId = issueDefs.find((d) => d.api_name === 'state')?.id;
      const stateHistory: Array<{ recordId: string; changes: Array<{ at: Date; actorUserId: string | null; oldValue: string | null; newValue: string }> }> = [];
      const issueIds = new Map<string, string>();
      // An issue this mirror does not hold yet would be CREATED at Linear's number. When another record already holds that number (one
      // made in StoryOS, or one in the trash) the create refuses, and before this one refusal stopped the whole team on every run. Such
      // an issue is left out and listed instead; the holder is not touched, renumbered or linked, and numbers are still never reused.
      const numberHeld = numbering.mode === 'linear_numbers'
        ? await this.recordsService.numberHolders(issuesDb.id, data.issues.nodes.filter((i) => !mirrored.has(i.id)).map((i) => linearIssueNumber(i, team.key)))
        : new Map<number, { title: string; inTrash: boolean }>();
      // Left out by an earlier run and not read again by this one (an incremental read skips an unchanged issue): its comments and
      // attachments still have nowhere to go. Linear id -> identifier; this run's own left-out issues are added below.
      const leftOut = new Map((run.status?.skipped_issues ?? []).filter((s) => s.team === team.key).map((s) => [s.linear_id, s.identifier] as const));
      for (const issue of data.issues.nodes) leftOut.delete(issue.id);
      const teamSkips: SkippedLinearIssue[] = [];
      for (const issue of data.issues.nodes) {
        const holder = mirrored.has(issue.id) ? undefined : numberHeld.get(linearIssueNumber(issue, team.key));
        if (holder) {
          leftOut.set(issue.id, issue.identifier);
          const reason = `number ${linearIssueNumber(issue, team.key)} is already held by ${holder.inTrash ? 'a record in the trash' : 'another record'}, and an import never reuses or overwrites a number`;
          teamSkips.push({ linear_id: issue.id, team: team.key, identifier: issue.identifier, holder_title: holder.title, reason });
          summary.skipped_issues.push({ identifier: issue.identifier, holder_title: holder.title, reason });
          linkWarnings.push(`team ${team.key}: ${issue.identifier} was not imported: ${reason} (held by "${holder.title}")`);
          continue;
        }
        const descriptionValues = await this.descriptionValues(mirrored.get(issue.id), issue.description ?? '');
        if (descriptionValues.description_drift === true) summary.drift_flagged++;
        // Ticket #1367 — Linear owns these until cutover, so each sync sets them to Linear's. A date Linear does not return at all
        // (undefined, as opposed to null = "none") is left alone.
        const dated: Record<string, unknown> = {};
        const day = (key: string, v: string | null | undefined) => {
          if (v !== undefined && writable.has(key)) dated[key] = linearDay(v);
        };
        day('started', issue.startedAt);
        day('completed', issue.completedAt);
        day('due_date', issue.dueDate);
        // The assignee as a MEMBER, by email. A person who cannot be matched is not dropped and not guessed at: the field is cleared
        // (Linear says someone else holds it) and their name stays in `assignee_name`, and the run report lists them.
        const person = issue.assignee;
        const memberId = person ? assigneeMatcher.match(person) : null;
        const assigned: Record<string, unknown> = !person
          ? { assignee_name: null, ...(writable.has('assignee') ? { assignee: null } : {}) }
          : writable.has('assignee')
            ? { assignee: memberId, assignee_name: memberId ? null : person.name }
            : { assignee_name: person.name };
        const id = await this.upsertByLinearId(membership, issuesDb.id, issue.id, {
          ...descriptionValues,
          ...dated,
          ...assigned,
          name: issue.title,
          identifier: issue.identifier,
          state: statusOptionId(stateOptions, issue.state.name),
          linear_status: issue.state.name,
          priority: issue.priority ? pickOption(priorityOptions, PRIORITY_MAP[issue.priority]) : null,
          estimate: issue.estimate,
          url: issue.url,
        }, actorId, { source: 'import', ...(numbering.mode === 'linear_numbers' ? { number: linearIssueNumber(issue, team.key) } : {}) });
        await this.importDescription(membership.workspaceId, issuesDb.id, id, issue.description, actorId, images);
        issueIds.set(issue.id, id);
        summary.issues++;
        if (run.onProgress && summary.issues % CUTOVER_PROGRESS_EVERY === 0) await run.onProgress({ issues_total: data.issues.nodes.length, issues_written: summary.issues }).catch(() => undefined);
        // The record's own dates are Linear's, stamped after the write (an update bumps updated_at itself).
        const createdAt = linearTime(issue.createdAt);
        const updatedAt = linearTime(issue.updatedAt);
        if (createdAt || updatedAt) {
          await this.importHistory.stampTimes(issuesDb.id, id, { createdAt, updatedAt });
          summary.dates_stamped++;
        }
        const entries = historyRows?.get(issue.id);
        if (entries && stateFieldId) {
          const { rows, skipped } = stateHistoryRows(entries, stateOptions, (p) => assigneeMatcher.find(p));
          summary.history.skipped_unknown_state += skipped;
          stateHistory.push({ recordId: id, changes: rows.map((r) => ({ at: r.at, actorUserId: r.actorUserId, oldValue: r.oldValue, newValue: r.newValue })) });
        }

        // #1103 — Linear OWNS these links, so each sync sets them to Linear's set (a dropped label, a changed cycle or project
        // is unlinked). `null` = Linear names something we cannot place (not imported), which is not the same as "none":
        // leave the existing link alone rather than clear it.
        const own = async (field: { id: string } | undefined, targets: string[] | null) => {
          if (!field || targets === null) return;
          const failure = await this.relationLinker.set(membership.workspaceId, issuesDb.id, id, field.id, targets, actorId);
          if (failure) linkWarnings.push(failure);
        };
        const one = (linearId: string | undefined, known: Map<string, string>): string[] | null => {
          if (!linearId) return [];
          const target = known.get(linearId);
          return target ? [target] : null;
        };
        await own(sprintField, one(issue.cycle?.id, sprintIds));
        await own(projectField, one(issue.project?.id, projectIds));
        await own(milestoneField, milestoneTargets(issue.projectMilestone?.id, milestoneResult.ids, milestoneTally));

        // Link the issue to its label records (many-to-many).
        const labelTargets = issue.labels.nodes.map((l) => labelRecordIds.get(l.id));
        const labelsPlaced = labelTargets.every((v): v is string => Boolean(v));
        await own(issuesLabelsField, labelsPlaced ? (labelTargets as string[]) : null);
      }

      // Ticket #1367 — the state changes, as history rows at their real times. After the loop, in bulk: replacing a record's imported rows
      // is one statement per chunk rather than one per issue.
      if (stateFieldId && stateHistory.length > 0) {
        summary.history.rows += await this.importHistory.replaceImportedFieldHistory(membership.workspaceId, issuesDb.id, stateFieldId, stateHistory);
        summary.history.issues += stateHistory.length;
      }

      addTeamMilestones(summary.milestones, milestonesSeen, team, data.milestones, milestoneResult, milestoneTally);
      if (milestoneTally.unplaced > 0) {
        linkWarnings.push(`team ${team.key}: ${milestoneTally.unplaced} issue(s) name ${milestoneTally.unplacedIds.size} milestone(s) this read did not return — their milestone link was left as it was`);
      }

      // #906 — an issue we mirrored that Linear no longer returns (archived, deleted, moved out of the chosen teams) is
      // MARKED, never deleted: agents may hold work against it. The read above passed the count check, so "absent" is
      // reliable. It reverts by itself if the issue comes back (the upsert rewrites linear_status).
      const fetchedIds = new Set(data.issues.nodes.map((i) => i.id));
      // An incremental read returns only what changed, so "absent" proves nothing: the daily full read does this.
      // Ticket #1393 - nor does a read under a filtered scope: an issue it did not return may simply be outside the window.
      for (const [linearId, prior] of summary.left_scope_checked && !data.short ? mirrored : []) {
        if (fetchedIds.has(linearId) || prior.linearStatus?.startsWith(LEFT_SCOPE_PREFIX)) continue;
        await this.recordsService.update(
          membership.workspaceId, issuesDb.id, prior.id,
          { linear_status: `${LEFT_SCOPE_PREFIX} · ${new Date().toISOString().slice(0, 10)}` },
          actorId, 0, 'automation',
        );
        summary.left_scope++;
      }

      // #903 — comments, in the order they were written. Each keeps its real author, time and body.
      const commentRows = [...data.comments.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      for (const c of commentRows) {
        // #1027 — on an incremental read a comment can belong to an issue that did not change: place it through the mirror.
        const recordId = issueIds.get(c.issue!.id) ?? (incremental ? mirrored.get(c.issue!.id)?.id : undefined);
        // A comment on a left-out issue (this run's, or an earlier run's that this incremental read did not read again) has nowhere to
        // go: warned and counted apart, never a reason to stop the team. Not read as fetched.
        const leftOutIdentifier = recordId ? undefined : leftOut.get(c.issue!.id);
        if (leftOutIdentifier) {
          summary.comments_left_out++;
          linkWarnings.push(`team ${team.key}: comment ${c.id} on ${leftOutIdentifier} was not imported: that issue is left out because another record holds its number`);
          continue;
        }
        if (!recordId) throw new UnprocessableEntityException(`Comment ${c.id} belongs to an issue that was not imported`);
        // #907 — a comment WE pushed to Linear must not come back as a second copy. Two independent guards: its Linear id is
        // recorded in the outbox, and its first line ends "· via StoryOS". Either one is enough; both is the point.
        if (await this.isOurOwnPush(c)) {
          summary.comments.fetched++;
          summary.comments.already_present++;
          continue;
        }
        const author = c.user?.name ?? c.botActor?.name ?? c.externalUser?.name ?? 'Unknown author';
        // Ticket #1367 — a comment by someone who maps to a member (by email) is AUTHORED as them, with no "(from Linear)" header
        // needed; anyone else (a bot, an external user, an unmatched person) keeps the sync account as author and the header.
        const person = c.user ?? c.externalUser;
        const memberId = person ? authorMatcher.match(person) : null;
        const header = { type: 'paragraph', content: [{ type: 'text', text: `${author} · ${c.createdAt.slice(0, 16).replace('T', ' ')} UTC (from Linear)`, styles: { bold: true } }] };
        // Ticket #1478 (part 2): a comment already imported is not written again, so its images are not fetched again either.
        const body = c.body && c.body.includes('uploads.linear.app') && !(await this.commentsService.hasExternal(recordId, c.url))
          ? await images.blocks(c.body, { databaseId: issuesDb.id, recordId, kind: 'comment' })
          : markdownToBlocks(c.body ?? '');
        const outcome = await this.commentsService.importExternal(recordId, actorId, memberId ? body : [header, ...body], new Date(c.createdAt), c.url, memberId);
        summary.comments.fetched++;
        if (outcome === 'created') summary.comments.created++;
        else summary.comments.already_present++;
        if (outcome === 'reauthored') summary.comments_reauthored++;
      }

      // parents in a second pass — a parent can appear later in the feed
      if (parentField) {
        for (const issue of data.issues.nodes) {
          const child = issueIds.get(issue.id);
          const parent = issue.parent ? (issueIds.get(issue.parent.id) ?? (incremental ? mirrored.get(issue.parent.id)?.id : undefined)) : undefined;
          // #1103 — a parent Linear no longer has is unlinked; one we cannot place (not imported) is left as it was.
          if (!child || (issue.parent && !parent)) continue;
          const failure = await this.relationLinker.set(membership.workspaceId, issuesDb.id, child, parentField.id, parent ? [parent] : [], actorId);
          if (failure) linkWarnings.push(failure);
        }
      }

      // #1365 — relations, last: every issue of the team now has a record, so both ends of an edge can be placed. Linear OWNS these
      // links (the #1103 rule): each issue's six fields are SET to what Linear says, so a relation removed in Linear is removed
      // here and one a person added here that Linear does not have is removed with it. The rest of the plan is in linear-relations.ts.
      const relationReport = emptyRelationReport();
      const recordOf = (linearId: string) => issueIds.get(linearId) ?? mirrored.get(linearId)?.id;
      for (const rel of relationRows) {
        const recordId = recordOf(rel.issueId);
        if (!recordId) continue;
        const planned = planIssueRelations(rel, team.key, (id) => Boolean(recordOf(id)), relationReport, crossTeamEdges);
        for (const role of Object.keys(planned) as Array<keyof typeof planned>) {
          const fieldId = relationFields[role];
          if (!fieldId) continue;
          const failure = await this.relationLinker.set(membership.workspaceId, issuesDb.id, recordId, fieldId, planned[role].map((id) => recordOf(id)!), actorId);
          if (failure) linkWarnings.push(failure);
        }
      }
      summary.relations.per_team.push({ key: team.key, duplicate_state: duplicateState, ...relationReport });
      linkWarnings.push(...relationWarnings(team.key, relationReport));
      // Ticket #1366 — PR links and other attachments, and the project documents. New code, in linear-attachments.service.ts.
      await this.attachmentsAndDocuments.importTeam({
        membership, actorId, teamLabel: team.key, issuesDb, projectsDb,
        issueRecordIds: issueIds, mirrored, projectRecordIds: projectIds, leftOutIssues: leftOut,
        attachments: teamAttachments,
        images,
        documents: documentsForTeam(extras.documents, new Set(projectIds.keys())),
        run: extras,
      });
      // Written with the team, so a later team's failure still keeps what this one left out, and the next incremental run knows it.
      if (teamSkips.length > 0 || (run.status?.skipped_issues ?? []).some((s) => s.team === team.key)) {
        const readIds = new Set(data.issues.nodes.map((i) => i.id));
        await this.patchSyncStatus(membership.workspaceId, (status) => ({ ...status, skipped_issues: mergeSkippedIssues(status.skipped_issues, team.key, readIds, summary.left_scope_checked && !data.short, teamSkips) }));
      }
      // Ticket #1424 - a short read (cutover only) is saved above, and ends HERE: the cutover is refused, naming what was and was not read.
      if (data.short) {
        throw new UnprocessableEntityException(
          `Linear team ${team.key} has ${data.short.total} issues but ${data.short.fetched} were fetched — the ${data.short.fetched} it did read were saved (nothing was marked as gone from Linear), and the cutover was refused. Re-run; if it persists, the team may include archived issues.`,
        );
      }
      if (resumable) {
        // Ticket #1392 — this team is done; written now (not at the end) so a failure on the next one still remembers it.
        resumeState.completed[team.key] = { at: new Date(this.clock()).toISOString(), issues: data.issues.nodes.length };
        await this.patchSyncStatus(membership.workspaceId, (status) => ({ ...status, resume: resumeState }));
      }
    }
    summary.relations.cross_team_total = crossTeamEdges.size;
    } catch (error) {
      // #959 — the integration page shows this text: name the team, so a raw engine message ("unknown field ...") is never
      // the whole story. The status is kept, and a message that already names the team is not prefixed twice.
      if (!currentTeam) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith(`team ${currentTeam}:`)) throw error;
      const wrapped = `team ${currentTeam}: ${message}`;
      if (error instanceof LinearApiError) throw error.withMessage(wrapped); // keeps kind / paused, which the run's status is decided on
      throw error instanceof HttpException ? new HttpException(wrapped, error.getStatus()) : new Error(wrapped);
    }
    summary.members = { assignees: assigneeMatcher.report(), comment_authors: authorMatcher.report() };
    if (notVisible.length > 0) linkWarnings.push(`team keys not visible to this Linear API key (a typo, or a private team it does not belong to): ${notVisible.join(', ')} — they were not imported.`);
    if (summary.comments.fetched !== summary.comments.created + summary.comments.already_present) {
      throw new UnprocessableEntityException(`Comments fetched (${summary.comments.fetched}) do not equal created (${summary.comments.created}) plus already present (${summary.comments.already_present})`);
    }
    // Ticket #1366 — same discipline as the comments above: every attachment and every document lands in exactly one bucket.
    const documents = extras.summary();
    if (attachmentTallyGap(extras.attachments) !== 0) {
      throw new UnprocessableEntityException(`Attachments fetched (${extras.attachments.fetched}) do not equal those imported, refused and failed (${JSON.stringify(extras.attachments)})`);
    }
    if (documentSummaryGap(documents) !== 0) {
      throw new UnprocessableEntityException(`Documents fetched (${documents.fetched}) do not equal those placed, skipped and failed (${JSON.stringify({ ...documents, oversize: documents.oversize.length })})`);
    }
    // Ticket #1390 — what the status outbox holds right now, so a failing or unmapped write-back shows in the numbers an admin already reads after a sync.
    const outbox = (await statusPushCounts(this.db, membership.workspaceId)).total;
    // Ticket #1478 (part 2) - the Linear-hosted images this run copied into StoryOS, and each one that could not be (why, where).
    const imageReport = await images.report();
    await images.audit(imageReport);
    if (imageReport.not_attempted > 0) {
      linkWarnings.push(`${imageReport.not_attempted} Linear-hosted image(s) were not tried (${imageReport.stopped_because ?? 'stopped early'}) and still point at Linear: run POST .../integrations/linear/images/copy to copy them`);
    }
    const withExtras = { ...summary, images: imageReport, attachments: extras.attachments, documents, status_write_back: { pending: outbox.pending, failed: outbox.failed, unmapped: outbox.unmapped } };
    const warnings = [...linkWarnings, ...extras.finish()];
    return warnings.length > 0 ? { ...withExtras, warnings } : withExtras;
  }

  /**
   * #957 — what to write into a Projects database's `State`. A NEW import makes it a select; one imported before
   * that (or converted by a person since) may still be text, or a select whose options came from the distinct values
   * the person had. So: text → the Linear name as is; a choice field → the option with that name, ADDED if the team
   * now has a state the list lacks (never dropped to empty, never mapped to a neighbour by guesswork).
   */
  private async projectStateWriter(projectsDbId: string): Promise<(state: string) => Promise<string | null>> {
    const field = (await this.db.query.fields.findMany({ where: eq(fieldsTable.databaseId, projectsDbId) })).find((f) => f.apiName === 'state' && !f.deletedAt);
    if (!field) return async () => null;
    if (field.type !== 'select' && field.type !== 'workflow') return async (state) => state;
    const options = await this.selectLabelMap(projectsDbId, 'state');
    return async (state) => {
      const known = pickOption(options, projectStateLabel(state)) ?? pickOption(options, state);
      if (known) return known;
      const color = PROJECT_STATE_COLOR[state as keyof typeof PROJECT_STATE_COLOR] ?? 'gray';
      const created = await this.fields.addOption(projectsDbId, field.id, { label: projectStateLabel(state), color, category: PROJECT_STATE_CATEGORY[state as keyof typeof PROJECT_STATE_CATEGORY] });
      options.set(created.label, created.id);
      return created.id;
    };
  }

  private async selectLabelMap(databaseId: string, apiName: string): Promise<Map<string, string>> {
    const rows = await this.db.query.fields.findMany({
      where: and(eq(fieldsTable.databaseId, databaseId), isNull(fieldsTable.deletedAt)),
    });
    const target = rows.find((f) => f.apiName === apiName);
    if (!target) return new Map();
    const options = await this.db.query.selectOptions.findMany({
      where: eq(selectOptions.fieldId, target.id),
    });
    return new Map(options.map((o) => [o.label, o.id]));
  }
}
