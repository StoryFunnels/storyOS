// Time off decisions list (ticket #1451): the rows of GET …/time-off/requests/decided and the words the Requests page puts on them.
// The types mirror the API's contract (PR #1795, `timeOffDecidedSchema`); swap them for the schema's once that is on main.
import { fmtDay, fmtRange, type Iso } from '@/components/time-off/model';

export type DecidedRow = {
  /** The decision's own id: a booking decided twice is two rows. */
  id: string;
  booking_id: string;
  user_id: string;
  /** Who asked. */
  name: string;
  kind: 'vacation' | 'sick' | 'unpaid' | 'custom' | 'swap';
  pairs?: { from: string; to: string }[];
  half_day?: 'am' | 'pm';
  leave_type_id?: string;
  /** The booking's CURRENT days; null when the booking was removed afterwards. */
  start: Iso | null;
  end: Iso | null;
  decision: 'approved' | 'declined';
  decided_by: { user_id: string; name: string } | null;
  decided_at: string;
  /** The decider's note. */
  note: string | null;
  /** The asker's note. */
  request_note: string | null;
  /** True when an admin switching approvals off approved it. */
  auto: boolean;
  /** The booking's status now; null when it was removed. */
  booking_status: string | null;
};

export type DecidedPage = { data: DecidedRow[]; next_cursor: string | null; from: string; to: string };

/** When the days are, in the page's words; a booking removed after the decision has no days to show, and says so instead of going blank. */
export function decidedWhen(r: Pick<DecidedRow, 'kind' | 'pairs' | 'start' | 'end'>): string {
  if (r.kind === 'swap') return r.pairs?.length ? `${r.pairs.length} ${r.pairs.length === 1 ? 'day' : 'days'} off` : 'Days since removed';
  if (!r.start || !r.end) return 'Days since removed';
  return fmtRange(r.start, r.end);
}

/** The line under a decision: who decided and when, or the automatic approval said as it is. `me` makes "Dana" "you". */
export function decidedBy(r: Pick<DecidedRow, 'decided_by' | 'auto' | 'decision'>, me: string | undefined): string {
  if (r.auto) return 'Approved automatically when approvals were switched off';
  const who = r.decided_by ? (r.decided_by.user_id === me ? 'you' : r.decided_by.name) : 'an admin';
  return `${r.decision === 'approved' ? 'Approved' : 'Declined'} by ${who}`;
}

/** "16 Dec" for a decision stamp. UTC day, as the server records it. */
export const decidedDay = (iso: string): string => {
  const d = iso.slice(0, 10);
  return fmtDay(d).replace(/^\w+ /, '');
};

/** The window the server used, in words, so the page never claims "all time" for a list that stops at 12 months. */
export const windowWords = (from: string, to: string): string => `Decisions from ${decidedDay(from)} ${from.slice(0, 4)} to ${decidedDay(to)} ${to.slice(0, 4)}.`;
