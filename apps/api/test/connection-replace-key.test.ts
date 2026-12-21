import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { connectTestDb } from './helpers/db';
import { FakeStripe, charge, customer, invoice, price, product, refund, subscription } from './helpers/fake-stripe';
import { activityEvents, connections, sourceRuns, sources } from '../src/db/schema';
import { open, seal } from '../src/common/secretbox';
import { ConnectionsService } from '../src/connections/connections.service';
import { SourcesService } from '../src/sources/sources.service';
import { compareStripeIdentity, stripeRuntime } from '../src/connections/providers/stripe';
import { stripeTuning } from '../src/sources/providers/stripe-sync';
import type { ConnectionFetcher } from '../src/connections/providers';

/**
 * Ticket #1472 — "Replace key", end to end against the real app and database, Stripe replaced by `FakeStripe`. The real Stripe API is
 * never called and every key here is made up. The key literals are built at runtime (a literal `rk_live_…` trips secret scanners).
 */
const RK = (mode: string, rest: string) => ['rk', mode, rest].join('_');
const OLD_KEY = RK('test', '51NfakePinewoodOLDOLD1234567890');
const NEW_KEY = RK('test', '51NfakePinewoodNEWNEW1234567890');
const OTHER_ACCOUNT_KEY = RK('test', '51NfakeOtherCompanyKEY1234567890');
const LIVE_KEY = RK('live', '51NfakePinewoodLIVEKEY1234567890');
const SECRET_KEY = ['sk', 'test', '51NfakeSECRETSECRET9999'].join('_');
const PUBLISHABLE_KEY = ['pk', 'test', '51NfakePUBLISHABLE9999'].join('_');
const NEEDLES = [OLD_KEY, NEW_KEY, OTHER_ACCOUNT_KEY, LIVE_KEY, 'OLDOLD1234567890', 'NEWNEW1234567890', 'OtherCompanyKEY'];

let app: NestFastifyApplication;
let admin: { token: string; email: string };
let member: { token: string; email: string };
let wsId: string;
let spaceId: string;
let sourcesService: SourcesService;
let connectionsService: ConnectionsService;
const fake = new FakeStripe();
const { db, pool } = connectTestDb();

/** Everything the app said in a response, a log call or an audit row while this file ran. */
const bodies: string[] = [];
const logged: string[] = [];

async function inject(method: string, url: string, payload?: unknown, token = admin.token) {
  const res = await app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
  bodies.push(res.body);
  return res;
}

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    vi.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')));
  }
  app = await createTestApp();
  admin = await signUpUser(app, 'ReplaceKeyAdmin');
  member = await signUpUser(app, 'ReplaceKeyMember');
  wsId = (await inject('POST', '/workspaces', { name: 'Replace Key WS' })).json().id;
  spaceId = (await inject('GET', `/workspaces/${wsId}/spaces`)).json()[0].id;
  const invite = await inject('POST', `/workspaces/${wsId}/invites`, { email: member.email, role: 'member' });
  const inviteToken = new URL(invite.json().accept_url).searchParams.get('token')!;
  const accepted = await inject('POST', '/invites/accept', { token: inviteToken }, member.token);
  if (accepted.statusCode >= 300) throw new Error(`member invite failed: ${accepted.body}`);
  sourcesService = app.get(SourcesService);
  connectionsService = app.get(ConnectionsService);
  stripeRuntime.sleep = async () => undefined;
  stripeTuning.now = () => fake.clock * 1000;
  connectionsService.fetcher = fake.fetcher;
  sourcesService.fetcher = fake.fetcher;

  fake.key = OLD_KEY;
  for (let i = 1; i <= 3; i++) fake.add('customers', customer(i), fake.clock - 5000 + i);
  fake.add('products', product(1), fake.clock - 4000);
  const p1 = price(1, 'prod_0001', { nickname: 'Monthly' });
  fake.add('prices', p1, fake.clock - 3000);
  fake.add('subscriptions', subscription(1, 'cus_0001', p1), fake.clock - 2000);
  fake.add('invoices', invoice(1, 'cus_0001', 'sub_0001'), fake.clock - 1500);
  fake.add('charges', charge(1, 'cus_0001', 'in_0001'), fake.clock - 1000);
  fake.add('refunds', refund(1, 'ch_0001'), fake.clock - 500);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

const ROLES = ['customers', 'products', 'prices', 'subscriptions', 'invoices', 'payments', 'refunds'];
let connectionId: string;
let setup: { databases: Record<string, string>; sources: Array<{ role: string; source_id: string | null; attached: boolean }> };
const sourceOf = (role: string) => setup.sources.find((s) => s.role === role)!.source_id!;
const allSources = () => db.select().from(sources).where(eq(sources.workspaceId, wsId));
const connectionRow = async () => (await db.select().from(connections).where(eq(connections.id, connectionId)))[0]!;
const replace = (key: string, token = admin.token) => inject('POST', `/workspaces/${wsId}/connections/${connectionId}/replace-key`, { auth: { api_key: key } }, token);
async function syncNow(role: string) {
  const res = await inject('POST', `/workspaces/${wsId}/databases/${setup.databases[role]}/sources/${sourceOf(role)}/sync-now`);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as { status: string; error: string | null };
}

describe('the scenario the ticket describes: a rolled key must not orphan the seven sources', () => {
  it('connect, set up all seven sources, run them once', async () => {
    const created = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'stripe', name: 'Stripe (test)', auth: { api_key: OLD_KEY } });
    expect(created.statusCode, created.body).toBe(201);
    connectionId = created.json().id;
    // the account id is recorded from now on (a non-secret scope), next to the mode and the name
    expect(created.json().scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood']);
    const res = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, { space_id: spaceId, connection_id: connectionId });
    expect(res.statusCode, res.body).toBe(201);
    setup = res.json();
    expect(setup.sources.map((s) => s.role).sort()).toEqual([...ROLES].sort());
    expect(setup.sources.every((s) => s.attached)).toBe(true);
    for (const role of ROLES) expect((await syncNow(role)).status, role).toBe('ok');
  });

  it('the key is revoked: every source errors, with the one line that says where to fix it', async () => {
    fake.revoked = true;
    for (const role of ROLES) {
      const run = await syncNow(role);
      expect(run.status, role).toBe('error');
      expect(run.error, role).toContain('Replace the key in Settings → Integrations.');
    }
    expect((await allSources()).map((s) => s.status)).toEqual(Array(7).fill('error'));
  });

  it('replace the key (same account): the connection id is kept, all seven errored sources are active again, and the response carries no key', async () => {
    const before = await connectionRow();
    fake.revoked = false;
    fake.key = NEW_KEY; // Stripe: the old key is dead, the new one works
    const res = await replace(NEW_KEY);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ id: connectionId, provider: 'stripe', status: 'active', sources_reactivated: 7, identity_checked: true });
    expect(body.scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood']);
    expect(Object.keys(body)).not.toContain('auth');
    expect(res.body).not.toContain(NEW_KEY);

    // same row, new sealed key, nothing stored in plaintext
    const after = await connectionRow();
    expect(after.id).toBe(before.id);
    expect(after.authSealed).not.toBe(before.authSealed);
    expect((JSON.parse(open(after.authSealed)) as { api_key: string }).api_key).toBe(NEW_KEY);
    expect(JSON.stringify(after)).not.toContain('NEWNEW');

    // none orphaned: every source still points at THIS connection and is active
    const now = await allSources();
    expect(now.length).toBe(7);
    expect(now.every((s) => s.connectionId === connectionId && s.status === 'active')).toBe(true);
  });

  it('Sync now: all seven sources run green', async () => {
    for (const role of ROLES) {
      const run = await syncNow(role);
      expect(run.status, `${role}: ${run.error}`).toBe('ok');
    }
    expect((await allSources()).every((s) => s.status === 'active')).toBe(true);
    expect((await db.select().from(connections).where(eq(connections.workspaceId, wsId))).length).toBe(1);
  });

  it('the old key no longer works (it was really replaced, not just accepted)', async () => {
    const { auth } = await connectionsService.getDecryptedAuth(wsId, connectionId);
    expect((auth as { api_key: string }).api_key).toBe(NEW_KEY);
    expect(fake.calls.some((c) => c.authorization === `Bearer ${NEW_KEY}`)).toBe(true);
  });
});

describe('what Replace key refuses, and what it must leave alone', () => {
  const snapshot = async () => JSON.stringify({ c: await connectionRow(), s: await allSources() });

  it('a key from a DIFFERENT Stripe account: refused with a plain message; the connection and its sources are unchanged', async () => {
    const other = new FakeStripe();
    other.key = OTHER_ACCOUNT_KEY;
    other.account = { id: 'acct_1OtherCompany', business_profile: { name: 'Other Company Ltd' } };
    // a source in error, so "unchanged" would show if the refusal reactivated it
    await db.update(sources).set({ status: 'error' }).where(eq(sources.id, sourceOf('customers')));
    const before = await snapshot();
    const saved = connectionsService.fetcher;
    connectionsService.fetcher = other.fetcher;
    try {
      const res = await replace(OTHER_ACCOUNT_KEY);
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('different Stripe account');
      expect(res.body).toContain('Pinewood Coffee Roasters');
      expect(res.body).not.toContain(OTHER_ACCOUNT_KEY);
    } finally {
      connectionsService.fetcher = saved;
    }
    expect(await snapshot()).toBe(before);
    expect((await db.select().from(sources).where(eq(sources.id, sourceOf('customers'))))[0]!.status).toBe('error');
    expect((await connectionsService.getDecryptedAuth(wsId, connectionId)).auth).toEqual({ api_key: NEW_KEY });
    await db.update(sources).set({ status: 'active' }).where(eq(sources.id, sourceOf('customers')));
  });

  it('a live key on a test-mode connection is refused (one account id, two Stripe worlds)', async () => {
    const live = new FakeStripe();
    live.key = LIVE_KEY; // same account id as the connection
    const before = await snapshot();
    const saved = connectionsService.fetcher;
    connectionsService.fetcher = live.fetcher;
    try {
      const res = await replace(LIVE_KEY);
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('live-mode key');
      expect(res.body).toContain('test-mode data');
    } finally {
      connectionsService.fetcher = saved;
    }
    expect(await snapshot()).toBe(before);
  });

  it('sk_ and pk_ keys, an empty key and a field that is not the key are refused without echoing them', async () => {
    const before = await snapshot();
    for (const k of [SECRET_KEY, PUBLISHABLE_KEY, '']) {
      const res = await replace(k);
      expect(res.statusCode, k).toBe(422);
      if (k) expect(res.body).not.toContain(k);
    }
    const sk = await replace(SECRET_KEY);
    expect(sk.body).toContain('restricted key');
    const extra = await inject('POST', `/workspaces/${wsId}/connections/${connectionId}/replace-key`, { auth: { api_key: NEW_KEY, base_url: 'https://evil.example' } });
    expect(extra.statusCode).toBe(422);
    expect(extra.body).toContain('base_url');
    const none = await inject('POST', `/workspaces/${wsId}/connections/${connectionId}/replace-key`, { auth: {} });
    expect(none.statusCode).toBe(422);
    expect(await snapshot()).toBe(before);
  });

  it('a key Stripe rejects is refused, and what Stripe quoted is not echoed', async () => {
    const before = await snapshot();
    const res = await replace(RK('test', '51NfakeWRONGWRONGWRONG1234'));
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('rejected');
    expect(res.body).not.toContain('WRONGWRONG');
    expect(await snapshot()).toBe(before);
  });

  it('a member is refused (403) and nothing changes; an unknown connection is 404; a connection from another workspace is 404', async () => {
    const before = await snapshot();
    expect((await replace(NEW_KEY, member.token)).statusCode).toBe(403);
    expect(await snapshot()).toBe(before);
    expect((await inject('POST', `/workspaces/${wsId}/connections/00000000-0000-4000-8000-000000000000/replace-key`, { auth: { api_key: NEW_KEY } })).statusCode).toBe(404);
    const otherWs = (await inject('POST', '/workspaces', { name: 'Elsewhere' })).json().id as string;
    const cross = await inject('POST', `/workspaces/${otherWs}/connections/${connectionId}/replace-key`, { auth: { api_key: NEW_KEY } });
    expect(cross.statusCode).toBe(404);
  });

  it('only sources that ERRORED on this connection are touched: a paused one stays paused, another connection\'s errored source stays errored', async () => {
    const [other] = await db.insert(connections).values({ workspaceId: wsId, provider: 'stripe', name: 'Another Stripe', authSealed: seal(JSON.stringify({ api_key: NEW_KEY })), scopes: [], status: 'active', createdBy: admin.email }).returning();
    const paused = sourceOf('products');
    const errored = sourceOf('prices');
    await db.update(sources).set({ status: 'paused' }).where(eq(sources.id, paused));
    await db.update(sources).set({ status: 'error' }).where(eq(sources.id, errored));
    const [stray] = await db.insert(sources).values({ ...(await allSources())[0]!, id: undefined as never, connectionId: other!.id, status: 'error', name: 'stray' }).returning();

    const res = await replace(NEW_KEY);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().sources_reactivated).toBe(1);
    const status = async (id: string) => (await db.select().from(sources).where(eq(sources.id, id)))[0]!.status;
    expect(await status(paused)).toBe('paused');
    expect(await status(errored)).toBe('active');
    expect(await status(stray!.id)).toBe('error');
    await db.update(sources).set({ status: 'active' }).where(eq(sources.id, paused));
    await db.delete(sources).where(eq(sources.id, stray!.id));
    await db.delete(connections).where(eq(connections.id, other!.id));
  });
});

describe('a connection made before the account id was recorded', () => {
  it('is matched by account NAME, and gets the id from the new key; a different name is still refused', async () => {
    await db.update(connections).set({ scopes: ['mode:test', 'account:Pinewood Coffee Roasters'] }).where(eq(connections.id, connectionId));
    const res = await replace(NEW_KEY);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().identity_checked).toBe(true);
    expect((await connectionRow()).scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood']);

    await db.update(connections).set({ scopes: ['mode:test', 'account:Somebody Else Inc'] }).where(eq(connections.id, connectionId));
    const refused = await replace(NEW_KEY);
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain('different Stripe account');
    await db.update(connections).set({ scopes: ['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood'] }).where(eq(connections.id, connectionId));
  });

  it('the pure rule: "could not tell" is never "same account"', () => {
    const known = ['mode:test', 'account:A', 'account_id:acct_1'];
    // new key cannot read the account while the connection knows who it is: refused
    expect(compareStripeIdentity(known, ['mode:test']).ok).toBe(false);
    expect(compareStripeIdentity(['mode:test', 'account:A'], ['mode:test']).ok).toBe(false);
    // ticket #1475: neither side can say: REFUSED now (it used to be accepted as "unchecked")
    expect(compareStripeIdentity(['mode:test'], ['mode:test']).ok).toBe(false);
    // the connection never knew who it was: refused until a sync run records the id (ticket #1475), even for a key that can say
    expect(compareStripeIdentity(['mode:test'], known).ok).toBe(false);
    // same id wins even when the display name changed
    expect(compareStripeIdentity(known, ['mode:test', 'account:A renamed', 'account_id:acct_1'])).toEqual({ ok: true, checked: true });
    // a different id is refused even when the name is identical
    expect(compareStripeIdentity(known, ['mode:test', 'account:A', 'account_id:acct_2']).ok).toBe(false);
    // mode switch refused
    expect(compareStripeIdentity(known, ['mode:live', 'account:A', 'account_id:acct_1']).ok).toBe(false);
  });
});

describe('the audit log', () => {
  it('has one "connection key replaced" entry per replacement, attributed to the admin, with no key in it', async () => {
    const rows = await db.select().from(activityEvents).where(and(eq(activityEvents.workspaceId, wsId), eq(activityEvents.type, 'connection.key_replaced')));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const r of rows) {
      expect(r.recordId).toBeNull();
      expect(r.actorId).toBeTruthy();
      expect(r.payload).toMatchObject({ object: { kind: 'connection', id: connectionId, name: 'Stripe (test)' }, provider: 'stripe' });
    }
    expect(rows.some((r) => (r.payload as { sources_reactivated: number }).sources_reactivated === 7)).toBe(true);
    const log = await inject('GET', `/workspaces/${wsId}/audit-log?type=connection.key_replaced`);
    expect(log.statusCode, log.body).toBe(200);
    expect(log.json().data.length).toBeGreaterThanOrEqual(3);
  });
});

describe('another provider that takes a pasted key: the generic path', () => {
  let apifyId: string;
  const apify: ConnectionFetcher = async (url, init) => {
    const ok = (init.headers?.['authorization'] ?? '') === `Bearer ${apifyGood.key}`;
    return { status: ok ? 200 : 401, json: async () => ({ data: { username: 'u' } }), text: async () => '{}' };
  };
  const apifyGood = { key: 'apify_api_' + 'OLDKEY1' };

  it('apify: replaced in place, the id is kept, a source in error comes back, an extra field is refused', async () => {
    const saved = connectionsService.fetcher;
    connectionsService.fetcher = apify;
    try {
      const created = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'apify', name: 'Apify', auth: { api_key: apifyGood.key } });
      expect(created.statusCode, created.body).toBe(201);
      apifyId = created.json().id;
      const [src] = await db.insert(sources).values({ ...(await allSources())[0]!, id: undefined as never, connectionId: apifyId, status: 'error', name: 'apify src' }).returning();
      apifyGood.key = 'apify_api_' + 'NEWKEY2';
      const res = await inject('POST', `/workspaces/${wsId}/connections/${apifyId}/replace-key`, { auth: { api_key: apifyGood.key } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ id: apifyId, sources_reactivated: 1, identity_checked: false });
      expect(res.body).not.toContain('NEWKEY2');
      expect((await db.select().from(sources).where(eq(sources.id, src!.id)))[0]!.status).toBe('active');
      expect((await connectionsService.getDecryptedAuth(wsId, apifyId)).auth).toEqual({ api_key: apifyGood.key });
      // a dead key is refused and the stored one is untouched
      const bad = await inject('POST', `/workspaces/${wsId}/connections/${apifyId}/replace-key`, { auth: { api_key: 'apify_api_DEAD' } });
      expect(bad.statusCode).toBe(422);
      expect((await connectionsService.getDecryptedAuth(wsId, apifyId)).auth).toEqual({ api_key: apifyGood.key });
      await db.delete(sources).where(eq(sources.id, src!.id));
    } finally {
      connectionsService.fetcher = saved;
    }
  });

  it('openai: the key is replaced and the rest of the connection (its default model) is kept', async () => {
    const saved = connectionsService.fetcher;
    connectionsService.fetcher = async () => ({ status: 200, json: async () => ({ data: [] }), text: async () => '{}' });
    try {
      const created = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'openai', name: 'OpenAI', auth: { api_key: 'sk-old-fake-key-1', model: 'gpt-fake-model' } });
      expect(created.statusCode, created.body).toBe(201);
      const id = created.json().id as string;
      const res = await inject('POST', `/workspaces/${wsId}/connections/${id}/replace-key`, { auth: { api_key: 'sk-new-fake-key-2' } });
      expect(res.statusCode, res.body).toBe(200);
      expect((await connectionsService.getDecryptedAuth(wsId, id)).auth).toEqual({ api_key: 'sk-new-fake-key-2', model: 'gpt-fake-model' });
    } finally {
      connectionsService.fetcher = saved;
    }
  });

  it('http: only the credential changes; the base URL a credential may be sent to cannot be moved through here', async () => {
    const created = await inject('POST', `/workspaces/${wsId}/connections`, {
      provider: 'http', name: 'Internal API', auth: { base_url: 'https://api.example.com/v1', auth_style: 'bearer', token: 'tok_old' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const moved = await inject('POST', `/workspaces/${wsId}/connections/${id}/replace-key`, { auth: { token: 'tok_new', base_url: 'https://evil.example' } });
    expect(moved.statusCode).toBe(422);
    const ok = await inject('POST', `/workspaces/${wsId}/connections/${id}/replace-key`, { auth: { auth_style: 'bearer', token: 'tok_new' } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().base_url).toBe('https://api.example.com/v1');
    expect((await connectionsService.getDecryptedAuth(wsId, id)).auth).toEqual({ base_url: 'https://api.example.com/v1', auth_style: 'bearer', token: 'tok_new' });
  });

  it('a provider with no pasted key (SMTP) and an OAuth provider say so, in a sentence', async () => {
    // Through the service, not the route: the route allows 20 replacements a minute per caller, and the scenarios above spent them.
    const [smtp] = await db.insert(connections).values({ workspaceId: wsId, provider: 'smtp', name: 'Mail', authSealed: seal('{}'), scopes: [], status: 'active', createdBy: admin.email }).returning();
    await expect(connectionsService.replaceKey(wsId, smtp!.id, { auth: { password: 'x' } })).rejects.toThrow(/no single key to replace/);
    const [g] = await db.insert(connections).values({ workspaceId: wsId, provider: 'google', name: 'G', authSealed: seal('{}'), scopes: [], status: 'active', createdBy: admin.email }).returning();
    await expect(connectionsService.replaceKey(wsId, g!.id, { auth: { api_key: 'x' } })).rejects.toThrow(/sign-in/);
  });
});

describe('the key appears 0 times anywhere the app writes or answers', () => {
  it('responses, log calls, audit rows, source runs, sources and the connections table', async () => {
    expect(bodies.length).toBeGreaterThan(20);
    for (const needle of NEEDLES) {
      for (const b of bodies) expect(b.includes(needle), `a response carried ${needle.slice(0, 12)}…`).toBe(false);
      for (const l of logged) expect(l.includes(needle), `a log call carried ${needle.slice(0, 12)}…`).toBe(false);
    }
    const dump = JSON.stringify({
      connections: await db.select().from(connections).where(eq(connections.workspaceId, wsId)),
      sources: await db.select().from(sources).where(eq(sources.workspaceId, wsId)),
      runs: await db.select().from(sourceRuns),
      audit: await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, wsId)),
    });
    for (const needle of NEEDLES) expect(dump.includes(needle), `the database held ${needle.slice(0, 12)}…`).toBe(false);
  });
});
