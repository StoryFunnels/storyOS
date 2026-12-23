import { offlineSince, runnerConnection } from './runner-present';
import type { RunnerRow } from './runner-present';
import { holdsFor, loginNeedsRenewal } from './runner-sharing';
import { MASKED_RUNNER_NAME } from './runner-identity';
import type { WakeStatus } from './wake.constants';

/**
 * ONE server-derived field for "what is this agent doing about this" (ADR-0021 §11). The web and MCP render it and never recompute
 * it. Dara's states, plus `failed` and `canceled`, which she did not draw and which exist.
 */
export type RunStateName =
  | 'needs_approval'
  | 'running'
  | 'done'
  | 'failed'
  | 'canceled'
  | 'waiting_for_runner'
  | 'runner_offline'
  /** ticket #1520: the tool's login on the Runner's computer needs renewing (a 401). Carries `fix_command`; no `until`, the person signs in. */
  | 'waiting_for_login'
  | 'waiting_for_limit'
  | 'waiting_for_hours'
  | 'waiting_for_reserve'
  /** ticket #1138: the AGENT (not the Runner) has used its monthly budget. `until` is the month's reset; raising the budget resumes it sooner. */
  | 'waiting_for_budget'
  | 'waiting_for_turn';

export interface RunState {
  state: RunStateName;
  /** `waiting_for_budget` only: which budget ran out, 'tokens' or 'runs'. */
  budget_metric?: 'tokens' | 'runs';
  /** An instant (ISO). The client formats it in the viewer's timezone. */
  since?: string;
  until?: string;
  runner_name?: string;
  tool?: string;
  /** `waiting_for_login` only: what the person types on the Runner's computer. */
  fix_command?: string;
}

export interface RunStateInput {
  wakeStatus: WakeStatus;
  claimedAt: Date | null;
  /** The Run record's status label ('Queued', 'Running', 'Waiting approval', 'Succeeded', 'Failed', 'Canceled'), or null when unknown. */
  runStatus: string | null;
  /** The Runner this agent is assigned to (or the one holding the claim). */
  runner: RunnerRow | null;
  /** The agent, or its Runner, already has a claimed wake ("one job at a time"). */
  agentBusy: boolean;
  /** The wake's own `not_before`: a run stopped by the subscription limit may not be claimed before it (ticket #1133). */
  notBefore?: Date | null;
  /** ticket #1138: set when the agent is paused by its monthly budget. Absent for an agent with no budget or one within it. */
  budgetPause?: { metric: 'tokens' | 'runs'; resumesAt: Date } | null;
  now: Date;
}

/**
 * Ticket #1215: what a GUEST is told about a Runner. A Runner is a colleague's own computer and subscription; the web already hides
 * which machine and tool (`canSeeRunnerDetails`), and the API now says the same: "a Runner", with no id, machine name or tool. Every
 * other field keeps its meaning, so "Waiting to start" (a Runner is assigned) still reads differently from "Waiting for a Runner".
 */
export { MASKED_RUNNER_NAME };

export function maskRunState(s: RunState): RunState {
  const out: RunState = { ...s };
  delete out.tool;
  delete out.fix_command; // a command to type on a colleague's computer is not for a guest
  if (out.runner_name !== undefined) out.runner_name = MASKED_RUNNER_NAME;
  return out;
}

/** First match wins, in the order the ADR lists. A pure function: nothing here reads the database. */
export function deriveRunState(i: RunStateInput): RunState {
  if (i.runStatus === 'Waiting approval') return { state: 'needs_approval' };
  if (i.wakeStatus === 'claimed') {
    return { state: 'running', ...(i.runner ? { runner_name: i.runner.name } : {}), ...(i.claimedAt ? { since: i.claimedAt.toISOString() } : {}) };
  }
  if (i.wakeStatus === 'done' || i.runStatus === 'Succeeded') return { state: 'done' };
  if (i.wakeStatus === 'failed' || i.runStatus === 'Failed') return { state: 'failed' };
  if (i.wakeStatus === 'canceled' || i.runStatus === 'Canceled') return { state: 'canceled' };

  // A queued wake: why it is not running yet, in the ADR's order.
  const r = i.runner;
  if (!r || r.status !== 'active') return { state: 'waiting_for_runner' };
  if (runnerConnection(r, i.now) === 'offline') {
    const since = offlineSince(r, i.now);
    return { state: 'runner_offline', ...(since ? { since: since.toISOString() } : {}), runner_name: r.name };
  }
  // ticket #1520: a broken login beats every dated reason: nothing runs until the person signs in, however long the other waits are.
  const login = loginNeedsRenewal(r);
  if (login) {
    return { state: 'waiting_for_login', ...(login.since ? { since: login.since } : {}), tool: login.tool, fix_command: login.command, runner_name: r.name };
  }
  // The Runner's pause is the live source (ADR-0021 §11). A wake also holds its OWN time (`not_before`, set when the tool hit its
  // limit): if that is later than the Runner's pause (the pause was cleared, or a shorter limit from another run did not extend it)
  // the wake still cannot be claimed before it, so it still reads "waiting for the limit", until the LATER of the two.
  const pausedMs = r.pausedUntil && r.pausedUntil.getTime() > i.now.getTime() ? r.pausedUntil.getTime() : 0;
  const heldMs = i.notBefore && i.notBefore.getTime() > i.now.getTime() ? i.notBefore.getTime() : 0;
  if (pausedMs || heldMs) {
    return { state: 'waiting_for_limit', until: new Date(Math.max(pausedMs, heldMs)).toISOString(), ...(r.chosenTool ? { tool: r.chosenTool } : {}), runner_name: r.name };
  }
  // ticket #1138: the agent's own monthly budget is a firm, dated reason (the month's reset), so it is named before the softer rules below.
  if (i.budgetPause) {
    return { state: 'waiting_for_budget', until: i.budgetPause.resumesAt.toISOString(), budget_metric: i.budgetPause.metric, runner_name: r.name };
  }
  // ticket #1137: the person's own rules. Working hours name when the window opens; a reserve names when the tool says it resets (or nothing).
  const holds = holdsFor(r, i.now);
  const hours = holds.find((h) => h.reason === 'working_hours');
  if (hours) return { state: 'waiting_for_hours', until: hours.resumes_at!.toISOString(), runner_name: r.name };
  const reserve = holds.find((h) => h.reason === 'reserve');
  if (reserve) return { state: 'waiting_for_reserve', ...(reserve.resumes_at ? { until: reserve.resumes_at.toISOString() } : {}), ...(r.chosenTool ? { tool: r.chosenTool } : {}), runner_name: r.name };
  if (i.agentBusy) return { state: 'waiting_for_turn', runner_name: r.name };
  return { state: 'waiting_for_runner', runner_name: r.name };
}
