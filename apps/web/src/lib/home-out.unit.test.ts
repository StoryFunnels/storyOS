import { describe, expect, it } from 'vitest';
import { backLine, backWords, localToday, whoIsOut, weekdayOf } from './home-out';

const people = [
  { user_id: 'u1', name: 'Ana' },
  { user_id: 'u2', name: 'Ben' },
  { user_id: 'u3', name: 'Cy' },
] as never;
const b = (user_id: string, start: string, end: string, o: Record<string, unknown> = {}) => ({ id: `${user_id}${start}`, user_id, kind: 'vacation', start, end, ...o });
const cal = (bookings: unknown[]) => ({ people, bookings }) as never;

describe('Who is out on Home (ticket #1551)', () => {
  it('names who is off today with the last day, and the next person off', () => {
    const r = whoIsOut(cal([b('u1', '2026-12-23', '2026-12-26'), b('u2', '2026-12-30', '2027-01-02')]), '2026-12-24');
    expect(r.today).toEqual([{ name: 'Ana', until: '2026-12-26' }]);
    expect(r.next).toEqual({ name: 'Ben', from: '2026-12-30' });
  });
  it('a request still waiting or declined is not "out"; an approved one and one with no status are', () => {
    const r = whoIsOut(cal([b('u1', '2026-12-24', '2026-12-24', { status: 'pending' }), b('u2', '2026-12-24', '2026-12-24', { status: 'declined' }), b('u3', '2026-12-24', '2026-12-24', { status: 'approved' })]), '2026-12-24');
    expect(r.today.map((t) => t.name)).toEqual(['Cy']);
  });
  it('a person is named once; a swap with no pairs adds nobody', () => {
    const r = whoIsOut(cal([{ id: 's', user_id: 'u1', kind: 'swap', pairs: [] }, b('u2', '2026-12-20', '2026-12-25'), b('u2', '2026-12-24', '2026-12-31')]), '2026-12-24');
    expect(r.today.map((t) => t.name)).toEqual(['Ben']);
  });
  it('a swap counts by its day off only: out on that day, not on the day worked or between; the next off is a day off', () => {
    const swap = (status?: string) => ({ id: 's', user_id: 'u1', kind: 'swap', pairs: [{ off: '2027-01-19', work: '2027-01-02' }, { off: '2027-02-05', work: '2027-02-20' }], ...(status ? { status } : {}) });
    expect(whoIsOut(cal([swap()]), '2027-01-19').today).toEqual([{ name: 'Ana', until: '2027-01-19' }]);
    expect(whoIsOut(cal([swap()]), '2027-01-02').today).toEqual([]);
    expect(whoIsOut(cal([swap()]), '2027-01-10').today).toEqual([]);
    expect(whoIsOut(cal([swap()]), '2027-01-10').next).toEqual({ name: 'Ana', from: '2027-01-19' });
    expect(whoIsOut(cal([swap('pending')]), '2027-01-19').today).toEqual([]);
  });
  it('carries no kind of leave and no balance', () => {
    const r = whoIsOut(cal([b('u1', '2026-12-24', '2026-12-24', { kind: 'sick' })]), '2026-12-24');
    expect(JSON.stringify(r)).not.toMatch(/sick|vacation|days_left|booked/);
  });
  it('nobody out and nothing booked is empty, not an error', () => {
    expect(whoIsOut(cal([]), '2026-12-24')).toEqual({ today: [], next: null });
  });
});

describe('when someone is back (ticket #1551, Vera and Otto)', () => {
  const fmt = (iso: string) => `D:${iso}`;
  const line = (until: string, today: string, half?: 'am' | 'pm') => backLine(backWords({ until, ...(half ? { half } : {}) }, today), fmt);
  it('out only today, back tomorrow: "back tomorrow", never "back after Tomorrow"', () => {
    expect(line('2026-12-24', '2026-12-24')).toBe('back tomorrow'); // a Thursday
  });
  it('out several days: the first day after the last one, as a day name and a date', () => {
    expect(line('2026-12-26', '2026-12-24')).toBe('back Monday, D:2026-12-28'); // last day a Saturday: the weekend is not a working day
    expect(line('2026-12-30', '2026-12-24')).toBe('back Thursday, D:2026-12-31');
  });
  it('over a weekend: a booking that ends on a Friday is back on Monday', () => {
    expect(line('2026-12-25', '2026-12-25')).toBe('back Monday, D:2026-12-28'); // Friday today, last day Friday
    expect(line('2026-12-25', '2026-12-24')).toBe('back Monday, D:2026-12-28');
    expect(line('2026-12-28', '2026-12-28')).toBe('back tomorrow'); // out Monday, back Tuesday
  });
  it('a booking through a Sunday into the new week reads the Monday as tomorrow only when it is', () => {
    expect(line('2026-12-27', '2026-12-26')).toBe('back Monday, D:2026-12-28');
  });
  it('a half day says which half, and is not "back after" anything', () => {
    expect(line('2026-12-24', '2026-12-24', 'am')).toBe('out this morning');
    expect(line('2026-12-24', '2026-12-24', 'pm')).toBe('out this afternoon');
  });
  it('the half day reaches the row', () => {
    const people = [{ user_id: 'u1', name: 'Ana' }] as never;
    const r = whoIsOut({ people, bookings: [{ id: 'x', user_id: 'u1', kind: 'vacation', start: '2026-12-24', end: '2026-12-24', half_day: 'pm' }] } as never, '2026-12-24');
    expect(r.today).toEqual([{ name: 'Ana', until: '2026-12-24', half: 'pm' }]);
  });
  it('works across a month and year end', () => {
    expect(line('2026-12-31', '2026-12-31')).toBe('back tomorrow'); // Thursday to Friday, 1 Jan
    expect(backWords({ until: '2027-01-01' }, '2026-12-31')).toEqual({ kind: 'on', day: '2027-01-04', weekday: 'Monday' });
    expect(weekdayOf('2024-02-29')).toBe('Thursday');
  });
  it('"today" is the person\'s own calendar day, not the server\'s: late evening local time stays that day', () => {
    expect(localToday(new Date(2026, 11, 24, 23, 59))).toBe('2026-12-24');
    expect(localToday(new Date(2026, 11, 25, 0, 1))).toBe('2026-12-25');
    expect(localToday(new Date(2026, 0, 5, 12))).toBe('2026-01-05');
  });
});
