import { describe, expect, it } from 'vitest';
import type { TimeOffCalendar } from '@storyos/schemas';
import { peopleOf } from './time-off-data';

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
});
