import { describe, expect, it } from 'vitest';
import type { TimeOffCalendar } from '@storyos/schemas';
import { peopleOf } from './time-off-data';
import { fromBookings } from './model';
import { requestKindName } from './requests-page';
import { leaveLabel } from './month-grid';

type P = TimeOffCalendar['people'][number];
const person = (over: Partial<P>): P => ({ user_id: 'u', name: 'Omar Haddad', carried_over: 3, days_left: 17.5, holidays: [], ...over }) as P;
const cal = (people: P[]) => ({ people }) as unknown as TimeOffCalendar;

describe('peopleOf (ticket #1457): what the calendar carries per person', () => {
  it('keeps each person\'s holidays, with the name the server chose (an admin-added day is "Day off")', () => {
    const [o] = peopleOf(cal([person({ holidays: [{ date: '2026-12-25', name: 'Christmas' }, { date: '2026-06-05', name: 'Day off' }] })]));
    expect(o!.holidays).toEqual([{ date: '2026-12-25', name: 'Christmas' }, { date: '2026-06-05', name: 'Day off' }]);
  });
  it('carries used and booked where the server sent them, and leaves them absent where it did not (a teammate, for a member)', () => {
    const [mine, theirs] = peopleOf(cal([person({ user_id: 'me', used: 9.5, booked: 2 }), person({ user_id: 'them' })]));
    expect([mine!.used, mine!.booked]).toEqual([9.5, 2]);
    expect(theirs!.used).toBeUndefined();
    expect(theirs!.booked).toBeUndefined();
  });
  it('a person without a holidays list (an older response) has none, not a crash', () => {
    const p = person({}) as unknown as Record<string, unknown>;
    delete p.holidays;
    expect(peopleOf(cal([p as unknown as P]))[0]!.holidays).toEqual([]);
  });
  it('a teammate row has no carried-over, not a 0 (ticket #1459: a member never reads another person\'s balance)', () => {
    const t = person({ user_id: 'them' }) as unknown as Record<string, unknown>;
    for (const k of ['carried_over', 'days_left', 'used', 'booked', 'requested']) delete t[k];
    const [p] = peopleOf(cal([t as unknown as P]));
    expect(p!.carriedOver).toBeUndefined();
    expect([p!.used, p!.booked]).toEqual([undefined, undefined]);
  });
});

describe('a teammate\'s away day (ticket #1459)', () => {
  it('reads "Away", never the kind it hides, and is never something I save', () => {
    const [e] = fromBookings([{ id: 'b', user_id: 'them', kind: 'away', start: '2026-12-21', end: '2026-12-22' } as never]);
    expect(leaveLabel(e as never)).toBe('Away');
    expect(leaveLabel({ ...(e as object), half: 'am' } as never)).toBe('Away · AM');
  });
});

describe('requestKindName (ticket #1462)', () => {
  it('names a custom leave by its type, falls back to "Leave" when the type is gone, and keeps the other kinds\' words', () => {
    const types = [{ id: 't1', name: 'Study leave' }];
    expect(requestKindName({ kind: 'custom', leave_type_id: 't1' }, types)).toBe('Study leave');
    expect(requestKindName({ kind: 'custom', leave_type_id: 'gone' }, types)).toBe('Leave');
    expect(requestKindName({ kind: 'sick' }, types)).toBe('Sick leave');
    expect(requestKindName({ kind: 'swap' }, types)).toBe('Day off swap');
  });
});

describe("a teammate's real leave kind (ticket #1460)", () => {
  it('reads as what it is: Sick, Unpaid and the admin\'s own name for a custom leave, with the half day', () => {
    const [sick, unpaid, custom, half] = fromBookings([
      { id: 'a', user_id: 'them', kind: 'sick', start: '2026-12-21', end: '2026-12-21' },
      { id: 'b', user_id: 'them', kind: 'unpaid', start: '2026-12-22', end: '2026-12-22' },
      { id: 'c', user_id: 'them', kind: 'custom', leave_type_id: 't1', start: '2026-12-23', end: '2026-12-24' },
      { id: 'd', user_id: 'them', kind: 'sick', start: '2026-12-28', end: '2026-12-28', half_day: 'pm' },
    ] as never) as Parameters<typeof leaveLabel>[0][];
    const types = [{ id: 't1', name: 'Study leave' }];
    expect(leaveLabel(sick!, types)).toBe('Sick');
    expect(leaveLabel(unpaid!, types)).toBe('Unpaid');
    expect(leaveLabel(custom!, types)).toBe('Study leave');
    expect(leaveLabel(half!, types)).toBe('Sick · PM');
  });
});
