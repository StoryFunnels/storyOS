import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { compactCount } from '@/lib/runners/budget';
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

describe('Dara’s check of the merged Usage tab (ticket #1523, 24 Dec)', () => {
  const paused = budget({ state: 'paused', paused_reason: 'runs', resumes_at: '2027-01-01T00:00:00Z', limits: { tokens: null, runs: 30 }, runs: m({ limit: 30, used: 30, percent: 100, state: 'paused' }) });
  it('a paused budget is a faint bar, never the healthy navy', () => {
    const html = renderToStaticMarkup(createElement(BudgetCellView, { budget: paused }));
    expect(html).toContain('bg-border-strong');
    expect(html).not.toContain('bg-primary');
  });
  it('a budget in good standing is still the navy bar, and over 80% still orange', () => {
    const ok = budget({ state: 'ok', limits: { tokens: null, runs: 40 }, runs: m({ limit: 40, used: 10, percent: 25, state: 'ok' }) });
    expect(renderToStaticMarkup(createElement(BudgetCellView, { budget: ok }))).toContain('bg-primary');
    const warn = budget({ state: 'warning', limits: { tokens: null, runs: 40 }, runs: m({ limit: 40, used: 35, percent: 87, state: 'warning' }) });
    expect(renderToStaticMarkup(createElement(BudgetCellView, { budget: warn }))).toContain('bg-warning');
  });
  it('the paused sentence keeps its date: "· resumes 1 Jan"', () => {
    expect(renderToStaticMarkup(createElement(BudgetCellView, { budget: paused }))).toMatch(/Paused: used its 30 runs · resumes 1 Jan/);
  });
  it('limits on neither metric read "No budget", never "Tokens 0 (no limit)"', () => {
    const none = budget({ state: 'ok' });
    expect(budgetMetric(none)).toBeNull();
    const html = renderToStaticMarkup(createElement(BudgetCellView, { budget: none }));
    expect(html).toContain('No budget');
    expect(html).not.toContain('no limit');
  });
  it('token figures are written as the Tokens column writes them: 2.41M of 3M', () => {
    const b = budget({ state: 'warning', limits: { tokens: 3_000_000, runs: null }, tokens: { ...m({ limit: 3_000_000, used: 2_410_000, percent: 80, state: 'warning' }), measurement: 'full', unmeasured_runs: 0 } });
    const html = renderToStaticMarkup(createElement(BudgetCellView, { budget: b }));
    expect(html).toContain('Tokens 2.41M of 3M');
    expect(html).not.toContain('2,410,000');
  });
  it('compactCount', () => {
    expect([940, 9_999, 10_000, 610_400, 2_410_000, 3_000_000].map(compactCount)).toEqual(['940', '9,999', '10k', '610.4k', '2.41M', '3M']);
  });
  it('Paused is a chip on a phone, with a border that is seen and ink that reads', () => {
    const html = renderToStaticMarkup(createElement(BudgetCellView, { budget: paused }));
    expect(html).toMatch(/border-border-strong[^"]*text-ink-secondary[^"]*">Paused</);
  });
});
