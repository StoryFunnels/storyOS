/**
 * ticket #1486 — what agents used and what it was worth: the periods, the weeks, and the shape of the answer, as pure functions
 * (no database, no clock of their own). The service that counts the Runs records is `agent-usage.service.ts`.
 *
 * HONEST NUMBERS. The cost is an ESTIMATE: what the tool says the tokens would have cost at API prices. On a subscription nobody is
 * billed it, and StoryOS does not charge for it. A run whose tool reported no cost has NO cost (null, never 0), and every total says
 * how many runs it does not cover (`runs_without_cost`), so a reader can say "at least". The same holds for tokens.
 */

export const USAGE_PERIODS = ['this_month', 'last_month', 'last_12_weeks'] as const;
export type UsagePeriodKey = (typeof USAGE_PERIODS)[number];

export interface UsagePeriod {
  key: UsagePeriodKey;
  /** Inclusive start, UTC. */
  startsAt: Date;
  /** Exclusive end, UTC. */
  endsAt: Date;
}

const WEEK_MS = 7 * 24 * 3600 * 1000;

/** 00:00 UTC on the Monday of the ISO week `d` falls in. Weeks start on MONDAY, in UTC, for everyone who looks (Postgres `date_trunc('week')` agrees). */
export function weekStart(d: Date): Date {
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0 ... Sunday = 6
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
}

/**
 * The window a period names, in UTC. A run belongs to the period its Run record was CREATED in (the month or week it was queued): the
 * same rule the monthly budget counts by, so the two never disagree about which month a run is in.
 *  - this_month / last_month: the UTC calendar month, the one the budget resets on.
 *  - last_12_weeks: twelve ISO weeks ending with the CURRENT one, which is still a part-week: from the Monday eleven weeks back to
 *    the next Monday (exclusive).
 */
export function usagePeriod(key: UsagePeriodKey, now: Date): UsagePeriod {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  if (key === 'this_month') return { key, startsAt: new Date(Date.UTC(y, m, 1)), endsAt: new Date(Date.UTC(y, m + 1, 1)) };
  if (key === 'last_month') return { key, startsAt: new Date(Date.UTC(y, m - 1, 1)), endsAt: new Date(Date.UTC(y, m, 1)) };
  const thisMonday = weekStart(now);
  return { key, startsAt: new Date(thisMonday.getTime() - 11 * WEEK_MS), endsAt: new Date(thisMonday.getTime() + WEEK_MS) };
}

/** `YYYY-MM-DD` of a UTC date. */
export function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Every Monday (`YYYY-MM-DD`) from the one the period starts in to the last one before it ends, so a week with no runs is still on the axis. */
export function weeksOf(period: UsagePeriod): string[] {
  const out: string[] = [];
  for (let t = weekStart(period.startsAt).getTime(); t < period.endsAt.getTime(); t += WEEK_MS) out.push(isoDay(new Date(t)));
  return out;
}

/** How many weeks the trend bars show (ticket #1522): the design's eight bars. */
export const TREND_WEEKS = 8;

/**
 * ticket #1522 — the weeks the trend bars cover. Always TREND_WEEKS consecutive ISO weeks ending with the last week the period has
 * reached (the current part-week for a period that is still running, the week its last day falls in for one that is over), so "This
 * month" shows its eight weeks even where they start in the month before. The window ends where the period ends: a run from the
 * next month is never in a bar. It starts BEFORE the period on purpose; `totals` and every other number stay the period's own.
 */
export function trendWindow(period: UsagePeriod, now: Date): { startsAt: Date; endsAt: Date; weeks: string[] } {
  const lastWeek = weekStart(new Date(Math.min(now.getTime(), period.endsAt.getTime() - 1)));
  const startsAt = new Date(lastWeek.getTime() - (TREND_WEEKS - 1) * WEEK_MS);
  const endsAt = new Date(Math.min(period.endsAt.getTime(), lastWeek.getTime() + WEEK_MS));
  const weeks: string[] = [];
  for (let t = startsAt.getTime(); t <= lastWeek.getTime(); t += WEEK_MS) weeks.push(isoDay(new Date(t)));
  return { startsAt, endsAt, weeks };
}

/** One bucket of the answer: the runs it counts and what they reported. Tokens and cost are null (never 0) when no run in the bucket reported them. */
export interface UsageBucket {
  runs: number;
  tokens_in: number | null;
  tokens_out: number | null;
  /** Estimate at API prices, US dollars, 6 decimals at most. Null when no run in the bucket reported a cost. NOT a bill. */
  estimated_cost_usd: number | null;
  /** Runs counted here that have NO cost: the tool did not report one, or the run has not finished. The total is "at least" while this is above 0. */
  runs_without_cost: number;
  runs_without_tokens: number;
  /** Runs that have not ended an attempt yet (so they cannot have reported anything). Part of `runs_without_cost`. */
  runs_unfinished: number;
}

export function emptyBucket(): UsageBucket {
  return { runs: 0, tokens_in: null, tokens_out: null, estimated_cost_usd: null, runs_without_cost: 0, runs_without_tokens: 0, runs_unfinished: 0 };
}

/** The sort the page reads top to bottom: the most estimated cost first, a bucket with no cost after those that have one, then most runs, then the label. */
export function byCostThenRuns<T extends UsageBucket>(label: (row: T) => string): (a: T, b: T) => number {
  return (a, b) => {
    const ca = a.estimated_cost_usd;
    const cb = b.estimated_cost_usd;
    if (ca !== cb) {
      if (ca === null) return 1;
      if (cb === null) return -1;
      return cb - ca;
    }
    if (a.runs !== b.runs) return b.runs - a.runs;
    return label(a).localeCompare(label(b));
  };
}

export const COST_NOTE =
  'estimated_cost_usd is an estimate at API prices, from what each tool reported. It is not a bill: on a subscription nobody is charged it, and StoryOS does not charge for it. A run that reported no cost has none (null, never 0): while runs_without_cost is above 0 the figure is "at least".';
