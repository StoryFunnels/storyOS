/**
 * Ticket #1279 (follow-up) — every query an inbox change has to refresh, in one place.
 *
 * The Inbox page and the Inbox slide-over are two views of the same notifications. The page reads `['inbox', ws, …]`,
 * the panel `['notifications', ws, …]`, and the rail badge `['unread', ws]`. The panel used to refresh only the last two, so
 * with the panel open over /inbox its "Mark all read" left the page's unread dots showing while the badge and the API said 0.
 * Both surfaces now invalidate this list, so a key added for one cannot be forgotten by the other.
 */
export function inboxQueryKeys(ws: string): ReadonlyArray<readonly ['inbox' | 'notifications' | 'unread', string]> {
  return [
    ['inbox', ws],
    ['notifications', ws],
    ['unread', ws],
  ];
}
