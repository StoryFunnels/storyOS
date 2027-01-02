// Time off (ticket #1583) — the Mine tab as plain functions: my bookings as rows (coming up, taken), and the balance in words.
import { type Counting, type Entry, type Iso, countsOn, eachDay } from './model';
import { type Span, spansOf } from './away-model';

export interface MineRow extends Span {
  /** The days this takes: my working days in it (a single half day is 0.5). */
  days: number;
}

/** My working days in a range: the days that count for me, whatever the kind (a sick day is a day too, it just is not taken from the allowance). */
export function daysOf(counting: Counting, from: Iso, to: Iso, half?: 'am' | 'pm'): number {
  const n = eachDay(from, to).filter((d) => countsOn(counting, d)).length;
  return half && from === to ? n * 0.5 : n;
}

export function mineRows(entries: Entry[], me: string, counting: Counting, today: Iso, year: number): { coming: MineRow[]; taken: MineRow[] } {
  const mine = spansOf(entries.filter((e) => e.person === me)).map((s) => ({ ...s, days: s.kind === 'swap' ? 0 : daysOf(counting, s.from, s.to, s.half) }));
  return {
    coming: mine.filter((r) => r.to >= today),
    taken: mine.filter((r) => r.to < today && r.to >= `${year}-01-01`).reverse(),
  };
}

const half = (n: number) => String(n).replace('.5', '½').replace(/^0½/, '½');
export const fmtDays = (n: number) => `${half(n)} ${n <= 1 ? 'day' : 'days'}`;
export const halfText = half;

/** "24 a year + 3 carried over from 2026 · 2½ used or booked · 10 more waiting for Leah, not counted yet". */
export function balanceLine(o: { allowance: number; carried: number; used: number; booked: number; requested: number; year: number; approver: string | null; empty: boolean }): string {
  if (o.empty) return `Nothing booked yet. You have ${half(o.allowance)} days a year${o.carried ? ` and ${half(o.carried)} carried over from ${o.year - 1}` : ''}.`;
  const parts = [`${half(o.allowance)} a year${o.carried ? ` + ${half(o.carried)} carried over from ${o.year - 1}` : ''}`, `${half(o.used + o.booked)} used or booked`];
  if (o.requested > 0) parts.push(`${half(o.requested)} more waiting${o.approver ? ` for ${o.approver}` : ''}, not counted yet`);
  return parts.join(' · ');
}
