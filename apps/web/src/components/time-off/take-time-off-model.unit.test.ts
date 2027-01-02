import { describe, expect, it } from 'vitest';
import { DEFAULT_COUNTING, type Counting } from './model';
import { NO_PICK, blockedReason, costOf, pickDay, promptFor } from './take-time-off-model';

const label = (d: string) => d;

describe('pickDay: a tap selects the day that was tapped', () => {
  it('first tap is the first day; the second is the last day', () => {
    const a = pickDay(NO_PICK, '2027-01-18');
    expect(a).toEqual({ from: '2027-01-18', to: '2027-01-18', end: 'to' });
    expect(pickDay(a, '2027-01-22')).toEqual({ from: '2027-01-18', to: '2027-01-22', end: 'done' });
  });
  it('tapping the first day again is one day', () => {
    expect(pickDay(pickDay(NO_PICK, '2027-01-18'), '2027-01-18')).toEqual({ from: '2027-01-18', to: '2027-01-18', end: 'done' });
  });
  it('a last day before the first swaps them', () => {
    expect(pickDay(pickDay(NO_PICK, '2027-01-22'), '2027-01-18')).toEqual({ from: '2027-01-18', to: '2027-01-22', end: 'done' });
  });
  it('a tap with both set starts again at the tapped day, never at a neighbouring one', () => {
    const done = { from: '2027-01-18', to: '2027-01-22', end: 'done' as const };
    expect(pickDay(done, '2027-02-15')).toEqual({ from: '2027-02-15', to: '2027-02-15', end: 'to' });
  });
  it('picking the first-day end back up keeps a later last day, and moves it when the new first day is after it', () => {
    expect(pickDay({ from: '2027-01-18', to: '2027-01-22', end: 'from' }, '2027-01-19')).toEqual({ from: '2027-01-19', to: '2027-01-22', end: 'to' });
    expect(pickDay({ from: '2027-01-18', to: '2027-01-22', end: 'from' }, '2027-02-01')).toEqual({ from: '2027-02-01', to: '2027-02-01', end: 'to' });
  });
});

describe('costOf', () => {
  const names = { '2027-01-01': "New Year's Day" };
  it('counts working days only', () => {
    expect(costOf('2027-01-18', '2027-01-24', DEFAULT_COUNTING, {}, false)).toMatchObject({ days: 5, none: false, why: null });
  });
  it('a single half day is 0.5, a range ignores the half', () => {
    expect(costOf('2027-01-18', '2027-01-18', DEFAULT_COUNTING, {}, true).days).toBe(0.5);
    expect(costOf('2027-01-18', '2027-01-19', DEFAULT_COUNTING, {}, true).days).toBe(2);
  });
  it('a holiday only: nothing counted, and it says which holiday', () => {
    const c: Counting = { weekdays: [1, 2, 3, 4, 5], holidays: new Set(['2027-01-01']) };
    const r = costOf('2027-01-01', '2027-01-01', c, names, false);
    expect(r.none).toBe(true);
    expect(r.why).toContain("New Year's Day");
  });
  it('a weekend only: nothing counted, and it says weekend', () => {
    const r = costOf('2027-01-16', '2027-01-17', DEFAULT_COUNTING, {}, false);
    expect(r.none).toBe(true);
    expect(r.why).toContain('weekend');
  });
  it('holiday plus weekend is named together', () => {
    const c: Counting = { weekdays: [1, 2, 3, 4, 5], holidays: new Set(['2027-01-01']) };
    expect(costOf('2027-01-01', '2027-01-03', c, names, false).why).toMatch(/New Year's Day and a weekend/);
  });
  it('someone who works the weekend has it counted, so it is not refused', () => {
    const c: Counting = { weekdays: [1, 2, 3, 4, 5, 6, 7], holidays: new Set() };
    expect(costOf('2027-01-16', '2027-01-17', c, {}, false)).toMatchObject({ days: 2, none: false });
  });
  it('someone who works the holiday weekday but has no holiday is not refused', () => {
    expect(costOf('2027-01-01', '2027-01-01', DEFAULT_COUNTING, {}, false).days).toBe(1);
  });
});

describe('blockedReason', () => {
  const ok = costOf('2027-01-18', '2027-01-18', DEFAULT_COUNTING, {}, false);
  it('lets a normal pick through', () => expect(blockedReason({ from: '2027-01-18', to: '2027-01-18', end: 'done' }, ok, false)).toBeNull());
  it('refuses nothing picked, an overlap, and a zero-day pick', () => {
    expect(blockedReason(NO_PICK, null, false)).toMatch(/first/);
    expect(blockedReason({ from: '2027-01-18', to: '2027-01-18', end: 'done' }, ok, true)).toMatch(/already/);
    const zero = costOf('2027-01-16', '2027-01-17', DEFAULT_COUNTING, {}, false);
    expect(blockedReason({ from: '2027-01-16', to: '2027-01-17', end: 'done' }, zero, false)).toBe(zero.why);
  });
});

describe('promptFor', () => {
  it('walks the steps', () => {
    expect(promptFor(NO_PICK, label)).toBe('Tap your first day');
    expect(promptFor({ from: 'A', to: 'A', end: 'to' }, label)).toContain('Now tap your last day');
    expect(promptFor({ from: 'A', to: 'B', end: 'done' }, label)).toContain('start again');
  });
});
