import { describe, expect, it } from 'vitest';
import type { TimeOffTerms } from '@storyos/schemas';
import { changeCount, copyPatch, draftOf, termsPatch, weekdaysWord } from './time-off-terms-model';

const terms = (over: Partial<TimeOffTerms> = {}): TimeOffTerms => ({
  country: null, allowance_days: 24, working_weekdays: [1, 2, 3, 4, 5], carry_over: true, added_holidays: [], removed_holidays: [], preset_years: null, approver_id: null, ...over,
});

describe('termsPatch (ticket #1433): one PATCH of only what changed', () => {
  it('an untouched draft is an empty patch', () => {
    expect(termsPatch(terms(), draftOf(terms()))).toEqual({});
    expect(changeCount(terms(), draftOf(terms()))).toBe(0);
  });
  it('carries only the changed keys', () => {
    const d = { ...draftOf(terms()), country: 'UA' as const, allowance: 20 };
    expect(termsPatch(terms(), d)).toEqual({ country: 'UA', allowance_days: 20 });
    expect(changeCount(terms(), d)).toBe(2);
  });
  it('weekday order does not matter, a real change does', () => {
    expect(termsPatch(terms(), { ...draftOf(terms()), weekdays: [5, 4, 3, 2, 1] })).toEqual({});
    expect(termsPatch(terms(), { ...draftOf(terms()), weekdays: [1, 2, 3, 4] })).toEqual({ working_weekdays: [1, 2, 3, 4] });
  });
  it('putting a holiday back (un-removing) is a change that sends the shorter list', () => {
    const s = terms({ removed_holidays: ['2026-06-28'] });
    const d = { ...draftOf(s), removed: [] };
    expect(termsPatch(s, d)).toEqual({ removed_holidays: [] });
    expect(changeCount(s, d)).toBe(1);
  });
  it('each added day counts one change', () => {
    const d = { ...draftOf(terms()), added: [{ date: '2026-06-05', name: 'Studio day' }, { date: '2026-06-06' }] };
    expect(changeCount(terms(), d)).toBe(2);
    expect(termsPatch(terms(), d).added_holidays).toHaveLength(2);
  });
  it('carry-over off is sent as false, not dropped', () => {
    expect(termsPatch(terms(), { ...draftOf(terms()), carryOver: false })).toEqual({ carry_over: false });
  });
});

describe('weekdaysWord', () => {
  it.each([[[1, 2, 3, 4, 5], 'Mon–Fri'], [[1, 2, 3, 4], 'Mon–Thu'], [[1, 3, 5], 'Mon, Wed, Fri'], [[2], 'Tue'], [[], 'No days']])('%j → %s', (d, w) => {
    expect(weekdaysWord(d as number[])).toBe(w);
  });
});

describe('copyPatch', () => {
  const from = terms({ country: 'UA', allowance_days: 22, working_weekdays: [1, 2, 3, 4], added_holidays: [{ date: '2026-06-05' }], removed_holidays: ['2026-06-28'] });
  it('copies only the chosen parts', () => {
    expect(copyPatch(from, ['allowance'])).toEqual({ allowance_days: 22 });
    expect(copyPatch(from, ['holidays'])).toEqual({ country: 'UA', added_holidays: [{ date: '2026-06-05' }], removed_holidays: ['2026-06-28'] });
  });
  it('copying nothing is an empty patch', () => expect(copyPatch(from, [])).toEqual({}));
});
