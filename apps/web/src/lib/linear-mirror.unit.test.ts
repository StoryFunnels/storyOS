import { describe, expect, it } from 'vitest';
import {
  INTERVAL_OPTIONS,
  WRITE_BACK_DISCLOSURE,
  classifyStart,
  dueIn,
  elapsedWords,
  importOutcome,
  lastRunLine,
  progressWords,
  runNotes,
  runStart,
  runSummaryParts,
  runningLine,
  shouldPoll,
  intervalOptionsFor,
  intervalWords,
  mirrorHealth,
  previewProblems,
  previewTotals,
  timeAgo,
  writeBackProblems,
  type PreviewTeam,
  type SyncStatus,
} from './linear-mirror';

const team = (over: Partial<PreviewTeam> = {}): PreviewTeam => ({
  key: 'ENG',
  name: 'Engineering',
  issues: 10,
  linear_issue_total: 10,
  sprints: 1,
  projects: 2,
  issues_by_project: [
    { project_id: 'p1', name: 'Alpha', issues: 6 },
    { project_id: null, name: '(no project)', issues: 4 },
  ],
  ...over,
});

describe('previewProblems', () => {
  it('a team whose numbers all agree has no problems', () => {
    expect(previewProblems(team())).toEqual([]);
  });

  it("a count that differs from Linear's own total is an error that names BOTH numbers", () => {
    const [p] = previewProblems(team({ issues: 148, linear_issue_total: 150, issues_by_project: [{ project_id: null, name: '(no project)', issues: 148 }] }));
    expect(p?.kind).toBe('total_mismatch');
    expect(p?.message).toContain('148');
    expect(p?.message).toContain('150');
  });

  it('per-project counts that do not add up to the team count are an error too', () => {
    const problems = previewProblems(team({ issues_by_project: [{ project_id: 'p1', name: 'Alpha', issues: 3 }] }));
    expect(problems.map((p) => p.kind)).toEqual(['project_sum_mismatch']);
    expect(problems[0]?.message).toMatch(/add up to 3.*team count is 10/);
  });

  it('a preview that cannot be checked is NOT treated as one that passed', () => {
    expect(previewProblems(team({ linear_issue_total: undefined })).map((p) => p.kind)).toEqual(['total_unknown']);
  });

  it('an empty team (0 of 0) is fine, not an error', () => {
    expect(previewProblems(team({ issues: 0, linear_issue_total: 0, issues_by_project: [] }))).toEqual([]);
  });
});

describe('previewTotals', () => {
  it("sums the copy and Linear's total across teams, and says null when any team's total is unknown", () => {
    expect(previewTotals([team(), team({ key: 'OPS', issues: 5, linear_issue_total: 5 })])).toEqual({ issues: 15, linearTotal: 15 });
    expect(previewTotals([team(), team({ key: 'OPS', linear_issue_total: undefined })]).linearTotal).toBeNull();
  });
});

describe('interval options', () => {
  it("match the API's limits and keep a saved non-preset value instead of replacing it", () => {
    expect(Math.min(...INTERVAL_OPTIONS.map((o) => o.minutes))).toBe(15);
    expect(Math.max(...INTERVAL_OPTIONS.map((o) => o.minutes))).toBe(1440);
    expect(intervalOptionsFor(60).length).toBe(INTERVAL_OPTIONS.length);
    const withOdd = intervalOptionsFor(90);
    expect(withOdd.find((o) => o.minutes === 90)?.label).toMatch(/saved/);
    expect(withOdd.map((o) => o.minutes)).toEqual([...withOdd.map((o) => o.minutes)].sort((a, b) => a - b));
  });
  it('words for an interval', () => {
    expect(intervalWords(60)).toBe('hour');
    expect(intervalWords(120)).toBe('2 hours');
    expect(intervalWords(1440)).toBe('24 hours');
    expect(intervalWords(45)).toBe('45 minutes');
  });
});

const sync = (over: Partial<SyncStatus> = {}): SyncStatus => ({
  last_success_at: null, last_attempt_at: null, last_error: null, last_error_at: null,
  consecutive_failures: 0, stale: false, next_due_at: null, last_run: null, running: false, ...over,
});

describe('mirrorHealth', () => {
  it('with the schedule off there is nothing to call stale, even if the server says stale', () => {
    expect(mirrorHealth(false, sync({ stale: true, consecutive_failures: 3 }))).toBe('off');
  });
  it('stale outranks failing; failing outranks ok', () => {
    expect(mirrorHealth(true, sync({ stale: true, consecutive_failures: 2 }))).toBe('stale');
    expect(mirrorHealth(true, sync({ consecutive_failures: 1 }))).toBe('failing');
    expect(mirrorHealth(true, sync())).toBe('ok');
  });
});

describe('time words', () => {
  const now = new Date('2026-10-14T12:00:00Z');
  it('timeAgo', () => {
    expect(timeAgo(null, now)).toBe('never');
    expect(timeAgo('2026-10-14T11:59:50Z', now)).toBe('just now');
    expect(timeAgo('2026-10-14T11:30:00Z', now)).toBe('30 min ago');
    expect(timeAgo('2026-10-14T06:00:00Z', now)).toBe('6 h ago');
    expect(timeAgo('2026-10-10T12:00:00Z', now)).toBe('4 days ago');
  });
  it('dueIn calls a past time overdue, not scheduled', () => {
    expect(dueIn(null, now)).toBe('—');
    expect(dueIn('2026-10-14T11:00:00Z', now)).toBe('due now');
    expect(dueIn('2026-10-14T12:20:00Z', now)).toBe('in 20 min');
    expect(dueIn('2026-10-14T15:00:00Z', now)).toBe('in 3 h');
  });
});

describe('write-back', () => {
  it('undelivered comments are named, delivered ones are silent', () => {
    expect(writeBackProblems({ enabled: true, pending: 0, failed: 0, last_error: null })).toEqual([]);
    expect(writeBackProblems({ enabled: true, pending: 2, failed: 1, last_error: 'boom' })).toEqual([
      '1 comment could not be delivered to Linear and was given up on.',
      '2 comments are waiting to be delivered.',
    ]);
  });
  it("the disclosure states whose identity, the signature, and that nothing earlier is replayed", () => {
    expect(WRITE_BACK_DISCLOSURE).toMatch(/identity of the API key/);
    expect(WRITE_BACK_DISCLOSURE).toContain('· via StoryOS');
    expect(WRITE_BACK_DISCLOSURE).toMatch(/Comments only/);
    expect(WRITE_BACK_DISCLOSURE).toMatch(/nothing earlier is replayed/);
  });
});


// Ticket #1397
const T0 = '2026-11-30T10:00:00.000Z';
const sync1397 = (over: Partial<SyncStatus> = {}): SyncStatus => ({
  last_success_at: null,
  last_attempt_at: null,
  last_error: null,
  last_error_at: null,
  consecutive_failures: 0,
  stale: false,
  next_due_at: null,
  last_run: null,
  running: false,
  ...over,
});

describe('classifyStart', () => {
  it('reads 202 as started, 409 as a run already going', () => {
    expect(classifyStart(202)).toBe('started');
    expect(classifyStart(200)).toBe('started');
    expect(classifyStart(409)).toBe('already_running');
  });
  it('does not call a gateway timeout, a bad gateway or a network error a failed import', () => {
    for (const s of [524, 502, 503, 504, null]) expect(classifyStart(s)).toBe('unknown');
  });
  it('keeps a real refusal a failure', () => {
    for (const s of [400, 401, 403, 404, 422, 500]) expect(classifyStart(s)).toBe('failed');
  });
});

describe('importOutcome', () => {
  it('is running while the status says so, whatever else it holds', () => {
    expect(importOutcome(sync1397({ running: true, last_success_at: '2026-11-30T11:00:00Z' }), T0).kind).toBe('running');
  });
  it('is a success only for a success at or after the start', () => {
    const before = sync1397({ last_success_at: '2026-11-30T09:00:00Z' });
    expect(importOutcome(before, T0).kind).toBe('none');
    const after = sync1397({ last_success_at: '2026-11-30T10:05:00Z', last_run: { issues: 3 } });
    expect(importOutcome(after, T0)).toEqual({ kind: 'success', at: '2026-11-30T10:05:00Z', lastRun: { issues: 3 } });
  });
  it('is a failure only for an error at or after the start, with the error text', () => {
    expect(importOutcome(sync1397({ last_error: 'old', last_error_at: '2026-11-30T09:00:00Z' }), T0).kind).toBe('none');
    const o = importOutcome(sync1397({ last_error: 'Linear 401', last_error_at: '2026-11-30T10:01:00Z', last_success_at: '2026-11-30T09:00:00Z' }), T0);
    expect(o).toEqual({ kind: 'failure', error: 'Linear 401', at: '2026-11-30T10:01:00Z' });
  });
  it('says something when the failure carries no text', () => {
    const o = importOutcome(sync1397({ last_error: null, last_error_at: '2026-11-30T10:01:00Z' }), T0);
    expect(o.kind === 'failure' && o.error.length > 0).toBe(true);
  });
  it('takes the later stamp when both are after the start', () => {
    const o = importOutcome(sync1397({ last_error_at: '2026-11-30T10:01:00Z', last_error: 'x', last_success_at: '2026-11-30T10:09:00Z' }), T0);
    expect(o.kind).toBe('success');
  });
  it('has no outcome without a start', () => {
    expect(importOutcome(sync1397({ last_success_at: T0 }), null).kind).toBe('none');
  });
});

describe('runStart and shouldPoll', () => {
  it('prefers the server run over what the tab remembers', () => {
    expect(runStart(sync1397({ running: true, running_since: '2026-11-30T10:00:05Z' }), '2026-11-30T09:59:00Z')).toBe('2026-11-30T10:00:05Z');
    expect(runStart(sync1397({ running: true, running_since: null, progress: { started_at: T0, teams_done: [], teams_total: ['A'] } }), null)).toBe(T0);
    expect(runStart(sync1397(), '2026-11-30T09:59:00Z')).toBe('2026-11-30T09:59:00Z');
  });
  const t = new Date(T0).getTime();
  it('polls while running, and for a minute after pressing until an outcome shows', () => {
    expect(shouldPoll(sync1397({ running: true }), null, t)).toBe(true);
    expect(shouldPoll(sync1397(), T0, t + 10_000)).toBe(true);
    expect(shouldPoll(sync1397(), T0, t + 61_000)).toBe(false);
    expect(shouldPoll(sync1397({ last_success_at: '2026-11-30T10:00:30Z' }), T0, t + 40_000)).toBe(false);
    expect(shouldPoll(sync1397(), null, t)).toBe(false);
    expect(shouldPoll(undefined, T0, t)).toBe(false);
  });
});

describe('running line', () => {
  const now = new Date('2026-11-30T10:03:12Z');
  it('counts the elapsed time from the start', () => {
    expect(elapsedWords(T0, now)).toBe('3 min 12 s');
    expect(elapsedWords('2026-11-30T10:03:00Z', now)).toBe('12 s');
    expect(elapsedWords('2026-11-30T10:05:00Z', now)).toBe('0 s');
    expect(elapsedWords(null, now)).toBeNull();
  });
  it('says which team it is on, when the server says', () => {
    expect(progressWords({ teams_done: ['A'], teams_total: ['A', 'B', 'C', 'D', 'E'] })).toBe('Team 2 of 5');
    expect(progressWords({ teams_done: [], teams_total: ['A', 'B'] })).toBe('Team 1 of 2');
    expect(progressWords({ teams_done: ['A', 'B'], teams_total: ['A', 'B'] })).toBe('All 2 teams read, finishing');
    expect(progressWords(null)).toBeNull();
    expect(progressWords(undefined)).toBeNull();
    expect(progressWords({ teams_done: [], teams_total: [] })).toBeNull();
  });
  it('is built from a status with and without progress', () => {
    const withP = runningLine(sync1397({ running: true, running_since: T0, progress: { teams_done: ['A'], teams_total: ['A', 'B'] } }), null, now);
    expect(withP).toEqual({ since: T0, elapsed: '3 min 12 s', progress: 'Team 2 of 2' });
    const without = runningLine(sync1397({ running: true, running_since: T0 }), null, now);
    expect(without.progress).toBeNull();
    const oldApi = runningLine(sync1397({ running: true }), null, now);
    expect(oldApi).toEqual({ since: null, elapsed: null, progress: null });
  });
});

describe('what a finished run reports', () => {
  it('lists every count the record has', () => {
    const run = { issues: 120, comments: 200, comments_created: 15, sprints: 4, projects: 3, left_scope: 2, drift_flagged: 1, duration_ms: 90_000 };
    expect(runSummaryParts(run)).toEqual(['120 issues', '4 sprints', '3 projects', '15 new comments (200 read)']);
    expect(runNotes(run)).toHaveLength(2);
    expect(lastRunLine(run)).toBe("120 issues, 200 comments read, took 90 s, 2 left Linear's scope, 1 descriptions flagged");
  });
  it('omits zero notes and singularises one', () => {
    expect(runNotes({ issues: 1, left_scope: 0, drift_flagged: 0 })).toEqual([]);
    expect(runSummaryParts({ issues: 1, sprints: 1, projects: 1 })).toEqual(['1 issue', '1 sprint', '1 project']);
  });
  it('names every issue left out because its number is held, and its holder', () => {
    const run = { issues: 3, skipped_issues: [{ identifier: 'ISSUE-5644', holder_title: 'Plan written in StoryOS', reason: 'number 5644 is already held' }] };
    expect(runNotes(run)).toEqual(['1 Linear issue was not imported because the number is already held by another record here, which was left as it is: ISSUE-5644 (held by "Plan written in StoryOS").']);
    expect(lastRunLine(run), 'the Health row names it too, on every run that still leaves it out').toBe('3 issues, 1 not imported because another record holds the number (ISSUE-5644)');
    expect(runNotes({ issues: 3, skipped_issues: [] }), 'none skipped: no note').toEqual([]);
    expect(lastRunLine({ issues: 3, skipped_issues: [] }), 'none skipped: nothing on the Health row').toBe('3 issues');
  });
  it('never prints undefined or NaN for a run recorded before the new fields', () => {
    const old = { issues: 5, comments: 9, drift_flagged: 0, left_scope: 0, duration_ms: 4000 };
    const out = [...runSummaryParts(old), ...runNotes(old), lastRunLine(old)].join(' | ');
    expect(out).toBe('5 issues | 9 comments read | 5 issues, 9 comments read, took 4 s');
    const broken = { issues: undefined, comments: Number.NaN, duration_ms: undefined } as never;
    const out2 = [...runSummaryParts(broken), ...runNotes(broken), lastRunLine(broken)].join('|');
    expect(out2).not.toMatch(/undefined|NaN/);
    expect(runSummaryParts(null)).toEqual([]);
    expect(lastRunLine(null)).toBe('');
  });
});
