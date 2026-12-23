import { describe, expect, it } from 'vitest';
import {
  budgetCardUsageLine,
  costShare,
  costText,
  costTileSub,
  modelName,
  periodRange,
  rowCostSub,
  tokensText,
  tokensTotal,
  totalCostText,
  verdict,
  weekBars,
} from './usage';
import type { AgentUsage, UsageBucket, UsageWeekRow } from './usage';

const b = (o: Partial<UsageBucket> = {}): UsageBucket => ({ runs: 10, tokens_in: 100, tokens_out: 50, estimated_cost_usd: 5, runs_without_cost: 0, runs_without_tokens: 0, runs_unfinished: 0, ...o });
const week = (week_start: string, cost: number | null): UsageWeekRow => ({ ...b({ estimated_cost_usd: cost }), week_start });
const NOW = new Date('2026-12-22T10:00:00Z'); // a Tuesday

describe('cost words (ticket #1502): an estimate, never a bill, and never a made-up zero', () => {
  it('no reported cost is empty, never $0', () => {
    expect(costText(null)).toBe('');
    expect(totalCostText(b({ estimated_cost_usd: null }))).toBe('');
  });
  it('a real zero is $0.00 and a sub-cent cost is <$0.01', () => {
    expect(costText(0)).toBe('$0.00');
    expect(costText(0.001)).toBe('<$0.01');
    expect(costText(68.2)).toBe('$68.20');
  });
  it('the total is "at least" while any run is missing a cost, and says how many', () => {
    const t = b({ estimated_cost_usd: 65.95, runs: 320, runs_without_cost: 23 });
    expect(totalCostText(t)).toBe('$65.95+');
    expect(costTileSub(t)).toBe('23 runs reported no cost');
  });
  it('runs still going are named as that, not as "reported no cost"', () => {
    expect(costTileSub(b({ runs_without_cost: 3, runs_unfinished: 2 }))).toBe('1 run reported no cost · 2 runs still going');
  });
  it('a complete total says where the money is, not that it is missing', () => {
    expect(costTileSub(b())).toBe('on your own AI account');
  });
  it('a row says how many of its runs the cost comes from, only when some are missing', () => {
    expect(rowCostSub(b({ runs: 61, runs_without_cost: 23 }))).toBe('from 38 of 61 runs');
    expect(rowCostSub(b())).toBeNull();
    expect(rowCostSub(b({ estimated_cost_usd: null, runs_without_cost: 10 }))).toBeNull();
  });
});

describe('tokens', () => {
  it('adds in and out, and is empty when no run reported either', () => {
    expect(tokensTotal(b({ tokens_in: 1000, tokens_out: 500 }))).toBe(1500);
    expect(tokensTotal(b({ tokens_in: null, tokens_out: null }))).toBeNull();
    expect(tokensTotal(b({ tokens_in: 7, tokens_out: null }))).toBe(7);
  });
  it('draws millions as the design does and small counts as plain numbers', () => {
    expect(tokensText(9_360_000)).toBe('9.36M');
    expect(tokensText(60_000)).toBe('0.06M');
    expect(tokensText(940)).toBe('940');
    expect(tokensText(null)).toBe('');
  });
});

describe('model names (Ievgen: the AI named correctly, with its version)', () => {
  it('names the models we know with their version', () => {
    expect(modelName('claude-sonnet-5-6')).toBe('Claude Sonnet 5.6');
    expect(modelName('claude-opus-5-6')).toBe('Claude Opus 5.6');
    expect(modelName('claude-haiku-5-5')).toBe('Claude Haiku 5.5');
  });
  it('shows a name we do not know exactly as sent, never shortened to a family', () => {
    expect(modelName('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001');
    expect(modelName('some-future-model')).toBe('some-future-model');
  });
  it('a run that did not say is named as such, never guessed', () => {
    expect(modelName(null)).toBe('Model not reported');
    expect(modelName('  ')).toBe('Model not reported');
  });
});

describe('period words', () => {
  const p = (key: AgentUsage['period']['key'], from: string, to: string) => ({ key, from, to, timezone: 'UTC' as const, week_starts_on: 'monday' as const });
  it('this month runs to today, last month to its last day', () => {
    expect(periodRange(p('this_month', '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z'), NOW)).toBe('1–22 Dec');
    expect(periodRange(p('last_month', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z'), NOW)).toBe('1–30 Nov');
  });
  it('twelve weeks cross a month boundary', () => {
    expect(periodRange(p('last_12_weeks', '2026-10-05T00:00:00Z', '2026-12-28T00:00:00Z'), NOW)).toBe('5 Oct – 22 Dec');
  });
});

describe('"Is it going up?" is worked out from the weeks drawn, and only when it can be', () => {
  // Weeks start on Monday: 15 Dec is complete on Tuesday 22 Dec, the week of 21 Dec is the part-week.
  const weeks = [week('2026-11-16', 10), week('2026-11-23', 10), week('2026-11-30', 10), week('2026-12-07', 10), week('2026-12-14', 30), week('2026-12-21', 7)];
  it('marks the week still going as partial and never compares it', () => {
    const bars = weekBars(weeks, NOW);
    expect(bars.at(-1)?.partial).toBe(true);
    expect(bars.at(-2)?.partial).toBe(false);
    expect(bars.at(-1)?.daysSoFar).toBe(2);
    const v = verdict(bars);
    expect(v?.kind).toBe('yes');
    expect(v?.sentence).toContain('about 3 times the average of the 4 weeks before it');
    expect(v?.sentence).toContain('This week has only had 2 days so far (striped).');
  });
  it('says no when the last full week fell, and "about the same" when it did not move', () => {
    const down = verdict(weekBars([week('2026-11-23', 20), week('2026-11-30', 20), week('2026-12-07', 20), week('2026-12-14', 5)], NOW));
    expect(down?.kind).toBe('no');
    const flat = verdict(weekBars([week('2026-11-30', 10), week('2026-12-07', 10), week('2026-12-14', 11)], NOW));
    expect(flat?.kind).toBe('same');
  });
  it('says nothing when there is nothing honest to compare', () => {
    expect(verdict(weekBars([week('2026-12-14', 30)], NOW))).toBeNull();
    expect(verdict(weekBars([week('2026-12-07', 10), week('2026-12-14', null)], NOW))).toBeNull();
    expect(verdict(weekBars([week('2026-12-07', 0), week('2026-12-14', 5)], NOW))).toBeNull();
  });
});

describe("the budget card's line", () => {
  const usage = (o: Partial<AgentUsage>): AgentUsage => ({
    period: { key: 'this_month', from: '2026-12-01T00:00:00Z', to: '2027-01-01T00:00:00Z', timezone: 'UTC', week_starts_on: 'monday' },
    totals: b({ estimated_cost_usd: 12.85 }),
    by_agent: [],
    by_model: [
      { ...b({ estimated_cost_usd: 8.95 }), model: 'claude-opus-5-6' },
      { ...b({ estimated_cost_usd: 3.9 }), model: 'claude-sonnet-5-6' },
    ],
    by_week: [],
    ...o,
  });
  it('says it is not charged by StoryOS and where most of it went', () => {
    expect(budgetCardUsageLine(usage({}))).toBe('On your own AI account this month: $12.85 estimated (not charged by StoryOS), 70% of it on Claude Opus 5.6.');
  });
  it('says "at least" while a run has no cost, and drops the share for a single model', () => {
    const one = usage({ totals: b({ estimated_cost_usd: 3, runs_without_cost: 2 }), by_model: [{ ...b({ estimated_cost_usd: 3 }), model: 'claude-opus-5-6' }] });
    expect(budgetCardUsageLine(one)).toBe('On your own AI account this month: at least $3.00 estimated (not charged by StoryOS).');
  });
  it('is absent, not "$0", when no cost was reported', () => {
    expect(budgetCardUsageLine(usage({ totals: b({ estimated_cost_usd: null }) }))).toBeNull();
  });
  it('a share needs a cost on both sides', () => {
    expect(costShare(b({ estimated_cost_usd: null }), b())).toBeNull();
    expect(costShare(b({ estimated_cost_usd: 5 }), b({ estimated_cost_usd: 0 }))).toBeNull();
  });
});
