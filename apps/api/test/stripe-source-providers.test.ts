import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeStripe, charge, customer, invoice, price, product, refund, subscription } from './helpers/fake-stripe';
import { StripeApiError, stripeRuntime } from '../src/connections/providers/stripe';
import {
  STRIPE_PROVIDERS,
  STRIPE_ROLES,
  STRIPE_SPECS,
  mapCustomer,
  mapInvoice,
  mapPayment,
  mapPrice,
  mapProduct,
  mapRefund,
  mapSubscription,
  stripeCustomersProvider,
  stripeInvoicesProvider,
  stripeKeysFor,
  stripeSubscriptionsProvider,
} from '../src/sources/providers/stripe';
import { stripeTuning } from '../src/sources/providers/stripe-sync';
import type { SourceProviderDescriptor, SourceSyncContext } from '../src/sources/providers/types';

let fake: FakeStripe;
const realSleep = stripeRuntime.sleep;
const realTuning = { ...stripeTuning };

beforeEach(() => {
  fake = new FakeStripe();
  stripeRuntime.sleep = async () => undefined;
  stripeTuning.now = () => fake.clock * 1000;
  stripeTuning.pagesPerRun = realTuning.pagesPerRun;
});
afterEach(() => {
  stripeRuntime.sleep = realSleep;
  Object.assign(stripeTuning, realTuning);
});

/** Run one provider once against the fake, returning what it emitted and its result. */
async function run(provider: SourceProviderDescriptor, cursor: Record<string, unknown> = {}, key = fake.key) {
  const emitted: Array<Record<string, unknown>> = [];
  const ctx: SourceSyncContext = {
    auth: { api_key: key },
    config: {},
    cursor,
    fetcher: fake.fetcher,
    emit: async (items) => void emitted.push(...items),
    lookupSourceKeys: async () => [],
  };
  const result = await provider.sync(ctx);
  return { emitted, result, cursor: result.cursor, stats: result.stats as Record<string, unknown> };
}

describe('Stripe mappers (ticket #1470)', () => {
  it('customer: id, name falls back to email, a bad email becomes null (one bad row must not fail the batch)', () => {
    const m = mapCustomer({ ...customer(1), created: 1_700_000_000 });
    expect(m).toMatchObject({ customer_id: 'cus_0001', name: 'Customer 1 Café', email: 'buyer1@pinewood.example', delinquent: false, country: 'US', created: '2023-11-14T22:13:20.000Z' });
    expect(mapCustomer({ ...customer(2), name: null }).name).toBe('buyer2@pinewood.example');
    expect(mapCustomer({ ...customer(3), email: 'not an email' }).email).toBeNull();
  });

  it('subscription: status, price ids, quantity, period, cancel, trial; the title is customer · plan', () => {
    const p = price(1, 'prod_0001', { nickname: 'Monthly' });
    const m = mapSubscription({
      ...subscription(1, 'cus_0001', p, { cancel_at: 1_705_000_000, trial_end: 1_701_000_000, status: 'trialing' }),
      created: 1,
      customer: { id: 'cus_0001', name: 'Pinewood Cafe' },
    });
    expect(m).toMatchObject({
      subscription_id: 'sub_0001',
      status: 'trialing',
      customer_id: 'cus_0001',
      price_ids: 'price_0001',
      quantity: 2,
      current_period_start: '2023-11-14T22:13:20.000Z',
      cancel_at: '2024-01-11T19:06:40.000Z',
      trial_end: '2023-11-26T12:00:00.000Z',
      cancel_at_period_end: false,
    });
    expect(m.name).toBe('Pinewood Cafe · Monthly 18.50 USD');
  });

  it('invoice: real money, paid_at from status_transitions, links kept, a non-http link becomes null', () => {
    const m = mapInvoice({ ...invoice(1, 'cus_0001', 'sub_0001'), created: 5, hosted_invoice_url: 'javascript:alert(1)' });
    expect(m).toMatchObject({ invoice_id: 'in_0001', name: 'PINE-0001', number: 'PINE-0001', status: 'paid', customer_id: 'cus_0001', subscription_id: 'sub_0001', amount_due: 37, amount_paid: 37, amount_remaining: 0, total: 37, currency: 'USD', charge_id: 'ch_0001', payment_intent_id: 'pi_0001' });
    expect(m.hosted_invoice_url).toBeNull();
    expect(m.invoice_pdf).toBe('https://pay.stripe.example/in_0001/pdf');
    expect(m.paid_at).toBe('2023-11-14T22:21:40.000Z');
  });

  it('a zero-decimal (JPY) and a three-decimal (BHD) invoice convert correctly in the SAME mapper', () => {
    const yen = mapInvoice({ ...invoice(1, 'cus_1', null, { currency: 'jpy', amount_due: 5000, amount_paid: 5000, total: 5000, amount_remaining: 0 }), created: 1 });
    expect(yen).toMatchObject({ currency: 'JPY', amount_due: 5000, total: 5000 });
    const dinar = mapInvoice({ ...invoice(2, 'cus_1', null, { currency: 'bhd', amount_due: 12500, total: 12500 }), created: 1 });
    expect(dinar).toMatchObject({ currency: 'BHD', amount_due: 12.5, total: 12.5 });
  });

  it('payment is a CHARGE: amount, refunded amount, method type, receipt; refund links back to its charge', () => {
    const p = mapPayment({ ...charge(1, 'cus_0001', 'in_0001', { amount: 1250, currency: 'jpy', amount_refunded: 250 }), created: 1 });
    expect(p).toMatchObject({ charge_id: 'ch_0001', amount: 1250, amount_refunded: 250, currency: 'JPY', payment_method_type: 'card', customer_id: 'cus_0001', invoice_id: 'in_0001', billing_email: 'buyer1@pinewood.example' });
    expect(p.receipt_url).toBe('https://pay.stripe.example/receipts/ch_0001');
    expect(mapRefund({ ...refund(1, 'ch_0001'), created: 1 })).toMatchObject({ refund_id: 're_0001', amount: 10, charge_id: 'ch_0001', reason: 'requested_by_customer', status: 'succeeded' });
  });

  it('price and product', () => {
    expect(mapPrice({ ...price(1, 'prod_0001'), created: 1 })).toMatchObject({ price_id: 'price_0001', product_id: 'prod_0001', unit_amount: 18.5, currency: 'USD', billing_interval: 'month', type: 'recurring', name: '18.50 USD · / month' });
    expect(mapPrice({ ...price(2, 'prod_0001', { unit_amount: null, recurring: null, type: 'one_time' }), created: 1 }).name).toBe('custom amount · one time');
    expect(mapProduct({ ...product(1), created: 1 })).toMatchObject({ product_id: 'prod_0001', name: 'House Blend 1', active: true });
  });

  it('every emitted key is in the provider\'s declared key list (the guided setup creates columns from that list)', () => {
    const samples: Record<string, Record<string, unknown>> = {
      customers: mapCustomer({ ...customer(1), created: 1 }),
      products: mapProduct({ ...product(1), created: 1 }),
      prices: mapPrice({ ...price(1, 'prod_1'), created: 1 }),
      subscriptions: mapSubscription({ ...subscription(1, 'cus_1', price(1, 'prod_1')), created: 1 }),
      invoices: mapInvoice({ ...invoice(1, 'cus_1', null), created: 1 }),
      payments: mapPayment({ ...charge(1, 'cus_1', null), created: 1 }),
      refunds: mapRefund({ ...refund(1, 'ch_1'), created: 1 }),
    };
    for (const role of STRIPE_ROLES) {
      const emitted = new Set([...Object.keys(samples[role]!), 'deleted']);
      expect([...emitted].sort(), `keys of ${role}`).toEqual([...stripeKeysFor(role)].sort());
    }
  });

  it('there are seven providers, one per role, every description says it is read-only/copies and names its id key', () => {
    expect(STRIPE_PROVIDERS.map((p) => p.id)).toEqual(STRIPE_ROLES.map((r) => `stripe.${r}`));
    for (const p of STRIPE_PROVIDERS) {
      expect(p.connectionProvider).toBe('stripe');
      expect(p.description).toMatch(/Read-only copy/);
      expect(p.description).toMatch(/external key/);
    }
  });
});

describe('stripe sync — backfill, pagination, the pinned API version (ticket #1470)', () => {
  it('first run walks every page with starting_after, emits every row once, pins the API version, and stores a resumable-free incremental cursor', async () => {
    for (let i = 1; i <= 5; i++) fake.add('customers', customer(i), fake.clock - 100 + i);
    fake.maxPage = 2;
    const r = await run(stripeCustomersProvider);
    expect(r.emitted.map((e) => e['customer_id'])).toEqual(['cus_0005', 'cus_0004', 'cus_0003', 'cus_0002', 'cus_0001']);
    const lists = fake.callsTo('/customers');
    expect(lists).toHaveLength(3);
    expect(lists[0]!.query.get('starting_after')).toBeNull();
    expect(lists[1]!.query.get('starting_after')).toBe('cus_0004');
    expect(lists[2]!.query.get('starting_after')).toBe('cus_0002');
    expect(fake.calls.every((c) => c.version === '2024-06-20')).toBe(true);
    expect(r.cursor['phase']).toBe('incremental');
    expect(r.result.more).toBe(false);
  });

  it('a run that hits its page budget returns more=true with the page cursor, and the next run continues from it (no row twice, none lost)', async () => {
    for (let i = 1; i <= 5; i++) fake.add('customers', customer(i), fake.clock - 100 + i);
    fake.maxPage = 2;
    stripeTuning.pagesPerRun = 1;
    const first = await run(stripeCustomersProvider);
    expect(first.result.more).toBe(true);
    expect(first.cursor).toMatchObject({ phase: 'backfill', after: 'cus_0004' });
    const second = await run(stripeCustomersProvider, first.cursor);
    expect(second.result.more).toBe(true);
    const third = await run(stripeCustomersProvider, second.cursor);
    expect(third.result.more).toBe(false);
    expect(third.cursor['phase']).toBe('incremental');
    const ids = [...first.emitted, ...second.emitted, ...third.emitted].map((e) => e['customer_id']);
    expect(ids).toEqual(['cus_0005', 'cus_0004', 'cus_0003', 'cus_0002', 'cus_0001']);
  });

  it('a backfill whose resume point was deleted in the meantime starts over instead of failing every run', async () => {
    for (let i = 1; i <= 3; i++) fake.add('customers', customer(i), fake.clock - 100 + i);
    const base = fake.fetcher;
    let first = true;
    const flaky: typeof base = async (url, init) => {
      if (first && url.includes('starting_after=cus_gone')) {
        first = false;
        return { status: 400, json: async () => ({ error: { code: 'resource_missing', message: 'No such customer: cus_gone' } }), text: async () => JSON.stringify({ error: { code: 'resource_missing', message: 'No such customer: cus_gone' } }) };
      }
      return base(url, init);
    };
    Object.defineProperty(fake, 'fetcher', { value: flaky });
    const r = await run(stripeCustomersProvider, { phase: 'backfill', after: 'cus_gone', high_water: fake.clock, events_since: fake.clock });
    expect(r.emitted).toHaveLength(3);
    expect(r.stats['restarted']).toMatch(/no longer exists/);
  });

  it('subscriptions are listed with status=all (a cancelled one is not invisible) and the customer is expanded for the title', async () => {
    fake.add('customers', customer(1), 10);
    const p = price(1, 'prod_0001');
    fake.add('subscriptions', subscription(1, 'cus_0001', p), 20);
    fake.add('subscriptions', subscription(2, 'cus_0001', p, { status: 'canceled', ended_at: 90 }), 30);
    const r = await run(stripeSubscriptionsProvider);
    expect(r.emitted.map((e) => [e['subscription_id'], e['status']])).toEqual([['sub_0002', 'canceled'], ['sub_0001', 'active']]);
    expect(fake.callsTo('/subscriptions')[0]!.query.get('status')).toBe('all');
    expect(String(r.emitted[1]!['name'])).toContain('Customer 1 Café');
  });
});

describe('stripe sync — incremental: created cursor + Events (ticket #1470)', () => {
  async function backfilled() {
    for (let i = 1; i <= 3; i++) fake.add('customers', customer(i), fake.clock - 1000 + i);
    const first = await run(stripeCustomersProvider);
    fake.calls.length = 0;
    return first.cursor;
  }

  it('nothing changed: no rows emitted and NO full re-walk (a created-cursor list, an events list, nothing else)', async () => {
    const cursor = await backfilled();
    fake.clock += 3600;
    const r = await run(stripeCustomersProvider, cursor);
    expect(r.emitted).toEqual([]);
    expect(r.stats).toMatchObject({ mode: 'incremental', change_detection: 'events', changed: 0 });
    const listCalls = fake.callsTo('/customers');
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]!.query.get('created[gte]')).toBe(String(cursor['high_water']));
    expect(fake.callsTo('/events').length).toBeGreaterThan(0);
  });

  it('a NEW customer is found by the created cursor; a CHANGED old one by its event, re-read by id', async () => {
    const cursor = await backfilled();
    fake.clock += 3600;
    fake.add('customers', customer(4));
    fake.change('customers', 'cus_0002', { name: 'Customer 2 Roastery' });
    const r = await run(stripeCustomersProvider, cursor);
    expect(r.emitted.map((e) => [e['customer_id'], e['name']]).sort()).toEqual([
      ['cus_0002', 'Customer 2 Roastery'],
      ['cus_0004', 'Customer 4 Café'],
    ]);
    expect(fake.callsTo('/customers/cus_0002')).toHaveLength(1);
    // cus_0004 was already emitted from the list: it is not re-read by id
    expect(fake.callsTo('/customers/cus_0004')).toHaveLength(0);
    expect(r.stats['changed']).toBe(1);
  });

  it('a deleted customer (retrieve says deleted:true) and a vanished one (404) both become update-only tombstones', async () => {
    const cursor = await backfilled();
    fake.clock += 3600;
    fake.remove('customers', 'cus_0001');
    fake.change('customers', 'cus_0003', { name: 'x' });
    fake.purge('customers', 'cus_0003');
    const r = await run(stripeCustomersProvider, cursor);
    expect(r.emitted).toEqual(
      expect.arrayContaining([
        { customer_id: 'cus_0001', deleted: true, __update_only: true },
        { customer_id: 'cus_0003', deleted: true, __update_only: true },
      ]),
    );
    expect(r.stats['missing']).toBe(1);
  });

  it('a key that may not read Events falls back to a full re-walk and SAYS so; the data is still right', async () => {
    const cursor = await backfilled();
    fake.clock += 3600;
    fake.change('customers', 'cus_0002', { name: 'Renamed' });
    fake.forbid.add('events');
    const r = await run(stripeCustomersProvider, cursor);
    expect(String(r.stats['rewalk_reason'])).toMatch(/could not read Stripe events/);
    expect(r.emitted.find((e) => e['customer_id'] === 'cus_0002')!['name']).toBe('Renamed');
    expect(r.cursor['phase']).toBe('incremental');
  });

  it('after 25 days without a run (Stripe keeps events 30) it re-walks instead of trusting a gap in the events', async () => {
    const cursor = await backfilled();
    fake.clock += 26 * 24 * 3600;
    const r = await run(stripeCustomersProvider, cursor);
    expect(String(r.stats['rewalk_reason'])).toMatch(/30 days/);
    expect(r.emitted).toHaveLength(3);
  });

  it('a weekly full refresh happens even when nothing looks wrong', async () => {
    const cursor = await backfilled();
    fake.clock += 8 * 24 * 3600;
    // keep events fresh so only the weekly rule can trigger
    const r = await run(stripeCustomersProvider, { ...cursor, events_since: fake.clock - 3600 });
    expect(String(r.stats['rewalk_reason'])).toMatch(/weekly/);
  });
});

describe('stripe sync — failures (ticket #1470)', () => {
  it('a revoked key (401) fails the run with a message that says what to do — and the key is not in it', async () => {
    fake.add('customers', customer(1));
    fake.revoked = true;
    const err = (await run(stripeCustomersProvider).catch((e: unknown) => e)) as StripeApiError;
    expect(err).toBeInstanceOf(StripeApiError);
    expect(err.kind).toBe('auth');
    expect(err.message).toContain('Stripe rejected the key: it was revoked or lacks read access');
    expect(err.message).toContain('Create a new restricted key');
    expect(err.needsReconnect).toBe(true);
    expect(err.message).not.toContain(fake.key);
    expect(err.message).not.toContain('PinewoodFAKE');
  });

  it('a key without Read on a resource (403) names that resource', async () => {
    fake.forbid.add('invoices');
    const err = (await run(stripeInvoicesProvider).catch((e: unknown) => e)) as StripeApiError;
    expect(err.kind).toBe('permission');
    expect(err.needsReconnect).toBe(true);
    expect(err.message).toContain('Invoices to Read');
    expect(err.message).not.toContain(fake.key);
  });

  it('a 429 in the middle of a walk is retried after its Retry-After and the walk completes', async () => {
    for (let i = 1; i <= 3; i++) fake.add('customers', customer(i), fake.clock - 10 + i);
    fake.rateLimitNext = 2;
    const r = await run(stripeCustomersProvider);
    expect(r.emitted).toHaveLength(3);
    expect(fake.callsTo('/customers')).toHaveLength(3); // 2 limited + 1 served
  });

  it('a 429 that never clears fails the run with a rate-limit message (the cursor is not advanced: the engine keeps the old one)', async () => {
    fake.add('customers', customer(1));
    fake.rateLimitNext = 99;
    const err = (await run(stripeCustomersProvider).catch((e: unknown) => e)) as StripeApiError;
    expect(err.kind).toBe('rate_limited');
    expect(err.needsReconnect).toBe(false);
  });

  it('every spec has event types and an object name for change detection', () => {
    for (const spec of Object.values(STRIPE_SPECS)) {
      expect(spec.eventTypes.length).toBeGreaterThan(0);
      expect(spec.eventObject).toBeTruthy();
    }
  });
});
