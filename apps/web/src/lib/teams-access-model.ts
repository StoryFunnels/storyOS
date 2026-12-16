import type { GrantRole } from '@/lib/access-model';

/**
 * Ticket #1427 — the draft model behind the Teams access screens (person page, team page, matrix).
 *
 * The SERVER decides what a person effectively gets and where it comes from (ticket #1425's effective-access endpoint):
 * this file never recomputes that. It holds only what the screens must own themselves: the rows as the server last said
 * them, the admin's unsaved edits on top, and the minimal set of changes one Save sends. Levels reuse the existing grant
 * ladder (`GrantRole`, `ROLE_WORDS`); a screen that needs a label asks `access-model`, it does not re-case it here.
 *
 * Unconfigured is not invalid: a row with no level (`level: null`) is "no access here", and it is a legitimate saved state.
 */

/** Where a row's level comes from, as the server reports it (ticket #1425 AC "source of each level"). */
export type AccessSource = 'role' | 'team' | 'exception';

export interface AccessRow {
  /** `space:<id>` or `database:<id>`; a database row nests under its space row. */
  key: string;
  kind: 'space' | 'database';
  id: string;
  name: string;
  spaceId: string;
  level: GrantRole | null;
  source: AccessSource | null;
  /** The team that gives the level, when `source` is `team`. */
  viaTeam?: string;
  /** A row the viewer cannot change here: the level comes from the person's workspace role (an admin), not a grant. */
  locked: boolean;
}

export const rowKey = (kind: AccessRow['kind'], id: string) => `${kind}:${id}`;

/** What the admin has changed but not saved: row key → the level they chose (`null` = remove the exception / no access). */
export type AccessDraft = ReadonlyMap<string, GrantRole | null>;

export interface AccessChange {
  kind: AccessRow['kind'];
  id: string;
  /** `null` removes the personal exception on this row. */
  level: GrantRole | null;
}

/** The level a row shows while editing: the draft when there is one, else what the server said. */
export function shownLevel(row: AccessRow, draft: AccessDraft): GrantRole | null {
  return draft.has(row.key) ? (draft.get(row.key) ?? null) : row.level;
}

/** A change that only restates the saved level is not a change: one Save must send nothing for an untouched row. */
export function pendingChanges(rows: readonly AccessRow[], draft: AccessDraft): AccessChange[] {
  const out: AccessChange[] = [];
  for (const row of rows) {
    if (row.locked || !draft.has(row.key)) continue;
    const next = draft.get(row.key) ?? null;
    if (next === row.level) continue;
    out.push({ kind: row.kind, id: row.id, level: next });
  }
  return out;
}

/** Set one row's level in the draft; picking the saved level again drops the edit instead of recording a no-op. */
export function setDraftLevel(draft: AccessDraft, rows: readonly AccessRow[], key: string, level: GrantRole | null): AccessDraft {
  const next = new Map(draft);
  const row = rows.find((r) => r.key === key);
  if (!row || row.locked) return draft;
  if (level === row.level) next.delete(key);
  else next.set(key, level);
  return next;
}

/** "Copy access from…": the draft that makes every editable row show the source's level. Rows the source does not reach go to no access. */
export function copyAccessFrom(rows: readonly AccessRow[], from: readonly AccessRow[]): AccessDraft {
  const wanted = new Map(from.map((r) => [r.key, r.level] as const));
  const draft = new Map<string, GrantRole | null>();
  for (const row of rows) {
    if (row.locked) continue;
    const level = wanted.get(row.key) ?? null;
    if (level !== row.level) draft.set(row.key, level);
  }
  return draft;
}

/** The rows in display order: each space, then its databases under it. Order within a level is by name. */
export function nestRows(rows: readonly AccessRow[]): { space: AccessRow; databases: AccessRow[] }[] {
  const byName = (a: AccessRow, b: AccessRow) => a.name.localeCompare(b.name);
  return rows
    .filter((r) => r.kind === 'space')
    .sort(byName)
    .map((space) => ({ space, databases: rows.filter((r) => r.kind === 'database' && r.spaceId === space.id).sort(byName) }));
}
