import type { TimeOffCalendar } from '@storyos/schemas';

/**
 * Ticket #1551: "Who is out" on Home, from the time-off calendar read that already exists. Names and days only: no kind of leave (sick
 * is nobody's business on Home), no balances, no terms. Only bookings that are in force count: a request still waiting, or declined,
 * is not "out". A swap counts only by its days off, each its own single day (the same rule as Who's away): the day worked instead
 * and the days between are not absences.
 */
export interface OutToday {
  name: string;
  /** The last day of the booking as stored (ISO date). */
  until: string;
  /** Present only on a half day: `am` is out this morning, `pm` this afternoon. */
  half?: 'am' | 'pm';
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
    if (!inForce(b.status)) continue;
    const name = names.get(b.user_id);
    if (!name) continue;
    if (b.kind === 'swap') {
      for (const p of b.pairs ?? []) {
        if (p.off === todayIso) {
          if (!today.some((t) => t.name === name)) today.push({ name, until: p.off });
        } else if (p.off > todayIso && (!next || p.off < next.from)) next = { name, from: p.off };
      }
      continue;
    }
    if (b.start <= todayIso && b.end >= todayIso) {
      if (!today.some((t) => t.name === name)) today.push({ name, until: b.end, ...(b.half_day ? { half: b.half_day } : {}) });
    } else if (b.start > todayIso && (!next || b.start < next.from)) next = { name, from: b.start };
  }
  today.sort((a, b) => a.name.localeCompare(b.name));
  return { today, next };
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const shift = (iso: string, n: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const weekdayOf = (iso: string): string => WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()]!;
const isWeekend = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
};

/** The person's own calendar day (the browser's zone, which is the one their screen and their time-off dates are in), as YYYY-MM-DD. */
export function localToday(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * When someone who is out today is back, as the row says it.
 *  - a half day is out this morning or this afternoon, and is back the same day or the next working day, not "after <date>";
 *  - otherwise it is the first working day (Monday to Friday) after the last day: `tomorrow` when that is tomorrow, else the day name
 *    and the date, so a booking that ends on a Friday reads "back Monday", never "back Saturday" (a weekend is not a working day).
 * The caller formats the date with the person's date format; this only decides which day and which words.
 */
export type BackWords = { kind: 'morning' } | { kind: 'afternoon' } | { kind: 'tomorrow' } | { kind: 'on'; day: string; weekday: string };

export function backWords(o: Pick<OutToday, 'until' | 'half'>, todayIso: string): BackWords {
  if (o.half === 'am') return { kind: 'morning' };
  if (o.half === 'pm') return { kind: 'afternoon' };
  let back = shift(o.until, 1);
  while (isWeekend(back)) back = shift(back, 1);
  if (back === shift(todayIso, 1)) return { kind: 'tomorrow' };
  return { kind: 'on', day: back, weekday: weekdayOf(back) };
}

/** The words on the right of a Who is out row. `formatDate` is the person's own date format. */
export function backLine(w: BackWords, formatDate: (iso: string) => string): string {
  switch (w.kind) {
    case 'morning':
      return 'out this morning';
    case 'afternoon':
      return 'out this afternoon';
    case 'tomorrow':
      return 'back tomorrow';
    case 'on':
      return `back ${w.weekday}, ${formatDate(w.day)}`;
  }
}
