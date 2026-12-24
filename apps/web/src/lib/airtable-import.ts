/**
 * Ticket #548 — the Airtable import screen's logic, kept out of the component so it can be tested without a browser.
 *
 * The screen drives the shared import routes (`/imports/...`, ticket #1503). What it must get right, each one a way this screen
 * could lie to someone who is about to move a whole base:
 *  - nothing starts without a preview, and a preview that has expired is NOT startable (the API refuses it; the button says why first);
 *  - a number the source did not give is never drawn as 0 (`counts` carry `null` for "not counted");
 *  - everything that will not come across is listed, in full, before the Import button, never behind a fold;
 *  - the run is followed from the status route, so a reload mid-run, or a second tab, shows the same run.
 */

export interface AirtableBase {
  id: string;
  name: string;
  kind: string;
  counts?: Record<string, number | null>;
}

export interface MappingLine {
  from: string;
  to: string;
  note?: string;
}

export interface AirtablePreview {
  preview_id: string;
  expires_at: string;
  total: number | null;
  counts: Record<string, number | null>;
  mapping: MappingLine[];
  will_not_come_across: string[];
  detail?: {
    api_calls?: { preview: number; import_estimate: number; limit_for_the_run: number; note?: string };
    bases?: Array<{ id: string; name: string; tables: Array<{ id: string; name: string; rows: number | null; fields: number }> }>;
  };
}

export type RunState = 'running' | 'done' | 'failed' | 'unknown';

export interface RunStatus {
  run_id: string;
  state: RunState;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: { stage?: string; base?: string | null; records_written?: number; api_calls?: number } | null;
  error?: string | null;
}

export interface RunReport {
  run_id: string;
  state: RunState;
  counts: Record<string, number>;
  did_not_come_across: Array<{ what: string; why: string }>;
  problems: string[];
  detail?: {
    tables?: Array<{ base: string; table: string; records: number }>;
    attachments?: { stored: number; already_there: number; failed: number };
    people?: { seen: number; matched_to_members: number; not_members: number };
    api_calls?: { used: number; rate_limited_waits: number };
    /** One per base that made its space, in the run's base order; only spaces the caller can see (ticket #1533). Absent on an older API. */
    spaces?: Array<{ id: string; name: string }>;
  };
}

/** `null` is "the source did not count it", which is not the same sentence as "none". */
export function countWords(n: number | null | undefined, noun: string, nouns = `${noun}s`): string {
  if (n === null || n === undefined) return `${nouns}: not counted`;
  return `${n.toLocaleString('en-US')} ${n === 1 ? noun : nouns}`;
}

/** The headline of a preview: what the import would make. Rows say "not counted" when the preview was asked not to count them. */
export function previewHeadline(p: AirtablePreview): string[] {
  const c = p.counts;
  const out: string[] = [];
  if (typeof c.tables === 'number') out.push(countWords(c.tables, 'table'));
  if (typeof c.fields === 'number') out.push(countWords(c.fields, 'field'));
  if (typeof c.relations === 'number') out.push(countWords(c.relations, 'relation'));
  out.push(p.total === null ? 'rows: not counted' : countWords(p.total, 'row'));
  return out;
}

/** Whole minutes left on a preview, floored; 0 when it has run out. Preview ids are good for 30 minutes. */
export function previewMinutesLeft(expiresAt: string, now: number): number {
  const left = Date.parse(expiresAt) - now;
  return Number.isFinite(left) && left > 0 ? Math.floor(left / 60_000) : 0;
}

export function previewExpired(expiresAt: string, now: number): boolean {
  const t = Date.parse(expiresAt);
  return !Number.isFinite(t) || t <= now;
}

/** The sentence under a disabled button, so it is never disabled without a reason (Ievgen's rule: never hide, always say why). */
export function previewBlocker(input: { connected: boolean; chosen: number; busy: boolean }): string | null {
  if (!input.connected) return 'Connect Airtable above first.';
  if (input.chosen === 0) return 'Choose at least one base.';
  if (input.busy) return 'Reading your base from Airtable…';
  return null;
}

export function startBlocker(input: { preview: Pick<AirtablePreview, 'expires_at'> | null; stale: boolean; now: number; busy: boolean; liveRun: boolean }): string | null {
  if (input.liveRun) return 'An import is already running in this workspace. Wait for it to finish.';
  if (!input.preview) return 'Preview first. Nothing is written until you have seen what will happen.';
  if (input.stale) return 'You changed the choice after previewing. Preview again.';
  if (previewExpired(input.preview.expires_at, input.now)) return 'The preview ran out after 30 minutes. Preview again.';
  if (input.busy) return 'Starting…';
  return null;
}

/**
 * Whether the preview on screen still describes what is chosen. Choosing or unchoosing a base after previewing makes the preview a
 * description of something else: the Import button must not stay lit for it.
 */
export function previewMatches(previewedItems: string[] | null, chosen: string[], countRows: boolean, previewedCountRows: boolean): boolean {
  if (!previewedItems) return false;
  if (countRows !== previewedCountRows) return false;
  return previewedItems.length === chosen.length && previewedItems.every((id) => chosen.includes(id));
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
  changed: 'Airtable has changed since you previewed. Nothing was written. Preview again to see the new numbers.',
  expired: 'That preview is no longer valid. Nothing was written. Preview again.',
  other: null,
};

/** Poll while a run is going; once it has finished or failed the report is read once and the polling stops. */
export function shouldPollRun(status: RunStatus | undefined): boolean {
  return !status || status.state === 'running';
}

const STAGE_WORDS: Record<string, string> = {
  schema: 'Making the databases and fields',
  records: 'Copying records',
  links: 'Linking records to each other',
  finishing: 'Finishing',
};

/** One line for a running import. It says what it is doing and how far, in the numbers the run reports and no others. */
export function runningLine(status: RunStatus): string {
  const p = status.progress;
  const stage = p?.stage ? (STAGE_WORDS[p.stage] ?? 'Working') : 'Starting';
  const parts = [stage];
  if (typeof p?.records_written === 'number') parts.push(`${p.records_written.toLocaleString('en-US')} records written`);
  if (typeof p?.api_calls === 'number') parts.push(`${p.api_calls.toLocaleString('en-US')} Airtable calls used`);
  return parts.join(' · ');
}

/**
 * How a finished run reads in one sentence. `done` with things that did not come across is still "done": the list is the honest part,
 * and the sentence points at it instead of calling the import a plain success.
 */
export function outcomeLine(report: RunReport): string {
  const written = report.counts.records ?? report.detail?.tables?.reduce((n, t) => n + t.records, 0);
  const skipped = report.did_not_come_across.length;
  const problems = report.problems.length;
  if (report.state === 'failed') return 'The import stopped before it finished. What was already copied stays; starting it again carries on from where it stopped and does not duplicate anything.';
  if (report.state === 'unknown') return 'StoryOS has no import with that id.';
  const base = typeof written === 'number' ? `Imported ${written.toLocaleString('en-US')} records.` : 'The import finished.';
  if (skipped === 0 && problems === 0) return base;
  const bits: string[] = [];
  if (skipped > 0) bits.push(`${skipped} ${skipped === 1 ? 'thing' : 'things'} did not come across`);
  if (problems > 0) bits.push(`${problems} ${problems === 1 ? 'problem' : 'problems'} to read`);
  return `${base} ${bits.join(' and ')}: ${skipped > 0 && problems > 0 ? 'both lists are' : 'the list is'} below.`;
}

/** `?run=` on the page: the run this tab follows, so a reload or a shared link shows the same import. Anything else is ignored. */
export function runIdFromSearch(value: string | null): string | null {
  if (!value) return null;
  return /^[A-Za-z0-9_.:-]{1,100}$/.test(value) ? value : null;
}

/**
 * The spaces a finished import made, for linking (ticket #1533). `detail` is absent for an unknown run and `spaces` for an older API:
 * both read as "no list", and the screen then keeps its link to the workspace home. A malformed entry is dropped, never drawn as a dead link.
 */
export function reportSpaces(report: Pick<RunReport, 'detail'>): Array<{ id: string; name: string }> {
  const list = report.detail?.spaces;
  if (!Array.isArray(list)) return [];
  return list.filter((s): s is { id: string; name: string } => !!s && typeof s.id === 'string' && s.id !== '' && typeof s.name === 'string');
}
