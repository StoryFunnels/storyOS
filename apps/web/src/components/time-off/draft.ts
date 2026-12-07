// Time off (ticket #1404) — the days being marked, before they are saved.
'use client';

import { useCallback, useState } from 'react';
import { ownAt, said } from './month-grid';
import {
  YEAR,
  eachDay,
  isWeekend,
  newSwap,
  newVacation,
  vacationUse,
  workingDays,
  type Entry,
  type Iso,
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
  const { me, people } = useTimeOff();
  const base = editing ? entries.filter((e) => e.group !== editing) : entries;
  const mine = base.filter((e) => e.person === me);
  /** The working days in the range that I am not already away: the days a swap takes off. */
  const offs = from && to ? eachDay(from, to).filter((d) => !isWeekend(d) && !ownAt(mine, d)) : [];
  const free = vacationUse(base, me, people.find((p) => p.id === me)?.carriedOver ?? 0).free;

  const reset = useCallback(() => {
    setFrom(null);
    setTo(null);
    setWaiting(null);
    setSwap(false);
    setWorks([]);
    setEditing(null);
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
    commit([...base, ...made], said(made, editing ? 'changed' : 'marked'));
    reset();
  };
  // A change keeps the booking's id (`editing`), so it is saved as one change, not a removal and a new booking.
  const markVacation = () => from && to && save(newVacation(me, from, to, editing ?? undefined));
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

/** Working days in [from, to]: all of them, and the ones in this year (what this year's days pay for). */
export function countDays(from: Iso, to: Iso) {
  const all = workingDays(from, to);
  const thisYear = eachDay(from, to).filter(
    (d) => !isWeekend(d) && d.startsWith(String(YEAR)),
  ).length;
  return { all, thisYear };
}
