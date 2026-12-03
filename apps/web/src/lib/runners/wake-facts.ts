import { isAgentWorkable } from './works-in';

/**
 * Ticket #1289 — the agent page's "Works in" fact, as pure words. Nothing here fetches: the page hands in the
 * `agents/{agent}/scope` answer and the workspace's database list. ("Wakes when" lives in `wake-sources.ts`: it is one call.)
 */

// ---------- Works in ----------

/** The part of `GET /workspaces/{ws}/agents/{agent}/scope` this file reads (the SDK types its response as empty). */
export interface AgentScopeDto {
  enforced?: boolean;
  spaces?: ReadonlyArray<{ id: string; name: string }>;
  databases?: ReadonlyArray<{ id: string; name: string; space_id: string; via?: 'database' | 'space' }>;
  unresolved?: readonly string[];
  withheld_count?: number;
}

export interface WorksInSpace {
  id: string;
  name: string;
  /** The databases the server resolved in it, now. A database added to the space later is included on the next read. */
  databases: string[];
}

export interface WorksInFact {
  spaces: WorksInSpace[];
  /** Databases named directly (not inside a targeted space), as `{id, name}` so each can link. */
  databases: Array<{ id: string; name: string }>;
  /** Entries that matched nothing (deleted, or a personal space). Counted, never named: they hold raw ids. */
  unresolved: number;
  /** Candidates the manager's own access removed. */
  withheld: number;
}

/**
 * `workspaceDatabases` is the workspace's own database list (it carries `isSystem`; the scope DTO does not).
 *
 * Whole-space agents must never reach system databases (Members, Agents, Runs, Triggers). The server still returns them in the
 * resolved scope today, so this FILTERS them out of what the page lists, with the SAME predicate the hire picker uses
 * (`isAgentWorkable`), which keeps the page and the picker showing the same count. That is a display patch, not the fix: the real fix
 * is server-side (ticket #1296, the scope resolver must not return them). It also applies to an explicit scope target that points
 * at a system database: it is not listed either, because the picker would not have offered it and the agent must not reach it.
 * A database id missing from the list cannot be proven system, so it stays (never guess).
 */
export function worksInFact(scope: AgentScopeDto, workspaceDatabases: ReadonlyArray<{ id: string; isSystem?: boolean }>): WorksInFact {
  const spaces = scope.spaces ?? [];
  const byId = new Map(workspaceDatabases.map((d) => [d.id, d]));
  const dbs = (scope.databases ?? []).filter((d) => {
    const known = byId.get(d.id);
    return known ? isAgentWorkable(known) : true;
  });
  const inSpace = new Set(spaces.map((s) => s.id));
  return {
    spaces: spaces.map((s) => ({ id: s.id, name: s.name, databases: dbs.filter((d) => d.space_id === s.id).map((d) => d.name) })),
    databases: dbs.filter((d) => !inSpace.has(d.space_id)).map((d) => ({ id: d.id, name: d.name })),
    unresolved: scope.unresolved?.length ?? 0,
    withheld: typeof scope.withheld_count === 'number' && scope.withheld_count > 0 ? scope.withheld_count : 0,
  };
}

export function isEmptyWorksIn(f: WorksInFact): boolean {
  return f.spaces.length === 0 && f.databases.length === 0 && f.unresolved === 0 && f.withheld === 0;
}

/** "4 databases now: Clients, Contacts. Databases added to Client Work later are included." (the prototype's sentence). */
export function spaceNote(s: WorksInSpace): string {
  const n = s.databases.length;
  const now = n === 0 ? 'No databases in it yet' : `${n} ${n === 1 ? 'database' : 'databases'} now: ${s.databases.join(', ')}`;
  return `${now}. Databases added to ${s.name} later are included.`;
}

export function unresolvedLine(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? '1 target no longer exists or is private.' : `${n} targets no longer exist or are private.`;
}

export function withheldLine(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? '1 more is not open to its manager, so it cannot reach it.' : `${n} more are not open to its manager, so it cannot reach them.`;
}

/** Only a workspace admin may read either fact: the agents controller is admin-only. A member who manages the agent never sees the rows. */
export function canReadWakeFacts(role: string | undefined): boolean {
  return role === 'admin';
}
