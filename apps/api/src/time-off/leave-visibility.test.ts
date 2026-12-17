import { describe, expect, it } from 'vitest';
import type { TimeOffBooking } from '@storyos/schemas';
import { canSeeBalance, kindShownTo, bookingsVisibleTo } from './leave-visibility';

/**
 * Ticket #1455 - the ONE rule for who reads a teammate's balance; ticket #1460 - and that a teammate's leave KIND is open to everyone. Pure:
 * no database, no request.
 * The fixtures are the three viewers that matter (the person, an admin, a plain member) and every kind there is.
 */
const me = { userId: 'u-me', role: 'member' };
const admin = { userId: 'u-admin', role: 'admin' };
const mate = { userId: 'u-mate', role: 'member' };
const OWNER = 'u-me';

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
  it('the person and an admin', () => {
    expect(canSeeBalance(me, OWNER)).toBe(true);
    expect(canSeeBalance(admin, OWNER)).toBe(true);
  });
  it('a teammate of a member, and a guest, do not', () => {
    expect(canSeeBalance(mate, OWNER)).toBe(false);
    expect(canSeeBalance({ userId: 'u-guest', role: 'guest' }, OWNER)).toBe(false);
  });
});

describe('kindShownTo (ticket #1460): the real kind, for every viewer', () => {
  it('a teammate of a member reads vacation, sick, unpaid, custom and swap as they are, never "away"', () => {
    for (const k of ['vacation', 'sick', 'unpaid', 'custom', 'swap'] as const) {
      expect(kindShownTo(mate, OWNER, k), k).toBe(k);
      expect(kindShownTo(me, OWNER, k), k).toBe(k);
      expect(kindShownTo(admin, OWNER, k), k).toBe(k);
    }
  });
});

describe('bookingsVisibleTo (ticket #1460)', () => {
  const all = [range('vacation'), range('sick', { half_day: 'am' }), range('unpaid'), range('custom', { leave_type_id: '33333333-3333-4333-8333-333333333333' }), swap()];
  it('a teammate\'s bookings come back untouched: same id, kind, days, half day, leave type and swap pairs', () => {
    expect(bookingsVisibleTo(mate, all)).toEqual(all);
    const [, sick, , custom, sw] = bookingsVisibleTo(mate, all);
    expect(sick).toMatchObject({ id: '11111111-1111-4111-8111-111111111111', kind: 'sick', half_day: 'am', start: '2027-03-01', end: '2027-03-03' });
    expect(custom).toMatchObject({ kind: 'custom', leave_type_id: '33333333-3333-4333-8333-333333333333' });
    expect(sw).toMatchObject({ kind: 'swap', pairs: [{ off: '2027-03-05', work: '2027-03-06' }, { off: '2027-03-12', work: '2027-03-13' }] });
  });
  it('a pending teammate booking keeps its kind and its status', () => {
    const [b] = bookingsVisibleTo(mate, [{ ...range('sick'), status: 'pending' } as TimeOffBooking]);
    expect(b).toMatchObject({ kind: 'sick', status: 'pending' });
  });
  it('the person and an admin read them as they are, and the order is kept', () => {
    expect(bookingsVisibleTo(me, all)).toEqual(all);
    expect(bookingsVisibleTo(admin, all)).toEqual(all);
    expect(bookingsVisibleTo(mate, [swap(), range('sick')]).map((b) => b.kind)).toEqual(['swap', 'sick']);
  });
});
