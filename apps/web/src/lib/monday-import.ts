/**
 * Ticket #1506 (web half) — the monday.com import screen's logic, kept out of the component so it can be tested without a browser.
 *
 * It drives the same shared import routes as the other screens (`/imports/...`, ticket #1503), source key `monday`, so the rules are the same:
 * nothing is written until a preview has been looked at, everything that will not come across is listed before the Import button, and a
 * number the source did not give is never drawn as 0. What is monday.com's own:
 *  - what you choose is a workspace (`workspace:<id>`, `workspace:main` for the account's main one) or a board (`board:<id>`); a workspace
 *    takes every board in it, so its boards are drawn ticked and cannot be unticked on their own;
 *  - monday.com limits calls a day by plan and charges a "complexity" cost a minute, so the preview says both, and the complexity figure is a
 *    FLOOR (measured on a sample): the screen always says "at least".
 */
import type { RunState } from '@/lib/airtable-import';
export { DEFAULT_MAX_CALLS, MAX_MAX_CALLS, MIN_MAX_CALLS, parseCallLimit } from '@/lib/clickup-import';
import { MAX_MAX_CALLS, MIN_MAX_CALLS } from '@/lib/clickup-import';

export type MondayKind = 'workspace' | 'board';

export interface MondayItem {
  id: string;
  name: string;
  kind: MondayKind;
  counts?: Record<string, number | null>;
}

export interface MondayPreview {
  preview_id: string;
  expires_at: string;
  total: number | null;
  counts: Record<string, number | null>;
  mapping: Array<{ from: string; to: string; note?: string }>;
  will_not_come_across: string[];
  detail?: {
    api_calls?: { preview: number; import_estimate: number; limit_for_the_run: number; note?: string };
    complexity?: {
      sample: { board: string; items_read: number; subitems_read: number; points_charged: number } | null;
      points_per_item: number | null;
      estimated_points_for_the_import: number | null;
      limits: string;
      note: string;
    };
    daily_call_limits?: string;
    item_counts?: string;
    boards?: Array<{ id: string; name: string; workspace: string; items: number | null; fields: number; subitems: number | null }>;
  };
}

export interface MondayRunStatus {
  run_id: string;
  state: RunState;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: { stage?: string; boards_done?: number; boards_total?: number; items_written?: number; api_calls?: number } | null;
  error?: string | null;
}

export interface MondayReport {
  run_id?: string;
  state: RunState;
  counts: Record<string, number>;
  did_not_come_across: Array<{ what: string; why: string }>;
  problems: string[];
  detail?: {
    boards?: Array<{ workspace: string; board: string; items: number; subitems: number; monday_count: number | null }>;
    attachments?: { stored: number; already_there: number; failed: number };
    comments?: { created: number; already_there: number; skipped: number };
    people?: { seen: number; matched_to_members: number; not_members: number };
    api_calls?: { used: number; rate_limited_waits: number; complexity_points_charged: number };
    spaces?: Array<{ id: string; name: string }>;
  };
}

export interface ChooserRow {
  item: MondayItem;
  label: string;
  depth: 0 | 1;
  /** The id of the workspace row above that, when ticked, already brings this board. */
  coveredBy: string[];
}

/** The chooser, from the list the API returns: each workspace, then its boards (`Workspace / Board`). */
export function chooserRows(items: readonly MondayItem[]): ChooserRow[] {
  const rows: ChooserRow[] = [];
  let ws: MondayItem | null = null;
  for (const item of items) {
    if (item.kind === 'workspace') {
      ws = item;
      rows.push({ item, label: item.name, depth: 0, coveredBy: [] });
    } else {
      const parts = item.name.split(' / ');
      rows.push({ item, label: parts[parts.length - 1] ?? item.name, depth: 1, coveredBy: ws ? [ws.id] : [] });
    }
  }
  return rows;
}

export function coveredByChoice(row: ChooserRow, chosen: readonly string[]): boolean {
  return row.coveredBy.some((id) => chosen.includes(id));
}

/**
 * What a row says about its size: monday.com's own counts, or that it gave none (never 0). A workspace whose total monday.com could not give
 * (one of its boards has no count) says "at least" the sum of the boards that did, and how many it could not count.
 */
export function sizeWords(item: MondayItem, boards: readonly MondayItem[] = []): string {
  const c = item.counts ?? {};
  const f = (n: number) => n.toLocaleString('en-US');
  const parts: string[] = [];
  if (item.kind === 'workspace' && typeof c.boards === 'number') parts.push(`${f(c.boards)} ${c.boards === 1 ? 'board' : 'boards'}`);
  if (typeof c.items === 'number') parts.push(`${f(c.items)} ${c.items === 1 ? 'item' : 'items'}`);
  else {
    const known = boards.reduce((n, b) => n + (typeof b.counts?.items === 'number' ? b.counts.items : 0), 0);
    const missing = boards.filter((b) => typeof b.counts?.items !== 'number').length;
    parts.push(item.kind === 'workspace' && known > 0 ? `at least ${f(known)} items${missing > 0 ? `, ${f(missing)} ${missing === 1 ? 'board' : 'boards'} not counted` : ''}` : 'item count not known');
  }
  return parts.join(' · ');
}

export function mondayHeadline(p: MondayPreview): string[] {
  const c = p.counts;
  const f = (n: number) => n.toLocaleString('en-US');
  const out: string[] = [];
  const n = (v: number | null | undefined, one: string, many: string) => (typeof v === 'number' ? `${f(v)} ${v === 1 ? one : many}` : null);
  for (const s of [n(c.workspaces, 'space', 'spaces'), n(c.boards, 'board', 'boards')]) if (s && !/^0 /.test(s)) out.push(s);
  const boards = p.detail?.boards ?? [];
  const known = boards.reduce((t, b) => t + (typeof b.items === 'number' ? b.items : 0), 0);
  const missing = boards.filter((b) => typeof b.items !== 'number').length;
  if (p.total !== null) out.push(n(p.total, 'item', 'items') as string);
  else out.push(known > 0 ? `at least ${f(known)} items (${f(missing)} ${missing === 1 ? 'board' : 'boards'} not counted)` : 'item count not known yet');
  const withSubitems = boards.filter((b) => b.subitems !== null).length;
  if (withSubitems > 0) out.push(`${f(withSubitems)} ${withSubitems === 1 ? 'database' : 'databases'} for subitems (subitems are counted as it runs)`);
  return out;
}

/** The preview's "will not come across" lines, in plain words: a dropped column is named by its title, not its id. */
export function wontComeLine(line: string): string {
  const m = /^(.+?) \/ (.+?) \([a-z_]+\): (.*)$/.exec(line);
  if (!m) return line;
  const why = m[3]!.replace(/\.$/, '');
  return `${m[1]}: the "${m[2]}" column can't come across${why && !/^not supported$/i.test(why) ? ` (${why})` : ''}.`;
}

/** The same for a report row, `what` + `why` as the API gives them. */
export function skippedRow(row: { what: string; why: string }): { what: string; why: string } {
  const m = /^(.+?) \/ (.+?) \([a-z_]+\)$/.exec(row.what);
  return m ? { what: `${m[1]}: the "${m[2]}" column`, why: row.why } : row;
}

/** The daily call limits by plan, smallest first: [plan, calls a day]. Source: developer.monday.com, Rate limits (as read by the API on 2026-12-24). */
export const DAILY_LIMITS: ReadonlyArray<readonly [string, number]> = [['Free', 200], ['Standard and Basic', 1000], ['Pro', 10000], ['Enterprise', 25000]];

/** The answer first: which plan's daily limit covers this many calls. */
export function dailyAnswer(calls: number): string {
  const f = (n: number) => n.toLocaleString('en-US');
  const fit = DAILY_LIMITS.find(([, n]) => calls <= n);
  if (!fit) return `That is more than any plan's daily limit (${f(DAILY_LIMITS[DAILY_LIMITS.length - 1]![1])} a day), so the import will take more than one day: it stops when monday.com says the limit is used up and carries on when you start it again.`;
  if (fit[0] === 'Free') return `Even a Free plan's ${f(fit[1])} calls a day covers it.`;
  return `A Free plan's ${f(DAILY_LIMITS[0]![1])} calls a day is not enough: you need ${fit[0]} (${f(fit[1])} a day) or more, or the import stops at the daily limit and carries on when you start it again.`;
}

export function mondayPreviewBlocker(input: { connected: boolean; chosen: number; busy: boolean; limitOk: boolean }): string | null {
  if (!input.connected) return 'Connect monday.com above first.';
  if (input.chosen === 0) return 'Choose at least one workspace or board.';
  if (!input.limitOk) return `The most calls an import may use is a whole number from ${MIN_MAX_CALLS} to ${MAX_MAX_CALLS.toLocaleString('en-US')}.`;
  if (input.busy) return 'Reading your account from monday.com…';
  return null;
}

export interface PreviewedChoice {
  items: string[];
  updates: boolean;
  subitems: boolean;
  limit: number;
}
/** The preview describes exactly what was chosen with exactly these options; change any and the Import button must not stay lit for it. */
export function mondayPreviewMatches(previewed: PreviewedChoice | null, now: Omit<PreviewedChoice, 'limit'> & { limit: number | null }): boolean {
  if (!previewed) return false;
  if (previewed.updates !== now.updates || previewed.subitems !== now.subitems || previewed.limit !== now.limit) return false;
  return previewed.items.length === now.items.length && previewed.items.every((id) => now.items.includes(id));
}

/** The call limit in the preview: one line of numbers, one more only when the import needs more than the limit. */
export function callLimitWords(calls: { import_estimate: number; limit_for_the_run: number }): string[] {
  const { import_estimate: need, limit_for_the_run: limit } = calls;
  const lines = [`About ${need.toLocaleString('en-US')} calls of your ${limit.toLocaleString('en-US')} limit. ${dailyAnswer(need)}`];
  if (need > limit) lines.push('That is more than the limit, so the import will stop before the call that would pass it. Start it again to carry on.');
  return lines;
}

/**
 * The complexity line. monday.com charges each query a cost in points against a budget per minute; the API's figure is measured on a sample and is
 * a floor, so it is always drawn as "at least". Without a figure the screen says so instead of leaving a blank or a 0.
 */
export function complexityWords(c: NonNullable<NonNullable<MondayPreview['detail']>['complexity']>): string[] {
  const f = (n: number) => n.toLocaleString('en-US');
  const head =
    c.estimated_points_for_the_import === null
      ? 'The preview could not estimate the complexity cost.'
      : `Complexity cost: at least ${f(c.estimated_points_for_the_import)} points for the import. It was measured on a sample, so a real run can cost more: treat it as a minimum.`;
  return [head, `monday.com's limit: ${c.limits}. The import waits for the budget to come back and asks again; it never stops for being too fast.`];
}

export const MONDAY_START_FAILURE_WORDS = {
  already_running: 'An import is already running in this workspace. Its progress is shown below when it is yours; otherwise wait for it to finish.',
  changed: 'monday.com has changed since you previewed. Nothing was written. Preview again to see the new numbers.',
  expired: 'That preview is no longer valid. Nothing was written. Preview again.',
  other: null,
} as const;

const STAGE_WORDS: Record<string, string> = {
  schema: 'Making the databases and fields',
  records: 'Copying items',
  links: 'Linking items to each other',
  done: 'Finishing',
};

export function mondayRunningLine(status: MondayRunStatus): string {
  const p = status.progress;
  const parts = [p?.stage ? (STAGE_WORDS[p.stage] ?? 'Working') : 'Starting'];
  if (typeof p?.boards_done === 'number' && typeof p.boards_total === 'number') parts.push(`board ${Math.min(p.boards_done + 1, p.boards_total)} of ${p.boards_total}`);
  if (typeof p?.items_written === 'number') parts.push(`${p.items_written.toLocaleString('en-US')} items written`);
  if (typeof p?.api_calls === 'number') parts.push(`${p.api_calls.toLocaleString('en-US')} monday.com calls used`);
  return parts.join(' · ');
}

export function mondayOutcomeLine(report: MondayReport): string {
  if (report.state === 'failed') return 'The import stopped before it finished. What was already copied stays; starting it again carries on from where it stopped and does not duplicate anything.';
  if (report.state === 'unknown') return 'StoryOS has no import with that id.';
  const items = report.detail?.boards?.reduce((n, b) => n + b.items, 0);
  const subs = report.detail?.boards?.reduce((n, b) => n + b.subitems, 0) ?? 0;
  const made = (report.counts.created ?? 0) + (report.counts.updated ?? 0);
  const written = typeof items === 'number' && items > 0 ? items : made;
  const f = (n: number) => n.toLocaleString('en-US');
  const base = written > 0 ? `Imported ${f(written)} ${written === 1 ? 'item' : 'items'}${subs > 0 ? ` and ${f(subs)} ${subs === 1 ? 'subitem' : 'subitems'}` : ''}.` : 'The import finished.';
  const skipped = report.did_not_come_across.length;
  const problems = report.problems.length;
  if (skipped === 0 && problems === 0) return base;
  const bits: string[] = [];
  if (skipped > 0) bits.push(`${skipped} ${skipped === 1 ? 'thing' : 'things'} did not come across`);
  if (problems > 0) bits.push(`${problems} ${problems === 1 ? 'problem' : 'problems'} to read`);
  return `${base} ${bits.join(' and ')}: ${bits.length > 1 ? 'both lists are' : 'the list is'} below.`;
}

/** The lines that say what a run read, for the report: only the numbers the run gave. */
export function mondayReportFacts(report: MondayReport): string[] {
  const d = report.detail;
  const f = (n: number) => n.toLocaleString('en-US');
  const out: string[] = [];
  if (d?.comments) out.push(`Updates (comments): ${f(d.comments.created)} copied${d.comments.already_there ? `, ${f(d.comments.already_there)} already there` : ''}${d.comments.skipped ? `, ${f(d.comments.skipped)} skipped` : ''}.`);
  if (d?.attachments) out.push(`Files: ${f(d.attachments.stored)} stored${d.attachments.already_there ? `, ${f(d.attachments.already_there)} already there` : ''}${d.attachments.failed ? `, ${f(d.attachments.failed)} could not be stored` : ''}.`);
  if (d?.people) out.push(`People: ${f(d.people.matched_to_members)} matched to members, ${f(d.people.not_members)} not members (their cells were left empty; nobody was invited).`);
  if (d?.api_calls) {
    out.push(`monday.com calls used: ${f(d.api_calls.used)}${d.api_calls.rate_limited_waits ? `; waited ${f(d.api_calls.rate_limited_waits)} ${d.api_calls.rate_limited_waits === 1 ? 'time' : 'times'} for monday.com's limit` : ''}.`);
    if (d.api_calls.complexity_points_charged > 0) out.push(`Complexity charged: ${f(d.api_calls.complexity_points_charged)} points.`);
  }
  return out;
}
