/**
 * Ticket #258 (web half) — the Notion import screen's logic, kept out of the component so it can be tested without a browser.
 *
 * It drives the same shared import routes as the Airtable and ClickUp screens (`/imports/...`, ticket #1503), source key `notion`, so the
 * rules are the same: nothing is written until a preview has been looked at, everything that will not come across is listed before the
 * Import button, and a number the source did not give is never drawn as 0. What is Notion's own:
 *  - a Notion integration only sees the pages and databases that were SHARED with it, so the screen says that before the list, says how
 *    to share, and when the list is empty says that this is the likely reason;
 *  - what you choose is a database (`database:<id>`) or a root page and everything under it (`page:<id>`), a flat list, no tree;
 *  - the estimate of calls is a MINIMUM (a preview does not read page bodies), so it is always drawn as "at least";
 *  - a re-run keeps a page body someone edited in StoryOS, and the report names each one.
 */
import type { RunState } from '@/lib/airtable-import';

export type NotionKind = 'database' | 'page';

export interface NotionItem {
  id: string;
  name: string;
  kind: NotionKind;
  counts?: Record<string, number | null>;
}

export interface NotionPreview {
  preview_id: string;
  expires_at: string;
  total: number | null;
  counts: Record<string, number | null>;
  mapping: Array<{ from: string; to: string; note?: string }>;
  will_not_come_across: string[];
  detail?: {
    api_calls?: { preview: number; import_estimate_at_least: number; limit_for_the_run: number; minutes_at_notions_average_rate: number; note?: string };
    databases?: Array<{ id: string; name: string; rows: number | null; properties: number }>;
    pages?: Array<{ id: string; name: string; pages: number | null; folders: number | null; left_out: number }>;
    blocks?: { mapped: number; changed: number; dropped: number } | null;
    rows_counted?: boolean;
    row_total?: number;
  };
}

export interface NotionRunStatus {
  run_id: string;
  state: RunState;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: { stage?: string; rows_written?: number; databases_done?: number; pages_done?: number; api_calls?: number } | null;
  error?: string | null;
}

export interface NotionReport {
  run_id?: string;
  state: RunState;
  counts: Record<string, number>;
  did_not_come_across: Array<{ what: string; why: string }>;
  problems: string[];
  detail?: {
    databases?: Array<{ name?: string; rows?: number; created?: number; updated?: number }>;
    blocks?: { mapped: number; changed: number; dropped: number; per_page?: unknown; dropped_where?: unknown[] };
    /** One per page body that was edited in StoryOS since the last import, so the run left it alone. */
    kept_your_edit?: Array<{ page: string; where: string }>;
    files?: { stored: number; already_there: number; failed: number; kept_as_links: number };
    people?: { seen: number; matched_to_members: number; not_members: number };
    api_calls?: { used: number; rate_limited_waits: number };
    spaces?: Array<{ id: string; name: string }>;
  };
}

/** The options an import takes; the screen shows all four and sends all four. */
export const DEFAULT_MAX_CALLS = 10_000;
export const MIN_MAX_CALLS = 5;
export const MAX_MAX_CALLS = 1_000_000;
export const DEFAULT_MAX_PAGES = 500;
export const MIN_MAX_PAGES = 1;
export const MAX_MAX_PAGES = 5000;

function parseWhole(text: string, min: number, max: number): number | null {
  if (!/^\d{1,7}$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= min && n <= max ? n : null;
}
/** `null` while the box is empty or not a whole number in range, so the screen can say why instead of sending something the API refuses. */
export const parseCallLimit = (text: string) => parseWhole(text, MIN_MAX_CALLS, MAX_MAX_CALLS);
export const parsePageLimit = (text: string) => parseWhole(text, MIN_MAX_PAGES, MAX_MAX_PAGES);

export interface NotionOptions {
  countRows: boolean;
  pageBodies: boolean;
  calls: number;
  pages: number;
}

/** The shape the API takes: `max_api_calls` and `max_pages` always sent, so the preview and the run use the numbers the person SAW. */
export function notionOptionsBody(o: NotionOptions) {
  return { count_rows: o.countRows, page_bodies: o.pageBodies, max_api_calls: o.calls, max_pages: o.pages };
}

/** How the chooser names what it lists: databases first, then pages, each in the order the API gave them. */
export function chooserGroups(items: readonly NotionItem[]): { databases: NotionItem[]; pages: NotionItem[] } {
  return { databases: items.filter((i) => i.kind === 'database'), pages: items.filter((i) => i.kind === 'page') };
}

/** Notion's search carries no sizes, so a row says so instead of showing 0. */
export function itemSize(item: NotionItem): string {
  const n = item.kind === 'database' ? item.counts?.rows : item.counts?.pages;
  const unit = item.kind === 'database' ? ['row', 'rows'] : ['page', 'pages'];
  if (typeof n !== 'number') return item.kind === 'database' ? 'rows counted in the preview' : 'its pages counted in the preview';
  return `${n.toLocaleString('en-US')} ${n === 1 ? unit[0] : unit[1]}`;
}

/** The sentence that goes before the list, and the one that replaces the list when it is empty. */
export const SHARING_NOTE = 'A Notion integration only sees the pages and databases that were shared with it. Anything you have not shared will not be in this list.';
export const SHARING_STEPS = [
  'In Notion, open the page or database you want to bring across.',
  'Open the ••• menu at the top right, choose Connections, and add the integration you connected here.',
  'Everything inside a shared page is shared with it too. Then come back and reload this list.',
];
export const EMPTY_LIST_WORDS = 'Notion listed nothing. The likely reason is that no page or database has been shared with the integration yet: share one using the steps above, then reload.';

export function notionHeadline(p: NotionPreview): string[] {
  const c = p.counts;
  const out: string[] = [];
  const n = (v: number | null | undefined, one: string, many: string) => (typeof v === 'number' ? `${v.toLocaleString('en-US')} ${v === 1 ? one : many}` : null);
  if ((c.databases ?? 0) > 0) out.push(n(c.databases, 'database', 'databases') as string);
  const rowsKnown = p.detail?.rows_counted !== false;
  if ((c.databases ?? 0) > 0) out.push(rowsKnown ? (n(p.detail?.row_total ?? 0, 'row', 'rows') as string) : 'rows not counted');
  if ((c.page_trees ?? 0) > 0) out.push(typeof c.pages === 'number' ? (n(c.pages, 'page', 'pages') as string) : 'pages not counted');
  if (out.length === 0) out.push('nothing');
  return out;
}

export function notionPreviewBlocker(input: { connected: boolean; chosen: number; busy: boolean; callsOk: boolean; pagesOk: boolean }): string | null {
  if (!input.connected) return 'Connect Notion above first.';
  if (input.chosen === 0) return 'Choose at least one database or page.';
  if (!input.callsOk) return `The most calls an import may use is a whole number from ${MIN_MAX_CALLS} to ${MAX_MAX_CALLS.toLocaleString('en-US')}.`;
  if (!input.pagesOk) return `The most pages an import may take is a whole number from ${MIN_MAX_PAGES} to ${MAX_MAX_PAGES.toLocaleString('en-US')}.`;
  if (input.busy) return 'Reading your workspace from Notion…';
  return null;
}

export interface PreviewedChoice {
  items: string[];
  countRows: boolean;
  pageBodies: boolean;
  calls: number;
  pages: number;
}
/** The preview describes exactly what was chosen with exactly these options; change any of them and the Import button must not stay lit for it. */
export function notionPreviewMatches(previewed: PreviewedChoice | null, now: Omit<PreviewedChoice, 'calls' | 'pages'> & { calls: number | null; pages: number | null }): boolean {
  if (!previewed) return false;
  if (previewed.countRows !== now.countRows || previewed.pageBodies !== now.pageBodies || previewed.calls !== now.calls || previewed.pages !== now.pages) return false;
  return previewed.items.length === now.items.length && previewed.items.every((id) => now.items.includes(id));
}

/**
 * The call limit in the preview. The API's number is a MINIMUM (a preview does not read page bodies, and a long or nested page costs more
 * than one call), so it is never drawn as a plain number; one more line only when even the minimum is over the limit.
 */
export function callLimitWords(calls: { import_estimate_at_least: number; limit_for_the_run: number; minutes_at_notions_average_rate: number }): string[] {
  const { import_estimate_at_least: need, limit_for_the_run: limit, minutes_at_notions_average_rate: minutes } = calls;
  const lines = [`At least ${need.toLocaleString('en-US')} calls of your ${limit.toLocaleString('en-US')} limit, about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} at Notion's average rate. A page body can cost more than one call, so it can be more.`];
  if (need > limit) lines.push('That is more than the limit, so the import will stop before the call that would pass it. Start it again to carry on.');
  return lines;
}

/** What the preview says about page blocks: only when the preview counted them. */
export function blockLine(p: NotionPreview): string | null {
  const b = p.detail?.blocks;
  if (!b) return null;
  const f = (n: number) => n.toLocaleString('en-US');
  return `Page blocks: ${f(b.mapped)} come across as they are, ${f(b.changed)} come across in another form, ${f(b.dropped)} do not come across.`;
}

/** What a refused start means, in Notion's words. */
export const NOTION_START_FAILURE_WORDS = {
  already_running: 'An import is already running in this workspace. Its progress is shown below when it is yours; otherwise wait for it to finish.',
  changed: 'Notion has changed since you previewed. Nothing was written. Preview again to see the new numbers.',
  expired: 'That preview is no longer valid. Nothing was written. Preview again.',
  other: null,
} as const;

const STAGE_WORDS: Record<string, string> = {
  schema: 'Making the databases and fields',
  rows: 'Copying rows',
  links: 'Linking rows to each other',
  pages: 'Copying pages',
  done: 'Finishing',
};

/** One line for a running import: what it is doing and how far, in the numbers the run reports and no others. */
export function notionRunningLine(status: NotionRunStatus): string {
  const p = status.progress;
  const parts = [p?.stage ? (STAGE_WORDS[p.stage] ?? 'Working') : 'Starting'];
  if (typeof p?.databases_done === 'number') parts.push(`${p.databases_done.toLocaleString('en-US')} ${p.databases_done === 1 ? 'database' : 'databases'} done`);
  if (typeof p?.rows_written === 'number') parts.push(`${p.rows_written.toLocaleString('en-US')} rows written`);
  if (typeof p?.pages_done === 'number' && p.pages_done > 0) parts.push(`${p.pages_done.toLocaleString('en-US')} ${p.pages_done === 1 ? 'page' : 'pages'} done`);
  if (typeof p?.api_calls === 'number') parts.push(`${p.api_calls.toLocaleString('en-US')} Notion calls used`);
  return parts.join(' · ');
}

/** How a finished run reads in one sentence; the lists below it are the honest part. */
export function notionOutcomeLine(report: NotionReport): string {
  if (report.state === 'failed') return 'The import stopped before it finished. What was already copied stays; starting it again carries on from where it stopped and does not duplicate anything.';
  if (report.state === 'unknown') return 'StoryOS has no import with that id.';
  const made = (report.counts.created ?? 0) + (report.counts.updated ?? 0);
  const base = made > 0 ? `Imported ${made.toLocaleString('en-US')} ${made === 1 ? 'row or page' : 'rows and pages'}.` : 'The import finished.';
  const skipped = report.did_not_come_across.length;
  const kept = keptEdits(report).length;
  const problems = otherProblems(report).length;
  if (skipped === 0 && problems === 0 && kept === 0) return base;
  const bits: string[] = [];
  if (kept > 0) bits.push(`${kept} ${kept === 1 ? 'page was' : 'pages were'} kept as you edited ${kept === 1 ? 'it' : 'them'}`);
  if (skipped > 0) bits.push(`${skipped} ${skipped === 1 ? 'thing' : 'things'} did not come across`);
  if (problems > 0) bits.push(`${problems} ${problems === 1 ? 'problem' : 'problems'} to read`);
  return `${base} ${bits.join(', ')}: ${bits.length > 1 ? 'the lists are' : 'the list is'} below.`;
}

/** The page bodies a re-run left alone because someone edited them in StoryOS, one entry each. */
export function keptEdits(report: NotionReport): Array<{ page: string; where: string }> {
  return report.detail?.kept_your_edit ?? [];
}

const KEPT_PROSE = /^Kept your edit:/;
/** The report also says each kept page in the problems list, as prose; the screen draws the structured list, so it hides that copy. */
export function isKeptEditProse(report: NotionReport, line: string): boolean {
  return keptEdits(report).length > 0 && KEPT_PROSE.test(line);
}
function otherProblems(report: NotionReport): string[] {
  return report.problems.filter((p) => !isKeptEditProse(report, p));
}

/** The lines that say what a run read, for the report: only the numbers the run gave. */
export function notionReportFacts(report: NotionReport): string[] {
  const d = report.detail;
  const f = (n: number) => n.toLocaleString('en-US');
  const out: string[] = [];
  if (d?.blocks) out.push(`Page blocks: ${f(d.blocks.mapped)} came across as they are, ${f(d.blocks.changed)} in another form, ${f(d.blocks.dropped)} did not come across.`);
  if (d?.files) out.push(`Files: ${f(d.files.stored)} stored${d.files.already_there ? `, ${f(d.files.already_there)} already there` : ''}${d.files.kept_as_links ? `, ${f(d.files.kept_as_links)} kept as links` : ''}${d.files.failed ? `, ${f(d.files.failed)} could not be stored` : ''}.`);
  if (d?.people) out.push(`People: ${f(d.people.matched_to_members)} matched to members, ${f(d.people.not_members)} not members (their cells were left empty; nobody was invited).`);
  if (d?.api_calls) out.push(`Notion calls used: ${f(d.api_calls.used)}${d.api_calls.rate_limited_waits ? `; waited ${f(d.api_calls.rate_limited_waits)} ${d.api_calls.rate_limited_waits === 1 ? 'time' : 'times'} for Notion's rate limit` : ''}.`);
  return out;
}
