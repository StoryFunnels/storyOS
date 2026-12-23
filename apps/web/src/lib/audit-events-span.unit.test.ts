import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_REGIONAL, formatDate, formatDateTime, formatTime } from './format';
import { editingSpan } from './audit-events';
import type { SpanClock } from './audit-events';

/** A reader one hour ahead of UTC, with a 24-hour clock: enough to tell "their zone" from UTC without depending on the machine's own zone. */
const plus = (iso: string, hours: number) => new Date(new Date(iso).getTime() + hours * 3_600_000).toISOString();
const readerPlus1: SpanClock = {
  date: (iso) => plus(iso, 1).slice(0, 10),
  time: (iso) => plus(iso, 1).slice(11, 16),
  dateTime: (iso) => `${plus(iso, 1).slice(0, 10)} ${plus(iso, 1).slice(11, 16)}`,
};
const sitting = { edit_count: 12, started_at: '2026-12-21T15:35:02.100Z', ended_at: '2026-12-21T15:47:40.900Z' };

describe('ticket #1524: the Activity panel names the span in the reader’s own time', () => {
  it('without a reader clock it is the audit log’s UTC sentence, unchanged', () => {
    expect(editingSpan(sitting)).toBe('12 saves, 15:35 to 15:47 UTC');
  });

  it('with a reader clock the same sitting reads in that zone, with no zone word', () => {
    expect(editingSpan(sitting, readerPlus1)).toBe('12 saves, 16:35 to 16:47');
  });

  it('a sitting that crosses midnight in the READER’s zone names the end’s day, even when it did not in UTC', () => {
    const late = { edit_count: 5, started_at: '2026-12-21T22:50:00.000Z', ended_at: '2026-12-21T23:10:00.000Z' };
    expect(editingSpan(late)).toBe('5 saves, 22:50 to 23:10 UTC');
    expect(editingSpan(late, readerPlus1)).toBe('5 saves, 23:50 to 2026-12-22 00:10');
  });

  it('only when there was more than one save: a lone save looks as it does today', () => {
    expect(editingSpan({ ...sitting, edit_count: 1 }, readerPlus1)).toBeNull();
  });

  it('an older entry without these values looks as it does today', () => {
    expect(editingSpan({}, readerPlus1)).toBeNull();
    expect(editingSpan({ edit_count: 4 }, readerPlus1)).toBeNull();
    expect(editingSpan({ edit_count: 4, started_at: sitting.started_at }, readerPlus1)).toBeNull();
  });

  it('an unreadable stamp is no span, never "12 saves,  to "', () => {
    expect(editingSpan({ edit_count: 12, started_at: 'not a date', ended_at: 'nor this' }, { date: () => '', time: () => '', dateTime: () => '' })).toBeNull();
  });

  it('the real formatters give a clock time and honour the 12/24 hour preference', () => {
    const iso = '2026-12-21T15:35:02.100Z';
    expect(formatTime(iso, DEFAULT_REGIONAL)).toMatch(/\d{1,2}[:.]\d{2}/);
    expect(formatTime(iso, { ...DEFAULT_REGIONAL, timeFormat: '24h' })).not.toMatch(/AM|PM/i);
    expect(formatTime('nope', DEFAULT_REGIONAL)).toBe('');
    // The panel's formatters are these ones, bound to the viewer's preferences.
    expect(formatDate(iso)).not.toBe('');
    expect(formatDateTime(iso)).toContain(formatTime(iso));
  });

  it('the panel hands the span the viewer-bound formatters (`dates`), not the UTC default', () => {
    const src = readFileSync(new URL('../components/entity/panels.tsx', import.meta.url), 'utf8');
    expect(src).toContain('editingSpan(event.payload, dates)');
  });
});
