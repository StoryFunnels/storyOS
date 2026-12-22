import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { GithubService } from '../src/integrations/github.service';
import { GithubWebhookService } from '../src/integrations/github-webhook.service';

/**
 * Ticket #1476 — two workspaces connect the SAME GitHub App installation (one org, two workspaces). `resolveByInstallation` used to
 * return the earliest-created workspace only, so the later one never saw an event for a repo only it watched.
 *
 * Fixture: "Agency" is created first and watches `acme/site`; "Pages" is created second and watches `acme/pages`. Both hold the same
 * installation id. Names are fake; ids are unique per run so a reused database cannot put a third holder on the installation.
 */
const APP_SECRET = `shared-installation-app-secret-${Math.random().toString(36).slice(2)}`;
const INSTALLATION_ID = 600_000_000 + Math.floor(Math.random() * 300_000_000);

interface Ws {
  token: string;
  id: string;
  ticketsDbId: string;
  stateApi: string;
  doneId: string;
  inProgressId: string;
}

let app: NestFastifyApplication;
let agency: Ws;
let pages: Ws;

const as = (ws: Ws, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(ws.token), payload: payload as never });

async function makeWorkspace(name: string, repos: string[]): Promise<Ws> {
  const user = await signUpUser(app, name);
  const ws = { token: user.token } as Ws;
  ws.id = (await as(ws, 'POST', '/workspaces', { name: `${name} WS` })).json().id;
  const spaceId = (await as(ws, 'GET', `/workspaces/${ws.id}/spaces`)).json()[0].id;
  ws.ticketsDbId = (await as(ws, 'POST', `/workspaces/${ws.id}/databases`, { space_id: spaceId, name: 'Issues Board' })).json().id;
  const state = (
    await as(ws, 'POST', `/workspaces/${ws.id}/databases/${ws.ticketsDbId}/fields`, {
      display_name: 'State',
      type: 'select',
      config: {},
      options: [{ label: 'Todo' }, { label: 'In Progress' }, { label: 'Done' }],
    })
  ).json();
  ws.stateApi = state.apiName;
  ws.inProgressId = state.options.find((o: { label: string }) => o.label === 'In Progress').id;
  ws.doneId = state.options.find((o: { label: string }) => o.label === 'Done').id;
  const saved = await as(ws, 'POST', `/workspaces/${ws.id}/integrations/github`, {
    repos,
    link_database_id: ws.ticketsDbId,
    state_automation: { merged: 'Done', opened: 'In Progress' },
  });
  expect(saved.statusCode, saved.body).toBe(201);
  await app.get(GithubService).saveInstallationId(ws.id, INSTALLATION_ID);
  return ws;
}

function pr(repo: string, number: number, branch: string, action = 'opened', merged = false) {
  return {
    action,
    repository: { full_name: repo },
    installation: { id: INSTALLATION_ID },
    pull_request: {
      number,
      title: `Pinewood change ${number}`,
      state: action === 'closed' ? 'closed' : 'open',
      merged,
      merged_at: merged ? '2026-12-22T00:00:00Z' : null,
      draft: false,
      html_url: `https://github.com/${repo}/pull/${number}`,
      body: null,
      user: { login: 'dana-pinewood' },
      head: { ref: branch, sha: 'deadbeef' },
    },
  };
}

function deliver(payload: unknown, event = 'pull_request') {
  const body = JSON.stringify(payload);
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

async function ticket(ws: Ws, name: string) {
  const res = await as(ws, 'POST', `/workspaces/${ws.id}/databases/${ws.ticketsDbId}/records`, { values: { name } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string; number: number };
}
const getTicket = async (ws: Ws, id: string) =>
  (await as(ws, 'GET', `/workspaces/${ws.id}/databases/${ws.ticketsDbId}/records/${id}`)).json();

async function pulls(ws: Ws) {
  const dbs = (await as(ws, 'GET', `/workspaces/${ws.id}/databases`)).json();
  const db = dbs.find((d: { name: string }) => d.name === 'GitHub Pull Requests');
  if (!db) return [];
  const list = (await as(ws, 'GET', `/workspaces/${ws.id}/databases/${db.id}/records?limit=100`)).json();
  return list.data as Array<{ id: string; values: Record<string, unknown> }>;
}
const config = async (ws: Ws) => (await as(ws, 'GET', `/workspaces/${ws.id}/integrations/github`)).json();
const ignoredCount = async (ws: Ws, repo: string): Promise<number> =>
  ((await config(ws)).ignored_deliveries.repos.find((r: { repo: string }) => r.repo === repo)?.count as number | undefined) ?? 0;

beforeAll(async () => {
  app = await createTestApp();
  // No test may reach the real api.github.com.
  app.get(GithubService).fetcher = async () => ({ state: 'pending' });
  agency = await makeWorkspace('Agency', ['acme/site']);
  // Created second, so the old LIMIT 1 would have picked `agency` for every event on this installation.
  pages = await makeWorkspace('Pages', ['acme/pages']);
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  process.env.GITHUB_APP_WEBHOOK_SECRET = APP_SECRET;
});
afterEach(() => {
  delete process.env.GITHUB_APP_WEBHOOK_SECRET;
});

describe('ticket #1476 — a shared installation reaches every workspace that watches the repo', () => {
  it('delivers a repo only the LATER workspace watches to it, with branch, author and its issue link; the earlier one only tallies', async () => {
    const issue = await ticket(pages, 'Pinewood checkout polish');
    const res = await deliver(pr('acme/pages', 31, `story-${issue.number}`));
    expect(res.statusCode, res.body).toBe(200);
    // Only one of the two workspaces watches the repo, so the answer is the Pages one.
    expect(res.json().linked_record_id).toBe(issue.id);
    expect(res.json().workspaces).toEqual({ matched: 2, processed: 1, skipped: 1, failed: 0 });

    const got = await pulls(pages);
    expect(got).toHaveLength(1);
    expect(got[0]!.values.branch).toBe(`story-${issue.number}`);
    expect(got[0]!.values.author_login).toBe('dana-pinewood');
    expect((await getTicket(pages, issue.id)).values[pages.stateApi]).toBe(pages.inProgressId);

    // The earlier workspace gets nothing but today's "not tracked" tally.
    expect(await pulls(agency)).toEqual([]);
    expect(await ignoredCount(agency, 'acme/pages')).toBe(1);
    expect(await ignoredCount(pages, 'acme/pages')).toBe(0);
  });

  it('merging moves the linked issue to the merged state, in the workspace that watches the repo', async () => {
    const issue = await ticket(pages, 'Pinewood invoice export');
    await deliver(pr('acme/pages', 32, `story-${issue.number}`));
    const res = await deliver(pr('acme/pages', 32, `story-${issue.number}`, 'closed', true));
    expect(res.json().state_applied).toBe('Done');
    expect((await getTicket(pages, issue.id)).values[pages.stateApi]).toBe(pages.doneId);
  });

  it('a repo BOTH watch reaches both, each writes its own PR record, and a replay duplicates nothing in either', async () => {
    await as(pages, 'POST', `/workspaces/${pages.id}/integrations/github`, { repos: ['acme/pages', 'acme/shared'] });
    await as(agency, 'POST', `/workspaces/${agency.id}/integrations/github`, { repos: ['acme/site', 'acme/shared'] });
    const a = await ticket(agency, 'Pinewood agency item');
    const p = await ticket(pages, 'Pinewood pages item');
    const before = { a: (await pulls(agency)).length, p: (await pulls(pages)).length };

    // Same delivery, one body: each workspace links it to ITS record via its own branch convention.
    const payload = pr('acme/shared', 40, `story-${a.number}`);
    const res = await deliver(payload);
    expect(res.json().workspaces).toEqual({ matched: 2, processed: 2, skipped: 0, failed: 0 });
    expect((await pulls(agency)).length).toBe(before.a + 1);
    expect((await pulls(pages)).length).toBe(before.p + 1);
    expect((await getTicket(agency, a.id)).values[agency.stateApi]).toBe(agency.inProgressId);
    // Pages' ticket with the SAME public number is a different record in a different workspace; the branch names ticket #a.number there.
    expect(p.id).not.toBe(a.id);

    // Replay (GitHub redelivers freely): same delivery again → still one PR record per workspace.
    await deliver(payload);
    await deliver(payload);
    expect((await pulls(agency)).length).toBe(before.a + 1);
    expect((await pulls(pages)).length).toBe(before.p + 1);
  });

  it('one workspace throwing does not stop the other, and the answer stays a 200', async () => {
    await as(agency, 'POST', `/workspaces/${agency.id}/integrations/github`, { repos: ['acme/site', 'acme/boom'] });
    await as(pages, 'POST', `/workspaces/${pages.id}/integrations/github`, { repos: ['acme/pages', 'acme/boom'] });
    const github = app.get(GithubService);
    const realUpsert = github.upsert.bind(github);
    // Agency is the earlier workspace, so it is processed FIRST and its failure must not take Pages down with it.
    github.upsert = (async (membership: { workspaceId: string }, ...rest: unknown[]) => {
      if (membership.workspaceId === agency.id) throw new Error('agency write failed');
      return (realUpsert as (...a: unknown[]) => unknown)(membership, ...rest);
    }) as typeof github.upsert;
    try {
      const res = await deliver(pr('acme/boom', 50, 'feature/x'));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().workspaces).toEqual({ matched: 2, processed: 1, skipped: 0, failed: 1 });
      expect((await pulls(pages)).some((r) => r.values.number === 50)).toBe(true);
      expect((await pulls(agency)).some((r) => r.values.number === 50)).toBe(false);
    } finally {
      github.upsert = realUpsert as typeof github.upsert;
    }
  });

  it('a lone workspace on an installation answers exactly as before (no `workspaces` block)', async () => {
    const solo = await makeWorkspace('Solo', ['acme/solo']);
    // Move it to its own installation so it is the only holder.
    await app.get(GithubService).saveInstallationId(solo.id, INSTALLATION_ID + 1);
    const res = await deliver({ ...pr('acme/solo', 60, 'feature/solo'), installation: { id: INSTALLATION_ID + 1 } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().workspaces).toBeUndefined();
    expect(res.json().pull_request_record_id).toBeTruthy();
  });
});

describe('ticket #1476 AC 5 — a workspace never receives events its own connection cannot read', () => {
  it('a workspace on a DIFFERENT installation gets nothing for the same repo name', async () => {
    const other = await makeWorkspace('Elsewhere', ['acme/pages']);
    await app.get(GithubService).saveInstallationId(other.id, INSTALLATION_ID + 2);
    await deliver(pr('acme/pages', 70, 'feature/only-ours'));
    expect(await pulls(other)).toEqual([]);
    expect(await ignoredCount(other, 'acme/pages')).toBe(0);
    expect((await pulls(pages)).some((r) => r.values.number === 70)).toBe(true);
  });

  it('a workspace that disconnected GitHub is no longer a target', async () => {
    const leaver = await makeWorkspace('Leaver', ['acme/pages']);
    await as(leaver, 'POST', `/workspaces/${leaver.id}/integrations/github/disconnect`);
    const res = await deliver(pr('acme/pages', 71, 'feature/after-disconnect'));
    expect(res.statusCode, res.body).toBe(200);
    expect(await pulls(leaver)).toEqual([]);
  });

  it('the installation is re-checked at delivery time: a workspace that lost it between the lookup and the write gets nothing', async () => {
    const racer = await makeWorkspace('Racer', ['acme/pages']);
    const webhook = app.get(GithubWebhookService) as unknown as { resolveByInstallation: (p: unknown) => Promise<string[]> };
    const real = webhook.resolveByInstallation.bind(webhook);
    // The lookup names the racer, then the racer disconnects before its turn comes.
    webhook.resolveByInstallation = async (p) => {
      const ids = await real(p);
      await as(racer, 'POST', `/workspaces/${racer.id}/integrations/github/disconnect`);
      return ids;
    };
    try {
      const res = await deliver(pr('acme/pages', 72, 'feature/race'));
      expect(res.statusCode, res.body).toBe(200);
      expect(await pulls(racer)).toEqual([]);
    } finally {
      webhook.resolveByInstallation = real;
    }
  });

  it('an unknown installation is still a 200 no-op', async () => {
    const res = await deliver({ ...pr('acme/pages', 73, 'x'), installation: { id: 99999999 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().skipped).toBe('unknown_installation');
  });
});
