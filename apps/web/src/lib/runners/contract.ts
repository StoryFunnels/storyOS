import type { AgentContractResponse, ContractChange } from '@storyos/schemas';
import { DIALS, dialWord } from './personality';

/**
 * Ticket #1519 - the contract page's logic, pure so it can be tested without a screen. Ticket #1517's API decides what each change
 * DOES (`kind`); this decides where it is shown and in which words. Dara's design (accepted by Otto, 24 Dec): changes are grouped by
 * effect, in plain words, not by section. "Waits for a signature" holds widens, changes and the ADDED part of a mixed change;
 * "Already in force" holds tightens and the REMOVED part. A mixed change is one row in each group.
 */

export type ContractRead = AgentContractResponse;
export type ChangePart = 'waits' | 'force';

/** One line of the list: a label, what changed in it, and which group it is in. */
export interface ChangeRow {
  /** Stable across re-reads, so "new since you opened this" can tell a row from a changed row. */
  key: string;
  part: ChangePart;
  label: string;
  /** Scalar settings: the signed value (struck through) next to the live one. `null` for a list. */
  scalar: { signed: string; live: string } | null;
  /** Lists: what stays, what is added and what is removed (in this row's own part: waits shows added, force shows removed). */
  kept: string[];
  added: string[];
  removed: string[];
  /** Who changed it and when. The API does not say yet (ticket #1519 asked for it): shown only when it does. */
  by: { name: string | null; at: string | null; kind: 'member' | 'agent' | 'automation' | null } | null;
  fingerprint: string;
}

const LEVEL_WORDS: Record<string, string> = { read: 'Read only', write: 'Read and write', admin: 'Admin' };

/** The actions an owner asks to approve first, in the words of the agent page's own "asks before" line. */
export const ASK_FIRST_WORDS: Record<string, string> = {
  delete: 'Deleting anything',
  webhook: 'Sending to a webhook',
  email: 'Sending any email',
  run_button: 'Pressing a Run button',
  outward: 'Anything that leaves the workspace',
};

/** A BlockNote document (or a plain string) as one line of text. Empty and null read as empty. */
export function plainText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const block of value) {
    if (!block || typeof block !== 'object') continue;
    const content = (block as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('');
      if (text.trim() !== '') parts.push(text.trim());
    }
  }
  return parts.join(' ');
}

function limitWords(setting: string, v: unknown): string {
  if (v == null) return 'No limit';
  const n = Number(v);
  return setting === 'monthly_token_budget' ? `${n.toLocaleString('en-US')} tokens` : `${n.toLocaleString('en-US')} ${n === 1 ? 'run' : 'runs'}`;
}

/** One signed or live value of one setting, in words. Lists are not formatted here: they are shown entry by entry. */
export function scalarWords(c: Pick<ContractChange, 'setting'>, v: unknown): string {
  switch (c.setting) {
    case 'goal':
    case 'instructions': {
      const t = plainText(v);
      return t === '' ? 'Nothing written' : t;
    }
    case 'level':
      return LEVEL_WORDS[String(v)] ?? String(v);
    case 'monthly_token_budget':
    case 'monthly_run_cap':
      return limitWords(c.setting, v);
    case 'voice':
      return typeof v === 'string' && v.trim() !== '' ? v : 'Nothing written';
    default:
      return typeof v === 'string' ? v : JSON.stringify(v);
  }
}

/** The three dials, as the differing ones only: "Brief: Thorough → Brief". */
function dialLines(signed: unknown, live: unknown): { signed: string; live: string } {
  const s = (signed ?? {}) as Record<string, number | undefined>;
  const l = (live ?? {}) as Record<string, number | undefined>;
  const from: string[] = [];
  const to: string[] = [];
  for (const d of DIALS) {
    if (s[d.key] === l[d.key]) continue;
    from.push(`${d.label}: ${s[d.key] === undefined ? 'not set' : dialWord(d, s[d.key])}`);
    to.push(`${d.label}: ${l[d.key] === undefined ? 'not set' : dialWord(d, l[d.key])}`);
  }
  return { signed: from.join(' · '), live: to.join(' · ') };
}

/** Names a database or space id; null when it cannot be named (deleted, or one the reader may not open). */
export type NameOf = (setting: 'databases' | 'spaces', id: string) => string | null;

export const UNNAMED_TARGET: Record<'databases' | 'spaces', string> = { databases: 'a database you cannot open', spaces: 'a space you cannot open' };

/** The words for one list entry. A database or space is its name, never its id (ids are what the API stores, not what a person reads). */
export function entryWord(setting: string, entry: string, nameOf?: NameOf): string {
  if (setting === 'ask_first') return ASK_FIRST_WORDS[entry] ?? entry;
  if ((setting === 'databases' || setting === 'spaces') && nameOf) return nameOf(setting, entry) ?? UNNAMED_TARGET[setting];
  return entry;
}

function asList(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String(x)) : [];
}

type RawChange = ContractChange & { changed_by?: { id?: string; kind?: 'member' | 'agent' | 'automation'; name?: string | null } | null; changed_at?: string | null };

function byOf(c: RawChange): ChangeRow['by'] {
  const name = c.changed_by?.name ?? null;
  const at = c.changed_at ?? null;
  const kind = c.changed_by?.kind ?? null;
  // An agent or an automation made the change when the API says so; never worded as a person.
  return name || at || kind ? { name, at, kind } : null;
}

/** Settings whose value is a scalar or an object even when it is an array: rich text, never a list of entries. */
const NOT_LISTS: ReadonlySet<string> = new Set(['goal', 'instructions', 'voice', 'traits', 'level', 'monthly_token_budget', 'monthly_run_cap']);

function rowFor(c: RawChange, part: ChangePart, nameOf?: NameOf): ChangeRow {
  // By the setting, never the value's shape: goal and instructions are rich text, which is an array too (it showed "[object Object]").
  const isList = !NOT_LISTS.has(c.setting) && Array.isArray(c.live) && Array.isArray(c.signed);
  const key = `${c.section}.${c.setting}:${part}`;
  let scalar: ChangeRow['scalar'] = null;
  let kept: string[] = [];
  let added: string[] = [];
  let removed: string[] = [];
  if (isList) {
    const add = (c.added ?? []).map((x) => entryWord(c.setting, x, nameOf));
    const rem = (c.removed ?? []).map((x) => entryWord(c.setting, x, nameOf));
    const live = asList(c.live).map((x) => entryWord(c.setting, x, nameOf));
    // Waiting rows show the list as the live settings have it. A tightening is in force whole (what stays, what it added, what it
    // removed); the in-force half of a MIXED change is only what was removed, since its added half is the waiting row.
    const whole = part === 'waits' || c.kind === 'tightens';
    kept = whole ? live.filter((x) => !add.includes(x)) : [];
    added = whole ? add : [];
    // A removal is struck wherever it sits: in force for a tightening, and ALSO in a waiting row when the change as a whole waits
    // (a change that gives more while taking something away). Only a MIXED change splits it: its removal is the in-force row's.
    removed = part === 'force' || c.kind !== 'mixed' ? rem : [];
  } else if (c.setting === 'traits') {
    scalar = dialLines(c.signed, c.live);
  } else {
    scalar = { signed: scalarWords(c, c.signed), live: scalarWords(c, c.live) };
  }
  const fingerprint = JSON.stringify([key, c.signed, c.live, c.added ?? null, c.removed ?? null]);
  return { key, part, label: c.label, scalar, kept, added, removed, by: byOf(c), fingerprint };
}

/** Group every change by what it does. A mixed change becomes a row in each group. */
export function groupChanges(changes: readonly ContractChange[], nameOf?: NameOf): { waits: ChangeRow[]; force: ChangeRow[] } {
  const waits: ChangeRow[] = [];
  const force: ChangeRow[] = [];
  for (const c of changes) {
    if (c.kind === 'tightens') force.push(rowFor(c, 'force', nameOf));
    else if (c.kind === 'mixed') {
      waits.push(rowFor(c, 'waits', nameOf));
      force.push(rowFor(c, 'force', nameOf));
    } else waits.push(rowFor(c, 'waits', nameOf));
  }
  return { waits, force };
}

/** Rows whose fingerprint was not in what the person saw before: the "New since you opened this" tag after a re-read. */
export function newSince(rows: readonly ChangeRow[], seen: ReadonlySet<string>): Set<string> {
  return new Set(rows.filter((r) => !seen.has(r.fingerprint)).map((r) => r.key));
}

/** The version a person would create by signing: the next number, or 1. */
export function nextVersion(c: Pick<ContractRead, 'current'>): number {
  return (c.current?.version ?? 0) + 1;
}

/** Why Sign is disabled, in words, or null when it may be pressed. Never hides the button: it shows it disabled with this beside it. */
export function signBlocker(c: Pick<ContractRead, 'can_sign' | 'signable' | 'current'>, agentName: string, managerName: string | null): string | null {
  if (!c.can_sign) return `Only ${managerName ?? 'the person who manages this agent'}, who manages ${agentName}, or a workspace admin can sign.`;
  if (!c.signable) return c.current ? `${agentName}’s settings already match version ${c.current.version}. Nothing to sign.` : 'There is nothing to sign yet.';
  return null;
}

export type SignFailure = 'draft_changed' | 'nothing_to_sign' | 'forbidden' | 'other';

/** What a refused sign request means. The API's two 409s are told apart by their `code`; a 403 is a person who may not sign. */
export function classifySignFailure(status: number | undefined, code: string | undefined): SignFailure {
  if (status === 409 && code === 'draft_changed') return 'draft_changed';
  if (status === 409 && code === 'nothing_to_sign') return 'nothing_to_sign';
  if (status === 403) return 'forbidden';
  return 'other';
}

export const SIGN_FAILURE_WORDS: Record<SignFailure, string> = {
  draft_changed: 'Nothing was signed. Something changed while you were reading.',
  nothing_to_sign: 'Nothing to sign.',
  forbidden: 'Only the person who manages this agent, or a workspace admin, can sign.',
  other: 'Could not sign. Try again.',
};

/** The line under the title: which version is in force and who signed it, or that nobody has. */
export function contractSubtitle(c: Pick<ContractRead, 'state' | 'current'>, signedBy: string | null, signedOn: string | null): string {
  if (!c.current) return 'No contract signed yet.';
  const who = signedBy ? ` Signed by ${signedBy}${signedOn ? ` · ${signedOn}` : ''}.` : '';
  return `Version ${c.current.version} is in force.${who}`;
}

const SETTING_LABELS: Record<string, string> = {
  goal: 'Goal',
  instructions: 'Instructions',
  level: 'Access level',
  databases: 'Works in',
  spaces: 'Spaces',
  monthly_token_budget: 'Monthly tokens',
  monthly_run_cap: 'Monthly runs',
  ask_first: 'Asks you first',
  traits: 'Dials',
  voice: 'Voice',
  always: 'Always',
  never: 'Never',
};

/** A setting's own name as the page words it (the API's `label` is only on a live change; a past version carries just the name). */
export function settingLabel(setting: string): string {
  return SETTING_LABELS[setting] ?? setting;
}
