import type { RunState, RunnerDto, RunnerHold, WakeDto } from './types';
import { checkedAgo, clockTime, limitBrand, resumeMoment, shortDate, toolName } from './words';
import type { TimeOpts } from './words';

/**
 * Ticket #1139 — what a Runner, and a run, SAY about themselves. Pure functions of the API's own derived state: the server owns
 * "what is this agent doing about this" (`run_state`, ADR-0021 §11) and the web only renders it, so nothing here recomputes a
 * state from a status.
 *
 * COLOUR IS A RULE, not a style (#831, Dara's #1129 walkthrough). Gold means the agent is ACTING or ASKING, so exactly two tones
 * are gold: `go` (a run in progress) and `ask` (a run waiting for your approval). Waiting and offline are calm grey (`off`),
 * the limit wait is amber (`limit`), failure uses the error colour (`fail`) and a cancel is neutral (`cancel`). The test pins
 * which tones are gold, so a new state cannot quietly borrow the colour.
 */
export type StatusTone = 'on' | 'off' | 'limit' | 'go' | 'ask' | 'done' | 'fail' | 'cancel';

export const GOLD_TONES: readonly StatusTone[] = ['go', 'ask'];

export interface StatusLine {
  tone: StatusTone;
  label: string;
}

/** The Runner's own line on Settings › Runners: "Online · checked a minute ago". */
export function describeRunner(r: RunnerDto, now: Date, o: TimeOpts = {}): StatusLine {
  const tool = toolName(r.chosen_tool, r.tools);
  // Ticket #1137: why it is not claiming right now. Only a Runner that is otherwise reachable says so: an offline Runner, a missing
  // tool or an outdated one is a bigger fact and keeps its own line (its agents wait either way).
  if (r.hold && (r.connection === 'online' || r.connection === 'paused')) return describeHold(r, r.hold, now, o);
  switch (r.connection) {
    case 'online':
      return { tone: 'on', label: r.last_seen_at ? `Online · checked ${checkedAgo(r.last_seen_at, now)}` : 'Online' };
    case 'offline':
      return { tone: 'off', label: `${r.offline_since ? `Offline since ${clockTime(r.offline_since, o)}` : 'Offline'} · agents wait until it’s back` };
    case 'paused':
      // `hold` (ticket #1137) names the reason when the API gives one; with none, a pause with a reason other than a limit says so plainly.
      return r.pause_reason === 'limit_reached' || !r.pause_reason
        ? { tone: 'limit', label: `Waiting for your ${limitBrand(r.chosen_tool, r.tools)} limit to reset${r.paused_until ? ` at ${clockTime(r.paused_until, o)}` : ''}` }
        : { tone: 'off', label: `Paused${r.paused_until ? ` until ${clockTime(r.paused_until, o)}` : ''}` };
    case 'tool_missing':
      return { tone: 'off', label: `${tool} was not found on this computer · agents wait` };
    case 'outdated':
      return { tone: 'off', label: 'Needs an update · run npx @storyos/runner@latest' };
    case 'revoked':
      return { tone: 'off', label: 'Removed' };
  }
}

/**
 * The three reasons a Runner is not claiming (ticket #1137), in the words the ticket gave. Only the limit wait is amber: it is the
 * one the person cannot lift. Working hours and the reserve are the person's OWN rules working, so they are calm grey, and never gold
 * (gold means an agent is acting). Times are the viewer's own clock.
 */
export function describeHold(r: Pick<RunnerDto, 'chosen_tool' | 'tools'>, hold: RunnerHold, now: Date, o: TimeOpts = {}): StatusLine {
  const m = hold.resumes_at ? resumeMoment(hold.resumes_at, now, o) : null;
  const at = m?.text ?? null;
  switch (hold.reason) {
    case 'login_expired': {
      // Ticket #1520. Not calm grey: nothing runs until the person acts, and no time can be promised.
      const command = r.tools.find((t) => t.id === r.chosen_tool)?.login?.command;
      return { tone: 'fail', label: `${toolName(r.chosen_tool, r.tools)} needs you to sign in again on this computer${command ? ` · run ${command}` : ''}` };
    }
    case 'limit_reached':
      // "reset shortly", never "reset at shortly": a time reads "at 18:40", a passed moment names none.
      return { tone: 'limit', label: `Waiting for your ${limitBrand(r.chosen_tool, r.tools)} limit to reset${m ? (m.past ? ` ${m.text}` : ` at ${m.text}`) : ''}` };
    case 'working_hours':
      return { tone: 'off', label: `Outside working hours${at ? `, resumes ${at}` : ''}` };
    case 'reserve':
      return { tone: 'off', label: `Keeping your reserve${at ? `, resumes ${at}` : ''}` };
  }
}

/** The shorter form used inside a "Runs on" menu row: the live status next to the tool, with no "checked" clock. */
export function describeRunnerShort(r: RunnerDto, now: Date, o: TimeOpts = {}): string {
  return `${toolName(r.chosen_tool, r.tools)} on your subscription · ${describeRunner(r, now, o).label}`;
}

export interface RunLine extends StatusLine {
  /** The second line under the record title, or null when the API gave nothing to say beyond the state. */
  sub: string | null;
  /** The one action this state offers. `try_again` is never produced: no endpoint re-queues a failed wake (see the ticket's gaps). */
  action: 'review' | null;
}

const REASON_WORDS: Record<string, string> = {
  state_change: 'Matched its trigger',
  assigned: 'Set on it as its agent',
  mention: 'Mentioned it',
  automation: 'Started by an automation',
  manual: 'Started by hand',
  approval_decided: 'An approval was decided',
  must_comment: 'Asked to leave a comment',
  retry: 'Tried again',
  // Ticket #1152: a record already in the trigger state before the agent could run, started by the one-click catch-up.
  catch_up: 'Started on a record that was already waiting',
};

/** Why the agent was woken, as one phrase. A reason this build has not heard of is shown as "Woken", never as the raw slug. */
export function reasonLine(w: Pick<WakeDto, 'reason' | 'coalesced_count'>): string {
  const base = REASON_WORDS[w.reason] ?? 'Woken';
  return w.coalesced_count > 1 ? `${base} · ${w.coalesced_count} changes while it waited` : base;
}

/**
 * One run's state exactly as Dara drew it (waiting for a Runner · Runner offline · waiting for the limit · running · needs your
 * approval · done · failed · canceled), with the words degraded where the API cannot yet say more.
 *
 * What the API does NOT say, and this refuses to invent: whether a failed run changed anything, and who canceled a canceled
 * one. Dara's example "Stopped part-way: Claude Code stopped responding. Nothing was changed." needs the Run record's steps
 * (Marek's #1133); until the row carries them the sub-line says only what is true, and never claims "nothing was changed".
 */
export interface RunViewOpts extends TimeOpts {
  /** The moment "today" is measured from when a resume time falls on another day. The app passes nothing. */
  now?: Date;
  /** A viewer who may not be told the machine or the tool (a guest): the row says what is happening, not on what. */
  masked?: boolean;
}

export function describeRun(w: WakeDto, o: RunViewOpts = {}): RunLine {
  const s: RunState = w.run_state;
  const when = (iso: string | null | undefined) => (iso ? shortDate(iso, o) : null);
  const base = reasonLine(w);
  switch (s.state) {
    case 'needs_approval':
      return { tone: 'ask', label: 'Needs your approval', sub: base, action: 'review' };
    case 'running':
      return { tone: 'go', label: s.runner_name && !o.masked ? `Running on ${s.runner_name}` : 'Running', sub: base, action: null };
    case 'done': {
      const d = when(w.finished_at);
      return { tone: 'done', label: d ? `Done · ${d}` : 'Done', sub: base, action: null };
    }
    case 'failed': {
      const d = when(w.finished_at);
      return {
        tone: 'fail',
        label: d ? `Failed · ${d}` : 'Failed',
        sub: 'Stopped before it finished. Open the run to see what it did before it stopped.',
        action: null,
      };
    }
    case 'canceled': {
      const d = when(w.finished_at);
      return { tone: 'cancel', label: d ? `Canceled · ${d}` : 'Canceled', sub: 'Canceled before it finished.', action: null };
    }
    case 'runner_offline':
      return {
        tone: 'off',
        label: `Runner offline${s.since ? ` since ${clockTime(s.since, o)}` : ''} · starts when it’s back`,
        sub: base,
        action: null,
      };
    case 'waiting_for_limit':
      return {
        tone: 'limit',
        label: `Waiting for ${o.masked ? 'the' : `your ${limitBrand(s.tool)}`} limit to reset${s.until ? ` at ${clockTime(s.until, o)}` : ''}`,
        sub: base,
        action: null,
      };
    case 'waiting_for_login':
      // Ticket #1520. Nothing can be promised about when, and the person has to act, so this is not calm grey. The command is for the
      // person who owns the Runner: a guest (masked) is not shown a command to type on a colleague's computer.
      return {
        tone: 'fail',
        label: o.masked ? 'Waiting for a Runner to be signed in again' : `Waiting for ${s.runner_name ?? 'the Runner'} to be signed in again`,
        sub: o.masked || !s.fix_command ? 'It starts by itself once the person who owns the Runner signs in.' : `On that computer, run ${s.fix_command}. It starts by itself once you have.`,
        action: null,
      };
    case 'waiting_for_hours': {
      // Ticket #1137. Calm grey like the other waits: it is the person's own rule, not a fault and not the agent acting.
      const at = s.until ? resumeMoment(s.until, o.now ?? new Date(), o).text : null;
      return { tone: 'off', label: `Outside working hours${at ? `, resumes ${at}` : ''}`, sub: base, action: null };
    }
    case 'waiting_for_reserve': {
      const at = s.until ? resumeMoment(s.until, o.now ?? new Date(), o).text : null;
      return { tone: 'off', label: `Keeping your reserve${at ? `, resumes ${at}` : ''}`, sub: base, action: null };
    }
    case 'waiting_for_budget': {
      // Ticket #1248 / #1138. The AGENT's own monthly budget, not the Runner's limit. Calm grey like the other waits: a rule the
      // person set. No figures: the row carries which budget ran out and when it resets, never how much was used.
      // A reset that has already passed must not read as a coming weekday ("Tue 00:00" for last Tuesday): see `resumeMoment`.
      const at = s.until ? resumeMoment(s.until, o.now ?? new Date(), o).text : null;
      const which = s.budget_metric === 'tokens' ? ' token' : s.budget_metric === 'runs' ? ' run' : '';
      return {
        tone: 'off',
        label: `Monthly${which} budget reached${at ? `, resumes ${at}` : ''}`,
        sub: 'This agent used its budget. It starts again when the budget resets or is raised.',
        action: null,
      };
    }
    case 'waiting_for_turn':
      return { tone: 'off', label: 'Waiting for the Runner', sub: 'Waiting its turn: the Runner does one job at a time', action: null };
    case 'waiting_for_runner':
      // With no Runner assigned this is Dara's "Waiting for a Runner". With one assigned and online (the server names it) the work
      // is simply queued to start, and saying "waiting for a Runner" would send someone off to add one they already have.
      return { tone: 'off', label: s.runner_name ? (o.masked ? 'Waiting to start' : `Waiting to start on ${s.runner_name}`) : 'Waiting for a Runner', sub: base, action: null };
  }
}

/** Whether a wake is finished history rather than something live. */
export function isFinishedRun(w: Pick<WakeDto, 'run_state'>): boolean {
  return w.run_state.state === 'done' || w.run_state.state === 'failed' || w.run_state.state === 'canceled';
}
