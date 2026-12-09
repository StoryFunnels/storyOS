/**
 * Ticket #1407 — a person sent to sign in by an AI connector must come back to the Allow page, not to the workspace picker.
 *
 * The authorization server sends a signed-out person to `/login?client_id=…&redirect_uri=…&response_type=code&…` (the connector's own
 * request, NOT a `?next=`). Everything the login and sign-up pages did with `next` therefore missed it: the "Sign up" link dropped the
 * query, and after signing in or up the page went to `/`. The request the connector made is the only thing that can resume the
 * flow, so it is carried between the two pages as-is and, once there is a session, sent back to the authorize endpoint, which
 * checks the signed-in person and shows the Allow page.
 *
 * Only a request that actually looks like an authorize request is treated as one (`client_id`, `redirect_uri` and
 * `response_type=code` all present); anything else is left to the ordinary `next` handling.
 */

const REQUIRED = ['client_id', 'redirect_uri'] as const;

/** True when the query string is an OAuth authorize request, not an ordinary page's own parameters. */
export function isOauthRequest(search: string): boolean {
  const q = new URLSearchParams(search);
  return REQUIRED.every((k) => (q.get(k) ?? '') !== '') && q.get('response_type') === 'code';
}

/** The authorize endpoint for this request, or null when the page was not opened by a connector. `apiBase` is '' on a single origin. */
export function oauthResumeUrl(search: string, apiBase: string): string | null {
  if (!isOauthRequest(search)) return null;
  const q = new URLSearchParams(search);
  // The server forces `prompt=consent` itself; sending the page's copy back would only repeat it.
  q.delete('prompt');
  return `${apiBase}/api/v1/auth/mcp/authorize?${q.toString()}`;
}

/** The link between the login and sign-up pages: the connector's request rides along when there is one, else `next` as before. */
export function authSwitchHref(path: '/login' | '/signup', search: string, nextFallback: string): string {
  return isOauthRequest(search) ? `${path}?${search.replace(/^\?/, '')}` : nextFallback;
}
