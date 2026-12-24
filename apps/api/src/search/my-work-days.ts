import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { isValidTimeZone } from '@storyos/schemas/schedule-cadence';

/**
 * Ticket #1550 - "what day is it for this person", and "which day is this due date", for My Work and Home.
 *
 * My Work used to compute today as the UTC day (`new Date().toISOString().slice(0, 10)`), so at 23:30 in Vancouver (07:30 UTC the next
 * day) tomorrow's tasks read as due today and today's as overdue. Everything that needs a calendar day now goes through here, with the
 * person's own time zone. With NO zone the answer is exactly the old one (the UTC day), so a caller that passes nothing is unchanged.
 */

/** The window "this week" covers: today and the six days after it (My Work's "due within a week" rule, unchanged). */
export const WEEK_SPAN_DAYS = 6;

/** Where the zone an answer used came from, so the client can say "your time zone" or "UTC" honestly. */
export type TzSource = 'query' | 'preference' | 'workspace' | 'utc';

export interface ResolvedTz {
  tz: string;
  source: TzSource;
}

/**
 * An IANA zone name as the API accepts it: a region path such as `Europe/Kyiv` or `America/Vancouver`, or `UTC`. Fixed offsets
 * (`+05:00`) are refused on purpose: Intl and Postgres read those differently (Postgres flips the sign of POSIX offsets), so one string
 * would mean two zones. Intl is the judge of whether the NAME exists (it knows `Europe/Kyiv`, which `Intl.supportedValuesOf('timeZone')`
 * does not list in every Node/ICU build), and Postgres, which does the date arithmetic for timestamped due dates, must agree (`pgKnowsZone`).
 */
const ZONE_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;

export function isAcceptableTimeZone(tz: unknown): tz is string {
  return typeof tz === 'string' && tz.length <= 64 && ZONE_SHAPE.test(tz) && isValidTimeZone(tz);
}

/**
 * The first usable zone of: the one the client sent (`?tz=`), the person's stored one (the "Email me my work" time zone), the workspace's
 * (the time-off time zone), then UTC. A stored value that no longer validates is skipped, never an error; an explicit `?tz=` that does not
 * validate is the caller's mistake and is refused by the controller BEFORE this runs (a silent fallback would show the wrong day).
 */
export function resolveTz(candidates: { query?: string | null; preference?: string | null; workspace?: string | null }): ResolvedTz {
  if (candidates.query && isAcceptableTimeZone(candidates.query)) return { tz: candidates.query, source: 'query' };
  if (candidates.preference && isAcceptableTimeZone(candidates.preference)) return { tz: candidates.preference, source: 'preference' };
  if (candidates.workspace && isAcceptableTimeZone(candidates.workspace)) return { tz: candidates.workspace, source: 'workspace' };
  return { tz: 'UTC', source: 'utc' };
}

/** The calendar day (`YYYY-MM-DD`) at `now` in `tz`. */
export function localDay(now: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** `day` plus `n` calendar days. Pure date arithmetic on the string, so a daylight-saving change cannot move it. */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Today and the last day of "this week" for a person in `tz` (or, with no zone, for UTC - the behaviour My Work always had). */
export function dayWindow(now: Date, tz: string | null): { today: string; weekEnd: string } {
  const today = tz ? localDay(now, tz) : now.toISOString().slice(0, 10);
  return { today, weekEnd: addDays(today, WEEK_SPAN_DAYS) };
}

/**
 * The calendar day a due date falls on, as a SQL `text` (`YYYY-MM-DD`), or NULL when the field is empty.
 *
 * - A date WITHOUT a time is stored as `YYYY-MM-DD` and means that calendar day wherever the person is: it is returned as it is.
 * - A date WITH a time is stored as a UTC instant (`2026-03-09T07:30:00.000Z`): it is converted into `tz`, so 07:30 UTC is the previous
 *   evening in Vancouver. Postgres does the conversion (`AT TIME ZONE` follows daylight saving from its own tz database).
 * - With no `tz` (a caller that does not ask for the person's day) it is `left(value, 10)`, the UTC day - what My Work always did.
 */
export function dueDayExpr(valueExpr: SQL, tz: string | null): SQL {
  if (!tz) return sql`left(${valueExpr}, 10)`;
  return sql`(CASE
    WHEN ${valueExpr} IS NULL OR ${valueExpr} = '' THEN NULL
    WHEN length(${valueExpr}) = 10 THEN ${valueExpr}
    ELSE to_char((${valueExpr})::timestamptz AT TIME ZONE ${tz}, 'YYYY-MM-DD')
  END)`;
}
