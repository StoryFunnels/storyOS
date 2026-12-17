import type { TimeOffBooking } from '@storyos/schemas';

/**
 * Ticket #1455 (Otto's rulings, 2026-12-17), amended by ticket #1460 - THE ONE PLACE that decides what a viewer may know about a
 * teammate's time off. Anything that shows leave to a person other than its owner MUST ask here instead of re-casing "is this sick?" or
 * "is this an admin?": the in-app calendar and the MCP `time_off` list do today (the MCP reads the calendar), and the iCal feed and the
 * who's-out message (ticket #1435) are to call the same functions. Do not copy the rule into a second surface: that is how surfaces drift.
 *
 * The rule, for a viewer looking at a person's time off:
 *   - WHAT KIND of leave it is, is OPEN to every member (ticket #1460, Ievgen 2026-12-17: "The colleague is on the sick leave now. That's
 *     ok."): a teammate's vacation, sick, unpaid, named leave (with its `leave_type_id`) and swap (with its working days) read exactly
 *     as the person's own. Ticket #1455 had masked every kind but vacation as `away`; that is reversed, nothing else about it is.
 *   - the BALANCE stays private: `canSeeBalance` is the person themself and an ADMIN only. A plain member looking at a TEAMMATE sees no
 *     `carried_over`, `days_left`, `used`, `booked` or `requested` (with per-person terms a balance reveals the deal).
 *
 * Not in here, deliberately: which people or which days are visible at all (everyone on the calendar sees who is away), holidays
 * (ticket #1452 masks an admin-added day's name itself), and a pending booking's status (a teammate has always seen it as pending).
 * `TIME_OFF_AWAY` stays in the schema as a valid, never-produced value so a client typed against ticket #1455 keeps compiling.
 */
export interface LeaveViewer {
  userId: string;
  role: string;
}

/** May `viewer` read `ownerId`'s days left, carried-over, used, booked and requested days? Themself and an admin only. */
export function canSeeBalance(viewer: LeaveViewer, ownerId: string): boolean {
  return ownerId === viewer.userId || viewer.role === 'admin';
}

/** The kind of a booking of `ownerId` as `viewer` reads it: the real kind, for every viewer (ticket #1460). */
export function kindShownTo(_viewer: LeaveViewer, _ownerId: string, kind: string): string {
  return kind;
}

/** `bookings` as `viewer` may read them: all of them, as they are (ticket #1460: leave kinds are open, balances are not in a booking). */
export function bookingsVisibleTo(_viewer: LeaveViewer, bookings: TimeOffBooking[]): TimeOffBooking[] {
  return bookings;
}
