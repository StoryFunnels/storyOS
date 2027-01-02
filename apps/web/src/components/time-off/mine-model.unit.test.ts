import { describe, expect, it } from 'vitest';
import { DEFAULT_COUNTING, type Entry } from './model';
import { balanceLine, daysOf, fmtDays, mineRows } from './mine-model';

const vac = (id: string, person: string, from: string, to: string, extra: object = {}): Entry => ({ id, group: id, person, kind: 'vacation', from, to, ...extra }) as Entry;

describe('mineRows', () => {
  const e = [
    vac('a', 'me', '2027-01-25', '2027-01-29', { status: 'pending', requestNote: 'Trip' }),
    vac('b', 'me', '2027-01-04', '2027-01-05'),
    vac('c', 'them', '2027-01-26', '2027-01-26'),
    vac('d', 'me', '2026-12-28', '2026-12-29'),
  ];
  const r = mineRows(e, 'me', DEFAULT_COUNTING, '2027-01-11', 2027);
  it('coming up is mine only, taken is this year only and newest first', () => {
    expect(r.coming.map((x) => x.id)).toEqual(['a']);
    expect(r.taken.map((x) => x.id)).toEqual(['b']);
  });
  it('carries the days, the note and whether it waits', () => {
    expect(r.coming[0]).toMatchObject({ days: 5, pending: true, note: 'Trip' });
  });
  it('a half day is half, a weekend is none', () => {
    expect(daysOf(DEFAULT_COUNTING, '2027-01-18', '2027-01-18', 'am')).toBe(0.5);
    expect(daysOf(DEFAULT_COUNTING, '2027-01-16', '2027-01-17')).toBe(0);
  });
});

describe('balanceLine', () => {
  const o = { allowance: 24, carried: 3, used: 2, booked: 0.5, requested: 10, year: 2027, approver: 'Leah', empty: false };
  it('says what waits and that it is not counted', () => expect(balanceLine(o)).toBe('24 a year + 3 carried over from 2026 · 2½ used or booked · 10 more waiting for Leah, not counted yet'));
  it('leaves out what is zero', () => expect(balanceLine({ ...o, carried: 0, requested: 0 })).toBe('24 a year · 2½ used or booked'));
  it('first-time wording when nothing is booked', () => expect(balanceLine({ ...o, empty: true })).toBe('Nothing booked yet. You have 24 days a year and 3 carried over from 2026.'));
});

describe('fmtDays', () => {
  it('is singular up to one day', () => {
    expect([0.5, 1, 1.5, 2].map(fmtDays)).toEqual(['½ day', '1 day', '1½ days', '2 days']);
  });
});
