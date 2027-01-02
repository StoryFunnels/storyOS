// Time off (ticket #1583, Dara's Swap a day spec) — picking swaps as plain functions: two fields ("Day off", "Day you work instead"),
// a finished pair drops into a list, and a tap in the wrong field asks instead of failing. Pure, so the rules are tested without a browser.
// Rules kept from today's product: a day off is a day the person works; the day worked is any other day; no day is used twice in one
// request; no half days; nothing is ever disabled. The server refuses a day used twice and a day already booked.
import type { Iso } from './model';

export interface Pair { off: Iso; work: Iso }
export type Field = 'off' | 'work';

export interface SwapDraft {
  pairs: Pair[];
  off: Iso | null;
  work: Iso | null;
  /** The field the next tap fills; null = the first empty one (or, for a day nobody works, the day worked). */
  active: Field | null;
}
export const NO_SWAP: SwapDraft = { pairs: [], off: null, work: null, active: null };

/** A tap that needs the person's word first: "Saturday isn't a working day. Tap it as the day you work instead?" */
export interface Ask { day: Iso; message: string; actionLabel: string; field: Field }
export interface Tap { draft: SwapDraft; ask: Ask | null; /** A sentence when the tap changed nothing (a day used twice), so it never fails silently. */ note: string | null }

/** Puts `day` into `field`; a finished pair drops into the list and the fields empty. */
export function fill(d: SwapDraft, field: Field, day: Iso): SwapDraft {
  const next: SwapDraft = { ...d, [field]: day, active: null };
  if (next.off && next.work) return { pairs: [...d.pairs, { off: next.off, work: next.work }], off: null, work: null, active: null };
  return next;
}

/**
 * A tap on `day`. `works(d)`: is it one of the person's working days that is not a holiday; `label(d)`: "Sat 23 Jan".
 * The tap always lands on the day that was tapped (ticket #1582): nothing here reads a scroll position, only the day.
 */
export function tapSwap(d: SwapDraft, day: Iso, works: (d: Iso) => boolean, label: (d: Iso) => string): Tap {
  const taken = d.pairs.some((p) => p.off === day || p.work === day);
  if (taken) return { draft: d, ask: null, note: `${label(day)} is already in this request. Change or remove that swap first.` };
  if ((d.off === day && d.active !== 'off') || (d.work === day && d.active !== 'work')) return { draft: d, ask: null, note: `${label(day)} is already picked. Pick another day.` };
  const field: Field = d.active ?? (d.off === null && (d.work !== null || works(day)) ? 'off' : d.work === null ? 'work' : 'off');
  // First tap on a weekend or holiday with nothing picked: it can only be the day worked.
  if (d.active === null && d.off === null && d.work === null && !works(day)) return { draft: fill(d, 'work', day), ask: null, note: null };
  if (field === 'off' && !works(day))
    return { draft: d, ask: { day, message: `${label(day)} isn't a working day.${d.work === null ? ' Tap it as the day you work instead?' : ' Use it as the day you work instead?'}`, actionLabel: 'Use as day worked', field: 'work' }, note: null };
  return { draft: fill(d, field, day), ask: null, note: null };
}

/** The line that leads through the fields. */
export function swapPrompt(d: SwapDraft, label: (d: Iso) => string): string {
  if (d.off && !d.work) return `Day off: ${label(d.off)}. Now tap the day you work instead.`;
  if (d.work && !d.off) return `Day worked: ${label(d.work)}. Now tap the day off it pays for.`;
  if (d.active === 'off') return 'Tap the day you take off.';
  if (d.active === 'work') return 'Tap the day you work instead.';
  return d.pairs.length ? 'Tap the next day off, or send what you have.' : 'Tap the day you take off.';
}

export const removePair = (d: SwapDraft, i: number): SwapDraft => ({ ...d, pairs: d.pairs.filter((_, k) => k !== i) });
/** Change: the pair leaves the list and its two days wait in the fields, the day off first. */
export const changePair = (d: SwapDraft, i: number): SwapDraft => {
  const p = d.pairs[i];
  return p ? { pairs: d.pairs.filter((_, k) => k !== i), off: p.off, work: p.work, active: 'off' } : d;
};

export const swapCost = (n: number) => `${n} ${n === 1 ? 'swap' : 'swaps'} · no days from your allowance`;

/** What stops a send: null = fine. `booked(day)`: one of my own other bookings is on it. */
export function swapBlocked(d: SwapDraft, booked: (day: Iso) => boolean): string | null {
  if (d.off || d.work) return d.off ? 'Finish this swap: tap the day you work instead, or clear it.' : 'Finish this swap: tap the day off, or clear it.';
  if (!d.pairs.length) return 'Pick a day off and a day you work instead.';
  const hit = d.pairs.flatMap((p) => [p.off, p.work]).find(booked);
  return hit ? 'You already have time off on one of these days. Change or cancel that first.' : null;
}

/** A swap of mine, read back from the calendar entries of one booking, as pairs. */
export function pairsOf(entries: { kind: string; group: string; day?: Iso; pair?: string; id: string }[], group: string): Pair[] {
  const mine = entries.filter((e) => e.group === group && e.kind === 'off');
  return mine.flatMap((o) => {
    const w = entries.find((e) => e.id === o.pair);
    return o.day && w?.day ? [{ off: o.day, work: w.day }] : [];
  });
}
