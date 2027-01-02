// Time off — the few words and shapes the Team timeline and the tests still share (were in the old month calendar, removed in ticket #1583).
import { TODAY, leaveOf, type Vacation } from './model';

export const THIS_MONTH = `${TODAY.slice(0, 7)}-01`;

/** What a range is called on a bar: "Vacation", "Sick", "Unpaid", or the admin's own name for it; a half day says which half. */
export function leaveLabel(e: Vacation, custom: { id: string; name: string }[] = [], withHalf = true): string {
  const l = leaveOf(e);
  const name = l === 'custom' ? (custom.find((t) => t.id === e.leaveTypeId)?.name ?? 'Leave') : l === 'vacation' ? 'Vacation' : l === 'sick' ? 'Sick' : l === 'away' ? 'Away' : 'Unpaid';
  return e.half && withHalf ? `${name} · ${e.half === 'am' ? 'AM' : 'PM'}` : name;
}

/** The Team timeline's soft button shape (12 px radius, a gentle press) on top of the shared Button, and its round icon-only twin. */
export const SOFT_BTN = 'h-11 rounded-xl transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.97]';
export const SOFT_ICON = 'h-11 w-11 rounded-full px-0 transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.94]';
