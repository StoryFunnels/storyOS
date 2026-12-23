// Ticket #1499 — watching an agent work: what the live block SAYS. Pure functions of the API's own answers (the wake row's derived
// `run_state` and `can_stop`, ticket #1498's stop answer, ticket #1497's steps); nothing here decides a state. The types mirror the
// contracts of PR #1801 (steps) and PR #1802 (stop), both unmerged when this was written, and are hand-typed like the rest of the
// Runner API (`types.ts`).
import type { RunState, WakeDto } from './types';

export interface StepTarget {
  kind: 'record' | 'document' | 'database';
  id: string | null;
  name: string | null;
  /** The words for it: the name when the viewer may open it, else "a document you can't open". */
  label: string;
  readable: boolean;
}

export interface StepDto {
  seq: number;
  /** The agent tool list's own wording: "Read a record", "Comment". An unknown tool reads "Use a tool". */
  verb: string;
  target: StepTarget | null;
  at: string;
}

export interface StepsPage {
  run: { wake_id: string; run_id: string | null; status: string; run_state: RunState };
  agent: { id: string; name: string };
  data: StepDto[];
  next_after_seq: number;
  has_more: boolean;
  /** True when the run hit its step cap and later steps were dropped: the list is a floor. */
  capped: boolean;
  steps_cap: number;
}

export type ChangeKind = 'created' | 'updated' | 'deleted' | 'commented' | 'linked';

export interface AlreadyChanged {
  total: number;
  by_kind: Partial<Record<ChangeKind, number>>;
  items: Array<{ kind: ChangeKind; count: number; first_at: string; record: { id: string; database_id: string; number: number | null; title: string | null } | null }>;
  items_omitted: number;
  /** 'limited' = a yes/no only, never a count or a title. */
  visibility: 'full' | 'limited';
  /** True = the numbers are a floor. */
  truncated: boolean;
}

export interface StopResult {
  changed: boolean;
  /** 'canceled' = it had not started, nothing ran; 'stopping' = a Runner was working. Null when nothing changed. */
  action: 'canceled' | 'stopping' | null;
  run_id: string;
  run_number: number | null;
  state: string;
  stopped_by: { id: string; name: string } | null;
  stopped_at: string | null;
  message: string;
  already_changed: AlreadyChanged;
}

/** The six things the block can be, in the mock's words: working, waiting (for a Runner, a limit, a turn…), waiting for approval, and the three ends. */
export type WatchPhase = 'working' | 'waiting' | 'approval' | 'finished' | 'failed' | 'stopped';

export function phaseOf(w: Pick<WakeDto, 'run_state'>): WatchPhase {
  switch (w.run_state.state) {
    case 'running':
      return 'working';
    case 'needs_approval':
      return 'approval';
    case 'done':
      return 'finished';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'stopped';
    default:
      return 'waiting';
  }
}

/** Live = something is still happening or still being asked: the block is open and polls. Everything else is history, folded into the feed. */
export const isLivePhase = (p: WatchPhase): boolean => p === 'working' || p === 'waiting' || p === 'approval';
export const isLiveWake = (w: Pick<WakeDto, 'run_state'>): boolean => isLivePhase(phaseOf(w));

/** "3 min", "less than a minute", "1 h 5 min": how long, in the words the mock uses. A clock that runs backwards never prints a negative. */
export function lasted(fromIso: string | null | undefined, now: Date, toIso?: string | null): string {
  if (!fromIso) return '';
  const end = toIso ? new Date(toIso).getTime() : now.getTime();
  const mins = Math.max(0, Math.floor((end - new Date(fromIso).getTime()) / 60_000));
  if (mins < 1) return 'less than a minute';
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** The right-hand words of the header: "for 3 min" while it works, "waiting 6 min" while it waits. Nothing for the ends. */
export function headerClock(w: Pick<WakeDto, 'run_state' | 'created_at'>, now: Date): string {
  const p = phaseOf(w);
  const since = w.run_state.since ?? w.created_at;
  if (p === 'working') return `for ${lasted(since, now)}`;
  if (p === 'waiting' || p === 'approval') return `waiting ${lasted(since, now)}`;
  return '';
}

/**
 * The button the block offers: nothing unless the server said `can_stop`, "Cancel" while the run is still queued (nothing has started),
 * "Stop" once a Runner is working. People who cannot stop a run never see it: the flag is the server's, this never works it out.
 */
export function stopButton(w: Pick<WakeDto, 'status'> & { can_stop?: boolean }): 'Stop' | 'Cancel' | null {
  if (!w.can_stop) return null;
  return w.status === 'queued' ? 'Cancel' : 'Stop';
}

/** One step as a line: the verb, then what it touched. A target the viewer cannot open is said as the server worded it, never as a name. */
export function stepText(s: Pick<StepDto, 'verb' | 'target'>): { verb: string; target: string | null; readable: boolean } {
  if (!s.target) return { verb: s.verb, target: null, readable: true };
  return { verb: s.verb, target: s.target.readable && s.target.name ? s.target.name : s.target.label, readable: s.target.readable };
}

/** Adds the newly polled steps to the ones held, by `seq`: a repeat of a step already held changes nothing, and the order stays the server's. */
export function mergeSteps(held: readonly StepDto[], incoming: readonly StepDto[]): StepDto[] {
  const seen = new Set(held.map((s) => s.seq));
  const add = incoming.filter((s) => !seen.has(s.seq));
  return add.length ? [...held, ...add].sort((a, b) => a.seq - b.seq) : (held as StepDto[]);
}

const KIND_WORD: Record<ChangeKind, [string, string]> = {
  created: ['created', 'created'],
  updated: ['changed', 'changed'],
  deleted: ['deleted', 'deleted'],
  commented: ['left a comment on', 'left comments on'],
  linked: ['linked', 'linked'],
};

/**
 * What the stop says about what the run had ALREADY done (Dara: "Stop … says what already changed"). It never claims more than the
 * server gave: a `limited` answer is a yes/no with no count; a `truncated` count is "at least".
 */
export function alreadyChangedLine(a: AlreadyChanged, what = 'this record'): string {
  if (a.total <= 0) return `It only read things before the stop, so nothing on ${what} changed.`;
  if (a.visibility === 'limited') return 'It had already changed things you can’t see. Those changes stay.';
  const parts = (Object.keys(KIND_WORD) as ChangeKind[])
    .filter((k) => (a.by_kind[k] ?? 0) > 0)
    .map((k) => `${KIND_WORD[k][(a.by_kind[k] ?? 0) === 1 ? 0 : 1]} ${a.truncated ? 'at least ' : ''}${a.by_kind[k]}`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return `What it already did stays: it ${list}.`;
}

/** The sentence under a stop: what ended, and what stays. A repeat stop names the first person who stopped it, as the server returned. */
export function stopSentence(r: StopResult, what = 'this record'): string {
  if (!r.changed) return r.message;
  if (r.action === 'canceled') return 'Canceled before it started. Nothing ran.';
  // The server's own sentence says what it did; this adds what stays. It claims nothing about the Runner's last step: that is not proven.
  return `${r.message} ${alreadyChangedLine(r.already_changed, what)}`;
}

/** The folded line of an ended run, as the feed shows it: "Ana stopped it after 4 steps · ran 2 min". */
export function endedLine(w: Pick<WakeDto, 'run_state' | 'created_at' | 'finished_at'>, steps: number, o: { stoppedBy?: string | null } = {}): string {
  const p = phaseOf(w);
  const n = `${steps} ${steps === 1 ? 'step' : 'steps'}`;
  const ran = w.finished_at ? ` · ran ${lasted(w.run_state.since ?? w.created_at, new Date(w.finished_at), w.finished_at)}` : '';
  if (p === 'stopped') return `${o.stoppedBy ? `${o.stoppedBy} stopped it` : 'Stopped'} after ${n}${ran}`;
  if (p === 'failed') return `Stopped with an error after ${n}${ran}`;
  return `${n}${w.finished_at ? ` · ${lasted(w.run_state.since ?? w.created_at, new Date(w.finished_at), w.finished_at)}` : ''}`;
}
