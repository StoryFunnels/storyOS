// Time off (ticket #1583) — "Who's away" as plain functions: the calendar's entries as one span per booking, and the list's
// buckets (this week, next week, later). Pure, so the bucketing is tested without a browser.
import { type Entry, type Iso, addDays, eachDay, fmtMonthYear, isWeekend, leaveOf, weekStart } from './model';

/** One booking as a row: a vacation or other range of days, or a swap as the first to the last of its days. */
export interface Span {
  id: string;
  person: string;
  from: Iso;
  to: Iso;
  kind: 'vacation' | 'sick' | 'unpaid' | 'custom' | 'away' | 'swap';
  leaveTypeId?: string;
  half?: 'am' | 'pm';
  pending: boolean;
  /** Only on my own booking (the server sends them to its owner alone). */
  note?: string;
  approver?: string;
}

export function spansOf(entries: Entry[]): Span[] {
  const swaps = new Map<string, Span>();
  const out: Span[] = [];
  for (const e of entries) {
    if (e.kind === 'vacation') {
      out.push({ id: e.group, person: e.person, from: e.from, to: e.to, kind: leaveOf(e), leaveTypeId: e.leaveTypeId, half: e.half, pending: e.status === 'pending', ...(e.requestNote ? { note: e.requestNote } : {}), ...(e.approver ? { approver: e.approver.name } : {}) });
    } else {
      const s = swaps.get(e.group);
      if (!s) swaps.set(e.group, { id: e.group, person: e.person, from: e.day, to: e.day, kind: 'swap', pending: e.status === 'pending' });
      else {
        if (e.day < s.from) s.from = e.day;
        if (e.day > s.to) s.to = e.day;
      }
    }
  }
  return [...out, ...swaps.values()].sort((a, b) => (a.from === b.from ? a.person.localeCompare(b.person) : a.from < b.from ? -1 : 1));
}

export interface Bucket {
  label: string;
  /** The days it covers, for the small grey range next to the label. */
  from: Iso;
  to: Iso;
  /** Weeks are always listed ("Nobody is away."); later months only when someone is. */
  always: boolean;
  spans: Span[];
}

const monthEnd = (d: Iso): Iso => {
  const [y, m] = d.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const hits = (s: Span, a: Iso, z: Iso) => s.from <= z && s.to >= a;

/** This week (Mon–Sun), next week, the rest of that month, then each later month that has someone away. Past time off is not listed. */
export function bucketsOf(spans: Span[], today: Iso): Bucket[] {
  const w0 = weekStart(today);
  const live = spans.filter((s) => s.to >= today);
  const out: Bucket[] = [
    { label: 'This week', from: w0, to: addDays(w0, 6), always: true, spans: [] },
    { label: 'Next week', from: addDays(w0, 7), to: addDays(w0, 13), always: true, spans: [] },
  ];
  const last = live.reduce((m, s) => (s.to > m ? s.to : m), today);
  let a = addDays(w0, 14);
  while (a <= last) {
    const z = monthEnd(a);
    const sameMonthAsToday = a.slice(0, 7) === today.slice(0, 7);
    out.push({ label: sameMonthAsToday ? `Later in ${monthName(a)}` : monthName(a), from: a, to: z, always: false, spans: [] });
    a = addDays(z, 1);
  }
  for (const b of out) b.spans = live.filter((s) => hits(s, b.from, b.to));
  return out.filter((b) => b.always || b.spans.length > 0);
}

const monthName = (d: Iso) => fmtMonthYear(d).split(' ')[0]!;

/** The first working day after `to`: "back Mon 1 Feb". */
export function backOn(to: Iso): Iso {
  let d = addDays(to, 1);
  while (isWeekend(d)) d = addDays(d, 1);
  return d;
}

/** Who is away on `day`, for a phone's day list and the month's pills: working days only, declined never. */
export const awayOn = (spans: Span[], day: Iso) => (isWeekend(day) ? [] : spans.filter((s) => s.from <= day && s.to >= day));

/** Days a span touches inside [a, z] (for a month grid). */
export const daysIn = (s: Span, a: Iso, z: Iso) => eachDay(s.from < a ? a : s.from, s.to > z ? z : s.to);
