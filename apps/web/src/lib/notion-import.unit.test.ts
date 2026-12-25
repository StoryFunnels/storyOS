import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_LIST_WORDS,
  SHARING_NOTE,
  SHARING_STEPS,
  blockLine,
  callLimitWords,
  chooserGroups,
  blockWords,
  droppedBlockLine,
  isKeptEditProse,
  keptPlace,
  previewWontCome,
  reportSkipped,
  sizeWords,
  itemSize,
  keptEdits,
  notionHeadline,
  notionOptionsBody,
  notionOutcomeLine,
  notionPreviewBlocker,
  notionPreviewMatches,
  notionReportFacts,
  notionRunningLine,
  parseCallLimit,
  parsePageLimit,
  type NotionItem,
  type NotionPreview,
  type NotionReport,
} from './notion-import';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const items: NotionItem[] = [
  { id: 'database:a', name: 'Tasks', kind: 'database', counts: { rows: null } },
  { id: 'page:b', name: 'Handbook', kind: 'page', counts: { pages: null } },
  { id: 'database:c', name: 'Projects', kind: 'database', counts: { rows: 12 } },
];

describe('the Notion chooser (ticket #258)', () => {
  it('splits databases from pages and keeps the API order inside each', () => {
    const g = chooserGroups(items);
    expect(g.databases.map((i) => i.id)).toEqual(['database:a', 'database:c']);
    expect(g.pages.map((i) => i.id)).toEqual(['page:b']);
  });
  it('says a size Notion did not give is counted in the preview, never 0', () => {
    expect(itemSize(items[0]!)).toBe('rows counted in the preview');
    expect(itemSize(items[1]!)).toBe('its pages counted in the preview');
    expect(itemSize(items[2]!)).toBe('12 rows');
    expect(itemSize({ id: 'database:z', name: 'Empty', kind: 'database', counts: { rows: 0 } })).toBe('0 rows');
  });
});

describe('what the screen says about sharing (ticket #258)', () => {
  it('says an integration only sees what was shared with it, and how to share, before anything else', () => {
    expect(SHARING_NOTE).toMatch(/only sees the pages and databases that were shared with it/);
    expect(SHARING_NOTE).toMatch(/Notion connection/);
    expect(SHARING_STEPS.join(' ')).toMatch(/••• → Connections → Add connections/);
    // Notion's own word is "connection"; and nothing is promised about sub-pages of a shared page until the API confirms it.
    expect([SHARING_NOTE, ...SHARING_STEPS, EMPTY_LIST_WORDS].join(' ')).not.toMatch(/integration|inside a shared page/i);
  });
  it('says the empty list most likely means nothing is shared yet', () => {
    expect(EMPTY_LIST_WORDS).toMatch(/likely reason is that no page or database has been shared/);
  });
  it('draws the sharing note before the list and the empty sentence only for an empty list', () => {
    const src = read('../components/settings/notion-import.tsx');
    expect(src.indexOf('data-testid="notion-sharing"')).toBeLessThan(src.indexOf('data-testid="notion-databases"'));
    expect(src).toContain('items.data.length === 0 && <p');
  });
});

describe('the options (ticket #258)', () => {
  it('accepts whole numbers in range and nothing else, so the API never gets a value it would refuse', () => {
    expect(parseCallLimit('10000')).toBe(10000);
    expect(parseCallLimit('5')).toBe(5);
    expect(parseCallLimit('1000000')).toBe(1_000_000);
    for (const bad of ['', '4', '1000001', '12.5', '-3', 'abc', '1e3']) expect(parseCallLimit(bad)).toBeNull();
    expect(parsePageLimit('500')).toBe(500);
    expect(parsePageLimit('1')).toBe(1);
    expect(parsePageLimit('5000')).toBe(5000);
    for (const bad of ['', '0', '5001', 'x']) expect(parsePageLimit(bad)).toBeNull();
  });
  it('sends all four options, always', () => {
    expect(notionOptionsBody({ countRows: false, pageBodies: true, calls: 10000, pages: 500 })).toEqual({ count_rows: false, page_bodies: true, max_api_calls: 10000, max_pages: 500 });
  });
  it('the preview button says why it is off, in order', () => {
    const ok = { connected: true, chosen: 1, busy: false, callsOk: true, pagesOk: true };
    expect(notionPreviewBlocker({ ...ok, connected: false })).toMatch(/Connect Notion/);
    expect(notionPreviewBlocker({ ...ok, chosen: 0 })).toMatch(/at least one database or page/);
    expect(notionPreviewBlocker({ ...ok, callsOk: false })).toMatch(/from 5 to 1,000,000/);
    expect(notionPreviewBlocker({ ...ok, pagesOk: false })).toMatch(/from 1 to 5,000/);
    expect(notionPreviewBlocker({ ...ok, busy: true })).toMatch(/Reading/);
    expect(notionPreviewBlocker(ok)).toBeNull();
  });
  it('a preview stops matching when any choice or any of the four options changes', () => {
    const was = { items: ['database:a', 'page:b'], countRows: true, pageBodies: true, calls: 10000, pages: 500 };
    const same = { items: ['page:b', 'database:a'], countRows: true, pageBodies: true, calls: 10000 as number | null, pages: 500 as number | null };
    expect(notionPreviewMatches(was, same)).toBe(true);
    expect(notionPreviewMatches(null, same)).toBe(false);
    expect(notionPreviewMatches(was, { ...same, countRows: false })).toBe(false);
    expect(notionPreviewMatches(was, { ...same, pageBodies: false })).toBe(false);
    expect(notionPreviewMatches(was, { ...same, calls: 5 })).toBe(false);
    expect(notionPreviewMatches(was, { ...same, calls: null })).toBe(false);
    expect(notionPreviewMatches(was, { ...same, pages: 1 })).toBe(false);
    expect(notionPreviewMatches(was, { ...same, items: ['database:a'] })).toBe(false);
  });
});

describe('the preview (ticket #258)', () => {
  const base = (over: Partial<NotionPreview> = {}): NotionPreview => ({ preview_id: 'p', expires_at: '', total: 30, counts: { databases: 2, page_trees: 1, pages: 8 }, mapping: [], will_not_come_across: [], ...over });
  it('draws the call number as a minimum, never as a plain number', () => {
    const [line] = callLimitWords({ import_estimate_at_least: 120, limit_for_the_run: 10000, minutes_at_notions_average_rate: 1 });
    expect(line).toMatch(/^At least 120 calls of your 10,000 limit, about 1 minute at Notion's average rate/);
    expect(line).toMatch(/can be more/);
  });
  it('adds one more line only when even the minimum is over the limit', () => {
    expect(callLimitWords({ import_estimate_at_least: 90, limit_for_the_run: 5000, minutes_at_notions_average_rate: 2 })).toHaveLength(1);
    const over = callLimitWords({ import_estimate_at_least: 9000, limit_for_the_run: 5000, minutes_at_notions_average_rate: 50 });
    expect(over).toHaveLength(2);
    expect(over[1]).toMatch(/more than the limit.*stop before the call that would pass it.*Start it again to carry on/);
  });
  it('says rows were not counted when the preview did not count them, never 0', () => {
    expect(notionHeadline(base({ detail: { rows_counted: true, row_total: 40 } }))).toEqual(['2 databases', '40 rows', '8 pages']);
    expect(notionHeadline(base({ counts: { databases: 1, page_trees: 0, pages: null }, detail: { rows_counted: false, row_total: 0 } }))).toEqual(['1 database', 'rows not counted']);
    expect(notionHeadline(base({ counts: { databases: 0, page_trees: 1, pages: null } }))).toEqual(['pages not counted']);
  });
  it('names the page blocks only when the preview counted them', () => {
    expect(blockLine(base())).toBeNull();
    expect(blockLine(base({ detail: { blocks: null } }))).toBeNull();
    expect(blockLine(base({ detail: { blocks: { mapped: 1200, changed: 30, dropped: 4 } } }))).toBe('Page blocks: 1,200 come across as they are, 30 come across in another form, 4 do not come across.');
  });
  it('lists what will not come across before the Import button, and offers Import only from a fresh preview', () => {
    const src = read('../components/settings/notion-import.tsx');
    expect(src).toMatch(/<Button disabled=\{sBlock !== null\}/);
    expect(src).toContain('{sBlock && <p');
    expect(src.indexOf('<PreviewView')).toBeLessThan(src.indexOf('title="Import"'));
    expect(src).toContain('What will not come across');
    expect(src).toContain("body: { preview_id: preview!.preview_id, source: 'notion' }");
  });
});

describe('the run and the report (ticket #258)', () => {
  const report = (over: Partial<NotionReport> = {}): NotionReport => ({ state: 'done', counts: { created: 38, updated: 2, rows: 40, pages: 12 }, did_not_come_across: [], problems: [], ...over });
  const kept = [{ page: 'Handbook / Onboarding', where: 'document d1' }, { page: 'Launch plan', where: 'Tasks (record r9)' }];
  it('reads a running import from the numbers the run gave and no others', () => {
    expect(notionRunningLine({ run_id: 'r', state: 'running', progress: { stage: 'rows', rows_written: 1200, databases_done: 1, pages_done: 0, api_calls: 77 } })).toBe('Copying rows · 1 database done · 1,200 rows written · 77 Notion calls used');
    expect(notionRunningLine({ run_id: 'r', state: 'running', progress: null })).toBe('Starting');
  });
  it('names each page the run kept as the person edited it, in the report and in the sentence', () => {
    const r = report({ detail: { kept_your_edit: kept } });
    expect(keptEdits(r)).toEqual(kept);
    expect(notionOutcomeLine(r)).toBe('Imported 40 rows and 12 pages. 2 pages were kept as you edited them: the list is below.');
    expect(notionOutcomeLine(report({ detail: { kept_your_edit: [kept[0]!] } }))).toMatch(/1 page was kept as you edited it/);
  });
  it('hides the prose copy of a kept page only when the structured list is there to show it', () => {
    const line = 'Kept your edit: the body of "Launch plan" (Tasks (record r9)) was changed in StoryOS since the last import, so this run left it as it is.';
    expect(isKeptEditProse(report({ detail: { kept_your_edit: kept } }), line)).toBe(true);
    expect(isKeptEditProse(report({ detail: { kept_your_edit: [] } }), line)).toBe(false);
    expect(isKeptEditProse(report(), line)).toBe(false);
    expect(isKeptEditProse(report({ detail: { kept_your_edit: kept } }), 'Notion would not let StoryOS read page X.')).toBe(false);
  });
  it('keeps every problem line that is not a kept page', () => {
    const r = report({ detail: { kept_your_edit: kept }, problems: ['Kept your edit: the body of "A" (B) was changed.', 'Something else went wrong.'] });
    expect(otherProblemsOf(r)).toEqual(['Something else went wrong.']);
  });
  it('reads the blocks, files, people and calls as facts, only from what the run gave', () => {
    expect(notionReportFacts(report())).toEqual([]);
    const facts = notionReportFacts(
      report({
        detail: {
          blocks: { mapped: 900, changed: 20, dropped: 3 },
          files: { stored: 5, already_there: 1, failed: 2, kept_as_links: 4 },
          people: { seen: 6, matched_to_members: 4, not_members: 2 },
          api_calls: { used: 1200, rate_limited_waits: 1 },
        },
      }),
    ).join(' ');
    expect(facts).toMatch(/900 came across as they are, 20 in another form, 3 did not come across/);
    expect(facts).toMatch(/5 stored, 1 already there, 4 kept as links, 2 could not be stored/);
    expect(facts).toMatch(/4 matched to members, 2 not members/);
    expect(facts).toMatch(/1,200.*waited 1 time for Notion's rate limit/);
  });
  it('says a failed run keeps what was copied', () => {
    expect(notionOutcomeLine(report({ state: 'failed' }))).toMatch(/starting it again carries on from where it stopped and does not duplicate anything/);
  });
  it('keeps the workspace-home link when the report names no spaces, and the screen never holds the token', () => {
    const src = read('../components/settings/notion-import.tsx');
    expect(src).toContain('<ImportSpacesLine');
    expect(src).not.toMatch(/api_key|access_token|password|secret|type="password"/i);
    expect(src).not.toMatch(/auth\./);
  });
});

describe('where a kept page is (ticket #258, design review)', () => {
  it('names a record by its database and links a document, and never shows an id as text', () => {
    expect(keptPlace('Pinewood Tasks (record r9)')).toEqual({ text: 'in Pinewood Tasks', documentId: null });
    expect(keptPlace('Tasks (v2) (record r9)')).toEqual({ text: 'in Tasks (v2)', documentId: null });
    expect(keptPlace('document d1')).toEqual({ text: 'a document', documentId: 'd1' });
    expect(keptPlace('somewhere new')).toEqual({ text: 'somewhere new', documentId: null });
  });
});

describe('the words (ticket #258, design review)', () => {
  const d = { page: 'Handbook', type: 'synced_block', where: 'Onboarding', block_id: 'b9', why: 'not supported' };
  it('names a block by what it is, with no API type name or block id', () => {
    expect(blockWords('synced_block')).toBe('a synced block');
    expect(blockWords('embed')).toBe('an embed');
    expect(droppedBlockLine(d)).toBe('Page "Handbook", Onboarding: a synced block can\'t come across (not supported).');
    expect(droppedBlockLine(d)).not.toMatch(/synced_block|b9/);
  });
  it('the preview lists every dropped block in words, as many as it counts, and keeps lines it cannot rebuild as they came', () => {
    const three = [d, { ...d, block_id: 'b10' }, { ...d, page: 'Plan', type: 'child_database', block_id: 'b11' }];
    const p: NotionPreview = {
      preview_id: 'p', expires_at: '', total: null, counts: {}, mapping: [],
      will_not_come_across: ['Comments and discussions are not imported.', ...three.map((x) => `Page "${x.page}", ${x.where} (${x.type}, block ${x.block_id}): ${x.why}`), 'A line the screen has never seen.'],
      detail: { blocks: { mapped: 5, changed: 0, dropped: 3, dropped_where: three } },
    };
    const lines = previewWontCome(p);
    expect(lines).toHaveLength(5);
    expect(lines.filter((l) => /can't come across/.test(l))).toHaveLength(3);
    expect(lines).toContain('A line the screen has never seen.');
    expect(lines.join(' ')).not.toMatch(/block b\d|synced_block|child_database/);
  });
  it('the report words its dropped blocks the same way and leaves every other entry alone', () => {
    const r: NotionReport = {
      state: 'done', counts: {}, problems: [],
      did_not_come_across: [{ what: 'Block synced_block on page "Handbook", Onboarding (block b9)', why: 'not supported' }, { what: 'File x.png', why: 'too large' }],
      detail: { blocks: { mapped: 1, changed: 0, dropped: 1, dropped_where: [d] } },
    };
    expect(reportSkipped(r)).toEqual([{ what: 'Page "Handbook", Onboarding', why: "a synced block can't come across (not supported)" }, { what: 'File x.png', why: 'too large' }]);
  });
  it('shows the counted size beside each item after a preview, and the old sentence for what the preview did not cover', () => {
    const p: NotionPreview = { preview_id: 'p', expires_at: '', total: null, counts: {}, mapping: [], will_not_come_across: [], detail: { databases: [{ id: 'a1', name: 'Tasks', rows: 40, properties: 5 }, { id: 'a2', name: 'Projects', rows: null, properties: 3 }], pages: [{ id: 'b1', name: 'Handbook', pages: 12, folders: 2, left_out: 0 }] } };
    expect(sizeWords({ id: 'database:a1', name: 'Tasks', kind: 'database' }, p)).toBe('40 rows');
    expect(sizeWords({ id: 'database:a2', name: 'Projects', kind: 'database' }, p)).toBe('rows not counted');
    expect(sizeWords({ id: 'page:b1', name: 'Handbook', kind: 'page' }, p)).toBe('12 pages');
    expect(sizeWords({ id: 'database:zz', name: 'Other', kind: 'database', counts: { rows: null } }, p)).toBe('rows counted in the preview');
    expect(sizeWords({ id: 'database:a1', name: 'Tasks', kind: 'database', counts: { rows: null } }, null)).toBe('rows counted in the preview');
  });
  it('says the rows and the pages apart, and what each database wrote, so the report can be checked against the preview', () => {
    const r: NotionReport = { state: 'done', counts: { rows: 50, pages: 12, rows_failed: 2 }, did_not_come_across: [], problems: [], detail: { databases: [{ database: 'Tasks', rows: 40 }, { database: 'Projects', rows: 10 }] } };
    expect(notionOutcomeLine(r)).toBe('Imported 50 rows and 12 pages.');
    expect(notionReportFacts(r)).toEqual(expect.arrayContaining(['Tasks: 40 rows.', 'Projects: 10 rows.', '2 rows could not be written.']));
    expect(notionOutcomeLine({ ...r, counts: { rows: 1, pages: 0 } })).toBe('Imported 1 row.');
  });
  it('uses the labels Notion uses and the plain size of the pages limit', () => {
    const src = read('../components/settings/notion-import.tsx');
    expect(src).toContain('Most pages to take under one page');
    expect(src).toContain('on each row and page');
    expect(src).toContain('if Notion lets the connection read them; any it cannot read are listed in the report');
    const page = read('../app/w/[ws]/settings/integrations/notion/page.tsx');
    expect(page).toContain('Read content');
    expect(page).toContain('Read user info (including email)');
    expect(page).toContain('The steps are under');
  });
});

function otherProblemsOf(r: NotionReport): string[] {
  return r.problems.filter((p) => !isKeptEditProse(r, p));
}
