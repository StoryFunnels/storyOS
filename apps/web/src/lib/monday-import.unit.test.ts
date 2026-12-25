import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  callLimitWords,
  chooserRows,
  complexityWords,
  dailyAnswer,
  skippedRow,
  wontComeLine,
  coveredByChoice,
  mondayHeadline,
  mondayOutcomeLine,
  mondayPreviewBlocker,
  mondayPreviewMatches,
  mondayReportFacts,
  mondayRunningLine,
  parseCallLimit,
  sizeWords,
  type MondayItem,
  type MondayReport,
} from './monday-import';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const items: MondayItem[] = [
  { id: 'workspace:main', name: 'Main workspace', kind: 'workspace', counts: { boards: 2, items: null } },
  { id: 'board:1', name: 'Main workspace / Roadmap', kind: 'board', counts: { items: 80 } },
  { id: 'board:2', name: 'Main workspace / Bugs', kind: 'board', counts: { items: null } },
  { id: 'workspace:7', name: 'Sales', kind: 'workspace', counts: { boards: 1, items: null } },
  { id: 'board:3', name: 'Sales / Leads', kind: 'board', counts: { items: 1 } },
];

describe('the monday.com chooser (ticket #1506)', () => {
  const rows = chooserRows(items);
  it('draws each board under its workspace with the short name', () => {
    expect(rows.map((r) => [r.label, r.depth])).toEqual([['Main workspace', 0], ['Roadmap', 1], ['Bugs', 1], ['Sales', 0], ['Leads', 1]]);
  });
  it('a workspace takes every board in it: its boards are covered, a workspace is covered by nothing', () => {
    const by = (id: string) => rows.find((r) => r.item.id === id)!;
    expect(by('board:1').coveredBy).toEqual(['workspace:main']);
    expect(by('board:3').coveredBy).toEqual(['workspace:7']);
    expect(by('workspace:main').coveredBy).toEqual([]);
    expect(coveredByChoice(by('board:1'), ['workspace:main'])).toBe(true);
    expect(coveredByChoice(by('board:1'), ['board:1'])).toBe(false);
    expect(coveredByChoice(by('board:1'), ['workspace:7'])).toBe(false);
  });
  it('says an item count monday.com did not give is not known, never 0, and keeps a real 0', () => {
    expect(sizeWords(items[0]!, [items[1]!, items[2]!])).toBe('2 boards · at least 80 items, 1 board not counted');
    expect(sizeWords(items[0]!)).toBe('2 boards · item count not known');
    expect(sizeWords({ ...items[0]!, counts: { boards: 2, items: 120 } })).toBe('2 boards · 120 items');
    expect(sizeWords(items[2]!)).toBe('item count not known');
    expect(sizeWords(items[3]!)).toBe('1 board · item count not known');
    expect(sizeWords(items[4]!)).toBe('1 item');
    expect(sizeWords({ id: 'board:9', name: 'x / Empty', kind: 'board', counts: { items: 0 } })).toBe('0 items');
  });
});

describe('the options and the preview (ticket #1506)', () => {
  it('accepts a whole call limit from 5 to 200,000 and nothing else', () => {
    expect(parseCallLimit('5000')).toBe(5000);
    for (const bad of ['', '4', '200001', '1.5', 'x']) expect(parseCallLimit(bad)).toBeNull();
  });
  it('the preview button says why it is off, in order', () => {
    const ok = { connected: true, chosen: 1, busy: false, limitOk: true };
    expect(mondayPreviewBlocker({ ...ok, connected: false })).toMatch(/Connect monday\.com/);
    expect(mondayPreviewBlocker({ ...ok, chosen: 0 })).toMatch(/at least one workspace or board/);
    expect(mondayPreviewBlocker({ ...ok, limitOk: false })).toMatch(/from 5 to 200,000/);
    expect(mondayPreviewBlocker({ ...ok, busy: true })).toMatch(/Reading/);
    expect(mondayPreviewBlocker(ok)).toBeNull();
  });
  it('a preview stops matching when the choice, either option or the limit changes', () => {
    const was = { items: ['workspace:7', 'board:1'], updates: true, subitems: true, limit: 5000 };
    const same = { items: ['board:1', 'workspace:7'], updates: true, subitems: true, limit: 5000 as number | null };
    expect(mondayPreviewMatches(was, same)).toBe(true);
    expect(mondayPreviewMatches(null, same)).toBe(false);
    expect(mondayPreviewMatches(was, { ...same, updates: false })).toBe(false);
    expect(mondayPreviewMatches(was, { ...same, subitems: false })).toBe(false);
    expect(mondayPreviewMatches(was, { ...same, limit: null })).toBe(false);
    expect(mondayPreviewMatches(was, { ...same, items: ['board:1'] })).toBe(false);
  });
  it('carries one line of calls, and one more only when the import needs more than the limit', () => {
    expect(callLimitWords({ import_estimate: 40, limit_for_the_run: 5000 })).toEqual(['About 40 calls of your 5,000 limit. Even a Free plan\'s 200 calls a day covers it.']);
    expect(callLimitWords({ import_estimate: 9000, limit_for_the_run: 5000 })[1]).toMatch(/more than the limit.*stop before the call that would pass it.*Start it again to carry on/);
  });
  it('draws the complexity cost as "at least", says when there is no figure, and always says the per-minute limit', () => {
    const c = { sample: null, points_per_item: 40, estimated_points_for_the_import: 48000, limits: 'a personal token has 10 million complexity points a minute', note: 'x' };
    const [head, limits] = complexityWords(c);
    expect(head).toMatch(/^Complexity cost: at least 48,000 points/);
    expect(head).toMatch(/measured on a sample, so a real run can cost more/);
    expect(limits).toMatch(/10 million complexity points a minute/);
    expect(complexityWords({ ...c, estimated_points_for_the_import: null })[0]).toBe('The preview could not estimate the complexity cost.');
  });
  it('leads with which plan covers the calls, and says when no plan does', () => {
    expect(dailyAnswer(200)).toMatch(/Even a Free plan's 200 calls a day covers it/);
    expect(dailyAnswer(201)).toMatch(/Free plan's 200 calls a day is not enough: you need Standard and Basic \(1,000 a day\)/);
    expect(dailyAnswer(30000)).toMatch(/more than any plan's daily limit \(25,000 a day\).*carries on when you start it again/);
  });
  it('names a dropped column by its title, not its id, and leaves other lines as given', () => {
    expect(wontComeLine('Roadmap / Time tracking (time_tracking): not supported.')).toBe('Roadmap: the "Time tracking" column can\'t come across.');
    expect(wontComeLine('Roadmap / Formula (formula): a formula is copied once as plain values')).toBe('Roadmap: the "Formula" column can\'t come across (a formula is copied once as plain values).');
    expect(wontComeLine('Files are downloaded and stored in StoryOS during the import.')).toBe('Files are downloaded and stored in StoryOS during the import.');
    expect(skippedRow({ what: 'Roadmap / Time tracking (time_tracking)', why: 'not supported' })).toEqual({ what: 'Roadmap: the "Time tracking" column', why: 'not supported' });
    expect(skippedRow({ what: 'File brief.pdf', why: 'too large' })).toEqual({ what: 'File brief.pdf', why: 'too large' });
  });
  it('counts the boards that have a count, says how many it could not count, and names the subitems database', () => {
    const base = { preview_id: 'p', expires_at: '', mapping: [], will_not_come_across: [] };
    const boards = [{ id: '1', name: 'Roadmap', workspace: 'W', items: 80, fields: 5, subitems: 3 }, { id: '2', name: 'Bugs', workspace: 'W', items: null, fields: 4, subitems: null }];
    expect(mondayHeadline({ ...base, total: null, counts: { workspaces: 1, boards: 2 }, detail: { boards } })).toEqual(['1 space', '2 boards', 'at least 80 items (1 board not counted)', '1 database for subitems (subitems are counted as it runs)']);
  });
  it('leaves out a zero count and says when the item count is not known', () => {
    const base = { preview_id: 'p', expires_at: '', mapping: [], will_not_come_across: [] };
    expect(mondayHeadline({ ...base, total: 120, counts: { workspaces: 1, boards: 2 } })).toEqual(['1 space', '2 boards', '120 items']);
    expect(mondayHeadline({ ...base, total: null, counts: { workspaces: 0, boards: 1 } })).toEqual(['1 board', 'item count not known yet']);
  });
  it('says the daily limit and the complexity before Import, and offers Import only from a fresh preview', () => {
    const src = read('../components/settings/monday-import.tsx');
    expect(src).toContain("monday.com&apos;s limits by plan");
    expect(src).toContain('complexityWords(complexity)');
    expect(src).toMatch(/<Button disabled=\{sBlock !== null\}/);
    expect(src.indexOf('<PreviewView')).toBeLessThan(src.indexOf('title="Import"'));
    expect(src).toContain("body: { preview_id: preview!.preview_id, source: 'monday' }");
    expect(src).toContain("body: { source: 'monday', items: chosen, options: { updates, subitems, max_api_calls: limit } }");
    expect(src).not.toMatch(/api_key|access_token|password|secret|type="password"/i);
  });
});

describe('the run and the report (ticket #1506)', () => {
  const report = (over: Partial<MondayReport> = {}): MondayReport => ({ state: 'done', counts: { created: 40, updated: 0 }, did_not_come_across: [], problems: [], ...over });
  it('reads a running import from the numbers the run gave and no others', () => {
    expect(mondayRunningLine({ run_id: 'r', state: 'running', progress: { stage: 'records', boards_done: 0, boards_total: 2, items_written: 30, api_calls: 12 } })).toBe('Copying items · board 1 of 2 · 30 items written · 12 monday.com calls used');
    expect(mondayRunningLine({ run_id: 'r', state: 'running', progress: null })).toBe('Starting');
  });
  it('counts items and subitems from the boards, falls back to created plus updated, and says a failed run keeps what it copied', () => {
    const boards = [{ workspace: 'W', board: 'A', items: 30, subitems: 5, monday_count: 30 }, { workspace: 'W', board: 'B', items: 12, subitems: 0, monday_count: 12 }];
    expect(mondayOutcomeLine(report({ detail: { boards } }))).toBe('Imported 42 items and 5 subitems.');
    expect(mondayOutcomeLine(report({ detail: { boards: [boards[1]!] } }))).toBe('Imported 12 items.');
    expect(mondayOutcomeLine(report())).toBe('Imported 40 items.');
    expect(mondayOutcomeLine(report({ state: 'failed' }))).toMatch(/starting it again carries on from where it stopped and does not duplicate anything/);
  });
  it('reads updates, files, people, calls and complexity as facts, only from what the run gave', () => {
    expect(mondayReportFacts(report())).toEqual([]);
    const facts = mondayReportFacts(report({ detail: { comments: { created: 9, already_there: 0, skipped: 2 }, attachments: { stored: 4, already_there: 1, failed: 1 }, people: { seen: 4, matched_to_members: 3, not_members: 1 }, api_calls: { used: 300, rate_limited_waits: 1, complexity_points_charged: 90000 } } })).join(' ');
    expect(facts).toMatch(/Updates \(comments\): 9 copied, 2 skipped/);
    expect(facts).toMatch(/4 stored, 1 already there, 1 could not be stored/);
    expect(facts).toMatch(/3 matched to members, 1 not members/);
    expect(facts).toMatch(/300.*waited 1 time for monday\.com's limit/);
    expect(facts).toMatch(/Complexity charged: 90,000 points/);
  });
  it('links each space the report names, and the workspace home when it names none', () => {
    expect(read('../components/settings/monday-import.tsx')).toContain('<ImportSpacesLine');
  });
});
