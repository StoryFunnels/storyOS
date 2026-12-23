import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { GithubService } from '../src/integrations/github.service';
import { presentSync, SYNC_STALE_MS, type RepoSyncRecord } from '../src/integrations/github-sync-status';

/**
 * Ticket #1477 — the 15-minute GitHub sync must say what it did, per repository, and a failed ISSUES call must not stop the pull
 * requests. Fake workspace data only; GitHub is a scripted fetcher.
 */
let app: NestFastifyApplication;
let github: GithubService;
const realFetcher = () => github.fetcher;

interface Ws { token: string; id: string }
const as = (ws: Ws, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(ws.token), payload: payload as never });
const cfg = async (ws: Ws) => (await as(ws, 'GET', `/workspaces/${ws.id}/integrations/github`)).json();

async function makeWorkspace(name: string, repos: string[], extra: Record<string, unknown> = { token: 'ghp_fake_for_tests' }): Promise<Ws> {
  const user = await signUpUser(app, name);
  const ws = { token: user.token } as Ws;
  ws.id = (await as(ws, 'POST', '/workspaces', { name: `${name} WS` })).json().id;
  const saved = await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github`, { repos, ...extra });
  expect(saved.statusCode, saved.body).toBe(201);
  return ws;
}

const pull = (n: number, branch = `feature/${n}-thing`) => ({
  number: n, title: `Pinewood change ${n}`, state: 'open', merged_at: null, html_url: `https://github.com/acme/site/pull/${n}`,
  user: { login: 'dana-pinewood' }, head: { ref: branch },
});
const issue = (n: number) => ({
  number: n, title: `Pinewood issue ${n}`, state: 'open', html_url: `https://github.com/acme/site/issues/${n}`, labels: [], assignee: null,
});

/** A scripted GitHub: `routes` maps a path prefix to a payload or an Error to throw. */
function scripted(routes: Record<string, unknown>) {
  github.fetcher = async (path) => {
    const hit = Object.keys(routes).find((p) => path.startsWith(p));
    if (!hit) throw new Error(`unexpected path ${path}`);
    const out = routes[hit];
    if (out instanceof Error) throw out;
    return out;
  };
}
const gh = (status: number, path: string) => new Error(`GitHub API ${status} for ${path}`);

async function pullsOf(ws: Ws) {
  const dbs = (await as(ws, 'GET', `/workspaces/${ws.id}/databases`)).json();
  const db = dbs.find((d: { name: string }) => d.name === 'GitHub Pull Requests');
  if (!db) return [];
  return (await as(ws, 'GET', `/workspaces/${ws.id}/databases/${db.id}/records?limit=100`)).json().data as Array<{ values: Record<string, unknown> }>;
}

beforeAll(async () => {
  app = await createTestApp();
  github = app.get(GithubService);
});
afterAll(async () => {
  await app.close();
});
let original: ReturnType<typeof realFetcher>;
beforeEach(() => {
  original = github.fetcher;
});
afterEach(() => {
  github.fetcher = original;
});

describe('ticket #1477 — a failed issues call does not stop the pull requests', () => {
  it('writes the PRs (with branch and author) even when GitHub refuses the issues call, and says why for issues only', async () => {
    const ws = await makeWorkspace('IssuesDenied', ['acme/site']);
    scripted({
      '/repos/acme/site/issues': gh(403, '/repos/acme/site/issues?state=all&per_page=100&page=1'),
      '/repos/acme/site/pulls': [pull(1), pull(2)],
    });
    const res = await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().pulls).toBe(2);
    expect(res.json().issues_failed).toHaveLength(1);
    expect(res.json().skipped).toEqual([]);

    const rows = await pullsOf(ws);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.values.branch).sort()).toEqual(['feature/1-thing', 'feature/2-thing']);
    expect(rows.every((r) => r.values.author_login === 'dana-pinewood')).toBe(true);

    const [repo] = (await cfg(ws)).sync.repos;
    expect(repo).toMatchObject({ repo: 'acme/site', state: 'partial', ever_synced: true, prs_written: 2, prs_created: 2, prs_failed: 0, reason: null });
    expect(repo.issues_reason).toMatch(/Issues/);
    expect(repo.issues_reason).not.toContain('/repos/');
    expect((await cfg(ws)).sync.status).toBe('degraded');
  });
});

describe('ticket #1477 — the result of every run is kept per repository', () => {
  it('a clean run is `working`, with when it finished and how many PRs it wrote', async () => {
    const ws = await makeWorkspace('CleanRun', ['acme/site']);
    scripted({ '/repos/acme/site/issues': [issue(5)], '/repos/acme/site/pulls': [pull(1), pull(2), pull(3)] });
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    const { sync } = await cfg(ws);
    expect(sync.status).toBe('working');
    expect(sync.working).toBe(true);
    expect(sync).toMatchObject({ tracked: 1, synced: 1, prs_written: 3, reason: null });
    expect(Date.parse(sync.last_sync_finished_at)).not.toBeNaN();
    expect(sync.repos[0]).toMatchObject({ state: 'ok', prs_written: 3, issues_written: 1, consecutive_failures: 0 });
    // A second run reports ITS count (3 updates, none created), not a running total.
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    expect((await cfg(ws)).sync.repos[0]).toMatchObject({ prs_written: 3, prs_created: 0 });
  });

  it('a tracked repo that never synced is never `working`, and is listed rather than omitted', async () => {
    const ws = await makeWorkspace('NeverSynced', ['acme/site', 'acme/other']);
    // acme/site syncs; acme/other is refused by GitHub on both calls.
    scripted({
      '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [pull(1)],
      '/repos/acme/other/issues': gh(404, '/repos/acme/other/issues?x'), '/repos/acme/other/pulls': gh(404, '/repos/acme/other/pulls?x'),
    });
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    const { sync } = await cfg(ws);
    expect(sync.status).toBe('not_synced');
    expect(sync.working).toBe(false);
    expect(sync).toMatchObject({ tracked: 2, synced: 1 });
    const other = sync.repos.find((r: { repo: string }) => r.repo === 'acme/other');
    expect(other).toMatchObject({ state: 'failed', ever_synced: false });
    expect(other.reason).toMatch(/could not find/i);
    expect(sync.reason).toContain('acme/other');
  });

  it('before any sync at all: every tracked repo reads never_synced and the verdict is not_synced', async () => {
    const ws = await makeWorkspace('Fresh', ['acme/site']);
    const { sync } = await cfg(ws);
    expect(sync).toMatchObject({ status: 'not_synced', working: false, tracked: 1, synced: 0, last_sync_finished_at: null, last_event_at: null });
    expect(sync.repos[0]).toMatchObject({ repo: 'acme/site', state: 'never_synced', ever_synced: false, prs_written: 0 });
  });

  it('no tracked repo is `not_configured`, not working', async () => {
    const ws = await makeWorkspace('Empty', []);
    expect((await cfg(ws)).sync).toMatchObject({ status: 'not_configured', working: false, tracked: 0, repos: [] });
  });

  it('a PR leg that fails keeps the reason, does not count as a success, and counts the failures', async () => {
    const ws = await makeWorkspace('PrDenied', ['acme/site']);
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': gh(403, '/repos/acme/site/pulls?state=all') });
    const res = await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().skipped).toHaveLength(1);
    const [repo] = (await cfg(ws)).sync.repos;
    expect(repo).toMatchObject({ state: 'failed', ever_synced: false, prs_written: 0, consecutive_failures: 1 });
    expect(repo.reason).toMatch(/Pull requests/);
    // A second failing run counts up; a later success resets it AND records the first success.
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    expect((await cfg(ws)).sync.repos[0].consecutive_failures).toBe(2);
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [pull(9)] });
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    expect((await cfg(ws)).sync.repos[0]).toMatchObject({ state: 'ok', ever_synced: true, consecutive_failures: 0, reason: null });
  });

  it('one PR that cannot be saved does not stop the rest of the repo; the run is partial and is not a success', async () => {
    const ws = await makeWorkspace('OneBadPr', ['acme/site']);
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [pull(1), pull(2), pull(3)] });
    const realUpsert = github.upsert.bind(github);
    github.upsert = (async (membership: unknown, databaseId: string, repo: string, number: number, ...rest: unknown[]) => {
      if (number === 2) throw new Error('write refused for this one');
      return (realUpsert as (...a: unknown[]) => unknown)(membership, databaseId, repo, number, ...rest);
    }) as typeof github.upsert;
    try {
      await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    } finally {
      github.upsert = realUpsert as typeof github.upsert;
    }
    expect((await pullsOf(ws)).map((r) => r.values.number).sort()).toEqual([1, 3]);
    const [repo] = (await cfg(ws)).sync.repos;
    expect(repo).toMatchObject({ state: 'partial', prs_written: 2, prs_failed: 1, ever_synced: false });
    expect(repo.reason).toContain('1 pull request');
  });

  it('a repo that stops at the page cap says so, instead of looking complete', async () => {
    const ws = await makeWorkspace('Capped', ['acme/site']);
    const full = Array.from({ length: 100 }, (_, i) => pull(i + 1));
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': full });
    // Every page is full, so the 20-page cap is what ends the read.
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    expect((await cfg(ws)).sync.repos[0].truncated).toBe(true);
  }, 60_000);
});

describe('ticket #1477 — what the 15-minute tick used to swallow is now visible', () => {
  it('a tick that cannot even start (no token, no App) records the reason per repo', async () => {
    const ws = await makeWorkspace('NoCreds', ['acme/site'], {});
    scripted({});
    await github.reconcileAll();
    const [repo] = (await cfg(ws)).sync.repos;
    expect(repo).toMatchObject({ state: 'failed', ever_synced: false });
    expect(repo.reason).toMatch(/personal access token/);
    expect((await cfg(ws)).sync.status).toBe('not_synced');
  });

  it('a scheduled tick records its run exactly as a manual one does', async () => {
    const ws = await makeWorkspace('Tick', ['acme/site']);
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [pull(4)] });
    await github.reconcileAll();
    const [repo] = (await cfg(ws)).sync.repos;
    expect(repo).toMatchObject({ state: 'ok', prs_written: 1, ever_synced: true });
    expect((await pullsOf(ws)).map((r) => r.values.number)).toEqual([4]);
  });

  it('a workspace whose sync another run holds is SKIPPED with a reason, not silently passed over', async () => {
    const ws = await makeWorkspace('Locked', ['acme/site']);
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [pull(7)] });
    const db = app.get<Db>(DB);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let acquired!: () => void;
    const gotLock = new Promise<void>((r) => { acquired = r; });
    // Another replica / tick holds this workspace's lock, on its own connection, while the reconcile runs.
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`github-sync:${ws.id}`}))`);
      acquired();
      await held;
    });
    await gotLock;
    try {
      await github.reconcileAll();
    } finally {
      release();
      await holder;
    }
    expect(await pullsOf(ws)).toEqual([]);
    const [repo] = (await cfg(ws)).sync.repos;
    expect(repo.state).toBe('skipped');
    expect(repo.reason).toMatch(/already running/i);
    // And once the other run is gone, the next tick takes the lock and syncs.
    await github.reconcileAll();
    expect((await pullsOf(ws)).map((r) => r.values.number)).toEqual([7]);
    expect((await cfg(ws)).sync.repos[0].state).toBe('ok');
  });

  it('a tick leaves no advisory lock behind (it can never strand a workspace)', async () => {
    const ws = await makeWorkspace('NoLeak', ['acme/site']);
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [] });
    const db = app.get<Db>(DB);
    for (let i = 0; i < 3; i += 1) await github.reconcileAll();
    const rows = (await db.execute(
      sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'
          AND objid::bigint = (hashtext(${`github-sync:${ws.id}`})::bigint & 4294967295)`,
    )) as unknown as { rows: Array<{ n: number }> };
    expect(rows.rows[0]!.n).toBe(0);
  });
});

describe('ticket #1477 — the last event received', () => {
  const APP_SECRET = `sync-status-app-secret-${Math.random().toString(36).slice(2)}`;
  const INSTALLATION_ID = 600_000_000 + Math.floor(Math.random() * 300_000_000);
  beforeEach(() => { process.env.GITHUB_APP_WEBHOOK_SECRET = APP_SECRET; });
  afterEach(() => { delete process.env.GITHUB_APP_WEBHOOK_SECRET; });

  function deliver(repo: string, number: number, event = 'pull_request') {
    const body = JSON.stringify({
      action: 'opened',
      repository: { full_name: repo },
      installation: { id: INSTALLATION_ID },
      pull_request: { number, title: 't', state: 'open', merged: false, merged_at: null, draft: false, html_url: 'u', body: null, user: { login: 'd' }, head: { ref: 'b', sha: 's' } },
    });
    return app.inject({
      method: 'POST',
      url: '/api/v1/integrations/github/webhook',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`,
      },
      payload: body,
    });
  }

  it('a delivery for a tracked repo stamps when it arrived and which event; one for an untracked repo does not', async () => {
    const ws = await makeWorkspace('Events', ['acme/site']);
    await github.saveInstallationId(ws.id, INSTALLATION_ID);
    expect((await cfg(ws)).sync.last_event_at).toBeNull();
    const before = Date.now();
    expect((await deliver('acme/site', 1)).statusCode).toBe(200);
    const { sync } = await cfg(ws);
    expect(Date.parse(sync.last_event_at)).toBeGreaterThanOrEqual(before - 1000);
    expect(sync.repos[0]).toMatchObject({ last_event: 'pull_request' });
    // An event is not a sync: it must not turn a never-synced repo into a working one.
    expect(sync).toMatchObject({ status: 'not_synced', working: false });

    const stamped = sync.last_event_at;
    await deliver('acme/untracked', 2);
    expect((await cfg(ws)).sync.last_event_at).toBe(stamped);
    // Nothing is stored for a repo that is not selected either (the record stays bounded by the selection).
    expect(Object.keys((await github.readConfig(ws.id)).sync_status ?? {})).toEqual(['acme/site']);
  });
});

describe('ticket #1477 — events for a workspace that watches everything', () => {
  it('store nothing: there is no tracked repo to attach them to, and an outsider repo name must not mint keys', async () => {
    const APP_SECRET = `sync-status-watchall-${Math.random().toString(36).slice(2)}`;
    const INSTALLATION_ID = 900_000_000 + Math.floor(Math.random() * 90_000_000);
    process.env.GITHUB_APP_WEBHOOK_SECRET = APP_SECRET;
    try {
      const ws = await makeWorkspace('WatchAll', []);
      await github.saveInstallationId(ws.id, INSTALLATION_ID);
      const body = JSON.stringify({
        action: 'opened', repository: { full_name: 'acme/anything' }, installation: { id: INSTALLATION_ID },
        pull_request: { number: 1, title: 't', state: 'open', merged: false, merged_at: null, draft: false, html_url: 'u', body: null, user: { login: 'd' }, head: { ref: 'b', sha: 's' } },
      });
      const res = await app.inject({
        method: 'POST', url: '/api/v1/integrations/github/webhook',
        headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
        payload: body,
      });
      expect(res.statusCode).toBe(200);
      expect((await github.readConfig(ws.id)).sync_status).toBeUndefined();
    } finally {
      delete process.env.GITHUB_APP_WEBHOOK_SECRET;
    }
  });
});

describe('ticket #1477 — the record follows the configuration', () => {
  it('saving config keeps the record of a repo that stays tracked and drops one that no longer is', async () => {
    const ws = await makeWorkspace('Prune', ['acme/site', 'acme/old']);
    scripted({
      '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [pull(1)],
      '/repos/acme/old/issues': [], '/repos/acme/old/pulls': [pull(1)],
    });
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github`, { repos: ['acme/site'] });
    const { sync } = await cfg(ws);
    expect(sync.repos.map((r: { repo: string }) => r.repo)).toEqual(['acme/site']);
    expect(sync.repos[0]).toMatchObject({ state: 'ok', ever_synced: true });
    // Re-adding the dropped repo starts it from "never synced" again: yesterday's success is not inherited.
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github`, { repos: ['acme/site', 'acme/old'] });
    expect((await cfg(ws)).sync.repos.find((r: { repo: string }) => r.repo === 'acme/old')).toMatchObject({ state: 'never_synced', ever_synced: false });
  });

  it('disconnect clears the record', async () => {
    const ws = await makeWorkspace('Disc', ['acme/site']);
    scripted({ '/repos/acme/site/issues': [], '/repos/acme/site/pulls': [pull(1)] });
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/disconnect`);
    expect((await cfg(ws)).sync).toMatchObject({ status: 'not_configured', repos: [] });
  });

  it('a reason never carries the token, and the record is not served raw in the workspace settings', async () => {
    const ws = await makeWorkspace('Secrets', ['acme/site'], { token: 'ghp_fake_secret_value_for_tests' });
    scripted({ '/repos/acme/site/issues': gh(403, '/x'), '/repos/acme/site/pulls': gh(403, '/y') });
    await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github/sync`);
    expect(JSON.stringify(await cfg(ws))).not.toContain('ghp_fake_secret_value_for_tests');
  });
});

describe('ticket #1477 — the verdict rule (pure)', () => {
  const NOW = new Date('2026-12-01T12:00:00.000Z');
  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
  const clean = (ms: number): RepoSyncRecord => ({
    last_attempt_at: ago(ms), last_finished_at: ago(ms), last_success_at: ago(ms), outcome: 'ok', prs_written: 2,
  });

  it('working only when every tracked repo synced cleanly and recently', () => {
    expect(presentSync(['a/a', 'b/b'], { 'a/a': clean(60_000), 'b/b': clean(120_000) }, NOW)).toMatchObject({ status: 'working', working: true, synced: 2, prs_written: 4, reason: null });
  });

  it('one never-synced repo among synced ones is not_synced, and names it', () => {
    const v = presentSync(['a/a', 'b/b'], { 'a/a': clean(60_000) }, NOW);
    expect(v).toMatchObject({ status: 'not_synced', working: false, synced: 1, tracked: 2 });
    expect(v.reason).toContain('b/b');
  });

  it('a success that is too old is degraded, judged on the OLDEST repo, not the newest', () => {
    const v = presentSync(['a/a', 'b/b'], { 'a/a': clean(60_000), 'b/b': clean(SYNC_STALE_MS + 1) }, NOW);
    expect(v).toMatchObject({ status: 'degraded', working: false });
    expect(presentSync(['b/b'], { 'b/b': clean(SYNC_STALE_MS - 1) }, NOW).status).toBe('working');
  });

  it('a repo that synced once and whose latest run failed is degraded with the reason, not working', () => {
    const failed: RepoSyncRecord = { ...clean(60_000), outcome: 'failed', reason: 'GitHub refused (403)' };
    expect(presentSync(['a/a'], { 'a/a': failed }, NOW)).toMatchObject({ status: 'degraded', working: false, reason: 'a/a: GitHub refused (403)' });
  });

  it('an event alone never makes a repo synced, and records of untracked repos are not shown', () => {
    const v = presentSync(['a/a'], { 'a/a': { last_event_at: ago(1000), last_event: 'pull_request' }, 'gone/repo': clean(1000) }, NOW);
    expect(v).toMatchObject({ status: 'not_synced', synced: 0 });
    expect(v.repos.map((r) => r.repo)).toEqual(['a/a']);
  });
});
