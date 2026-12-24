/**
 * Ticket #1504 (web half) — the ClickUp import screen's logic, kept out of the component so it can be tested without a browser.
 *
 * It drives the same shared import routes as the Airtable screen (`/imports/...`, ticket #1503), source key `clickup`, so the rules
 * are the same ones: nothing is written until a preview has been looked at, everything that will not come across is listed before
 * the Import button, and a number the source did not give is never drawn as 0. What is ClickUp's own:
 *  - what you choose is a space, a folder or a list (`space:<id>`, `folder:<id>`, `list:<id>`), and choosing a space already covers
 *    the folders and lists inside it, so those are drawn ticked and cannot be unticked on their own;
 *  - the import is paced by ClickUp's own limit (100 calls a minute), and the person sets the most calls one import may spend. The
 *    screen says in plain words what happens when that limit is reached.
 */
import type { RunState } from '@/lib/airtable-import';

export type ClickUpKind = 'space' | 'folder' | 'list';

export interface ClickUpItem {
  id: string;
  name: string;
  kind: ClickUpKind;
  counts?: Record<string, number | null>;
}

export interface ClickUpPreview {
  preview_id: string;
  expires_at: string;
  total: number | null;
  counts: Record<string, number | null>;
  mapping: Array<{ from: string; to: string; note?: string }>;
  will_not_come_across: string[];
  detail?: {
    api_calls?: { preview: number; import_estimate: number; limit_for_the_run: number; note?: string };
    task_counts?: string;
    lists?: Array<{ id: string; name: string; space: string; folder: string | null; tasks: number | null; statuses: string[]; fields: number }>;
  };
}

export interface ClickUpRunStatus {
  run_id: string;
  state: RunState;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: { stage?: string; lists_done?: number; lists_total?: number; tasks_written?: number; api_calls?: number } | null;
  error?: string | null;
}

export interface ClickUpReport {
  run_id: string;
  state: RunState;
  counts: Record<string, number>;
  did_not_come_across: Array<{ what: string; why: string }>;
  problems: string[];
  detail?: {
    lists?: Array<{ space: string; folder: string | null; list: string; tasks: number; clickup_count: number | null }>;
    attachments?: { stored: number; already_there: number; failed: number };
    comments?: { created: number; already_there: number; skipped: number };
    people?: { seen: number; matched_to_members: number; not_members: number };
    api_calls?: { used: number; rate_limited_waits: number };
    /** One per space the import made, in the run's order (ticket #1533 did this for Airtable); absent until the API says so. */
    spaces?: Array<{ id: string; name: string }>;
  };
}

/** The options an import takes; the screen shows both and sends both. */
export const DEFAULT_MAX_CALLS = 5000;
export const MIN_MAX_CALLS = 5;
export const MAX_MAX_CALLS = 200_000;

/** `null` while the box is empty or not a whole number in range, so the screen can say why instead of sending something the API refuses. */
export function parseCallLimit(text: string): number | null {
  if (!/^\d{1,7}$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= MIN_MAX_CALLS && n <= MAX_MAX_CALLS ? n : null;
}

/** One row of the chooser: what it is, how deep it sits, and what (if anything) already includes it. */
export interface ChooserRow {
  item: ClickUpItem;
  /** The part of the name after the parent's: the row is indented under its parent, so it reads "Roadmap", not "Product / Roadmap". */
  label: string;
  depth: 0 | 1 | 2;
  /** The id of the space or folder row above that, when ticked, already brings this one. */
  coveredBy: string[];
}

/**
 * The chooser, from the list the API returns. The API sends each space, then the folders and lists in it, and names them as paths
 * (`Team / Space`, `Space / Folder`, `Space / Folder / List`, `Space / List`), so the depth comes from the kind and the path, and the
 * parents come from the order. A list in a folder is covered by the folder and by the space; a loose list only by its space.
 */
export function chooserRows(items: readonly ClickUpItem[]): ChooserRow[] {
  const rows: ChooserRow[] = [];
  let space: ClickUpItem | null = null;
  let folder: ClickUpItem | null = null;
  for (const item of items) {
    const parts = item.name.split(' / ');
    if (item.kind === 'space') {
      space = item;
      folder = null;
      rows.push({ item, label: parts.length > 1 ? parts.slice(1).join(' / ') : item.name, depth: 0, coveredBy: [] });
    } else if (item.kind === 'folder') {
      folder = item;
      rows.push({ item, label: parts[parts.length - 1] ?? item.name, depth: 1, coveredBy: space ? [space.id] : [] });
    } else {
      const inFolder = parts.length >= 3 && folder !== null;
      rows.push({
        item,
        label: parts[parts.length - 1] ?? item.name,
        depth: inFolder ? 2 : 1,
        coveredBy: [...(space ? [space.id] : []), ...(inFolder && folder ? [folder.id] : [])],
      });
    }
  }
  return rows;
}

/** Whether something the person ticked already brings this row, so it is drawn ticked and cannot be unticked on its own. */
export function coveredByChoice(row: ChooserRow, chosen: readonly string[]): boolean {
  return row.coveredBy.some((id) => chosen.includes(id));
}

/**
 * What a row says about its size: ClickUp's own task count, or that it did not give one. `partial` is true when something inside the row
 * has no count, so the row's own number is a floor ("at least 40 tasks"), not the whole.
 */
export function itemSize(item: ClickUpItem, partial = false): string {
  const c = item.counts ?? {};
  const parts: string[] = [];
  if (item.kind === 'space') {
    if (typeof c.lists === 'number') parts.push(`${c.lists.toLocaleString('en-US')} ${c.lists === 1 ? 'list' : 'lists'}`);
  } else if (item.kind === 'folder') {
    if (typeof c.lists === 'number') parts.push(`${c.lists.toLocaleString('en-US')} ${c.lists === 1 ? 'list' : 'lists'}`);
  }
  if (c.tasks === null || c.tasks === undefined) parts.push('task count not known yet');
  else if (partial) parts.push(`at least ${c.tasks.toLocaleString('en-US')} ${c.tasks === 1 ? 'task' : 'tasks'}`);
  else parts.push(`${c.tasks.toLocaleString('en-US')} ${c.tasks === 1 ? 'task' : 'tasks'}`);
  return parts.join(' · ');
}

/** The headline of a preview: what the import would make, in ClickUp's words. */
export function clickupHeadline(p: ClickUpPreview): string[] {
  const c = p.counts;
  const out: string[] = [];
  const n = (v: number | null | undefined, one: string, many: string) => (typeof v === 'number' ? `${v.toLocaleString('en-US')} ${v === 1 ? one : many}` : null);
  for (const s of [n(c.spaces, 'space', 'spaces'), n(c.folders, 'folder', 'folders'), n(c.lists, 'list', 'lists')]) if (s) out.push(s);
  const someUncounted = (p.detail?.lists ?? []).some((l) => l.tasks === null);
  out.push(p.total === null ? 'task count not known yet' : someUncounted ? `at least ${n(p.total, 'task', 'tasks')}` : (n(p.total, 'task', 'tasks') as string));
  return out;
}

export function clickupPreviewBlocker(input: { connected: boolean; chosen: number; busy: boolean; limitOk: boolean }): string | null {
  if (!input.connected) return 'Connect ClickUp above first.';
  if (input.chosen === 0) return 'Choose at least one space, folder or list.';
  if (!input.limitOk) return `The most calls an import may use is a whole number from ${MIN_MAX_CALLS} to ${MAX_MAX_CALLS.toLocaleString('en-US')}.`;
  if (input.busy) return 'Reading your workspace from ClickUp…';
  return null;
}

/**
 * The preview is a description of exactly what was chosen with exactly these options. Change a tick, the comments choice or the call
 * limit and it describes something else: the Import button must not stay lit for it.
 */
export function clickupPreviewMatches(
  previewed: { items: string[]; comments: boolean; limit: number } | null,
  now: { items: string[]; comments: boolean; limit: number | null },
): boolean {
  if (!previewed) return false;
  if (previewed.comments !== now.comments || previewed.limit !== now.limit) return false;
  return previewed.items.length === now.items.length && previewed.items.every((id) => now.items.includes(id));
}

/**
 * The call limit in the preview: one line of numbers, plus one more only when the import needs more than the limit. The full rule (what
 * reaching the limit does) is said once, under the field that sets it.
 */
export function callLimitWords(calls: { import_estimate: number; limit_for_the_run: number }, withComments: boolean, tasks: number | null = null): string[] {
  const { import_estimate: need, limit_for_the_run: limit } = calls;
  const minutes = Math.max(1, Math.ceil(need / 90));
  const forComments = withComments && tasks !== null && tasks > 0 ? ` (${tasks.toLocaleString('en-US')} for comments)` : '';
  const lines = [`About ${need.toLocaleString('en-US')} calls of your ${limit.toLocaleString('en-US')} limit${forComments}, about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`];
  if (need > limit) lines.push('That is more than the limit, so the import will stop before the call that would pass it. Start it again to carry on.');
  return lines;
}

/** What a refused start means, in ClickUp's words. */
export const CLICKUP_START_FAILURE_WORDS = {
  already_running: 'An import is already running in this workspace. Its progress is shown below when it is yours; otherwise wait for it to finish.',
  changed: 'ClickUp has changed since you previewed. Nothing was written. Preview again to see the new numbers.',
  expired: 'That preview is no longer valid. Nothing was written. Preview again.',
  other: null,
} as const;

const STAGE_WORDS: Record<string, string> = {
  schema: 'Making the databases and fields',
  records: 'Copying tasks',
  links: 'Linking tasks to each other',
  done: 'Finishing',
};

/** One line for a running import: what it is doing and how far, in the numbers the run reports and no others. */
export function clickupRunningLine(status: ClickUpRunStatus): string {
  const p = status.progress;
  const parts = [p?.stage ? (STAGE_WORDS[p.stage] ?? 'Working') : 'Starting'];
  if (typeof p?.lists_done === 'number' && typeof p.lists_total === 'number') parts.push(`list ${Math.min(p.lists_done + 1, p.lists_total)} of ${p.lists_total}`);
  if (typeof p?.tasks_written === 'number') parts.push(`${p.tasks_written.toLocaleString('en-US')} tasks written`);
  if (typeof p?.api_calls === 'number') parts.push(`${p.api_calls.toLocaleString('en-US')} ClickUp calls used`);
  return parts.join(' · ');
}

/** How a finished run reads in one sentence; the lists below it are the honest part. */
export function clickupOutcomeLine(report: ClickUpReport): string {
  if (report.state === 'failed') return 'The import stopped before it finished. What was already copied stays; starting it again carries on from where it stopped and does not duplicate anything.';
  if (report.state === 'unknown') return 'StoryOS has no import with that id.';
  const made = (report.counts.created ?? 0) + (report.counts.updated ?? 0);
  const tasks = report.detail?.lists?.reduce((n, l) => n + l.tasks, 0);
  const written = typeof tasks === 'number' && tasks > 0 ? tasks : made;
  const base = written > 0 ? `Imported ${written.toLocaleString('en-US')} tasks.` : 'The import finished.';
  const skipped = report.did_not_come_across.length;
  const problems = report.problems.length;
  if (skipped === 0 && problems === 0) return base;
  const bits: string[] = [];
  if (skipped > 0) bits.push(`${skipped} ${skipped === 1 ? 'thing' : 'things'} did not come across`);
  if (problems > 0) bits.push(`${problems} ${problems === 1 ? 'problem' : 'problems'} to read`);
  return `${base} ${bits.join(' and ')}: ${skipped > 0 && problems > 0 ? 'both lists are' : 'the list is'} below.`;
}

/** The lines that say what a run read, for the report: only the numbers the run gave. */
export function clickupReportFacts(report: ClickUpReport): string[] {
  const d = report.detail;
  const out: string[] = [];
  if (d?.comments) out.push(`Comments: ${d.comments.created.toLocaleString('en-US')} copied${d.comments.already_there ? `, ${d.comments.already_there.toLocaleString('en-US')} already there` : ''}${d.comments.skipped ? `, ${d.comments.skipped.toLocaleString('en-US')} skipped` : ''}.`);
  if (d?.attachments) out.push(`Files: ${d.attachments.stored.toLocaleString('en-US')} stored${d.attachments.already_there ? `, ${d.attachments.already_there.toLocaleString('en-US')} already there` : ''}${d.attachments.failed ? `, ${d.attachments.failed.toLocaleString('en-US')} could not be stored` : ''}.`);
  if (d?.people) out.push(`People: ${d.people.matched_to_members.toLocaleString('en-US')} matched to members, ${d.people.not_members.toLocaleString('en-US')} not members (their cells were left empty; nobody was invited).`);
  if (d?.api_calls) out.push(`ClickUp calls used: ${d.api_calls.used.toLocaleString('en-US')}${d.api_calls.rate_limited_waits ? `; waited ${d.api_calls.rate_limited_waits.toLocaleString('en-US')} ${d.api_calls.rate_limited_waits === 1 ? 'time' : 'times'} for ClickUp's rate limit` : ''}.`);
  return out;
}
