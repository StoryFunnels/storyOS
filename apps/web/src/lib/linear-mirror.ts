/**
 * The Linear mirror page's view-model (ticket #919), as pure functions so what the page tells an admin
 * can be tested. Field names are the API's, read from the services (`LinearService.dryRun`,
 * `present`), not guessed.
 *
 * Two rules the page is built on:
 *  - A count that does not add up is an ERROR with both numbers, never a number. The preview is the
 *    moment an admin can spot unrelated work before it lands in a shared workspace.
 *  - The server decides what is stale or failing (`sync.stale`, `consecutive_failures`). The page
 *    reports it; it does not re-derive health from timestamps.
 */

export interface PreviewTeam {
  key: string;
  name: string;
  issues: number;
  /** Linear's own total for the team; absent on an older API, in which case the check cannot be made. */
  linear_issue_total?: number;
  comments?: number;
  sprints: number;
  projects: number;
  issues_by_project?: Array<{ project_id: string | null; name: string; issues: number }>;
  issues_by_status?: Array<{ status: string; type: string; issues: number }>;
}

export interface PreviewProblem {
  kind: 'total_mismatch' | 'project_sum_mismatch' | 'total_unknown';
  message: string;
}

/**
 * What is wrong with one team's preview. Empty means every number we can check agrees.
 * `total_unknown` is a problem on its own: a preview that cannot be checked against Linear's total
 * must not read as one that was.
 */
export function previewProblems(team: PreviewTeam): PreviewProblem[] {
  const problems: PreviewProblem[] = [];
  if (typeof team.linear_issue_total !== 'number') {
    problems.push({ kind: 'total_unknown', message: `Linear's own issue total was not reported for ${team.key}, so this count could not be checked.` });
  } else if (team.linear_issue_total !== team.issues) {
    problems.push({
      kind: 'total_mismatch',
      message: `${team.key}: ${team.issues} issues would be copied, but Linear reports ${team.linear_issue_total}. Do not sync until these agree.`,
    });
  }
  if (team.issues_by_project) {
    const sum = team.issues_by_project.reduce((n, p) => n + p.issues, 0);
    if (sum !== team.issues) {
      problems.push({
        kind: 'project_sum_mismatch',
        message: `${team.key}: the per-project counts add up to ${sum}, but the team count is ${team.issues}.`,
      });
    }
  }
  return problems;
}

export function previewTotals(teams: PreviewTeam[]): { issues: number; linearTotal: number | null } {
  const known = teams.every((t) => typeof t.linear_issue_total === 'number');
  return {
    issues: teams.reduce((n, t) => n + t.issues, 0),
    linearTotal: known ? teams.reduce((n, t) => n + (t.linear_issue_total as number), 0) : null,
  };
}

export const INTERVAL_OPTIONS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 15, label: 'Every 15 minutes' },
  { minutes: 30, label: 'Every 30 minutes' },
  { minutes: 60, label: 'Every hour' },
  { minutes: 180, label: 'Every 3 hours' },
  { minutes: 360, label: 'Every 6 hours' },
  { minutes: 720, label: 'Every 12 hours' },
  { minutes: 1440, label: 'Every 24 hours' },
];

/** The API accepts any whole number of minutes from 15 to 1440 (#906). */
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 1440;

/** The options to offer: the presets, plus the saved value when it is not one of them, so it is never silently replaced. */
export function intervalOptionsFor(current: number): Array<{ minutes: number; label: string }> {
  if (INTERVAL_OPTIONS.some((o) => o.minutes === current)) return [...INTERVAL_OPTIONS];
  return [...INTERVAL_OPTIONS, { minutes: current, label: `Every ${current} minutes (saved)` }].sort((a, b) => a.minutes - b.minutes);
}

export interface SyncStatus {
  last_success_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  consecutive_failures: number;
  stale: boolean;
  next_due_at: string | null;
  last_run: LastRun | null;
  running: boolean;
  /** Ticket #1397: when the run that is going now took the lock; absent on an API from before ticket #1396. */
  running_since?: string | null;
  /** Ticket #1397: which teams are done so far; null or absent when the server reports none. */
  progress?: SyncProgress | null;
}

export interface SyncProgress {
  started_at?: string;
  teams_done: string[];
  teams_total: string[];
}

/**
 * What a finished run recorded. `sprints`, `projects` and `comments_created` arrived with ticket #1396, so a run
 * recorded before it has none of them: every one is optional and is only ever printed when it is a number.
 */
export interface LastRun {
  issues?: number;
  comments?: number;
  drift_flagged?: number;
  left_scope?: number;
  duration_ms?: number;
  mode?: string;
  sprints?: number;
  projects?: number;
  comments_created?: number;
  /** Linear issues left out because their number is already held by another record (made in StoryOS, or in the trash). */
  skipped_issues?: Array<{ identifier: string; holder_title: string; reason: string }>;
}

export type MirrorHealth = 'off' | 'stale' | 'failing' | 'ok';

/**
 * `stale` wins over `failing`: it is the stronger statement (nothing has succeeded for two
 * intervals) and the one the banner is for. With the schedule off nothing is expected to refresh,
 * so there is nothing to call stale.
 */
export function mirrorHealth(scheduleEnabled: boolean, sync: SyncStatus): MirrorHealth {
  if (!scheduleEnabled) return 'off';
  if (sync.stale) return 'stale';
  if (sync.consecutive_failures > 0) return 'failing';
  return 'ok';
}

export function timeAgo(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return 'never';
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return 'never';
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** When the next run is due, in words. A moment in the past means it is overdue, not scheduled. */
export function dueIn(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '—';
  const ms = new Date(iso).getTime() - now.getTime();
  if (!Number.isFinite(ms)) return '—';
  if (ms <= 0) return 'due now';
  const min = Math.round(ms / 60_000);
  if (min < 60) return `in ${min} min`;
  return `in ${Math.round(min / 60)} h`;
}

export function intervalWords(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? '24 hours' : `${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'hour' : `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

export interface WriteBackStatus {
  enabled: boolean;
  pending: number;
  failed: number;
  last_error: string | null;
}

/** What the write-back row must say about undelivered comments. Empty when everything has been delivered. */
export function writeBackProblems(wb: WriteBackStatus): string[] {
  const out: string[] = [];
  if (wb.failed > 0) {
    out.push(`${wb.failed} comment${wb.failed === 1 ? '' : 's'} could not be delivered to Linear and ${wb.failed === 1 ? 'was' : 'were'} given up on.`);
  }
  if (wb.pending > 0) out.push(`${wb.pending} comment${wb.pending === 1 ? ' is' : 's are'} waiting to be delivered.`);
  return out;
}

/** The one sentence that must be on screen next to the write-back switch. */
export const WRITE_BACK_DISCLOSURE =
  'Turning this on posts comments written in StoryOS on a mirrored ticket into Linear. They are posted under the identity of the API key connected above, with the author named in the first line: "<author> · via StoryOS". Comments only: no ticket field in Linear is ever changed. Only comments written after you switch it on are sent; nothing earlier is replayed.';

// --- Ticket #1397: pressing Import starts a run; the page follows the status, it does not wait on the POST. ---

export type StartKind = 'started' | 'already_running' | 'unknown' | 'failed';

/**
 * What the answer to POST .../sync means. `null` is a network error (no response at all). A gateway timeout (524, 502, 503,
 * 504) or a network error says nothing about the run, which may well be going on or finished (an old API holds the request
 * until the import ends): the page re-reads the status instead of calling it a failed import. 409 is "a run is already
 * going": follow it. Anything else non-2xx is the server refusing to start.
 */
export function classifyStart(status: number | null): StartKind {
  if (status === null) return 'unknown';
  if (status >= 200 && status < 300) return 'started';
  if (status === 409) return 'already_running';
  if (status === 502 || status === 503 || status === 504 || status === 524) return 'unknown';
  return 'failed';
}

export type ImportOutcome =
  | { kind: 'running' }
  | { kind: 'success'; at: string; lastRun: LastRun | null }
  | { kind: 'failure'; error: string; at: string }
  | { kind: 'none' };

function atOrAfter(iso: string | null | undefined, since: string): boolean {
  if (!iso) return false;
  const a = new Date(iso).getTime();
  const b = new Date(since).getTime();
  return Number.isFinite(a) && Number.isFinite(b) && a >= b;
}

/**
 * How the run we started (or joined) ended, decided by comparing the status to when it started and NOT by `running` turning
 * false: a status read before the lock showed, or a success from the run before, would otherwise be taken for ours. A failure
 * is checked first: when both stamps are at or after the start, the later of the two is the end of the run.
 */
export function importOutcome(sync: SyncStatus, startedAt: string | null): ImportOutcome {
  if (sync.running) return { kind: 'running' };
  if (!startedAt) return { kind: 'none' };
  const failed = atOrAfter(sync.last_error_at, startedAt);
  const succeeded = atOrAfter(sync.last_success_at, startedAt);
  if (failed && succeeded) {
    const later = new Date(sync.last_error_at as string).getTime() >= new Date(sync.last_success_at as string).getTime();
    return later
      ? { kind: 'failure', error: sync.last_error || 'The import failed.', at: sync.last_error_at as string }
      : { kind: 'success', at: sync.last_success_at as string, lastRun: sync.last_run };
  }
  if (failed) return { kind: 'failure', error: sync.last_error || 'The import failed.', at: sync.last_error_at as string };
  if (succeeded) return { kind: 'success', at: sync.last_success_at as string, lastRun: sync.last_run };
  return { kind: 'none' };
}

/** The moment to compare against: the run the server says is going wins over what this tab remembers. */
export function runStart(sync: SyncStatus, remembered: string | null): string | null {
  return (sync.running ? sync.running_since || sync.progress?.started_at : null) || remembered;
}

/** Keep re-reading the status while a run is going, and for a minute after pressing Import until it shows an outcome. */
export function shouldPoll(sync: SyncStatus | undefined, remembered: string | null, nowMs: number): boolean {
  if (!sync) return false;
  if (sync.running) return true;
  if (!remembered) return false;
  const since = new Date(remembered).getTime();
  if (!Number.isFinite(since) || nowMs - since > 60_000) return false;
  return importOutcome(sync, remembered).kind === 'none';
}

export function elapsedWords(fromIso: string | null | undefined, now: Date): string | null {
  if (!fromIso) return null;
  const ms = now.getTime() - new Date(fromIso).getTime();
  if (!Number.isFinite(ms)) return null;
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m} min ${s} s` : `${s} s`;
}

/** "Team 2 of 5": the one being worked on is the one after those done. Null when the server reported no team list. */
export function progressWords(progress: SyncProgress | null | undefined): string | null {
  if (!progress || !Array.isArray(progress.teams_total) || progress.teams_total.length === 0) return null;
  const total = progress.teams_total.length;
  const done = Array.isArray(progress.teams_done) ? progress.teams_done.length : 0;
  if (done >= total) return `All ${total} team${total === 1 ? '' : 's'} read, finishing`;
  return `Team ${done + 1} of ${total}`;
}

export interface RunningLine {
  since: string | null;
  elapsed: string | null;
  progress: string | null;
}

export function runningLine(sync: SyncStatus, remembered: string | null, now: Date): RunningLine {
  const since = runStart(sync, remembered);
  return { since, elapsed: elapsedWords(since, now), progress: progressWords(sync.progress) };
}

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The counts of a finished run, only the ones the record has. Empty for a run that recorded none. */
export function runSummaryParts(run: LastRun | null | undefined): string[] {
  if (!run) return [];
  const parts: string[] = [];
  if (isNum(run.issues)) parts.push(plural(run.issues, 'issue', 'issues'));
  if (isNum(run.sprints)) parts.push(plural(run.sprints, 'sprint', 'sprints'));
  if (isNum(run.projects)) parts.push(plural(run.projects, 'project', 'projects'));
  if (isNum(run.comments_created)) {
    parts.push(`${plural(run.comments_created, 'new comment', 'new comments')}${isNum(run.comments) ? ` (${run.comments} read)` : ''}`);
  } else if (isNum(run.comments)) {
    parts.push(`${run.comments} comments read`);
  }
  return parts;
}

/** The "and also" notes of a finished run: what left Linear's scope and what was flagged. */
export function runNotes(run: LastRun | null | undefined): string[] {
  if (!run) return [];
  const notes: string[] = [];
  if (isNum(run.left_scope) && run.left_scope > 0) {
    notes.push(`${run.left_scope} mirrored issues are no longer returned by Linear and were marked, not deleted.`);
  }
  if (isNum(run.drift_flagged) && run.drift_flagged > 0) {
    notes.push(`${run.drift_flagged} descriptions changed here since the last sync and were flagged.`);
  }
  if (Array.isArray(run.skipped_issues) && run.skipped_issues.length > 0) {
    const named = run.skipped_issues.map((s) => `${s.identifier} (held by "${s.holder_title}")`).join(', ');
    notes.push(`${plural(run.skipped_issues.length, 'Linear issue was', 'Linear issues were')} not imported because the number is already held by another record here, which was left as it is: ${named}.`);
  }
  return notes;
}

/** The Health row for the last run: the same sentence as before, each part only when the record has it. */
export function lastRunLine(run: LastRun | null | undefined): string {
  if (!run) return '';
  const parts: string[] = [];
  if (isNum(run.issues)) parts.push(`${run.issues} issues`);
  if (isNum(run.comments)) parts.push(`${run.comments} comments read`);
  if (isNum(run.duration_ms)) parts.push(`took ${Math.max(1, Math.round(run.duration_ms / 1000))} s`);
  if (isNum(run.left_scope) && run.left_scope > 0) parts.push(`${run.left_scope} left Linear's scope`);
  if (isNum(run.drift_flagged) && run.drift_flagged > 0) parts.push(`${run.drift_flagged} descriptions flagged`);
  // Kept across runs by the API, so an hourly incremental run that never reads these issues still names them.
  if (Array.isArray(run.skipped_issues) && run.skipped_issues.length > 0) {
    parts.push(`${run.skipped_issues.length} not imported because another record holds the number (${run.skipped_issues.map((s) => s.identifier).join(', ')})`);
  }
  return parts.join(', ');
}
