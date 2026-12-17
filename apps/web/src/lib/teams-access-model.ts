import type { GrantRole } from '@/lib/access-model';
import { GRANT_ROLE_ORDER } from '@/lib/access-model';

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
export type AccessSource = 'role' | 'team' | 'exception' | 'everyone' | 'database' | 'follows';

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

/** The mock's words (Dara, ticket #1426): the same five grant levels as `ROLE_WORDS`, phrased "Can …". `null` is no access. */
export const LEVEL_WORDS: Record<GrantRole, string> = {
  viewer: 'Can view',
  commenter: 'Can comment',
  contributor: 'Can add',
  editor: 'Can edit',
  creator: 'Full',
};
export const levelWord = (level: GrantRole | null): string => (level ? LEVEL_WORDS[level] : 'No access');

/** The small label beside a level. `team` carries the team's name: "via Studio". */
export function sourceWord(row: Pick<AccessRow, 'source' | 'viaTeam'>): string | null {
  if (row.source === 'team') return row.viaTeam ? `via ${row.viaTeam}` : 'via Team';
  if (row.source === 'exception') return 'Exception';
  if (row.source === 'everyone') return 'Everyone';
  if (row.source === 'database') return 'Database';
  if (row.source === 'follows') return 'Same as space';
  if (row.source === 'role') return 'Role';
  return null;
}

export const rowKey = (kind: AccessRow['kind'], id: string) => `${kind}:${id}`;

/** What the admin has changed but not saved: row key → the level they chose (`null` = remove the exception / no access). */
export type DraftLevel = GrantRole | null | 'same';
export type AccessDraft = ReadonlyMap<string, DraftLevel>;

export interface AccessChange {
  kind: AccessRow['kind'];
  id: string;
  /** `null` is an explicit "no access". `'same'` removes the row's own entry so a database follows its space again. */
  level: DraftLevel;
}

/** The level a row shows while editing: the draft when there is one, else what the server said. */
export function shownLevel(row: AccessRow, draft: AccessDraft, rows: readonly AccessRow[] = []): GrantRole | null {
  if (!draft.has(row.key)) return row.level;
  const d = draft.get(row.key);
  if (d === 'same') {
    const parent = rows.find((r) => r.kind === 'space' && r.id === row.spaceId);
    return parent ? shownLevel(parent, draft, rows) : row.level;
  }
  return d ?? null;
}

/** A change that only restates the saved level is not a change: one Save must send nothing for an untouched row. */
export function pendingChanges(rows: readonly AccessRow[], draft: AccessDraft): AccessChange[] {
  const out: AccessChange[] = [];
  for (const row of rows) {
    if (row.locked || !draft.has(row.key)) continue;
    const next = draft.get(row.key) ?? null;
    // Restating the saved state is not a change: "same as space" on a row that already follows its space, or its own level again.
    if (next === 'same' ? row.source === 'follows' || row.kind === 'space' : next === row.level && row.source !== 'follows') continue;
    out.push({ kind: row.kind, id: row.id, level: next });
  }
  return out;
}

/** Set one row's level in the draft; picking the saved level again drops the edit instead of recording a no-op. */
export function setDraftLevel(draft: AccessDraft, rows: readonly AccessRow[], key: string, level: DraftLevel): AccessDraft {
  const next = new Map(draft);
  const row = rows.find((r) => r.key === key);
  if (!row || row.locked) return draft;
  if (level === 'same' ? row.source === 'follows' : level === row.level && row.source !== 'follows') next.delete(key);
  else next.set(key, level);
  return next;
}

/** "Copy access from…": the draft that makes every editable row show the source's level. Rows the source does not reach go to no access. */
export function copyAccessFrom(rows: readonly AccessRow[], from: readonly AccessRow[]): AccessDraft {
  const wanted = new Map(from.map((r) => [r.key, r.level] as const));
  const draft = new Map<string, DraftLevel>();
  for (const row of rows) {
    if (row.locked) continue;
    const level = wanted.get(row.key) ?? null;
    if (level !== row.level) draft.set(row.key, level);
  }
  return draft;
}

/** The rows in display order: each space, then its databases under it, in the order the server listed them (the mock draws the
 *  sidebar's order, not alphabetical; a screen must not re-sort it). */
export function nestRows(rows: readonly AccessRow[]): { space: AccessRow; databases: AccessRow[] }[] {
  return rows
    .filter((r) => r.kind === 'space')
    .map((space) => ({ space, databases: rows.filter((r) => r.kind === 'database' && r.spaceId === space.id) }));
}

/**
 * Which columns the Access matrix draws. People rows are ALWAYS fetched for every exception person (the Teams view shows them
 * after the teams, in orange), so the People view can never index a query that was not made (ticket #1427: an inverted
 * condition once fetched none and the People tab crashed).
 */
export function matrixColumns<C>(mode: 'teams' | 'people', teamCols: C[], personCols: C[]): C[] {
  return mode === 'people' ? personCols : [...teamCols, ...personCols];
}

/**
 * Ticket #1456 — the level "Add person" starts a person's exception at. An exception wins over their teams in BOTH directions (ADR-0019),
 * so starting it at a fixed "Can view" silently LOWERED anyone whose team gives more. It starts at what their teams already give on this
 * space (the highest, like the server's own pick), so adding someone changes nothing until the admin moves the level; no team access = view.
 */
export function addPersonLevel(teamLevels: ReadonlyArray<GrantRole | null>): GrantRole {
  const held = teamLevels.filter((l): l is GrantRole => l !== null);
  return held.length === 0 ? 'viewer' : held.reduce((a, b) => (GRANT_ROLE_ORDER.indexOf(b) > GRANT_ROLE_ORDER.indexOf(a) ? b : a));
}

/**
 * Ticket #1461 — how many spaces and databases a team is shared on by ITS OWN grants, for the Delete confirm. The same rows the save
 * body is built from: an open space ("everyone") and a database that merely follows its space are not the team's grants, and deleting
 * the team removes none of them.
 */
export const teamGrantCount = (rows: readonly AccessRow[]): number => rows.filter((r) => r.level !== null && !r.locked && r.source !== 'follows' && r.source !== 'everyone').length;

/** Ticket #1461 — the name a team may be given, as the server states it (`teamNameSchema`: trimmed, 1 to 80). `null` = fine. */
export const TEAM_NAME_MAX = 80;
export function teamNameProblem(raw: string, others: readonly string[]): string | null {
  const name = raw.trim();
  if (!name) return 'Give the team a name.';
  if (name.length > TEAM_NAME_MAX) return `A team name is at most ${TEAM_NAME_MAX} characters.`;
  // The server holds the real rule (case-insensitive per workspace); this only saves the round trip for the obvious one.
  if (others.some((o) => o.trim().toLowerCase() === name.toLowerCase())) return 'A team with that name already exists.';
  return null;
}
