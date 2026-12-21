/**
 * Ticket #1470 — Stripe sends every amount as an integer in the currency's smallest unit ("minor units"). A US$12.50 charge is
 * `1250`; ¥1250 is `1250`; BD 12.500 is `12500`. Storing the raw integer would make a yen invoice 100× too small or a dollar one
 * 100× too large depending on which column you read, so every amount is converted here, once, to a real decimal in its own currency.
 *
 * The exponent table is Stripe's own (https://docs.stripe.com/currencies#zero-decimal and #three-decimal):
 *  - zero-decimal: the integer already IS the amount (JPY, KRW, VND, …);
 *  - three-decimal: divide by 1000 (BHD, JOD, KWD, OMR, TND);
 *  - everything else is two-decimal. That includes the four Stripe calls out as special cases — ISK, UGX, HUF and TWD: Stripe's API
 *    still counts them in hundredths even though the currency has no subunit in daily use, so they are two-decimal HERE too.
 *    Treating ISK as zero-decimal would be wrong by a factor of 100 against what Stripe sends.
 *
 * A currency this table has never heard of is read as two-decimal (the overwhelming default), never guessed at as something stranger.
 */
const ZERO_DECIMAL = new Set([
  'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'vnd', 'vuv', 'xaf', 'xof', 'xpf',
]);
const THREE_DECIMAL = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd']);

/** How many decimal places the currency's minor unit has in Stripe's API: 0, 2 or 3. */
export function currencyExponent(currency: string | null | undefined): 0 | 2 | 3 {
  const c = (currency ?? '').toLowerCase();
  if (ZERO_DECIMAL.has(c)) return 0;
  if (THREE_DECIMAL.has(c)) return 3;
  return 2;
}

/**
 * Minor units → a decimal number in the real currency. `null`/`undefined`/non-finite give `null` (a field Stripe did not send is
 * empty, never 0 — "a confident zero" is the wrong answer to "we don't know").
 */
export function fromMinorUnits(minor: unknown, currency: string | null | undefined): number | null {
  if (typeof minor !== 'number' || !Number.isFinite(minor)) return null;
  const exp = currencyExponent(currency);
  // toFixed() before Number() so 1999/100 is 19.99, not 19.990000000000002.
  return Number((minor / 10 ** exp).toFixed(exp));
}

/** The reverse, for formatting a price in a title ("49.00 USD"): a decimal rendered with its currency's own number of places. */
export function formatMoney(amount: number | null, currency: string | null | undefined): string {
  if (amount === null) return '';
  return `${amount.toFixed(currencyExponent(currency))} ${(currency ?? '').toUpperCase()}`.trim();
}

/** ISO currency code as shown in a column: upper case, or null. */
export function currencyCode(currency: unknown): string | null {
  return typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : null;
}
