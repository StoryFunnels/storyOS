// Time off terms (ticket #1433): the draft a person's settings page edits, and how it becomes ONE PATCH of only what changed.
// The balance itself is never computed here: it is the server's number (GET /time-off, days_left). This file only diffs terms.
import type { TimeOffCountry, TimeOffTerms, TimeOffTermsPatch } from '@storyos/schemas';

export interface TermsDraft {
  country: TimeOffCountry | null;
  allowance: number;
  weekdays: number[];
  carryOver: boolean;
  /** Ticket #1436: who decides this person's bookings when approvals are on (null = nobody: auto-approved). */
  approver: string | null;
  added: { date: string; name?: string }[];
  removed: string[];
}

export const draftOf = (t: TimeOffTerms): TermsDraft => ({
  country: t.country,
  allowance: t.allowance_days,
  weekdays: [...t.working_weekdays].sort((a, b) => a - b),
  carryOver: t.carry_over,
  approver: t.approver_id ?? null,
  added: t.added_holidays.map((h) => ({ ...h })),
  removed: [...t.removed_holidays],
});

const sameList = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const keyed = (l: { date: string; name?: string }[]) => l.map((h) => `${h.date}|${h.name ?? ''}`).sort();

/** What differs from the server's terms, as the PATCH body (only changed keys). `[]` = nothing to save. */
export function termsPatch(server: TimeOffTerms, d: TermsDraft): TimeOffTermsPatch {
  const base = draftOf(server);
  const patch: TimeOffTermsPatch = {};
  if (d.country !== base.country) patch.country = d.country;
  if (d.allowance !== base.allowance) patch.allowance_days = d.allowance;
  if (!sameList([...d.weekdays].sort((a, b) => a - b), base.weekdays)) patch.working_weekdays = [...d.weekdays].sort((a, b) => a - b);
  if (d.carryOver !== base.carryOver) patch.carry_over = d.carryOver;
  if (d.approver !== base.approver) patch.approver_id = d.approver;
  if (!sameList(keyed(d.added), keyed(base.added))) patch.added_holidays = d.added;
  if (!sameList([...d.removed].sort(), [...base.removed].sort())) patch.removed_holidays = d.removed;
  return patch;
}

/** How many separate things changed (the Save bar's count): a holiday day added or removed counts one each. */
export function changeCount(server: TimeOffTerms, d: TermsDraft): number {
  const base = draftOf(server);
  let n = 0;
  if (d.country !== base.country) n++;
  if (d.allowance !== base.allowance) n++;
  if (!sameList([...d.weekdays].sort((a, b) => a - b), base.weekdays)) n++;
  if (d.carryOver !== base.carryOver) n++;
  if (d.approver !== base.approver) n++;
  const kb = new Set(keyed(base.added)), kd = new Set(keyed(d.added));
  n += [...kd].filter((k) => !kb.has(k)).length + [...kb].filter((k) => !kd.has(k)).length;
  const rb = new Set(base.removed), rd = new Set(d.removed);
  n += [...rd].filter((x) => !rb.has(x)).length + [...rb].filter((x) => !rd.has(x)).length;
  return n;
}

const DAY = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** `[1..5]` → "Mon–Fri"; `[1,2,3,4]` → "Mon–Thu"; anything not a run → "Mon, Wed, Fri". */
export function weekdaysWord(days: number[]): string {
  const d = [...new Set(days)].sort((a, b) => a - b);
  if (d.length === 0) return 'No days';
  if (d.length === 1) return DAY[d[0]! - 1]!;
  if (d[d.length - 1]! - d[0]! === d.length - 1) return `${DAY[d[0]! - 1]}–${DAY[d[d.length - 1]! - 1]}`;
  return d.map((x) => DAY[x - 1]).join(', ');
}

export const COUNTRY_NAME: Record<TimeOffCountry, string> = { UA: 'Ukraine', US: 'USA', PH: 'Philippines' };
export const COUNTRY_FLAG: Record<TimeOffCountry, string> = { UA: '🇺🇦', US: '🇺🇸', PH: '🇵🇭' };

/** Which parts of one person's terms "Copy settings" carries over (Dara's mock; extra days are personal and off by default). */
export type CopyPart = 'holidays' | 'allowance' | 'weekdays' | 'carryOver' | 'approver';
export const COPY_PARTS: CopyPart[] = ['holidays', 'allowance', 'weekdays', 'carryOver', 'approver'];

/** The target's PATCH for copying `parts` of `from`'s terms: holidays carry the country and both day lists. */
export function copyPatch(from: TimeOffTerms, parts: CopyPart[]): TimeOffTermsPatch {
  const p: TimeOffTermsPatch = {};
  if (parts.includes('holidays')) {
    p.country = from.country;
    p.added_holidays = from.added_holidays;
    p.removed_holidays = from.removed_holidays;
  }
  if (parts.includes('allowance')) p.allowance_days = from.allowance_days;
  if (parts.includes('weekdays')) p.working_weekdays = from.working_weekdays;
  if (parts.includes('carryOver')) p.carry_over = from.carry_over;
  if (parts.includes('approver')) p.approver_id = from.approver_id ?? null;
  return p;
}
