import type { StripeRole } from '../sources/providers/stripe';

/**
 * Ticket #1470 — the shape of the databases the Stripe guided setup creates: pure data, isolated from Nest and the DB (as
 * shopify-catalogue.ts is), so the wiring can be unit-tested and so the sources, the setup and the link pass all read ONE definition.
 *
 * Every `external_key` below is a key the matching `stripe.*` provider emits (sources/providers/stripe.ts).
 */

export type StripeFieldType = 'text' | 'number' | 'checkbox' | 'date' | 'url' | 'email';

export interface StripeFieldDef {
  external_key: string;
  display_name: string;
  type: StripeFieldType;
  /** The immutable Stripe id: the source's external key. */
  is_key?: boolean;
  /** Mapped onto the record's own Name field (not a column of its own). */
  to_name?: boolean;
  /** An amount in real money (converted from Stripe's minor units): gets the display currency format when one is chosen. */
  money?: boolean;
  /** Created ONLY in an existing database that adopts Stripe customers by email: never touches the person's own data. */
  stripe_only?: boolean;
}

export interface StripeDatabaseDef {
  role: StripeRole;
  name: string;
  icon: string;
  fields: StripeFieldDef[];
}

const created: StripeFieldDef = { external_key: 'created', display_name: 'Created in Stripe', type: 'date' };
const deleted: StripeFieldDef = { external_key: 'deleted', display_name: 'Deleted in Stripe', type: 'checkbox' };
const fk = (external_key: string, display_name: string): StripeFieldDef => ({ external_key, display_name, type: 'text' });
const text = (external_key: string, display_name: string): StripeFieldDef => ({ external_key, display_name, type: 'text' });
const money = (external_key: string, display_name: string): StripeFieldDef => ({ external_key, display_name, type: 'number', money: true });
const date = (external_key: string, display_name: string): StripeFieldDef => ({ external_key, display_name, type: 'date' });
const flag = (external_key: string, display_name: string): StripeFieldDef => ({ external_key, display_name, type: 'checkbox' });

export const STRIPE_DATABASES: StripeDatabaseDef[] = [
  {
    role: 'customers',
    name: 'Customers',
    icon: 'set:users',
    fields: [
      { external_key: 'customer_id', display_name: 'Stripe customer ID', type: 'text', is_key: true, stripe_only: true },
      { external_key: 'name', display_name: 'Name', type: 'text', to_name: true },
      { external_key: 'email', display_name: 'Email', type: 'email' },
      text('phone', 'Phone'),
      text('description', 'Description'),
      { ...text('currency', 'Stripe currency'), stripe_only: true },
      { ...money('balance', 'Stripe balance'), stripe_only: true },
      { ...flag('delinquent', 'Stripe delinquent'), stripe_only: true },
      text('country', 'Country'),
      { ...created, stripe_only: true },
      { ...deleted, stripe_only: true },
    ],
  },
  {
    role: 'products',
    name: 'Products',
    icon: 'set:package',
    fields: [
      { external_key: 'product_id', display_name: 'Stripe product ID', type: 'text', is_key: true },
      { external_key: 'name', display_name: 'Name', type: 'text', to_name: true },
      text('description', 'Description'),
      flag('active', 'Active'),
      created,
      date('updated', 'Updated in Stripe'),
      deleted,
    ],
  },
  {
    role: 'prices',
    name: 'Prices',
    icon: 'set:tag',
    fields: [
      { external_key: 'price_id', display_name: 'Stripe price ID', type: 'text', is_key: true },
      { external_key: 'name', display_name: 'Name', type: 'text', to_name: true },
      fk('product_id', 'Stripe product ID'),
      money('unit_amount', 'Unit amount'),
      text('currency', 'Currency'),
      text('type', 'Type'),
      text('billing_interval', 'Billing interval'),
      { external_key: 'interval_count', display_name: 'Interval count', type: 'number' },
      flag('active', 'Active'),
      created,
      deleted,
    ],
  },
  {
    role: 'subscriptions',
    name: 'Subscriptions',
    icon: 'set:repeat',
    fields: [
      { external_key: 'subscription_id', display_name: 'Stripe subscription ID', type: 'text', is_key: true },
      { external_key: 'name', display_name: 'Name', type: 'text', to_name: true },
      text('status', 'Status'),
      fk('customer_id', 'Stripe customer ID'),
      text('price_ids', 'Stripe price IDs'),
      text('plan', 'Plan'),
      { external_key: 'quantity', display_name: 'Quantity', type: 'number' },
      date('current_period_start', 'Current period start'),
      date('current_period_end', 'Current period end'),
      date('cancel_at', 'Cancels at'),
      flag('cancel_at_period_end', 'Cancels at period end'),
      date('canceled_at', 'Canceled at'),
      date('ended_at', 'Ended at'),
      date('trial_start', 'Trial start'),
      date('trial_end', 'Trial end'),
      created,
      deleted,
    ],
  },
  {
    role: 'invoices',
    name: 'Invoices',
    icon: 'set:receipt',
    fields: [
      { external_key: 'invoice_id', display_name: 'Stripe invoice ID', type: 'text', is_key: true },
      { external_key: 'name', display_name: 'Invoice number', type: 'text', to_name: true },
      text('status', 'Status'),
      fk('customer_id', 'Stripe customer ID'),
      { external_key: 'customer_email', display_name: 'Customer email', type: 'email' },
      text('customer_name', 'Customer name'),
      fk('subscription_id', 'Stripe subscription ID'),
      text('currency', 'Currency'),
      money('amount_due', 'Amount due'),
      money('amount_paid', 'Amount paid'),
      money('amount_remaining', 'Amount remaining'),
      money('total', 'Total'),
      created,
      date('due_date', 'Due date'),
      date('paid_at', 'Paid at'),
      { external_key: 'hosted_invoice_url', display_name: 'Hosted invoice link', type: 'url' },
      { external_key: 'invoice_pdf', display_name: 'Invoice PDF', type: 'url' },
      text('payment_intent_id', 'Stripe payment intent ID'),
      text('charge_id', 'Stripe charge ID'),
      deleted,
    ],
  },
  {
    role: 'payments',
    name: 'Payments',
    icon: 'set:credit-card',
    fields: [
      { external_key: 'charge_id', display_name: 'Stripe charge ID', type: 'text', is_key: true },
      { external_key: 'name', display_name: 'Name', type: 'text', to_name: true },
      text('status', 'Status'),
      money('amount', 'Amount'),
      money('amount_refunded', 'Amount refunded'),
      text('currency', 'Currency'),
      flag('refunded', 'Refunded'),
      text('payment_method_type', 'Payment method'),
      { external_key: 'receipt_url', display_name: 'Receipt link', type: 'url' },
      fk('customer_id', 'Stripe customer ID'),
      fk('invoice_id', 'Stripe invoice ID'),
      text('payment_intent_id', 'Stripe payment intent ID'),
      text('failure_message', 'Failure message'),
      text('description', 'Description'),
      { external_key: 'billing_email', display_name: 'Billing email', type: 'email' },
      created,
      deleted,
    ],
  },
  {
    role: 'refunds',
    name: 'Refunds',
    icon: 'set:coins',
    fields: [
      { external_key: 'refund_id', display_name: 'Stripe refund ID', type: 'text', is_key: true },
      { external_key: 'name', display_name: 'Name', type: 'text', to_name: true },
      money('amount', 'Amount'),
      text('currency', 'Currency'),
      text('status', 'Status'),
      text('reason', 'Reason'),
      fk('charge_id', 'Stripe charge ID'),
      text('payment_intent_id', 'Stripe payment intent ID'),
      text('failure_reason', 'Failure reason'),
      created,
      deleted,
    ],
  },
];

/**
 * The relations, written once. `from` is the MANY side (side A: it holds the one link field), `fk` is the key whose text value on
 * a `from` record is the Stripe id of its `to` record. The link pass (stripe-links.service.ts) and the setup both read this table.
 * Only these directions exist: a relation created the other way round is not found by the link pass.
 */
export interface StripeLinkSpec {
  key: string;
  from: StripeRole;
  fk: string;
  to: StripeRole;
  field_a_name: string;
  field_b_name: string;
}

export const STRIPE_LINKS: StripeLinkSpec[] = [
  { key: 'subscription_customer', from: 'subscriptions', fk: 'customer_id', to: 'customers', field_a_name: 'Customer', field_b_name: 'Subscriptions' },
  { key: 'price_product', from: 'prices', fk: 'product_id', to: 'products', field_a_name: 'Product', field_b_name: 'Prices' },
  { key: 'invoice_customer', from: 'invoices', fk: 'customer_id', to: 'customers', field_a_name: 'Customer', field_b_name: 'Invoices' },
  { key: 'invoice_subscription', from: 'invoices', fk: 'subscription_id', to: 'subscriptions', field_a_name: 'Subscription', field_b_name: 'Invoices' },
  { key: 'payment_customer', from: 'payments', fk: 'customer_id', to: 'customers', field_a_name: 'Customer', field_b_name: 'Payments' },
  { key: 'payment_invoice', from: 'payments', fk: 'invoice_id', to: 'invoices', field_a_name: 'Invoice', field_b_name: 'Payments' },
  { key: 'refund_payment', from: 'refunds', fk: 'charge_id', to: 'payments', field_a_name: 'Payment', field_b_name: 'Refunds' },
];

/** A field name that cannot collide with a person's own columns in a database that already existed (the matched Clients database). */
export const STRIPE_MATCHED_SIDE_NAME: Record<StripeRole, string> = {
  customers: 'Stripe customer',
  products: 'Stripe products',
  prices: 'Stripe prices',
  subscriptions: 'Stripe subscriptions',
  invoices: 'Stripe invoices',
  payments: 'Stripe payments',
  refunds: 'Stripe refunds',
};

/** The documented matching rules, returned with the setup result so the UI and an agent show exactly what will happen. */
export const STRIPE_MATCH_RULES: string[] = [
  'A Stripe customer is matched to an existing record by email address, ignoring case and surrounding spaces.',
  'Exactly one matching record that has no Stripe customer ID yet: that record is adopted — its Stripe customer ID is filled in, along with the Stripe-only columns this setup added. Its name, email and every other column of yours are never changed.',
  'More than one matching record: the customer is skipped and counted as ambiguous in the run. Nothing is guessed.',
  'No matching record: the customer is skipped and counted as unmatched. No new record is created, but that customer\'s invoices, payments and subscriptions still sync (with their email and name as text) and link up as soon as the customer is matched.',
  'A record that already holds a Stripe customer ID is never taken over. If two Stripe customers share one email, the first one synced adopts the record and the second is counted as unmatched.',
];
