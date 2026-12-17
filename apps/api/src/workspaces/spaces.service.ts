import { Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { recordStructuralEvent, recordTeamGrantSet } from '../activity/structural-events';
import { and, asc, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { normalizeIconInput } from '@storyos/schemas/icons';
import { normalizeDescription } from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { accessGrants, databases, memberships, spaceDocuments, spaces, type ChangeSource, views } from '../db/schema';
import { notDeleted } from '../db/soft-delete';
import { AccessService } from '../access/access.service';
import { forgetForRequest } from '../access/request-memo';
import { restoreDatabaseCascade, slugify, softDeleteDatabaseCascade } from '../databases/databases.service';
import { ActionGatesService, DELETE_RECORDS_ACTION_CLASS } from '../action-gates/action-gates.service';
import type { Membership } from './workspace-access.guard';

@Injectable()
export class SpacesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
    private readonly actionGates: ActionGatesService,
  ) {}

  /** Guests see spaces they hold grants on — directly or via a database inside (ADR-0007). */
  async list(membership: Membership) {
    const visible = await this.access.visibleSpaceIds(membership);
    const scope =
      visible === null
        ? eq(spaces.workspaceId, membership.workspaceId)
        : visible.size > 0
          ? and(eq(spaces.workspaceId, membership.workspaceId), inArray(spaces.id, [...visible]))
          : and(eq(spaces.workspaceId, membership.workspaceId), inArray(spaces.id, ['00000000-0000-0000-0000-000000000000']));
    // #291: another member's PERSONAL space never appears in the list — including for
    // admins. `visible === null` (admin/member "sees everything") is exactly the case
    // that would otherwise leak it, so the predicate is ANDed onto every branch.
    return this.db.query.spaces.findMany({
      where: and(scope, this.access.notOthersPersonal(membership), notDeleted(spaces.deletedAt)),
      orderBy: [asc(spaces.position)],
    });
  }

  /** Slug unique per workspace (MN-153) — namespaces the databases inside it. */
  private uniqueSpaceSlug(name: string, taken: Set<string>): string {
    const root = slugify(name) || 'space';
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? root : `${root}_${i + 1}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  async create(
    workspaceId: string,
    /** `restricted` (ticket #1367): born closed, never created open and flipped, so there is no window in which a member could see it. */
    input: { name: string; icon?: string; color?: string; description?: string; restricted?: boolean },
    /**
     * Ticket #1425 — who is creating it. When they are in one or more TEAMS the space is born RESTRICTED and shared with those teams at
     * editor, and the creator keeps creator access by a grant of their own (a decided rule, ADR-0019: a new space is the creator's
     * teams' until someone uses "Share wider"). Omitted by the system paths that have no person behind them: no change for those.
     */
    creator?: { userId: string },
  ) {
    const existing = await this.db.query.spaces.findMany({
      where: eq(spaces.workspaceId, workspaceId),
    });
    const position = Math.max(-1, ...existing.map((s) => s.position)) + 1;
    const slug = this.uniqueSpaceSlug(input.name, new Set(existing.map((s) => s.slug)));
    // #283: never persist raw emoji — normalize through the same table the
    // one-time backfill (#251) uses, for every caller (HTTP API, templates,
    // integrations), not just requests that go through createSpaceSchema.
    const icon = normalizeIconInput(input.icon, input.name);
    const teamIds = creator ? await this.access.teamIdsOf(workspaceId, creator.userId) : [];
    const created = await this.db.transaction(async (tx) => {
      const [space] = await tx
        .insert(spaces)
        .values({
          workspaceId,
          name: input.name,
          slug,
          icon,
          color: input.color,
          // #400 — same choke-point reasoning as `icon` above: packs and templates
          // build spaces by calling this service, bypassing createSpaceSchema.
          description: normalizeDescription(input.description) ?? null,
          position,
          ...(input.restricted || teamIds.length > 0 ? { restricted: true } : {}),
        })
        .returning();
      if (teamIds.length > 0 && creator) {
        const teamRows = await tx.query.teams.findMany({ where: (t, { inArray }) => inArray(t.id, teamIds), columns: { id: true, name: true } });
        await tx.insert(accessGrants).values(teamRows.map((t) => ({ workspaceId, teamId: t.id, spaceId: space!.id, role: 'editor' as const, createdBy: creator.userId })));
        // The creator keeps creator access even if they later leave the team: a member's baseline is gone once the space is restricted.
        // An admin already holds everything, so a grant for them would only be noise in the Share dialog.
        const who = await tx.query.memberships.findFirst({ where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, creator.userId)), columns: { role: true } });
        if (who && who.role !== 'admin') {
          await tx.insert(accessGrants).values({ workspaceId, userId: creator.userId, spaceId: space!.id, role: 'creator', createdBy: creator.userId });
        }
        for (const t of teamRows) {
          await recordTeamGrantSet(tx, { workspaceId, object: { kind: 'team', id: t.id, name: t.name }, extra: { target: { kind: 'space', id: space!.id, name: space!.name }, role: 'editor', reason: 'new_space' } });
        }
      }
      return space!;
    });
    if (teamIds.length > 0) {
      this.access.forgetClosed();
      forgetForRequest('grants:');
    }
    return created;
  }

  /**
   * #520 — idempotent get-or-create for the CALLER's own personal space.
   * Nothing else provisions one (confirmed: no create() path accepts
   * personal/ownerUserId), so this is the one place a personal space comes
   * into existence — lazily, on first use, rather than at signup/invite time.
   *
   * Races the `spaces_workspace_owner_uq` partial unique index (one personal
   * space per user per workspace) rather than checking-then-inserting: two
   * concurrent first-uses insert, one wins, the loser's insert is swallowed
   * by the bare onConflictDoNothing() (matches ensureCustomer's shape in
   * billing.service.ts) and both re-read the same winning row.
   */
  async getOrCreatePersonal(workspaceId: string, userId: string) {
    const existing = await this.db.query.spaces.findFirst({
      where: and(
        eq(spaces.workspaceId, workspaceId),
        eq(spaces.ownerUserId, userId),
        eq(spaces.personal, true),
        notDeleted(spaces.deletedAt),
      ),
    });
    if (existing) return existing;

    await this.db
      .insert(spaces)
      .values({
        workspaceId,
        name: 'Personal',
        // Deterministic per user, so a losing racer's insert collides on
        // EITHER unique index for the exact same reason a winner would —
        // no target named, so onConflictDoNothing() swallows both.
        slug: `personal-${userId}`,
        personal: true,
        ownerUserId: userId,
      })
      .onConflictDoNothing();

    const row = await this.db.query.spaces.findFirst({
      where: and(
        eq(spaces.workspaceId, workspaceId),
        eq(spaces.ownerUserId, userId),
        eq(spaces.personal, true),
        notDeleted(spaces.deletedAt),
      ),
    });
    return row!;
  }

  async update(
    workspaceId: string,
    spaceId: string,
    patch: {
      name?: string;
      icon?: string | null;
      color?: string | null;
      position?: number;
      description?: string | null;
      /** #742 finding 04 — presentational sidebar group; null ungroups. */
      groupId?: string | null;
      /** #943 / ADR-0018 — admin-only (the controller refuses anyone else). */
      restricted?: boolean;
    },
  ) {
    let wasRestricted: boolean | undefined;
    let spaceName = '';
    if (patch.restricted !== undefined) {
      const current = await this.db.query.spaces.findFirst({
        where: and(eq(spaces.id, spaceId), eq(spaces.workspaceId, workspaceId), notDeleted(spaces.deletedAt)),
        columns: { personal: true, restricted: true, name: true },
      });
      if (!current) throw new NotFoundException('Space not found');
      wasRestricted = current.restricted;
      spaceName = patch.name ?? current.name;
      // A personal space is private to its owner already, from admins too; "restricted" has no meaning there (ADR-0018 §3).
      if (current.personal) throw new UnprocessableEntityException('A personal space is already private; it cannot be restricted');
    }
    let icon = patch.icon;
    if (icon !== undefined && icon !== null) {
      // Prefer the name in this same patch; otherwise the current row's name
      // powers inferIconFromName()'s fallback for emoji outside the table (#283).
      const name =
        patch.name ??
        (
          await this.db.query.spaces.findFirst({
            where: and(eq(spaces.id, spaceId), eq(spaces.workspaceId, workspaceId)),
            columns: { name: true },
          })
        )?.name ??
        '';
      icon = normalizeIconInput(icon, name) ?? icon;
    }
    const [space] = await this.db
      .update(spaces)
      .set({
        ...patch,
        icon,
        // Spread first, then override — a raw `patch.description` reaching the
        // column unnormalized is exactly the drift the service choke point exists
        // to prevent. Omitted keys stay omitted (`undefined` = leave alone).
        ...(patch.description !== undefined
          ? { description: normalizeDescription(patch.description) }
          : {}),
      })
      .where(and(eq(spaces.id, spaceId), eq(spaces.workspaceId, workspaceId)))
      .returning();
    if (!space) throw new NotFoundException('Space not found');
    if (patch.restricted !== undefined) {
      this.access.forgetClosed();
      // #1059 / ADR-0018 — who closed or reopened a space's door. Only a CHANGE is an event (saving the same value is not).
      if (wasRestricted !== undefined && wasRestricted !== patch.restricted) {
        await recordStructuralEvent(this.db, { workspaceId, kind: 'space', action: patch.restricted ? 'restricted' : 'unrestricted', id: spaceId, name: spaceName });
      }
    }
    return space;
  }

  /**
   * #417 — the guard lives HERE, not in the UI.
   *
   * The sidebar refused to delete a non-empty space, so the founder's one-click
   * loss was an empty one — but that refusal was the ONLY protection anywhere,
   * and it was client-side. `DELETE /spaces/:space` cascaded unconditionally, so
   * MCP, a script or curl destroyed every database and record in the space with
   * no friction at all. A guard that only exists in one caller is not a guard;
   * it is a habit.
   *
   * #453 amended the mechanism, not the warning: `spaces → databases → records`
   * used to be a hard-delete FK cascade, genuinely unrecoverable. Now every
   * level is soft-deleted (the space, each database via the SAME
   * `softDeleteDatabaseCascade` a direct database delete uses, and this
   * space's own live views/documents) — the rows survive. The message below
   * still says "cannot be undone" because that remains true from where a user
   * stands: #453 is storage-only, there is no restore UI or endpoint yet for a
   * database or space (that is #37's job), so nothing today lets anyone
   * actually get it back.
   */
  async remove(
    workspaceId: string,
    spaceId: string,
    opts: { confirm?: string } = {},
    source: ChangeSource = 'human',
  ) {
    const space = await this.db.query.spaces.findFirst({
      where: and(eq(spaces.id, spaceId), eq(spaces.workspaceId, workspaceId), notDeleted(spaces.deletedAt)),
      columns: { id: true, name: true, personal: true },
    });
    if (!space) throw new NotFoundException('Space not found');

    const contained = await this.db.query.databases.findMany({
      where: and(eq(databases.spaceId, spaceId), notDeleted(databases.deletedAt)),
      columns: { id: true, name: true },
    });

    if (contained.length > 0 && opts.confirm !== space.name) {
      /*
       * The message states the blast radius rather than the rule. "confirm must
       * equal the name" tells someone what to type; naming the databases tells
       * them whether they should.
       */
      const names = contained.map((d) => d.name).join(', ');
      throw new UnprocessableEntityException(
        `Deleting "${space.name}" will permanently delete ${contained.length} database${
          contained.length === 1 ? '' : 's'
        } (${names}) and every record in them. This cannot be undone and the trash cannot recover it. ` +
          `To proceed, pass confirm: "${space.name}".`,
      );
    }

    // #542 — this cascade used to reach `softDeleteDatabaseCascade` for every
    // contained database with NO gate check at all, the same bypass fixed on
    // the direct database-delete path (DatabasesService.remove). A space can
    // contain several databases, each with its own DIFFERENT declared
    // `delete_records` policy, and there's no atomic "hold N databases behind
    // one approval" mechanism yet (ActionGatesService.check() stages one
    // approval per call). Rather than gate some contained databases and
    // silently delete the rest — a partial delete, which this ticket's own
    // AC treats as worse than a refusal — refuse the WHOLE space delete up
    // front when ANY contained database would be gated. The operator can
    // still delete that database individually, where the real hold/approve/
    // apply flow applies, then retry the space delete once it's clear.
    for (const db of contained) {
      if (await this.actionGates.wouldGate(workspaceId, db.id, DELETE_RECORDS_ACTION_CLASS, source)) {
        throw new UnprocessableEntityException(
          `"${db.name}" has a workspace-declared approval gate on deleting its records, and this space delete ` +
            `would bypass it. Delete "${db.name}" on its own first (which respects the gate), then delete the space.`,
        );
      }
    }

    const gone = await this.db.transaction(async (tx) => {
      const now = new Date();
      for (const db of contained) {
        await softDeleteDatabaseCascade(tx, db.id, now);
      }
      await tx
        .update(views)
        .set({ deletedAt: now })
        .where(and(eq(views.spaceId, spaceId), isNull(views.deletedAt)));
      await tx
        .update(spaceDocuments)
        .set({ deletedAt: now })
        .where(and(eq(spaceDocuments.spaceId, spaceId), isNull(spaceDocuments.deletedAt)));
      const [row] = await tx
        .update(spaces)
        .set({ deletedAt: now })
        .where(and(eq(spaces.id, spaceId), eq(spaces.workspaceId, workspaceId)))
        .returning();
      // #1059 — who deleted the space, and what went with it. A PERSONAL space is private from admins too (personal-space.md): it is
      // never put in a workspace-wide log, so its deletion is not an audit event.
      if (row && !space.personal) {
        await recordStructuralEvent(tx, { workspaceId, kind: 'space', action: 'deleted', id: spaceId, name: space.name, extra: { databases_deleted: contained.map((d) => ({ id: d.id, name: d.name })) } });
      }
      return row;
    });
    if (!gone) throw new NotFoundException('Space not found');
    return { deleted: true, databases_deleted: contained.length };
  }

  /** #37 — deleted spaces in this workspace, for the trash view. */
  async listTrash(membership: Membership) {
    const rows = await this.db.query.spaces.findMany({
      // #1220 — another member's deleted personal space is as invisible as their live one (admins included). The
      // predicate is the same one `list()` uses, so the two can't drift.
      where: and(eq(spaces.workspaceId, membership.workspaceId), isNotNull(spaces.deletedAt), this.access.notOthersPersonal(membership)),
      orderBy: [desc(spaces.deletedAt)],
    });
    return rows.map((s) => ({ id: s.id, name: s.name, deleted_at: s.deletedAt }));
  }

  /**
   * #37 — undo `remove()` above: the space itself, every database that was
   * cascade-deleted WITH it (via `restoreDatabaseCascade`, the same
   * same-timestamp rule that function documents), and the space's own
   * views/documents (a space-level dashboard has no `databaseId`, so it is
   * matched by `spaceId` here rather than folded into a database's own
   * restore). A database independently trashed before the space was
   * deleted keeps its own, earlier `deletedAt` and is left alone — same
   * symmetry `restoreDatabaseCascade` already applies one level down.
   */
  async restore(membership: Membership, spaceId: string) {
    const { workspaceId } = membership;
    const space = await this.db.query.spaces.findFirst({
      where: and(eq(spaces.id, spaceId), eq(spaces.workspaceId, workspaceId), isNotNull(spaces.deletedAt)),
    });
    // #1220 — someone else's personal space answers exactly like an id that is not in the trash: no 403 that would confirm it exists.
    if (!space || !this.access.canSeePersonal(membership, space)) throw new NotFoundException('Space not found in trash');
    const deletedAt = space.deletedAt!;

    const containedDatabases = await this.db.query.databases.findMany({
      where: and(eq(databases.spaceId, spaceId), eq(databases.deletedAt, deletedAt)),
      columns: { id: true },
    });

    await this.db.transaction(async (tx) => {
      await tx.update(spaces).set({ deletedAt: null }).where(eq(spaces.id, spaceId));
      if (!space.personal) {
        await recordStructuralEvent(tx, { workspaceId, kind: 'space', action: 'restored', id: spaceId, name: space.name, extra: { databases_restored: containedDatabases.length } });
      }
      for (const db of containedDatabases) {
        await restoreDatabaseCascade(tx, db.id, deletedAt);
      }
      await tx
        .update(views)
        .set({ deletedAt: null })
        .where(and(eq(views.spaceId, spaceId), eq(views.deletedAt, deletedAt)));
      await tx
        .update(spaceDocuments)
        .set({ deletedAt: null })
        .where(and(eq(spaceDocuments.spaceId, spaceId), eq(spaceDocuments.deletedAt, deletedAt)));
    });
    return { restored: true, id: spaceId, databases_restored: containedDatabases.length };
  }
}
