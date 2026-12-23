import { timeAgo } from '@/lib/linear-mirror';

/**
 * Ticket #1477 — what the GitHub page says about whether the sync is actually working, as pure functions.
 * Field names are the API's: the `sync` object on `GET /workspaces/:ws/integrations/github`.
 *
 * ONE rule carries the page: "Working" is shown ONLY when `sync.working === true` (every tracked repository has synced cleanly once,
 * its latest run was clean, and a sync finished recently). Everything else is said in words from the server's own `reason`. The page
 * never decides "working" from a saved credential: a repository that never synced is not working, whatever the card used to say.
 */
export type RepoSyncState = 'never_synced' | 'ok' | 'partial' | 'failed' | 'skipped';

export interface RepoSync {
  repo: string;
  state: RepoSyncState;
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
  /** The pull request call's reason, when it did not go well. */
  reason: string | null;
  issues_reason: string | null;
  consecutive_failures: number;
}

export interface GithubSync {
  status: 'working' | 'degraded' | 'not_synced' | 'not_configured';
  working: boolean;
  tracked: number;
  synced: number;
  last_event_at: string | null;
  last_sync_finished_at: string | null;
  prs_written: number;
  reason: string | null;
  repos: RepoSync[];
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const count = (n: number) => n.toLocaleString('en-US');

/**
 * The card's verdict for a CONNECTED GitHub, as a problem sentence, or null only when the server says it is working.
 * An absent `sync` with repositories tracked is not "fine": the page was given nothing to say it works, so it does not say so.
 */
export function githubSyncProblem(sync: GithubSync | undefined, trackedCount: number): string | null {
  if (trackedCount === 0) return 'No repositories are selected, so nothing syncs. Choose repositories below.';
  if (!sync) return 'Whether it syncs is not known yet: the sync status did not load.';
  if (sync.working) return null;
  if (sync.reason) return sync.reason;
  if (sync.status === 'not_synced') return `Not synced yet: ${sync.synced} of ${sync.tracked} ${plural(sync.tracked, 'repository', 'repositories')} have synced. Press Sync now.`;
  return 'The last sync did not complete cleanly.';
}

export type RepoPillTone = 'ok' | 'warn' | 'bad' | 'quiet';

const STATE_WORD: Record<RepoSyncState, { label: string; tone: RepoPillTone }> = {
  ok: { label: 'Synced', tone: 'ok' },
  partial: { label: 'Partly synced', tone: 'warn' },
  failed: { label: 'Failed', tone: 'bad' },
  skipped: { label: 'Skipped', tone: 'bad' },
  never_synced: { label: 'Never synced', tone: 'quiet' },
};

export interface RepoRow {
  repo: string;
  label: string;
  tone: RepoPillTone;
  /** "Last synced 5 min ago" or "Never synced". */
  when: string;
  /** "12 PRs written", plus how many failed. */
  prs: string;
  /** Why, in the server's words (the PR call's reason, then the issues'), or null when nothing is wrong. */
  why: string[];
}

/** When, in words that match the state: a failed attempt is called a failed attempt, never "Last synced". */
function whenLine(r: RepoSync, now: Date): string {
  const at = r.last_finished_at ?? r.last_attempt_at;
  const when = at ? ` ${timeAgo(at, now)}` : '';
  const lastGood = r.last_success_at && r.last_success_at !== at ? ` Last clean sync ${timeAgo(r.last_success_at, now)}.` : '';
  switch (r.state) {
    case 'ok':
      return `Last synced${when}`;
    case 'partial':
      return `Last sync was partial${when ? `,${when}` : ''}.${lastGood}`;
    case 'failed':
      return `Last attempt failed${when}.${lastGood}`;
    case 'skipped':
      return `Skipped on the last sync${when ? `,${when}` : ''}.${lastGood}`;
    default:
      return 'Never synced';
  }
}

export function repoRow(r: RepoSync, now: Date = new Date()): RepoRow {
  const state = STATE_WORD[r.state];
  const prs = `${count(r.prs_written)} ${plural(r.prs_written, 'PR', 'PRs')} written${r.prs_failed > 0 ? `, ${count(r.prs_failed)} failed` : ''}`;
  const why = [r.reason, r.issues_reason].filter((x): x is string => Boolean(x));
  if (r.truncated) why.push('Only part of this repository was read in the last run.');
  return { repo: r.repo, label: state.label, tone: state.tone, when: whenLine(r, now), prs, why };
}

export interface SyncSummary {
  headline: string;
  lastEvent: string;
  lastSync: string;
  prsWritten: string;
  /** The repositories first, those that are not fine on top, so the reason is not buried under healthy rows. */
  rows: RepoRow[];
}

export function syncSummary(sync: GithubSync, now: Date = new Date()): SyncSummary {
  const rows = sync.repos.map((r) => repoRow(r, now));
  const bad = (r: RepoRow) => (r.tone === 'ok' ? 1 : 0);
  return {
    // `sync.synced` counts repositories that have synced cleanly AT LEAST ONCE; it says nothing about the latest run, which the rows do.
    headline: sync.working
      ? `All ${sync.tracked} ${plural(sync.tracked, 'repository', 'repositories')} synced cleanly on the latest run.`
      : `${sync.synced} of ${sync.tracked} ${plural(sync.tracked, 'repository has', 'repositories have')} synced cleanly at least once. The latest runs are below.`,
    lastEvent: sync.last_event_at ? timeAgo(sync.last_event_at, now) : 'None received yet',
    lastSync: sync.last_sync_finished_at ? timeAgo(sync.last_sync_finished_at, now) : 'Never',
    prsWritten: count(sync.prs_written),
    rows: [...rows].sort((a, b) => bad(a) - bad(b)),
  };
}
