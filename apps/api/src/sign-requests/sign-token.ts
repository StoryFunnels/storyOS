import { createHmac, hkdfSync, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';
import { SIGN_CODE_LENGTH } from '@storyos/schemas';

/**
 * Ticket #1439 - the signer's bearer credentials, in the exact shape of `portal/portal-recipient-token.ts` (the machinery the ticket
 * says to reuse): a signed value that is a pure function of (signer id, token version, the server-wide secret), nothing stored,
 * compared in constant time, instantly invalidated by bumping the version on the row.
 *
 * THREE credentials, three HMAC domains, so none can be presented as another or as a portal token:
 *   link     `signer.version.hmac`            in the emailed URL. Opens the page; signs NOTHING by itself.
 *   code     six digits, stored only as an HMAC (never the digits) and good for ten minutes. Proves the inbox.
 *   session  `signer.version.expiry.hmac`     handed out when the code is right; carried in `x-sign-session`. Signing needs it.
 * A forwarded link has the first and not the other two, which is the whole point.
 */
/** HKDF-derived with its own purpose label, so what this key signs can never be replayed as anything else the server secret signs (a portal link, a feed, a session). */
let cachedKey: { secret: string; key: Buffer } | undefined;
function key(): Buffer {
  const secret = env().BETTER_AUTH_SECRET;
  if (!cachedKey || cachedKey.secret !== secret) cachedKey = { secret, key: Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'sign-requests', 32)) };
  return cachedKey.key;
}
const mac = (raw: string) => createHmac('sha256', key()).update(raw).digest();

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

/* ---- link ----
 * `base64url(signer id (16 bytes) | version (4 bytes)) . base64url(HMAC)`: 71 characters, because Fastify refuses a path parameter over
 * 100 and a longer link would 404 for everyone (the same limit ticket #1435's feed token is built around). */
export function mintSignerToken(signerId: string, tokenVersion: number): string {
  const v = Buffer.alloc(4);
  v.writeUInt32BE(tokenVersion);
  const payload = Buffer.concat([Buffer.from(signerId.replace(/-/g, ''), 'hex'), v]).toString('base64url');
  return `${payload}.${mac(`sign-signer:${signerId}:${tokenVersion}`).toString('base64url')}`;
}

export interface ParsedSignerToken {
  signerId: string;
  tokenVersion: number;
}

/** Shape and signature only; the row's CURRENT version and the request's state are checked against the database afterwards. */
export function parseSignerToken(token: string): ParsedSignerToken | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts as [string, string];
  if (!B64URL_RE.test(payload) || !B64URL_RE.test(signature)) return null;
  const bytes = Buffer.from(payload, 'base64url');
  if (bytes.length !== 20) return null;
  const hex = bytes.subarray(0, 16).toString('hex');
  const signerId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const tokenVersion = bytes.readUInt32BE(16);
  if (!UUID_RE.test(signerId) || tokenVersion < 1) return null;
  return safeEqual(mac(`sign-signer:${signerId}:${tokenVersion}`), Buffer.from(signature, 'base64url')) ? { signerId, tokenVersion } : null;
}

/* ---- code ---- */
export function newSignCode(): string {
  return String(randomInt(0, 10 ** SIGN_CODE_LENGTH)).padStart(SIGN_CODE_LENGTH, '0');
}

/** Bound to the signer, so one signer's stored hash cannot be replayed on another's row. */
export function hashSignCode(signerId: string, code: string): string {
  return mac(`sign-code:${signerId}:${code}`).toString('hex');
}

export function codeMatches(signerId: string, code: string, storedHash: string): boolean {
  return safeEqual(Buffer.from(hashSignCode(signerId, code), 'hex'), Buffer.from(storedHash, 'hex'));
}

/* ---- session ---- */
export function mintSignerSession(signerId: string, tokenVersion: number, expiresAtMs: number): string {
  return `${signerId}.${tokenVersion}.${expiresAtMs}.${mac(`sign-session:${signerId}:${tokenVersion}:${expiresAtMs}`).toString('base64url')}`;
}

/** The signer and version a session was minted for, if it is well signed and not past its expiry; null otherwise. */
export function parseSignerSession(session: string, nowMs: number): ParsedSignerToken | null {
  const parts = session.split('.');
  if (parts.length !== 4) return null;
  const [signerId, versionRaw, expRaw, signature] = parts as [string, string, string, string];
  const tokenVersion = Number(versionRaw);
  const exp = Number(expRaw);
  if (!Number.isInteger(tokenVersion) || tokenVersion < 1 || !Number.isInteger(exp) || !signature) return null;
  if (!B64URL_RE.test(signature) || !UUID_RE.test(signerId)) return null;
  if (!safeEqual(mac(`sign-session:${signerId}:${tokenVersion}:${exp}`), Buffer.from(signature, 'base64url'))) return null;
  if (exp <= nowMs) return null;
  return { signerId, tokenVersion };
}
