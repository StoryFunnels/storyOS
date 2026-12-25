/**
 * Ticket #1505 (web half) — the Asana import screen's logic, kept out of the component so it can be tested without a browser.
 *
 * It drives the same shared import routes as the Airtable, ClickUp and Notion screens (`/imports/...`, ticket #1503), source key `asana`, so the
 * rules are the same: nothing is written until a preview has been looked at, everything that will not come across is listed before the Import
 * button, and a number the source did not give is never drawn as 0. What is Asana's own:
 *  - what you choose is a workspace, a team or a project (`workspace:<gid>`, `team:<gid>`, `project:<gid>`); a workspace covers its teams and
 *    projects, a team covers its projects, so those are drawn ticked and cannot be unticked on their own;
 *  - a task that is in several of the chosen projects arrives ONCE, with a Projects relation to all of them, and the screen says so;
 *  - a section is only a Status in the task's home project: the report counts the sections that were not used as Status and gives examples.
 */
import type { RunState } from '@/lib/airtable-import';
export { DEFAULT_MAX_CALLS, MAX_MAX_CALLS, MIN_MAX_CALLS, parseCallLimit } from '@/lib/clickup-import';
import { MAX_MAX_CALLS, MIN_MAX_CALLS } from '@/lib/clickup-import';

export type AsanaKind = 'workspace' | 'team' | 'project';

export interface AsanaItem {
  id: string;
  name: string;
  kind: AsanaKind;
  counts?: Record<string, number | null>;
}

export interface AsanaPreview {
  preview_id: string;
  expires_at: string;
  total: number | null;
  counts: Record<string, number | null>;
  mapping: Array<{ from: string; to: string; note?: string }>;
  will_not_come_across: string[];
  detail?: {
    api_calls?: { preview: number; import_estimate: number; limit_for_the_run: number; note?: string };
    task_counts?: string;
    projects?: Array<{ id: string; name: string; workspace: string; team: string | null; tasks: number | null; sections: unknown[]; fields: number }>;
  };
}

export interface AsanaRunStatus {
  run_id: string;
  state: RunState;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: { stage?: string; projects_done?: number; projects_total?: number; tasks_written?: number; api_calls?: number } | null;
  error?: string | null;
}

export interface AsanaReport {
  run_id?: string;
  state: RunState;
  counts: Record<string, number>;
  did_not_come_across: Array<{ what: string; why: string }>;
  problems: string[];
  detail?: {
    projects?: Array<{ space: string; folder: string | null; project: string; tasks: number; asana_count: number | null }>;
    attachments?: { stored: number; already_there: number; failed: number; kept_elsewhere: number };
    comments?: { created: number; already_there: number; skipped: number };
    sections_not_used_as_status?: { count: number; examples: Array<{ task: string; project: string; section: string }> };
    people?: { seen: number; matched_to_members: number; not_members: number };
    api_calls?: { used: number; rate_limited_waits: number };
    /** The Asana report does not list the spaces it made yet; the screen falls back to the workspace home when this is absent. */
    spaces?: Array<{ id: string; name: string }>;
  };
}

/** What every preview says about a task that sits in several of the chosen projects (the rule is the API's; the words are the screen's). */
export const SEVERAL_PROJECTS_NOTE = 'A task that is in several of the projects you choose arrives once, in the chosen project with the lowest Asana id (or the one an earlier import already put it in), with a Projects relation to all of them. Its Status comes from its section in that project.';

export interface ChooserRow {
  item: AsanaItem;
  label: string;
  depth: 0 | 1 | 2;
  /** The ids of the workspace and team rows above that, when ticked, already bring this one. */
  coveredBy: string[];
}

/**
 * The chooser, from the list the API returns: each workspace, the teams in it (`Workspace / Team`), then its projects
 * (`Workspace / Project` or `Workspace / Team / Project`). The parents come from the order; a project with a team in its path is covered
 * by that team and by the workspace, a project without one only by the workspace.
 */
export function chooserRows(items: readonly AsanaItem[]): ChooserRow[] {
  const rows: ChooserRow[] = [];
  let ws: AsanaItem | null = null;
  const teams = new Map<string, AsanaItem>();
  for (const item of items) {
    const parts = item.name.split(' / ');
    if (item.kind === 'workspace') {
      ws = item;
      teams.clear();
      rows.push({ item, label: item.name, depth: 0, coveredBy: [] });
    } else if (item.kind === 'team') {
      teams.set(parts[1] ?? '', item);
      rows.push({ item, label: parts[parts.length - 1] ?? item.name, depth: 1, coveredBy: ws ? [ws.id] : [] });
    } else {
      const team = parts.length >= 3 ? teams.get(parts[1] ?? '') : undefined;
      rows.push({ item, label: parts[parts.length - 1] ?? item.name, depth: team ? 2 : 1, coveredBy: [...(ws ? [ws.id] : []), ...(team ? [team.id] : [])] });
    }
  }
  return rows;
}

export function coveredByChoice(row: ChooserRow, chosen: readonly string[]): boolean {
  return row.coveredBy.some((id) => chosen.includes(id));
}

/** What a row says about its size: the projects it holds, and a task count only when a preview gave one (the list never has them). */
export function sizeWords(item: AsanaItem, preview: AsanaPreview | null, selected = true): string {
  const parts: string[] = [];
  const p = item.counts?.projects;
  if (item.kind !== 'project' && typeof p === 'number') parts.push(`${p.toLocaleString('en-US')} ${p === 1 ? 'project' : 'projects'}`);
  if (item.kind === 'project') {
    const d = preview?.detail?.projects?.find((x) => x.id === item.id.replace(/^project:/, '') || x.id === item.id);
    if (d) parts.push(d.tasks === null ? 'task count not known' : `${d.tasks.toLocaleString('en-US')} ${d.tasks === 1 ? 'task' : 'tasks'}`);
    // A previewed project the preview did not cover: say it was not chosen, rather than promise a count that will not come.
    else parts.push(preview && !selected ? 'not chosen' : 'tasks counted in the preview');
  }
  return parts.join(' · ');
}

export function asanaHeadline(p: AsanaPreview): string[] {
  const c = p.counts;
  const out: string[] = [];
  const n = (v: number | null | undefined, one: string, many: string) => (typeof v === 'number' ? `${v.toLocaleString('en-US')} ${v === 1 ? one : many}` : null);
  for (const s of [n(c.workspaces, 'space', 'spaces'), n(c.teams, 'team folder', 'team folders'), n(c.projects, 'project', 'projects')]) if (s && !/^0 /.test(s)) out.push(s);
  out.push(p.total === null ? 'task count not known yet' : (n(p.total, 'task', 'tasks') as string));
  return out;
}

export function asanaPreviewBlocker(input: { connected: boolean; chosen: number; busy: boolean; limitOk: boolean }): string | null {
  if (!input.connected) return 'Connect Asana above first.';
  if (input.chosen === 0) return 'Choose at least one workspace, team or project.';
  if (!input.limitOk) return `The most calls an import may use is a whole number from ${MIN_MAX_CALLS} to ${MAX_MAX_CALLS.toLocaleString('en-US')}.`;
  if (input.busy) return 'Reading your workspace from Asana…';
  return null;
}

export interface PreviewedChoice {
  items: string[];
  comments: boolean;
  files: boolean;
  limit: number;
}
/** The preview describes exactly what was chosen with exactly these options; change any and the Import button must not stay lit for it. */
export function asanaPreviewMatches(previewed: PreviewedChoice | null, now: Omit<PreviewedChoice, 'limit'> & { limit: number | null }): boolean {
  if (!previewed) return false;
  if (previewed.comments !== now.comments || previewed.files !== now.files || previewed.limit !== now.limit) return false;
  return previewed.items.length === now.items.length && previewed.items.every((id) => now.items.includes(id));
}

/** The call limit in the preview: one line of numbers, one more only when the import needs more than the limit. */
export function callLimitWords(calls: { import_estimate: number; limit_for_the_run: number }): string[] {
  const { import_estimate: need, limit_for_the_run: limit } = calls;
  const minutes = Math.max(1, Math.ceil(need / 130));
  const lines = [`About ${need.toLocaleString('en-US')} calls of your ${limit.toLocaleString('en-US')} limit, about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} at the free-plan rate (a paid Asana plan allows ten times as many calls a minute). A task in several projects is counted once for each, and subtasks cost more, so it can be more.`];
  if (need > limit) lines.push('That is more than the limit, so the import will stop before the call that would pass it. Start it again to carry on.');
  return lines;
}

export const ASANA_START_FAILURE_WORDS = {
  already_running: 'An import is already running in this workspace. Its progress is shown below when it is yours; otherwise wait for it to finish.',
  changed: 'Asana has changed since you previewed. Nothing was written. Preview again to see the new numbers.',
  expired: 'That preview is no longer valid. Nothing was written. Preview again.',
  other: null,
} as const;

const STAGE_WORDS: Record<string, string> = {
  schema: 'Making the databases and fields',
  records: 'Copying tasks',
  links: 'Linking tasks to each other',
  done: 'Finishing',
};

export function asanaRunningLine(status: AsanaRunStatus): string {
  const p = status.progress;
  const parts = [p?.stage ? (STAGE_WORDS[p.stage] ?? 'Working') : 'Starting'];
  if (typeof p?.projects_done === 'number' && typeof p.projects_total === 'number') parts.push(`project ${Math.min(p.projects_done + 1, p.projects_total)} of ${p.projects_total}`);
  if (typeof p?.tasks_written === 'number') parts.push(`${p.tasks_written.toLocaleString('en-US')} tasks written`);
  if (typeof p?.api_calls === 'number') parts.push(`${p.api_calls.toLocaleString('en-US')} Asana calls used`);
  return parts.join(' · ');
}

export function asanaOutcomeLine(report: AsanaReport): string {
  if (report.state === 'failed') return 'The import stopped before it finished. What was already copied stays; starting it again carries on from where it stopped and does not duplicate anything.';
  if (report.state === 'unknown') return 'StoryOS has no import with that id.';
  const fromProjects = report.detail?.projects?.reduce((n, p) => n + p.tasks, 0);
  const made = (report.counts.created ?? 0) + (report.counts.updated ?? 0);
  const written = typeof fromProjects === 'number' && fromProjects > 0 ? fromProjects : made;
  const base = written > 0 ? `Imported ${written.toLocaleString('en-US')} ${written === 1 ? 'task' : 'tasks'}.` : 'The import finished.';
  const skipped = report.did_not_come_across.length;
  const problems = report.problems.length;
  if (skipped === 0 && problems === 0) return base;
  const bits: string[] = [];
  if (skipped > 0) bits.push(`${skipped} ${skipped === 1 ? 'thing' : 'things'} did not come across`);
  if (problems > 0) bits.push(`${problems} ${problems === 1 ? 'problem' : 'problems'} to read`);
  return `${base} ${bits.join(' and ')}: ${bits.length > 1 ? 'both lists are' : 'the list is'} below.`;
}

/** The lines that say what a run read, for the report: only the numbers the run gave. */
export function asanaReportFacts(report: AsanaReport): string[] {
  const d = report.detail;
  const f = (n: number) => n.toLocaleString('en-US');
  const out: string[] = [];
  if (d?.comments) out.push(`Comments: ${f(d.comments.created)} copied${d.comments.already_there ? `, ${f(d.comments.already_there)} already there` : ''}${d.comments.skipped ? `, ${f(d.comments.skipped)} skipped` : ''}.`);
  if (d?.attachments) out.push(`Files: ${f(d.attachments.stored)} stored${d.attachments.already_there ? `, ${f(d.attachments.already_there)} already there` : ''}${d.attachments.kept_elsewhere ? `, ${f(d.attachments.kept_elsewhere)} kept at another service (listed, not copied)` : ''}${d.attachments.failed ? `, ${f(d.attachments.failed)} could not be stored` : ''}.`);
  if (d?.people) out.push(`People: ${f(d.people.matched_to_members)} matched to members, ${f(d.people.not_members)} not members (their cells were left empty; nobody was invited).`);
  if (d?.api_calls) out.push(`Asana calls used: ${f(d.api_calls.used)}${d.api_calls.rate_limited_waits ? `; waited ${f(d.api_calls.rate_limited_waits)} ${d.api_calls.rate_limited_waits === 1 ? 'time' : 'times'} for Asana's rate limit` : ''}.`);
  return out;
}

/**
 * Tasks in several projects keep the Status of their home project only; their sections in the others are counted here, not dropped (they are
 * kept as text). `null` when the run reported none, so the report says nothing instead of "0".
 */
export function sectionsNote(report: AsanaReport): { line: string; examples: string[] } | null {
  const s = report.detail?.sections_not_used_as_status;
  if (!s || s.count === 0) return null;
  const n = s.count.toLocaleString('en-US');
  return {
    line: `${n} ${s.count === 1 ? 'section was' : 'sections were'} not used as Status: they belong to tasks in several projects, and only the section in the project the task was placed in sets its Status. The others are kept as text in "Sections in other projects".`,
    examples: s.examples.map((e) => `${e.task}: "${e.section}" in ${e.project}`),
  };
}
