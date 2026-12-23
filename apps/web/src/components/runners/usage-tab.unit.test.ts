import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BudgetDto } from '@/lib/runners/budget';
import { BudgetCellView, OwnAccountBlock, budgetMetric } from './usage-tab';

/** Ievgen's condition (ticket #1502, 23 Dec): it must be VISIBLE and CLEAR that this is not StoryOS's usage. Not grey, not a tooltip. */
describe('the own-account statement', () => {
  const html = renderToStaticMarkup(createElement(OwnAccountBlock));
  it('says the usage is on the customer’s own AI account, not on StoryOS, and that StoryOS does not charge for it', () => {
    expect(html).toContain('This is what your agents used on your own AI account, not on StoryOS.');
    expect(html).toContain('StoryOS doesn’t charge for it.');
    expect(html).toContain('an estimate, not a bill');
  });
  it('is body-size ink: no tooltip, no muted grey, no small text', () => {
    expect(html).not.toMatch(/title="/);
    expect(html).not.toMatch(/text-muted|text-label|text-faint/);
    expect(html).toContain('text-body');
    expect(html).toContain('text-ink');
  });
});

const m = (o: Partial<{ limit: number | null; used: number | null; percent: number | null; state: string }> = {}) => ({ limit: null, used: 0, percent: null, state: 'unlimited', ...o });
const budget = (o: Record<string, unknown>): BudgetDto =>
  ({
    agent: { id: 'a', name: 'A' },
    limits: { tokens: null, runs: null },
    period: { key: 'm', starts_at: '2026-12-01T00:00:00Z', resets_at: '2027-01-01T00:00:00Z' },
    tokens: { ...m(), measurement: 'full', unmeasured_runs: 0 },
    runs: m(),
    state: 'none',
    paused_reason: null,
    resumes_at: null,
    ...o,
  }) as unknown as BudgetDto;

describe('the budget column reads the existing budget, it does not set one', () => {
  it('says "No budget" when none is set', () => {
    expect(budgetMetric(budget({}))).toBeNull();
    expect(renderToStaticMarkup(createElement(BudgetCellView, { budget: budget({}) }))).toContain('No budget');
  });
  it('shows the metric that paused the agent, with its Paused chip', () => {
    const b = budget({ state: 'paused', paused_reason: 'runs', limits: { tokens: null, runs: 30 }, runs: m({ limit: 30, used: 30, percent: 100, state: 'paused' }) });
    const html = renderToStaticMarkup(createElement(BudgetCellView, { budget: b }));
    expect(html).toContain('Paused: used its 30 runs');
    expect(html).toContain('>Paused<');
  });
  it('shows the metric over 80%, with its chip', () => {
    const b = budget({ state: 'warning', limits: { tokens: 3_000_000, runs: null }, tokens: { ...m({ limit: 3_000_000, used: 2_410_000, percent: 80, state: 'warning' }), measurement: 'full', unmeasured_runs: 0 } });
    expect(budgetMetric(b)?.label).toBe('Tokens');
    expect(renderToStaticMarkup(createElement(BudgetCellView, { budget: b }))).toContain('Over 80%');
  });
  it('shows runs against their cap when all is well', () => {
    const b = budget({ state: 'ok', limits: { tokens: null, runs: 80 }, runs: m({ limit: 80, used: 44, percent: 55, state: 'ok' }) });
    expect(renderToStaticMarkup(createElement(BudgetCellView, { budget: b }))).toContain('Runs 44 of 80');
  });
});
