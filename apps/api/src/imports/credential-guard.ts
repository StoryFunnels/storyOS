/**
 * Ticket #1503 — the rule "no tool or route accepts or returns a credential", as code that runs on every import request and response.
 *
 * A person connects a tool on the StoryOS screen; an AI that is helping them never sees or sends the key. Two halves:
 *  - REQUESTS: a body, or an `options` object inside one, that carries a credential-shaped field name or a credential-shaped value is
 *    refused (400) before anything is read. The refusal names the rule and never repeats what was sent.
 *  - RESPONSES: whatever an adapter hands back is scrubbed of credential-shaped fields and values before it leaves, so a source written
 *    later, or a provider's error that quotes a header, cannot become a leak. (A scrubbed field is dropped, not blanked: an empty value
 *    reads as "there is one, and it is empty".)
 */

/** Field NAMES that mean a credential. Deliberately broad: a false positive costs a renamed option, a false negative costs a key in a chat. */
const CREDENTIAL_KEY = /(api[_-]?key|apikey|access[_-]?key|private[_-]?key|token|secret|passw(or)?d|passwd|passphrase|credential|authorization|bearer|cookie|\bpat\b|\bpwd\b)/i;

/** VALUES that look like a credential whatever their field is called: the shapes of the keys the connectable tools issue. */
const CREDENTIAL_VALUE = [
  /\blin_(api|oauth)_[A-Za-z0-9]{10,}/, // Linear
  /\bmn_(pat|run)_[A-Za-z0-9_-]{8,}/, // StoryOS's own tokens
  /\bsk-[A-Za-z0-9_-]{16,}/, // API-key style
  /\bpat[A-Za-z0-9]{14}\.[a-f0-9]{32,}/, // Airtable personal access token
  /\bATTA[A-Za-z0-9]{20,}/, // Trello (Atlassian) API token
  /\b(?:secret|ntn)_[A-Za-z0-9]{20,}/, // Notion internal integration token (secret_<43 characters> or ntn_<~46 characters>)
  /\bpk_\d{4,}_[A-Za-z0-9]{16,}/, // ClickUp personal API token (pk_<user id>_<32 characters>)
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b[a-f0-9]{64}\b/, // a bare 64-hex secret (Trello user tokens, signing keys)
];

export const CREDENTIAL_REFUSAL =
  'No key, token or password goes through here, and none is returned. Connect the tool on its StoryOS settings page, then ask again. Nothing was read or written.';

export const looksLikeCredentialKey = (name: string): boolean => CREDENTIAL_KEY.test(name);
export const looksLikeCredentialValue = (value: string): boolean => CREDENTIAL_VALUE.some((re) => re.test(value));

/** Does this value (any depth) carry a credential-shaped field name or value? A boolean: what matched is never reported back. */
export function carriesCredential(value: unknown, depth = 0): boolean {
  if (depth > 8) return true; // a body nested this deep is not an import request
  if (typeof value === 'string') return looksLikeCredentialValue(value);
  if (Array.isArray(value)) return value.some((v) => carriesCredential(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(([k, v]) => looksLikeCredentialKey(k) || carriesCredential(v, depth + 1));
  }
  return false;
}

/** A copy of `value` without credential-shaped fields, and with credential-shaped string values replaced. Never mutates its input. */
export function scrubCredentials<T>(value: T, depth = 0): T {
  if (depth > 12) return undefined as T;
  if (typeof value === 'string') return (looksLikeCredentialValue(value) ? '[removed]' : value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubCredentials(v, depth + 1)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (looksLikeCredentialKey(k)) continue;
      out[k] = scrubCredentials(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
