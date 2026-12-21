import { describe, expect, it } from 'vitest';
import {
  nextRun,
  recurrenceToForm,
  buildRecurrence,
  describeRecurrence,
  DEFAULT_RECURRENCE_FORM,
  type RecurrenceFormState,
} from './source-recurrence';

describe('buildRecurrence — form state → API body', () => {
  it('daily uses the picked time of day', () => {
    expect(buildRecurrence({ ...DEFAULT_RECURRENCE_FORM, kind: 'daily', timeOfDay: '14:30' })).toEqual({
      kind: 'daily',
      hour: 14,
      minute: 30,
    });
  });

  it('weekly carries the weekday plus time', () => {
    const form: RecurrenceFormState = { kind: 'weekly', timeOfDay: '08:05', weekday: 3, minute: 0 };
    expect(buildRecurrence(form)).toEqual({ kind: 'weekly', weekday: 3, hour: 8, minute: 5 });
  });

  it('hourly carries only the minute and ignores time-of-day', () => {
    const form: RecurrenceFormState = { kind: 'hourly', timeOfDay: '09:00', weekday: 1, minute: 45 };
    expect(buildRecurrence(form)).toEqual({ kind: 'hourly', minute: 45 });
  });

  it('clamps out-of-range values defensively', () => {
    expect(buildRecurrence({ ...DEFAULT_RECURRENCE_FORM, kind: 'daily', timeOfDay: '99:99' })).toEqual({
      kind: 'daily',
      hour: 23,
      minute: 59,
    });
    expect(buildRecurrence({ kind: 'hourly', timeOfDay: '', weekday: 0, minute: 120 })).toEqual({
      kind: 'hourly',
      minute: 59,
    });
  });

  it('the default form is a daily-09:00 recurrence', () => {
    expect(buildRecurrence(DEFAULT_RECURRENCE_FORM)).toEqual({ kind: 'daily', hour: 9, minute: 0 });
  });
});

describe('describeRecurrence — human label', () => {
  it('labels each recurrence kind', () => {
    expect(describeRecurrence({ kind: 'daily', hour: 9, minute: 0 }, 'day')).toBe('Daily at 09:00 UTC');
    expect(describeRecurrence({ kind: 'hourly', minute: 5 }, 'hour')).toBe('Hourly at :05');
    expect(describeRecurrence({ kind: 'weekly', weekday: 1, hour: 8, minute: 30 }, 'day')).toBe(
      'Weekly on Monday at 08:30 UTC',
    );
  });

  it('falls back to the legacy schedule string when there is no recurrence', () => {
    expect(describeRecurrence(null, '15m')).toBe('Every 15 minutes');
    expect(describeRecurrence(null, 'hour')).toBe('Hourly');
    expect(describeRecurrence(undefined, 'day')).toBe('Daily');
  });
});

describe('recurrenceToForm — a saved schedule opens the picker where it is', () => {
  it('round-trips every kind through buildRecurrence', () => {
    for (const r of [
      { kind: 'hourly', minute: 15 },
      { kind: 'daily', hour: 9, minute: 0 },
      { kind: 'weekly', weekday: 5, hour: 18, minute: 30 },
    ] as const) {
      expect(buildRecurrence(recurrenceToForm(r))).toEqual(r);
    }
  });
});

describe('nextRun — the scheduler rule, so the date shown is the one acted on', () => {
  // Tuesday 2026-12-22 10:20 UTC.
  const now = new Date('2026-12-22T10:20:00Z');
  it('is the next slot after now when the source has synced since the last slot', () => {
    expect(nextRun({ kind: 'daily', hour: 9, minute: 0 }, '2026-12-22T09:00:30Z', now)).toEqual({ kind: 'at', at: new Date('2026-12-23T09:00:00Z') });
    expect(nextRun({ kind: 'hourly', minute: 30 }, '2026-12-22T09:30:10Z', now)).toEqual({ kind: 'at', at: new Date('2026-12-22T10:30:00Z') });
    expect(nextRun({ kind: 'weekly', weekday: 1, hour: 9, minute: 0 }, '2026-12-21T09:00:10Z', now)).toEqual({ kind: 'at', at: new Date('2026-12-28T09:00:00Z') });
  });
  it('is due now when it has never synced or missed the last slot (changing daily to hourly after yesterday\'s run)', () => {
    expect(nextRun({ kind: 'daily', hour: 9, minute: 0 }, null, now)).toEqual({ kind: 'due' });
    expect(nextRun({ kind: 'hourly', minute: 15 }, '2026-12-22T09:00:30Z', now)).toEqual({ kind: 'due' });
  });
  it('moves when the schedule is changed: same last sync, daily vs hourly', () => {
    const last = '2026-12-22T10:05:00Z';
    expect(nextRun({ kind: 'daily', hour: 9, minute: 0 }, last, now)).toEqual({ kind: 'at', at: new Date('2026-12-23T09:00:00Z') });
    expect(nextRun({ kind: 'hourly', minute: 0 }, last, now)).toEqual({ kind: 'at', at: new Date('2026-12-22T11:00:00Z') });
  });
  it('has nothing to report for a legacy source with no recurrence', () => {
    expect(nextRun(null, null, now)).toBeNull();
  });
  it('does not mutate the clock it was given', () => {
    const t = new Date(now);
    nextRun({ kind: 'weekly', weekday: 3, hour: 1, minute: 0 }, null, t);
    expect(t.getTime()).toBe(now.getTime());
  });
});
