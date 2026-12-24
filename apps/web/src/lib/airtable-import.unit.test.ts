import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  classifyStartFailure,
  countWords,
  outcomeLine,
  previewBlocker,
  previewExpired,
  previewHeadline,
  previewMatches,
  previewMinutesLeft,
  reportSpaces,
  runIdFromSearch,
  runningLine,
  shouldPollRun,
  startBlocker,
  type AirtablePreview,
  type RunReport,
} from './airtable-import';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const preview = (over: Partial<AirtablePreview> = {}): AirtablePreview => ({
  preview_id: 'p1',
  expires_at: new Date(NOW + 20 * 60_000).toISOString(),
  total: 207,
  counts: { tables: 3, fields: 20, relations: 2 },
  mapping: [],
  will_not_come_across: [],
  ...over,
});
const report = (over: Partial<RunReport> = {}): RunReport => ({ run_id: 'r1', state: 'done', counts: { records: 207 }, did_not_come_across: [], problems: [], ...over });

describe('a number the source did not give is never drawn as zero', () => {
  it('null reads "not counted", zero reads as zero', () => {
    expect(countWords(null, 'row')).toBe('rows: not counted');
    expect(countWords(0, 'row')).toBe('0 rows');
    expect(countWords(1, 'table')).toBe('1 table');
    expect(countWords(155, 'row')).toBe('155 rows');
  });

  it('a preview that did not count rows says so in its headline', () => {
    expect(previewHeadline(preview({ total: null })).at(-1)).toBe('rows: not counted');
    expect(previewHeadline(preview({ total: 0 })).at(-1)).toBe('0 rows');
    expect(previewHeadline(preview())).toEqual(['3 tables', '20 fields', '2 relations', '207 rows']);
  });
});

describe('nothing starts without a preview that describes what is chosen', () => {
  const base = { preview: preview(), stale: false, now: NOW, busy: false, liveRun: false };

  it('a fresh preview is startable: no blocker', () => {
    expect(startBlocker(base)).toBeNull();
  });

  it('no preview, a stale one, an expired one, a start in flight and a live run each give a reason (never a silent disabled button)', () => {
    expect(startBlocker({ ...base, preview: null })).toMatch(/Preview first/);
    expect(startBlocker({ ...base, stale: true })).toMatch(/changed the choice/);
    expect(startBlocker({ ...base, preview: preview({ expires_at: new Date(NOW - 1000).toISOString() }) })).toMatch(/ran out/);
    expect(startBlocker({ ...base, busy: true })).toBe('Starting…');
    expect(startBlocker({ ...base, liveRun: true })).toMatch(/already running/);
  });

  it('a preview whose expiry cannot be read is expired, not valid', () => {
    expect(previewExpired('not a date', NOW)).toBe(true);
    expect(previewExpired(new Date(NOW + 1).toISOString(), NOW)).toBe(false);
    expect(previewMinutesLeft(new Date(NOW + 90_000).toISOString(), NOW)).toBe(1);
    expect(previewMinutesLeft(new Date(NOW - 1).toISOString(), NOW)).toBe(0);
  });

  it('choosing or unchoosing a base, or flipping the row count, after previewing makes the preview stale', () => {
    expect(previewMatches(['a', 'b'], ['b', 'a'], true, true)).toBe(true);
    expect(previewMatches(['a'], ['a', 'b'], true, true)).toBe(false);
    expect(previewMatches(['a', 'b'], ['a'], true, true)).toBe(false);
    expect(previewMatches(['a'], ['b'], true, true)).toBe(false);
    expect(previewMatches(['a'], ['a'], false, true)).toBe(false);
    expect(previewMatches(null, ['a'], true, true)).toBe(false);
  });

  it('the preview button says what is missing', () => {
    expect(previewBlocker({ connected: false, chosen: 1, busy: false })).toMatch(/Connect Airtable/);
    expect(previewBlocker({ connected: true, chosen: 0, busy: false })).toMatch(/at least one base/);
    expect(previewBlocker({ connected: true, chosen: 1, busy: true })).toMatch(/Reading/);
    expect(previewBlocker({ connected: true, chosen: 1, busy: false })).toBeNull();
  });
});

describe('what a refused start means, from the API\'s own words', () => {
  it('reads a live run, a changed source and a dead preview apart, and leaves anything else to the API\'s message', () => {
    expect(classifyStartFailure(409, 'An Airtable import is already running in this workspace')).toBe('already_running');
    expect(classifyStartFailure(409, 'Airtable has changed since the preview: it showed 207, it holds 400 now.')).toBe('changed');
    expect(classifyStartFailure(422, 'That preview has expired. Nothing was written.')).toBe('expired');
    expect(classifyStartFailure(403, 'Requires admin role')).toBe('other');
    expect(classifyStartFailure(null, 'network')).toBe('other');
  });
});

describe('following a run', () => {
  it('polls while running or unknown, and stops once it has finished or failed', () => {
    expect(shouldPollRun(undefined)).toBe(true);
    expect(shouldPollRun({ run_id: 'r', state: 'running' })).toBe(true);
    expect(shouldPollRun({ run_id: 'r', state: 'done' })).toBe(false);
    expect(shouldPollRun({ run_id: 'r', state: 'failed' })).toBe(false);
  });

  it('the running line uses only the numbers the run reported', () => {
    expect(runningLine({ run_id: 'r', state: 'running', progress: { stage: 'records', records_written: 1200, api_calls: 14 } })).toBe('Copying records · 1,200 records written · 14 Airtable calls used');
    expect(runningLine({ run_id: 'r', state: 'running', progress: null })).toBe('Starting');
    expect(runningLine({ run_id: 'r', state: 'running', progress: { stage: 'links' } })).toBe('Linking records to each other');
  });

  it('only a safe run id from the address is followed', () => {
    expect(runIdFromSearch('abc-123_x.y:z')).toBe('abc-123_x.y:z');
    expect(runIdFromSearch('../../etc')).toBeNull();
    expect(runIdFromSearch('a b')).toBeNull();
    expect(runIdFromSearch('')).toBeNull();
    expect(runIdFromSearch(null)).toBeNull();
  });
});

describe('the outcome sentence does not call a partial import a plain success', () => {
  it('a clean run says how many records; one with skipped things points at the list', () => {
    expect(outcomeLine(report())).toBe('Imported 207 records.');
    const skipped = outcomeLine(report({ did_not_come_across: [{ what: 'a', why: 'b' }, { what: 'c', why: 'd' }], problems: ['x'] }));
    expect(skipped).toContain('2 things did not come across');
    expect(skipped).toContain('1 problem to read');
    expect(skipped).not.toBe('Imported 207 records.');
    expect(skipped).toContain('both lists are below');
    expect(outcomeLine(report({ did_not_come_across: [{ what: 'a', why: 'b' }] }))).toBe('Imported 207 records. 1 thing did not come across: the list is below.');
    expect(outcomeLine(report({ problems: ['x', 'y'] }))).toBe('Imported 207 records. 2 problems to read: the list is below.');
  });

  it('a failed run says what stays and that starting again does not duplicate', () => {
    expect(outcomeLine(report({ state: 'failed' }))).toMatch(/does not duplicate/);
  });
});

describe('the screen itself', () => {
  const src = readFileSync(fileURLToPath(new URL('../components/settings/airtable-import.tsx', import.meta.url)), 'utf8');

  it('never puts a token in a body it sends (the API refuses a credential-shaped key with a 400)', () => {
    expect(src).not.toMatch(/api_key|access_token|password|secret/i);
    expect(src).toContain("body: { source: 'airtable', items: chosen, options: { count_rows: countRows } }");
    expect(src).toContain("body: { preview_id: preview!.preview_id, source: 'airtable' }");
  });

  it('draws the Import button always and disables it with a reason: no conditional around it', () => {
    expect(src).toMatch(/<Button disabled=\{sBlock !== null\}/);
    expect(src).not.toMatch(/\{preview && <Button/);
    expect(src).toContain('{sBlock && <p');
  });

  it('lists what will not come across in the preview step, which is drawn before the Import step, and not behind a fold', () => {
    const previewDrawn = src.indexOf('<PreviewView');
    const importStep = src.indexOf('title="Import"');
    expect(previewDrawn).toBeGreaterThan(-1);
    expect(previewDrawn).toBeLessThan(importStep);
    const view = src.slice(src.indexOf('function PreviewView'), src.indexOf('function RunView'));
    expect(view).toContain('What will not come across');
    // the list itself is not inside a <details>; only the per-field mapping is
    expect(view.indexOf('airtable-wont-come')).toBeLessThan(view.indexOf('<details'));
    expect(view.slice(0, view.indexOf('airtable-wont-come'))).not.toContain('<details');
  });
});

describe('reportSpaces (ticket #1533)', () => {
  it('lists every space in the order given', () => {
    const spaces = [{ id: 'a', name: 'CRM' }, { id: 'b', name: 'Roadmap' }];
    expect(reportSpaces({ detail: { spaces } })).toEqual(spaces);
  });
  it('is empty, not an error, when detail is absent (unknown run) or spaces is missing (older API)', () => {
    expect(reportSpaces({})).toEqual([]);
    expect(reportSpaces({ detail: {} })).toEqual([]);
    expect(reportSpaces({ detail: { spaces: undefined } })).toEqual([]);
  });
  it('drops an entry with no id, so a dead link is never drawn', () => {
    expect(reportSpaces({ detail: { spaces: [{ id: '', name: 'x' }, { id: 'ok', name: 'Fine' }, null as never] } })).toEqual([{ id: 'ok', name: 'Fine' }]);
  });
  it('the screen keeps the workspace-home link when there is no list', () => {
    const src = readFileSync(fileURLToPath(new URL('../components/settings/airtable-import.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('open the workspace');
    expect(src).toContain('/s/${s.id}');
  });
});
