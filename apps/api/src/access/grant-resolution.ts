import type { accessGrants } from '../db/schema';

/**
 * Ticket #1425 — the ONE rule that turns the grants a person holds (their own and their teams') into a role on a database or a space.
 * `AccessService` resolves every read and write through it, and the effective-access endpoint (`TeamsService`) explains through it, so
 * what the product SAYS a person holds and what the API LETS them do cannot disagree.
 *
 * The rule (ADR-0019):
 *  1. Candidates are the grants on the database itself and, unless the restriction is sticky, on its space. A team grant counts for
 *     every member of the team. (The caller has already loaded them: personal rows plus the rows of the person's teams.)
 *  2. With no explicit exception among them, the answer is the MAX rung over all candidates: the old "highest wins, a database grant
 *     can only add".
 *  3. An explicit exception is a PERSONAL grant with `overridesTeams` set. When one is a candidate it wins over every team grant the
 *     person would otherwise get, even when it is LOWER: the result is the exception on the most specific scope (database before
 *     space), raised only by a plain personal grant on a more specific scope than the exception. A team grant never raises it.
 *  4. `none` is the lowest value and only ever sits on an exception: the pick can then say "decided, and the answer is no access".
 *
 * It is pure on purpose: no database, no request. `access.service.ts` keeps the loading; this keeps the arithmetic where a unit test
 * can pin every case.
 */
export type GrantRow = typeof accessGrants.$inferSelect;
export type GrantRoleValue = GrantRow['role'];

const RANK: Record<GrantRoleValue, number> = { none: -1, viewer: 0, commenter: 1, contributor: 2, editor: 3, creator: 4 };

export interface GrantPick {
  role: GrantRoleValue;
  /** The grant that decided it. */
  grant: GrantRow;
  /** Every other candidate that gives access too (for the "also via" line); never includes `grant`. */
  others: GrantRow[];
}

const isException = (g: GrantRow) => g.overridesTeams && g.teamId === null;
const isPlainPersonal = (g: GrantRow) => !g.overridesTeams && g.teamId === null;

export function pickGrantRole(
  grants: ReadonlyArray<GrantRow>,
  scope: { databaseId?: string; spaceId: string; sticky?: boolean },
): GrantPick | null {
  const onDatabase = (g: GrantRow) => scope.databaseId !== undefined && g.databaseId === scope.databaseId;
  const onSpace = (g: GrantRow) => !scope.sticky && g.spaceId === scope.spaceId;
  const candidates = grants.filter((g) => onDatabase(g) || onSpace(g));
  if (candidates.length === 0) return null;

  const best = (list: GrantRow[]) => list.reduce((a, b) => (RANK[b.role] > RANK[a.role] ? b : a));
  const exceptions = candidates.filter(isException);
  let decided: GrantRow;
  if (exceptions.length === 0) {
    decided = best(candidates);
  } else {
    const dbException = exceptions.find(onDatabase);
    decided = dbException ?? exceptions.find(onSpace)!;
    if (!dbException) {
      // The exception sits on the space: a plain personal grant on the database itself is more specific and may raise it.
      const raises = candidates.filter((g) => onDatabase(g) && isPlainPersonal(g) && RANK[g.role] > RANK[decided.role]);
      if (raises.length) decided = best(raises);
    }
  }
  return { role: decided.role, grant: decided, others: candidates.filter((g) => g !== decided) };
}
