import { clearDefaultWorkspace } from '../users/default-workspace.service';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { accessGrants, apiTokens, databases, favorites, memberships, recentOpens, recordWatchers, spaces, teamMembers, teams, user, views, viewerState } from '../db/schema';
import type { MembershipRole } from '@storyos/schemas';
import { BillingService } from '../billing/billing.service';
import { EntitlementsService } from '../billing/entitlements.service';
import { SalesSignalService } from '../billing/sales-signal.service';
import { MembershipEventsService } from '../events/membership-events.service';

/** admin/member are billable; a guest never is, at any grant role (ticket #1258). */
const BILLABLE_ROLES: MembershipRole[] = ['admin', 'member'];

@Injectable()
export class MembersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly billing: BillingService,
    private readonly entitlements: EntitlementsService,
    private readonly salesSignal: SalesSignalService,
    private readonly membershipEvents: MembershipEventsService,
  ) {}

  async list(workspaceId: string) {
    const rows = await this.db.query.memberships.findMany({
      where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active')),
    });
    if (rows.length === 0) return [];
    const users = await this.db.query.user.findMany({
      where: inArray(
        user.id,
        rows.map((m) => m.userId),
      ),
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((m) => ({
      id: m.id,
      role: m.role,
      user_id: m.userId,
      user: {
        id: m.userId,
        name: byId.get(m.userId)?.name ?? '(deactivated)',
        email: byId.get(m.userId)?.email ?? null,
        image: byId.get(m.userId)?.image ?? null,
      },
    }));
  }

  private async assertNotLastAdmin(workspaceId: string, membershipId: string) {
    const admins = await this.db.query.memberships.findMany({
      where: and(
        eq(memberships.workspaceId, workspaceId),
        eq(memberships.role, 'admin'),
        eq(memberships.status, 'active'),
      ),
    });
    if (admins.length === 1 && admins[0]!.id === membershipId) {
      throw new ConflictException('Cannot remove or demote the last admin');
    }
  }

  async update(
    workspaceId: string,
    membershipId: string,
    patch: { role?: MembershipRole },
  ) {
    const target = await this.db.query.memberships.findFirst({
      where: and(eq(memberships.id, membershipId), eq(memberships.workspaceId, workspaceId)),
    });
    if (!target) throw new NotFoundException('Member not found');

    if (patch.role && patch.role !== 'admin' && target.role === 'admin') {
      await this.assertNotLastAdmin(workspaceId, membershipId);
    }

    // MN-190: a guest promoted to member/admin newly consumes a seat. A
    // demotion (member/admin -> guest) never needs the check — it can only
    // free a seat, not claim one — and role changes within the billable set
    // (admin <-> member) don't change the count either.
    const becomingBillable =
      patch.role && !BILLABLE_ROLES.includes(target.role) && BILLABLE_ROLES.includes(patch.role);
    if (becomingBillable && !(await this.entitlements.can(workspaceId, 'add_seat'))) {
      // #650 AC2 — hooked at the EXISTING rejection, same as invites.service.ts's
      // identical block; not a new detection path.
      void this.salesSignal.maybeFire(workspaceId, 'free_seats_blocked');
      throw new HttpException(
        'Free plan is limited to 2 members — upgrade to Pro to promote another one.',
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const [updated] = await this.db
      .update(memberships)
      .set({ role: patch.role ?? target.role })
      .where(eq(memberships.id, membershipId))
      .returning();

    // #650 AC2 — the promotion just committed, so this is the real crossing
    // point (same reasoning as invites.service.ts's accept()): a billable
    // seat only counts once the membership is actually active at that role.
    if (becomingBillable) void this.salesSignal.checkSeatCrossing(workspaceId);

    if (patch.role && patch.role !== target.role) {
      await this.billing.syncSeatQuantity(workspaceId).catch(() => undefined);
      // #128: a role change re-projects the Member's row (new Role, still
      // active). No-op for the projection when the role didn't actually change.
      this.membershipEvents.emit({
        type: 'membership_changed',
        workspaceId,
        userId: target.userId,
      });
    }
    return updated!;
  }

  async remove(workspaceId: string, membershipId: string) {
    const target = await this.db.query.memberships.findFirst({
      where: and(eq(memberships.id, membershipId), eq(memberships.workspaceId, workspaceId)),
    });
    if (!target) throw new NotFoundException('Member not found');
    if (target.role === 'admin') await this.assertNotLastAdmin(workspaceId, membershipId);

    await this.db.delete(memberships).where(eq(memberships.id, membershipId));
    // Ticket #1400 - and if this workspace was their default, it no longer is.
    await clearDefaultWorkspace(this.db, target.userId, workspaceId);
    // #945 — grants are keyed by user id, not membership: without this a removed member's grants survived, and a re-invited
    // person silently got the old access back (a restricted database they had been taken off, for instance).
    await this.db.delete(accessGrants).where(and(eq(accessGrants.workspaceId, workspaceId), eq(accessGrants.userId, target.userId)));
    // Ticket #1425 — and out of every team of THIS workspace, for the same reason: a re-invited person must not silently regain a team's access.
    await this.db.delete(teamMembers).where(and(eq(teamMembers.userId, target.userId), inArray(teamMembers.teamId, this.db.select({ id: teams.id }).from(teams).where(eq(teams.workspaceId, workspaceId)))));
    // #1052 — the same for their tokens on this workspace (PATs, agent tokens, run credentials). A removed member's request is
    // refused at the membership check anyway, but the rows stayed live, so re-inviting the person brought every old token back.
    // Revoked, not deleted: revoked rows are kept so a past action's token stays readable (#543).
    await this.db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiTokens.workspaceId, workspaceId), eq(apiTokens.userId, target.userId), isNull(apiTokens.revokedAt)));

    // #973 / ADR-0019 — a removed member's per-viewer state in THIS workspace goes with the membership: their overrides (personal
    // filters, collection views, pinned tabs), favourites and watched records. Before, all of it outlived the membership and came
    // back when the person was re-invited, the same surprise #945 closed for grants. NOT notifications: whether they should survive
    // removal is an open product call (ADR-0019, "Not decided here"), so they are left as they were.
    await this.db.delete(viewerState).where(and(eq(viewerState.workspaceId, workspaceId), eq(viewerState.userId, target.userId)));
    await this.db.delete(favorites).where(and(eq(favorites.workspaceId, workspaceId), eq(favorites.userId, target.userId)));
    // Ticket #1550 - and the places they last OPENED (Home's recently used). Private to them, so it leaves with them rather than waiting for a re-invite.
    await this.db.delete(recentOpens).where(and(eq(recentOpens.workspaceId, workspaceId), eq(recentOpens.userId, target.userId)));
    await this.db.delete(recordWatchers).where(and(eq(recordWatchers.workspaceId, workspaceId), eq(recordWatchers.userId, target.userId)));

    /**
     * #291/#290 — HARD-DELETE this member's personal content.
     *
     * The ADR promises a departing member's personal docs are gone, with no
     * break-glass path. Leaving the rows behind while merely hiding them would be
     * the worst outcome: the privacy promise broken AND the content unreachable.
     *
     * Scope is deliberately narrow and is the load-bearing part: the personal SPACE
     * (its space_documents and space_folders cascade from it) and this member's
     * personal VIEWS. Never records, never databases — a personal view is a saved
     * query over SHARED data, so deleting it must not touch a single record that a
     * private board happened to point at.
     */
    // #1051 — THIS workspace's personal views only. A view carries no workspace id of its own (it hangs off a database, or a
    // space for a dashboard), and filtering on the owner alone deleted the person's personal views in EVERY workspace.
    await this.db
      .delete(views)
      .where(
        and(
          eq(views.ownerUserId, target.userId),
          or(
            inArray(views.databaseId, this.db.select({ id: databases.id }).from(databases).where(eq(databases.workspaceId, workspaceId))),
            inArray(views.spaceId, this.db.select({ id: spaces.id }).from(spaces).where(eq(spaces.workspaceId, workspaceId))),
          ),
        ),
      );
    await this.db
      .delete(spaces)
      .where(
        and(
          eq(spaces.workspaceId, workspaceId),
          eq(spaces.personal, true),
          eq(spaces.ownerUserId, target.userId),
        ),
      );

    if (BILLABLE_ROLES.includes(target.role)) {
      await this.billing.syncSeatQuantity(workspaceId).catch(() => undefined);
    }

    // #128: removal TOMBSTONES the Member row (marks it inactive), it does not
    // delete it — records assigned to this person must keep a resolvable Member.
    this.membershipEvents.emit({
      type: 'membership_removed',
      workspaceId,
      userId: target.userId,
    });

    return { deleted: true };
  }
}
