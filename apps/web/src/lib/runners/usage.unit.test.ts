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
  beforePeriodNote,
  modelsNullLast,
  timesWords,
  trendVerdict,
  usedBy,
  usedByText,
  weekBars,
  weekRange,
} from './usage';
import type { AgentUsage, UsageAgentRow, UsageBucket, UsageTrendWeek, UsageWeekRow } from './usage';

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

const ag = (id: string, name: string, cost: number | null): UsageAgentRow => ({ ...b({ estimated_cost_usd: cost }), agent: { id, name, deleted: false } });
const tw = (week_start: string, cost: number | null, by: UsageAgentRow[] = []): UsageTrendWeek => ({ ...week(week_start, cost), by_agent: by });

describe('"Is it going up?" (ticket #1523): the last whole week against the four before it, naming the agent that rose', () => {
  // Weeks start on Monday: 14 Dec is whole on Tuesday 22 Dec; the week of 21 Dec is the part-week.
  const quiet = (d: string) => tw(d, 10, [ag('a', 'LinkedIn drafter', 4), ag('b', 'Triage agent', 6)]);
  const weeks = [quiet('2026-11-16'), quiet('2026-11-23'), quiet('2026-11-30'), quiet('2026-12-07'), tw('2026-12-14', 25, [ag('a', 'LinkedIn drafter', 19), ag('b', 'Triage agent', 6)]), tw('2026-12-21', 3)];
  it('Yes, in words, naming the agent whose cost rose the most, and never comparing the week still going', () => {
    const v = trendVerdict(weeks, NOW);
    expect(v?.kind).toBe('yes');
    expect(v?.sentence).toBe('Yes. Last week (14–20 Dec) cost about two and a half times the average of the four weeks before it, and most of the rise was LinkedIn drafter. This week has only had 2 days so far (striped).');
  });
  it('says "the biggest rise" when no one agent is most of it', () => {
    const spread = [quiet('2026-11-16'), quiet('2026-11-23'), quiet('2026-11-30'), quiet('2026-12-07'), tw('2026-12-14', 18, [ag('a', 'LinkedIn drafter', 7), ag('b', 'Triage agent', 8), ag('c', 'Reddit scout', 3)])];
    expect(trendVerdict(spread, NOW)?.sentence).toContain('the biggest rise was LinkedIn drafter');
  });
  it('never names an agent whose cost that week is null', () => {
    const nulls = [quiet('2026-11-16'), quiet('2026-11-23'), quiet('2026-11-30'), quiet('2026-12-07'), tw('2026-12-14', 25, [ag('a', 'LinkedIn drafter', null), ag('b', 'Triage agent', 6)])];
    expect(trendVerdict(nulls, NOW)?.sentence).not.toContain('LinkedIn drafter');
  });
  it('says nothing for a last week with no cost, and nothing when there is nothing to compare', () => {
    expect(trendVerdict([quiet('2026-12-07'), tw('2026-12-14', null)], NOW)).toBeNull();
    expect(trendVerdict([tw('2026-12-14', 30)], NOW)).toBeNull();
    expect(trendVerdict([tw('2026-12-07', 0), tw('2026-12-14', 5)], NOW)).toBeNull();
  });
  it('No when nothing rose, in the design\'s words, and a fall says how much', () => {
    const flat = [quiet('2026-11-16'), quiet('2026-11-23'), quiet('2026-11-30'), quiet('2026-12-07'), tw('2026-12-14', 11)];
    expect(trendVerdict(flat, NOW)?.sentence).toBe('No. Last week was about the same as the four weeks before it.');
    const fell = [quiet('2026-11-16'), quiet('2026-11-23'), quiet('2026-11-30'), quiet('2026-12-07'), tw('2026-12-14', 5)];
    expect(trendVerdict(fell, NOW)?.sentence).toBe('No. Last week (14–20 Dec) cost about 50% of the average of the four weeks before it.');
  });
  it('marks the week still going as partial', () => {
    const bars = weekBars(weeks, NOW);
    expect(bars.at(-1)?.partial).toBe(true);
    expect(bars.at(-2)?.partial).toBe(false);
  });
  it('words the ratio to the nearest half, and the week across a month', () => {
    expect(timesWords(2.5)).toBe('two and a half times');
    expect(timesWords(2)).toBe('twice');
    expect(timesWords(1.5)).toBe('one and a half times');
    expect(weekRange('2026-12-28')).toBe('28 Dec – 3 Jan');
  });
});

describe('the chart reaches back, and says the totals do not (ticket #1523)', () => {
  const base = { totals: b(), by_agent: [], by_model: [], by_week: [] };
  const mk = (key: AgentUsage['period']['key'], from: string, trend: UsageTrendWeek[] | undefined): AgentUsage => ({ ...base, period: { key, from, to: '2027-01-01T00:00:00Z', timezone: 'UTC', week_starts_on: 'monday' }, trend_weeks: trend });
  it('this month: the bars go back into November, the totals are December only', () => {
    expect(beforePeriodNote(mk('this_month', '2026-12-01T00:00:00Z', [tw('2026-11-02', 1)]))).toBe('The bars go back into November; the totals above are December only.');
  });
  it('says nothing when the first bar is inside the period, or the API sends no trend', () => {
    expect(beforePeriodNote(mk('this_month', '2026-12-01T00:00:00Z', [tw('2026-12-01', 1)]))).toBeNull();
    expect(beforePeriodNote(mk('this_month', '2026-12-01T00:00:00Z', undefined))).toBeNull();
  });
});

describe('models per agent and "Used by" (ticket #1523)', () => {
  const m = (model: string | null) => ({ ...b(), model });
  const usage = { by_agent: [{ ...ag('a', 'LinkedIn drafter', 9), by_model: [m('s'), m(null)] }, { ...ag('b', 'Triage agent', 5), by_model: [m('h')] }, { ...ag('c', 'Lead researcher', 3), by_model: [m('s')] }] };
  it('lists the agents that used a model, in the agent table order', () => {
    expect(usedBy(usage, 's')).toEqual(['LinkedIn drafter', 'Lead researcher']);
    expect(usedBy(usage, null)).toEqual(['LinkedIn drafter']);
  });
  it('shows four names and counts the rest', () => {
    expect(usedByText(['A', 'B', 'C', 'D', 'E', 'F'])).toBe('A, B, C, D and 2 more');
    expect(usedByText(['A', 'B'])).toBe('A, B');
  });
  it('puts "Model not reported" last and never drops it', () => {
    expect(modelsNullLast([m(null), m('s'), m('h')]).map((x) => x.model)).toEqual(['s', 'h', null]);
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
