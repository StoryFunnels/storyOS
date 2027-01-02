/**
 * Ticket #1576: where Time off can be found. One place for the three questions the sidebar row, the search and the Settings page
 * each used to answer on their own: who sees it, what search calls it, and where a result opens.
 *
 * The rule is the one the left-bar icon already follows: the calendar is for members and admins when an admin has turned it on, and a
 * guest sees none of it. When it is off, only an admin has anything to do with it (turn it on), so only an admin is offered a result.
 */
export interface TimeOffViewer {
  /** `workspace.settings.time_off === true`. */
  on: boolean;
  role: string | undefined;
}

/** Words that find it in search. Lower case; "who's out" is also written without the apostrophe. */
export const TIME_OFF_SEARCH_WORDS: ReadonlyArray<string> = [
  'time off', 'vacation', 'holiday', 'leave', 'sick', 'day off', "who's out", 'whos out', 'who is out', 'out of office',
];

/** The calendar row in the open sidebar, and the left-bar icon: on, and not a guest. */
export function showTimeOffCalendar({ on, role }: TimeOffViewer): boolean {
  return on && role !== undefined && role !== 'guest';
}

export type TimeOffSearchResult =
  | { label: string; hint: string; to: 'calendar' }
  | { label: string; hint: string; to: 'settings' };

/** What search offers this viewer for Time off: the calendar, or (admin, off) the page that turns it on, or nothing. */
export function timeOffSearchResult(v: TimeOffViewer): TimeOffSearchResult | null {
  if (showTimeOffCalendar(v)) return { label: 'Time off', hint: 'Calendar', to: 'calendar' };
  if (!v.on && v.role === 'admin') return { label: 'Time off', hint: 'Turn on in Settings', to: 'settings' };
  return null;
}

/** Whether a typed query is looking for Time off. An empty query is not: the palette's plain list stays as it was. */
export function matchesTimeOff(query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return false;
  // Two letters would match half the alphabet; from three, a half-typed word ('vac') already finds it.
  return TIME_OFF_SEARCH_WORDS.some((w) => (q.length >= 3 && w.includes(q)) || q.includes(w));
}
