import { jsonEqual } from '@storyos/schemas/block-diff';
import type { ContractChange } from '@storyos/schemas';
import { BUDGET_RUN_FIELD, BUDGET_TOKEN_FIELD } from '../runners/agent-budget';

/**
 * Ticket #1543 - WHO made each change in GET /contract, and WHEN. Pure rules (no database, no clock), so every rule is a table in a test.
 *
 * WHAT A "CHANGE" IS, and so what "who" can honestly mean: `changes` is not read from history. It is a DIFF of two states, the last
 * signed snapshot and the agent's settings now (diffSnapshots). Nobody "made" a diff. What can be said truthfully is the author of the
 * LATEST EDIT to the field the setting is read from: the newest `record_field_changes` row of the agent's record for that field,
 * which carries the actor, the source (human / agent / automation / mcp, ticket #390) and the time.
 *
 * That answer is only given when the history proves it. It is `null` (both `changed_by` and `changed_at`, never one without the other)
 * unless ALL of these hold, because each one is a way for the newest row to be about something other than the difference on screen:
 *   1. the setting is read from one field of the agent's record (the personality is not: it is a row of its own that keeps no history of
 *      what was edited, only the last save of any part of it, so any name given for it would be a guess);
 *   2. a row exists (history is pruned by plan, and a setting changed by a path that records nothing has no row);
 *   3. the row is NEWER than the signature the change is measured against (a difference that appeared without an edit, e.g. a renamed
 *      option, must not be given to whoever last touched the field months before the signature);
 *   4. the row's new value IS the value the field holds now (a row the live value has moved past, by an edit nothing recorded, says nothing);
 *   5. the source is one this can name: an `import` is neither a person's edit nor a process's.
 */

/** The field each setting is read from, by api_name. Anything not listed (every personality setting) is unknown. */
export const SETTING_FIELD: Readonly<Record<string, string>> = {
  'role.goal': 'goal',
  'role.instructions': 'instructions',
  'access.level': 'scopes',
  'access.databases': 'target_databases',
  'access.spaces': 'target_spaces',
  [`budget.${BUDGET_TOKEN_FIELD}`]: BUDGET_TOKEN_FIELD,
  [`budget.${BUDGET_RUN_FIELD}`]: BUDGET_RUN_FIELD,
  'approvals.ask_first': 'approval_policy',
};

/** The api_names of every field a contract setting is read from. */
export const SETTING_FIELD_NAMES: readonly string[] = [...new Set(Object.values(SETTING_FIELD))];

/** The newest history row of one field, and the value the field holds now. */
export interface FieldEvidence {
  latest: {
    source: string;
    actorUserId: string | null;
    agentId: string | null;
    agentName: string | null;
    createdAt: Date;
    newValue: unknown;
  } | null;
  /** The field's stored value on the agent's record now (undefined = unset). */
  current: unknown;
}

export type Attributed =
  | { kind: 'agent'; id: string | null; name: string | null; source: 'agent'; at: Date }
  | { kind: 'automation'; id: null; name: null; source: 'automation'; at: Date }
  | { kind: 'member'; userId: string; source: 'human' | 'mcp'; at: Date };

/** `undefined` and `null` are the same "unset" (record-diff.ts writes both as null). */
const norm = (v: unknown): unknown => (v === undefined ? null : v);

/**
 * Who made this change, or null when the history cannot say (see the five conditions above). A member is returned as an id: whether
 * the CALLER may be told who that is, and whether that person still exists, is decided by the service (it needs the Members database).
 */
export function attributeChange(change: Pick<ContractChange, 'section' | 'setting'>, evidence: ReadonlyMap<string, FieldEvidence>, signedAt: Date): Attributed | null {
  const field = SETTING_FIELD[`${change.section}.${change.setting}`];
  if (!field) return null;
  const e = evidence.get(field);
  const row = e?.latest;
  if (!e || !row) return null;
  if (!(row.createdAt.getTime() > signedAt.getTime())) return null;
  if (!jsonEqual(norm(row.newValue), norm(e.current))) return null;
  switch (row.source) {
    case 'agent':
      return { kind: 'agent', id: row.agentId, name: row.agentName, source: 'agent', at: row.createdAt };
    case 'automation':
      return { kind: 'automation', id: null, name: null, source: 'automation', at: row.createdAt };
    case 'human':
    case 'mcp':
      return row.actorUserId ? { kind: 'member', userId: row.actorUserId, source: row.source, at: row.createdAt } : null;
    default:
      return null;
  }
}
