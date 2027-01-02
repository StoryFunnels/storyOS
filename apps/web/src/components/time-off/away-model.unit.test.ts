import { describe, expect, it } from 'vitest';
import type { Entry } from './model';
import { awayOn, backOn, bucketsOf, spansOf, type Span } from './away-model';

const vac = (id: string, person: string, from: string, to: string, extra: Partial<Entry> = {}): Entry => ({ id, group: id, person, kind: 'vacation', from, to, ...extra }) as Entry;
const span = (id: string, from: string, to: string): Span => ({ id, person: id, from, to, kind: 'vacation', pending: false });

describe('spansOf', () => {
  it('a swap shows only its day off (never the day worked), and pending carries over', () => {
    const e: Entry[] = [
      { id: 'a:o0', group: 'a', person: 'tom', kind: 'off', day: '2027-01-15', status: 'pending' },
      { id: 'a:w0', group: 'a', person: 'tom', kind: 'work', day: '2027-01-09', status: 'pending' },
      vac('b', 'ana', '2027-01-11', '2027-01-11', { leave: 'sick' }),
    ];
    const s = spansOf(e);
    expect(s.map((x) => [x.id, x.kind, x.from, x.to, x.pending])).toEqual([['b', 'sick', '2027-01-11', '2027-01-11', false], ['a:o0', 'swap', '2027-01-15', '2027-01-15', true]]);
  });
});

describe('bucketsOf (today = Mon 11 Jan 2027)', () => {
  const today = '2027-01-11';
  it('always lists this week and next week, even when nobody is away', () => {
    const b = bucketsOf([], today);
    expect(b.map((x) => x.label)).toEqual(['This week', 'Next week']);
    expect(b[0]).toMatchObject({ from: '2027-01-11', to: '2027-01-17' });
  });
  it('puts each booking in every bucket it touches, and names later months', () => {
    const b = bucketsOf([span('now', '2027-01-12', '2027-01-13'), span('long', '2027-01-25', '2027-02-05')], today);
    expect(b.map((x) => [x.label, x.spans.map((s) => s.id)])).toEqual([
      ['This week', ['now']], ['Next week', []], ['Later in January', ['long']], ['February', ['long']],
    ]);
  });
  it('leaves past time off out', () => {
    expect(bucketsOf([span('old', '2026-12-20', '2027-01-08')], today).every((x) => x.spans.length === 0)).toBe(true);
  });
  it('a booking on the last day of a week stays in that week, not the next', () => {
    const b = bucketsOf([span('fri', '2027-01-15', '2027-01-15'), span('mon', '2027-01-18', '2027-01-18')], today);
    expect(b[0]!.spans.map((s) => s.id)).toEqual(['fri']);
    expect(b[1]!.spans.map((s) => s.id)).toEqual(['mon']);
  });
});

describe('backOn / awayOn', () => {
  it('skips the weekend', () => expect(backOn('2027-01-29')).toBe('2027-02-01'));
  it('is nobody on a weekend day', () => {
    expect(awayOn([span('x', '2027-01-15', '2027-01-18')], '2027-01-16')).toEqual([]);
    expect(awayOn([span('x', '2027-01-15', '2027-01-18')], '2027-01-18')).toHaveLength(1);
  });

  it('a pair more than a week apart, and several pairs: each day off is its own one-day entry, nothing in between', () => {
    const e: Entry[] = [
      { id: 'g:o0', group: 'g', person: 'tom', kind: 'off', day: '2027-01-19', pair: 'g:w0', status: 'pending' },
      { id: 'g:w0', group: 'g', person: 'tom', kind: 'work', day: '2027-01-10', pair: 'g:o0', status: 'pending' },
      { id: 'g:o1', group: 'g', person: 'tom', kind: 'off', day: '2027-02-05', pair: 'g:w1', status: 'pending' },
      { id: 'g:w1', group: 'g', person: 'tom', kind: 'work', day: '2027-02-20', pair: 'g:o1', status: 'pending' },
    ];
    expect(spansOf(e).map((x) => [x.kind, x.from, x.to])).toEqual([['swap', '2027-01-19', '2027-01-19'], ['swap', '2027-02-05', '2027-02-05']]);
  });
});
