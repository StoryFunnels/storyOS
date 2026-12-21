/**
 * Ticket #1467 — the signer page's first read happens on the web server, so the API would log THIS server as the person who opened
 * the link. The audit trail is the signature's evidence, so the browser's own address and user agent travel with that one call.
 * The API honours them only when X-Web-Forward-Secret matches its own WEB_FORWARD_SECRET, so a browser calling the API directly cannot
 * forge them. The secret is SERVER-ONLY: it is read here, on the server, and must never reach a client component or a NEXT_PUBLIC_ var.
 * Only this server-side call can carry it; the browser's own later calls reach the API directly, where the connection IS the signer.
 * Unset or shorter than 16 characters: nothing is forwarded, and the API records the connection's own values.
 */
export const FORWARD_IP_HEADER = 'x-signer-ip';
export const FORWARD_UA_HEADER = 'x-signer-user-agent';
export const FORWARD_SECRET_HEADER = 'x-web-forward-secret';
const MIN_SECRET = 16;

/** The LAST hop of x-forwarded-for: the one our own edge proxy appended, the address it actually saw. Earlier entries are whatever the
 *  client typed, so the first hop (the "client" by convention) is exactly the one NOT to trust. x-real-ip is the fallback. Absent in,
 *  absent out: never an empty header. */
export function signerForwardHeaders(incoming: { get(name: string): string | null }, secret: string | undefined = process.env['WEB_FORWARD_SECRET']): Record<string, string> {
  if (!secret || secret.length < MIN_SECRET) return {};
  const ip = incoming.get('x-forwarded-for')?.split(',').at(-1)?.trim() || incoming.get('x-real-ip')?.trim() || '';
  const ua = incoming.get('user-agent')?.trim() || '';
  return { [FORWARD_SECRET_HEADER]: secret, ...(ip ? { [FORWARD_IP_HEADER]: ip } : {}), ...(ua ? { [FORWARD_UA_HEADER]: ua.slice(0, 400) } : {}) };
}
