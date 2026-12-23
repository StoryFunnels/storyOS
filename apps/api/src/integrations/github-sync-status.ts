/**
 * Ticket #1477 — what the GitHub integration remembers about each tracked repository, and the verdict the settings page reads.
 *
 * Why this exists: the 15-minute reconcile and the manual "Sync" both ran `sync()` and threw its outcome away, so a repository whose
 * sync wrote nothing looked identical to a healthy one (the page said "Working" for a workspace that had never received a PR). The
 * outcome is now stored PER REPOSITORY, in the workspace settings next to `ignored_deliveries` (ticket #828), and the page's verdict is
 * computed here, in code, from those records, so no screen has to re-derive "is it working" from loose fields.
 *
 * Pure functions only (no database, no clock): the service passes `now` in, which is also what lets the tests pin the stale rule.
 */

export type SyncOutcome = 'ok' | 'partial' | 'failed' | 'skipped';
export type SyncTrigger = 'scheduled' | 'manual';

/** What is stored for one repository (key = the repo name as it is selected, `owner/name`). Every field is optional: a record may hold only an event, or only a sync. */
export interface RepoSyncRecord {
  /** The last webhook delivery that reached this workspace for the repo, and its event type. */
  last_event_at?: string;
  last_event?: string;
  /** When the latest sync of this repo started and when it finished (whatever its outcome). */
  last_attempt_at?: string;
  last_finished_at?: string;
  /** The last time the PULL REQUEST leg completed with no failure. This, and nothing else, is what "has synced successfully" means. */
  last_success_at?: string;
  outcome?: SyncOutcome;
  trigger?: SyncTrigger;
  /** The latest run: PR records written (created + updated), how many of those were new, how many failed to write. */
  prs_written?: number;
  prs_created?: number;
  prs_failed?: number;
  issues_written?: number;
  issues_failed?: number;
  /** The run stopped at the page cap: older items than the newest {@link MAX_SYNC_ITEMS} were not read. */
  truncated?: boolean;
  /** Why the PR leg did not fully succeed, and why the issues leg did not. Plain sentences, bounded, never a token or a raw URL. */
  reason?: string | null;
  issues_reason?: string | null;
  consecutive_failures?: number;
}
export type SyncStatusStore = Record<string, RepoSyncRecord>;

/** One page is 100 items and `fetchAllPages` reads at most 20 pages. Kept here so the "truncated" flag and the cap cannot drift apart. */
export const SYNC_PAGE_SIZE = 100;
export const SYNC_MAX_PAGES = 20;
export const MAX_SYNC_ITEMS = SYNC_PAGE_SIZE * SYNC_MAX_PAGES;

/** The reconcile ticks every 15 minutes (github.service.ts). Three missed ticks is "not updating", not "slow". */
export const SYNC_STALE_MS = 45 * 60_000;

/** Bound on what one stored reason may hold: it comes from an upstream error and ends up in the settings JSON and on a page. */
const REASON_MAX = 300;
export const clipReason = (text: string): string => (text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1)}…` : text);

/**
 * A reader's sentence for a failed GitHub call. The status comes from `GitHub API <status> for <path>` (the default fetcher's message);
 * the path is dropped (it names the repo, which the row already shows) and so is anything else the upstream error carried. `leg` says
 * which call it was, because a 403 on the issues call and a 403 on the pull-requests call need different fixes.
 */
export function describeSyncFailure(error: unknown, leg: 'issues' | 'pulls'): string {
  const message = error instanceof Error ? error.message : String(error);
  const status = /GitHub API (\d{3})/.exec(message)?.[1];
  const what = leg === 'issues' ? 'Issues' : 'Pull requests';
  switch (status) {
    case '401':
      return 'GitHub rejected the saved credentials (401). Reconnect GitHub.';
    case '403':
      return `GitHub refused the ${leg === 'issues' ? 'issues' : 'pull requests'} call (403). The connected GitHub App or token probably has no read access to ${what} on this repository.`;
    case '404':
      return `GitHub could not find this repository, or the connection cannot see it (404).`;
    case '410':
      return leg === 'issues' ? 'Issues are turned off on this repository (410).' : 'GitHub says this repository is gone (410).';
    case '429':
      return 'GitHub rate-limited the sync (429). The next run tries again.';
    default:
      return clipReason(status ? `GitHub returned ${status} for the ${leg === 'issues' ? 'issues' : 'pull requests'} call.` : message);
  }
}

export type RepoSyncState = 'never_synced' | SyncOutcome;
export type SyncVerdict = 'not_configured' | 'not_synced' | 'degraded' | 'working';

export interface RepoSyncView {
  repo: string;
  /** `never_synced` until a sync of this repo has finished once; then the outcome of the latest run. */
  state: RepoSyncState;
  /** True once the PR leg has completed cleanly at least once. A repo with `false` here must never be reported as working. */
  ever_synced: boolean;
  last_event_at: string | null;
  last_event: string | null;
  last_attempt_at: string | null;
  last_finished_at: string | null;
  last_success_at: string | null;
  prs_written: number;
  prs_created: number;
  prs_failed: number;
  issues_written: number;
  issues_failed: number;
  truncated: boolean;
  reason: string | null;
  issues_reason: string | null;
  consecutive_failures: number;
}

export interface SyncView {
  /**
   * The ONE verdict. `working` only when every tracked repo has synced cleanly at least once, its latest run was clean, and a sync has
   * finished recently. `not_synced`: some tracked repo has never synced successfully. `degraded`: all have, but the latest run of one
   * failed, was partial or skipped, or no sync has finished lately. `not_configured`: no repository is tracked.
   */
  status: SyncVerdict;
  /** Same as `status === 'working'`, for a caller that only needs the boolean. */
  working: boolean;
  tracked: number;
  /** Tracked repos that have synced cleanly at least once. */
  synced: number;
  /** The newest webhook delivery for any tracked repo, and the newest sync finish across them. */
  last_event_at: string | null;
  last_sync_finished_at: string | null;
  /** PR records the latest run of each tracked repo wrote, summed. */
  prs_written: number;
  /** One sentence for the first thing wrong; null when nothing is. */
  reason: string | null;
  repos: RepoSyncView[];
}

const newest = (values: Array<string | null | undefined>): string | null => {
  let best: string | null = null;
  for (const v of values) if (v && (best === null || Date.parse(v) > Date.parse(best))) best = v;
  return best;
};

/**
 * The page's view of the stored records, for the repositories CURRENTLY tracked. A tracked repo with no record is `never_synced` (it is
 * listed, not omitted: its absence is exactly what must not read as healthy); a record for a repo no longer tracked is not shown.
 */
export function presentSync(tracked: string[], store: SyncStatusStore | undefined, now: Date = new Date()): SyncView {
  const repos: RepoSyncView[] = tracked.map((repo) => {
    const r = store?.[repo] ?? {};
    const finished = r.last_finished_at ?? null;
    return {
      repo,
      state: finished && r.outcome ? r.outcome : 'never_synced',
      ever_synced: Boolean(r.last_success_at),
      last_event_at: r.last_event_at ?? null,
      last_event: r.last_event ?? null,
      last_attempt_at: r.last_attempt_at ?? null,
      last_finished_at: finished,
      last_success_at: r.last_success_at ?? null,
      prs_written: r.prs_written ?? 0,
      prs_created: r.prs_created ?? 0,
      prs_failed: r.prs_failed ?? 0,
      issues_written: r.issues_written ?? 0,
      issues_failed: r.issues_failed ?? 0,
      truncated: Boolean(r.truncated),
      reason: r.reason ?? null,
      issues_reason: r.issues_reason ?? null,
      consecutive_failures: r.consecutive_failures ?? 0,
    };
  });

  const synced = repos.filter((r) => r.ever_synced).length;
  const lastFinished = newest(repos.map((r) => r.last_finished_at));
  // Staleness is judged on the OLDEST finish among tracked repos: one repo the tick keeps skipping must not hide behind its neighbours.
  const oldestFinish = repos.every((r) => r.last_finished_at)
    ? repos.map((r) => r.last_finished_at as string).sort((a, b) => Date.parse(a) - Date.parse(b))[0]!
    : null;
  const stale = oldestFinish !== null && now.getTime() - Date.parse(oldestFinish) > SYNC_STALE_MS;

  let status: SyncVerdict;
  let reason: string | null = null;
  if (repos.length === 0) {
    status = 'not_configured';
  } else if (synced < repos.length) {
    status = 'not_synced';
    const first = repos.find((r) => !r.ever_synced)!;
    reason = first.reason
      ? `${first.repo}: ${first.reason}`
      : `${first.repo} has not been synced yet. The first sync runs within 15 minutes of selecting it, or run it now.`;
  } else {
    const bad = repos.find((r) => r.state !== 'ok');
    if (bad) {
      status = 'degraded';
      const why = bad.reason ?? bad.issues_reason;
      reason = why ? `${bad.repo}: ${why}` : `The latest sync of ${bad.repo} did not complete cleanly.`;
    } else if (stale) {
      status = 'degraded';
      reason = `No sync has finished since ${oldestFinish}.`;
    } else {
      status = 'working';
    }
  }

  return {
    status,
    working: status === 'working',
    tracked: repos.length,
    synced,
    last_event_at: newest(repos.map((r) => r.last_event_at)),
    last_sync_finished_at: lastFinished,
    prs_written: repos.reduce((n, r) => n + r.prs_written, 0),
    reason,
    repos,
  };
}

/** Keep only the records of repositories that are (still) tracked, so a deselected repo's history does not live on in the settings. */
export function pruneSyncStatus(store: SyncStatusStore | undefined, tracked: string[]): SyncStatusStore | undefined {
  if (!store) return undefined;
  const kept = Object.fromEntries(Object.entries(store).filter(([repo]) => tracked.includes(repo)));
  return Object.keys(kept).length > 0 ? kept : undefined;
}
