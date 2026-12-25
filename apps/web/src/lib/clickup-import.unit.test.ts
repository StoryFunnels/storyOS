import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  callLimitWords,
  chooserRows,
  clickupHeadline,
  clickupOutcomeLine,
  clickupPreviewBlocker,
  clickupPreviewMatches,
  clickupReportFacts,
  clickupRunningLine,
  coveredByChoice,
  itemSize,
  parseCallLimit,
  type ClickUpItem,
  type ClickUpPreview,
  type ClickUpReport,
} from './clickup-import';

const items: ClickUpItem[] = [
  { id: 'space:1', name: 'Pinewood Co / Product', kind: 'space', counts: { folders: 1, lists: 3, tasks: 40 } },
  { id: 'folder:10', name: 'Product / Roadmap', kind: 'folder', counts: { lists: 2, tasks: 30 } },
  { id: 'list:100', name: 'Product / Roadmap / Q1', kind: 'list', counts: { tasks: 20 } },
  { id: 'list:101', name: 'Product / Roadmap / Q2', kind: 'list', counts: { tasks: 10 } },
  { id: 'list:102', name: 'Product / Bugs', kind: 'list', counts: { tasks: null } },
  { id: 'space:2', name: 'Pinewood Co / Sales', kind: 'space', counts: { folders: 0, lists: 1, tasks: 5 } },
  { id: 'list:200', name: 'Sales / Leads', kind: 'list', counts: { tasks: 5 } },
];

describe('the ClickUp chooser (ticket #1504)', () => {
  const rows = chooserRows(items);
  it('draws each row at its depth with the short name, from the kind and the path', () => {
    expect(rows.map((r) => [r.label, r.depth])).toEqual([['Product', 0], ['Roadmap', 1], ['Q1', 2], ['Q2', 2], ['Bugs', 1], ['Sales', 0], ['Leads', 1]]);
  });
  it('a list in a folder is covered by the folder and the space; a loose list only by its space; a space by nothing', () => {
    const by = (id: string) => rows.find((r) => r.item.id === id)!.coveredBy;
    expect(by('list:100')).toEqual(['space:1', 'folder:10']);
    expect(by('list:102')).toEqual(['space:1']);
    expect(by('list:200')).toEqual(['space:2']);
    expect(by('space:1')).toEqual([]);
  });
  it('a row is drawn ticked and locked only when something above it is chosen, never by its own tick', () => {
    const q1 = rows.find((r) => r.item.id === 'list:100')!;
    expect(coveredByChoice(q1, ['space:1'])).toBe(true);
    expect(coveredByChoice(q1, ['folder:10'])).toBe(true);
    expect(coveredByChoice(q1, ['list:100'])).toBe(false);
    expect(coveredByChoice(q1, ['space:2'])).toBe(false);
  });
  it('says a task count ClickUp did not give is not counted, never 0', () => {
    expect(itemSize(items[4]!)).toBe('task count not known yet');
    expect(itemSize(items[0]!)).toBe('3 lists · 40 tasks');
    expect(itemSize({ id: 'x', name: 'x', kind: 'list', counts: { tasks: 0 } })).toBe('0 tasks');
  });
});

describe('the call limit (ticket #1504)', () => {
  it('accepts a whole number from 5 to 200,000 and nothing else, so the API never gets a value it would refuse', () => {
    expect(parseCallLimit('5000')).toBe(5000);
    expect(parseCallLimit(' 5 ')).toBe(5);
    expect(parseCallLimit('200000')).toBe(200000);
    for (const bad of ['', '4', '200001', '12.5', '-3', 'abc', '1e3', '99999999']) expect(parseCallLimit(bad)).toBeNull();
  });
  it('the preview button says why it is off, in order: connect, choose, the limit, busy', () => {
    const ok = { connected: true, chosen: 1, busy: false, limitOk: true };
    expect(clickupPreviewBlocker({ ...ok, connected: false })).toMatch(/Connect ClickUp/);
    expect(clickupPreviewBlocker({ ...ok, chosen: 0 })).toMatch(/at least one space, folder or list/);
    expect(clickupPreviewBlocker({ ...ok, limitOk: false })).toMatch(/whole number from 5 to 200,000/);
    expect(clickupPreviewBlocker({ ...ok, busy: true })).toMatch(/Reading/);
    expect(clickupPreviewBlocker(ok)).toBeNull();
  });
  it('the preview carries one line of numbers; the rule for reaching the limit is said once, under the field', () => {
    expect(callLimitWords({ import_estimate: 120, limit_for_the_run: 5000 }, true, 40)).toEqual(['About 120 calls of your 5,000 limit (40 for comments), about 2 minutes.']);
    expect(callLimitWords({ import_estimate: 90, limit_for_the_run: 5000 }, false)).toEqual(['About 90 calls of your 5,000 limit, about 1 minute.']);
    const over = callLimitWords({ import_estimate: 9000, limit_for_the_run: 5000 }, true, null);
    expect(over[0]).not.toMatch(/for comments/);
    expect(over.join(' ')).toMatch(/more than the limit.*stop before the call that would pass it.*Start it again to carry on/);
    const src = readFileSync(new URL('../components/settings/clickup-import.tsx', import.meta.url), 'utf8');
    expect(src).toMatch(/stops before the call that would pass it, keeps what it copied, and carries on from there when you start it again/);
    expect(src).toMatch(/is the default\./);
    expect(src).not.toMatch(/is the usual/);
  });
  it('a row with an uncounted row inside says "at least", never a whole it does not know', () => {
    const space = { id: 'space:1', name: 'Product', kind: 'space' as const, counts: { lists: 3, tasks: 40 } };
    expect(itemSize(space, true)).toBe('3 lists · at least 40 tasks');
    expect(itemSize(space, false)).toBe('3 lists · 40 tasks');
    expect(itemSize({ id: 'list:9', name: 'Bugs', kind: 'list', counts: { tasks: null } }, true)).toBe('task count not known yet');
  });
});

describe('a preview describes exactly one choice (ticket #1504)', () => {
  const was = { items: ['space:1', 'list:200'], comments: true, limit: 5000 };
  it('is current only for the same choice, comments setting and limit, in any order', () => {
    expect(clickupPreviewMatches(was, { items: ['list:200', 'space:1'], comments: true, limit: 5000 })).toBe(true);
    expect(clickupPreviewMatches(was, { items: ['space:1'], comments: true, limit: 5000 })).toBe(false);
    expect(clickupPreviewMatches(was, { items: ['space:1', 'list:200'], comments: false, limit: 5000 })).toBe(false);
    expect(clickupPreviewMatches(was, { items: ['space:1', 'list:200'], comments: true, limit: 100 })).toBe(false);
    expect(clickupPreviewMatches(was, { items: ['space:1', 'list:200'], comments: true, limit: null })).toBe(false);
    expect(clickupPreviewMatches(null, { items: [], comments: true, limit: 5000 })).toBe(false);
  });
});

describe('words for a preview, a run and a report', () => {
  const preview = (over: Partial<ClickUpPreview> = {}): ClickUpPreview => ({ preview_id: 'p', expires_at: '2030-01-01T00:00:00Z', total: 40, counts: { spaces: 1, folders: 1, lists: 3 }, mapping: [], will_not_come_across: [], ...over });
  it('the headline says the task count is not known when ClickUp gave no total', () => {
    expect(clickupHeadline(preview())).toEqual(['1 space', '1 folder', '3 lists', '40 tasks']);
    expect(clickupHeadline(preview({ total: null }))).toContain('task count not known yet');
  });
  it('a running line uses only the numbers the run reports', () => {
    expect(clickupRunningLine({ run_id: 'r', state: 'running', progress: { stage: 'records', lists_done: 1, lists_total: 3, tasks_written: 120, api_calls: 15 } })).toBe('Copying tasks · list 2 of 3 · 120 tasks written · 15 ClickUp calls used');
    expect(clickupRunningLine({ run_id: 'r', state: 'running', progress: null })).toBe('Starting');
  });
  const report = (over: Partial<ClickUpReport> = {}): ClickUpReport => ({ run_id: 'r', state: 'done', counts: { created: 40, updated: 0 }, did_not_come_across: [], problems: [], ...over });
  it('a done run with things left behind is still done, and points at the lists', () => {
    expect(clickupOutcomeLine(report())).toBe('Imported 40 tasks.');
    const line = clickupOutcomeLine(report({ did_not_come_across: [{ what: 'a', why: 'b' }], problems: ['p'] }));
    expect(line).toContain('1 thing did not come across and 1 problem to read');
    expect(line).toContain('both lists are below');
    expect(clickupOutcomeLine(report({ state: 'failed' }))).toMatch(/does not duplicate/);
    expect(clickupOutcomeLine(report({ state: 'unknown' }))).toMatch(/no import with that id/);
  });
  it('the report facts name only what the run gave, including a rate-limit wait', () => {
    const facts = clickupReportFacts(report({ detail: { comments: { created: 7, already_there: 0, skipped: 1 }, api_calls: { used: 90, rate_limited_waits: 2 }, people: { seen: 3, matched_to_members: 2, not_members: 1 } } }));
    expect(facts[0]).toBe('Comments: 7 copied, 1 skipped.');
    expect(facts.join(' ')).toMatch(/2 matched to members, 1 not members/);
    expect(facts.join(' ')).toMatch(/waited 2 times for ClickUp's rate limit/);
    expect(clickupReportFacts(report())).toEqual([]);
  });
});

describe('the screen', () => {
  const src = readFileSync(fileURLToPath(new URL('../components/settings/clickup-import.tsx', import.meta.url)), 'utf8');
  it('never holds, sends or shows the API key: it is entered on the connection card only', () => {
    expect(src).not.toMatch(/api_key|access_token|password|secret|token/i);
  });
  it('sends the chosen ids, the comments choice and the call limit, and starts only from a preview', () => {
    expect(src).toContain("body: { source: 'clickup', items: chosen, options: { comments, max_api_calls: limit } }");
    expect(src).toContain("body: { preview_id: preview!.preview_id, source: 'clickup' }");
  });
  it('draws the Import button always and disables it with a reason, and lists what will not come across before it', () => {
    expect(src).toMatch(/<Button disabled=\{sBlock !== null\}/);
    expect(src).toContain('{sBlock && <p');
    expect(src.indexOf('<PreviewView')).toBeLessThan(src.indexOf('title="Import"'));
    expect(src).toContain('What will not come across');
  });
  it('keeps the workspace-home link when the report names no spaces, and links each space when it does', () => {
    const run = readFileSync(fileURLToPath(new URL('../components/settings/import-run.tsx', import.meta.url)), 'utf8');
    expect(run).toContain('open the workspace');
    expect(run).toContain('/s/${s.id}');
    expect(src).toContain('<ImportSpacesLine');
  });
});

describe('the headline matches the tree when a list is uncounted (ticket #1504)', () => {
  const base = { preview_id: 'p', expires_at: '', total: 40, counts: { lists: 3 }, mapping: [], will_not_come_across: [] };
  it('says "at least" when any list has no count, plain when all have one', () => {
    const lists = (a: number | null) => [{ id: '1', name: 'Q1', space: 'P', folder: null, tasks: 20, statuses: [], fields: 1 }, { id: '2', name: 'Bugs', space: 'P', folder: null, tasks: a, statuses: [], fields: 1 }];
    expect(clickupHeadline({ ...base, detail: { lists: lists(null) } })).toContain('at least 40 tasks');
    expect(clickupHeadline({ ...base, detail: { lists: lists(20) } })).toContain('40 tasks');
    expect(clickupHeadline({ ...base, detail: { lists: lists(20) } })).not.toContain('at least 40 tasks');
  });
});
