// Time off (ticket #1583) — the "Take time off" picker as plain functions: which days are picked, what they cost, and why a
// pick that costs nothing is not added. Pure, so the rules are tested without a browser.
import { type Counting, type Iso, countsOn, eachDay, fmtRange, isWeekend } from './model';

/** `end` = which end the next tap sets: the first day, the last day, or neither (both are set). */
export interface Pick {
  from: Iso | null;
  to: Iso | null;
  end: 'from' | 'to' | 'done';
}
export const NO_PICK: Pick = { from: null, to: null, end: 'from' };

/**
 * A tap on `day`. The tap always selects the day that was tapped (ticket #1582): nothing here reads a scroll position or a
 * layout, only the day. First tap = the first day; second = the last day (before the first = they swap); a tap with both set
 * starts again from that day, and a tap on a chosen end picks that end back up first.
 */
export function pickDay(p: Pick, day: Iso): Pick {
  if (p.end === 'from') return { from: day, to: p.to && p.to >= day ? p.to : day, end: 'to' };
  if (p.end === 'to' && p.from) return day < p.from ? { from: day, to: p.from, end: 'done' } : { from: p.from, to: day, end: 'done' };
  return { from: day, to: day, end: 'to' };
}

/** What the tap-next hint says. */
export function promptFor(p: Pick, label: (d: Iso) => string): string {
  if (!p.from) return 'Tap your first day';
  if (p.end === 'to') return `First day: ${label(p.from)}. Now tap your last day, or tap ${label(p.from)} again for one day.`;
  if (p.end === 'from') return 'Tap the new first day.';
  return 'Tap a day to start again.';
}

export interface Cost {
  /** Days that count for this person: their working weekdays that are not their holidays; a single half day is 0.5. */
  days: number;
  /** Holidays of mine inside the range, on days I work (named). */
  holidays: { date: Iso; name: string }[];
  /** True when the range has no day that counts. */
  none: boolean;
  /** Why nothing counts, in words; null when something does. */
  why: string | null;
}

/** "weekend" / "public holiday" wording for a selection in which no day counts. Exactly what the person would otherwise wonder. */
export function costOf(from: Iso, to: Iso, counting: Counting, holidayNames: Record<string, string>, half: boolean): Cost {
  const all = eachDay(from, to);
  const counted = all.filter((d) => countsOn(counting, d));
  const holidays = all.filter((d) => holidayNames[d] && counting.weekdays.includes(weekdayIso(d))).map((date) => ({ date, name: holidayNames[date]! }));
  const days = half && from === to ? counted.length * 0.5 : counted.length;
  if (counted.length) return { days, holidays, none: false, why: null };
  return { days: 0, holidays, none: true, why: whyNothing(all, counting, holidayNames, from, to) };
}

const weekdayIso = (d: Iso) => new Date(`${d}T00:00:00Z`).getUTCDay() || 7;

function whyNothing(all: Iso[], counting: Counting, names: Record<string, string>, from: Iso, to: Iso): string {
  const holiday = all.filter((d) => names[d] && counting.weekdays.includes(weekdayIso(d)));
  const off = all.filter((d) => !counting.weekdays.includes(weekdayIso(d)));
  const where = fmtRange(from, to);
  const holidayText = [...new Set(holiday.map((d) => names[d]!))].join(', ');
  const weekend = off.length > 0 && off.every((d) => isWeekend(d));
  const offText = weekend ? (off.length === 1 ? 'a weekend day' : 'a weekend') : off.length === 1 ? 'a day you do not work' : 'days you do not work';
  const parts = [holiday.length ? holidayText : null, off.length ? offText : null].filter(Boolean);
  return `${where} is ${parts.join(' and ')}, so no day is counted. Pick a day you work.`;
}

/** What a send says when it is refused before it leaves: null = fine to send. */
export function blockedReason(p: Pick, cost: Cost | null, overlaps: boolean): string | null {
  if (!p.from || !p.to) return 'Pick your days first.';
  if (overlaps) return 'You already have time off on some of these days. Change or cancel that first.';
  if (cost?.none) return cost.why;
  return null;
}
