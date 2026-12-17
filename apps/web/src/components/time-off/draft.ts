// Time off (ticket #1404) — the days being marked, before they are saved.
'use client';

import { useCallback, useState } from 'react';
import { ownAt, said } from './month-grid';
import {
  YEAR,
  eachDay,
  newSwap,
  newVacation,
  countedDays,
  countsOn,
  vacationUse,
  type Counting,
  type Entry,
  type Iso,
  type Leave,
} from './model';
import { useTimeOff } from './time-off-data';

/** Replace every entry at once; the page says `message` ("Vacation 14–18 Dec marked") in a toast with Undo. */
export type Commit = (next: Entry[], message: string) => void;
export type End = 'from' | 'to';

/**
 * The days being marked. A first click starts a range that waits for its end (`waiting = 'to'`); either end can later be
 * picked up again (`waiting` = that end) and moved by a click or a drag, in any month. A vacation is saved by one button; a
 * swap ("day off ↔ worked another day") the moment its last day worked is picked. No request, no approval.
 * `editing` = the booking being changed: left out of the balance and out of the way until the new days are saved.
 */
export function useDraft(entries: Entry[], commit: Commit) {
  const [from, setFrom] = useState<Iso | null>(null);
  const [to, setTo] = useState<Iso | null>(null);
  const [waiting, setWaiting] = useState<End | null>(null);
  const [swap, setSwap] = useState(false);
  const [works, setWorks] = useState<Iso[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  /** What the range is (ticket #1433): a vacation unless the person picks sick, unpaid or a named type; a single day can be a half. */
  const [leave, setLeave] = useState<Leave>('vacation');
  const [leaveTypeId, setLeaveTypeId] = useState<string | undefined>();
  const [half, setHalf] = useState<'am' | 'pm' | undefined>();
  const { me, people, counting, allowance, approval } = useTimeOff();
  /** Would a booking of this kind wait for my approver (ticket #1444)? The server answers; this only words the button and the toast. */
  const asks = (kind: Leave | 'swap') => (kind === 'away' ? false : approval.requires[kind]); // `away` is a teammate's, never something I book
  /** A word to the approver with the request (optional). */
  const [note, setNote] = useState('');
  const base = editing ? entries.filter((e) => e.group !== editing) : entries;
  const mine = base.filter((e) => e.person === me);
  /** The working days in the range that I am not already away: the days a swap takes off. */
  const offs = from && to ? eachDay(from, to).filter((d) => countsOn(counting, d) && !ownAt(mine, d)) : [];
  const free = vacationUse(base, me, people.find((p) => p.id === me)?.carriedOver ?? 0, undefined, counting, allowance).free;

  const reset = useCallback(() => {
    setFrom(null);
    setTo(null);
    setWaiting(null);
    setSwap(false);
    setWorks([]);
    setEditing(null);
    setLeave('vacation');
    setLeaveTypeId(undefined);
    setHalf(undefined);
    setNote('');
  }, []);
  /** The range between two days, in either order (an end being moved is `b`, the end that stays is `a`). */
  const setRange = (a: Iso, b: Iso) => {
    setFrom(a <= b ? a : b);
    setTo(a <= b ? b : a);
    setSwap(false);
    setWorks([]);
  };
  /** A new range at `d`, waiting for its end. */
  const start = (d: Iso) => {
    setRange(d, d);
    setWaiting('to');
  };
  const save = (made: Entry[]) => {
    const kind = made.some((e) => e.kind === 'vacation') ? leave : 'swap';
    // A change to an approved booking asks again; cancelling never does (Remove is unchanged).
    const message = asks(kind) ? `Requested${approval.approverName ? ` · waiting for ${approval.approverName}` : ''}` : said(made, editing ? 'changed' : 'marked');
    commit([...base, ...made], message);
    reset();
  };
  // A change keeps the booking's id (`editing`), so it is saved as one change, not a removal and a new booking.
  const markVacation = () =>
    from &&
    to &&
    save(
      newVacation(me, from, to, editing ?? undefined, {
        ...(leave !== 'vacation' ? { leave } : {}),
        ...(leave === 'custom' && leaveTypeId ? { leaveTypeId } : {}),
        ...(half && from === to ? { half } : {}),
        ...(asks(leave) && note.trim() ? { requestNote: note.trim().slice(0, 500) } : {}),
      }),
    );
  /** A day worked instead: not a day off of this swap, not a day already marked. The last one needed saves the swap. */
  const pickWork = (d: Iso) => {
    if (offs.includes(d) || ownAt(mine, d)) return;
    if (works.includes(d)) return setWorks(works.filter((w) => w !== d));
    const next = [...works, d].sort();
    if (next.length >= offs.length) return save(newSwap(me, offs, next, editing ?? undefined));
    setWorks(next);
  };
  /** Reopen a booking on the calendar: a vacation as its range, a swap as its days off waiting for new days worked. */
  const change = (e: Entry) => {
    const offDays = entries
      .flatMap((x) => (x.group === e.group && x.kind === 'off' ? [x.day] : []))
      .sort();
    const [a, b] =
      e.kind === 'vacation'
        ? [e.from, e.to]
        : offDays.length
          ? [offDays[0]!, offDays.at(-1)!]
          : [e.day, e.day];
    setEditing(e.group);
    setLeave(e.kind === 'vacation' ? (e.leave ?? 'vacation') : 'vacation');
    setLeaveTypeId(e.kind === 'vacation' ? e.leaveTypeId : undefined);
    setHalf(e.kind === 'vacation' ? e.half : undefined);
    setRange(a, b);
    setWaiting(null);
    setSwap(e.kind !== 'vacation' && offDays.length > 0);
  };
  const chooseSwap = (on: boolean) => {
    setSwap(on);
    setWaiting(null);
    setWorks([]);
  };
  return {
    from,
    to,
    waiting,
    swap,
    works,
    offs,
    free,
    asks,
    note,
    setNote,
    leave,
    leaveTypeId,
    half,
    setLeave: (l: Leave, typeId?: string) => {
      setLeave(l);
      setLeaveTypeId(l === 'custom' ? typeId : undefined);
    },
    setHalf,
    editing,
    base,
    start,
    setRange,
    setWaiting,
    setSwap: chooseSwap,
    pickWork,
    markVacation,
    change,
    reset,
  };
}
export type Draft = ReturnType<typeof useDraft>;

/**
 * What the range takes from my days, by my own rule (working weekdays, no holiday of mine): all of it, and the part in this
 * year (what this year's days pay for). A sick or unpaid range takes nothing, a half day 0.5. `days` = the days it covers.
 */
export function countDays(from: Iso, to: Iso, counting: Counting, leave: Leave = 'vacation', half?: 'am' | 'pm') {
  const days = eachDay(from, to).filter((d) => countsOn(counting, d));
  const factor = half && from === to ? 0.5 : 1;
  const taken = countedDays(counting, from, to, leave, half);
  const thisYear = leave === 'vacation' ? days.filter((d) => d.startsWith(String(YEAR))).length * factor : 0;
  return { all: days.length, taken, thisYear };
}
