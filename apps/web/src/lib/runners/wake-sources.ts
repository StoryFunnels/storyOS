import type { AgentWakeSource, AgentWakeSourcesResponse } from '@storyos/schemas';
import { databaseNoun } from '@/lib/records';
import { WEEKDAY_CHOICES } from './wake-rules';

/**
 * Ticket #1289 — the agent page's "Wakes when" row, as pure words, from ONE call: `GET /workspaces/{ws}/agents/{agent}/wake-sources`.
 * The answer lists every source that can start the agent (its triggers, automation rules and buttons that run it, then the built-in
 * ways), so this file never claims "nothing else wakes it" from a partial read. Rules each test pins:
 *  - An Off source is listed and marked Off, never left out.
 *  - A reference the API returns with a null name is DELETED (or sits in a system database): it reads as a deleted field/option, an id
 *    is never shown. A system database is named, never described (the API sends no field or option names for one).
 *  - A rule the reader may not open (id, name, enabled, trigger all null) reads the API's own label, "A rule in <database>".
 *  - Sources on databases the caller cannot open are only counted (`withheld_count`).
 */

export type WakeSourceState = 'on' | 'off' | 'unknown';

export interface WakeSourceLine {
  key: string;
  /** What wakes the agent, in words. */
  text: string;
  /** `unknown` = a rule the reader may not open: neither On nor Off is claimed. A button has no switch: it is always on. */
  state: WakeSourceState;
  /** A human-gated trigger never starts a run by itself: a person starts each one. */
  gated: boolean;
  /** The source's database, when it still exists (the link target). */
  databaseId: string | null;
}

export interface BuiltInWake {
  reason: string;
  title: string;
  description: string;
}

export interface WakeSourcesView {
  lines: WakeSourceLine[];
  builtIns: BuiltInWake[];
  /** Configured sources on databases the caller cannot open. */
  withheld: number;
}

type Db = Extract<AgentWakeSource, { kind: 'button' }>['database'];

const article = (noun: string): string => (/^[aeiou]/i.test(noun) ? 'An' : 'A');
const DELETED_DB = 'a deleted database';
const DELETED_FIELD = 'a deleted field';
const DELETED_OPTION = 'a deleted option';

/** The database in words: its name, or that it is gone. Never an id. */
export function dbName(db: Db): string {
  if (!db.exists) return DELETED_DB;
  return db.name?.trim() || 'a database';
}

/** The link target: only a database that still exists. */
const linkId = (db: Db): string | null => (db.exists ? db.id : null);

const hhmm = (s: string | undefined): string => (s ? ` at ${s}` : '');
const dayName = (n: number | undefined): string => WEEKDAY_CHOICES.find((d) => d.value === n)?.label ?? 'Monday';

/** "Every 15 minutes" / "Every day at 09:00" / "Every Monday at 09:00" / "Every Monday, Friday at 09:00", from the cadence as stored. */
export function scheduleWords(s: { every: 'minutes' | 'hour' | 'day' | 'week'; minutes?: number; at?: string; weekday?: number; weekdays?: number[]; between?: { from: string; to: string }; timezone?: string }): string {
  let base: string;
  if (s.every === 'minutes') base = s.minutes && s.minutes > 0 ? `Every ${s.minutes} minutes` : 'Every few minutes';
  else if (s.every === 'hour') base = 'Every hour';
  else if (s.every === 'day') base = `Every day${hhmm(s.at)}`;
  else base = `Every ${s.weekdays?.length ? s.weekdays.map((d) => dayName(d)).join(', ') : dayName(s.weekday)}${hhmm(s.at)}`;
  // A cadence that carries weekdays on a day/hour/minutes schedule narrows it to those days.
  if (s.every !== 'week' && s.weekdays?.length) base += ` on ${s.weekdays.map((d) => dayName(d)).join(', ')}`;
  if (s.between) base += `, between ${s.between.from} and ${s.between.to}`;
  if (s.timezone) base += ` (${s.timezone})`;
  return base;
}

type Source<K extends AgentWakeSource['kind']> = Extract<AgentWakeSource, { kind: K }>;

/** "A client’s Status becomes Onboarding", "A client is assigned to it". A deleted field or option says so; a system database is only named. */
export function agentTriggerText(s: Source<'agent_trigger'>): string {
  if (!s.database.exists) return 'A trigger on a deleted database';
  if (s.database.is_system) return `A trigger on ${dbName(s.database)}`;
  const noun = databaseNoun(s.database.name);
  const A = article(noun);
  const filter = s.condition == null ? '' : ', when the record matches its filter';
  if (s.binding === 'relation') return `${A} ${noun} is assigned to it${s.relation_field?.name ? '' : ` (${DELETED_FIELD})`}${filter}`;
  const field = s.state_field?.name ?? null;
  const option = s.state_option?.name ?? null;
  if (!field) return `${A} ${noun} enters a state on ${DELETED_FIELD}${filter}`;
  return `${A} ${noun}’s ${field} becomes ${option ?? DELETED_OPTION}${filter}`;
}

/** What the rule's trigger says, in words; null when the reader may not open the rule. */
export function automationTriggerText(s: Source<'automation'>): string | null {
  const t = s.trigger;
  if (!t) return null;
  if (t.type === 'schedule') return t.schedule ? scheduleWords(t.schedule) : 'On a schedule';
  if (t.type === 'webhook_received') return 'A webhook is received';
  if (!s.database.exists) return `A change in ${DELETED_DB}`;
  if (s.database.is_system) return `A change in ${dbName(s.database)}`;
  const noun = databaseNoun(s.database.name);
  const A = article(noun);
  if (t.type === 'record_created') return `A new ${noun} is added`;
  if (t.type === 'record_updated') return t.field ? `${A} ${noun}’s ${t.field.name ?? DELETED_FIELD} changes` : `${A} ${noun} changes`;
  const rel = t.relation_field ? (t.relation_field.name ?? DELETED_FIELD) : 'a relation';
  const what = t.direction === 'link' ? 'is linked' : t.direction === 'unlink' ? 'is unlinked' : 'is linked or unlinked';
  return `${A} ${noun}’s ${rel} ${what}`;
}

/** The rule in words. A withheld rule reads the API's label ("A rule in <database>"), with a fallback so it is never blank and never an id. */
export function automationText(s: Source<'automation'>): string {
  if (s.name === null) return s.label.trim() || `A rule in ${dbName(s.database)}`;
  const when = automationTriggerText(s);
  return when ? `${when} · rule “${s.name}”` : `Rule “${s.name}”`;
}

/** "Pressing “Send to client” on Clients". A button with no readable name says "a button". */
export function buttonText(s: Source<'button'>): string {
  const label = s.name?.trim() ? `“${s.name.trim()}”` : 'a button';
  return `Pressing ${label} on ${dbName(s.database)}`;
}

/** The chip(s) after a line: On / Off from the source's switch (Off beats gated: an Off source starts nothing), then the gate. */
export function wakeSourceChips(line: Pick<WakeSourceLine, 'state' | 'gated'>): string[] {
  if (line.state === 'off') return ['Off'];
  const out: string[] = [];
  if (line.state === 'on') out.push('On');
  if (line.gated) out.push('Starts only when you do');
  return out;
}

export function wakeSourcesView(res: AgentWakeSourcesResponse): WakeSourcesView {
  const lines: WakeSourceLine[] = [];
  const builtIns: BuiltInWake[] = [];
  for (const s of res.sources) {
    if (s.kind === 'built_in') {
      builtIns.push({ reason: s.reason, title: s.title, description: s.description });
    } else if (s.kind === 'agent_trigger') {
      lines.push({ key: `t-${s.id}`, text: agentTriggerText(s), state: s.enabled ? 'on' : 'off', gated: s.human_gate, databaseId: linkId(s.database) });
    } else if (s.kind === 'automation') {
      const state: WakeSourceState = s.enabled === null ? 'unknown' : s.enabled ? 'on' : 'off';
      lines.push({ key: `a-${s.id ?? `${s.database.id}-${lines.length}`}`, text: automationText(s), state, gated: false, databaseId: linkId(s.database) });
    } else {
      lines.push({ key: `b-${s.id}`, text: buttonText(s), state: 'on', gated: false, databaseId: linkId(s.database) });
    }
  }
  return { lines, builtIns, withheld: res.withheld_count > 0 ? res.withheld_count : 0 };
}

/** "3 more on databases you can’t open": counted, never named. */
export function withheldSourcesLine(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? '1 more on a database you can’t open' : `${n} more on databases you can’t open`;
}

/** What a person reads when nothing was set up for the agent: true, because the call lists every configured source. */
export const NO_SOURCES_LINE = 'Nothing set up for it yet.';

export const WAKE_SOURCES_FAILED = 'Couldn’t load what wakes this agent';

/**
 * Who may read the call: an admin, or the agent's manager (its owner). Anyone else gets a 404 (a guest 403), so the row is HIDDEN for
 * them and the request is never made: never a claim of "nothing configured".
 */
export function canReadWakeSources(input: { role: string | undefined; isManager: boolean }): boolean {
  return input.role === 'admin' || (input.isManager && input.role !== 'guest' && input.role !== undefined);
}
