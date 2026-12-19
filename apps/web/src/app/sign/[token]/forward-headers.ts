/**
 * Ticket #1467 — the signer page's first read happens on the web server, so the API would log THIS server as the person who opened
 * the link. The audit trail is the signature's evidence, so the browser's own address and user agent travel with that one call.
 * The API honours them only from the web server (its side of ticket #1467); a browser calling the API directly cannot use them.
 */
export const FORWARD_IP_HEADER = 'x-signer-ip';
export const FORWARD_UA_HEADER = 'x-signer-user-agent';

/** The first hop of x-forwarded-for is the client; x-real-ip is the fallback. Absent in, absent out: never an empty header. */
export function signerForwardHeaders(incoming: { get(name: string): string | null }): Record<string, string> {
  const ip = incoming.get('x-forwarded-for')?.split(',')[0]?.trim() || incoming.get('x-real-ip')?.trim() || '';
  const ua = incoming.get('user-agent')?.trim() || '';
  return { ...(ip ? { [FORWARD_IP_HEADER]: ip } : {}), ...(ua ? { [FORWARD_UA_HEADER]: ua.slice(0, 400) } : {}) };
}
