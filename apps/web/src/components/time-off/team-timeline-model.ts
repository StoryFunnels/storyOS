// Time off (ticket #1447) — the team timeline's pure logic: which bar goes where, which days are a person's holidays, and whether the
// "Left" column may be drawn at all. No React here, so what the page tells people can be tested.
import { eachDay, leaveOf, type Entry, type Iso, type Leave, type Person, type PersonId } from './model';

/** One bar on a person's row: a range of days of the month (1-based day numbers, inclusive), clipped to the month on screen. */
export interface TimelineBar {
  key: string;
  /** The booking it belongs to, so a name or a hover can be tied back to it. */
  group: string;
  from: number;
  to: number;
  /** What it is drawn as: a leave kind, or the two halves of a swap (the day off, the day worked back). */
  look: Leave | 'swap-off' | 'swap-work';
  /** A single day taken as only its morning or afternoon: drawn as half a cell. */
  half?: 'am' | 'pm';
  /** Asked for, not approved yet (ticket #1436): the same hatched tell as everywhere else. */
  pending: boolean;
  entry: Entry;
  /** The first and last real day of the entry (not clipped), for the hover text. */
  start: Iso;
  end: Iso;
}

/** The days of the month that starts at `first` (`YYYY-MM-01`). */
export function monthDays(first: Iso): Iso[] {
  const [y, m] = first.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return eachDay(first, `${first.slice(0, 8)}${String(last).padStart(2, '0')}`);
}

/** Every bar of one person that touches `days` (a month): ranges clipped to it, a swap's two halves as single days. */
export function barsFor(entries: Entry[], person: PersonId, days: Iso[]): TimelineBar[] {
  const first = days[0]!;
  const last = days[days.length - 1]!;
  const dayNo = (d: Iso) => Number(d.slice(8));
  const out: TimelineBar[] = [];
  for (const e of entries) {
    if (e.person !== person) continue;
    // Dara's design: only the day off is an absence; the day worked instead is not drawn.
    if (e.kind === 'work') continue;
    const start = e.kind === 'vacation' ? e.from : e.day;
    const end = e.kind === 'vacation' ? e.to : e.day;
    if (end < first || start > last) continue;
    const from = dayNo(start < first ? first : start);
    const to = dayNo(end > last ? last : end);
    out.push({
      key: e.id,
      group: e.group,
      from,
      to,
      look: e.kind === 'vacation' ? leaveOf(e) : e.kind === 'off' ? 'swap-off' : 'swap-work',
      ...(e.kind === 'vacation' && e.half && e.from === e.to ? { half: e.half } : {}),
      pending: e.status === 'pending',
      entry: e,
      start,
      end,
    });
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** A person's public holidays inside `days`, by day number → name. Dates and names only: that is all the API sends a teammate. */
export function holidaysIn(person: Person, days: Iso[]): Map<number, string> {
  const inMonth = new Set(days);
  const out = new Map<number, string>();
  for (const h of person.holidays) if (inMonth.has(h.date)) out.set(Number(h.date.slice(8)), h.name);
  return out;
}

/**
 * The "Left" column is drawn only when EVERY row has a balance to show. The API sends a teammate's balance to an admin only (ticket #1455: with
 * per-person terms a balance reveals the deal), so a member's timeline has no such column at all, not a column of dashes and one number.
 */
export function showLeftColumn(people: Person[]): boolean {
  return people.length > 0 && people.every((p) => p.daysLeft !== undefined);
}

/** 17.5, 11, -2: whole numbers plain, halves with their half. */
export function fmtLeft(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** The first of the month `n` months from `first`. */
export function shiftMonth(first: Iso, n: number): Iso {
  const [y, m] = first.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/** Which legend entries the month on screen needs: the three kinds always, the rarer ones only when a bar of that kind is there. */
export function legendFor(bars: TimelineBar[]): { named: boolean; swap: boolean; pending: boolean; half: boolean } {
  return {
    named: bars.some((b) => b.look === 'custom'),
    swap: bars.some((b) => b.look === 'swap-off' || b.look === 'swap-work'),
    pending: bars.some((b) => b.pending),
    half: bars.some((b) => b.half),
  };
}

