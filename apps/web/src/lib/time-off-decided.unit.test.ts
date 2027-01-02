import { describe, expect, it } from 'vitest';
import { decidedBy, decidedDay, decidedWhen, windowWords, type DecidedRow } from './time-off-decided';

const row = (o: Partial<DecidedRow> = {}): DecidedRow => ({
  id: 'd1', booking_id: 'b1', user_id: 'u1', name: 'Omar Haddad', kind: 'vacation', start: '2026-12-28', end: '2026-12-31',
  decision: 'approved', decided_by: { user_id: 'a1', name: 'Dana Okafor' } as DecidedRow['decided_by'], decided_at: '2026-12-16T15:10:00Z', note: null, request_note: null, auto: false, booking_status: 'approved', ...o,
});

describe('decided rows (ticket #1451)', () => {
  it('says the days, and says so when the booking was removed after the decision', () => {
    expect(decidedWhen(row())).toBe('28–31 Dec');
    expect(decidedWhen(row({ start: null, end: null, booking_status: null }))).toBe('Days since removed');
    expect(decidedWhen(row({ kind: 'swap', pairs: [{ off: '2026-12-26', work: '2027-01-02' }] }))).toBe('Sat 26 Dec off, work Sat 2 Jan');
  });
  it('names who decided, as "you" for the viewer, and an automatic approval as what it was', () => {
    expect(decidedBy(row(), 'x')).toBe('Approved by Dana Okafor');
    expect(decidedBy(row(), 'a1')).toBe('Approved by you');
    expect(decidedBy(row({ decision: 'declined' }), 'x')).toBe('Declined by Dana Okafor');
    expect(decidedBy(row({ auto: true, decided_by: { user_id: null, name: null } }), 'x')).toBe('Approved automatically when approvals were switched off');
    expect(decidedBy(row({ decided_by: { user_id: null, name: null } }), 'x')).toBe('Approved by an admin');
  });
  it('words the window the server used, never "all time"', () => {
    expect(decidedDay('2026-12-16T15:10:00Z')).toBe('16 Dec');
    expect(windowWords('2025-12-23', '2026-12-23')).toBe('Decisions from 23 Dec 2025 to 23 Dec 2026.');
    // The real API sends `to: null` when no end date was asked for (it crashed the tab once: ticket #1451, round 2).
    expect(windowWords('2025-12-23', null)).toBe('Decisions from 23 Dec 2025 until today.');
  });
});
