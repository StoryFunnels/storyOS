import { createHash } from 'node:crypto';
import { TIME_OFF_AWAY, type TimeOffBooking } from '@storyos/schemas';

/**
 * Ticket #1455 (Otto's rulings, 2026-12-17) - THE ONE PLACE that decides what a viewer may know about a teammate's time off.
 * Anything that shows leave to a person other than its owner MUST ask here instead of re-casing "is this sick?" or "is this an admin?":
 * the in-app calendar and the MCP `time_off` list do today (the MCP reads the calendar), and the iCal feed and the who's-out message
 * (ticket #1435) are to call the same functions. Do not copy the rule into a second surface: that is how surfaces drift.
 *
 * The rule, for a viewer looking at a person's time off:
 *   - the PERSON THEMSELF and an ADMIN see everything: balances (`canSeeBalance`) and the real kind of every booking.
 *   - a PLAIN MEMBER looking at a TEAMMATE sees no balance, and sees `vacation` as a vacation but every other kind (sick, unpaid, a named
 *     leave type, a swap) as `away`: the day is on the calendar, the reason is not. A named leave type's id goes with it (its name could
 *     say why).
 *   - `allowTypes` (default false = strict) is the workspace's admin switch "show leave types to everyone" that ticket #1435 adds; while
 *     true every real kind is shown to every member. There is no setting for it yet: callers pass nothing and get the strict rule.
 *
 * Not in here, deliberately: which people or which days are visible at all (everyone on the calendar sees who is away), holidays
 * (ticket #1452 masks an admin-added day's name itself), and a pending booking's status (a teammate has always seen it as pending).
 */
export interface LeaveViewer {
  userId: string;
  role: string;
}

/** The person themself and a workspace admin: the two who may read a person's balance and their real leave kinds. */
const knowsAll = (viewer: LeaveViewer, ownerId: string) => ownerId === viewer.userId || viewer.role === 'admin';

/** May `viewer` read `ownerId`'s days left, carried-over, used, booked and requested days? Themself and an admin only. */
export function canSeeBalance(viewer: LeaveViewer, ownerId: string): boolean {
  return knowsAll(viewer, ownerId);
}

/** The kind of a booking of `ownerId` as `viewer` reads it: the real kind, or `away`. A vacation is always shown as a vacation. */
export function kindShownTo(viewer: LeaveViewer, ownerId: string, kind: string, allowTypes = false): string {
  if (kind === 'vacation' || allowTypes || knowsAll(viewer, ownerId)) return kind;
  return TIME_OFF_AWAY;
}

/**
 * A distinct, stable uuid for one day of a masked swap (a swap is one booking with several days off; `away` is one range, so each day
 * off becomes its own booking). Derived from the swap's id and the day: the same on every read, never equal to a real booking's id.
 */
export function dayId(swapId: string, day: string): string {
  const h = createHash('sha1').update(`away:${swapId}:${day}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** One booking as `viewer` may read it: itself, or (for a teammate's leave that is not a vacation) its `away` form. */
function oneVisibleTo(viewer: LeaveViewer, b: TimeOffBooking, allowTypes: boolean): TimeOffBooking[] {
  if (kindShownTo(viewer, b.user_id, b.kind, allowTypes) === b.kind) return [b];
  // Only a pending/declined booking carries these (approvals, ticket #1436); a teammate's keeps exactly what it showed before.
  const status = b.status ? { status: b.status } : {};
  if (b.kind === 'swap') {
    // The days worked back are not "away" and say nothing a teammate needs: only the days off.
    return b.pairs.map((p) => ({ id: dayId(b.id, p.off), user_id: b.user_id, kind: TIME_OFF_AWAY, start: p.off, end: p.off, ...status }));
  }
  return [{ id: b.id, user_id: b.user_id, kind: TIME_OFF_AWAY, start: b.start, end: b.end, ...(b.half_day ? { half_day: b.half_day } : {}), ...status }];
}

/** `bookings` as `viewer` may read them, in the same order (a swap becomes one `away` booking per day off). */
export function bookingsVisibleTo(viewer: LeaveViewer, bookings: TimeOffBooking[], allowTypes = false): TimeOffBooking[] {
  return bookings.flatMap((b) => oneVisibleTo(viewer, b, allowTypes));
}
