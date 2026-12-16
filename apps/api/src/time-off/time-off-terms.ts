import {
  TIME_OFF_DEFAULT_CARRY_OVER,
  TIME_OFF_DEFAULT_DAYS,
  TIME_OFF_DEFAULT_WEEKDAYS,
  type TimeOffCountry,
  type TimeOffHoliday,
  type TimeOffTerms,
} from '@storyos/schemas';
import { HOLIDAY_PRESETS } from './holiday-presets';

/**
 * Ticket #1432 — a person's Time off terms as pure functions: no database, no clock, no time zone. Dates are calendar days
 * (`YYYY-MM-DD`) and a holiday is a calendar day too, so nothing here can be moved by the workspace's or the viewer's time zone.
 */

/** What is stored for a person: every field null (or an empty list) means "the default", i.e. exactly the behaviour of before. */
export interface StoredTerms {
  country: string | null;
  allowanceDays: number | null;
  workingWeekdays: number[] | null;
  carryOver: boolean | null;
  addedHolidays: Array<{ date: string; name?: string }> | null;
  removedHolidays: string[] | null;
}

export const NO_TERMS: StoredTerms = { country: null, allowanceDays: null, workingWeekdays: null, carryOver: null, addedHolidays: null, removedHolidays: null };

/** True when nothing is set (an absent row, or a row of defaults). */
export const isDefaultTerms = (t: StoredTerms | undefined) =>
  !t ||
  (t.country === null &&
    t.allowanceDays === null &&
    t.workingWeekdays === null &&
    t.carryOver === null &&
    !t.addedHolidays?.length &&
    !t.removedHolidays?.length);

export function effectiveTerms(stored: StoredTerms | undefined): TimeOffTerms {
  const t = stored ?? NO_TERMS;
  const country = t.country && t.country in HOLIDAY_PRESETS ? (t.country as TimeOffCountry) : null;
  return {
    country,
    allowance_days: t.allowanceDays ?? TIME_OFF_DEFAULT_DAYS,
    working_weekdays: t.workingWeekdays ? [...t.workingWeekdays].sort((a, b) => a - b) : [...TIME_OFF_DEFAULT_WEEKDAYS],
    carry_over: t.carryOver ?? TIME_OFF_DEFAULT_CARRY_OVER,
    added_holidays: [...(t.addedHolidays ?? [])].sort((a, b) => (a.date < b.date ? -1 : 1)),
    removed_holidays: [...(t.removedHolidays ?? [])].sort(),
    preset_years: country ? HOLIDAY_PRESETS[country].years : null,
  };
}

/** ISO weekday of a calendar day: 1 = Monday ... 7 = Sunday. */
export const isoWeekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() || 7;

/**
 * The person's holidays: the country preset, plus the days added, minus the days removed (a removed day wins over the preset, and an
 * added day that is also in the preset keeps the admin's name). Weekends are not special here: a holiday on a Sunday is a holiday, and
 * is simply not a working day twice over (see `countedDays`).
 */
export function holidaysOf(terms: TimeOffTerms): Map<string, TimeOffHoliday> {
  const out = new Map<string, TimeOffHoliday>();
  if (terms.country) for (const h of HOLIDAY_PRESETS[terms.country].holidays) out.set(h.date, { date: h.date, name: h.name, source: 'preset' });
  for (const h of terms.added_holidays) out.set(h.date, { date: h.date, name: h.name ?? 'Holiday', source: 'added' });
  for (const d of terms.removed_holidays) out.delete(d);
  return out;
}

/**
 * The days of a booking that take from the person's days: the days of the range that are one of their working weekdays and not a
 * holiday of theirs, a half day counting 0.5. Only the caller decides the kind (only a vacation is counted at all).
 */
export function countedDays(
  terms: { working_weekdays: number[] },
  holidays: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  days: Iterable<string>,
  halfDay: string | null = null,
): number {
  const weekdays = new Set(terms.working_weekdays);
  let n = 0;
  for (const d of days) if (weekdays.has(isoWeekday(d)) && !holidays.has(d)) n += 1;
  return halfDay ? n * 0.5 : n;
}
