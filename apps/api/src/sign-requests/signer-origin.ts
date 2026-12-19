import { isIP } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

/**
 * Ticket #1467 - whose address and device does the signer audit trail record?
 *
 * The signer page's first load is server-side: the web server calls the API, so `request.ip` is the web server's address and
 * `user-agent` is the web server's HTTP client. The web server therefore forwards the signer's own values in two headers. Those
 * headers are plain text anyone can send, so they are honoured ONLY when the same request also proves it came from the web server:
 * it carries `x-web-forward-secret` equal to the `WEB_FORWARD_SECRET` both processes are configured with. Without the secret (the
 * variable unset, the header absent or wrong) the headers are ignored and the connection's own values are recorded, exactly as
 * before. A garbage value in a trusted request falls back to the connection's value too: it never fails the signer's call.
 */
export const SIGNER_IP_HEADER = 'x-signer-ip';
export const SIGNER_UA_HEADER = 'x-signer-user-agent';
export const WEB_SECRET_HEADER = 'x-web-forward-secret';
export const UA_MAX = 300;

export interface SignerOrigin {
  ip: string | null;
  userAgent: string | null;
}

const single = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

function secretMatches(given: string | undefined, secret: string | undefined): boolean {
  if (!secret || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A bare IPv4/IPv6 address (no port, no list, no brackets), else null. */
export function cleanIp(raw: string | undefined): string | null {
  const v = raw?.trim();
  if (!v || v.length > 45 || isIP(v) === 0) return null;
  return v;
}

/** Printable text only, capped; empty or control-character-laden values are dropped. */
export function cleanUserAgent(raw: string | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) return null;
  return v.slice(0, UA_MAX);
}

export function signerOrigin(req: Pick<FastifyRequest, 'ip' | 'headers'>, webSecret: string | undefined): SignerOrigin {
  const own: SignerOrigin = { ip: req.ip ?? null, userAgent: single(req.headers['user-agent']) ?? null };
  if (!secretMatches(single(req.headers[WEB_SECRET_HEADER]), webSecret)) return own;
  return {
    ip: cleanIp(single(req.headers[SIGNER_IP_HEADER])) ?? own.ip,
    userAgent: cleanUserAgent(single(req.headers[SIGNER_UA_HEADER])) ?? own.userAgent,
  };
}
