/**
 * #1078 — what a request log line may say about the URL.
 *
 * The request URL carries credentials on several routes: the password-reset
 * token (`/auth/reset-password/<token>`), the email-verification JWT
 * (`/auth/verify-email?token=`), a signed download's `sig`, an OAuth `code`,
 * and the public share/form/skill token that IS the access check for
 * `/public/(views|forms|skills)/<token>`. pino-http wrote `req.url` (and the
 * parsed `query`) verbatim at info level, so every one of those landed in the
 * log — the same leak the header redaction below closed for `authorization` and
 * `cookie`.
 *
 * Query VALUES are dropped wholesale, names are kept: a list of secret
 * parameter names would be one more denylist that is only as current as the
 * last person who remembered it (see redact-secrets.ts), while the names alone
 * still answer "which call was this?".
 */
import { scrubStripeKeysDeep } from './stripe-key-scrub';

const REDACTED = '[redacted]';

/** Path segments that are themselves a credential: the segment right after each prefix. */
const TOKEN_SEGMENT = /(\/(?:public\/(?:views|forms|skills|time-off-feed)|auth\/reset-password)\/)[^/?#]+/g;

export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  const path = (q === -1 ? url : url.slice(0, q)).replace(TOKEN_SEGMENT, `$1${REDACTED}`);
  if (q === -1) return path;
  const names = url
    .slice(q + 1)
    .split('&')
    .filter((pair) => pair.length > 0)
    .map((pair) => `${pair.split('=')[0]}=${REDACTED}`);
  return names.length > 0 ? `${path}?${names.join('&')}` : path;
}

interface SerializedReq {
  url?: string;
  query?: unknown;
  params?: unknown;
  headers?: unknown;
  [key: string]: unknown;
}

function redactValues(obj: unknown): unknown {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.fromEntries(Object.keys(obj).map((k) => [k, REDACTED]));
}

/**
 * A header whose NAME says it carries a credential. pino `redact.paths` cannot wildcard a key name, so the explicit paths below
 * only cover headers somebody remembered; this catches the next one (ticket #1467: `x-web-forward-secret` and `x-sign-session`
 * were logged verbatim because they were added after the path list was written). `signature` and `hmac` are included because the
 * webhook receivers read `x-hub-signature-256`, `x-slack-signature`, `stripe-signature`, `x-shopify-hmac-sha256` and the like,
 * which are replayable within their timestamp window. Names such as user-agent, x-signer-ip, x-forwarded-for stay visible.
 */
const SENSITIVE_HEADER_NAME = /secret|token|session|authorization|cookie|key|signature|hmac/i;

function redactHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object') return headers;
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER_NAME.test(k) ? REDACTED : v]),
  );
}

/** pino-http `serializers.res`: response headers (set-cookie, any token a handler echoes) go through the same name rule. */
export function redactResponseSerializer(res: { headers?: unknown; [key: string]: unknown }): typeof res {
  if (res.headers) res.headers = redactHeaders(res.headers);
  return res;
}

/** pino-http `serializers.req`: receives pino's standard serialized request. */
export function redactRequestSerializer(req: SerializedReq): SerializedReq {
  if (req.headers) req.headers = redactHeaders(req.headers);
  if (typeof req.url === 'string') req.url = redactUrl(req.url);
  if (req.query) req.query = redactValues(req.query);
  if (req.params && typeof req.params === 'object' && 'token' in req.params) {
    req.params = { ...(req.params as object), token: REDACTED };
  }
  return req;
}

/**
 * Ticket #1470 — pino `hooks.logMethod`: every argument of every log call (a Nest `Logger.warn(...)`, a request line, an error) is
 * scrubbed of Stripe key-shaped tokens before it is serialized. Stripe's own error text quotes the key it rejected, and a failed sync
 * is logged with `String(error)`; the message is also scrubbed where it is built, so this is the second net, not the only one.
 */
function scrubLogArgs(this: unknown, args: unknown[], method: (...a: unknown[]) => void): void {
  method.apply(this, args.map((a) => scrubStripeKeysDeep(a)));
}

/** The pino-http options app.module.ts spreads into LoggerModule — exported so a test drives the real config. */
export const requestLogRedaction = {
  hooks: { logMethod: scrubLogArgs },
  /**
   * pino's default `req` serializer logs `headers` verbatim, so every single
   * request was writing its `authorization: Bearer mn_pat_…` and its session
   * cookie into the log at info level. A secret in a log file is the same
   * leak as a secret in a response — logs get shipped, tailed and retained
   * far more casually than an API payload.
   *
   * `censor` (not `remove`) so "was a token even sent?" stays answerable
   * while debugging auth.
   */
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'req.headers["x-hub-signature-256"]',
      'req.headers["x-web-forward-secret"]',
      'req.headers["x-sign-session"]',
      'res.headers["set-cookie"]',
    ],
    censor: REDACTED,
  },
  serializers: { req: redactRequestSerializer, res: redactResponseSerializer },
};
