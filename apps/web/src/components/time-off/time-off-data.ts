// Time off (ticket #1404) — the calendar's data: one read of the team calendar, and every write through the diff of what the
// person saw against what they want (model.ts diffBookings), so the calendar's own "replace every entry" commit stays as it was.
'use client';

import { createContext, useCallback, useContext, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { TIME_OFF_DEFAULT_DAYS, type TimeOffBookingInput, type TimeOffCalendar, type TimeOffExtraDay, type TimeOffTerms } from '@storyos/schemas';
import { api, apiErrorMessage } from '@/lib/api';
import { REQUESTS_KEY } from '@/lib/time-off-approvals-api';
/** Hand the whole list of entries back with a message; what changed is worked out and sent (the calendar's one write path). */
export type Commit = (next: Entry[], message: string) => void;
import { type BookingOp, type Counting, type Entry, type Iso, type Person, DEFAULT_COUNTING, TODAY, diffBookings, inverseOf } from './model';

/** Who is looking and who is on the calendar: read by every part of the page through useTimeOff(). */
export interface TimeOffContextValue {
  me: string;
  people: Person[];
  /** My own terms (ticket #1433): which days count, my allowance with this year's extra days, and the named leave types. Defaults = today's rule. */
  counting: Counting;
  allowance: number;
  terms: TimeOffTerms | null;
  extraDays: TimeOffExtraDay[];
  leaveTypes: { id: string; name: string }[];
  /** My holidays by day (name), from my terms: drawn hatched on the days, and not counted. Empty = none set. */
  holidayNames: Record<string, string>;
  /** True when nothing is set for me: I have exactly the defaults, so the page explains nothing extra. */
  isDefault: boolean;
  /**
   * Ticket #1444: does a new or changed booking of each kind wait for my approver? The server answers it for the caller only (all false with
   * approvals off or no approver; false for sick while it is exempt), so the page reads exactly as before until it is true. The decision is the server's.
   */
  approval: { requires: Record<'vacation' | 'sick' | 'unpaid' | 'custom' | 'swap', boolean>; approverName: string | null };
}
export const NO_APPROVAL: TimeOffContextValue['approval'] = { requires: { vacation: false, sick: false, unpaid: false, custom: false, swap: false }, approverName: null };
export const DEFAULT_TERMS_CONTEXT: Pick<TimeOffContextValue, 'counting' | 'allowance' | 'terms' | 'extraDays' | 'leaveTypes' | 'holidayNames' | 'isDefault' | 'approval'> = { counting: DEFAULT_COUNTING, allowance: TIME_OFF_DEFAULT_DAYS, terms: null, extraDays: [], leaveTypes: [], holidayNames: {}, isDefault: true, approval: NO_APPROVAL };
export const TimeOffContext = createContext<TimeOffContextValue | null>(null);
export function useTimeOff(): TimeOffContextValue {
  const ctx = useContext(TimeOffContext);
  if (!ctx) throw new Error('useTimeOff outside the Time off page');
  return ctx;
}


/** Thrown when the calendar is not this person's to see: `off` = the workspace has no Time off (404), `guest` = a guest (403). */
export class TimeOffUnavailable extends Error {
  constructor(readonly reason: 'off' | 'guest') {
    super(reason === 'off' ? 'Time off is not turned on here' : 'Guests are not on the team calendar');
  }
}

/** The calendar for `year` (the days each person carries into it), with bookings in [from, to] — the weeks the page scrolls through. */
export function useTimeOffCalendar(ws: string, year: number, from: Iso, to: Iso) {
  return useQuery({
    queryKey: ['time-off', ws, year, from, to, TODAY],
    queryFn: async () => {
      const { data, error, response } = await api.GET('/api/v1/workspaces/{ws}/time-off', {
        params: { path: { ws }, query: { year, from, to, today: TODAY } },
      } as never);
      if (response.status === 404) throw new TimeOffUnavailable('off');
      if (response.status === 403) throw new TimeOffUnavailable('guest');
      if (error) throw new Error(apiErrorMessage(error, 'Could not load Time off'));
      return data as unknown as TimeOffCalendar;
    },
    retry: (n, e) => !(e instanceof TimeOffUnavailable) && n < 2,
  });
}

export const peopleOf = (c: TimeOffCalendar): Person[] =>
  // `carried_over` is absent for a teammate (ticket #1455): only MY entry's is ever read, and mine is always there.
  c.people.map((p) => ({ id: p.user_id, name: p.name, carriedOver: p.carried_over, holidays: p.holidays ?? [], used: p.used, booked: p.booked, daysLeft: p.days_left, requested: p.requested }));

/** One op to the API; a create answers with the new booking's id (what its Undo removes). */
async function send(ws: string, op: BookingOp): Promise<string | undefined> {
  const path = { ws };
  const res =
    op.op === 'create'
      ? await api.POST('/api/v1/workspaces/{ws}/time-off/bookings', { params: { path }, body: op.input } as never)
      : op.op === 'replace'
        ? await api.PUT('/api/v1/workspaces/{ws}/time-off/bookings/{booking}', {
            params: { path: { ...path, booking: op.id } },
            body: op.input satisfies TimeOffBookingInput,
          } as never)
        : await api.DELETE('/api/v1/workspaces/{ws}/time-off/bookings/{booking}', {
            params: { path: { ...path, booking: op.id } },
          } as never);
  if (res.error) throw new Error(apiErrorMessage(res.error, 'Could not save'));
  return op.op === 'create' ? (res.data as { id?: string } | undefined)?.id : undefined;
}

/**
 * The page's Commit: send what changed between the entries on screen and `next`, then show `message` with Undo. Saves run one
 * after another (a second one waits for the first), and the screen always shows what the server holds — no optimistic copy that
 * a failed save would leave behind. Undo sends the inverse of exactly the ops that went through (inverseOf), so it never takes
 * back a save made in between; a save that failed halfway offers to undo the part that did go through.
 */
export function useCommit(ws: string, me: string, shown: Entry[]): Commit {
  const qc = useQueryClient();
  const latest = useRef(shown);
  latest.current = shown;
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const run = useCallback(
    (ops: BookingOp[], message: string, undoable: boolean) => {
      queue.current = queue.current.then(async () => {
        const undo: BookingOp[] = []; // newest first: undone in the reverse order they were done
        const undoAction = () =>
          undoable && undo.length ? { label: 'Undo', onClick: () => run([...undo], 'Undone', false) } : undefined;
        try {
          for (const op of ops) {
            const back = inverseOf(op, await send(ws, op));
            if (back) undo.unshift(back);
          }
          await Promise.all([qc.invalidateQueries({ queryKey: ['time-off', ws] }), qc.invalidateQueries({ queryKey: REQUESTS_KEY(ws) })]);
          toast(message, { id: 'time-off', duration: 8000, action: undoAction() });
        } catch (e) {
          await Promise.all([qc.invalidateQueries({ queryKey: ['time-off', ws] }), qc.invalidateQueries({ queryKey: REQUESTS_KEY(ws) })]);
          toast.error(e instanceof Error ? e.message : 'Could not save', { id: 'time-off', action: undoAction() });
        }
      });
    },
    [ws, qc],
  );

  return useCallback(
    (next, message) => {
      const ops = diffBookings(latest.current, next, me);
      if (ops.length) run(ops, message, true);
    },
    [me, run],
  );
}

/**
 * Ticket #1583: book or change ONE booking and wait for the answer, so the "Take time off" page can stay open and say what went
 * wrong. `id` = the booking being changed (one atomic PUT), absent = a new one. Returns the server's booking id.
 */
export function useBook(ws: string) {
  const qc = useQueryClient();
  return useCallback(
    async (input: TimeOffBookingInput, id?: string): Promise<string | undefined> => {
      const made = await send(ws, id ? { op: 'replace', id, input, was: null } : { op: 'create', input });
      await Promise.all([qc.invalidateQueries({ queryKey: ['time-off', ws] }), qc.invalidateQueries({ queryKey: REQUESTS_KEY(ws) })]);
      return made ?? id;
    },
    [ws, qc],
  );
}
