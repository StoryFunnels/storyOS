/**
 * Ticket #1423 — who is offered Time off, once. Ievgen (2026-12-10) asked for a one-time popup to a workspace admin, because the
 * Settings switch alone is easy to miss. Every answer is stored as a dismissed hint on the server (lib/dismissed-hints.ts), so it
 * does not return after a reload or on another device. An admin alone (guests do not count) is not offered it: a team calendar for
 * one person is noise. Nothing unknown is guessed: hints or the member list still loading hides it.
 */

/** The stored hint id (per person per workspace, server-side). Changing it shows the offer again to every admin. */
export const TIME_OFF_OFFER_HINT = 'time-off-offer';

export function showTimeOffOffer(input: {
  role: string | undefined;
  timeOffOn: boolean;
  dismissed: string[] | undefined;
  /** GET /workspaces/{ws}/members: active memberships, the viewing admin among them. */
  members: ReadonlyArray<{ role: string }> | undefined;
}): boolean {
  const { role, timeOffOn, dismissed, members } = input;
  if (role !== 'admin' || timeOffOn) return false;
  if (!dismissed || dismissed.includes(TIME_OFF_OFFER_HINT)) return false;
  return members !== undefined && members.filter((m) => m.role === 'admin' || m.role === 'member').length >= 2;
}
