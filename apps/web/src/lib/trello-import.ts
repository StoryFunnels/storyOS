/**
 * Ticket #1491 (Trello, part 2 of 2) — the Trello import screen's logic, kept out of the component so it can be tested without a browser.
 * The API is ticket #1490, on the shared import routes (`/imports/...`, ticket #1503), exactly as the Airtable screen's.
 *
 * What it must get right, each one a way this screen could lie to someone who is about to move a board:
 *  - nothing starts without a preview, and a preview that has expired, or that describes another choice, is NOT startable;
 *  - a number Trello did not give is never drawn as 0 (`counts` carry `null` for "not counted");
 *  - everything that will not come across is listed, in full, before the Import button, never behind a fold;
 *  - the run is followed from the status route, so a reload mid-run, or a second tab, shows the same run;
 *  - the screen says, in the words of the API, that the Trello key and token are deleted when the run ends.
 */

export interface TrelloItem {
  id: string;
  name: string;
  /** `workspace` (all of its boards) or `board`. */
  kind: string;
  counts?: Record<string, number | null>;
}

export interface MappingLine {
  from: string;
  to: string;
  note?: string;
}

/** The three choices a Trello import takes; the API defaults are archived off, comments on, files on. */
export interface TrelloOptions {
  archived: boolean;
  comments: boolean;
  files: boolean;
}
export const DEFAULT_OPTIONS: TrelloOptions = { archived: false, comments: true, files: true };

export interface TrelloPreview {
  preview_id: string;
  expires_at: string;
  total: number | null;
  counts: Record<string, number | null>;
  mapping: MappingLine[];
  will_not_come_across: string[];
  detail?: {
    api_calls?: { preview: number; import_estimate: number; limit_for_the_run: number; note?: string };
    boards?: Array<{ id: string; name: string; workspace: string; cards: number; archived_cards: number; lists: number; labels: number; custom_fields: number; fields: number }>;
  };
}

export type RunState = 'running' | 'done' | 'failed' | 'unknown';

export interface RunStatus {
  run_id: string;
  state: RunState;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: { stage?: string; boards_done?: number; boards_total?: number; cards_written?: number; api_calls?: number } | null;
  error?: string | null;
}

export interface RunReport {
  run_id: string;
  state: RunState;
  counts: Record<string, number>;
  did_not_come_across: Array<{ what: string; why: string }>;
  problems: string[];
  detail?: {
    boards?: unknown;
    lists?: number;
    labels?: number;
    checklists?: { count: number; items: number };
    comments?: unknown;
    attachments?: { stored: number; already_there: number; failed: number; kept_as_links: number };
    people?: { seen: number; matched_to_members: number; not_members: number };
    api_calls?: { used: number; rate_limited_waits: number };
    /** True when the run has deleted the Trello connection (the key and token). */
    connection_deleted?: boolean;
    spaces?: Array<{ id: string; name: string }>;
  };
}

/** `null` is "Trello did not count it", which is not the same sentence as "none". */
export function countWords(n: number | null | undefined, noun: string, nouns = `${noun}s`): string {
  if (n === null || n === undefined) return `${nouns}: not counted`;
  return `${n.toLocaleString('en-US')} ${n === 1 ? noun : nouns}`;
}

/** The headline of a preview: what the import would make. */
export function previewHeadline(p: TrelloPreview): string[] {
  const c = p.counts;
  const out: string[] = [];
  if (typeof c.boards === 'number') out.push(countWords(c.boards, 'board'));
  if (typeof c.lists === 'number') out.push(countWords(c.lists, 'list'));
  if (typeof c.fields === 'number') out.push(countWords(c.fields, 'field'));
  out.push(p.total === null ? 'cards: not counted' : countWords(p.total, 'card'));
  return out;
}

/** What the screen calls a chosen item: a Trello Workspace brings all its boards. */
export function itemLine(i: TrelloItem): string {
  if (i.kind === 'workspace') {
    const n = i.counts?.boards;
    return typeof n === 'number' ? `${i.name} (all ${n} ${n === 1 ? 'board' : 'boards'})` : i.name;
  }
  return i.name;
}

export function previewExpired(expiresAt: string, now: number): boolean {
  const t = Date.parse(expiresAt);
  return !Number.isFinite(t) || t <= now;
}

/** The sentence under a disabled button, so it is never disabled without a reason (never hide, always say why). */
export function previewBlocker(input: { connected: boolean; chosen: number; busy: boolean }): string | null {
  if (!input.connected) return 'Connect Trello above first.';
  if (input.chosen === 0) return 'Choose at least one board.';
  if (input.busy) return 'Reading your board from Trello…';
  return null;
}

export function startBlocker(input: { preview: Pick<TrelloPreview, 'expires_at'> | null; stale: boolean; now: number; busy: boolean; liveRun: boolean }): string | null {
  if (input.liveRun) return 'An import is already running in this workspace. Wait for it to finish.';
  if (!input.preview) return 'Preview first. Nothing is written until you have seen what will happen.';
  if (input.stale) return 'You changed the choice after previewing. Preview again.';
  if (previewExpired(input.preview.expires_at, input.now)) return 'The preview ran out after 30 minutes. Preview again.';
  if (input.busy) return 'Starting…';
  return null;
}

/**
 * Whether the preview on screen still describes what is chosen: the boards AND the three options. Changing either after previewing
 * makes the preview a description of something else, so the Import button must not stay lit for it.
 */
export function previewMatches(previewed: { items: string[]; options: TrelloOptions } | null, chosen: string[], options: TrelloOptions): boolean {
  if (!previewed) return false;
  if (previewed.options.archived !== options.archived || previewed.options.comments !== options.comments || previewed.options.files !== options.files) return false;
  return previewed.items.length === chosen.length && previewed.items.every((id) => chosen.includes(id));
}

export type StartFailure = 'already_running' | 'changed' | 'expired' | 'other';

/** What a refused start means, from the API's own words (409 and 422 carry them). */
export function classifyStartFailure(status: number | null, message: string): StartFailure {
  const m = message.toLowerCase();
  if (status === 409 && /already|running|in progress/.test(m)) return 'already_running';
  if (status === 409 && /changed since the preview|would not say how much/.test(m)) return 'changed';
  if (status === 422 && /expire|too old|ran out|valid preview|preview/.test(m)) return 'expired';
  return 'other';
}

export const START_FAILURE_WORDS: Record<StartFailure, string | null> = {
  already_running: 'An import is already running in this workspace. Its progress is shown below when it is yours; otherwise wait for it to finish.',
  changed: 'Trello has changed since you previewed. Nothing was written. Preview again to see the new numbers.',
  expired: 'That preview is no longer valid. Nothing was written. Preview again.',
  other: null,
};

/** Poll while a run is going; once it has finished or failed the report is read once and the polling stops. */
export function shouldPollRun(status: RunStatus | undefined): boolean {
  return !status || status.state === 'running';
}

const STAGE_WORDS: Record<string, string> = {
  schema: 'Making the databases and fields',
  records: 'Copying cards',
  done: 'Finishing',
};

/** One line for a running import. It says what it is doing and how far, in the numbers the run reports and no others. */
export function runningLine(status: RunStatus): string {
  const p = status.progress;
  const stage = p?.stage ? (STAGE_WORDS[p.stage] ?? 'Working') : 'Starting';
  const parts = [stage];
  if (typeof p?.boards_done === 'number' && typeof p?.boards_total === 'number') parts.push(`board ${Math.min(p.boards_done + 1, p.boards_total)} of ${p.boards_total}`);
  if (typeof p?.cards_written === 'number') parts.push(`${p.cards_written.toLocaleString('en-US')} cards written`);
  if (typeof p?.api_calls === 'number') parts.push(`${p.api_calls.toLocaleString('en-US')} Trello calls used`);
  return parts.join(' · ');
}

/**
 * How a finished run reads in one sentence. `done` with things that did not come across is still "done": the list is the honest part,
 * and the sentence points at it instead of calling the import a plain success.
 */
export function outcomeLine(report: RunReport): string {
  const written = report.counts.cards;
  const skipped = report.did_not_come_across.length;
  const problems = report.problems.length;
  if (report.state === 'failed') return 'The import stopped before it finished. What was already copied stays. To carry on, connect Trello again and start it again: nothing is copied twice.';
  if (report.state === 'unknown') return 'StoryOS has no import with that id.';
  const base = typeof written === 'number' ? `Imported ${written.toLocaleString('en-US')} cards.` : 'The import finished.';
  if (skipped === 0 && problems === 0) return base;
  const bits: string[] = [];
  if (skipped > 0) bits.push(`${skipped} ${skipped === 1 ? 'thing' : 'things'} did not come across`);
  if (problems > 0) bits.push(`${problems} ${problems === 1 ? 'problem' : 'problems'} to read`);
  return `${base} ${bits.join(' and ')}: ${skipped > 0 && problems > 0 ? 'both lists are' : 'the list is'} below.`;
}

/** The sentence about the Trello key and token once a run is over: the API deletes the connection itself, and the page says whether it did. */
export function connectionLine(report: Pick<RunReport, 'state' | 'detail'>): string | null {
  if (report.state === 'running' || report.state === 'unknown') return null;
  return report.detail?.connection_deleted === true
    ? 'Your Trello key and token were deleted when the import ended.'
    : 'Your Trello key and token are still saved. Disconnect Trello above if you are done.';
}

/** `?run=` on the page: the run this tab follows, so a reload or a shared link shows the same import. Anything else is ignored. */
export function runIdFromSearch(value: string | null): string | null {
  if (!value) return null;
  return /^[A-Za-z0-9_.:-]{1,100}$/.test(value) ? value : null;
}

/** The spaces a finished import made, for linking. A malformed entry is dropped, never drawn as a dead link. */
export function reportSpaces(report: Pick<RunReport, 'detail'>): Array<{ id: string; name: string }> {
  const list = report.detail?.spaces;
  if (!Array.isArray(list)) return [];
  return list.filter((s): s is { id: string; name: string } => !!s && typeof s.id === 'string' && s.id !== '' && typeof s.name === 'string');
}

/** The options the API takes, as plain values; what the screen sends with both the preview and (through the signed preview) the start. */
export const optionsBody = (o: TrelloOptions): Record<string, boolean> => ({ archived: o.archived, comments: o.comments, files: o.files });
