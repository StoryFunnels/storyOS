import type { SourceRecurrence } from '@/lib/source-recurrence';

/**
 * Ticket #1470 — the pure half of the Stripe guided setup: which objects exist, the request the form builds, what a pasted key is, and how the result reads.
 * Kept out of the page so each rule is unit-tested rather than only exercised through the UI.
 */

export type StripeRole = 'customers' | 'products' | 'prices' | 'subscriptions' | 'invoices' | 'payments' | 'refunds';

export interface StripeObject {
  role: StripeRole;
  label: string;
  /** What the database holds, in a sentence a person recognises. */
  hint: string;
}

/** Display order follows how the objects hang together: who pays, what they buy, what they were billed, what came back. */
export const STRIPE_OBJECTS: readonly StripeObject[] = [
  { role: 'customers', label: 'Customers', hint: 'People and companies you bill' },
  { role: 'products', label: 'Products', hint: 'What you sell' },
  { role: 'prices', label: 'Prices', hint: 'Amounts and billing intervals per product' },
  { role: 'subscriptions', label: 'Subscriptions', hint: 'Recurring plans, status and renewal dates' },
  { role: 'invoices', label: 'Invoices', hint: 'What was billed, with links to the hosted invoice and PDF' },
  { role: 'payments', label: 'Payments', hint: 'Charges, with refund and failure details' },
  { role: 'refunds', label: 'Refunds', hint: 'Money returned, and why' },
];

export const ALL_STRIPE_ROLES: readonly StripeRole[] = STRIPE_OBJECTS.map((o) => o.role);

/** The permissions the restricted key needs: Read on exactly the resources the chosen objects come from. Nothing else, and never Write. */
export const STRIPE_KEY_RESOURCES: Record<StripeRole, string[]> = {
  customers: ['Customers'],
  products: ['Products'],
  prices: ['Prices'],
  subscriptions: ['Subscriptions'],
  invoices: ['Invoices'],
  payments: ['Charges'],
  refunds: ['Refunds'],
};

/**
 * Ticket #1475: Read on the Account itself, whichever objects are chosen. StoryOS refuses a key that cannot read its account (it
 * could not tell the key from one belonging to another company), so every key needs it.
 */
export const STRIPE_KEY_ALWAYS_READ: readonly string[] = ['Account'];

/** The Stripe resources to set to Read, for the chosen objects, in the order Stripe's own key form lists them (alphabetical). */
export function keyResourcesFor(roles: readonly StripeRole[]): string[] {
  const names = new Set<string>();
  for (const role of roles) for (const name of STRIPE_KEY_RESOURCES[role]) names.add(name);
  return [...names].sort((a, b) => a.localeCompare(b));
}

export type StripeKeyVerdict =
  | { ok: true; mode: 'test' | 'live' }
  | { ok: false; reason: 'empty' | 'secret' | 'publishable' | 'unrecognised' };

/**
 * The same four-way split the server makes (connections/providers/stripe.ts), run on what is typed so the person is told BEFORE the
 * round trip. The server stays the authority: this only chooses the sentence, it never accepts a key the server would refuse.
 */
export function classifyStripeKey(raw: string): StripeKeyVerdict {
  const key = raw.trim();
  if (!key) return { ok: false, reason: 'empty' };
  const restricted = /^rk_(test|live)_[A-Za-z0-9]{8,}$/.exec(key);
  if (restricted) return { ok: true, mode: restricted[1] as 'test' | 'live' };
  if (/^sk_(test|live)_/.test(key)) return { ok: false, reason: 'secret' };
  if (/^pk_(test|live)_/.test(key)) return { ok: false, reason: 'publishable' };
  return { ok: false, reason: 'unrecognised' };
}

export const KEY_VERDICT_MESSAGE: Record<Exclude<StripeKeyVerdict, { ok: true }>['reason'], string> = {
  empty: 'Paste the restricted key.',
  secret: 'That is a secret key (sk_). StoryOS only reads from Stripe, so it takes a restricted key (rk_) with Read access. A secret key can also refund and charge.',
  publishable: 'That is a publishable key (pk_). It cannot read account data. Use a restricted key (rk_) with Read access.',
  unrecognised: 'That does not look like a restricted key. It starts with rk_test_ or rk_live_.',
};

export type CustomerMode = 'create' | 'match';

export interface StripeSetupForm {
  spaceId: string;
  connectionId: string;
  objects: readonly StripeRole[];
  customerMode: CustomerMode;
  matchDatabaseId: string;
  matchEmailFieldId: string;
  namePrefix: string;
  /** ISO 4217, or '' for plain numbers (an account that bills in several currencies). */
  displayCurrency: string;
  recurrence: SourceRecurrence;
}

/**
 * The form → the endpoint body. `objects` is omitted when everything is chosen (the server's default is all seven), and matching an
 * existing database does not need Customers ticked: the matched database IS the customers side, so it is dropped from the list
 * rather than sent twice.
 */
export function buildSetupBody(form: StripeSetupForm): Record<string, unknown> {
  const matching = form.customerMode === 'match';
  const objects = ALL_STRIPE_ROLES.filter((r) => form.objects.includes(r) && !(matching && r === 'customers'));
  const body: Record<string, unknown> = {
    space_id: form.spaceId,
    connection_id: form.connectionId,
    recurrence: form.recurrence,
  };
  const everything = ALL_STRIPE_ROLES.length - (matching ? 1 : 0);
  // Matching with nothing else ticked still sends a list: left out, the server's default would be all seven. The matched database IS the customers side.
  if (objects.length === 0) body['objects'] = ['customers'];
  else if (objects.length < everything) body['objects'] = objects;
  if (matching) body['match_customers'] = { database_id: form.matchDatabaseId, email_field_id: form.matchEmailFieldId };
  if (form.namePrefix.trim()) body['name_prefix'] = form.namePrefix.trim();
  const currency = form.displayCurrency.trim().toUpperCase();
  if (currency) body['display_currency'] = currency;
  return body;
}

/** Why the form cannot be submitted yet, as one sentence — or null when it can. */
export function setupBlocker(form: StripeSetupForm): string | null {
  if (!form.connectionId) return 'Connect Stripe first.';
  if (!form.spaceId) return 'Choose a space for the new databases.';
  const matching = form.customerMode === 'match';
  const picked = form.objects.filter((r) => !(matching && r === 'customers'));
  if (picked.length === 0 && !matching) return 'Choose at least one Stripe object to sync.';
  if (matching && (!form.matchDatabaseId || !form.matchEmailFieldId)) return 'Choose the database and the email field to match customers on.';
  const currency = form.displayCurrency.trim();
  if (currency && !/^[A-Za-z]{3}$/.test(currency)) return 'A display currency is three letters, such as USD.';
  return null;
}

/**
 * The fields a customer can be matched on: the person's own email fields; only when the database has none, its text fields (an email
 * kept in a plain text column). Offering text fields beside an email field would put "Stripe customer ID" in the list of things to
 * match an email on. System fields are never offered.
 */
export function matchableEmailFields<T extends { type: string; isSystem: boolean; deprecated?: boolean }>(fields: readonly T[]): T[] {
  const own = fields.filter((f) => !f.isSystem && !f.deprecated);
  const emails = own.filter((f) => f.type === 'email');
  return emails.length > 0 ? emails : own.filter((f) => f.type === 'text');
}

export interface SetupSource {
  role: StripeRole;
  source_id: string | null;
  attached: boolean;
  error?: string;
}

export interface SetupResult {
  space_id: string;
  databases: Partial<Record<StripeRole, string>>;
  relations: Array<{ key: string; id: string }>;
  sources: SetupSource[];
  recurrence: SourceRecurrence;
  customer_match: null | { database_id: string; email_field_id: string; rules: string[] };
  notes: string[];
}

/** The sources a Sync now press can run: the ones that attached. A source that failed to attach has nothing to sync. */
export function syncableSources(result: SetupResult): SetupSource[] {
  return result.sources.filter((s) => s.attached && s.source_id);
}

export function sourceFailures(result: SetupResult): SetupSource[] {
  return result.sources.filter((s) => !s.attached);
}

/** The one-line outcome shown above the result list. Names the shortfall instead of reporting success on a partial setup. */
export function setupHeadline(result: SetupResult): string {
  const total = result.sources.length;
  const attached = syncableSources(result).length;
  const dbs = Object.keys(result.databases).length;
  const noun = dbs === 1 ? 'database' : 'databases';
  if (attached === total) return `Stripe is set up: ${dbs} ${noun}, ${total} ${total === 1 ? 'source' : 'sources'} on their schedule.`;
  return `${dbs} ${noun} created, but only ${attached} of ${total} sources attached. The databases are kept.`;
}

export interface MatchStats {
  matched: number;
  ambiguous: number;
  unmatched: number;
}

export interface SyncOutcome {
  role: StripeRole;
  status: 'ok' | 'error';
  created?: number;
  updated?: number;
  /** Customers only, and only when matching onto an existing database: how the run's customers were resolved. */
  match?: MatchStats;
  error?: string;
}

/** The match tally of one customers run as a sentence. Skipped customers are named, never folded into "synced". */
export function matchLine(m: MatchStats): string {
  const parts = [`${m.matched} matched`];
  if (m.ambiguous > 0) parts.push(`${m.ambiguous} skipped (more than one record with that email)`);
  if (m.unmatched > 0) parts.push(`${m.unmatched} skipped (no record with that email)`);
  return parts.join(' · ');
}

/** Reads `stats.match_existing` off a run, tolerating its absence (every run that is not a customers-onto-existing run). */
export function matchStatsOf(stats: Record<string, unknown> | null | undefined): MatchStats | undefined {
  const raw = stats?.['match_existing'] as Partial<MatchStats> | undefined;
  if (!raw || typeof raw.matched !== 'number') return undefined;
  return { matched: raw.matched, ambiguous: raw.ambiguous ?? 0, unmatched: raw.unmatched ?? 0 };
}

/** "Daily at 09:00 UTC" → "daily at 09:00 UTC": only the first letter drops, so UTC stays UTC. */
export function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * Notes from the API that the page words itself. One names an API parameter (display_currency): the form has the control, so the
 * note would point at nothing. The other says "Nothing has synced yet", which is false the moment Sync now has run, and reads as
 * "nothing happens until the schedule" when the scheduler in fact backfills a fresh source within about a minute; `syncNote` says
 * the right thing in each state instead.
 */
export function visibleNotes(notes: readonly string[]): string[] {
  return notes.filter((n) => !n.includes('display_currency') && !n.startsWith('Nothing has synced yet'));
}

/** The line about whether data has arrived: before any Sync now, the truth about the scheduler; after one, nothing (the rows say it). */
export function syncNote(synced: boolean): string | null {
  return synced ? null : 'The first sync starts within about a minute, and copies everything. After that each source runs on its schedule and copies only what changed. Sync now runs it straight away.';
}

export function syncSummary(outcomes: readonly SyncOutcome[]): string {
  const failed = outcomes.filter((o) => o.status === 'error').length;
  const created = outcomes.reduce((n, o) => n + (o.created ?? 0), 0);
  const updated = outcomes.reduce((n, o) => n + (o.updated ?? 0), 0);
  if (failed === 0) return `Synced ${outcomes.length} ${outcomes.length === 1 ? 'source' : 'sources'}: ${created} created, ${updated} updated.`;
  return `${outcomes.length - failed} of ${outcomes.length} sources synced (${created} created, ${updated} updated). ${failed} failed.`;
}

export function roleLabel(role: StripeRole): string {
  return STRIPE_OBJECTS.find((o) => o.role === role)?.label ?? role;
}
