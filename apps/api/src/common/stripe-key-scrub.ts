/**
 * Ticket #1470 — a Stripe API key must never be printed, stored in plain text or echoed in a response.
 *
 * The key is sealed at rest like every other connection credential (secretbox), travels only in the `Authorization` header of the
 * outbound call, and is read back out of the seal in memory right before use. The places it could still leak are the TEXT around it:
 *
 *  - Stripe's own error messages quote the key it rejected (`Invalid API Key provided: rk_test_********1234`, or the
 *    `The provided key 'rk_test_***' does not have the required permissions` sentence). Those are shown to the user as the reason a
 *    run failed, and they are logged.
 *  - Anything that does `String(error)` of a request that carried the key.
 *
 * So the rule is applied where text is BUILT (stripeErrorMessage) and again where text is WRITTEN (the pino hook in
 * request-logging.ts, which covers every Nest `Logger` call and every request log line). Either alone would be one more
 * "somebody has to remember" list.
 *
 * Matches the prefix families Stripe issues for secret material: secret (`sk_`), restricted (`rk_`) and publishable (`pk_`) keys in
 * test and live, and webhook signing secrets (`whsec_`). The body class includes `*` because Stripe masks the middle of a key it
 * echoes back.
 */
const STRIPE_SECRET = /\b(?:(?:sk|rk|pk)_(?:test|live)_|whsec_)[A-Za-z0-9*_]+/g;

export const STRIPE_KEY_REDACTED = '[redacted stripe key]';

/** Replace every Stripe key-shaped token in `text`. Non-strings pass through untouched. */
export function scrubStripeKeys<T>(text: T): T {
  if (typeof text !== 'string') return text;
  return text.replace(STRIPE_SECRET, STRIPE_KEY_REDACTED) as unknown as T;
}

/** True when `value` looks like a Stripe key of ANY kind (used by the connection's own validation and by tests). */
export function looksLikeStripeKey(value: string): boolean {
  return /^(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+$/.test(value.trim());
}

const MAX_DEPTH = 5;

/**
 * Deep-scrub an arbitrary log argument. Returns a COPY (the caller's object is never mutated: a request body that is also being
 * processed must not change under it). An `Error` becomes a new Error with the scrubbed message and stack, keeping its name; its
 * own enumerable extras are carried over.
 */
export function scrubStripeKeysDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubStripeKeys(value);
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH) return value;
  if (value instanceof Error) {
    const copy = new Error(scrubStripeKeys(value.message));
    copy.name = value.name;
    copy.stack = scrubStripeKeys(value.stack ?? '');
    for (const [k, v] of Object.entries(value)) (copy as unknown as Record<string, unknown>)[k] = scrubStripeKeysDeep(v, depth + 1);
    return copy;
  }
  if (Array.isArray(value)) return value.map((v) => scrubStripeKeysDeep(v, depth + 1));
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value; // a Buffer, a Date, a class instance: not a bag of strings
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubStripeKeysDeep(v, depth + 1)]));
}
