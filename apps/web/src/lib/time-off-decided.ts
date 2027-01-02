// Time off decisions list (ticket #1451): the rows of GET …/time-off/requests/decided and the words the Requests page puts on them.
// The types are the API's own (`timeOffDecidedSchema` in @storyos/schemas).
import type { TimeOffDecided, TimeOffDecidedRow } from '@storyos/schemas';
import { fmtDay, fmtRange } from '@/components/time-off/model';

export type DecidedRow = TimeOffDecidedRow;
export type DecidedPage = TimeOffDecided;

/** One line per swap, as the approver reads them: "Fri 19 Feb off, work Sat 20 Feb". */
export const swapLines = (pairs: { off: string; work: string }[]): string => pairs.map((p) => `${fmtDay(p.off)} off, work ${fmtDay(p.work)}`).join('\n');

/** When the days are, in the page's words; a booking removed after the decision has no days to show, and says so instead of going blank. */
export function decidedWhen(r: Pick<DecidedRow, 'kind' | 'pairs' | 'start' | 'end'>): string {
  if (r.kind === 'swap') return r.pairs?.length ? swapLines(r.pairs) : 'Days since removed';
  if (!r.start || !r.end) return 'Days since removed';
  return fmtRange(r.start, r.end);
}

/** The line under a decision: who decided and when, or the automatic approval said as it is. `me` makes "Dana" "you". */
export function decidedBy(r: Pick<DecidedRow, 'decided_by' | 'auto' | 'decision'>, me: string | undefined): string {
  if (r.auto) return 'Approved automatically when approvals were switched off';
  const who = r.decided_by?.user_id && r.decided_by.user_id === me ? 'you' : (r.decided_by?.name ?? 'an admin');
  return `${r.decision === 'approved' ? 'Approved' : 'Declined'} by ${who}`;
}

/** "16 Dec" for a decision stamp. UTC day, as the server records it. */
export const decidedDay = (iso: string): string => {
  const d = iso.slice(0, 10);
  return fmtDay(d).replace(/^\w+ /, '');
};

/** The window the server used, in words, so the page never claims "all time" for a list that stops at 12 months. `to` is null when no end date was sent: it runs up to now. */
export const windowWords = (from: string, to: string | null): string =>
  `Decisions from ${decidedDay(from)} ${from.slice(0, 4)} ${to ? `to ${decidedDay(to)} ${to.slice(0, 4)}` : 'until today'}.`;
