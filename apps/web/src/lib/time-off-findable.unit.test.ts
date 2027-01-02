import { describe, expect, it } from 'vitest';
import { matchesTimeOff, showTimeOffCalendar, timeOffSearchResult, TIME_OFF_SEARCH_WORDS } from './time-off-findable';

describe('ticket #1576: Time off is findable', () => {
  it('the calendar row is for members and admins when it is on, never a guest, never while the role is unknown', () => {
    expect(showTimeOffCalendar({ on: true, role: 'admin' })).toBe(true);
    expect(showTimeOffCalendar({ on: true, role: 'member' })).toBe(true);
    expect(showTimeOffCalendar({ on: true, role: 'guest' })).toBe(false);
    expect(showTimeOffCalendar({ on: true, role: undefined })).toBe(false);
    expect(showTimeOffCalendar({ on: false, role: 'admin' })).toBe(false);
  });

  it('search opens the calendar when it is on, for members too', () => {
    expect(timeOffSearchResult({ on: true, role: 'member' })?.to).toBe('calendar');
    expect(timeOffSearchResult({ on: true, role: 'admin' })?.to).toBe('calendar');
  });

  it('when it is off, only an admin gets a result, and it opens Settings', () => {
    expect(timeOffSearchResult({ on: false, role: 'admin' })?.to).toBe('settings');
    expect(timeOffSearchResult({ on: false, role: 'member' })).toBeNull();
    expect(timeOffSearchResult({ on: false, role: 'guest' })).toBeNull();
    expect(timeOffSearchResult({ on: false, role: undefined })).toBeNull();
  });

  it('a guest never gets a result, on or off', () => {
    expect(timeOffSearchResult({ on: true, role: 'guest' })).toBeNull();
  });

  it('every word the ticket names finds it, in any case and while still being typed', () => {
    for (const q of ['time off', 'Vacation', 'holiday', 'LEAVE', 'sick', 'day off', "who's out", 'whos out', 'tim', 'vac']) {
      expect(matchesTimeOff(q), q).toBe(true);
    }
    expect(TIME_OFF_SEARCH_WORDS).toContain('vacation');
  });

  it('what search must NOT match: an empty query, and unrelated words', () => {
    for (const q of ['', '   ', 'e', 'of', 'invoice', 'roadmap', 'settings']) expect(matchesTimeOff(q), q).toBe(false);
  });
});
