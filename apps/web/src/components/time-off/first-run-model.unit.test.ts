import { describe, expect, it } from 'vitest';
import { FIRST_RUN_DEFAULT, allowanceValid, planOf, stepReady, stepSummary } from './first-run-model';

describe('first-run plan', () => {
  it('turns Time off on, with approvals as chosen', () => {
    expect(planOf(FIRST_RUN_DEFAULT, ['a']).workspace).toEqual({ time_off: true, time_off_approvals: false });
  });
  it('gives everyone but the approver that approver, and only when approvals are on', () => {
    const on = { ...FIRST_RUN_DEFAULT, approvals: true, approverId: 'm' };
    expect(planOf(on, ['a', 'm', 'b']).approverFor).toEqual(['a', 'b']);
    expect(planOf({ ...on, approvals: false }, ['a', 'm']).approverFor).toEqual([]);
    expect(planOf({ ...on, approverId: null }, ['a', 'm']).approverFor).toEqual([]);
  });
  it('carries the allowance, carry over and country into the terms', () => {
    expect(planOf({ ...FIRST_RUN_DEFAULT, allowance: 25.5, carryOver: false, country: 'UA' }, []).terms).toEqual({ country: 'UA', allowance_days: 25.5, carry_over: false });
  });
  it('checks the allowance the way the server does: 0 to 366 in halves', () => {
    expect([24, 0, 366, 24.5].every(allowanceValid)).toBe(true);
    expect([-1, 367, 24.25, Number.NaN].some(allowanceValid)).toBe(false);
  });
  it('words the finished steps', () => {
    const n = () => 'Ukraine';
    expect(stepSummary(0, FIRST_RUN_DEFAULT, n, null)).toBe('24 days, carry over on');
    expect(stepSummary(1, { ...FIRST_RUN_DEFAULT, country: 'UA', countryChosen: true }, n, null)).toBe('Ukraine');
    expect(stepSummary(1, { ...FIRST_RUN_DEFAULT, countryChosen: true }, n, null)).toBe('No public holidays');
    expect(stepSummary(1, FIRST_RUN_DEFAULT, n, null)).toBe('Not answered yet');
    expect(stepSummary(2, { ...FIRST_RUN_DEFAULT, approvals: true }, n, 'Maya')).toBe('Yes, Maya approves');
    expect(stepSummary(2, FIRST_RUN_DEFAULT, n, null)).toBe('No approval');
  });

  it('Next on the holiday step needs an answer, a country or None, so nothing is stored unasked', () => {
    expect(stepReady(1, FIRST_RUN_DEFAULT)).toBe(false);
    expect(stepReady(1, { ...FIRST_RUN_DEFAULT, countryChosen: true })).toBe(true);
    expect(stepReady(0, { ...FIRST_RUN_DEFAULT, allowance: -1 })).toBe(false);
    expect(stepReady(2, FIRST_RUN_DEFAULT)).toBe(true);
  });
});
