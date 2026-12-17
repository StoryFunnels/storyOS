import { TIME_OFF_AWAY, type TimeOffBooking } from '@storyos/schemas';
import type { IcsEvent } from './time-off-ics';

export interface FeedLabels {
  people: Map<string, string>;
  leaveTypes: Map<string, string>;
}

const KIND_WORDS: Record<string, string> = {
  vacation: 'Vacation',
  sick: 'Sick',
  unpaid: 'Unpaid leave',
  swap: 'Day off',
  [TIME_OFF_AWAY]: 'Away',
};

/**
 * Ticket #1435 - bookings (already narrowed for the viewer by leave-visibility.ts and already only the approved ones) and the viewer's own
 * holidays as all-day events. The title is "Name - Kind"; the kind word is whatever the booking's kind IS for this viewer, so an `away` day
 * is "Away" and nothing here ever re-decides it. No note, no balance, no approver, no allowance exists in these inputs to leak.
 */
export function icsEventsOf(bookings: TimeOffBooking[], ownHolidays: Array<{ date: string; name: string }>, ownerOfHolidays: string, labels: FeedLabels): IcsEvent[] {
  const events: IcsEvent[] = [];
  for (const b of bookings) {
    const who = labels.people.get(b.user_id) ?? 'Someone';
    if (b.kind === 'swap') {
      for (const p of b.pairs) events.push({ uid: `${b.id}-${p.off}@storyos`, start: p.off, end: p.off, summary: `${who} - ${KIND_WORDS['swap']}` });
      continue;
    }
    const word = b.kind === 'custom' ? (b.leave_type_id ? labels.leaveTypes.get(b.leave_type_id) : undefined) ?? 'Leave' : (KIND_WORDS[b.kind] ?? 'Away');
    const half = b.half_day ? ` (${b.half_day})` : '';
    events.push({ uid: `${b.id}@storyos`, start: b.start, end: b.end, summary: `${who} - ${word}${half}` });
  }
  for (const h of ownHolidays) events.push({ uid: `holiday-${ownerOfHolidays}-${h.date}@storyos`, start: h.date, end: h.date, summary: `Holiday: ${h.name}` });
  return events;
}
