import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';

/**
 * Ticket #1503 — a preview, as an id a person's AI can hand back to `start`.
 *
 * The id is a SIGNED, self-describing token rather than a row: it says which workspace, which person, which source, which selection and
 * what total the preview showed, until when it is good, and the signature is the server's (BETTER_AUTH_SECRET, domain-separated, like
 * portal-recipient-token.ts). So "a valid, unexpired preview of the SAME caller and workspace" is checked by arithmetic, needs no table
 * and no migration, and cannot be forged, extended or moved to another person.
 *
 * What a signed id cannot do is be USED ONCE: a second start with the same id inside its life is allowed. That is safe for the sources
 * that exist because a run is locked per workspace (a second start while one runs is a 409) and idempotent by the source's own id (a
 * re-run updates, never duplicates). A source for which that is not true must say so in its `start`.
 */
export const PREVIEW_TTL_MS = 30 * 60_000;
const PREFIX = 'imp1';

export interface PreviewClaims {
  ws: string;
  uid: string;
  src: string;
  items: string[];
  opts: Record<string, string | number | boolean>;
  total: number | null;
  people: string[];
  /** Expiry, ms since the epoch. */
  exp: number;
}

const sign = (payload: string): string => createHmac('sha256', env().BETTER_AUTH_SECRET).update(`storyos-import-preview-v1.${payload}`).digest('base64url');

export function signPreview(claims: PreviewClaims): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${PREFIX}.${payload}.${sign(payload)}`;
}

export type PreviewCheck =
  | { ok: true; claims: PreviewClaims }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' | 'wrong_workspace' | 'wrong_person' | 'wrong_source' };

/** `now` is injectable so a test proves expiry without waiting half an hour. */
export function checkPreview(id: string, expect: { ws: string; uid: string; src?: string }, now = Date.now()): PreviewCheck {
  const parts = id.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) return { ok: false, reason: 'malformed' };
  const want = Buffer.from(sign(parts[1]));
  const got = Buffer.from(parts[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: 'bad_signature' };
  let claims: PreviewClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as PreviewClaims;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof claims.exp !== 'number' || typeof claims.ws !== 'string' || typeof claims.uid !== 'string' || typeof claims.src !== 'string') return { ok: false, reason: 'malformed' };
  if (claims.exp <= now) return { ok: false, reason: 'expired' };
  if (claims.ws !== expect.ws) return { ok: false, reason: 'wrong_workspace' };
  if (claims.uid !== expect.uid) return { ok: false, reason: 'wrong_person' };
  if (expect.src !== undefined && claims.src !== expect.src) return { ok: false, reason: 'wrong_source' };
  return { ok: true, claims };
}
