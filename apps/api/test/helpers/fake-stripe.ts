import type { ConnectionFetcher } from '../../src/connections/providers/types';

/**
 * Ticket #1470 — a scripted stand-in for the slice of the Stripe REST API the integration reads (account, the seven list endpoints
 * with `starting_after` / `has_more` / `created[gte]`, retrieve-by-id, and Events). NOTHING here is real: every key, id, name and
 * address is made up (the fictional Pinewood Coffee Roasters), and the only way a request reaches this object is a test assigning
 * `fake.fetcher` to a service's `fetcher` seam. The real Stripe API is never called from a test.
 *
 * It enforces the things the real API enforces that matter to the sync: the Bearer key must match (a wrong one gets a 401 whose
 * message QUOTES the key, as Stripe's does, so a leak test has something to catch), a list is newest-first and paginated by id,
 * `created[gte]` filters on `created`, a subscription list hides cancelled ones unless `status=all`, a retrieve of a missing id is a
 * 404 `resource_missing`, and events only exist for changes made through `change()`.
 */
export type StripeResource = 'customers' | 'products' | 'prices' | 'subscriptions' | 'invoices' | 'charges' | 'refunds';

const OBJECT_NAME: Record<StripeResource, string> = {
  customers: 'customer',
  products: 'product',
  prices: 'price',
  subscriptions: 'subscription',
  invoices: 'invoice',
  charges: 'charge',
  refunds: 'refund',
};
const EVENT_PREFIX: Record<StripeResource, string> = {
  customers: 'customer',
  products: 'product',
  prices: 'price',
  subscriptions: 'customer.subscription',
  invoices: 'invoice',
  charges: 'charge',
  refunds: 'refund',
};

export interface FakeCall {
  url: string;
  path: string;
  query: URLSearchParams;
  authorization: string | null;
  version: string | null;
}

type Obj = Record<string, unknown> & { id: string; created: number };

export class FakeStripe {
  /** The only key that works. */
  key = 'rk_test_51NfakePinewoodFAKE1234567890';
  /** Seconds. Every event and every `created` made by `change()` uses it; tests advance it. */
  clock = 1_700_000_000;
  data: Record<StripeResource, Obj[]> = { customers: [], products: [], prices: [], subscriptions: [], invoices: [], charges: [], refunds: [] };
  events: Array<{ id: string; type: string; created: number; data: { object: Obj } }> = [];
  calls: FakeCall[] = [];
  account: Record<string, unknown> = { id: 'acct_1Pinewood', business_profile: { name: 'Pinewood Coffee Roasters' } };
  /** Reply 429 to the next N calls (with Retry-After: 0 so no test waits). */
  rateLimitNext = 0;
  /** Resources whose reads reply 403 (a restricted key without Read on them). */
  forbid = new Set<string>();
  /** Every call fails with 401 as if the key were revoked. */
  revoked = false;
  /** Page size cap, to force pagination in a small fixture. */
  maxPage = 100;

  private nextEvent = 1;

  readonly fetcher: ConnectionFetcher = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '');
    const headers = init.headers ?? {};
    const call: FakeCall = { url, path, query: u.searchParams, authorization: headers['authorization'] ?? null, version: headers['stripe-version'] ?? null };
    this.calls.push(call);
    const reply = (status: number, json: unknown, extra: Record<string, string> = {}) => ({
      status,
      json: async () => json,
      text: async () => JSON.stringify(json),
      headers: { get: (n: string) => extra[n.toLowerCase()] ?? null },
    });

    if (init.method && init.method !== 'GET') return reply(405, { error: { message: 'the fake only answers GET' } });
    if (call.authorization !== `Bearer ${this.key}` || this.revoked) {
      const sent = (call.authorization ?? '').replace(/^Bearer /, '');
      return reply(401, { error: { type: 'invalid_request_error', message: `Invalid API Key provided: ${sent || this.key}` } });
    }
    if (this.rateLimitNext > 0) {
      this.rateLimitNext -= 1;
      return reply(429, { error: { type: 'rate_limit', message: 'Too many requests' } }, { 'retry-after': '0' });
    }
    if (path === '/account') {
      if (this.forbid.has('account')) return reply(403, { error: { message: `The provided key '${this.key}' does not have the required permissions` } });
      return reply(200, this.account);
    }
    const [, resource, id] = path.split('/') as [string, string, string | undefined];
    if (this.forbid.has(resource!)) {
      return reply(403, { error: { message: `The provided key '${this.key}' does not have the required permissions for this endpoint (${resource})` } });
    }
    if (resource === 'events') return reply(200, this.listEvents(call.query));
    if (!(resource! in this.data)) return reply(404, { error: { code: 'resource_missing', message: `Unrecognized request URL (GET: ${path})` } });
    const rows = this.data[resource as StripeResource];
    if (id) {
      const found = rows.find((o) => o.id === id);
      if (!found) return reply(404, { error: { code: 'resource_missing', message: `No such ${OBJECT_NAME[resource as StripeResource]}: '${id}'` } });
      return reply(200, found);
    }
    return reply(200, this.list(resource as StripeResource, call.query));
  };

  private list(resource: StripeResource, q: URLSearchParams) {
    let rows = [...this.data[resource]].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
    const gte = q.get('created[gte]');
    if (gte) rows = rows.filter((o) => o.created >= Number(gte));
    if (resource === 'subscriptions' && q.get('status') !== 'all') rows = rows.filter((o) => o['status'] !== 'canceled');
    rows = rows.filter((o) => o['deleted'] !== true);
    const after = q.get('starting_after');
    if (after) {
      const at = rows.findIndex((o) => o.id === after);
      rows = at === -1 ? rows : rows.slice(at + 1);
    }
    const limit = Math.min(Number(q.get('limit') ?? 10), this.maxPage);
    const page = rows.slice(0, limit);
    // Like Stripe, `expand[]=data.customer` is honoured only for what the fixture can resolve.
    const expanded = q.getAll('expand[]').includes('data.customer')
      ? page.map((o) => ({ ...o, customer: this.data.customers.find((c) => c.id === o['customer']) ?? o['customer'] }))
      : page;
    return { object: 'list', url: `/v1/${resource}`, has_more: rows.length > limit, data: expanded };
  }

  private listEvents(q: URLSearchParams) {
    const type = q.get('type') ?? '';
    const match = (t: string) => (type.endsWith('.*') ? t.startsWith(type.slice(0, -1)) : t === type);
    let rows = this.events.filter((e) => match(e.type)).sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
    const gte = q.get('created[gte]');
    if (gte) rows = rows.filter((e) => e.created >= Number(gte));
    const after = q.get('starting_after');
    if (after) {
      const at = rows.findIndex((e) => e.id === after);
      rows = at === -1 ? rows : rows.slice(at + 1);
    }
    const limit = Math.min(Number(q.get('limit') ?? 10), this.maxPage);
    return { object: 'list', has_more: rows.length > limit, data: rows.slice(0, limit) };
  }

  /** Add an object as of NOW (`clock`), with the event Stripe would have made. */
  add(resource: StripeResource, obj: Record<string, unknown> & { id: string }, created = this.clock): Obj {
    const full = { object: OBJECT_NAME[resource], created, ...obj } as Obj;
    this.data[resource].push(full);
    this.event(resource, 'created', full, created);
    return full;
  }

  /** Change an existing object in place (its `created` stays) and emit the `*.updated` event. */
  change(resource: StripeResource, id: string, patch: Record<string, unknown>): Obj {
    const obj = this.data[resource].find((o) => o.id === id);
    if (!obj) throw new Error(`fake stripe: no ${resource} ${id}`);
    Object.assign(obj, patch);
    this.event(resource, 'updated', obj);
    return obj;
  }

  /** Delete: the object is gone from lists and a retrieve says `deleted: true` (customers/products) — as the real API does. */
  remove(resource: StripeResource, id: string) {
    const obj = this.data[resource].find((o) => o.id === id);
    if (!obj) throw new Error(`fake stripe: no ${resource} ${id}`);
    obj['deleted'] = true;
    this.event(resource, 'deleted', obj);
  }

  /** Make an object truly vanish (a 404 on retrieve), the way an expired or purged one does. */
  purge(resource: StripeResource, id: string) {
    this.data[resource] = this.data[resource].filter((o) => o.id !== id);
  }

  private event(resource: StripeResource, kind: string, obj: Obj, at = this.clock) {
    this.events.push({ id: `evt_${String(this.nextEvent++).padStart(6, '0')}`, type: `${EVENT_PREFIX[resource]}.${kind}`, created: at, data: { object: { ...obj } } });
  }

  callsTo(path: string): FakeCall[] {
    return this.calls.filter((c) => c.path === path);
  }
}

// ── fixtures: made up, Pinewood Coffee Roasters ─────────────────────────────

export const pad = (n: number) => String(n).padStart(4, '0');

export function customer(n: number, extra: Record<string, unknown> = {}) {
  return { id: `cus_${pad(n)}`, name: `Customer ${n} Café`, email: `buyer${n}@pinewood.example`, phone: null, description: null, currency: 'usd', balance: 0, delinquent: false, address: { country: 'US' }, ...extra };
}
export function product(n: number, extra: Record<string, unknown> = {}) {
  return { id: `prod_${pad(n)}`, name: `House Blend ${n}`, description: 'Whole bean, 1 kg', active: true, updated: 1_700_000_000, ...extra };
}
export function price(n: number, productId: string, extra: Record<string, unknown> = {}) {
  return { id: `price_${pad(n)}`, product: productId, unit_amount: 1850, currency: 'usd', type: 'recurring', recurring: { interval: 'month', interval_count: 1 }, nickname: null, active: true, ...extra };
}
export function subscription(n: number, customerId: string, priceObj: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: `sub_${pad(n)}`,
    customer: customerId,
    status: 'active',
    current_period_start: 1_700_000_000,
    current_period_end: 1_702_592_000,
    cancel_at: null,
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    trial_start: null,
    trial_end: null,
    items: { data: [{ id: `si_${pad(n)}`, quantity: 2, price: priceObj }] },
    ...extra,
  };
}
export function invoice(n: number, customerId: string, subscriptionId: string | null, extra: Record<string, unknown> = {}) {
  return {
    id: `in_${pad(n)}`,
    number: `PINE-${pad(n)}`,
    status: 'paid',
    customer: customerId,
    customer_email: `buyer${n}@pinewood.example`,
    customer_name: `Customer ${n} Café`,
    subscription: subscriptionId,
    currency: 'usd',
    amount_due: 3700,
    amount_paid: 3700,
    amount_remaining: 0,
    total: 3700,
    due_date: null,
    status_transitions: { paid_at: 1_700_000_500 },
    hosted_invoice_url: `https://invoice.stripe.example/i/in_${pad(n)}`,
    invoice_pdf: `https://pay.stripe.example/in_${pad(n)}/pdf`,
    payment_intent: `pi_${pad(n)}`,
    charge: `ch_${pad(n)}`,
    ...extra,
  };
}
export function charge(n: number, customerId: string, invoiceId: string | null, extra: Record<string, unknown> = {}) {
  return {
    id: `ch_${pad(n)}`,
    customer: customerId,
    invoice: invoiceId,
    payment_intent: `pi_${pad(n)}`,
    status: 'succeeded',
    amount: 3700,
    amount_refunded: 0,
    currency: 'usd',
    refunded: false,
    description: 'Subscription creation',
    receipt_url: `https://pay.stripe.example/receipts/ch_${pad(n)}`,
    payment_method_details: { type: 'card' },
    billing_details: { email: `buyer${n}@pinewood.example` },
    failure_message: null,
    ...extra,
  };
}
export function refund(n: number, chargeId: string, extra: Record<string, unknown> = {}) {
  return { id: `re_${pad(n)}`, charge: chargeId, payment_intent: `pi_${pad(n)}`, amount: 1000, currency: 'usd', status: 'succeeded', reason: 'requested_by_customer', failure_reason: null, ...extra };
}
