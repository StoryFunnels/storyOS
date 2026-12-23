import { describe, expect, it } from 'vitest';
import { alreadyChangedLine, endedLine, headerClock, isLiveWake, lasted, mergeSteps, phaseOf, stepText, stopButton, stopSentence, type AlreadyChanged, type StepDto, type StopResult } from './run-watch';
import { RUN_STATE_NAMES, type RunStateName } from './types';

const w = (state: RunStateName, o: Record<string, unknown> = {}) => ({ run_state: { state, since: '2026-12-23T14:02:00Z' }, created_at: '2026-12-23T14:00:00Z', finished_at: null, status: 'claimed' as const, ...o });
const NOW = new Date('2026-12-23T14:05:00Z');
const none: AlreadyChanged = { total: 0, by_kind: {}, items: [], items_omitted: 0, visibility: 'full', truncated: false };

describe('watching an agent work (ticket #1499)', () => {
  it('every run state the API can emit has a phase, and exactly working / waiting-for-approval / the waits are live', () => {
    const live = RUN_STATE_NAMES.filter((s) => isLiveWake(w(s)));
    expect(live.sort()).toEqual(['needs_approval', 'runner_offline', 'running', 'waiting_for_budget', 'waiting_for_hours', 'waiting_for_limit', 'waiting_for_login', 'waiting_for_reserve', 'waiting_for_runner', 'waiting_for_turn'].sort());
    expect(phaseOf(w('done'))).toBe('finished');
    expect(phaseOf(w('failed'))).toBe('failed');
    expect(phaseOf(w('canceled'))).toBe('stopped');
  });
  it('words the clock: for while it works, waiting while it waits, nothing once it ended', () => {
    expect(headerClock(w('running'), NOW)).toBe('for 3 min');
    expect(headerClock(w('needs_approval'), NOW)).toBe('waiting 3 min');
    expect(headerClock(w('done'), NOW)).toBe('');
    expect(lasted('2026-12-23T14:04:40Z', NOW)).toBe('less than a minute');
    expect(lasted('2026-12-23T12:00:00Z', NOW)).toBe('2 h 5 min');
    expect(lasted('2026-12-23T14:10:00Z', NOW)).toBe('less than a minute');
  });
  it('the button is the server’s: absent without can_stop, Cancel while queued, Stop once a Runner works', () => {
    expect(stopButton({ status: 'claimed' })).toBeNull();
    expect(stopButton({ status: 'queued', can_stop: false })).toBeNull();
    expect(stopButton({ status: 'queued', can_stop: true })).toBe('Cancel');
    expect(stopButton({ status: 'claimed', can_stop: true })).toBe('Stop');
  });
  it('a step the viewer cannot open is said as the server worded it, never as a name', () => {
    const open = { kind: 'record', id: 'r', name: 'Date picker overlaps the cookie banner', label: 'x', readable: true } as const;
    const shut = { kind: 'document', id: null, name: null, label: 'a document you can’t open', readable: false } as const;
    expect(stepText({ verb: 'Read a record', target: open })).toEqual({ verb: 'Read a record', target: 'Date picker overlaps the cookie banner', readable: true });
    expect(stepText({ verb: 'Read a document', target: shut })).toEqual({ verb: 'Read a document', target: 'a document you can’t open', readable: false });
    expect(stepText({ verb: 'Use a tool', target: null }).target).toBeNull();
  });
  it('polled steps merge by seq: a repeat adds nothing, order stays the server’s', () => {
    const s = (seq: number): StepDto => ({ seq, verb: 'Read a record', target: null, at: '2026-12-23T14:02:00Z' });
    expect(mergeSteps([s(1), s(2)], [s(2), s(3)]).map((x) => x.seq)).toEqual([1, 2, 3]);
    const held = [s(1)];
    expect(mergeSteps(held, [s(1)])).toBe(held);
  });
  it('says what already changed, and never more than the server gave', () => {
    expect(alreadyChangedLine(none)).toBe('It only read things before the stop, so nothing on this record changed.');
    expect(alreadyChangedLine({ ...none, total: 3, by_kind: { updated: 2, commented: 1 } })).toBe('What it already did stays: it changed 2 and left a comment on 1.');
    expect(alreadyChangedLine({ ...none, total: 3, by_kind: { updated: 3 }, truncated: true })).toBe('What it already did stays: it changed at least 3.');
    expect(alreadyChangedLine({ ...none, total: 1, visibility: 'limited', by_kind: {} })).toBe('It had already changed things you can’t see. Those changes stay.');
  });
  it('the stop sentence: canceled before it started, stopping, or the server’s own words when nothing changed', () => {
    const r = (o: Partial<StopResult>): StopResult => ({ changed: true, action: 'stopping', run_id: 'r', run_number: 1, state: 'canceled', stopped_by: null, stopped_at: null, message: 'It already finished.', already_changed: none, ...o });
    expect(stopSentence(r({ message: 'Stopped by Ana.' }))).toBe('Stopped by Ana. It only read things before the stop, so nothing on this record changed.');
    expect(stopSentence(r({ action: 'canceled' }))).toBe('Canceled before it started. Nothing ran.');
        expect(stopSentence(r({ changed: false, action: null }))).toBe('It already finished.');
  });
  it('the folded line of an ended run', () => {
    const ended = { ...w('canceled'), finished_at: '2026-12-23T14:04:00Z' };
    expect(endedLine(ended, 4, { stoppedBy: 'Ana' })).toBe('Ana stopped it after 4 steps · ran 2 min');
    expect(endedLine({ ...w('failed'), finished_at: '2026-12-23T14:04:00Z' }, 1)).toBe('Stopped with an error after 1 step · ran 2 min');
    expect(endedLine({ ...w('done'), finished_at: '2026-12-23T14:05:00Z' }, 6)).toBe('6 steps · 3 min');
  });
});
