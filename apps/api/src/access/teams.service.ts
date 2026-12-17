import { ConflictException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { AccessSource, PersonAccessGrantInput, TeamGrantInput } from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { accessGrants, databases, memberships, spaces, teamMembers, teams } from '../db/schema';
import { notDeleted } from '../db/soft-delete';
import {
  recordExceptionRemoved,
  recordExceptionSet,
  recordTeamChanged,
  recordTeamCreated,
  recordTeamDeleted,
  recordTeamGrantRemoved,
  recordTeamGrantSet,
} from '../activity/structural-events';
import type { Membership } from '../workspaces/workspace-access.guard';
import { AccessService } from './access.service';
import type { GrantRole } from './access.service';
import { forgetForRequest } from './request-memo';
import type { GrantRow } from './grant-resolution';

type Team = typeof teams.$inferSelect;
type Scope = { space_id?: string; database_id?: string };

const scopeKey = (s: Scope) => (s.space_id ? `s:${s.space_id}` : `d:${s.database_id}`);
const rowKey = (g: { spaceId: string | null; databaseId: string | null }) => (g.spaceId ? `s:${g.spaceId}` : `d:${g.databaseId}`);

/**
 * Ticket #1425 / ADR-0019 — teams: who is in them, what they are shared, and the admin's views of the result (one person's effective access,
 * the spaces x teams matrix). Every WRITE here lands in `access_grants` / `team_members`; every READ of what a person may do still goes
 * through `AccessService` (the one resolver), so nothing in this file decides access, it only edits and explains it.
 */
@Injectable()
export class TeamsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
  ) {}

  // ---- teams ----------------------------------------------------------------------------------------------------------------

  private async memberIdsByTeam(teamIds: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>(teamIds.map((id) => [id, []]));
    if (teamIds.length === 0) return out;
    const rows = await this.db.select().from(teamMembers).where(inArray(teamMembers.teamId, teamIds)).orderBy(asc(teamMembers.createdAt), asc(teamMembers.userId));
    for (const r of rows) out.get(r.teamId)!.push(r.userId);
    return out;
  }

  private present(team: Team, memberIds: string[]) {
    return { id: team.id, name: team.name, member_ids: memberIds, member_count: memberIds.length, created_at: team.createdAt, updated_at: team.updatedAt };
  }

  private async findTeam(workspaceId: string, teamId: string): Promise<Team> {
    const team = /^[0-9a-f-]{36}$/i.test(teamId)
      ? await this.db.query.teams.findFirst({ where: and(eq(teams.id, teamId), eq(teams.workspaceId, workspaceId)) })
      : undefined;
    if (!team) throw new NotFoundException('Team not found');
    return team;
  }

  async list(workspaceId: string) {
    const rows = await this.db.query.teams.findMany({ where: eq(teams.workspaceId, workspaceId), orderBy: [asc(teams.name)] });
    const members = await this.memberIdsByTeam(rows.map((t) => t.id));
    return { data: rows.map((t) => this.present(t, members.get(t.id) ?? [])) };
  }

  async get(workspaceId: string, teamId: string) {
    const team = await this.findTeam(workspaceId, teamId);
    const members = await this.memberIdsByTeam([team.id]);
    const grants = await this.db.query.accessGrants.findMany({
      where: and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.teamId, team.id)),
    });
    return {
      ...this.present(team, members.get(team.id) ?? []),
      grants: grants.map((g) => ({ id: g.id, space_id: g.spaceId, database_id: g.databaseId, role: g.role })),
    };
  }

  /** The people must be in THIS workspace (any role: a guest can be in a team, and then reaches what the team is shared). 422 names none of them. */
  private async assertPeople(workspaceId: string, userIds: string[]): Promise<void> {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return;
    const rows = await this.db.query.memberships.findMany({
      where: and(eq(memberships.workspaceId, workspaceId), inArray(memberships.userId, unique)),
      columns: { userId: true },
    });
    if (rows.length !== unique.length) throw new UnprocessableEntityException('Every person must belong to this workspace');
  }

  /** Teams named by an invite or a person's page: all of them must be this workspace's. */
  assertTeams(workspaceId: string, teamIds: string[]): Promise<void> {
    return this.access.assertTeams(workspaceId, teamIds);
  }

  private async assertNameFree(workspaceId: string, name: string, exceptId?: string): Promise<void> {
    const rows = await this.db.query.teams.findMany({
      where: and(eq(teams.workspaceId, workspaceId), sql`lower(${teams.name}) = lower(${name})`),
      columns: { id: true },
    });
    if (rows.some((r) => r.id !== exceptId)) throw new ConflictException('A team with that name already exists');
  }

  async create(workspaceId: string, input: { name: string; user_ids?: string[] }) {
    await this.assertNameFree(workspaceId, input.name);
    await this.assertPeople(workspaceId, input.user_ids ?? []);
    const team = await this.db.transaction(async (tx) => {
      const [row] = await tx.insert(teams).values({ workspaceId, name: input.name }).returning();
      const ids = [...new Set(input.user_ids ?? [])];
      if (ids.length) await tx.insert(teamMembers).values(ids.map((userId) => ({ teamId: row!.id, userId })));
      await recordTeamCreated(tx, { workspaceId, object: { kind: 'team', id: row!.id, name: row!.name }, extra: { member_count: ids.length } });
      return row!;
    }).catch((e: unknown) => this.nameRace(e));
    forgetForRequest('grants:');
    return this.present(team, [...new Set(input.user_ids ?? [])]);
  }

  /** The unique index is the real guard against two creates racing past `assertNameFree`: surface it as the same 409, never a 500. */
  private nameRace(e: unknown): never {
    if ((e as { code?: string; cause?: { code?: string } })?.code === '23505' || (e as { cause?: { code?: string } })?.cause?.code === '23505') {
      throw new ConflictException('A team with that name already exists');
    }
    throw e;
  }

  async rename(workspaceId: string, teamId: string, name: string) {
    const team = await this.findTeam(workspaceId, teamId);
    if (team.name !== name) await this.assertNameFree(workspaceId, name, team.id);
    const [row] = await this.db.update(teams).set({ name, updatedAt: new Date() }).where(eq(teams.id, team.id)).returning().catch((e: unknown) => this.nameRace(e));
    if (team.name !== name) {
      await recordTeamChanged(this.db, { workspaceId, object: { kind: 'team', id: team.id, name }, extra: { renamed_from: team.name } });
    }
    return this.present(row!, (await this.memberIdsByTeam([team.id])).get(team.id) ?? []);
  }

  async remove(workspaceId: string, teamId: string) {
    const team = await this.findTeam(workspaceId, teamId);
    forgetForRequest('grants:');
    const removed = await this.db.transaction(async (tx) => {
      const gone = await tx.delete(accessGrants).where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.teamId, team.id))).returning({ id: accessGrants.id });
      await tx.delete(teams).where(eq(teams.id, team.id)); // team_members cascade
      await recordTeamDeleted(tx, { workspaceId, object: { kind: 'team', id: team.id, name: team.name }, extra: { grants_removed: gone.length } });
      return gone.length;
    });
    return { deleted: true, grants_removed: removed };
  }

  // ---- membership -----------------------------------------------------------------------------------------------------------

  async setMembers(workspaceId: string, teamId: string, userIds: string[]) {
    const team = await this.findTeam(workspaceId, teamId);
    const next = [...new Set(userIds)];
    await this.assertPeople(workspaceId, next);
    const before = (await this.memberIdsByTeam([team.id])).get(team.id) ?? [];
    const added = next.filter((u) => !before.includes(u));
    const removed = before.filter((u) => !next.includes(u));
    forgetForRequest('grants:');
    await this.db.transaction(async (tx) => {
      if (removed.length) await tx.delete(teamMembers).where(and(eq(teamMembers.teamId, team.id), inArray(teamMembers.userId, removed)));
      if (added.length) await tx.insert(teamMembers).values(added.map((userId) => ({ teamId: team.id, userId }))).onConflictDoNothing();
      if (added.length || removed.length) {
        await recordTeamChanged(tx, { workspaceId, object: { kind: 'team', id: team.id, name: team.name }, extra: { members_added: added, members_removed: removed } });
      }
    });
    return this.present(team, (await this.memberIdsByTeam([team.id])).get(team.id) ?? []);
  }

  async addMember(workspaceId: string, teamId: string, userId: string) {
    const team = await this.findTeam(workspaceId, teamId);
    const before = (await this.memberIdsByTeam([team.id])).get(team.id) ?? [];
    return this.setMembers(workspaceId, teamId, [...before, userId]);
  }

  async removeMember(workspaceId: string, teamId: string, userId: string) {
    const team = await this.findTeam(workspaceId, teamId);
    const before = (await this.memberIdsByTeam([team.id])).get(team.id) ?? [];
    if (!before.includes(userId)) throw new NotFoundException('That person is not in this team');
    return this.setMembers(workspaceId, teamId, before.filter((u) => u !== userId));
  }

  // ---- sharing a space or database with a team ------------------------------------------------------------------------------

  /** The space or database a grant names: this workspace's, live, and never a personal space (a private space is never shared, #291). */
  private async resolveTarget(workspaceId: string, scope: Scope): Promise<{ kind: 'space' | 'database'; id: string; name: string }> {
    if (scope.space_id) {
      const space = await this.db.query.spaces.findFirst({
        where: and(eq(spaces.id, scope.space_id), eq(spaces.workspaceId, workspaceId), notDeleted(spaces.deletedAt)),
        columns: { id: true, name: true, personal: true },
      });
      if (!space || space.personal) throw new NotFoundException('Space not found');
      return { kind: 'space', id: space.id, name: space.name };
    }
    const database = await this.db.query.databases.findFirst({
      where: and(eq(databases.id, scope.database_id!), eq(databases.workspaceId, workspaceId), notDeleted(databases.deletedAt)),
      columns: { id: true, name: true, spaceId: true },
    });
    if (!database) throw new NotFoundException('Database not found');
    // A database cannot live in a personal space (#1173), but an older one might: it is just as private, so it is just as unshareable.
    const space = await this.db.query.spaces.findFirst({ where: eq(spaces.id, database.spaceId), columns: { personal: true } });
    if (space?.personal) throw new NotFoundException('Database not found');
    return { kind: 'database', id: database.id, name: database.name };
  }

  private scopeValues(scope: Scope) {
    return scope.space_id ? { spaceId: scope.space_id } : { databaseId: scope.database_id! };
  }

  private async upsertTeamGrant(tx: Db, workspaceId: string, teamId: string, scope: Scope, role: GrantRole, createdBy: string | null) {
    const bySpace = Boolean(scope.space_id);
    const [row] = await tx
      .insert(accessGrants)
      .values({ workspaceId, teamId, ...this.scopeValues(scope), role, createdBy })
      .onConflictDoUpdate({
        target: bySpace ? [accessGrants.teamId, accessGrants.spaceId] : [accessGrants.teamId, accessGrants.databaseId],
        targetWhere: bySpace
          ? sql`${accessGrants.teamId} IS NOT NULL AND ${accessGrants.spaceId} IS NOT NULL`
          : sql`${accessGrants.teamId} IS NOT NULL AND ${accessGrants.databaseId} IS NOT NULL`,
        set: { role, updatedAt: new Date() },
      })
      .returning();
    return row!;
  }

  private presentGrant(g: GrantRow) {
    return { id: g.id, team_id: g.teamId, space_id: g.spaceId, database_id: g.databaseId, role: g.role };
  }

  async shareWithTeam(workspaceId: string, teamId: string, input: TeamGrantInput, createdBy: string) {
    const team = await this.findTeam(workspaceId, teamId);
    const target = await this.resolveTarget(workspaceId, input);
    forgetForRequest('grants:');
    const row = await this.db.transaction(async (tx) => {
      const grant = await this.upsertTeamGrant(tx as unknown as Db, workspaceId, team.id, input, input.role, createdBy);
      await recordTeamGrantSet(tx, { workspaceId, object: { kind: 'team', id: team.id, name: team.name }, extra: { target, role: input.role } });
      return grant;
    });
    return this.presentGrant(row);
  }

  async unshareFromTeam(workspaceId: string, teamId: string, grantId: string) {
    const team = await this.findTeam(workspaceId, teamId);
    const grant = /^[0-9a-f-]{36}$/i.test(grantId)
      ? await this.db.query.accessGrants.findFirst({ where: and(eq(accessGrants.id, grantId), eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.teamId, team.id)) })
      : undefined;
    if (!grant) throw new NotFoundException('Grant not found');
    forgetForRequest('grants:');
    await this.db.transaction(async (tx) => {
      await tx.delete(accessGrants).where(eq(accessGrants.id, grant.id));
      const target = await this.describeTarget(workspaceId, grant);
      await recordTeamGrantRemoved(tx, { workspaceId, object: { kind: 'team', id: team.id, name: team.name }, extra: { target, role: grant.role } });
    });
    return { deleted: true };
  }

  /** The name of what a (possibly since deleted) grant was on, for an audit line. Falls back to the id: an audit row never fails for a missing name. */
  private async describeTarget(workspaceId: string, grant: Pick<GrantRow, 'spaceId' | 'databaseId'>) {
    if (grant.spaceId) {
      const s = await this.db.query.spaces.findFirst({ where: eq(spaces.id, grant.spaceId), columns: { name: true } });
      return { kind: 'space' as const, id: grant.spaceId, name: s?.name ?? grant.spaceId };
    }
    const d = await this.db.query.databases.findFirst({ where: eq(databases.id, grant.databaseId!), columns: { name: true } });
    return { kind: 'database' as const, id: grant.databaseId!, name: d?.name ?? grant.databaseId! };
  }

  /** Bulk save of a TEAM's access page: the team ends up holding exactly `grants` on spaces and databases (one transaction, one call). */
  async saveTeamAccess(workspaceId: string, teamId: string, grants: TeamGrantInput[], createdBy: string) {
    const team = await this.findTeam(workspaceId, teamId);
    this.assertNoDuplicates(grants);
    const targets = new Map<string, { kind: 'space' | 'database'; id: string; name: string }>();
    for (const g of grants) targets.set(scopeKey(g), await this.resolveTarget(workspaceId, g));
    const existing = await this.db.query.accessGrants.findMany({
      where: and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.teamId, team.id)),
    });
    const wanted = new Map(grants.map((g) => [scopeKey(g), g] as const));
    forgetForRequest('grants:');
    await this.db.transaction(async (tx) => {
      for (const old of existing) {
        if (wanted.has(rowKey(old))) continue;
        await tx.delete(accessGrants).where(eq(accessGrants.id, old.id));
        await recordTeamGrantRemoved(tx, { workspaceId, object: { kind: 'team', id: team.id, name: team.name }, extra: { target: await this.describeTarget(workspaceId, old), role: old.role } });
      }
      const had = new Map(existing.map((g) => [rowKey(g), g] as const));
      for (const g of grants) {
        const before = had.get(scopeKey(g));
        if (before?.role === g.role) continue; // unchanged: no write, no audit line
        await this.upsertTeamGrant(tx as unknown as Db, workspaceId, team.id, g, g.role, createdBy);
        await recordTeamGrantSet(tx, { workspaceId, object: { kind: 'team', id: team.id, name: team.name }, extra: { target: targets.get(scopeKey(g)), role: g.role } });
      }
    });
    const rows = await this.db.query.accessGrants.findMany({ where: and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.teamId, team.id)) });
    return { data: rows.map((g) => this.presentGrant(g)) };
  }

  private assertNoDuplicates(grants: Scope[]): void {
    const seen = new Set<string>();
    for (const g of grants) {
      const key = scopeKey(g);
      if (seen.has(key)) throw new UnprocessableEntityException('The same space or database appears twice in the list');
      seen.add(key);
    }
  }

  // ---- a person ------------------------------------------------------------------------------------------------------------

  private async findMembership(workspaceId: string, userId: string) {
    const m = await this.db.query.memberships.findFirst({ where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)) });
    if (!m) throw new NotFoundException('That person is not in this workspace');
    return m;
  }

  /** Bulk save of a PERSON's page: their teams (when sent) and their personal space/database grants (when sent), each replaced by exactly the list. */
  async savePersonAccess(workspaceId: string, userId: string, body: { team_ids?: string[]; grants?: PersonAccessGrantInput[] }, createdBy: string) {
    await this.findMembership(workspaceId, userId);
    if (body.team_ids) await this.assertTeams(workspaceId, body.team_ids);
    if (body.grants) {
      this.assertNoDuplicates(body.grants);
      for (const g of body.grants) await this.resolveTarget(workspaceId, g);
      await this.access.assertGrantScopes(workspaceId, body.grants); // ticket #1425: the same rules the single-grant route applies (e.g. No access needs a restricted target)
    }
    forgetForRequest('grants:');
    await this.db.transaction(async (tx) => {
      if (body.team_ids) {
        const next = new Set(body.team_ids);
        const mine = await tx
          .select({ teamId: teamMembers.teamId, name: teams.name })
          .from(teamMembers)
          .innerJoin(teams, eq(teams.id, teamMembers.teamId))
          .where(and(eq(teamMembers.userId, userId), eq(teams.workspaceId, workspaceId)));
        const leaving = mine.filter((t) => !next.has(t.teamId));
        const have = new Set(mine.map((t) => t.teamId));
        const joining = [...next].filter((id) => !have.has(id));
        if (leaving.length) await tx.delete(teamMembers).where(and(eq(teamMembers.userId, userId), inArray(teamMembers.teamId, leaving.map((t) => t.teamId))));
        if (joining.length) await tx.insert(teamMembers).values(joining.map((teamId) => ({ teamId, userId }))).onConflictDoNothing();
        const all = await tx.query.teams.findMany({ where: inArray(teams.id, [...joining, ...leaving.map((t) => t.teamId)].length ? [...joining, ...leaving.map((t) => t.teamId)] : ['00000000-0000-0000-0000-000000000000']) });
        for (const t of all) {
          await recordTeamChanged(tx, {
            workspaceId,
            object: { kind: 'team', id: t.id, name: t.name },
            extra: joining.includes(t.id) ? { members_added: [userId], members_removed: [] } : { members_added: [], members_removed: [userId] },
          });
        }
      }
      if (body.grants) {
        const existing = await tx.query.accessGrants.findMany({
          where: and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.userId, userId), isNull(accessGrants.recordId)),
        });
        const wanted = new Map(body.grants.map((g) => [scopeKey(g), g] as const));
        const audit = async (set: boolean, scope: Scope, role: GrantRole | 'none') => {
          const target = await this.describeTarget(workspaceId, { spaceId: scope.space_id ?? null, databaseId: scope.database_id ?? null });
          const event = { workspaceId, object: { kind: target.kind, id: target.id, name: target.name }, extra: { user_id: userId, role } };
          if (set) await recordExceptionSet(tx, event);
          else await recordExceptionRemoved(tx, event);
        };
        for (const old of existing) {
          const next = wanted.get(rowKey(old));
          if (next) continue;
          await tx.delete(accessGrants).where(eq(accessGrants.id, old.id));
          if (old.overridesTeams) await audit(false, { space_id: old.spaceId ?? undefined, database_id: old.databaseId ?? undefined }, old.role);
        }
        const had = new Map(existing.map((g) => [rowKey(g), g] as const));
        for (const g of body.grants) {
          const before = had.get(scopeKey(g));
          const flag = g.overrides_teams ?? false;
          if (before && before.role === g.role && before.overridesTeams === flag) continue;
          const bySpace = Boolean(g.space_id);
          await tx
            .insert(accessGrants)
            .values({ workspaceId, userId, ...this.scopeValues(g), role: g.role, overridesTeams: flag, createdBy })
            .onConflictDoUpdate({
              target: bySpace ? [accessGrants.userId, accessGrants.spaceId] : [accessGrants.userId, accessGrants.databaseId],
              targetWhere: bySpace ? sql`${accessGrants.spaceId} IS NOT NULL` : sql`${accessGrants.databaseId} IS NOT NULL`,
              set: { role: g.role, overridesTeams: flag, updatedAt: new Date() },
            });
          if (flag) await audit(true, g, g.role);
          else if (before?.overridesTeams) await audit(false, g, before.role);
        }
      }
    });
    return this.effectiveAccess(workspaceId, userId);
  }

  private sourceOf(grant: GrantRow, teamNames: Map<string, string>): AccessSource {
    if (grant.teamId) return { kind: 'team', team_id: grant.teamId, team_name: teamNames.get(grant.teamId) ?? '' };
    // A plain personal grant is a person's own share; only one carrying overrides_teams is an exception (it wins over teams).
    return grant.overridesTeams ? { kind: 'exception', overrides_teams: true } : { kind: 'person' };
  }

  /**
   * What ONE person can do on every space and database, and why. The levels come from `AccessService.explainSpaceAccess` /
   * `explainDatabaseAccess`, which are the same bodies `effectiveForSpace` / `effectiveForDatabase` run, so this page cannot say
   * something the API will not do. Personal spaces are never listed (private even from admins, #291).
   */
  async effectiveAccess(workspaceId: string, userId: string) {
    const membership = (await this.findMembership(workspaceId, userId)) as Membership;
    const grants = await this.access.heldGrantsUnapplied(membership); // BEFORE "No access" is applied, so the exception that decided it can be named
    const teamRows = await this.db
      .select({ id: teams.id, name: teams.name })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(and(eq(teamMembers.userId, userId), eq(teams.workspaceId, workspaceId)))
      .orderBy(asc(teams.name));
    const names = new Map(
      (await this.db.query.teams.findMany({ where: eq(teams.workspaceId, workspaceId), columns: { id: true, name: true } })).map((t) => [t.id, t.name] as const),
    );
    const spaceRows = await this.db.query.spaces.findMany({
      where: and(eq(spaces.workspaceId, workspaceId), eq(spaces.personal, false), notDeleted(spaces.deletedAt)),
      orderBy: [asc(spaces.position)],
    });
    const dbRows = await this.db.query.databases.findMany({
      where: and(eq(databases.workspaceId, workspaceId), notDeleted(databases.deletedAt)),
      orderBy: [asc(databases.name)],
    });
    const entry = (held: { role: string | null; viaRole: boolean; pick: { grant: GrantRow; others: GrantRow[] } | null }) => {
      const mapAll = (rows: GrantRow[]) => {
        const seen = new Set<string>();
        return rows.map((g) => this.sourceOf(g, names)).filter((s) => !seen.has(JSON.stringify(s)) && !!seen.add(JSON.stringify(s)));
      };
      // A member on an open space/database holds the member baseline by being a member of the workspace: "everyone". Only an admin's own role is "role".
      if (held.viaRole) return { level: held.role, source: { kind: membership.role === 'admin' ? 'role' : 'everyone' } as AccessSource, also: [] as AccessSource[] };
      // A pick with a null role is an explicit "No access" exception: level null, and the source says WHY (not the generic "nothing gives access").
      if (!held.pick) return { level: null, source: { kind: 'none' } as AccessSource, also: [] as AccessSource[] };
      const source = this.sourceOf(held.pick.grant, names);
      return { level: held.role, source, also: mapAll(held.pick.others).filter((s) => JSON.stringify(s) !== JSON.stringify(source)) };
    };
    const dbsBySpace = new Map<string, typeof dbRows>();
    for (const d of dbRows) dbsBySpace.set(d.spaceId, [...(dbsBySpace.get(d.spaceId) ?? []), d]);
    const out = [];
    for (const space of spaceRows) {
      const held = await this.access.explainSpaceAccess(membership, space.id, grants);
      const dbs = [];
      for (const d of dbsBySpace.get(space.id) ?? []) {
        dbs.push({
          database_id: d.id,
          name: d.name,
          restricted: d.restricted,
          is_system: d.isSystem,
          access: entry(await this.access.explainDatabaseAccess(membership, d, grants)),
        });
      }
      out.push({ space_id: space.id, name: space.name, restricted: space.restricted, access: entry(held), databases: dbs });
    }
    return {
      user_id: userId,
      workspace_role: membership.role,
      teams: teamRows,
      spaces: out,
    };
  }

  // ---- the matrix -------------------------------------------------------------------------------------------------------------

  /** Spaces x teams (and the databases under each), plus every personal space/database grant (the people with exceptions). */
  async matrix(workspaceId: string) {
    const teamRows = await this.db.query.teams.findMany({ where: eq(teams.workspaceId, workspaceId), orderBy: [asc(teams.name)] });
    const spaceRows = await this.db.query.spaces.findMany({
      where: and(eq(spaces.workspaceId, workspaceId), eq(spaces.personal, false), notDeleted(spaces.deletedAt)),
      orderBy: [asc(spaces.position)],
    });
    const dbRows = await this.db.query.databases.findMany({
      where: and(eq(databases.workspaceId, workspaceId), notDeleted(databases.deletedAt)),
      orderBy: [asc(databases.name)],
    });
    const grants = await this.db.query.accessGrants.findMany({
      where: and(eq(accessGrants.workspaceId, workspaceId), isNull(accessGrants.recordId)),
    });
    const teamGrant = new Map<string, GrantRole | 'none'>();
    for (const g of grants) if (g.teamId) teamGrant.set(`${g.teamId}|${rowKey(g)}`, g.role);
    const cells = (key: string) => teamRows.map((t) => ({ team_id: t.id, role: teamGrant.get(`${t.id}|${key}`) ?? null }));
    const liveSpaces = new Set(spaceRows.map((s) => s.id));
    const liveDbs = new Set(dbRows.filter((d) => liveSpaces.has(d.spaceId)).map((d) => d.id));
    return {
      teams: teamRows.map((t) => ({ id: t.id, name: t.name })),
      spaces: spaceRows.map((s) => ({
        space_id: s.id,
        name: s.name,
        restricted: s.restricted,
        // What a plain MEMBER holds here with no grant at all: the baseline on an open space (`creator`, ADR-0009), null on a restricted one. Team cells are only team GRANTS and never include it.
        everyone_level: s.restricted ? null : 'creator',
        teams: cells(`s:${s.id}`),
        databases: dbRows
          .filter((d) => d.spaceId === s.id)
          .map((d) => ({ database_id: d.id, name: d.name, restricted: d.restricted, everyone_level: d.restricted || s.restricted ? null : 'creator', teams: cells(`d:${d.id}`) })),
      })),
      exceptions: grants
        .filter((g) => g.userId && ((g.spaceId && liveSpaces.has(g.spaceId)) || (g.databaseId && liveDbs.has(g.databaseId))))
        .map((g) => ({ grant_id: g.id, user_id: g.userId, space_id: g.spaceId, database_id: g.databaseId, role: g.role, overrides_teams: g.overridesTeams })),
    };
  }
}
