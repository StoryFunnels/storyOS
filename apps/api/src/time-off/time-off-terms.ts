import {
  TIME_OFF_DEFAULT_CARRY_OVER,
  TIME_OFF_DEFAULT_DAYS,
  TIME_OFF_DEFAULT_WEEKDAYS,
  type TimeOffCountry,
  type TimeOffHoliday,
  type TimeOffTerms,
  type TimeOffTermsPatch,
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
  approverId: string | null;
  addedHolidays: Array<{ date: string; name?: string }> | null;
  removedHolidays: string[] | null;
}

export const NO_TERMS: StoredTerms = { country: null, allowanceDays: null, workingWeekdays: null, carryOver: null, approverId: null, addedHolidays: null, removedHolidays: null };

/** True when nothing is set (an absent row, or a row of defaults). */
export const isDefaultTerms = (t: StoredTerms | undefined) =>
  !t ||
  (t.country === null &&
    t.allowanceDays === null &&
    t.workingWeekdays === null &&
    t.carryOver === null &&
    t.approverId === null &&
    !t.addedHolidays?.length &&
    !t.removedHolidays?.length);

const sortAdded = (l: Array<{ date: string; name?: string }>) => [...l].sort((a, b) => (a.date < b.date ? -1 : 1));

/**
 * THE settings resolver (ticket #1432) - the one function anything that needs "what are this person's terms" calls (the balance, the
 * Time off database, the terms routes; approvals build on it). Precedence, field by field: the person's own value, else the
 * workspace's default, else the built-in one (24 days, Monday to Friday, carry-over on, no holidays). Nothing set anywhere = exactly
 * the behaviour from before terms existed.
 *
 * Holidays: the person's own country beats the workspace's. A day the person ADDS is a holiday for them and a day they REMOVE is not,
 * whatever the workspace says; every other day of the workspace's added/removed lists applies to them as well.
 */
export function resolveTerms(person: StoredTerms | undefined, workspace?: StoredTerms): TimeOffTerms {
  const p = person ?? NO_TERMS;
  const w = workspace ?? NO_TERMS;
  const pick = <T>(own: T | null, fallback: T | null, builtIn: T): T => own ?? fallback ?? builtIn;
  const code = p.country ?? w.country;
  const country = code && code in HOLIDAY_PRESETS ? (code as TimeOffCountry) : null;
  const ownAdded = p.addedHolidays ?? [];
  const ownRemoved = p.removedHolidays ?? [];
  const added = [...ownAdded, ...(w.addedHolidays ?? []).filter((h) => !ownRemoved.includes(h.date) && !ownAdded.some((o) => o.date === h.date))];
  const removed = [...new Set([...ownRemoved, ...(w.removedHolidays ?? []).filter((d) => !ownAdded.some((o) => o.date === d))])];
  const weekdays = pick(p.workingWeekdays, w.workingWeekdays, [...TIME_OFF_DEFAULT_WEEKDAYS] as number[]);
  return {
    country,
    allowance_days: pick(p.allowanceDays, w.allowanceDays, TIME_OFF_DEFAULT_DAYS),
    working_weekdays: [...weekdays].sort((a, b) => a - b),
    carry_over: pick(p.carryOver, w.carryOver, TIME_OFF_DEFAULT_CARRY_OVER),
    // An approver is per person: the workspace default never supplies one.
    approver_id: p.approverId,
    added_holidays: sortAdded(added),
    removed_holidays: removed.sort(),
    preset_years: country ? HOLIDAY_PRESETS[country].years : null,
  };
}

/** Terms with no workspace default behind them (the person's own, or the workspace's own, as stored). */
export const effectiveTerms = (stored: StoredTerms | undefined): TimeOffTerms => resolveTerms(stored);

/** Apply a PATCH body to stored terms: keys present change, null puts one back to its default, an array replaces the list. */
export function applyPatch(had: StoredTerms, patch: TimeOffTermsPatch): StoredTerms {
  return {
    country: patch.country !== undefined ? patch.country : had.country,
    allowanceDays: patch.allowance_days !== undefined ? patch.allowance_days : had.allowanceDays,
    workingWeekdays: patch.working_weekdays !== undefined ? (patch.working_weekdays ? [...patch.working_weekdays].sort((a, b) => a - b) : null) : had.workingWeekdays,
    carryOver: patch.carry_over !== undefined ? patch.carry_over : had.carryOver,
    approverId: patch.approver_id !== undefined ? patch.approver_id : had.approverId,
    addedHolidays: patch.added_holidays !== undefined ? (patch.added_holidays.length ? sortAdded(patch.added_holidays) : null) : had.addedHolidays,
    removedHolidays: patch.removed_holidays !== undefined ? (patch.removed_holidays.length ? [...patch.removed_holidays].sort() : null) : had.removedHolidays,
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

/**
 * Ticket #1436 - the working days AFTER `from` up to and including `to` (calendar days, UTC), by a person's working weekdays and
 * holidays. A request made on a Monday has had 3 working days on Thursday. 0 when `to` is not after `from`.
 */
export function workingDaysAfter(terms: { working_weekdays: number[] }, holidays: ReadonlySet<string>, from: string, to: string): number {
  const days: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`) + 86_400_000; t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  return countedDays(terms, holidays, days);
}
