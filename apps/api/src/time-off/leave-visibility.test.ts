import { describe, expect, it } from 'vitest';
import type { TimeOffBooking } from '@storyos/schemas';
import { canSeeBalance, kindShownTo, bookingsVisibleTo } from './leave-visibility';

/**
 * Ticket #1455 - the ONE rule for who reads a teammate's balance and a teammate's leave kind. Pure: no database, no request.
 * The fixtures are the three viewers that matter (the person, an admin, a plain member) and every kind there is.
 */
const me = { userId: 'u-me', role: 'member' };
const admin = { userId: 'u-admin', role: 'admin' };
const mate = { userId: 'u-mate', role: 'member' };
const OWNER = 'u-me';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const range = (kind: 'vacation' | 'sick' | 'unpaid' | 'custom', extra: object = {}): TimeOffBooking =>
  ({ id: '11111111-1111-4111-8111-111111111111', user_id: OWNER, kind, start: '2027-03-01', end: '2027-03-03', ...extra }) as TimeOffBooking;
const swap = (): TimeOffBooking => ({
  id: '22222222-2222-4222-8222-222222222222',
  user_id: OWNER,
  kind: 'swap',
  pairs: [
    { off: '2027-03-05', work: '2027-03-06' },
    { off: '2027-03-12', work: '2027-03-13' },
  ],
});

describe('canSeeBalance: the person and an admin, nobody else', () => {
  it('the person themself and any admin', () => {
    expect(canSeeBalance(me, OWNER)).toBe(true);
    expect(canSeeBalance(admin, OWNER)).toBe(true);
  });
  it('a plain member viewing a teammate, and a guest, never', () => {
    expect(canSeeBalance(mate, OWNER)).toBe(false);
    expect(canSeeBalance({ userId: 'u-guest', role: 'guest' }, OWNER)).toBe(false);
  });
});

describe('kindShownTo', () => {
  it('a teammate of a member: a vacation is a vacation, everything else is "away"', () => {
    expect(kindShownTo(mate, OWNER, 'vacation')).toBe('vacation');
    for (const k of ['sick', 'unpaid', 'custom', 'swap'] as const) expect(kindShownTo(mate, OWNER, k), k).toBe('away');
  });
  it('the person themself and an admin read the real kind', () => {
    for (const k of ['vacation', 'sick', 'unpaid', 'custom', 'swap'] as const) {
      expect(kindShownTo(me, OWNER, k), k).toBe(k);
      expect(kindShownTo(admin, OWNER, k), k).toBe(k);
    }
  });
  it('allowTypes (the admin switch of ticket #1435) shows every real kind to everyone; the default is strict', () => {
    for (const k of ['sick', 'unpaid', 'custom', 'swap'] as const) {
      expect(kindShownTo(mate, OWNER, k, true), k).toBe(k);
      expect(kindShownTo(mate, OWNER, k, false), k).toBe('away');
      expect(kindShownTo(mate, OWNER, k), k).toBe('away');
    }
  });
});

describe('bookingsVisibleTo', () => {
  it('a teammate\'s sick leave is an "away" range with the same id, owner, days and half day, and nothing that names the kind', () => {
    const [b] = bookingsVisibleTo(mate, [range('sick', { half_day: 'am', start: '2027-03-01', end: '2027-03-01' })]);
    expect(b).toEqual({ id: '11111111-1111-4111-8111-111111111111', user_id: OWNER, kind: 'away', start: '2027-03-01', end: '2027-03-01', half_day: 'am' });
  });
  it('a teammate\'s custom leave loses its leave type (its name could say why)', () => {
    const [b] = bookingsVisibleTo(mate, [range('custom', { leave_type_id: '33333333-3333-4333-8333-333333333333' })]);
    expect(b).toMatchObject({ kind: 'away' });
    expect(b).not.toHaveProperty('leave_type_id');
    expect(JSON.stringify(b)).not.toContain('33333333');
  });
  it('a teammate\'s vacation is untouched, leave_type_id and all', () => {
    const v = range('vacation', { half_day: 'pm', start: '2027-03-01', end: '2027-03-01' });
    expect(bookingsVisibleTo(mate, [v])).toEqual([v]);
  });
  it('a teammate\'s swap becomes one "away" day per day OFF; the days worked back are not away and are not shown', () => {
    const out = bookingsVisibleTo(mate, [swap()]);
    expect(out.map((b) => [b.kind, 'start' in b ? b.start : null, 'end' in b ? b.end : null])).toEqual([
      ['away', '2027-03-05', '2027-03-05'],
      ['away', '2027-03-12', '2027-03-12'],
    ]);
    expect(new Set(out.map((b) => b.id)).size).toBe(2);
    for (const b of out) expect(b.id).toMatch(UUID);
    expect(JSON.stringify(out)).not.toContain('2027-03-06');
    expect(JSON.stringify(out)).not.toContain('pairs');
  });
  it('a masked swap keeps a pending status (a teammate sees a pending booking as pending today)', () => {
    const [b] = bookingsVisibleTo(mate, [{ ...swap(), status: 'pending' } as TimeOffBooking]);
    expect(b).toMatchObject({ kind: 'away', status: 'pending' });
  });
  it('the person themself and an admin get the very same bookings back', () => {
    const all = [range('vacation'), range('sick'), range('unpaid'), range('custom', { leave_type_id: '33333333-3333-4333-8333-333333333333' }), swap()];
    expect(bookingsVisibleTo(me, all)).toEqual(all);
    expect(bookingsVisibleTo(admin, all)).toEqual(all);
  });
  it('the viewer\'s OWN sick stays sick while a teammate\'s beside it is away: the owner is read per booking', () => {
    const own = { ...range('sick'), id: '44444444-4444-4444-8444-444444444444', user_id: 'u-mate' } as TimeOffBooking;
    const out = bookingsVisibleTo(mate, [own, range('sick')]);
    expect(out.map((b) => b.kind)).toEqual(['sick', 'away']);
  });
  it('allowTypes true: every booking is returned as it is', () => {
    const all = [range('sick'), range('unpaid'), swap()];
    expect(bookingsVisibleTo(mate, all, true)).toEqual(all);
  });
});
