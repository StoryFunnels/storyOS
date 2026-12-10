/**
 * The system databases — provisioned by their owning service, not by users, and
 * so excluded from user-facing "your databases" progress and portability
 * surfaces (onboarding's `database_created`/`records_added`, workspace export,
 * pack export).
 *
 * Identified by the `databases.is_system` COLUMN (#317/#318/#319). It used to
 * be the display name, which made the name load-bearing and produced a genuinely
 * nasty class of bug: a user who created their own database called "Members"
 * collided with the membership projection — its schema was mutated, colleagues'
 * emails and avatars were written into user content, and member removals stopped
 * tombstoning (#318). The same matching quietly dropped any user database named
 * Agents/Runs/Members from workspace export (#317).
 *
 * - Agentic OS pack (`AgentsService.ensurePack`): Agents, Runs, Agent Triggers.
 * - Members (#128, `MembersDbService`): the membership projection.
 * - Time off (ticket #1421, `TimeOffDbService`): the projection of `time_off_bookings`, linked to Members.
 *
 * #1063 — identity is the pair `is_system` + a fixed `system_key` (`agents` | `agent_triggers` | `agent_runs` | `members`), never the
 * display name. The flag alone said "some system database"; the key says WHICH, so a system database can be renamed or relabelled
 * ("Agent runs", "Triggers") without breaking the agent runtime, and a person's own database called "Runs" can never be mistaken for
 * one. Like the flag, the key cannot be set over HTTP. A database has at most one key and a workspace at most one database per key
 * (partial unique index). Names are ONLY what a database is called when it is created; never resolve an existing one by them.
 */
/** Ticket #1421 adds `time_off`: the Time off projection (`TimeOffDbService`), read-only to every person (`READ_ONLY_SYSTEM_KEYS`). */
export const SYSTEM_DATABASE_KEYS = ['agents', 'agent_triggers', 'agent_runs', 'members', 'time_off'] as const;
export type SystemDatabaseKey = (typeof SYSTEM_DATABASE_KEYS)[number];

/**
 * Ticket #1421 — system databases no PERSON writes: a projection whose source of truth lives elsewhere, so a hand edit could only
 * make it disagree with that source. Two halves: `AccessService` caps every person's role on one at commenter (admins included), so
 * every route, `my_access` and the web agree; and every record, link and relation write that touches one must come from its own
 * WRITER actor below (`AccessService.assertSystemWriter`), which also closes the paths that never ask a role (a public form, an
 * import, a copy, a mirror, a source). Time off: the
 * source is `time_off_bookings`. Members is NOT here: ADR-0017 OPEN-4 leaves its write model undecided, and this ticket does not
 * decide it.
 */
export const READ_ONLY_SYSTEM_WRITERS: Partial<Record<SystemDatabaseKey, string>> = { time_off: 'system:time-off-projection' };
export const READ_ONLY_SYSTEM_KEYS = Object.keys(READ_ONLY_SYSTEM_WRITERS) as SystemDatabaseKey[];

/** Ticket #1421 — is this database one of them: the flag AND the key, never the name. */
export function isReadOnlySystemDatabase(db: { isSystem: boolean | null; systemKey: string | null }): boolean {
  return Boolean(db.isSystem) && (READ_ONLY_SYSTEM_KEYS as readonly string[]).includes(db.systemKey ?? '');
}

/** Ticket #1421 — what a person hears when they try to write one (403). Time off is the only one today. */
export const READ_ONLY_SYSTEM_REFUSAL = 'Time off keeps this database from the calendar: mark or change days on the Time off page.';

/**
 * Ticket #1296 (Otto's ruling, least privilege) — what a WHOLE-SPACE grant to an agent covers: the space's USER databases, never a
 * system database. The Members projection lives in the workspace's first space beside ordinary databases and holds every colleague's
 * email (ADR-0017); the Agents / Runs / Agent Triggers pack is system too. A system database reaches an agent only when someone NAMES
 * it in the agent's "Target databases", never by the space around it.
 *
 * Ticket #1328 — the same holds for a token a person binds to a space (#543 `resource_scope`): the binding covers the space's user
 * databases, and a system database only when `resource_scope.database_ids` names it. A token with no binding is not affected.
 *
 * THE one predicate. The scope resolver (`resolveAgentScope`, behind the scope endpoint, the Runner claim, the MCP `get_agent_scope`
 * and the web agent page) and the access layer's bound-credential rule (`AccessService.closedResources`) both call it, so what the
 * agent is told it can reach and what it can actually reach cannot drift. Identity is the `is_system` FLAG, never the name: a person's
 * own database called "Members" is a user database and stays covered.
 */
export function coveredByWholeSpaceGrant(database: { isSystem: boolean | null }): boolean {
  return !database.isSystem;
}
