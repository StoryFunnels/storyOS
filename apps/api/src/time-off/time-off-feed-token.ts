import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';

/**
 * Ticket #1435 - the private calendar feed's credential: a capability URL, signed and never stored.
 *
 * The key is DERIVED from `BETTER_AUTH_SECRET` with HKDF and the purpose label `time-off-feed`, so this signature can never be mistaken
 * for (or replayed as) any other thing that secret signs (a portal recipient's link, a signed download, a session). No secret is stored
 * per person: the credential is a pure function of (workspace, person, MEMBERSHIP, version) and the one server secret, so it can be shown
 * again on every read.
 *
 * What is signed is `workspace | person | membership | version`. The membership id IS in the URL and the server reads the row it names, so a person who left and came back (a new membership row) does not get an old URL back even if their stored version was erased with
 * them. The version is the person's own, kept in `user_preferences.preferences.timeOffFeed.<workspace>`: rotating bumps it, and the old URL
 * stops verifying the instant the new version commits.
 *
 * URL shape: `<base64url(membership id, 16 bytes | version, 4 bytes)>.<base64url signature>`, with `.ics` after it for the calendar apps that look
 * at the suffix. The membership id names the workspace and the person; it is kept this short on purpose: Fastify refuses a path parameter
 * over 100 characters (`maxParamLength`), and a longer token would 404 for everyone.
 */
const PURPOSE = 'time-off-feed';

function feedKey(): Buffer {
  return Buffer.from(hkdfSync('sha256', env().BETTER_AUTH_SECRET, Buffer.alloc(0), PURPOSE, 32));
}

function sign(workspaceId: string, userId: string, membershipId: string, version: number): Buffer {
  return createHmac('sha256', feedKey()).update(`${workspaceId}|${userId}|${membershipId}|${version}`).digest();
}

export function mintFeedToken(workspaceId: string, userId: string, membershipId: string, version: number): string {
  const v = Buffer.alloc(4);
  v.writeUInt32BE(version);
  const payload = Buffer.concat([Buffer.from(membershipId.replace(/-/g, ''), 'hex'), v]).toString('base64url');
  return `${payload}.${sign(workspaceId, userId, membershipId, version).toString('base64url')}`;
}

export interface ParsedFeedToken {
  membershipId: string;
  version: number;
  signature: Buffer;
}

/** Shape only: whether the signature is right needs the membership row the token names, so `verifyFeedSignature` is separate. */
export function parseFeedToken(raw: string): ParsedFeedToken | null {
  const token = raw.endsWith('.ics') ? raw.slice(0, -4) : raw;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts as [string, string];
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(sig)) return null;
  const bytes = Buffer.from(payload, 'base64url');
  const signature = Buffer.from(sig, 'base64url');
  if (bytes.length !== 20 || signature.length !== 32) return null;
  // ONE spelling per token: the last character of each part carries 2 spare bits that Node ignores when decoding (27 characters hold 162 bits
  // for 160, 43 hold 258 for 256), so two different strings decode to the same bytes. A capability URL has a single canonical form.
  if (bytes.toString('base64url') !== payload || signature.toString('base64url') !== sig) return null;
  const hex = bytes.subarray(0, 16).toString('hex');
  const version = bytes.readUInt32BE(16);
  if (version < 1) return null;
  return { membershipId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`, version, signature };
}

/** Constant-time: equal-length buffers through `timingSafeEqual` (the length is fixed by the parse above, so it is never a throw). */
export function verifyFeedSignature(parsed: ParsedFeedToken, workspaceId: string, userId: string): boolean {
  const expected = sign(workspaceId, userId, parsed.membershipId, parsed.version);
  return parsed.signature.length === expected.length && timingSafeEqual(parsed.signature, expected);
}
