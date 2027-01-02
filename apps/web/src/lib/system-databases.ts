/**
 * #1058 — the Agentic OS system databases, as the sidebar and the database page name them.
 *
 * The STORED names are load-bearing (the API provisions and finds them by name, `agents.service.ts` and
 * `common/system-databases.ts`), so they are never renamed. The words a person sees come from this one map, keyed by the
 * stored name. A system database is one the API marked `is_system`: a person's own database called "Runs" is not one,
 * and is neither hidden nor relabelled.
 *
 * "Runs" alone is never shown: it collides with the "Automation runs" page, which is a different thing (rule runs).
 * Members is also `is_system` and is deliberately not here (ADR-0017): it keeps its name, and nothing here renames it. Ticket
 * #1273 item 6 only takes its ROW out of the sidebar tree (`isMembersDatabase`), because Members is managed in Settings.
 */
export type AgentSystemKey = 'agents' | 'runs' | 'agent triggers';

export const AGENT_SYSTEM_LABELS: Record<AgentSystemKey, string> = {
  agents: 'Agents',
  runs: 'Agent runs',
  'agent triggers': 'Triggers',
};

interface DatabaseLike {
  name: string;
  isSystem?: boolean;
}

/** Which Agentic OS system database this is, or null for anything else. Needs the `is_system` flag, never the name alone. */
export function agentSystemKey(db: DatabaseLike | null | undefined): AgentSystemKey | null {
  if (!db?.isSystem) return null;
  const key = db.name.trim().toLowerCase();
  return key in AGENT_SYSTEM_LABELS ? (key as AgentSystemKey) : null;
}

/** The name to show for a database: the label for an Agentic OS system database, its own name otherwise. */
export function databaseDisplayName(db: DatabaseLike | null | undefined): string {
  if (!db) return '';
  const key = agentSystemKey(db);
  return key ? AGENT_SYSTEM_LABELS[key] : db.name;
}

/** The three system databases among `dbs`, by key (absent when the workspace has not set agents up). */
export function agentSystemDatabases<T extends DatabaseLike>(dbs: readonly T[]): Partial<Record<AgentSystemKey, T>> {
  const out: Partial<Record<AgentSystemKey, T>> = {};
  for (const d of dbs) {
    const key = agentSystemKey(d);
    if (key && !out[key]) out[key] = d;
  }
  return out;
}

/**
 * Should this space be left out of the Spaces list? Only when it holds Agentic OS system databases and NOTHING else the
 * person could use: no database of their own, no document, folder or space view. A space someone put their own things in
 * stays, showing only those things. Nothing is deleted or moved either way.
 *
 * `extras` is undefined while the space's documents, folders and views are still loading. A candidate space stays hidden
 * until they say otherwise, so the common case (a system-only space) never flashes into the list and out again.
 */
export function isSystemOnlySpace(
  databases: readonly DatabaseLike[],
  extras: { documents: number; folders: number; views: number } | undefined,
): boolean {
  if (databases.length === 0) return false;
  if (!databases.every((d) => agentSystemKey(d) !== null)) return false;
  if (extras === undefined) return true;
  return extras.documents + extras.folders + extras.views === 0;
}

/**
 * The workspace people database (ADR-0017). Needs the `is_system` flag AND the stored name: the flag cannot be set over HTTP,
 * so a person's own database that merely happens to be called "Members" is never matched (#317/#318). Used only to leave its
 * row out of the sidebar tree; the database, its URL, its records and the MCP refs are untouched.
 */
export function isMembersDatabase(db: DatabaseLike | null | undefined): boolean {
  return Boolean(db?.isSystem) && db!.name.trim().toLowerCase() === 'members';
}

/**
 * Ticket #1421 — a system database no person writes, its links included: today Time off, the projection of the team calendar.
 * MIRRORS the server's `READ_ONLY_SYSTEM_KEYS` (apps/api/src/common/system-databases.ts), which refuses the write whatever this
 * says; this only keeps the UI from offering a button that can only fail. Keyed on the system key the API sends with every database
 * (the row is spread), never the name, so a person's own database called "Time off" stays an ordinary one.
 */
const READ_ONLY_SYSTEM_KEYS = new Set(['time_off']);

export function isReadOnlySystemDatabase(db: (DatabaseLike & { systemKey?: string | null }) | null | undefined): boolean {
  return Boolean(db?.isSystem) && READ_ONLY_SYSTEM_KEYS.has(db?.systemKey ?? '');
}

/**
 * Ticket #1583 — the Time off database is the records behind the Time off pages, and "Time off" in the sidebar twice (the page and
 * this database) read as one thing. Shown as "Time off records". WEB-ONLY: the API name is unchanged, and it is only replaced while
 * it still says "Time off" — if anyone renamed it, their name wins. Keyed on the system key, never the name alone.
 */
export const TIME_OFF_RECORDS_NAME = 'Time off records';

export function withDisplayName<T extends { name: string; isSystem?: boolean; systemKey?: string | null }>(db: T): T {
  return db.isSystem && db.systemKey === 'time_off' && db.name === 'Time off' ? { ...db, name: TIME_OFF_RECORDS_NAME } : db;
}
