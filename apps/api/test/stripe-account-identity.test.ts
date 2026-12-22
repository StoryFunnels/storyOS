import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { connectTestDb } from './helpers/db';
import { FakeStripe, customer } from './helpers/fake-stripe';
import { activityEvents, connections, sourceRuns, sources } from '../src/db/schema';
import { open } from '../src/common/secretbox';
import { ConnectionsService } from '../src/connections/connections.service';
import { SourcesService } from '../src/sources/sources.service';
import { STRIPE_ACCOUNT_READ_REQUIRED, stripeRuntime } from '../src/connections/providers/stripe';
import { stripeTuning } from '../src/sources/providers/stripe-sync';
import type { ConnectionFetcher } from '../src/connections/providers';

/**
 * Ticket #1475 — a Stripe key must be able to NAME ITS ACCOUNT, or it is refused. Closes the fail-open path ticket #1472 left: with no
 * Account read on either side, Replace key used to accept a key from a different company. Stripe is replaced by `FakeStripe`; every key
 * is made up and built at runtime (a literal `rk_live_…` trips secret scanners).
 */
const RK = (mode: string, rest: string) => ['rk', mode, rest].join('_');
const KEY_A = RK('test', '51NfakeIdentityAAAA1234567890');
const KEY_B = RK('test', '51NfakeIdentityBBBB1234567890');
const KEY_C = RK('test', '51NfakeIdentityCCCC1234567890');
const KEY_LIMITED = RK('test', '51NfakeIdentityLIMITED1234567890');
const KEY_OTHER = RK('test', '51NfakeIdentityOTHER1234567890');
const KEY_NOREAD = RK('test', '51NfakeIdentityNOREAD1234567890');
const NEEDLES = [KEY_A, KEY_B, KEY_C, KEY_LIMITED, KEY_OTHER, KEY_NOREAD, 'AAAA1234567890', 'BBBB1234567890', 'CCCC1234567890', 'LIMITED12345', 'OTHER12345', 'NOREAD12345'];

const SAME_ACCOUNT = { id: 'acct_1Pinewood', business_profile: { name: 'Pinewood Coffee Roasters' } };
const OTHER_ACCOUNT = { id: 'acct_1OtherCompany', business_profile: { name: 'Other Company Ltd' } };

function fakeFor(key: string, account: Record<string, unknown> = SAME_ACCOUNT, forbidAccount = false): FakeStripe {
  const f = new FakeStripe();
  f.key = key;
  f.account = account;
  if (forbidAccount) f.forbid.add('account');
  return f;
}

let app: NestFastifyApplication;
let admin: { token: string; email: string };
let wsId: string;
let spaceId: string;
let connectionsService: ConnectionsService;
let sourcesService: SourcesService;
const main = new FakeStripe();
const { db, pool } = connectTestDb();
const bodies: string[] = [];
const logged: string[] = [];

async function inject(method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(admin.token), payload: payload as never });
  bodies.push(res.body);
  return res;
}

/** Run `fn` with the connection checks answered by `fake` (the stand-in for "the key the person pasted"). */
async function asKey<T>(fake: FakeStripe, fn: () => Promise<T>): Promise<T> {
  const saved = connectionsService.fetcher;
  connectionsService.fetcher = fake.fetcher;
  try {
    return await fn();
  } finally {
    connectionsService.fetcher = saved;
  }
}

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    vi.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')));
  }
  app = await createTestApp();
  admin = await signUpUser(app, 'IdentityAdmin');
  wsId = (await inject('POST', '/workspaces', { name: 'Identity WS' })).json().id;
  spaceId = (await inject('GET', `/workspaces/${wsId}/spaces`)).json()[0].id;
  connectionsService = app.get(ConnectionsService);
  sourcesService = app.get(SourcesService);
  stripeRuntime.sleep = async () => undefined;
  stripeTuning.now = () => main.clock * 1000;
  connectionsService.fetcher = main.fetcher;
  sourcesService.fetcher = main.fetcher;
  main.key = KEY_A;
  main.account = SAME_ACCOUNT;
  for (let i = 1; i <= 2; i++) main.add('customers', customer(i), main.clock - 5000 + i);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  vi.restoreAllMocks();
});

let connectionId: string;
let customersSource: string;
let customersDb: string;
const connectionRow = async () => (await db.select().from(connections).where(eq(connections.id, connectionId)))[0]!;
const connectionCount = async () => (await db.select().from(connections).where(eq(connections.workspaceId, wsId))).length;
const replace = (key: string) => inject('POST', `/workspaces/${wsId}/connections/${connectionId}/replace-key`, { auth: { api_key: key } });
const snapshot = async () => JSON.stringify({ c: await connectionRow(), s: await db.select().from(sources).where(eq(sources.workspaceId, wsId)) });
async function syncCustomers() {
  const res = await inject('POST', `/workspaces/${wsId}/databases/${customersDb}/sources/${customersSource}/sync-now`);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as { status: string; error: string | null };
}

describe('connect: the key must be able to read its account', () => {
  it('a key without Account read is refused with the exact sentence, and NOTHING is created or stored', async () => {
    expect(STRIPE_ACCOUNT_READ_REQUIRED).toBe('Give this key Read access to Account in Stripe, so StoryOS can confirm which account it belongs to.');
    const limited = fakeFor(KEY_LIMITED, SAME_ACCOUNT, true);
    // every other read works, so the old "fall back to a list read" path would have accepted this key
    limited.add('customers', customer(1), limited.clock - 1000);
    const res = await asKey(limited, () => inject('POST', `/workspaces/${wsId}/connections`, { provider: 'stripe', name: 'Limited', auth: { api_key: KEY_LIMITED } }));
    expect(res.statusCode, res.body).toBe(422);
    expect(res.body).toContain(STRIPE_ACCOUNT_READ_REQUIRED);
    expect(res.body).not.toContain(KEY_LIMITED);
    expect(await connectionCount()).toBe(0);
    expect(limited.calls.map((c) => c.path)).toEqual(['/account']);
  });

  it('a key with Account read connects, and the account id is recorded', async () => {
    const res = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'stripe', name: 'Stripe (test)', auth: { api_key: KEY_A } });
    expect(res.statusCode, res.body).toBe(201);
    connectionId = res.json().id;
    expect(res.json().scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood']);
    expect(await connectionCount()).toBe(1);
    const setup = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, { space_id: spaceId, connection_id: connectionId });
    expect(setup.statusCode, setup.body).toBe(201);
    const s = setup.json() as { databases: Record<string, string>; sources: Array<{ role: string; source_id: string | null }> };
    customersDb = s.databases['customers']!;
    customersSource = s.sources.find((x) => x.role === 'customers')!.source_id!;
    expect((await syncCustomers()).status).toBe('ok');
  });
});

describe('Replace key: no fail-open path for Stripe', () => {
  it('a key from the SAME account is accepted, and the response says the account was checked', async () => {
    main.key = KEY_B;
    const res = await replace(KEY_B);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: connectionId, identity_checked: true });
    expect((await connectionsService.getDecryptedAuth(wsId, connectionId)).auth).toEqual({ api_key: KEY_B });
  });

  it('a key from a DIFFERENT account is refused and nothing changes', async () => {
    const before = await snapshot();
    const res = await asKey(fakeFor(KEY_OTHER, OTHER_ACCOUNT), () => replace(KEY_OTHER));
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('different Stripe account');
    expect(res.body).not.toContain(KEY_OTHER);
    expect(await snapshot()).toBe(before);
  });

  it('a key that cannot read its account is refused with the exact sentence, even though the connection knows its own account', async () => {
    const before = await snapshot();
    const res = await asKey(fakeFor(KEY_LIMITED, SAME_ACCOUNT, true), () => replace(KEY_LIMITED));
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain(STRIPE_ACCOUNT_READ_REQUIRED);
    expect(res.body).not.toContain(KEY_LIMITED);
    expect(await snapshot()).toBe(before);
  });
});

describe('an old connection that never recorded its account id (rigs only)', () => {
  it('Replace key refuses, and points at Account read, even for a key that CAN read its account', async () => {
    await db.update(connections).set({ scopes: ['mode:test'] }).where(eq(connections.id, connectionId));
    const before = await snapshot();
    const res = await asKey(fakeFor(KEY_C), () => replace(KEY_C));
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain(STRIPE_ACCOUNT_READ_REQUIRED);
    expect(res.body).toContain('does not know yet');
    expect(res.body).not.toContain(KEY_C);
    expect(await snapshot()).toBe(before);
    // and a key that cannot read it either is refused the same way
    const limited = await asKey(fakeFor(KEY_NOREAD, SAME_ACCOUNT, true), () => replace(KEY_NOREAD));
    expect(limited.statusCode).toBe(422);
    expect(limited.body).toContain(STRIPE_ACCOUNT_READ_REQUIRED);
    expect(await snapshot()).toBe(before);
  });

  it('a sync run whose key still cannot read the account records nothing, and Replace key keeps refusing', async () => {
    main.forbid.add('account');
    expect((await syncCustomers()).status).toBe('ok');
    main.forbid.delete('account');
    expect((await connectionRow()).scopes).toEqual(['mode:test']);
    const res = await asKey(fakeFor(KEY_C), () => replace(KEY_C));
    expect(res.statusCode).toBe(422);
  });

  it('the first successful run that CAN read the account stores the id; after that a different account is refused and the same one accepted', async () => {
    expect((await syncCustomers()).status).toBe('ok');
    expect((await connectionRow()).scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood']);

    const other = await asKey(fakeFor(KEY_OTHER, OTHER_ACCOUNT), () => replace(KEY_OTHER));
    expect(other.statusCode).toBe(422);
    expect(other.body).toContain('different Stripe account');

    const same = await asKey(fakeFor(KEY_C), () => replace(KEY_C));
    expect(same.statusCode, same.body).toBe(200);
    expect(same.json().identity_checked).toBe(true);
  });

  it('a connection that only recorded the account NAME is matched by name, and gets the id from the new key', async () => {
    main.key = KEY_C;
    await db.update(connections).set({ scopes: ['mode:test', 'account:Pinewood Coffee Roasters'] }).where(eq(connections.id, connectionId));
    const res = await asKey(fakeFor(KEY_B), () => replace(KEY_B));
    expect(res.statusCode, res.body).toBe(200);
    expect((await connectionRow()).scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood']);
  });
});

describe('another provider is unchanged: Apify still accepts, reported as unchecked', () => {
  it('replace works in place and says identity_checked: false', async () => {
    const good = { key: 'apify_api_' + 'IDOLD1' };
    const apify: ConnectionFetcher = async (_url, init) => ({
      status: (init.headers?.['authorization'] ?? '') === `Bearer ${good.key}` ? 200 : 401,
      json: async () => ({ data: { username: 'u' } }),
      text: async () => '{}',
    });
    await asKey({ fetcher: apify } as unknown as FakeStripe, async () => {
      const created = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'apify', name: 'Apify', auth: { api_key: good.key } });
      expect(created.statusCode, created.body).toBe(201);
      good.key = 'apify_api_' + 'IDNEW2';
      const res = await inject('POST', `/workspaces/${wsId}/connections/${created.json().id}/replace-key`, { auth: { api_key: good.key } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ identity_checked: false });
    });
  });
});

describe('the key appears 0 times anywhere the app writes or answers', () => {
  it('responses, log calls, audit rows, source runs, sources and the connections table', async () => {
    expect(bodies.length).toBeGreaterThan(10);
    for (const needle of NEEDLES) {
      for (const b of bodies) expect(b.includes(needle), `a response carried ${needle.slice(0, 12)}…`).toBe(false);
      for (const l of logged) expect(l.includes(needle), `a log call carried ${needle.slice(0, 12)}…`).toBe(false);
    }
    const dump = JSON.stringify({
      scopes: (await db.select().from(connections).where(eq(connections.workspaceId, wsId))).map((c) => c.scopes),
      sources: await db.select().from(sources).where(eq(sources.workspaceId, wsId)),
      runs: await db.select().from(sourceRuns),
      audit: await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, wsId)),
    });
    for (const needle of NEEDLES) expect(dump.includes(needle), `the database held ${needle.slice(0, 12)}…`).toBe(false);
    // the only place a key legitimately lives is the sealed credential
    expect((JSON.parse(open((await connectionRow()).authSealed)) as { api_key: string }).api_key).toBe(KEY_B);
  });
});
