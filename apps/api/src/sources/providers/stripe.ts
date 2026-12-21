import { z } from 'zod';
import { EMAIL_RE } from '@storyos/schemas';
import { currencyCode, formatMoney, fromMinorUnits } from './stripe-money';
import { syncStripeObject } from './stripe-sync';
import type { StripeObjectSpec } from './stripe-sync';
import type { SourceProviderDescriptor, SourceSyncContext } from './types';

/**
 * Ticket #1470 — the Stripe sources: seven read providers on one `stripe` connection (a restricted, read-only key), each upserting
 * one kind of Stripe object into a StoryOS database, keyed by its immutable Stripe id (`cus_…`, `sub_…`, `in_…`, `ch_…`, `re_…`).
 * A second run, or a second source over the same data, finds the existing record by that id and updates it: never a duplicate.
 *
 * HOW MUCH is read per run (backfill / created cursor / Events API / full re-walk) lives in stripe-sync.ts, once, for all seven.
 * This file only says WHAT each object is and how it maps. Everything is written against Stripe API version 2024-06-20 (pinned in
 * connections/providers/stripe.ts), so a field here means one thing no matter which account the key belongs to.
 *
 * Money: Stripe sends integers in the currency's smallest unit; every amount is converted to a real decimal in its own currency
 * (stripe-money.ts: zero-decimal JPY, three-decimal BHD, two-decimal otherwise) and a sibling `currency` text column carries the code,
 * because one StoryOS number column can only carry one currency format and a Stripe account can bill in several.
 *
 * A Stripe object that has been deleted, or no longer exists, is flagged `deleted = true` on its record. The sources framework never
 * deletes a record, and a deleted customer's invoices must keep their history.
 */

const configSchema = z.object({});

const iso = (unix: unknown): string | null => (typeof unix === 'number' && Number.isFinite(unix) ? new Date(unix * 1000).toISOString() : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const id = (v: unknown): string | null => {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') return (v as { id: string }).id;
  return null;
};
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A record value is validated whole-batch: ONE malformed email would fail every row of the run. So a value that would not pass is sent as null. */
const email = (v: unknown): string | null => (typeof v === 'string' && EMAIL_RE.test(v.trim()) ? v.trim() : null);
const url = (v: unknown): string | null => (typeof v === 'string' && /^https?:\/\/\S+$/.test(v) ? v : null);

type Obj = Record<string, unknown>;

// ── mappers (exported for the tests) ────────────────────────────────────────

export function mapCustomer(c: Obj): Obj {
  const addr = (c['address'] ?? {}) as Obj;
  return {
    customer_id: c['id'],
    name: str(c['name']) ?? str(c['email']) ?? String(c['id']),
    email: email(c['email']),
    phone: str(c['phone']),
    description: str(c['description']),
    currency: currencyCode(c['currency']),
    // Stripe: a NEGATIVE balance is credit the customer holds. Sent in the account's money convention, converted to a decimal.
    balance: fromMinorUnits(c['balance'], str(c['currency']) ?? 'usd'),
    delinquent: c['delinquent'] === true,
    country: str(addr['country']),
    created: iso(c['created']),
  };
}

export function mapProduct(p: Obj): Obj {
  return {
    product_id: p['id'],
    name: str(p['name']) ?? String(p['id']),
    description: str(p['description']),
    active: p['active'] === true,
    created: iso(p['created']),
    updated: iso(p['updated']),
  };
}

export function mapPrice(p: Obj): Obj {
  const cur = str(p['currency']);
  const recurring = (p['recurring'] ?? null) as Obj | null;
  const amount = fromMinorUnits(p['unit_amount'], cur);
  const interval = recurring ? `${num(recurring['interval_count']) && num(recurring['interval_count'])! > 1 ? `every ${recurring['interval_count']} ` : '/ '}${String(recurring['interval'])}` : 'one time';
  return {
    price_id: p['id'],
    name: [str(p['nickname']), amount === null ? 'custom amount' : formatMoney(amount, cur), interval].filter(Boolean).join(' · '),
    product_id: id(p['product']),
    unit_amount: amount,
    currency: currencyCode(cur),
    type: str(p['type']),
    billing_interval: recurring ? str(recurring['interval']) : null,
    interval_count: recurring ? num(recurring['interval_count']) : null,
    active: p['active'] === true,
    created: iso(p['created']),
  };
}

export function mapSubscription(s: Obj): Obj {
  const items = (((s['items'] ?? {}) as Obj)['data'] ?? []) as Obj[];
  const prices = items.map((i) => (i['price'] ?? {}) as Obj);
  const quantity = items.reduce((sum, i) => sum + (num(i['quantity']) ?? 0), 0);
  const plan = prices
    .map((p) => {
      const cur = str(p['currency']);
      const amt = fromMinorUnits(p['unit_amount'], cur);
      return [str(p['nickname']) ?? id(p['product']) ?? id(p), amt === null ? null : formatMoney(amt, cur)].filter(Boolean).join(' ');
    })
    .join(', ');
  const customer = (s['customer'] && typeof s['customer'] === 'object' ? s['customer'] : null) as Obj | null;
  const customerLabel = customer ? str(customer['name']) ?? str(customer['email']) : null;
  return {
    subscription_id: s['id'],
    name: [customerLabel ?? id(s['customer']), plan].filter(Boolean).join(' · ') || String(s['id']),
    status: str(s['status']),
    customer_id: id(s['customer']),
    price_ids: prices.map((p) => id(p)).filter(Boolean).join(', ') || null,
    plan: plan || null,
    quantity: items.length ? quantity : null,
    current_period_start: iso(s['current_period_start']),
    current_period_end: iso(s['current_period_end']),
    cancel_at: iso(s['cancel_at']),
    cancel_at_period_end: s['cancel_at_period_end'] === true,
    canceled_at: iso(s['canceled_at']),
    ended_at: iso(s['ended_at']),
    trial_start: iso(s['trial_start']),
    trial_end: iso(s['trial_end']),
    created: iso(s['created']),
  };
}

export function mapInvoice(i: Obj): Obj {
  const cur = str(i['currency']);
  return {
    invoice_id: i['id'],
    name: str(i['number']) ?? String(i['id']),
    number: str(i['number']),
    status: str(i['status']),
    customer_id: id(i['customer']),
    customer_email: email(i['customer_email']),
    customer_name: str(i['customer_name']),
    subscription_id: id(i['subscription']),
    currency: currencyCode(cur),
    amount_due: fromMinorUnits(i['amount_due'], cur),
    amount_paid: fromMinorUnits(i['amount_paid'], cur),
    amount_remaining: fromMinorUnits(i['amount_remaining'], cur),
    total: fromMinorUnits(i['total'], cur),
    created: iso(i['created']),
    due_date: iso(i['due_date']),
    paid_at: iso(((i['status_transitions'] ?? {}) as Obj)['paid_at']),
    hosted_invoice_url: url(i['hosted_invoice_url']),
    invoice_pdf: url(i['invoice_pdf']),
    payment_intent_id: id(i['payment_intent']),
    charge_id: id(i['charge']),
  };
}

/** "Payments" are Stripe CHARGES (a payment attempt that reached the card network or bank), not PaymentIntents: a charge is what carries the amount, the receipt and the refunds. An intent that never produced a charge is not synced. */
export function mapPayment(c: Obj): Obj {
  const cur = str(c['currency']);
  const method = (c['payment_method_details'] ?? {}) as Obj;
  const billing = (c['billing_details'] ?? {}) as Obj;
  return {
    charge_id: c['id'],
    name: [formatMoney(fromMinorUnits(c['amount'], cur), cur), str(c['description'])].filter(Boolean).join(' · ') || String(c['id']),
    status: str(c['status']),
    amount: fromMinorUnits(c['amount'], cur),
    amount_refunded: fromMinorUnits(c['amount_refunded'], cur),
    currency: currencyCode(cur),
    refunded: c['refunded'] === true,
    payment_method_type: str(method['type']),
    receipt_url: url(c['receipt_url']),
    customer_id: id(c['customer']),
    invoice_id: id(c['invoice']),
    payment_intent_id: id(c['payment_intent']),
    failure_message: str(c['failure_message']),
    description: str(c['description']),
    billing_email: email(billing['email']) ?? email(c['receipt_email']),
    created: iso(c['created']),
  };
}

export function mapRefund(r: Obj): Obj {
  const cur = str(r['currency']);
  return {
    refund_id: r['id'],
    name: [formatMoney(fromMinorUnits(r['amount'], cur), cur), str(r['reason'])].filter(Boolean).join(' · ') || String(r['id']),
    amount: fromMinorUnits(r['amount'], cur),
    currency: currencyCode(cur),
    status: str(r['status']),
    reason: str(r['reason']),
    charge_id: id(r['charge']),
    payment_intent_id: id(r['payment_intent']),
    failure_reason: str(r['failure_reason']),
    created: iso(r['created']),
  };
}

// ── specs ───────────────────────────────────────────────────────────────────

export const STRIPE_SPECS = {
  customers: { role: 'customers', listPath: '/customers', idKey: 'customer_id', eventTypes: ['customer.created', 'customer.updated', 'customer.deleted'], eventObject: 'customer', map: mapCustomer },
  products: { role: 'products', listPath: '/products', idKey: 'product_id', eventTypes: ['product.*'], eventObject: 'product', map: mapProduct },
  prices: { role: 'prices', listPath: '/prices', idKey: 'price_id', eventTypes: ['price.*'], eventObject: 'price', map: mapPrice },
  subscriptions: {
    role: 'subscriptions',
    listPath: '/subscriptions',
    // Stripe lists only non-cancelled subscriptions unless asked: `status=all` so a cancelled one is not invisible.
    listQuery: { status: 'all', expand: ['data.customer'] },
    retrieveQuery: { expand: ['customer'] },
    idKey: 'subscription_id',
    eventTypes: ['customer.subscription.*'],
    eventObject: 'subscription',
    map: mapSubscription,
  },
  invoices: { role: 'invoices', listPath: '/invoices', idKey: 'invoice_id', eventTypes: ['invoice.*'], eventObject: 'invoice', map: mapInvoice },
  payments: { role: 'payments', listPath: '/charges', idKey: 'charge_id', eventTypes: ['charge.*'], eventObject: 'charge', map: mapPayment },
  refunds: { role: 'refunds', listPath: '/refunds', idKey: 'refund_id', eventTypes: ['refund.*', 'charge.refund.*'], eventObject: 'refund', map: mapRefund },
} satisfies Record<string, StripeObjectSpec>;

export type StripeRole = keyof typeof STRIPE_SPECS;
export const STRIPE_ROLES = Object.keys(STRIPE_SPECS) as StripeRole[];

/** Per-provider catalogue of the keys it emits, for the guided setup's field creation and for `discover`. */
const KEYS: Record<StripeRole, string[]> = {
  customers: ['customer_id', 'name', 'email', 'phone', 'description', 'currency', 'balance', 'delinquent', 'country', 'created', 'deleted'],
  products: ['product_id', 'name', 'description', 'active', 'created', 'updated', 'deleted'],
  prices: ['price_id', 'name', 'product_id', 'unit_amount', 'currency', 'type', 'billing_interval', 'interval_count', 'active', 'created', 'deleted'],
  subscriptions: ['subscription_id', 'name', 'status', 'customer_id', 'price_ids', 'plan', 'quantity', 'current_period_start', 'current_period_end', 'cancel_at', 'cancel_at_period_end', 'canceled_at', 'ended_at', 'trial_start', 'trial_end', 'created', 'deleted'],
  invoices: ['invoice_id', 'name', 'number', 'status', 'customer_id', 'customer_email', 'customer_name', 'subscription_id', 'currency', 'amount_due', 'amount_paid', 'amount_remaining', 'total', 'created', 'due_date', 'paid_at', 'hosted_invoice_url', 'invoice_pdf', 'payment_intent_id', 'charge_id', 'deleted'],
  payments: ['charge_id', 'name', 'status', 'amount', 'amount_refunded', 'currency', 'refunded', 'payment_method_type', 'receipt_url', 'customer_id', 'invoice_id', 'payment_intent_id', 'failure_message', 'description', 'billing_email', 'created', 'deleted'],
  refunds: ['refund_id', 'name', 'amount', 'currency', 'status', 'reason', 'charge_id', 'payment_intent_id', 'failure_reason', 'created', 'deleted'],
};
export function stripeKeysFor(role: StripeRole): string[] {
  return KEYS[role];
}

const PAGE_ESTIMATE = 20;

function provider(role: StripeRole, label: string, description: string): SourceProviderDescriptor {
  const spec: StripeObjectSpec = STRIPE_SPECS[role];
  return {
    id: `stripe.${role}`,
    label,
    connectionProvider: 'stripe',
    icon: 'brand:stripe',
    configSchema,
    description,
    estimateQuotaUnits: () => PAGE_ESTIMATE,
    async discover() {
      return { keys: KEYS[role] };
    },
    async sync(ctx: SourceSyncContext) {
      const r = await syncStripeObject(ctx, spec);
      return { cursor: r.cursor, stats: { ...r.stats, more: r.more }, more: r.more };
    },
  };
}

export const stripeCustomersProvider = provider(
  'customers',
  'Stripe customers',
  'Read-only copy of your Stripe customers (name, email, phone, balance, delinquent flag), keyed by the Stripe customer id (cus_…). Uses a restricted read-only key; nothing is ever written back to Stripe. First run copies everything, later runs pick up new and changed customers. Map the "customer_id" key as the external key.',
);
export const stripeProductsProvider = provider(
  'products',
  'Stripe products',
  'Read-only copy of your Stripe products (name, description, active), keyed by the Stripe product id (prod_…). Map the "product_id" key as the external key.',
);
export const stripePricesProvider = provider(
  'prices',
  'Stripe prices',
  'Read-only copy of your Stripe prices: unit amount in real money (not minor units), currency, one-time or recurring and the billing interval, keyed by the Stripe price id (price_…). "product_id" holds the product it belongs to. Map "price_id" as the external key.',
);
export const stripeSubscriptionsProvider = provider(
  'subscriptions',
  'Stripe subscriptions',
  'Read-only copy of your Stripe subscriptions, cancelled ones included: status, plan, quantity, current period start and end, cancel date, trial dates, keyed by the Stripe subscription id (sub_…). "customer_id" holds the customer. Map "subscription_id" as the external key.',
);
export const stripeInvoicesProvider = provider(
  'invoices',
  'Stripe invoices',
  'Read-only copy of your Stripe invoices: number, status, amounts due/paid/remaining in real money, currency, dates and the hosted invoice and PDF links, keyed by the Stripe invoice id (in_…). "customer_id" and "subscription_id" hold the related objects. Map "invoice_id" as the external key.',
);
export const stripePaymentsProvider = provider(
  'payments',
  'Stripe payments',
  'Read-only copy of your Stripe payments, meaning charges: amount and amount refunded in real money, status, payment method type and the receipt link, keyed by the Stripe charge id (ch_…). Payment attempts that never produced a charge are not included. "customer_id" and "invoice_id" hold the related objects. Map "charge_id" as the external key.',
);
export const stripeRefundsProvider = provider(
  'refunds',
  'Stripe refunds',
  'Read-only copy of your Stripe refunds: amount in real money, status, reason, keyed by the Stripe refund id (re_…). "charge_id" holds the payment it refunds. Map "refund_id" as the external key.',
);

export const STRIPE_PROVIDERS: SourceProviderDescriptor[] = [
  stripeCustomersProvider,
  stripeProductsProvider,
  stripePricesProvider,
  stripeSubscriptionsProvider,
  stripeInvoicesProvider,
  stripePaymentsProvider,
  stripeRefundsProvider,
];
