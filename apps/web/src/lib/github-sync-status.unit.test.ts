import { describe, expect, it } from 'vitest';
import { githubFacts } from './integration-facts';
import { githubSyncProblem, repoRow, syncSummary, type GithubSync, type RepoSync } from './github-sync-status';

const NOW = new Date('2026-12-23T12:00:00Z');
const repo = (over: Partial<RepoSync> = {}): RepoSync => ({
  repo: 'acme/api', state: 'ok', ever_synced: true, last_event_at: null, last_event: null, last_attempt_at: null,
  last_finished_at: '2026-12-23T11:55:00Z', last_success_at: '2026-12-23T11:55:00Z', prs_written: 12, prs_created: 0, prs_failed: 0,
  issues_written: 4, issues_failed: 0, truncated: false, reason: null, issues_reason: null, consecutive_failures: 0, ...over,
});
const sync = (over: Partial<GithubSync> = {}): GithubSync => ({
  status: 'working', working: true, tracked: 1, synced: 1, last_event_at: '2026-12-23T11:50:00Z', last_sync_finished_at: '2026-12-23T11:55:00Z',
  prs_written: 12, reason: null, repos: [repo()], ...over,
});

describe('githubSyncProblem: "Working" only when the server says working (ticket #1477)', () => {
  it('is null ONLY for sync.working === true', () => {
    expect(githubSyncProblem(sync(), 1)).toBeNull();
  });
  it('a repository that never synced is not working, in the server\'s words', () => {
    const s = sync({ status: 'not_synced', working: false, synced: 0, reason: 'acme/api has not synced yet.', repos: [repo({ state: 'never_synced', ever_synced: false })] });
    expect(githubSyncProblem(s, 1)).toBe('acme/api has not synced yet.');
  });
  it('with no reason from the server it still says something true', () => {
    expect(githubSyncProblem(sync({ status: 'not_synced', working: false, synced: 0, tracked: 2 }), 2)).toContain('0 of 2 repositories have synced');
    expect(githubSyncProblem(sync({ status: 'degraded', working: false }), 1)).toContain('did not complete cleanly');
  });
  it('an absent sync with repositories tracked is NOT fine; with none tracked nothing syncs', () => {
    expect(githubSyncProblem(undefined, 3)).toContain('not known');
    expect(githubSyncProblem(undefined, 0)).toContain('No repositories are selected');
  });
});

describe('the card (githubFacts) reads the verdict, not the credential', () => {
  const cfg = (s?: GithubSync, repos = ['acme/api']) => ({ connected: true, has_token: false, repos, sync: s });
  it('a connected GitHub whose repo never synced carries a problem, so the card does not say Working', () => {
    expect(githubFacts(cfg(sync({ status: 'not_synced', working: false, reason: 'acme/api has not synced yet.' }))).problem).toBe('acme/api has not synced yet.');
  });
  it('working: no problem; the untracked-events note still shows when there is one', () => {
    expect(githubFacts(cfg(sync())).problem).toBeNull();
    expect(githubFacts({ ...cfg(sync()), ignored_deliveries: { repos: [{ repo: 'x/y', count: 2 }], other_count: 0 } }).problem).toContain('still sending events');
  });
  it('not connected: no problem to report', () => {
    expect(githubFacts({ connected: false, has_token: false, repos: [] }).problem).toBeNull();
  });
});

describe('repo rows and the summary', () => {
  it('names the state and the reason, and the failed count', () => {
    const r = repoRow(repo({ state: 'failed', prs_written: 0, prs_failed: 3, reason: 'GitHub refused the token for acme/api.', last_finished_at: null, last_success_at: null, ever_synced: false }), NOW);
    expect(r).toMatchObject({ label: 'Failed', tone: 'bad' });
    expect(r.when).toBe('Last attempt failed.');
    expect(r.prs).toBe('0 PRs written, 3 failed');
    expect(r.why).toEqual(['GitHub refused the token for acme/api.']);
  });
  it('shows a truncated read and both reasons', () => {
    const r = repoRow(repo({ state: 'partial', reason: 'a', issues_reason: 'b', truncated: true }), NOW);
    expect(r.why).toEqual(['a', 'b', 'Only part of this repository was read in the last run.']);
    expect(r.when).toBe('Last sync was partial, 5 min ago.');
  });
  it('puts the repositories that are not fine first', () => {
    const m = syncSummary(sync({ working: false, status: 'degraded', tracked: 2, synced: 1, repos: [repo({ repo: 'a/ok' }), repo({ repo: 'b/bad', state: 'failed', reason: 'x' })] }), NOW);
    expect(m.rows.map((r) => r.repo)).toEqual(['b/bad', 'a/ok']);
    expect(m.headline).toBe('1 of 2 repositories have synced cleanly at least once. The latest runs are below.');
    expect(m.lastEvent).toBe('10 min ago');
  });
  it('says plainly when nothing has arrived', () => {
    const m = syncSummary(sync({ last_event_at: null, last_sync_finished_at: null }), NOW);
    expect([m.lastEvent, m.lastSync]).toEqual(['None received yet', 'Never']);
  });

  it('a failed attempt is called a failed attempt, never "Last synced", and the last clean sync is kept apart', () => {
    const r = repoRow(repo({ state: 'failed', last_finished_at: '2026-12-23T11:59:00Z', last_success_at: '2026-12-23T10:00:00Z', reason: 'x' }), NOW);
    expect(r.when).toBe('Last attempt failed 1 min ago. Last clean sync 2 h ago.');
    expect(r.when).not.toContain('Last synced');
    expect(repoRow(repo({ state: 'partial' }), NOW).when).toContain('Last sync was partial');
    expect(repoRow(repo({ state: 'skipped' }), NOW).when).toContain('Skipped on the last sync');
  });
  it('the headline says "at least once" and does not count a failed latest run as clean', () => {
    const m = syncSummary(sync({ working: false, status: 'degraded', tracked: 1, synced: 1, repos: [repo({ state: 'failed', reason: 'x' })] }), NOW);
    expect(m.headline).toBe('1 of 1 repository has synced cleanly at least once. The latest runs are below.');
    expect(syncSummary(sync(), NOW).headline).toBe('All 1 repository synced cleanly on the latest run.');
  });
});
