import { describe, expect, it } from 'vitest';
import type { Entry, Person } from './model';
import { barsFor, fmtLeft, holidaysIn, legendFor, monthDays, shiftMonth, showLeftColumn } from './team-timeline-model';

const vac = (id: string, person: string, from: string, to: string, extra: Partial<Extract<Entry, { kind: 'vacation' }>> = {}): Entry => ({
  id,
  group: id,
  person,
  kind: 'vacation',
  from,
  to,
  ...extra,
});
const person = (id: string, extra: Partial<Person> = {}): Person => ({ id, name: id, holidays: [], ...extra });

describe('ticket #1447 — the team timeline', () => {
  const dec = monthDays('2026-12-01');

  it('a month has its own number of days, leap years included', () => {
    expect(dec).toHaveLength(31);
    expect(monthDays('2026-02-01')).toHaveLength(28);
    expect(monthDays('2028-02-01')).toHaveLength(29);
    expect(monthDays('2026-04-01')).toHaveLength(30);
  });

  it('moves a month at a time across a year end', () => {
    expect(shiftMonth('2026-12-01', 1)).toBe('2027-01-01');
    expect(shiftMonth('2026-01-01', -1)).toBe('2025-12-01');
  });

  it('draws only the person’s own bars, clipped to the month on screen', () => {
    const entries = [vac('a', 'dana', '2026-12-21', '2027-01-04'), vac('b', 'omar', '2026-12-21', '2026-12-22'), vac('c', 'dana', '2026-11-02', '2026-11-05')];
    const bars = barsFor(entries, 'dana', dec);
    // The one that runs over New Year is cut at the 31st; the November one is not on this month at all.
    expect(bars.map((b) => [b.key, b.from, b.to])).toEqual([['a', 21, 31]]);
    // The hover text still names the real first and last day.
    expect(bars[0]).toMatchObject({ start: '2026-12-21', end: '2027-01-04' });
  });

  it('keeps a bar that starts before the month and ends inside it', () => {
    expect(barsFor([vac('a', 'dana', '2026-11-28', '2026-12-02')], 'dana', dec).map((b) => [b.from, b.to])).toEqual([[1, 2]]);
  });

  it('a half day is half a cell, and only a single day can be one', () => {
    const [b] = barsFor([vac('a', 'dana', '2026-12-23', '2026-12-23', { half: 'pm' })], 'dana', dec);
    expect(b).toMatchObject({ from: 23, to: 23, half: 'pm' });
    const [r] = barsFor([vac('r', 'dana', '2026-12-23', '2026-12-24', { half: 'am' })], 'dana', dec);
    expect(r!.half).toBeUndefined();
  });

  it('a swap draws only its day off (the day worked is not an absence); pending shows', () => {
    const entries: Entry[] = [
      { id: 's:o0', group: 's', person: 'dana', kind: 'off', day: '2026-12-10', pair: 's:w0', status: 'pending' },
      { id: 's:w0', group: 's', person: 'dana', kind: 'work', day: '2026-12-12', pair: 's:o0', status: 'pending' },
    ];
    expect(barsFor(entries, 'dana', dec).map((b) => [b.look, b.from, b.pending])).toEqual([
      ['swap-off', 10, true],
    ]);
  });

  it('draws sick, unpaid and named leave as what they are, not as a vacation', () => {
    const looks = barsFor(
      [vac('a', 'dana', '2026-12-01', '2026-12-01', { leave: 'sick' }), vac('b', 'dana', '2026-12-02', '2026-12-02', { leave: 'unpaid' }), vac('c', 'dana', '2026-12-03', '2026-12-03', { leave: 'custom' }), vac('d', 'dana', '2026-12-04', '2026-12-04')],
      'dana',
      dec,
    ).map((b) => b.look);
    expect(looks).toEqual(['sick', 'unpaid', 'custom', 'vacation']);
  });

  it('holidays are the person’s own, inside this month only', () => {
    const p = person('leah', { holidays: [{ date: '2026-12-08', name: 'Immaculate Conception' }, { date: '2027-01-01', name: 'New Year' }] });
    expect([...holidaysIn(p, dec)]).toEqual([[8, 'Immaculate Conception']]);
  });

  it('shows the Left column only when every row has a balance (an admin), never a column of one number', () => {
    expect(showLeftColumn([])).toBe(false);
    expect(showLeftColumn([person('me', { daysLeft: 11 }), person('dana')])).toBe(false);
    expect(showLeftColumn([person('me', { daysLeft: 11 }), person('dana', { daysLeft: 0 })])).toBe(true);
    // Zero is a balance, not an absence.
    expect(showLeftColumn([person('dana', { daysLeft: 0 })])).toBe(true);
  });

  it('writes a balance as a whole number or with its half, negatives included', () => {
    expect([fmtLeft(11), fmtLeft(17.5), fmtLeft(0), fmtLeft(-2)]).toEqual(['11', '17.5', '0', '-2']);
  });

  it('the legend names the rarer bars only when one is on screen', () => {
    expect(legendFor([])).toEqual({ named: false, swap: false, pending: false, half: false });
    const bars = barsFor([vac('a', 'dana', '2026-12-03', '2026-12-03', { leave: 'custom', status: 'pending', half: 'am' })], 'dana', dec);
    expect(legendFor(bars)).toEqual({ named: true, swap: false, pending: true, half: true });
  });

  it('several pairs more than a week apart: one single-day bar per day off, none for the days worked', () => {
    const entries: Entry[] = [
      { id: 'g:o0', group: 'g', person: 'dana', kind: 'off', day: '2026-12-22', pair: 'g:w0' },
      { id: 'g:w0', group: 'g', person: 'dana', kind: 'work', day: '2026-12-05', pair: 'g:o0' },
      { id: 'g:o1', group: 'g', person: 'dana', kind: 'off', day: '2026-12-28', pair: 'g:w1' },
      { id: 'g:w1', group: 'g', person: 'dana', kind: 'work', day: '2026-12-12', pair: 'g:o1' },
    ];
    expect(barsFor(entries, 'dana', dec).map((b) => [b.look, b.from, b.to])).toEqual([['swap-off', 22, 22], ['swap-off', 28, 28]]);
  });
});
