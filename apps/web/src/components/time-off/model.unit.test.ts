import { describe, expect, it } from 'vitest';
import type { TimeOffBooking } from '@storyos/schemas';
import { DEFAULT_COUNTING, countedDays, diffBookings, fromBookings, inverseOf, newSwap, newVacation, toBookingInput, vacationUse, without, type Entry } from './model';

/**
 * Time off (ticket #1404): the calendar commits "every entry at once", and diffBookings turns that into the API calls. A wrong
 * diff loses a booking silently (a change sent as remove + create that fails halfway) or writes a teammate's, so the cases
 * below include what it must NOT send.
 */
const ME = 'u-me';
const MATE = 'u-mate';
const server: TimeOffBooking[] = [
  { id: 'b-vac', user_id: ME, kind: 'vacation', start: '2027-03-01', end: '2027-03-05' },
  { id: 'b-swap', user_id: ME, kind: 'swap', pairs: [{ off: '2027-04-02', work: '2027-04-03' }, { off: '2027-04-09', work: '2027-04-10' }] },
  { id: 'b-mate', user_id: MATE, kind: 'vacation', start: '2027-03-01', end: '2027-03-05' },
];
const seen = fromBookings(server);
const group = (entries: Entry[], id: string) => entries.filter((e) => e.group === id);

describe('bookings ↔ entries', () => {
  it('a vacation is one entry and a swap two per pair, each half pointing at the other', () => {
    expect(group(seen, 'b-vac')).toEqual([{ id: 'b-vac', group: 'b-vac', person: ME, kind: 'vacation', from: '2027-03-01', to: '2027-03-05' }]);
    const swap = group(seen, 'b-swap');
    expect(swap).toHaveLength(4);
    const off = swap.find((e) => e.kind === 'off' && e.day === '2027-04-02')!;
    expect(swap.find((e) => e.id === (off as { pair?: string }).pair)).toMatchObject({ kind: 'work', day: '2027-04-03' });
  });

  it('round-trips back to what the API holds', () => {
    expect(toBookingInput(group(seen, 'b-vac'))).toEqual({ kind: 'vacation', start: '2027-03-01', end: '2027-03-05' });
    expect(toBookingInput(group(seen, 'b-swap'))).toEqual({ kind: 'swap', pairs: server[1]!.kind === 'swap' ? server[1]!.pairs : [] });
  });

  it('a swap with no complete pair left is nothing to save', () => {
    expect(toBookingInput(newSwap(ME, ['2027-05-03'], []))).toBeNull();
  });
});

describe('diffBookings', () => {
  it('nothing changed → nothing sent', () => {
    expect(diffBookings(seen, [...seen], ME)).toEqual([]);
  });

  it('a new vacation is created', () => {
    expect(diffBookings(seen, [...seen, ...newVacation(ME, '2027-06-07', '2027-06-11')], ME)).toEqual([
      { op: 'create', input: { kind: 'vacation', start: '2027-06-07', end: '2027-06-11' } },
    ]);
  });

  it('Change dates keeps the booking: one replace, never a remove and a create', () => {
    const next = [...seen.filter((e) => e.group !== 'b-vac'), ...newVacation(ME, '2027-03-02', '2027-03-06', 'b-vac')];
    expect(diffBookings(seen, next, ME)).toEqual([
      {
        op: 'replace',
        id: 'b-vac',
        input: { kind: 'vacation', start: '2027-03-02', end: '2027-03-06' },
        was: { kind: 'vacation', start: '2027-03-01', end: '2027-03-05' },
      },
    ]);
  });

  it('removing one pair of a swap replaces the swap with the pair that is left; removing the last removes it', () => {
    const pair = group(seen, 'b-swap').filter((e) => e.kind !== 'vacation' && (e.day === '2027-04-02' || e.day === '2027-04-03'));
    const once = without(seen, pair.map((e) => e.id));
    expect(diffBookings(seen, once, ME)).toMatchObject([
      { op: 'replace', id: 'b-swap', input: { kind: 'swap', pairs: [{ off: '2027-04-09', work: '2027-04-10' }] } },
    ]);
    const twice = without(once, group(once, 'b-swap').map((e) => e.id));
    expect(diffBookings(seen, twice, ME)).toMatchObject([{ op: 'remove', id: 'b-swap' }]);
  });

  it("never touches a teammate's booking, even when it is gone from or changed in the list", () => {
    const next = [...seen.filter((e) => e.person !== MATE), ...newVacation(MATE, '2027-09-01', '2027-09-02', 'b-mate')];
    expect(diffBookings(seen, next, ME)).toEqual([]);
  });

  it('removals go first, so a new booking can take the days a removed one held', () => {
    const next = [...seen.filter((e) => e.group !== 'b-vac'), ...newVacation(ME, '2027-03-01', '2027-03-05')];
    const ops = diffBookings(seen, next, ME);
    expect(ops.map((o) => o.op)).toEqual(['remove', 'create']);
  });

});

describe('inverseOf — what Undo sends', () => {
  const vac = { kind: 'vacation' as const, start: '2027-03-01', end: '2027-03-05' };
  const moved = { kind: 'vacation' as const, start: '2027-03-02', end: '2027-03-06' };

  it('a removal comes back, a change gets its old days back, a creation goes by the id the server gave it', () => {
    expect(inverseOf({ op: 'remove', id: 'b-vac', was: vac })).toEqual({ op: 'create', input: vac });
    expect(inverseOf({ op: 'replace', id: 'b-vac', input: moved, was: vac })).toEqual({ op: 'replace', id: 'b-vac', input: vac, was: moved });
    expect(inverseOf({ op: 'create', input: moved }, 'b-new')).toEqual({ op: 'remove', id: 'b-new', was: moved });
  });

  it('a creation the server gave no id cannot be undone (null), rather than undoing something else', () => {
    expect(inverseOf({ op: 'create', input: moved })).toBeNull();
  });

  it("Undo of a later save touches only that save's booking, never one saved just before it", () => {
    // Save 1 created A; save 2 created B. Undoing save 2 removes B — and nothing else.
    const save2 = diffBookings(seen, [...seen, ...newVacation(ME, '2027-06-07', '2027-06-11')], ME);
    expect(save2.map((op) => inverseOf(op, 'b-B'))).toEqual([
      { op: 'remove', id: 'b-B', was: { kind: 'vacation', start: '2027-06-07', end: '2027-06-11' } },
    ]);
  });
});

describe('vacationUse', () => {
  // No manager (Anton, 2026-12-08): 24 days a year for everyone, plus what the server says was carried over from the years before,
  // minus the working days of this year's vacations — days already past included, which is how a person enters what they used
  // before the calendar existed.
  it('is 24 plus what was carried over, minus the working days of my vacations this year; weekends and swaps are free', () => {
    // 1–5 Mar 2027 is Mon–Fri; 6–7 Mar the weekend.
    const entries = [...newVacation(ME, '2027-03-01', '2027-03-07'), ...newSwap(ME, ['2027-03-10'], ['2027-03-13'])];
    expect(vacationUse(entries, ME, 0, '2027-01-01')).toEqual({ used: 0, planned: 5, requested: 0, left: 24, free: 19 });
    expect(vacationUse(entries, ME, 0, '2027-12-31')).toEqual({ used: 5, planned: 0, requested: 0, left: 19, free: 19 });
    expect(vacationUse(entries, MATE, 0, '2027-12-31')).toEqual({ used: 0, planned: 0, requested: 0, left: 24, free: 24 });
  });

  it('a day marked after the fact counts the same: one used day leaves 23, three leave 21', () => {
    const today = '2026-12-08';
    // Anton: Fri 13 Feb + Mon–Tue 13–14 Jul; Ilya: Wed 4 Nov. All before today.
    const entries = [
      ...newVacation(ME, '2026-02-13', '2026-02-13'),
      ...newVacation(ME, '2026-07-13', '2026-07-14'),
      ...newVacation(MATE, '2026-11-04', '2026-11-04'),
    ];
    expect(vacationUse(entries, ME, 0, today)).toEqual({ used: 3, planned: 0, requested: 0, left: 21, free: 21 });
    expect(vacationUse(entries, MATE, 0, today)).toEqual({ used: 1, planned: 0, requested: 0, left: 23, free: 23 });
  });

  it('what was carried over adds to the year: 23 brought into 2027 with no new days is 47; last year’s days do not count again', () => {
    const entries = [...newVacation(MATE, '2026-11-04', '2026-11-04')];
    expect(vacationUse(entries, MATE, 23, '2027-01-04')).toEqual({ used: 0, planned: 0, requested: 0, left: 47, free: 47 });
    // Overdrawn last year: the year starts short.
    expect(vacationUse([], MATE, -3, '2027-01-04')).toMatchObject({ left: 21, free: 21 });
  });
});

describe('per-person terms (ticket #1433, on #1432)', () => {
  const UA = { weekdays: [1, 2, 3, 4, 5], holidays: new Set(['2026-12-25', '2027-01-01', '2027-01-07']) };
  it('with nothing set, a vacation counts exactly as before', () => {
    expect(countedDays(DEFAULT_COUNTING, '2026-12-21', '2027-01-08')).toBe(15);
  });
  it('a holiday is not counted: 21 Dec to 8 Jan with Ukraine\'s days is 12', () => {
    expect(countedDays(UA, '2026-12-21', '2027-01-08')).toBe(12);
  });
  it('working weekdays are the person\'s own (Mon–Thu)', () => {
    expect(countedDays({ ...DEFAULT_COUNTING, weekdays: [1, 2, 3, 4] }, '2026-12-14', '2026-12-18')).toBe(4);
  });
  it('a half day counts 0.5 and only on a single day', () => {
    expect(countedDays(DEFAULT_COUNTING, '2026-12-14', '2026-12-14', 'vacation', 'am')).toBe(0.5);
    expect(countedDays(DEFAULT_COUNTING, '2026-12-14', '2026-12-15', 'vacation', 'am')).toBe(2);
  });
  it('sick and unpaid never count', () => {
    expect(countedDays(DEFAULT_COUNTING, '2026-12-14', '2026-12-18', 'sick')).toBe(0);
    expect(countedDays(DEFAULT_COUNTING, '2026-12-14', '2026-12-18', 'unpaid')).toBe(0);
  });
  it('a sick range does not reduce what is left, a half vacation takes 0.5', () => {
    const [sick] = newVacation(ME, '2027-03-01', '2027-03-05', 'g1', { leave: 'sick' });
    const [half] = newVacation(ME, '2027-03-08', '2027-03-08', 'g2', { half: 'pm' });
    expect(vacationUse([sick!], ME, 0, '2027-12-31')).toMatchObject({ used: 0, left: 24 });
    expect(vacationUse([half!], ME, 0, '2027-12-31')).toMatchObject({ used: 0.5, left: 23.5 });
  });
  it('a person\'s own allowance and holidays move the balance', () => {
    const [v] = newVacation(ME, '2027-01-04', '2027-01-08', 'g3');
    expect(vacationUse([v!], ME, 0, '2027-12-31', UA, 20)).toMatchObject({ used: 4, left: 16 });
  });
  it('a sick booking is drawn, saved as sick, and never turned into a vacation', () => {
    const entries = fromBookings([{ id: 'b1', user_id: ME, kind: 'sick', start: '2027-03-01', end: '2027-03-02' } as never]);
    expect(entries).toHaveLength(1);
    expect(toBookingInput(entries)).toEqual({ kind: 'sick', start: '2027-03-01', end: '2027-03-02' });
  });
  it('a half-day vacation and a named leave round-trip with their half and type', () => {
    expect(toBookingInput(newVacation(ME, '2027-03-08', '2027-03-08', 'g', { half: 'am' }))).toEqual({ kind: 'vacation', start: '2027-03-08', end: '2027-03-08', half_day: 'am' });
    expect(toBookingInput(newVacation(ME, '2027-03-08', '2027-03-09', 'g', { leave: 'custom', leaveTypeId: 'type-1' }))).toEqual({ kind: 'custom', start: '2027-03-08', end: '2027-03-09', leave_type_id: 'type-1' });
  });
});

// Ticket #1436/#1444 — approvals: a pending request is asked for, not taken.
describe('pending and declined bookings', () => {
  const pending: TimeOffBooking = { id: 'b-pend', user_id: ME, kind: 'vacation', start: '2027-03-01', end: '2027-03-03', status: 'pending', approver: { user_id: 'u-boss', name: 'Dana Okafor' } } as TimeOffBooking;
  const declined: TimeOffBooking = { id: 'b-no', user_id: ME, kind: 'vacation', start: '2027-04-05', end: '2027-04-05', status: 'declined', approver: null } as TimeOffBooking;
  const approved: TimeOffBooking = { id: 'b-ok', user_id: ME, kind: 'vacation', start: '2027-02-01', end: '2027-02-02' } as TimeOffBooking;

  it('a pending vacation is requested: it is neither used nor planned, and it does not lower what is left', () => {
    const e = fromBookings([approved, pending]);
    expect(vacationUse(e, ME, 0, '2027-01-01')).toEqual({ used: 0, planned: 2, requested: 3, left: 24, free: 19 });
  });

  it('a pending request in the past is still not used until it is approved', () => {
    expect(vacationUse(fromBookings([pending]), ME, 0, '2027-12-31')).toMatchObject({ used: 0, requested: 3, left: 24 });
  });

  it('keeps who the request waits for, and marks only the pending one', () => {
    const e = fromBookings([approved, pending]);
    expect(e.find((x) => x.group === 'b-pend')).toMatchObject({ status: 'pending', approver: { id: 'u-boss', name: 'Dana Okafor' } });
    expect(e.find((x) => x.group === 'b-ok')).not.toHaveProperty('status');
  });

  it('a declined request is not on the calendar', () => {
    expect(fromBookings([declined, approved]).map((x) => x.group)).toEqual(['b-ok']);
  });

  it('the status is never sent back: a pending booking saves as the same plain vacation input', () => {
    expect(toBookingInput(group(fromBookings([pending]), 'b-pend'))).toEqual({ kind: 'vacation', start: '2027-03-01', end: '2027-03-03' });
  });

  it('with approvals off nothing carries a status, so the calendar reads exactly as before', () => {
    expect(fromBookings(server).some((e) => 'status' in e)).toBe(false);
  });
});

describe('the word to the approver (ticket #1444)', () => {
  const noted = { id: 'b-n', user_id: ME, kind: 'vacation', start: '2027-05-03', end: '2027-05-04', request_note: 'Family trip', status: 'pending', approver: null } as TimeOffBooking;
  it('is read from the booking and sent back unchanged, so an unchanged booking is never re-saved', () => {
    const e = fromBookings([noted]);
    expect(e[0]).toMatchObject({ requestNote: 'Family trip' });
    expect(toBookingInput(e)).toEqual({ kind: 'vacation', start: '2027-05-03', end: '2027-05-04', request_note: 'Family trip' });
    expect(diffBookings(e, e, ME)).toEqual([]);
  });
  it('a new request carries the note it was typed with, and none when nothing was typed', () => {
    expect(toBookingInput(newVacation(ME, '2027-06-01', '2027-06-02', undefined, { requestNote: 'Back on the 3rd' }))).toMatchObject({ request_note: 'Back on the 3rd' });
    expect(toBookingInput(newVacation(ME, '2027-06-01', '2027-06-02'))).not.toHaveProperty('request_note');
  });
});
