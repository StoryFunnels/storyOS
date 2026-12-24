import { describe, expect, it } from 'vitest';
import { whoIsOut } from './home-out';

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
  it('a swap day is not a range and is left out; a person is named once', () => {
    const r = whoIsOut(cal([{ id: 's', user_id: 'u1', kind: 'swap', pairs: [] }, b('u2', '2026-12-20', '2026-12-25'), b('u2', '2026-12-24', '2026-12-31')]), '2026-12-24');
    expect(r.today.map((t) => t.name)).toEqual(['Ben']);
  });
  it('carries no kind of leave and no balance', () => {
    const r = whoIsOut(cal([b('u1', '2026-12-24', '2026-12-24', { kind: 'sick' })]), '2026-12-24');
    expect(JSON.stringify(r)).not.toMatch(/sick|vacation|days_left|booked/);
  });
  it('nobody out and nothing booked is empty, not an error', () => {
    expect(whoIsOut(cal([]), '2026-12-24')).toEqual({ today: [], next: null });
  });
});
