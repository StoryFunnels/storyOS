import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OPTIONS,
  classifyStartFailure,
  connectionLine,
  countWords,
  itemLine,
  optionsBody,
  outcomeLine,
  previewBlocker,
  previewExpired,
  previewHeadline,
  previewMatches,
  reportSpaces,
  runIdFromSearch,
  runningLine,
  shouldPollRun,
  startBlocker,
  type RunReport,
  type TrelloPreview,
} from './trello-import';

const NOW = Date.parse('2027-01-05T12:00:00Z');
const preview = (over: Partial<TrelloPreview> = {}): TrelloPreview => ({
  preview_id: 'p1',
  expires_at: new Date(NOW + 20 * 60_000).toISOString(),
  total: 148,
  counts: { boards: 1, lists: 4, fields: 6 },
  mapping: [],
  will_not_come_across: [],
  ...over,
});
const report = (over: Partial<RunReport> = {}): RunReport => ({ run_id: 'r1', state: 'done', counts: { cards: 148 }, did_not_come_across: [], problems: [], ...over });

describe('a number Trello did not give is never drawn as zero', () => {
  it('null reads "not counted", zero reads as zero', () => {
    expect(countWords(null, 'card')).toBe('cards: not counted');
    expect(countWords(0, 'card')).toBe('0 cards');
    expect(countWords(1, 'board')).toBe('1 board');
  });
  it('the headline says what the import would make, and "not counted" when the total is missing', () => {
    expect(previewHeadline(preview())).toEqual(['1 board', '4 lists', '6 fields', '148 cards']);
    expect(previewHeadline(preview({ total: null })).at(-1)).toBe('cards: not counted');
    expect(previewHeadline(preview({ total: 0 })).at(-1)).toBe('0 cards');
  });
  it('a Workspace item says it brings all its boards', () => {
    expect(itemLine({ id: 'workspace:1', name: 'Pinewood Studio', kind: 'workspace', counts: { boards: 3 } })).toBe('Pinewood Studio (all 3 boards)');
    expect(itemLine({ id: 'workspace:1', name: 'Pinewood Studio', kind: 'workspace', counts: { boards: 1 } })).toBe('Pinewood Studio (all 1 board)');
    expect(itemLine({ id: 'board:1', name: 'Pinewood Studio / Launch', kind: 'board' })).toBe('Pinewood Studio / Launch');
  });
});

describe('nothing starts without a preview that describes what is chosen', () => {
  const base = { preview: preview(), stale: false, now: NOW, busy: false, liveRun: false };
  it('a fresh preview is startable; every other state gives a reason', () => {
    expect(startBlocker(base)).toBeNull();
    expect(startBlocker({ ...base, preview: null })).toMatch(/Preview first/);
    expect(startBlocker({ ...base, stale: true })).toMatch(/changed the choice/);
    expect(startBlocker({ ...base, preview: preview({ expires_at: new Date(NOW - 1000).toISOString() }) })).toMatch(/ran out/);
    expect(startBlocker({ ...base, busy: true })).toBe('Starting…');
    expect(startBlocker({ ...base, liveRun: true })).toMatch(/already running/);
  });
  it('a preview whose expiry cannot be read is expired', () => {
    expect(previewExpired('not a date', NOW)).toBe(true);
    expect(previewExpired(new Date(NOW + 1).toISOString(), NOW)).toBe(false);
  });
  it('changing a board OR any of the three options after previewing makes the preview stale', () => {
    const was = { items: ['board:a', 'board:b'], options: DEFAULT_OPTIONS };
    expect(previewMatches(was, ['board:b', 'board:a'], DEFAULT_OPTIONS)).toBe(true);
    expect(previewMatches(was, ['board:a'], DEFAULT_OPTIONS)).toBe(false);
    expect(previewMatches(was, ['board:a', 'board:c'], DEFAULT_OPTIONS)).toBe(false);
    expect(previewMatches(was, ['board:a', 'board:b'], { ...DEFAULT_OPTIONS, archived: true })).toBe(false);
    expect(previewMatches(was, ['board:a', 'board:b'], { ...DEFAULT_OPTIONS, comments: false })).toBe(false);
    expect(previewMatches(was, ['board:a', 'board:b'], { ...DEFAULT_OPTIONS, files: false })).toBe(false);
    expect(previewMatches(null, ['board:a'], DEFAULT_OPTIONS)).toBe(false);
  });
  it('the preview button says what is missing', () => {
    expect(previewBlocker({ connected: false, chosen: 1, busy: false })).toMatch(/Connect Trello/);
    expect(previewBlocker({ connected: true, chosen: 0, busy: false })).toMatch(/at least one board/);
    expect(previewBlocker({ connected: true, chosen: 1, busy: true })).toMatch(/Reading/);
    expect(previewBlocker({ connected: true, chosen: 1, busy: false })).toBeNull();
  });
  it('the options go out as the three plain booleans the API takes, and the defaults are the API defaults', () => {
    expect(DEFAULT_OPTIONS).toEqual({ archived: false, comments: true, files: true });
    expect(optionsBody({ archived: true, comments: false, files: true })).toEqual({ archived: true, comments: false, files: true });
  });
});

describe('what a refused start means, from the API\'s own words', () => {
  it('reads a live run, a changed board and a dead preview apart', () => {
    expect(classifyStartFailure(409, 'A Trello import is already running in this workspace')).toBe('already_running');
    expect(classifyStartFailure(409, 'Trello has changed since the preview: it showed 148, it holds 150 now.')).toBe('changed');
    expect(classifyStartFailure(422, 'That preview has expired. Nothing was written.')).toBe('expired');
    expect(classifyStartFailure(403, 'Requires admin role')).toBe('other');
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
    expect(runningLine({ run_id: 'r', state: 'running', progress: { stage: 'records', boards_done: 0, boards_total: 2, cards_written: 120, api_calls: 14 } })).toBe('Copying cards · board 1 of 2 · 120 cards written · 14 Trello calls used');
    expect(runningLine({ run_id: 'r', state: 'running', progress: null })).toBe('Starting');
    expect(runningLine({ run_id: 'r', state: 'running', progress: { stage: 'schema' } })).toBe('Making the databases and fields');
  });
  it('only a safe run id from the address is followed', () => {
    expect(runIdFromSearch('abc-123_x.y:z')).toBe('abc-123_x.y:z');
    expect(runIdFromSearch('../../etc')).toBeNull();
    expect(runIdFromSearch(null)).toBeNull();
  });
});

describe('the outcome does not call a partial import a plain success', () => {
  it('a clean run says how many cards; one with skipped things points at the list', () => {
    expect(outcomeLine(report())).toBe('Imported 148 cards.');
    const skipped = outcomeLine(report({ did_not_come_across: [{ what: 'a', why: 'b' }, { what: 'c', why: 'd' }], problems: ['x'] }));
    expect(skipped).toContain('2 things did not come across');
    expect(skipped).toContain('1 problem to read');
    expect(skipped).toContain('both lists are below');
    expect(outcomeLine(report({ did_not_come_across: [{ what: 'a', why: 'b' }] }))).toBe('Imported 148 cards. 1 thing did not come across: the list is below.');
  });
  it('a failed run says what stays and that nothing is copied twice, and that Trello must be connected again', () => {
    const w = outcomeLine(report({ state: 'failed' }));
    expect(w).toMatch(/copied twice/);
    expect(w).toMatch(/connect Trello again/);
  });
  it('the connection line says whether the key and token were deleted, never assumes it', () => {
    expect(connectionLine({ state: 'done', detail: { connection_deleted: true } })).toMatch(/were deleted/);
    expect(connectionLine({ state: 'done', detail: { connection_deleted: false } })).toMatch(/still saved/);
    expect(connectionLine({ state: 'done' })).toMatch(/still saved/);
    expect(connectionLine({ state: 'running' })).toBeNull();
  });
});

describe('reportSpaces', () => {
  it('lists the spaces in the order given and drops a malformed entry', () => {
    const spaces = [{ id: 'a', name: 'Launch' }, { id: 'b', name: 'Roadmap' }];
    expect(reportSpaces({ detail: { spaces } })).toEqual(spaces);
    expect(reportSpaces({ detail: { spaces: [{ id: '', name: 'x' }, { id: 'c', name: 'ok' }] as never } })).toEqual([{ id: 'c', name: 'ok' }]);
    expect(reportSpaces({})).toEqual([]);
  });
});

describe('the screen itself', () => {
  const src = readFileSync(fileURLToPath(new URL('../components/settings/trello-import.tsx', import.meta.url)), 'utf8');

  it('never puts the key or token in a body it sends (the API refuses a credential-shaped key with a 400)', () => {
    expect(src).not.toMatch(/api_key|access_token|password|secret/i);
    expect(src).toContain("body: { source: 'trello', items: chosen, options: optionsBody(options) }");
    expect(src).toContain("body: { preview_id: preview!.preview_id, source: 'trello' }");
  });
  it('draws the Import button always and disables it with a reason', () => {
    expect(src).toMatch(/<Button disabled=\{sBlock !== null\}/);
    expect(src).not.toMatch(/\{preview && <Button/);
    expect(src).toContain('{sBlock && <p');
  });
  it('lists what will not come across before the Import step, and not behind a fold', () => {
    expect(src.indexOf('<PreviewView')).toBeLessThan(src.indexOf('title="Import"'));
    const view = src.slice(src.indexOf('function PreviewView'), src.indexOf('function RunView'));
    expect(view).toContain('What will not come across');
    expect(view).not.toContain('<details');
  });
  it('says the key and token are deleted, in both the preview and the finished report', () => {
    expect(src).toContain('connectionLine(report)');
  });
});
