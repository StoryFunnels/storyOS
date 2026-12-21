import { UnprocessableEntityException } from '@nestjs/common';
import { scrubStripeKeys } from '../../common/stripe-key-scrub';
import { defaultConnectionFetcher } from './types';
import type { ConnectionFetcher, ProviderDescriptor } from './types';

/**
 * Ticket #1470 — Stripe: a **restricted, read-only API key** (`rk_…`), Tier A (`api_key`).
 *
 * The user creates the key in their own Stripe dashboard (Developers → API keys → Create restricted key) and sets the resources
 * StoryOS reads to *Read*. That is a credential the user owns, so no StoryOS-owned OAuth app is involved and the provider is
 * `connectable` on hosted StoryOS Cloud and on a self-managed box alike, with no environment variable (docs/architecture/
 * integration-tiers.md). Stripe Connect OAuth is a different, much heavier product (a platform application) and is not built.
 *
 * ## Key policy (a decision, recorded here so a reviewer can overrule it in one place)
 *
 * ONLY restricted keys (`rk_test_…` / `rk_live_…`) are accepted. A secret key (`sk_…`) is refused with a sentence that says how to make
 * a restricted one. Why: this integration only ever READS, and a secret key can also refund, cancel and charge. Holding one would be
 * the wrong credential for the job, and "the key StoryOS stores can only read" is the whole safety story of the integration. A
 * publishable key (`pk_…`) cannot read account data at all. StoryOS cannot PROVE a restricted key is read-only (it would have to try a
 * write), so the docs tell the user to grant Read and nothing more, and the code below only ever issues GETs.
 *
 * ## Test vs live
 *
 * Both are accepted. The mode comes from the key's own prefix (`rk_test_` / `rk_live_`), which Stripe guarantees, and is recorded on
 * the connection as the scope `mode:test` / `mode:live` so a connection says which money it reads. Test-mode and live-mode data live
 * in two different Stripe worlds: connect one key per mode and give each its own set of databases (a name prefix in the guided setup).
 *
 * ## The key never leaves the seal, and never appears in text
 *
 * Stored sealed (secretbox) like every connection credential. Used only as the `Authorization` header of a GET. Every message built
 * from Stripe's response goes through `scrubStripeKeys` (Stripe quotes the key it rejected), so a failed run's error, an API response
 * and a log line cannot carry it (common/stripe-key-scrub.ts, and the pino hook in common/request-logging.ts as the second net).
 */
export interface StripeAuth {
  /** The restricted key, `rk_test_…` or `rk_live_…`. */
  api_key: string;
}

export type StripeMode = 'test' | 'live';

export const STRIPE_API_BASE = 'https://api.stripe.com/v1';

/**
 * Pinned for every call. An account's own default API version moves with whenever the account was created, so without a pin the
 * SAME key would return a different shape on different accounts (and tomorrow). 2024-06-20 is the last version before the `basil`
 * release moved a subscription's billing period onto its items and removed `charge`/`payment_intent` from the invoice; the mappers
 * in sources/providers/stripe.ts are written against this shape. Bump deliberately, with the mappers, in one place.
 */
export const STRIPE_API_VERSION = '2024-06-20';

const KEY_RE = /^rk_(test|live)_[A-Za-z0-9]{8,}$/;

/** Validate the pasted key and return it with its mode. Never echoes the pasted value. */
export function parseStripeKey(raw: unknown): { key: string; mode: StripeMode } {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key) {
    throw new UnprocessableEntityException('Stripe connection needs a restricted API key (it starts with rk_test_ or rk_live_)');
  }
  const m = KEY_RE.exec(key);
  if (m) return { key, mode: m[1] as StripeMode };
  if (/^sk_(test|live)_/.test(key)) {
    throw new UnprocessableEntityException(
      'That is a Stripe secret key (sk_…). StoryOS only reads your Stripe data, so it accepts a restricted key (rk_…) only — a secret key can also refund and charge. ' +
        'In the Stripe dashboard open Developers → API keys → Create restricted key, set the resources you want to sync to Read, and paste that key instead.',
    );
  }
  if (/^pk_(test|live)_/.test(key)) {
    throw new UnprocessableEntityException(
      'That is a Stripe publishable key (pk_…), which cannot read account data. Create a restricted key (rk_…) with Read access in the Stripe dashboard and paste that instead.',
    );
  }
  throw new UnprocessableEntityException(
    'That does not look like a Stripe restricted API key. It should start with rk_test_ (test mode) or rk_live_ (live mode).',
  );
}

// ── transport ───────────────────────────────────────────────────────────────

export type StripeErrorKind = 'auth' | 'permission' | 'not_found' | 'rate_limited' | 'server' | 'network' | 'bad_request';

/** A failed Stripe call. `message` is safe to show to a user and to log: it is fixed text plus a SCRUBBED excerpt of Stripe's own. */
export class StripeApiError extends Error {
  constructor(
    message: string,
    readonly kind: StripeErrorKind,
    readonly status: number | null,
    /** Stripe's own `error.code` (`resource_missing`, `api_key_expired`, …), when it sent one. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'StripeApiError';
  }

  /**
   * Ticket #1470 (product ruling): a 401 or 403 means a person has to fix the key, so the source engine puts the source into its
   * error status (read by duck type: the engine knows nothing about Stripe). Rate limits, 5xx and network errors do not: they retry.
   */
  get needsReconnect(): boolean {
    return this.kind === 'auth' || this.kind === 'permission';
  }
}

/** The plain sentence both a 401 and a 403 start with; the specific advice follows it. */
export const STRIPE_KEY_REJECTED = 'Stripe rejected the key: it was revoked or lacks read access.';

/**
 * Ticket #1475 — the plain sentence a key that cannot read its own account is refused with, on connect AND on Replace key. A key
 * that cannot name its account cannot be told apart from one belonging to another company, and two companies' payment data would end
 * up in one set of databases, so there is no "accepted, unchecked" path. Fixed text: it never carries anything Stripe said.
 */
export const STRIPE_ACCOUNT_READ_REQUIRED = 'Give this key Read access to Account in Stripe, so StoryOS can confirm which account it belongs to.';

/** Ticket #1472 — the one line a rejected key ends with: where the person goes to fix it without breaking the sources. */
export const STRIPE_REPLACE_KEY_HINT = 'Replace the key in Settings → Integrations.';

/** Mutable seam for tests: backoff must not make a unit test sleep for seconds. */
export const stripeRuntime: { sleep(ms: number): Promise<void>; maxAttempts: number } = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxAttempts: 5,
};

export type StripeQueryValue = string | number | boolean | string[] | Record<string, string | number> | undefined;
export type StripeQuery = Record<string, StripeQueryValue>;

/** Stripe's form-encoding of a query: arrays as `expand[]=a`, nested objects as `created[gte]=1`. */
export function stripeQueryString(query: StripeQuery): string {
  const parts: string[] = [];
  const add = (k: string, v: string | number | boolean) => parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) add(`${k}[]`, item);
    else if (typeof v === 'object') for (const [sub, sv] of Object.entries(v)) add(`${k}[${sub}]`, sv);
    else add(k, v);
  }
  return parts.join('&');
}

const RESOURCE_LABEL: Record<string, string> = {
  customers: 'Customers',
  products: 'Products',
  prices: 'Prices',
  subscriptions: 'Subscriptions',
  invoices: 'Invoices',
  charges: 'Charges',
  refunds: 'Refunds',
  events: 'Events',
  account: 'the account',
};

function resourceOf(path: string): string {
  const seg = path.replace(/^\/+/, '').split(/[/?]/)[0] ?? '';
  return RESOURCE_LABEL[seg] ?? seg;
}

function retryAfterMs(res: { headers?: { get(name: string): string | null } }): number | null {
  const raw = res.headers?.get('retry-after');
  const secs = raw === null || raw === undefined ? NaN : Number(raw);
  return Number.isFinite(secs) && secs >= 0 ? Math.min(secs, 30) * 1000 : null;
}

async function errorBody(res: { text: () => Promise<string> }): Promise<{ message: string; code: string | null }> {
  const raw = await res.text().catch(() => '');
  try {
    const e = (JSON.parse(raw) as { error?: { message?: unknown; code?: unknown } }).error;
    return {
      message: typeof e?.message === 'string' ? scrubStripeKeys(e.message).slice(0, 300) : '',
      code: typeof e?.code === 'string' ? e.code : null,
    };
  } catch {
    return { message: scrubStripeKeys(raw).slice(0, 200), code: null };
  }
}

/**
 * One GET against Stripe. Retries 429, 5xx and network errors with backoff (`Retry-After` when Stripe sends it, capped at 30 s) —
 * a GET is safe to repeat. A 401 / 403 / 404 / other 4xx is final and becomes a `StripeApiError` whose text says what to do.
 */
export async function stripeGet<T = Record<string, unknown>>(
  fetcher: ConnectionFetcher,
  apiKey: string,
  path: string,
  query: StripeQuery = {},
): Promise<T> {
  const qs = stripeQueryString(query);
  const url = `${STRIPE_API_BASE}${path}${qs ? `?${qs}` : ''}`;
  const headers = {
    authorization: `Bearer ${apiKey}`,
    'stripe-version': STRIPE_API_VERSION,
    accept: 'application/json',
  };
  let lastTransient: StripeApiError | null = null;
  for (let attempt = 1; attempt <= stripeRuntime.maxAttempts; attempt++) {
    let res: Awaited<ReturnType<ConnectionFetcher>>;
    try {
      res = await fetcher(url, { method: 'GET', headers });
    } catch (error) {
      lastTransient = new StripeApiError(
        `Could not reach Stripe: ${scrubStripeKeys(error instanceof Error ? error.message : String(error)).slice(0, 200)}`,
        'network',
        null,
      );
      if (attempt < stripeRuntime.maxAttempts) await stripeRuntime.sleep(Math.min(500 * 2 ** (attempt - 1), 8000));
      continue;
    }
    if (res.status >= 200 && res.status < 300) return (await res.json()) as T;

    const { message, code } = await errorBody(res);
    if (res.status === 429 || res.status >= 500) {
      lastTransient =
        res.status === 429
          ? new StripeApiError(
              'Stripe is rate limiting requests for this account. The sync stopped and will pick up again on its next run.',
              'rate_limited',
              429,
              code,
            )
          : new StripeApiError(`Stripe had a temporary problem (HTTP ${res.status}). The sync will try again on its next run.`, 'server', res.status, code);
      if (attempt < stripeRuntime.maxAttempts) await stripeRuntime.sleep(retryAfterMs(res) ?? Math.min(500 * 2 ** (attempt - 1), 8000));
      continue;
    }
    if (res.status === 401) {
      throw new StripeApiError(
        `${STRIPE_KEY_REJECTED} Create a new restricted key in the Stripe dashboard (Developers → API keys). ${STRIPE_REPLACE_KEY_HINT}`,
        'auth',
        401,
        code,
      );
    }
    if (res.status === 403) {
      throw new StripeApiError(
        `${STRIPE_KEY_REJECTED} This Stripe key is not allowed to read ${resourceOf(path)}. In the Stripe dashboard edit the restricted key and set ${resourceOf(path)} to Read.` +
          (message ? ` (Stripe said: ${message})` : '') +
          ` If you made a new key instead: ${STRIPE_REPLACE_KEY_HINT}`,
        'permission',
        403,
        code,
      );
    }
    if (res.status === 404) {
      throw new StripeApiError(`Stripe has no such object${message ? ` (${message})` : ''}`, 'not_found', 404, code ?? 'resource_missing');
    }
    throw new StripeApiError(`Stripe rejected the request (HTTP ${res.status})${message ? `: ${message}` : ''}`, 'bad_request', res.status, code);
  }
  throw lastTransient ?? new StripeApiError('Stripe could not be reached', 'network', null);
}

// ── the connection ──────────────────────────────────────────────────────────

interface StripeAccountInfo {
  mode: StripeMode;
  /** The account's id (`acct_…`). An id, not a secret; kept on the connection to tell one account from another. Always present (ticket #1475). */
  id: string;
  /** The account's display name, when Stripe sent one. */
  name: string | null;
}

/**
 * healthCheck and resolveScopes are two calls on the descriptor but must cost ONE read: the account read healthCheck makes is kept
 * here (keyed by the auth object both are handed) for resolveScopes to turn into the account name. WeakMap, so nothing outlives the
 * request, and it is only a cache: resolveScopes reads again if it is ever called on its own.
 */
const inspected = new WeakMap<object, StripeAccountInfo>();

function accountDisplayName(account: Record<string, unknown>): string | null {
  const profile = (account['business_profile'] ?? {}) as { name?: unknown };
  const dashboard = ((account['settings'] ?? {}) as { dashboard?: { display_name?: unknown } }).dashboard ?? {};
  const company = (account['company'] ?? {}) as { name?: unknown };
  for (const candidate of [profile.name, dashboard.display_name, company.name, account['email']]) {
    if (typeof candidate === 'string' && candidate.trim()) return scrubStripeKeys(candidate.trim()).slice(0, 100);
  }
  return null;
}

async function inspectKey(auth: unknown, fetcher: ConnectionFetcher): Promise<StripeAccountInfo> {
  const { key, mode } = parseStripeKey((auth as Partial<StripeAuth> | null | undefined)?.api_key);
  let account: Record<string, unknown>;
  try {
    account = await stripeGet(fetcher, key, '/account');
  } catch (error) {
    // Ticket #1475: a restricted key that may not read the account object is REFUSED, not worked around. (Ticket #1470 used to fall
    // back to a list read and go without an account id; that is how a key from another company could later be adopted.)
    if (error instanceof StripeApiError && error.kind === 'permission') {
      throw new StripeApiError(STRIPE_ACCOUNT_READ_REQUIRED, 'permission', error.status, error.code);
    }
    throw error;
  }
  const id = typeof account['id'] === 'string' && /^acct_[A-Za-z0-9]+$/.test(account['id']) ? account['id'] : null;
  if (!id) {
    throw new StripeApiError('Stripe did not say which account this key belongs to, so StoryOS cannot confirm it.', 'bad_request', null);
  }
  return { mode, id, name: accountDisplayName(account) };
}

function asUnprocessable(error: unknown): never {
  if (error instanceof StripeApiError) throw new UnprocessableEntityException(error.message);
  throw error;
}

interface StripeIdentity {
  mode: string | null;
  id: string | null;
  name: string | null;
}

function identityOf(scopes: string[]): StripeIdentity {
  const pick = (prefix: string) => scopes.find((s) => s.startsWith(prefix))?.slice(prefix.length) ?? null;
  return { mode: pick('mode:'), id: pick('account_id:'), name: pick('account:') };
}

/**
 * Ticket #1472, tightened by ticket #1475 — may THIS key replace the one the connection holds? The connection's sources have already
 * written one Stripe account's customers, invoices and payments into the workspace: a key from a different account would carry on
 * filling the same databases with somebody else's money, with nothing failing. So a replacement must be the same account AND the same
 * mode (test and live are two different Stripe worlds under one account id).
 *
 * There is NO fail-open path: "could not tell" is a refusal, never "same account", and a Stripe replacement is never reported as
 * unchecked (`checked` is always true when `ok`). Connect now refuses a key that cannot read its account, so every key that reaches
 * here has an id; the only connection that cannot be compared is an old one (a rig, made before the id was recorded) that has neither
 * an id nor a name. It is refused until a sync run records the id (see `needsIdentity`), and the person is pointed at Account read.
 *
 * Compared on the non-secret scopes: the account id when the connection has one (the strong check); otherwise the account NAME of a
 * connection made before the id was recorded (the id is adopted from the new key on success).
 */
export function compareStripeIdentity(existing: string[], next: string[]): { ok: true; checked: boolean } | { ok: false; message: string } {
  const a = identityOf(existing);
  const b = identityOf(next);
  if (a.mode && b.mode && a.mode !== b.mode) {
    return {
      ok: false,
      message: `That is a ${b.mode}-mode key, but this connection reads ${a.mode}-mode data. Test and live mode are separate Stripe worlds: connect the other one as its own connection and keep this one for ${a.mode} mode.`,
    };
  }
  if (!b.id) return { ok: false, message: STRIPE_ACCOUNT_READ_REQUIRED };
  if (!a.id && !a.name) {
    return {
      ok: false,
      message: `StoryOS does not know yet which Stripe account this connection belongs to, because its current key cannot read the account. ${STRIPE_ACCOUNT_READ_REQUIRED} The next sync records the account; then replace the key.`,
    };
  }
  // A legacy connection has only the account name. Names are not unique, which is why the id is adopted the moment this succeeds.
  const same = a.id ? a.id === b.id : a.name === b.name;
  if (same) return { ok: true, checked: true };
  const from = a.name ? ` (“${a.name}”)` : '';
  const to = b.name ? ` (“${b.name}”)` : '';
  return {
    ok: false,
    message: `That key belongs to a different Stripe account${to} than this connection${from}. Replace it with a key from the same account, or connect the other account as a new connection.`,
  };
}

export const stripeProvider: ProviderDescriptor = {
  id: 'stripe',
  label: 'Stripe',
  authKind: 'api_key',
  tier: 'api_key',
  async healthCheck(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<void> {
    try {
      const info = await inspectKey(auth, fetcher);
      if (auth && typeof auth === 'object') inspected.set(auth, info);
    } catch (error) {
      asUnprocessable(error);
    }
  },
  /**
   * The non-secret facts about the connection, surfaced where the Connections page already reads them (`scopes`, never a secret):
   * `mode:test` / `mode:live` and `account:<Stripe account name>`. The account name is what the user checks to see they pasted the key
   * of the account they meant.
   */
  async resolveScopes(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<string[]> {
    let info = auth && typeof auth === 'object' ? inspected.get(auth) : undefined;
    if (!info) {
      try {
        info = await inspectKey(auth, fetcher);
      } catch (error) {
        asUnprocessable(error);
      }
    }
    return [`mode:${info!.mode}`, ...(info!.name ? [`account:${info!.name}`] : []), `account_id:${info!.id}`];
  },
  // Ticket #1472 — Replace key. Only the key itself is replaceable; the mode and account are READ from the new key and compared.
  keyFields: ['api_key'],
  compareIdentity: compareStripeIdentity,
  // Ticket #1475: an old connection without an account id gets it from its first sync run that can read the account.
  needsIdentity: (scopes: string[]) => !scopes.some((s) => s.startsWith('account_id:')),
};
