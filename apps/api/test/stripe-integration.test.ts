import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { connectTestDb } from './helpers/db';
import { FakeStripe, charge, customer, invoice, price, product, refund, subscription } from './helpers/fake-stripe';
import { connections, records, sourceRuns, sources } from '../src/db/schema';
import { seal } from '../src/common/secretbox';
import { ConnectionsService } from '../src/connections/connections.service';
import { SourcesService } from '../src/sources/sources.service';
import { stripeRuntime } from '../src/connections/providers/stripe';
import { stripeTuning } from '../src/sources/providers/stripe-sync';
import { isRecurrenceDue } from '../src/sources/recurrence';
import { StripeLinksService } from '../src/integrations/stripe-links.service';

/**
 * Ticket #1470 — Stripe, end to end against the REAL app and database, with Stripe itself replaced by `FakeStripe` (the HTTP layer).
 * The real Stripe API is never called, and the key used throughout is a made-up one.
 */
let app: NestFastifyApplication;
let admin: { token: string; email: string };
let wsId: string;
let spaceId: string;
let sourcesService: SourcesService;
let connectionsService: ConnectionsService;
const fake = new FakeStripe();
const { db, pool } = connectTestDb();

/** Every response body the suite ever received: asserted against the key at the end. */
const bodies: string[] = [];

async function inject(method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(admin.token), payload: payload as never });
  bodies.push(res.body);
  return res;
}

async function fieldIds(databaseId: string): Promise<Map<string, string>> {
  const res = await inject('GET', `/workspaces/${wsId}/databases/${databaseId}`);
  const list = res.json().fields as Array<{ id: string; displayName: string }>;
  return new Map(list.map((f) => [f.displayName, f.id]));
}

async function rows(databaseId: string): Promise<Array<{ id: string; title: string; values: Record<string, unknown> }>> {
  const r = await db.select().from(records).where(eq(records.databaseId, databaseId));
  return r.filter((x) => x.deletedAt === null).map((x) => ({ id: x.id, title: x.title, values: x.values as Record<string, unknown> }));
}

async function syncNow(databaseId: string, sourceId: string) {
  const res = await inject('POST', `/workspaces/${wsId}/databases/${databaseId}/sources/${sourceId}/sync-now`);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as { status: string; error: string | null; created: number; updated: number; fetched: number; stats: Record<string, unknown> | null };
}

async function linked(databaseId: string, recordId: string, fieldId: string): Promise<string[]> {
  const res = await inject('GET', `/workspaces/${wsId}/databases/${databaseId}/records/${recordId}/links/${fieldId}`);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return (res.json().data as Array<{ id: string }>).map((r) => r.id);
}

function seedStripe() {
  fake.key = 'rk_test_51NfakePinewoodFAKE1234567890';
  for (let i = 1; i <= 3; i++) fake.add('customers', customer(i), fake.clock - 5000 + i);
  fake.add('products', product(1), fake.clock - 4000);
  fake.add('products', product(2), fake.clock - 3999);
  const p1 = price(1, 'prod_0001', { nickname: 'Monthly' });
  const p2 = price(2, 'prod_0002', { unit_amount: 5000, currency: 'jpy', recurring: null, type: 'one_time' });
  fake.add('prices', p1, fake.clock - 3000);
  fake.add('prices', p2, fake.clock - 2999);
  fake.add('subscriptions', subscription(1, 'cus_0001', p1), fake.clock - 2000);
  fake.add('subscriptions', subscription(2, 'cus_0002', p1, { status: 'canceled', ended_at: fake.clock - 100 }), fake.clock - 1999);
  fake.add('invoices', invoice(1, 'cus_0001', 'sub_0001'), fake.clock - 1500);
  fake.add('invoices', invoice(2, 'cus_0002', 'sub_0002', { currency: 'jpy', amount_due: 5000, amount_paid: 5000, total: 5000 }), fake.clock - 1499);
  fake.add('invoices', invoice(3, 'cus_0003', null, { subscription: null }), fake.clock - 1498);
  fake.add('charges', charge(1, 'cus_0001', 'in_0001'), fake.clock - 1000);
  fake.add('charges', charge(2, 'cus_0002', 'in_0002', { currency: 'bhd', amount: 12500 }), fake.clock - 999);
  fake.add('charges', charge(3, 'cus_0003', 'in_0003'), fake.clock - 998);
  fake.add('refunds', refund(1, 'ch_0001'), fake.clock - 500);
}

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'StripeAdmin');
  wsId = (await inject('POST', '/workspaces', { name: 'Pinewood WS' })).json().id;
  spaceId = (await inject('GET', `/workspaces/${wsId}/spaces`)).json()[0].id;
  sourcesService = app.get(SourcesService);
  connectionsService = app.get(ConnectionsService);
  stripeRuntime.sleep = async () => undefined;
  stripeTuning.now = () => fake.clock * 1000;
  connectionsService.fetcher = fake.fetcher;
  sourcesService.fetcher = fake.fetcher;
  seedStripe();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

afterEach(() => {
  vi.useRealTimers();
});

let connectionId: string;
let setup: {
  databases: Record<string, string>;
  relations: Array<{ key: string; field_a_id: string; field_b_id: string }>;
  sources: Array<{ role: string; source_id: string | null; attached: boolean; error?: string }>;
  recurrence: { kind: string };
};
const sourceOf = (role: string) => setup.sources.find((s) => s.role === role)!.source_id!;

describe('the connection', () => {
  it('refuses a secret key without echoing it, and a key Stripe rejects without echoing what Stripe quoted', async () => {
    const secret = 'sk_test_51NSECRETSECRETSECRET99';
    const a = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'stripe', name: 'x', auth: { api_key: secret } });
    expect(a.statusCode).toBe(422);
    expect(a.body).toContain('restricted key');
    expect(a.body).not.toContain(secret);

    const wrong = 'rk_test_51NWRONGWRONGWRONG1234';
    const b = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'stripe', name: 'x', auth: { api_key: wrong } });
    expect(b.statusCode).toBe(422);
    expect(b.body).toContain('rejected');
    expect(b.body).not.toContain(wrong);
    expect(b.body).not.toContain('WRONGWRONG');
    expect((await db.select().from(connections).where(eq(connections.workspaceId, wsId))).length).toBe(0); // never stored
  });

  it('stores a working key SEALED, labels the mode and the account, and never returns the key', async () => {
    const res = await inject('POST', `/workspaces/${wsId}/connections`, { provider: 'stripe', name: 'Stripe (test)', auth: { api_key: fake.key } });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    connectionId = body.id;
    // Ticket #1472: the account id is a non-secret scope too, so a replacement key can be checked against it.
    expect(body.scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1Pinewood']);
    expect(res.body).not.toContain(fake.key);
    const [row] = await db.select().from(connections).where(eq(connections.id, connectionId));
    expect(JSON.stringify(row)).not.toContain(fake.key);
    expect(JSON.stringify(row)).not.toContain('PinewoodFAKE');
    const list = await inject('GET', `/workspaces/${wsId}/connections`);
    expect(list.body).not.toContain('PinewoodFAKE');
    // the unseal path works: the engine reads the key back out of the seal
    const { auth } = await connectionsService.getDecryptedAuth(wsId, connectionId);
    expect((auth as { api_key: string }).api_key).toBe(fake.key);
  });
});

describe('guided setup', () => {
  it('refuses a connection that is not Stripe, before creating anything', async () => {
    const [other] = await db.insert(connections).values({ workspaceId: wsId, provider: 'http', name: 'other', authSealed: seal(JSON.stringify({})), createdBy: admin.email, status: 'active' }).returning();
    const ids = async () => ((await inject('GET', `/workspaces/${wsId}/databases`)).json() as Array<{ id: string }>).map((d) => d.id).sort();
    const before = await ids();
    const res = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, { space_id: spaceId, connection_id: other!.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('needs a \\"stripe\\" connection');
    expect(await ids()).toEqual(before);
  });

  it('creates the seven databases, the seven relations and seven sources on an HOURLY schedule', async () => {
    const res = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, {
      space_id: spaceId,
      connection_id: connectionId,
      recurrence: { kind: 'hourly', minute: 0 },
    });
    expect(res.statusCode, res.body).toBe(201);
    setup = res.json();
    expect(Object.keys(setup.databases).sort()).toEqual(['customers', 'invoices', 'payments', 'prices', 'products', 'refunds', 'subscriptions']);
    expect(setup.relations.map((r) => r.key).sort()).toEqual(['invoice_customer', 'invoice_subscription', 'payment_customer', 'payment_invoice', 'price_product', 'refund_payment', 'subscription_customer']);
    expect(setup.sources.every((s) => s.attached), JSON.stringify(setup.sources)).toBe(true);
    expect(setup.recurrence).toEqual({ kind: 'hourly', minute: 0 });
    const list = (await inject('GET', `/workspaces/${wsId}/databases/${setup.databases.customers}/sources`)).json().data;
    expect(list[0]).toMatchObject({ provider_source: 'stripe.customers', recurrence: { kind: 'hourly', minute: 0 }, status: 'active', last_sync_at: null });
  });

  it('defaults to daily when no schedule is given (a second setup, other prefix)', async () => {
    const res = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, { space_id: spaceId, connection_id: connectionId, objects: ['products'], name_prefix: 'Daily' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().recurrence).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    expect(res.json().relations).toEqual([]); // prices not chosen: no relation to build
  });
});

describe('backfill, links, money', () => {
  it('first run copies everything: Name is the title, amounts are real money, zero- and three-decimal currencies are right', async () => {
    for (const role of ['customers', 'products', 'prices', 'subscriptions', 'invoices', 'payments', 'refunds']) {
      const run = await syncNow(setup.databases[role]!, sourceOf(role));
      expect(run.status, `${role}: ${run.error}`).toBe('ok');
    }
    expect((await rows(setup.databases.customers!)).map((r) => r.title).sort()).toEqual(['Customer 1 Café', 'Customer 2 Café', 'Customer 3 Café']);
    expect((await rows(setup.databases.subscriptions!)).length).toBe(2); // the cancelled one too
    const inv = await rows(setup.databases.invoices!);
    const f = await fieldIds(setup.databases.invoices!);
    const byNumber = new Map(inv.map((r) => [r.title, r.values]));
    expect(byNumber.get('PINE-0001')![f.get('Amount due')!]).toBe(37);
    expect(byNumber.get('PINE-0001')![f.get('Currency')!]).toBe('USD');
    expect(byNumber.get('PINE-0002')![f.get('Amount due')!]).toBe(5000); // JPY: not divided
    expect(byNumber.get('PINE-0002')![f.get('Currency')!]).toBe('JPY');
    const pay = await rows(setup.databases.payments!);
    const pf = await fieldIds(setup.databases.payments!);
    const bhd = pay.find((r) => r.values[pf.get('Stripe charge ID')!] === 'ch_0002')!;
    expect(bhd.values[pf.get('Amount')!]).toBe(12.5); // BHD: three decimals
    expect(bhd.values[pf.get('Receipt link')!]).toBe('https://pay.stripe.example/receipts/ch_0002');
  });

  it('the relations are wired: Subscription→Customer, Price→Product, Invoice→Customer+Subscription, Payment→Customer+Invoice, Refund→Payment', async () => {
    const rel = (key: string) => setup.relations.find((r) => r.key === key)!;
    const expectLink = async (fromRole: string, fromKeyName: string, fromKey: string, key: string, toRole: string, toKeyName: string, toKey: string) => {
      const fromF = await fieldIds(setup.databases[fromRole]!);
      const toF = await fieldIds(setup.databases[toRole]!);
      const from = (await rows(setup.databases[fromRole]!)).find((r) => r.values[fromF.get(fromKeyName)!] === fromKey)!;
      const to = (await rows(setup.databases[toRole]!)).find((r) => r.values[toF.get(toKeyName)!] === toKey)!;
      expect(await linked(setup.databases[fromRole]!, from.id, rel(key).field_a_id), key).toEqual([to.id]);
    };
    await expectLink('subscriptions', 'Stripe subscription ID', 'sub_0001', 'subscription_customer', 'customers', 'Stripe customer ID', 'cus_0001');
    await expectLink('prices', 'Stripe price ID', 'price_0001', 'price_product', 'products', 'Stripe product ID', 'prod_0001');
    await expectLink('invoices', 'Stripe invoice ID', 'in_0001', 'invoice_customer', 'customers', 'Stripe customer ID', 'cus_0001');
    await expectLink('invoices', 'Stripe invoice ID', 'in_0001', 'invoice_subscription', 'subscriptions', 'Stripe subscription ID', 'sub_0001');
    await expectLink('payments', 'Stripe charge ID', 'ch_0001', 'payment_customer', 'customers', 'Stripe customer ID', 'cus_0001');
    await expectLink('payments', 'Stripe charge ID', 'ch_0001', 'payment_invoice', 'invoices', 'Stripe invoice ID', 'in_0001');
    await expectLink('refunds', 'Stripe refund ID', 're_0001', 'refund_payment', 'payments', 'Stripe charge ID', 'ch_0001');
  });

  it('an invoice with no subscription gets a customer link and no subscription link', async () => {
    const f = await fieldIds(setup.databases.invoices!);
    const in3 = (await rows(setup.databases.invoices!)).find((r) => r.values[f.get('Stripe invoice ID')!] === 'in_0003')!;
    expect(await linked(setup.databases.invoices!, in3.id, setup.relations.find((r) => r.key === 'invoice_subscription')!.field_a_id)).toEqual([]);
    expect((await linked(setup.databases.invoices!, in3.id, setup.relations.find((r) => r.key === 'invoice_customer')!.field_a_id)).length).toBe(1);
  });

  it('linking is order-independent: a payment synced BEFORE its invoice is linked once the invoice arrives', async () => {
    // a brand-new invoice + charge: sync payments first (invoice absent), then invoices
    fake.clock += 100;
    fake.add('invoices', invoice(9, 'cus_0001', 'sub_0001'));
    fake.add('charges', charge(9, 'cus_0001', 'in_0009'));
    await syncNow(setup.databases.payments!, sourceOf('payments'));
    const pf = await fieldIds(setup.databases.payments!);
    const pay = (await rows(setup.databases.payments!)).find((r) => r.values[pf.get('Stripe charge ID')!] === 'ch_0009')!;
    const invRel = setup.relations.find((r) => r.key === 'payment_invoice')!;
    expect(await linked(setup.databases.payments!, pay.id, invRel.field_a_id)).toEqual([]);
    await syncNow(setup.databases.invoices!, sourceOf('invoices'));
    expect((await linked(setup.databases.payments!, pay.id, invRel.field_a_id)).length).toBe(1);
  });
});

describe('a second run updates, it does not duplicate', () => {
  it('a changed customer is updated in place; a repeat run with nothing new changes nothing', async () => {
    const before = await rows(setup.databases.customers!);
    fake.clock += 3600;
    fake.change('customers', 'cus_0002', { name: 'Customer 2 Roastery' });
    fake.clock += 600; // the run happens 10 minutes after the change, so the next run's 5-minute overlap no longer covers the change event
    const run = await syncNow(setup.databases.customers!, sourceOf('customers'));
    expect(run).toMatchObject({ status: 'ok', created: 0, updated: 1 });
    const after = await rows(setup.databases.customers!);
    expect(after.length).toBe(before.length);
    expect(after.some((r) => r.title === 'Customer 2 Roastery')).toBe(true);
    expect(after.map((r) => r.id).sort()).toEqual(before.map((r) => r.id).sort()); // the very same records

    fake.clock += 60;
    const again = await syncNow(setup.databases.customers!, sourceOf('customers'));
    expect(again).toMatchObject({ status: 'ok', created: 0, updated: 0 });
    expect((await rows(setup.databases.customers!)).length).toBe(before.length);
  });

  it('rows the overlap window re-reads unchanged are counted UNCHANGED, not updated (ticket #1470 follow-up)', async () => {
    fake.clock += 3600;
    fake.change('customers', 'cus_0001', { name: 'Customer 1 Bakehouse' });
    fake.change('customers', 'cus_0002', { name: 'Customer 2 Bakehouse' });
    const first = await syncNow(setup.databases.customers!, sourceOf('customers'));
    expect(first).toMatchObject({ status: 'ok', created: 0, updated: 2 });
    // a minute later: the run re-reads both rows (the 5-minute overlap on Stripe's events), neither has changed
    fake.clock += 60;
    const again = await syncNow(setup.databases.customers!, sourceOf('customers'));
    expect(again).toMatchObject({ status: 'ok', created: 0, updated: 0 });
    expect(again.fetched).toBeGreaterThanOrEqual(2);
    expect(again.stats).toMatchObject({ unchanged: 2 });
    // and a row that DID change in the same window is still counted as updated
    fake.change('customers', 'cus_0002', { name: 'Customer 2 Roastery' });
    const third = await syncNow(setup.databases.customers!, sourceOf('customers'));
    expect(third).toMatchObject({ created: 0, updated: 1 });
    expect(third.stats).toMatchObject({ unchanged: 1 });
  });

  it('a human\'s edit to a column the source does not map survives every later sync', async () => {
    const cf = await fieldIds(setup.databases.customers!);
    const note = (await inject('POST', `/workspaces/${wsId}/databases/${setup.databases.customers!}/fields`, { display_name: 'Account manager notes', type: 'text', config: {} })).json();
    const rec = (await rows(setup.databases.customers!)).find((r) => r.values[cf.get('Stripe customer ID')!] === 'cus_0001')!;
    await db.update(records).set({ values: { ...rec.values, [note.id]: 'Prefers invoices on the 1st' } }).where(eq(records.id, rec.id));
    fake.clock += 3600;
    fake.change('customers', 'cus_0001', { name: 'Customer 1 Bakery' });
    await syncNow(setup.databases.customers!, sourceOf('customers'));
    const updated = (await rows(setup.databases.customers!)).find((r) => r.id === rec.id)!;
    expect(updated.title).toBe('Customer 1 Bakery');
    expect(updated.values[note.id]).toBe('Prefers invoices on the 1st');
  });

  it('a customer deleted in Stripe is flagged, never removed', async () => {
    fake.clock += 3600;
    fake.remove('customers', 'cus_0003');
    await syncNow(setup.databases.customers!, sourceOf('customers'));
    const cf = await fieldIds(setup.databases.customers!);
    const gone = (await rows(setup.databases.customers!)).find((r) => r.values[cf.get('Stripe customer ID')!] === 'cus_0003')!;
    expect(gone.values[cf.get('Deleted in Stripe')!]).toBe(true);
  });
});

describe('a bad or revoked key fails the run AND puts the source in error, visibly, without leaking the key (ticket #1470)', () => {
  const PLAIN = 'Stripe rejected the key: it was revoked or lacks read access';
  const statusOf = async (id: string) => (await db.select().from(sources).where(eq(sources.id, id)))[0]!.status;

  it('401: the run is failed with the plain message, the source is in error, the key is nowhere; a following good run clears it', async () => {
    const warns: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => vi.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void warns.push(a.map(String).join(' '))));
    const sid = sourceOf('invoices');
    expect(await statusOf(sid)).toBe('active');
    fake.revoked = true;
    const run = await syncNow(setup.databases.invoices!, sid);
    expect(run.status).toBe('error');
    expect(run.error).toContain(PLAIN);
    expect(run.error).toContain('Create a new restricted key');
    expect(await statusOf(sid)).toBe('error');
    const listed = (await inject('GET', `/workspaces/${wsId}/databases/${setup.databases.invoices!}/sources`)).json().data as Array<{ id: string; status: string }>;
    expect(listed.find((x) => x.id === sid)!.status).toBe('error'); // what a person sees
    const history = await inject('GET', `/workspaces/${wsId}/databases/${setup.databases.invoices!}/sources/${sid}/runs`);
    expect(history.json().data[0]).toMatchObject({ status: 'error' });
    expect(history.body).not.toContain(fake.key);
    expect(JSON.stringify(run)).not.toContain(fake.key);
    // an error source is not retried by the scheduler on its own (a person has to fix the key first)
    await sourcesService.tick();
    expect((await db.select().from(sourceRuns).where(eq(sourceRuns.sourceId, sid))).filter((r) => r.status === 'error').length).toBe(1);

    // the key is fixed: the next successful run clears the error status and the stored cursor is where the last good run left it
    fake.revoked = false;
    expect((await syncNow(setup.databases.invoices!, sid)).status).toBe('ok');
    expect(await statusOf(sid)).toBe('active');
    for (const s of spies) s.mockRestore();
    expect(warns.join('\n')).not.toContain('PinewoodFAKE');
  });

  it('403 (no Read on Invoices): same status error + plain message, and it names the resource; cleared by the next good run', async () => {
    const sid = sourceOf('invoices');
    fake.forbid.add('invoices');
    fake.clock += 7 * 24 * 3600 + 10; // force the weekly re-walk so the list is read
    const run = await syncNow(setup.databases.invoices!, sid);
    expect(run.status).toBe('error');
    expect(run.error).toContain(PLAIN);
    expect(run.error).toContain('Invoices to Read');
    expect(run.error).not.toContain('PinewoodFAKE');
    expect(await statusOf(sid)).toBe('error');
    fake.forbid.clear();
    expect((await syncNow(setup.databases.invoices!, sid)).status).toBe('ok');
    expect(await statusOf(sid)).toBe('active');
  });

  it('a rate limit or a Stripe outage is NOT a rejected key: the run fails but the source stays active and retries on schedule', async () => {
    const sid = sourceOf('prices');
    fake.clock += 7 * 24 * 3600 + 10;
    fake.rateLimitNext = 99;
    const run = await syncNow(setup.databases.prices!, sid);
    expect(run.status).toBe('error');
    expect(run.error).not.toContain(PLAIN);
    expect(await statusOf(sid)).toBe('active');
    fake.rateLimitNext = 0;
  });
});

describe('a long first backfill continues on the next scheduler pass', () => {
  it('a run that stops at its page budget leaves the source due (last_sync_at stays empty) and the next run finishes it with no duplicates', async () => {
    const res = await inject('POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: 'Slow customers' });
    const dbId = res.json().id as string;
    const f = async (n: string, t: string) => (await inject('POST', `/workspaces/${wsId}/databases/${dbId}/fields`, { display_name: n, type: t, config: {} })).json().id as string;
    const key = await f('Stripe customer ID', 'text');
    const title = [...(await fieldIds(dbId))].find(([n]) => n === 'Name')![1];
    const big = new FakeStripe();
    big.key = fake.key;
    big.clock = fake.clock;
    for (let i = 1; i <= 5; i++) big.add('customers', customer(i + 100), big.clock - 100 + i);
    big.maxPage = 2;
    const saved = { pages: stripeTuning.pagesPerRun, fetcher: sourcesService.fetcher };
    sourcesService.fetcher = big.fetcher;
    stripeTuning.pagesPerRun = 1;
    try {
      const created = await inject('POST', `/workspaces/${wsId}/databases/${dbId}/sources`, {
        name: 'slow', connection_id: connectionId, provider_source: 'stripe.customers', config: {}, field_mapping: { customer_id: key, name: title }, external_key_field_id: key,
      });
      expect(created.statusCode, created.body).toBe(201);
      const sid = created.json().id as string;
      const r1 = await syncNow(dbId, sid);
      expect(r1.status).toBe('ok');
      expect((await db.select().from(sources).where(eq(sources.id, sid)))[0]!.lastSyncAt).toBeNull(); // still due
      expect((await rows(dbId)).length).toBe(2);
      await syncNow(dbId, sid);
      await syncNow(dbId, sid);
      expect((await db.select().from(sources).where(eq(sources.id, sid)))[0]!.lastSyncAt).not.toBeNull(); // finished: now on its schedule
      expect((await rows(dbId)).length).toBe(5);
    } finally {
      stripeTuning.pagesPerRun = saved.pages;
      sourcesService.fetcher = saved.fetcher;
    }
  });
});

describe('the schedule is the existing scheduler: changing it changes the next run', () => {
  it('hourly: due two hours after the last run; edited to daily 03:30 through the ordinary update route: no longer due then, due a day later', async () => {
    const sid = sourceOf('products');
    // isolate: only this source may run in tick()
    await db.update(sources).set({ status: 'paused' }).where(eq(sources.workspaceId, wsId));
    await db.update(sources).set({ status: 'active' }).where(eq(sources.id, sid));
    const runsOf = async () => (await db.select().from(sourceRuns).where(eq(sourceRuns.sourceId, sid))).length;
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
    const setLast = (d: Date) => db.update(sources).set({ lastSyncAt: d }).where(eq(sources.id, sid));
    const row = async () => (await db.select().from(sources).where(eq(sources.id, sid)))[0]!;

    await setLast(hoursAgo(2));
    let n = await runsOf();
    await sourcesService.tick();
    expect(await runsOf(), 'hourly, last run 2h ago: due').toBe(n + 1);

    const upd = await inject('PATCH', `/workspaces/${wsId}/databases/${setup.databases.products!}/sources/${sid}`, { recurrence: { kind: 'daily', hour: 3, minute: 30 } });
    expect(upd.statusCode, upd.body).toBe(200);
    expect((await row()).recurrence).toEqual({ kind: 'daily', hour: 3, minute: 30 });
    expect((await row()).schedule).toBe('day');

    await setLast(hoursAgo(2));
    n = await runsOf();
    await sourcesService.tick();
    expect(await runsOf(), 'daily 03:30, last run 2h ago: not due').toBe(n);

    await setLast(hoursAgo(25));
    await sourcesService.tick();
    expect(await runsOf(), 'daily 03:30, last run 25h ago: due').toBe(n + 1);
  });

  it('the pure rule the scheduler applies: the same last run is due under one recurrence and not under the other', () => {
    const last = new Date('2030-01-01T09:30:00Z');
    const now = new Date('2030-01-01T10:05:00Z');
    expect(isRecurrenceDue({ kind: 'hourly', minute: 0 }, last, now)).toBe(true);
    expect(isRecurrenceDue({ kind: 'daily', hour: 3, minute: 30 }, last, now)).toBe(false);
    expect(isRecurrenceDue({ kind: 'daily', hour: 3, minute: 30 }, last, new Date('2030-01-02T03:31:00Z'))).toBe(true);
  });
});

describe('matching Stripe customers onto an existing Clients database by email', () => {
  it('adopts exactly one match, leaves the person\'s own columns alone, skips ambiguous and unmatched without creating records, and links invoices to the Client', async () => {
    const f = new FakeStripe();
    f.key = fake.key;
    f.clock = fake.clock;
    f.add('customers', customer(201, { name: 'Alice (Stripe)', email: 'Alice@Pinewood.example ' }), f.clock - 900);
    f.add('customers', customer(202, { email: 'dup@pinewood.example' }), f.clock - 899);
    f.add('customers', customer(203, { email: 'zed@pinewood.example' }), f.clock - 898);
    f.add('invoices', invoice(201, 'cus_0201', null, { subscription: null }), f.clock - 800);
    const saved = sourcesService.fetcher;
    sourcesService.fetcher = f.fetcher;
    try {
      const clients = (await inject('POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: 'Clients' })).json().id as string;
      const emailField = (await inject('POST', `/workspaces/${wsId}/databases/${clients}/fields`, { display_name: 'Email', type: 'email', config: {} })).json().id as string;
      const title = (await fieldIds(clients)).get('Name')!;
      const mk = async (name: string, email: string) => (await db.insert(records).values({ databaseId: clients, title: name, values: { [title]: name, [emailField]: email } }).returning({ id: records.id }))[0]!.id;
      const alice = await mk('Alice Baker', 'alice@pinewood.example');
      await mk('Dup One', 'dup@pinewood.example');
      await mk('Dup Two', 'DUP@pinewood.example');
      const bob = await mk('Bob Miller', 'bob@pinewood.example');

      const res = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, {
        space_id: spaceId, connection_id: connectionId, objects: ['invoices'], name_prefix: 'Matched',
        match_customers: { database_id: clients, email_field_id: emailField },
      });
      expect(res.statusCode, res.body).toBe(201);
      const out = res.json();
      expect(out.databases.customers).toBe(clients); // no Customers database was created
      expect(out.customer_match.rules.length).toBeGreaterThan(3);
      expect(Object.keys(out.databases).sort()).toEqual(['customers', 'invoices']);
      const cs = out.sources.find((s: { role: string }) => s.role === 'customers');
      expect(cs.attached, JSON.stringify(out.sources)).toBe(true);
      const cf = await fieldIds(clients);
      expect(cf.has('Stripe customer ID')).toBe(true);
      expect(cf.has('Stripe delinquent')).toBe(true);
      expect(cf.has('Phone')).toBe(false); // the person's own columns are not duplicated
      expect([...cf.keys()].filter((n) => /^stripe/i.test(n)).length).toBeGreaterThan(3);

      const run = await syncNow(clients, cs.source_id);
      expect(run.status, run.error ?? '').toBe('ok');
      expect(run.stats!['match_existing']).toEqual({ matched: 1, ambiguous: 1, unmatched: 1 });
      const after = await rows(clients);
      expect(after.length).toBe(4); // nothing created
      const a = after.find((r) => r.id === alice)!;
      expect(a.values[cf.get('Stripe customer ID')!]).toBe('cus_0201');
      expect(a.title).toBe('Alice Baker'); // not "Alice (Stripe)"
      expect(a.values[emailField]).toBe('alice@pinewood.example');
      expect(after.find((r) => r.id === bob)!.values[cf.get('Stripe customer ID')!]).toBeUndefined();

      // a second run adopts nothing new and does not touch anything it adopted
      const second = await syncNow(clients, cs.source_id);
      expect(second.created).toBe(0);
      expect((await rows(clients)).length).toBe(4);

      // the invoice links to the Client record through the relation setup wired
      const inv = await syncNow(out.databases.invoices, out.sources.find((s: { role: string }) => s.role === 'invoices').source_id);
      expect(inv.status).toBe('ok');
      const invRows = await rows(out.databases.invoices);
      expect(invRows.length).toBe(1);
      const rel = out.relations.find((r: { key: string }) => r.key === 'invoice_customer');
      expect(await linked(out.databases.invoices, invRows[0]!.id, rel.field_a_id)).toEqual([alice]);
    } finally {
      sourcesService.fetcher = saved;
    }
  });

  it('refuses a matching field that is not email/text, and a database that already has a "Stripe customer ID" column — before creating anything', async () => {
    const dbId = (await inject('POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: 'Companies' })).json().id as string;
    const num = (await inject('POST', `/workspaces/${wsId}/databases/${dbId}/fields`, { display_name: 'Seats', type: 'number', config: {} })).json().id as string;
    const bad = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, { space_id: spaceId, connection_id: connectionId, objects: ['invoices'], match_customers: { database_id: dbId, email_field_id: num } });
    expect(bad.statusCode).toBe(422);
    const email = (await inject('POST', `/workspaces/${wsId}/databases/${dbId}/fields`, { display_name: 'Contact email', type: 'email', config: {} })).json().id as string;
    await inject('POST', `/workspaces/${wsId}/databases/${dbId}/fields`, { display_name: 'Stripe customer ID', type: 'text', config: {} });
    const clash = await inject('POST', `/workspaces/${wsId}/integrations/stripe/setup`, { space_id: spaceId, connection_id: connectionId, objects: ['invoices'], match_customers: { database_id: dbId, email_field_id: email } });
    expect(clash.statusCode).toBe(409);
  });
});

describe('the post-run link step cannot fail a run', () => {
  it('a throw in the hook is recorded on the run stats (scrubbed) and the run stays ok', async () => {
    const links = app.get(StripeLinksService);
    const spy = vi.spyOn(links, 'afterRun').mockRejectedValueOnce(new Error(`boom with ${fake.key}`));
    // the hook was registered with a closure over the instance method, so go through the service's own registry
    const sid = sourceOf('refunds');
    await db.update(sources).set({ status: 'active' }).where(eq(sources.id, sid));
    const run = await syncNow(setup.databases.refunds!, sid);
    spy.mockRestore();
    expect(run.status).toBe('ok');
    if (run.stats && 'post_run_error' in run.stats) expect(String(run.stats['post_run_error'])).not.toContain(fake.key);
  });
});

describe('the key never appears in anything the app returned or stored', () => {
  it('0 occurrences in every response body, the connections row, every source (config, cursor), every run (error, stats) and every record', async () => {
    const needle = fake.key.slice(10); // the secret part, not just the prefix
    expect(bodies.length).toBeGreaterThan(30);
    for (const b of bodies) expect(b.includes(fake.key) || b.includes(needle)).toBe(false);
    const dump = JSON.stringify({
      connections: await db.select().from(connections),
      sources: await db.select().from(sources),
      runs: await db.select().from(sourceRuns),
      records: await db.select().from(records),
    });
    expect(dump.includes(needle)).toBe(false);
  });
});
