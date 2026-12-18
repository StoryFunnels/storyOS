import { createHash } from 'node:crypto';

/**
 * Ticket #1439 - what a sign request asks people to sign, as bytes that can be hashed.
 *
 * Kind `record`: the record's title and its description blocks, as ONE JSON string. That string is stored on the request and its
 * SHA-256 is `terms_hash`. The signer reads the stored string, never the live record, and the live record is re-serialised the same
 * way and compared on every look: a difference voids the request. So the hash proves what was signed, and the comparison proves it
 * is still what the record says.
 *
 * Key order inside `blocks` is whatever Postgres gives jsonb, which is stable for equal data; the two serialisations always come from
 * the same source (the `documents` row), never from a client.
 */
export function serializeRecordTerms(title: string, blocks: unknown): string {
  return JSON.stringify({ title, blocks: blocks ?? [] });
}

export const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export function parseRecordTerms(snapshot: string): { title: string; blocks: unknown } {
  const parsed = JSON.parse(snapshot) as { title?: unknown; blocks?: unknown };
  return { title: typeof parsed.title === 'string' ? parsed.title : '', blocks: parsed.blocks ?? [] };
}

/** `a@b.co` -> `a***@b.co`, enough to recognise the inbox without handing the address to whoever holds the link. */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(2, Math.min(6, local.length - 1)))}@${domain}`;
}

/** The key a text field is answered under: the one given, else made from its label. One function, used by the sign body, the sealed PDF and the sender view. */
export function textFieldKey(f: { key?: string | undefined; label: string }): string {
  return f.key ?? (f.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^([^a-z])/, 'f_$1').slice(0, 30) || 'field');
}
