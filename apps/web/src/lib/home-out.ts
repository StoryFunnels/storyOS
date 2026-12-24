import type { TimeOffCalendar } from '@storyos/schemas';

/**
 * Ticket #1551: "Who is out" on Home, from the time-off calendar read that already exists. Names and days only: no kind of leave (sick
 * is nobody's business on Home), no balances, no terms. Only bookings that are in force count: a request still waiting, or declined,
 * is not "out". A swap day is a worked-back day off, not a range, and is left out.
 */
export interface OutToday {
  name: string;
  /** The last day of the booking as stored (ISO date). */
  until: string;
}
export interface OutNext {
  name: string;
  from: string;
}
export interface WhoIsOut {
  today: OutToday[];
  next: OutNext | null;
}

const inForce = (status: string | undefined) => status === undefined || status === 'approved';

export function whoIsOut(c: Pick<TimeOffCalendar, 'people' | 'bookings'>, todayIso: string): WhoIsOut {
  const names = new Map(c.people.map((p) => [p.user_id, p.name]));
  const today: OutToday[] = [];
  let next: OutNext | null = null;
  for (const b of c.bookings) {
    if (b.kind === 'swap' || !inForce(b.status)) continue;
    const name = names.get(b.user_id);
    if (!name) continue;
    if (b.start <= todayIso && b.end >= todayIso) {
      if (!today.some((t) => t.name === name)) today.push({ name, until: b.end });
    } else if (b.start > todayIso && (!next || b.start < next.from)) next = { name, from: b.start };
  }
  today.sort((a, b) => a.name.localeCompare(b.name));
  return { today, next };
}
