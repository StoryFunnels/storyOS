/**
 * Ticket #1502 (the web half of ticket #1486) - what agents used, and what it was worth: the words and numbers of the Usage tab.
 *
 * HONEST NUMBERS, in this order of importance:
 *  - the cost is an ESTIMATE at API prices, and on the customer's own AI account: StoryOS does not charge for it. The page says so
 *    in body-size ink next to the total (Ievgen's condition), never in a tooltip;
 *  - a run with no reported cost has NONE: a bucket's cost is null, shown empty, never "$0". A total with runs missing is "at least"
 *    (`$65.95+`), and says how many runs are missing;
 *  - a model is named exactly as the run reported it. The few we know get their product name and version ("Claude Sonnet 5.6"); any
 *    other name is shown character for character, never shortened to a family.
 * Every figure is the API's (`GET /agent-runs/usage`, apps/api/src/runners/agent-usage.ts). Nothing here sums, estimates or fills a gap
 * except the two things the design asks for and the API does not send: the tokens column (in + out) and the one-sentence verdict on
 * the weekly bars, which is worked out from the weeks drawn and says so when it cannot be.
 */

import { shortDate } from './words';

export type UsagePeriodKey = 'this_month' | 'last_month' | 'last_12_weeks';

export const USAGE_PERIOD_OPTIONS: ReadonlyArray<{ value: UsagePeriodKey; label: string }> = [
  { value: 'this_month', label: 'This month' },
  { value: 'last_month', label: 'Last month' },
  { value: 'last_12_weeks', label: '12 weeks' },
];

export interface UsageBucket {
  runs: number;
  tokens_in: number | null;
  tokens_out: number | null;
  estimated_cost_usd: number | null;
  runs_without_cost: number;
  runs_without_tokens: number;
  runs_unfinished: number;
}

export interface UsageAgentRow extends UsageBucket {
  agent: { id: string | null; name: string | null; deleted: boolean };
}
export interface UsageModelRow extends UsageBucket {
  model: string | null;
}
export interface UsageWeekRow extends UsageBucket {
  week_start: string;
}

export interface AgentUsage {
  period: { key: UsagePeriodKey; from: string; to: string; timezone: 'UTC'; week_starts_on: 'monday' };
  totals: UsageBucket;
  by_agent: UsageAgentRow[];
  by_model: UsageModelRow[];
  by_week: UsageWeekRow[];
}

const DAY_MS = 24 * 3600 * 1000;

/** `22 Dec` of a UTC date. The API's months and weeks are UTC, and so is every date here. */
export function dayMonth(d: Date): string {
  return shortDate(d, { timeZone: 'UTC', locale: 'en-GB' });
}

/** The days a period covers, up to today: `1–22 Dec`, `1–30 Nov`, `29 Sep – 22 Dec`. `period.to` is exclusive. */
export function periodRange(period: AgentUsage['period'], now: Date): string {
  const from = new Date(period.from);
  const lastDay = new Date(Math.min(new Date(period.to).getTime() - DAY_MS, now.getTime()));
  if (lastDay.getTime() < from.getTime()) return dayMonth(from);
  if (from.getUTCMonth() === lastDay.getUTCMonth() && from.getUTCFullYear() === lastDay.getUTCFullYear()) {
    return from.getUTCDate() === lastDay.getUTCDate() ? dayMonth(from) : `${from.getUTCDate()}–${dayMonth(lastDay)}`;
  }
  return `${dayMonth(from)} – ${dayMonth(lastDay)}`;
}

/** A count with thousands separators: `1,240`. */
export function countText(n: number): string {
  return n.toLocaleString('en-US');
}

/** Tokens in and out, as the design draws them: `9.36M`, `0.06M`, `940`. Null (no run reported any) is empty, never `0`. */
export function tokensTotal(b: Pick<UsageBucket, 'tokens_in' | 'tokens_out'>): number | null {
  if (b.tokens_in === null && b.tokens_out === null) return null;
  return (b.tokens_in ?? 0) + (b.tokens_out ?? 0);
}
export function tokensText(n: number | null): string {
  if (n === null) return '';
  if (n >= 10_000) return `${(n / 1_000_000).toFixed(2)}M`;
  return countText(n);
}

/** US dollars, two decimals: `$68.20`. A cost under a cent is `<$0.01`, never `$0.00`. Null is empty. */
export function costText(n: number | null): string {
  if (n === null) return '';
  if (n > 0 && n < 0.005) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

/** The runs a bucket is missing a cost for, apart from those still in progress (which cannot have one yet). */
export function missingCost(b: UsageBucket): { reportedNone: number; stillRunning: number } {
  const stillRunning = b.runs_unfinished;
  return { reportedNone: Math.max(0, b.runs_without_cost - stillRunning), stillRunning };
}

/**
 * The total's cost, with the "at least" the API's rule asks for: while any run in the bucket has no cost, the figure is a floor.
 * `$65.95+`. No run reported a cost at all is empty, which the caller words as "No cost reported".
 */
export function totalCostText(b: UsageBucket): string {
  const base = costText(b.estimated_cost_usd);
  if (!base) return '';
  return b.runs_without_cost > 0 ? `${base}+` : base;
}

const plural = (n: number, one: string, many = `${one}s`) => `${countText(n)} ${n === 1 ? one : many}`;

/** The line under the cost tile: `on your own AI account` normally, the missing runs when there are some. */
export function costTileSub(b: UsageBucket): string {
  const { reportedNone, stillRunning } = missingCost(b);
  if (b.estimated_cost_usd === null && b.runs > 0) return 'No run has reported a cost yet';
  const parts: string[] = [];
  if (reportedNone > 0) parts.push(`${plural(reportedNone, 'run')} reported no cost`);
  if (stillRunning > 0) parts.push(`${plural(stillRunning, 'run')} still going`);
  return parts.length ? parts.join(' · ') : 'on your own AI account';
}

/** Under a row's cost when only some of its runs reported one: `from 38 of 61 runs`. Null when every run did (or none did: then the cell is empty). */
export function rowCostSub(b: UsageBucket): string | null {
  if (b.estimated_cost_usd === null || b.runs_without_cost === 0) return null;
  return `from ${countText(b.runs - b.runs_without_cost)} of ${countText(b.runs)} runs`;
}

/**
 * Names for the models we know, keyed by the EXACT id a run reports. An id that is not here (a dated id such as
 * `claude-haiku-4-5-20251001`, a name a newer tool invented) is shown character for character: a made-up friendly name for a model
 * we did not recognise is the mistake this table exists to avoid. Add a model by adding its exact id.
 */
const MODEL_NAMES: Readonly<Record<string, string>> = {
  'claude-sonnet-5-6': 'Claude Sonnet 5.6',
  'claude-opus-5-6': 'Claude Opus 5.6',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-fable-5-2': 'Claude Fable 5.2',
};

/** A run that did not say which model it used (an older Runner) is named as such, never guessed. */
export const MODEL_NOT_REPORTED = 'Model not reported';

export function modelName(model: string | null): string {
  if (model === null || model.trim() === '') return MODEL_NOT_REPORTED;
  return MODEL_NAMES[model] ?? model;
}

/** The share of the total estimate one row holds, as a whole percent, or null when either side has no cost. */
export function costShare(row: UsageBucket, total: UsageBucket): number | null {
  if (row.estimated_cost_usd === null || total.estimated_cost_usd === null || total.estimated_cost_usd <= 0) return null;
  return Math.round((row.estimated_cost_usd / total.estimated_cost_usd) * 100);
}

export interface WeekBar {
  weekStart: string;
  label: string;
  cost: number | null;
  /** The week is not over: its bar is striped and never read as a drop. */
  partial: boolean;
  /** Days of a partial week that have happened, today included. */
  daysSoFar: number;
}

/** The weeks the chart draws, from the API's `by_week`, marking the one still going. */
export function weekBars(weeks: readonly UsageWeekRow[], now: Date): WeekBar[] {
  return weeks.map((w) => {
    const start = new Date(`${w.week_start}T00:00:00Z`);
    const partial = start.getTime() + 7 * DAY_MS > now.getTime();
    return {
      weekStart: w.week_start,
      label: dayMonth(start),
      cost: w.estimated_cost_usd,
      partial,
      daysSoFar: partial ? Math.max(1, Math.min(7, Math.floor((now.getTime() - start.getTime()) / DAY_MS) + 1)) : 7,
    };
  });
}

export interface Verdict {
  /** `yes` | `no` | `same`, for the lead word; the sentence carries it. */
  kind: 'yes' | 'no' | 'same';
  sentence: string;
}

const timesWords = (r: number) => `${(Math.round(r * 10) / 10).toString().replace(/\.0$/, '')} times`;

/**
 * "Is it going up?" The last COMPLETE week against the average of up to four complete weeks before it that have a cost. A week still
 * going is never the one compared (it would read as a collapse on Monday). Null when there is nothing honest to compare: fewer
 * than two weeks with a cost, or an earlier average of nothing. The design's second half ("most of the rise was X") needs per-agent
 * weeks, which the one read does not send, so it is not claimed.
 */
export function verdict(bars: readonly WeekBar[]): Verdict | null {
  const complete = bars.filter((b) => !b.partial);
  const last = complete[complete.length - 1];
  if (!last || last.cost === null) return null;
  const before = complete
    .slice(0, -1)
    .filter((b) => b.cost !== null)
    .slice(-4);
  if (before.length === 0) return null;
  const avg = before.reduce((s, b) => s + (b.cost as number), 0) / before.length;
  if (avg <= 0) return null;
  const ratio = last.cost / avg;
  const against = `the average of the ${before.length === 1 ? 'week' : `${before.length} weeks`} before it`;
  const partial = bars.find((b) => b.partial);
  const tail = partial ? ` This week has only had ${plural(partial.daysSoFar, 'day')} so far (striped).` : '';
  if (ratio >= 1.25) return { kind: 'yes', sentence: `Yes. Last full week (from ${last.label}) cost about ${timesWords(ratio)} ${against}.${tail}` };
  if (ratio <= 0.8) return { kind: 'no', sentence: `No. Last full week (from ${last.label}) cost about ${timesWords(ratio)} ${against}.${tail}` };
  return { kind: 'same', sentence: `About the same. Last full week (from ${last.label}) cost about as much as ${against}.${tail}` };
}

/** Whether a read says nothing was run: the empty state, not a table of zeros. */
export function noRunsYet(u: AgentUsage): boolean {
  return u.totals.runs === 0;
}

/**
 * The budget card's line (Dara's mock 6): this agent's own estimate for the month, that StoryOS does not charge it, and where most of
 * it went. Null when the agent has no cost to speak of.
 */
export function budgetCardUsageLine(u: AgentUsage): string | null {
  const cost = u.totals.estimated_cost_usd;
  if (cost === null) return null;
  const top = u.by_model.find((m) => m.estimated_cost_usd !== null);
  const share = top ? costShare(top, u.totals) : null;
  const where = top && share !== null && u.by_model.length > 1 ? `, ${share}% of it on ${modelName(top.model)}` : '';
  const atLeast = u.totals.runs_without_cost > 0 ? 'at least ' : '';
  return `On your own AI account this month: ${atLeast}${costText(cost)} estimated (not charged by StoryOS)${where}.`;
}
