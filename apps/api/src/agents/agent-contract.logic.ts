import { createHash } from 'node:crypto';
import {
  CONTRACT_APPROVAL_KINDS,
  CONTRACT_LEVELS,
  CONTRACT_SNAPSHOT_SHAPE,
  TOKEN_SCOPE_RANK,
  type AgentContractInForce,
  type AgentContractSnapshot,
  type AgentPersonality,
  type ContractApprovalKind,
  type ContractChange,
  type ContractLevel,
  type ContractSection,
} from '@storyos/schemas';
import { parseTargetList } from './agent-contract.targets';
import { parseBudgetLimit } from '../runners/agent-budget';
export { parseTargetList } from './agent-contract.targets';

/**
 * Ticket #1517 - the RULES of an agent's contract, as pure functions (no database, no clock), so every rule is testable as a table.
 *
 * Three questions, one answer each:
 *   1. What are the agent's live settings, in the contract's shape?           `buildSnapshot`
 *   2. What do runs use RIGHT NOW, given the last signed version?             `effective*` (the ONE place the rule lives)
 *   3. What differs, and does it need a signature?                            `diffSnapshots`
 *
 * THE RULE (docs/architecture/agent-contracts.md has the reasoning and the table):
 *   - The contract is a CEILING for access, budget and approvals. A run uses whichever of the live and the signed value lets the agent
 *     do LESS: the lower level, the entries named in BOTH lists, the lower budget, the approvals named in EITHER. So a tightening takes
 *     effect at once, and a widening waits for a signature, without any code having to notice that a setting changed.
 *   - Role and personality (dials, voice, Always, Never) are not a ceiling, they are text: runs use the SIGNED text until a person signs.
 *   - With no signed version (`signed` null) nothing here is applied, and every caller must use the live value as it always did.
 */

/** Stable JSON: object keys sorted, undefined dropped. What a hash is made of (jsonb does not keep key order, so a hash of the plain text would not survive a round trip). */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(o)
          .filter((k) => o[k] !== undefined)
          .sort()
          .map((k) => [k, norm(o[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

export function snapshotHash(snapshot: AgentContractSnapshot): string {
  return createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
}

// ------------------------------------------------------------------------------------------------ 1. the live settings in the contract's shape

/** The raw material of a snapshot, exactly as the agent's record and personality hold it. */
export interface LiveSettings {
  goal: unknown;
  instructions: unknown;
  /** The labels ticked on "Scopes" (read, write, admin), in any order. */
  scopes: string[];
  targetDatabases: unknown;
  targetSpaces: unknown;
  monthlyTokenBudget: unknown;
  monthlyRunCap: unknown;
  /** The labels ticked on "Approval policy". */
  approvalPolicy: string[];
  personality: AgentPersonality;
}

const byLowerCase = (a: string, b: string): number => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0);

function richText(v: unknown): AgentContractSnapshot['role']['goal'] {
  if (Array.isArray(v)) return v.length > 0 ? v : null;
  if (typeof v === 'string') return v.trim() ? v : null;
  return null;
}

/** The highest scope an agent declares. Nothing (or only junk) declared reads as `read`, exactly as `deriveAgentPrincipal` does. */
export function highestLevel(labels: readonly string[]): ContractLevel {
  let best: ContractLevel = 'read';
  for (const l of labels) {
    if ((CONTRACT_LEVELS as readonly string[]).includes(l) && TOKEN_SCOPE_RANK[l as ContractLevel] > TOKEN_SCOPE_RANK[best]) best = l as ContractLevel;
  }
  return best;
}

const approvalKinds = (labels: readonly string[]): ContractApprovalKind[] => CONTRACT_APPROVAL_KINDS.filter((k) => labels.includes(k));

export function buildSnapshot(live: LiveSettings): AgentContractSnapshot {
  const traits: AgentContractSnapshot['personality']['traits'] = {};
  for (const k of ['formality', 'detail', 'initiative'] as const) if (live.personality.traits[k] !== undefined) traits[k] = live.personality.traits[k];
  return {
    shape: CONTRACT_SNAPSHOT_SHAPE,
    role: { goal: richText(live.goal), instructions: richText(live.instructions) },
    access: {
      level: highestLevel(live.scopes),
      databases: parseTargetList(live.targetDatabases).sort(byLowerCase),
      spaces: parseTargetList(live.targetSpaces).sort(byLowerCase),
    },
    budget: { monthly_token_budget: parseBudgetLimit(live.monthlyTokenBudget), monthly_run_cap: parseBudgetLimit(live.monthlyRunCap) },
    approvals: { ask_first: approvalKinds(live.approvalPolicy) },
    personality: { traits, voice: live.personality.voice.trim(), always: [...live.personality.always], never: [...live.personality.never] },
  };
}

// ------------------------------------------------------------------------------------------------ 2. what a run uses right now

const key = (s: string): string => s.trim().toLowerCase();

/** The lower of two levels. */
export function lowerLevel(a: ContractLevel, b: ContractLevel): ContractLevel {
  return TOKEN_SCOPE_RANK[a] <= TOKEN_SCOPE_RANK[b] ? a : b;
}

/** The lower of two limits, where null means no limit. */
export function lowerLimit(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

export interface EffectiveTargets {
  databases: string[];
  spaces: string[];
  /** True when the agent's reach is bound to exactly these lists (an empty list then means it reaches nothing, NOT everything). */
  bound: boolean;
}

/**
 * Where the agent may work right now.
 *  - Signed names nothing: it was never bound, so the live lists apply (any of them only narrows it).
 *  - Signed names something, live names nothing: the live settings UNBOUND the agent. That is a widening, so the signed lists stay.
 *  - Both name something: an entry works only if BOTH lists name it (compared as written, ignoring case), and the agent stays bound
 *    even when nothing is left in common: it then reaches nothing, never everything.
 */
export function effectiveTargets(live: Pick<AgentContractSnapshot['access'], 'databases' | 'spaces'>, signed: Pick<AgentContractSnapshot['access'], 'databases' | 'spaces'> | null): EffectiveTargets {
  const liveBound = live.databases.length + live.spaces.length > 0;
  if (!signed) return { databases: live.databases, spaces: live.spaces, bound: liveBound };
  const signedBound = signed.databases.length + signed.spaces.length > 0;
  if (!signedBound) return { databases: live.databases, spaces: live.spaces, bound: liveBound };
  if (!liveBound) return { databases: signed.databases, spaces: signed.spaces, bound: true };
  const both = (l: string[], s: string[]) => {
    const inSigned = new Set(s.map(key));
    return l.filter((e) => inSigned.has(key(e)));
  };
  return { databases: both(live.databases, signed.databases), spaces: both(live.spaces, signed.spaces), bound: true };
}

/** The "Works in" entries as the one text a Runner or a run prompt shows (the same comma-and-newline text a person typed, narrowed). */
export function targetEntriesText(entries: string[]): string {
  return entries.join(', ');
}

/** The approvals right now: everything named in EITHER list, in canonical order. More to approve is always tighter. */
export function effectiveApprovals(live: readonly string[], signed: readonly string[] | null): ContractApprovalKind[] {
  if (!signed) return approvalKinds(live);
  return approvalKinds([...live, ...signed]);
}

/** The budget right now: the lower of each pair of limits (null = none). */
export function effectiveBudget(live: AgentContractSnapshot['budget'], signed: AgentContractSnapshot['budget'] | null): AgentContractSnapshot['budget'] {
  if (!signed) return live;
  return {
    monthly_token_budget: lowerLimit(live.monthly_token_budget, signed.monthly_token_budget),
    monthly_run_cap: lowerLimit(live.monthly_run_cap, signed.monthly_run_cap),
  };
}

/**
 * The personality a run is handed: the signed dials, voice, Always and Never, with the LIVE examples (examples and coaching notes
 * need no signature). With no signed version, the live personality as a whole.
 */
export function effectivePersonality(live: AgentPersonality, signed: AgentContractSnapshot['personality'] | null): AgentPersonality {
  if (!signed) return live;
  return { traits: { ...signed.traits }, voice: signed.voice, always: [...signed.always], never: [...signed.never], examples: live.examples };
}

/** Everything a run is held to, from the live snapshot and the signed one (null = no contract: the live snapshot as it is). */
export function effectiveSnapshot(live: AgentContractSnapshot, signed: AgentContractSnapshot | null): AgentContractInForce {
  const t = effectiveTargets(live.access, signed?.access ?? null);
  if (!signed) return { ...live, access: { ...live.access, bound: t.bound } };
  return {
    shape: CONTRACT_SNAPSHOT_SHAPE,
    role: signed.role,
    access: { level: lowerLevel(live.access.level, signed.access.level), databases: t.databases, spaces: t.spaces, bound: t.bound },
    budget: effectiveBudget(live.budget, signed.budget),
    approvals: { ask_first: effectiveApprovals(live.approvals.ask_first, signed.approvals.ask_first) },
    personality: signed.personality,
  };
}

// ------------------------------------------------------------------------------------------------ 3. what differs, and does it need a signature

const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

function listDiff(signed: readonly string[], live: readonly string[]): { added: string[]; removed: string[] } {
  const s = new Set(signed.map(key));
  const l = new Set(live.map(key));
  return { added: live.filter((e) => !s.has(key(e))), removed: signed.filter((e) => !l.has(key(e))) };
}

function change(c: Omit<ContractChange, 'needs_signature'>): ContractChange {
  return { ...c, needs_signature: c.kind !== 'tightens' };
}

function listKind(added: string[], removed: string[]): 'tightens' | 'widens' | 'mixed' {
  return added.length > 0 && removed.length > 0 ? 'mixed' : added.length > 0 ? 'widens' : 'tightens';
}

/**
 * Every setting where the live snapshot differs from the signed one, in a fixed order, each with whether it tightens, widens, is mixed
 * or is a change of text, and the value runs use for it right now. The table in docs/architecture/agent-contracts.md is this function.
 */
export function diffSnapshots(signed: AgentContractSnapshot, live: AgentContractSnapshot): ContractChange[] {
  const out: ContractChange[] = [];
  const inForce = effectiveSnapshot(live, signed);
  const text = (section: ContractSection, setting: string, label: string, s: unknown, l: unknown, force: unknown, added?: string[], removed?: string[]) => {
    if (same(s, l)) return;
    out.push(change({ section, setting, label, kind: 'changes', signed: s, live: l, in_force: force, ...(added ? { added } : {}), ...(removed ? { removed } : {}) }));
  };

  text('role', 'goal', 'Goal', signed.role.goal, live.role.goal, signed.role.goal);
  text('role', 'instructions', 'Instructions', signed.role.instructions, live.role.instructions, signed.role.instructions);

  if (signed.access.level !== live.access.level) {
    out.push(change({ section: 'access', setting: 'level', label: 'What it may do', kind: TOKEN_SCOPE_RANK[live.access.level] < TOKEN_SCOPE_RANK[signed.access.level] ? 'tightens' : 'widens', signed: signed.access.level, live: live.access.level, in_force: inForce.access.level }));
  }

  const signedBound = signed.access.databases.length + signed.access.spaces.length > 0;
  const liveBound = live.access.databases.length + live.access.spaces.length > 0;
  for (const [setting, label, s, l, force] of [
    ['databases', 'Works in: databases', signed.access.databases, live.access.databases, inForce.access.databases],
    ['spaces', 'Works in: spaces', signed.access.spaces, live.access.spaces, inForce.access.spaces],
  ] as const) {
    const { added, removed } = listDiff(s, l);
    if (added.length === 0 && removed.length === 0) continue;
    // Unbinding an agent (every entry removed) is the widest change there is, whatever each entry did on its own; binding one that was
    // not bound is a tightening, whatever each entry did. A list that is not the one that flipped follows the same two rules.
    const kind = signedBound && !liveBound ? 'widens' : !signedBound && liveBound ? 'tightens' : listKind(added, removed);
    out.push(change({ section: 'access', setting, label, kind, signed: s, live: l, added, removed, in_force: force }));
  }

  for (const [setting, label, s, l, force] of [
    ['monthly_token_budget', 'Monthly token budget', signed.budget.monthly_token_budget, live.budget.monthly_token_budget, inForce.budget.monthly_token_budget],
    ['monthly_run_cap', 'Monthly run cap', signed.budget.monthly_run_cap, live.budget.monthly_run_cap, inForce.budget.monthly_run_cap],
  ] as const) {
    if (s === l) continue;
    // null is "no limit": adding a limit, or lowering one, tightens; removing one, or raising one, widens.
    const lower = l !== null && (s === null || l < s);
    out.push(change({ section: 'budget', setting, label, kind: lower ? 'tightens' : 'widens', signed: s, live: l, in_force: force }));
  }

  {
    const { added, removed } = listDiff(signed.approvals.ask_first, live.approvals.ask_first);
    // Asking about MORE is tighter; asking about LESS is wider (the opposite of every other list here).
    if (added.length > 0 || removed.length > 0) {
      const kind = added.length > 0 && removed.length > 0 ? 'mixed' : added.length > 0 ? 'tightens' : 'widens';
      out.push(change({ section: 'approvals', setting: 'ask_first', label: 'Asks first', kind, signed: signed.approvals.ask_first, live: live.approvals.ask_first, added, removed, in_force: inForce.approvals.ask_first }));
    }
  }

  text('personality', 'traits', 'Dials', signed.personality.traits, live.personality.traits, signed.personality.traits);
  text('personality', 'voice', 'Voice', signed.personality.voice, live.personality.voice, signed.personality.voice);
  for (const k of ['always', 'never'] as const) {
    const { added, removed } = listDiff(signed.personality[k], live.personality[k]);
    text('personality', k, k === 'always' ? 'Always' : 'Never', signed.personality[k], live.personality[k], signed.personality[k], added, removed);
  }
  return out;
}

/** Whether any change keeps part of itself back until a person signs. */
export const needsSignature = (changes: readonly ContractChange[]): boolean => changes.some((c) => c.needs_signature);
