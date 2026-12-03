import { describe, expect, it } from 'vitest';
import type { WakeDto } from './types';
import { describeHold, describeRun } from './status';
import { resumeMoment } from './words';

/**
 * Ticket #1399 — every wait names its resume moment through ONE rule (`resumeMoment`): an instant that has passed is "shortly" with no day
 * or time, never a weekday for a moment that has gone ("resumes Tue 00:00" for last Tuesday). `now` is passed, never read from the clock.
 */
const TZ = { timeZone: 'UTC' };
const UNTIL = '2026-12-01T00:00:00.000Z';
const at = (iso: string) => new Date(iso);
// The same instant, then a day after, then 19 days after: all past. Then one second before: still ahead.
const PAST = ['2026-12-01T00:00:00.000Z', '2026-12-02T10:00:00.000Z', '2026-12-20T10:00:00.000Z'];
const AHEAD = '2026-11-30T23:59:59.000Z';

const runner = { chosen_tool: 'claude', tools: [] } as never;
const wake = (state: 'waiting_for_hours' | 'waiting_for_reserve' | 'waiting_for_budget', until: string): WakeDto =>
  ({ run_state: { state, until, budget_metric: state === 'waiting_for_budget' ? 'runs' : undefined } }) as unknown as WakeDto;

describe('resumeMoment', () => {
  it('a passed instant is "shortly", at or after the moment itself', () => {
    for (const now of PAST) expect(resumeMoment(UNTIL, at(now), TZ), now).toEqual({ past: true, text: 'shortly' });
  });
  it('an instant still ahead keeps its weekday and time', () => {
    expect(resumeMoment(UNTIL, at(AHEAD), TZ)).toEqual({ past: false, text: 'Tue 00:00' });
  });
});

describe('every wait says "shortly" for a passed moment and keeps the weekday and time for a coming one', () => {
  it.each(PAST)('working hours, reserve, budget and limit at %s', (now) => {
    const n = at(now);
    expect(describeHold(runner, { reason: 'working_hours', resumes_at: UNTIL }, n, TZ).label).toBe('Outside working hours, resumes shortly');
    expect(describeHold(runner, { reason: 'reserve', resumes_at: UNTIL }, n, TZ).label).toBe('Keeping your reserve, resumes shortly');
    expect(describeHold(runner, { reason: 'limit_reached', resumes_at: UNTIL }, n, TZ).label).toMatch(/limit to reset shortly$/);
    expect(describeRun(wake('waiting_for_hours', UNTIL), { ...TZ, now: n }).label).toBe('Outside working hours, resumes shortly');
    expect(describeRun(wake('waiting_for_reserve', UNTIL), { ...TZ, now: n }).label).toBe('Keeping your reserve, resumes shortly');
    expect(describeRun(wake('waiting_for_budget', UNTIL), { ...TZ, now: n }).label).toBe('Monthly run budget reached, resumes shortly');
  });

  it('no wait prints a weekday or "at shortly" for a passed moment', () => {
    const n = at('2026-12-20T10:00:00.000Z');
    const labels = [
      describeHold(runner, { reason: 'limit_reached', resumes_at: UNTIL }, n, TZ).label,
      describeRun(wake('waiting_for_hours', UNTIL), { ...TZ, now: n }).label,
    ];
    for (const l of labels) {
      expect(l).not.toMatch(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/);
      expect(l).not.toMatch(/at shortly/);
    }
  });

  it('a moment still ahead is unchanged on every wait', () => {
    const n = at(AHEAD);
    expect(describeHold(runner, { reason: 'working_hours', resumes_at: UNTIL }, n, TZ).label).toBe('Outside working hours, resumes Tue 00:00');
    expect(describeHold(runner, { reason: 'reserve', resumes_at: UNTIL }, n, TZ).label).toBe('Keeping your reserve, resumes Tue 00:00');
    expect(describeHold(runner, { reason: 'limit_reached', resumes_at: UNTIL }, n, TZ).label).toMatch(/limit to reset at Tue 00:00$/);
    expect(describeRun(wake('waiting_for_reserve', UNTIL), { ...TZ, now: n }).label).toBe('Keeping your reserve, resumes Tue 00:00');
    expect(describeRun(wake('waiting_for_budget', UNTIL), { ...TZ, now: n }).label).toBe('Monthly run budget reached, resumes Tue 00:00');
  });

  it('no resume time still promises none', () => {
    expect(describeHold(runner, { reason: 'reserve', resumes_at: null } as never, at(AHEAD), TZ).label).toBe('Keeping your reserve');
  });
});
