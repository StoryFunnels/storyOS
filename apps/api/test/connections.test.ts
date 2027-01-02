import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { ConnectionsService } from '../src/connections/connections.service';
import type { ConnectionFetcher } from '../src/connections/providers';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { automationJobs, connections as connectionsTable } from '../src/db/schema';

let app: NestFastifyApplication;
let admin: { token: string; email: string };
let member: { token: string; email: string };
let wsId: string;
let connections: ConnectionsService;
let db: Db;

/** Every outbound "call the provider" request the service made — captured
 * instead of touching a real network, exactly like webhooks.test.ts's `sent`. */
let calls: Array<{ url: string }> = [];
let nextStatus = 200;
let nextJson: unknown = {};

async function inject(method: string, url: string, payload?: unknown, token = admin.token) {
  return app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: authed(token),
    payload: payload as never,
  });
}

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'ConnAdmin');
  member = await signUpUser(app, 'ConnMember');
  wsId = (await inject('POST', '/workspaces', { name: 'Connections WS' })).json().id;

  const invite = await inject('POST', `/workspaces/${wsId}/invites`, { email: member.email, role: 'member' });
  const inviteToken = new URL(invite.json().accept_url).searchParams.get('token')!;
  const accepted = await inject('POST', '/invites/accept', { token: inviteToken }, member.token);
  if (accepted.statusCode >= 300) throw new Error(`member invite failed: ${accepted.body}`);

  connections = app.get(ConnectionsService);
  db = app.get(DB);
  const fetcher: ConnectionFetcher = async (url) => {
    calls.push({ url });
    return { status: nextStatus, json: async () => nextJson, text: async () => JSON.stringify(nextJson) };
  };
  connections.fetcher = fetcher;
});

afterAll(async () => {
  await app.close();
});


/** #1048: the cookie `/start` set on "this browser", as a Cookie header for the callback. */
function cookieFrom(start: { headers: Record<string, unknown> }): string {
  const raw = start.headers['set-cookie'];
  const first = String(Array.isArray(raw) ? raw[0] : raw);
  return first.split(';')[0]!;
}

describe('connections registry (MN-252)', () => {
  it('lists the provider catalog', async () => {
    const res = await inject('GET', `/workspaces/${wsId}/connections/providers`);
    expect(res.statusCode).toBe(200);
    const providers = res.json().data as Array<{ id: string; label: string }>;
    const ids = providers.map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['apify', 'resend', 'google', 'openai']));
    expect(providers.find((provider) => provider.id === 'google')?.label).toBe('YouTube');
  });

  it('the catalog carries tier + a server-authoritative availability per provider (#345/#346)', async () => {
    // Ensure a self-managed, unconfigured baseline for the oauth provider.
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    const res = await inject('GET', `/workspaces/${wsId}/connections/providers`);
    expect(res.statusCode).toBe(200);
    const providers = res.json().data as Array<{
      id: string;
      tier: string;
      availability: string;
    }>;
    const byId = (id: string) => providers.find((p) => p.id === id)!;

    // #346: every provider is classified, api_key vs oauth_managed.
    expect(byId('apify').tier).toBe('api_key');
    expect(byId('airtable').tier).toBe('api_key'); // ticket #548: a personal access token the person owns
    expect(byId('clickup').tier).toBe('api_key'); // ticket #1504: a personal API token the person owns
    expect(byId('monday').tier).toBe('api_key'); // ticket #1506: a personal API token the person owns
    expect(byId('asana').tier).toBe('api_key'); // ticket #1505: a personal access token the person owns
    expect(byId('trello').tier).toBe('api_key'); // ticket #1490: a key and token the person owns
    expect(byId('notion').tier).toBe('api_key'); // ticket #258: an internal integration token the person owns
    expect(byId('resend').tier).toBe('api_key');
    expect(byId('smtp').tier).toBe('api_key');
    expect(byId('http').tier).toBe('api_key');
    // #352 — Tyron BYO key is api_key tier specifically so it works
    // identically on hosted and self-managed, same as every other
    // bring-your-own-credential provider.
    expect(byId('openai').tier).toBe('api_key');
    expect(byId('openai').availability).toBe('connectable');
    expect(byId('google').tier).toBe('oauth_managed');
    expect(byId('google-calendar').tier).toBe('oauth_managed');

    // #345: api_key ⇒ connectable; oauth_managed self-managed + env absent ⇒
    // operator_config (the test app has no Stripe/STORYOS_HOSTED ⇒ self-managed).
    expect(byId('apify').availability).toBe('connectable');
    expect(byId('airtable').availability).toBe('connectable');
    expect(byId('clickup').availability).toBe('connectable');
    expect(byId('monday').availability).toBe('connectable');
    expect(byId('asana').availability).toBe('connectable');
    expect(byId('trello').availability).toBe('connectable');
    expect(byId('notion').availability).toBe('connectable');
    expect(byId('http').availability).toBe('connectable');
    expect(byId('google').availability).toBe('operator_config');
    expect(byId('google-calendar').availability).toBe('operator_config');
  });

  it('an oauth_managed provider flips to connectable once the operator sets its OAuth env (#345)', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    try {
      const providers = (await inject('GET', `/workspaces/${wsId}/connections/providers`)).json()
        .data as Array<{ id: string; availability: string; oauth?: { configured: boolean } }>;
      const google = providers.find((p) => p.id === 'google')!;
      expect(google.availability).toBe('connectable');
      expect(google.oauth?.configured).toBe(true);
    } finally {
      delete process.env.GOOGLE_CLIENT_ID;
      delete process.env.GOOGLE_CLIENT_SECRET;
    }
  });

  it('rejects create with a failing healthCheck (422) and never inserts a row', async () => {
    nextStatus = 401;
    const res = await inject('POST', `/workspaces/${wsId}/connections`, {
      provider: 'apify',
      name: 'Bad Apify key',
      auth: { api_key: 'invalid' },
    });
    expect(res.statusCode).toBe(422);

    const list = await inject('GET', `/workspaces/${wsId}/connections`);
    expect(list.json().data.find((c: { name: string }) => c.name === 'Bad Apify key')).toBeUndefined();
  });

  it('creates a connection when the healthCheck passes, and never returns the secret', async () => {
    nextStatus = 200;
    const created = await inject('POST', `/workspaces/${wsId}/connections`, {
      provider: 'apify',
      name: 'Prod Apify',
      auth: { api_key: 'apify_api_super_secret_token' },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body.id).toBeDefined();
    expect(body.status).toBe('active');
    // The redaction contract (MN-252 AC): grep the raw response for the secret
    // or any auth-shaped field name — neither should ever appear.
    expect(created.body).not.toContain('apify_api_super_secret_token');
    expect(created.body).not.toContain('auth_sealed');
    expect(created.body).not.toContain('authSealed');

    const listed = await inject('GET', `/workspaces/${wsId}/connections`);
    expect(listed.statusCode).toBe(200);
    // Redaction test for the list endpoint too — the actual AC target.
    expect(listed.body).not.toContain('apify_api_super_secret_token');
    expect(listed.body).not.toContain('auth_sealed');
    expect(listed.body).not.toContain('authSealed');
    const row = listed.json().data.find((c: { id: string }) => c.id === body.id);
    expect(row).toEqual(
      expect.objectContaining({ id: body.id, provider: 'apify', name: 'Prod Apify', status: 'active' }),
    );
    expect(Object.keys(row)).not.toContain('auth');
    expect(Object.keys(row)).not.toContain('auth_sealed');

    await inject('DELETE', `/workspaces/${wsId}/connections/${body.id}`);
  });

  it('admin-only: a member is rejected (403) on every mutation, but can still list', async () => {
    const create = await inject(
      'POST',
      `/workspaces/${wsId}/connections`,
      { provider: 'apify', name: 'Member attempt', auth: { api_key: 'x' } },
      member.token,
    );
    expect(create.statusCode, `a member must be refused, not 404'd: ${create.body}`).toBe(403);

    const list = await inject('GET', `/workspaces/${wsId}/connections`, undefined, member.token);
    expect(list.statusCode, 'read access is member-level, not admin-only').toBe(200);

    // Positive control: the member really is in this workspace.
    expect((await inject('GET', `/workspaces/${wsId}/databases`, undefined, member.token)).statusCode).toBe(200);
  });

  it('admin-only: delete and test also 403 a member', async () => {
    nextStatus = 200;
    const created = (
      await inject('POST', `/workspaces/${wsId}/connections`, {
        provider: 'apify',
        name: 'For member-403 checks',
        auth: { api_key: 'apify_x' },
      })
    ).json();

    const del = await inject('DELETE', `/workspaces/${wsId}/connections/${created.id}`, undefined, member.token);
    expect(del.statusCode).toBe(403);
    const test = await inject('POST', `/workspaces/${wsId}/connections/${created.id}/test`, undefined, member.token);
    expect(test.statusCode).toBe(403);

    await inject('DELETE', `/workspaces/${wsId}/connections/${created.id}`);
  });

  it('disconnect hard-deletes the row', async () => {
    nextStatus = 200;
    const created = (
      await inject('POST', `/workspaces/${wsId}/connections`, {
        provider: 'apify',
        name: 'To delete',
        auth: { api_key: 'apify_y' },
      })
    ).json();

    const del = await inject('DELETE', `/workspaces/${wsId}/connections/${created.id}`);
    expect(del.statusCode).toBe(200);

    const list = await inject('GET', `/workspaces/${wsId}/connections`);
    expect(list.json().data.find((c: { id: string }) => c.id === created.id)).toBeUndefined();

    // A second delete finds nothing — no tombstone.
    const again = await inject('DELETE', `/workspaces/${wsId}/connections/${created.id}`);
    expect(again.statusCode).toBe(404);
  });

  it('/test re-runs the health check and flips status on failure', async () => {
    nextStatus = 200;
    const created = (
      await inject('POST', `/workspaces/${wsId}/connections`, {
        provider: 'apify',
        name: 'Flaky',
        auth: { api_key: 'apify_z' },
      })
    ).json();

    nextStatus = 500;
    const failing = await inject('POST', `/workspaces/${wsId}/connections/${created.id}/test`);
    expect(failing.statusCode).toBe(422);
    const afterFail = (await inject('GET', `/workspaces/${wsId}/connections`)).json().data.find(
      (c: { id: string }) => c.id === created.id,
    );
    expect(afterFail.status).toBe('error');

    nextStatus = 200;
    const passing = await inject('POST', `/workspaces/${wsId}/connections/${created.id}/test`);
    expect(passing.statusCode).toBe(201);
    const afterPass = (await inject('GET', `/workspaces/${wsId}/connections`)).json().data.find(
      (c: { id: string }) => c.id === created.id,
    );
    expect(afterPass.status).toBe('active');

    await inject('DELETE', `/workspaces/${wsId}/connections/${created.id}`);
  });

  it('OAuth: connect 302s with a signed state (admin only)', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    const res = await inject('GET', `/workspaces/${wsId}/connections/oauth/google/start`);
    expect(res.statusCode).toBe(302);
    const location = String(res.headers.location);
    expect(location).toContain('accounts.google.com');
    expect(location).toContain('state=');

    const asMember = await inject(
      'GET',
      `/workspaces/${wsId}/connections/oauth/google/start`,
      undefined,
      member.token,
    );
    expect(asMember.statusCode).toBe(403);
  });

  it('OAuth: callback with a forged/tampered state is rejected (400), before any provider work', async () => {
    calls = []; // isolate from prior tests' healthCheck calls
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/connections/oauth/callback?state=totally-forged-state&code=abc',
    });
    expect(res.statusCode).toBe(400);
    expect(calls).toHaveLength(0); // never reached the token exchange
  });

  it('OAuth: callback with a good state but no code redirects with an error, not a 500', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    const start = await inject('GET', `/workspaces/${wsId}/connections/oauth/google/start`);
    const state = new URL(String(start.headers.location)).searchParams.get('state')!;

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/connections/oauth/callback?state=${encodeURIComponent(state)}`,
      headers: { cookie: cookieFrom(start) },
    });
    expect(res.statusCode).toBe(302);
    expect(String(res.headers.location)).toContain('/settings/connections?error=');
  });

  it('#1048: /start sets an HttpOnly, SameSite=Lax nonce cookie scoped to the callback path', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    const start = await inject('GET', `/workspaces/${wsId}/connections/oauth/google/start`);
    const cookie = String(start.headers['set-cookie']);
    expect(cookie).toMatch(/^storyos_oauth_nonce=[A-Za-z0-9_-]+;/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/api/v1/connections/oauth');
    expect(cookie).toContain('Max-Age=600');
  });

  it('#1048: a valid state opened in ANOTHER browser (no cookie, or another connect\'s cookie) is refused before the code is exchanged', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    const start = await inject('GET', `/workspaces/${wsId}/connections/oauth/google/start`);
    const state = new URL(String(start.headers.location)).searchParams.get('state')!;
    const other = await inject('GET', `/workspaces/${wsId}/connections/oauth/google/start`);
    calls = [];
    nextStatus = 200;
    nextJson = { access_token: 'ya29.stolen', refresh_token: 'r', expires_in: 3600 };

    for (const headers of [{}, { cookie: cookieFrom(other) }, { cookie: 'storyos_oauth_nonce=../../etc' }]) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/connections/oauth/callback?state=${encodeURIComponent(state)}&code=c`, headers });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('different browser');
    }
    expect(calls).toHaveLength(0); // never reached the token exchange
  });

  it('#1048: a state completes ONCE: replaying the same callback (same browser) is refused', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    const start = await inject('GET', `/workspaces/${wsId}/connections/oauth/google/start`);
    const state = new URL(String(start.headers.location)).searchParams.get('state')!;
    const url = `/api/v1/connections/oauth/callback?state=${encodeURIComponent(state)}&code=once-code`;
    nextStatus = 200;
    nextJson = { access_token: 'ya29.once', refresh_token: 'r', expires_in: 3600 };

    const first = await app.inject({ method: 'GET', url, headers: { cookie: cookieFrom(start) } });
    expect(first.statusCode).toBe(302);
    expect(String(first.headers.location)).toContain('connected=google');
    expect(String(first.headers['set-cookie'])).toContain('Max-Age=0'); // the browser drops it

    calls = [];
    const replay = await app.inject({ method: 'GET', url, headers: { cookie: cookieFrom(start) } });
    expect(replay.statusCode).toBe(400);
    expect(calls).toHaveLength(0);

    const google = (await inject('GET', `/workspaces/${wsId}/connections`)).json().data.filter((c: { provider: string }) => c.provider === 'google');
    for (const c of google) await inject('DELETE', `/workspaces/${wsId}/connections/${c.id}`);
  });

  it('refresh loop: a failed refresh flips status to expired and notifies the creator', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';

    // Complete an OAuth connect end-to-end: start → callback with a good code.
    const start = await inject('GET', `/workspaces/${wsId}/connections/oauth/google/start`);
    const state = new URL(String(start.headers.location)).searchParams.get('state')!;

    nextStatus = 200;
    nextJson = { access_token: 'ya29.initial', refresh_token: 'refresh-1', expires_in: 1 }; // expires almost immediately
    const callback = await app.inject({
      method: 'GET',
      url: `/api/v1/connections/oauth/callback?state=${encodeURIComponent(state)}&code=good-code`,
      headers: { cookie: cookieFrom(start) },
    });
    expect(callback.statusCode).toBe(302);
    expect(String(callback.headers.location)).toContain('connected=google');

    const listed = (await inject('GET', `/workspaces/${wsId}/connections`)).json().data;
    const conn = listed.find((c: { provider: string }) => c.provider === 'google');
    expect(conn).toBeDefined();
    expect(conn.status).toBe('active');

    // The token is already "expired" (1 second ttl) — the refresh sweep should
    // pick it up. Make the refresh call itself fail.
    nextStatus = 400;
    await connections.refreshDueTokens();

    const afterRefresh = (await inject('GET', `/workspaces/${wsId}/connections`)).json().data.find(
      (c: { id: string }) => c.id === conn.id,
    );
    expect(afterRefresh.status).toBe('expired');

    const notifs = await inject('GET', `/workspaces/${wsId}/notifications?type=connection_error`);
    expect(notifs.statusCode).toBe(200);
    expect(
      notifs
        .json()
        .data.some((n: { type: string; snippet: string }) => n.type === 'connection_error' && n.snippet?.includes('google')),
    ).toBe(true);

    await inject('DELETE', `/workspaces/${wsId}/connections/${conn.id}`);
  });

  it('MN-264: the list surfaces a 24h failed-job count and the breaker state, and /resume clears the breaker', async () => {
    nextStatus = 200;
    const created = await inject('POST', `/workspaces/${wsId}/connections`, {
      provider: 'apify',
      name: 'Health strip target',
      auth: { api_key: 'x' },
    });
    expect(created.statusCode).toBe(201);
    const connId = created.json().id;

    // Two failed jobs inside the 24h window, one outside it — only the two
    // recent ones should count.
    const recent = new Date();
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const [i, at] of [recent, recent, stale].entries()) {
      const [job] = await db
        .insert(automationJobs)
        .values({
          workspaceId: wsId,
          ruleId: null,
          runId: null,
          connectionId: connId,
          actionIndex: 0,
          kind: 'test.health-strip',
          payload: {},
          idempotencyKey: `health-strip:${connId}:${i}`,
          status: 'failed',
        })
        .returning();
      // updatedAt is $onUpdate-only (set at insert to now()) — force it to the
      // intended bucket with a real UPDATE so it reflects "when this failed".
      await db.update(automationJobs).set({ updatedAt: at }).where(eq(automationJobs.id, job!.id));
    }
    await db
      .update(connectionsTable)
      .set({ breakerOpenUntil: new Date(Date.now() + 30 * 60_000), errorStreak: 10 })
      .where(eq(connectionsTable.id, connId));

    const listed = (await inject('GET', `/workspaces/${wsId}/connections`)).json().data;
    const row = listed.find((c: { id: string }) => c.id === connId);
    expect(row.error_count_24h).toBe(2);
    expect(row.breaker_open_until).not.toBeNull();

    // A member can read the health fields (list is read-scope) but not resume.
    const memberResume = await inject('POST', `/workspaces/${wsId}/connections/${connId}/resume`, undefined, member.token);
    expect(memberResume.statusCode).toBe(403);

    const resumed = await inject('POST', `/workspaces/${wsId}/connections/${connId}/resume`);
    expect(resumed.statusCode).toBe(201);
    expect(resumed.json().breaker_open_until).toBeNull();

    const afterResume = (await inject('GET', `/workspaces/${wsId}/connections`)).json().data.find(
      (c: { id: string }) => c.id === connId,
    );
    expect(afterResume.breaker_open_until).toBeNull();

    await inject('DELETE', `/workspaces/${wsId}/connections/${connId}`);
  });
});
