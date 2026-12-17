import { HttpException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { normalizeDescription } from '@storyos/schemas';
import type { WorkspaceBranding } from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, spaces, timeOffBookings, user, workspaces } from '../db/schema';
import { recordApprovalsSwitched, recordRequestApproved } from '../time-off/time-off-audit';
import { codedException } from '../common/coded-exception';
import { EntitlementsService } from '../billing/entitlements.service';
import { MembershipEventsService } from '../events/membership-events.service';
import { WorkspaceEventsService } from '../events/workspace-events.service';
import type { Membership } from './workspace-access.guard';
import { workspaceView } from './workspace-view';

// Ticket #1446: a workspace leaves this service only as `workspaceView(row, role)` - an allowlisted view per role, with secrets
// redacted in the admin one (MN-144). The raw row, `settings` bag and internal columns included, is never returned to a caller.

@Injectable()
export class WorkspacesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly entitlements: EntitlementsService,
    private readonly membershipEvents: MembershipEventsService,
    private readonly workspaceEvents: WorkspaceEventsService,
  ) {}

  private async uniqueSlug(base: string): Promise<string> {
    const root =
      base
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 50) || 'workspace';
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? root : `${root}-${i + 1}`;
      const existing = await this.db.query.workspaces.findFirst({
        where: eq(workspaces.slug, candidate),
      });
      if (!existing) return candidate;
    }
  }

  /**
   * Creates workspace + default "General" space + admin membership,
   * atomically. MN-191: multiple workspaces is Enterprise-only for now (no
   * Account entity to group them under one billing owner — ADR-0014) — every
   * self-serve plan caps an admin at 1. Self-host has no cap at all.
   */
  async create(userId: string, input: { name: string; slug?: string; description?: string }) {
    if (!(await this.entitlements.canCreateWorkspace(userId))) {
      throw new HttpException(
        'You already have a workspace. Multiple workspaces are available on Enterprise — contact us to discuss.',
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    const slug = input.slug ?? (await this.uniqueSlug(input.name));
    const ws = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(workspaces)
        .values({ name: input.name, slug, description: normalizeDescription(input.description) ?? null })
        .returning();
      await tx.insert(spaces).values({ workspaceId: created!.id, name: 'General', slug: 'general', position: 0 });
      await tx
        .insert(memberships)
        .values({ workspaceId: created!.id, userId, role: 'admin', status: 'active' });
      return created!;
    });

    // #128: the owner's first membership provisions the Members system database
    // and projects their row. Emitted after commit (like the domain-event bus),
    // and isolated inside the bus — a projection hiccup never fails workspace
    // creation, which is the source of truth the projection catches up to.
    this.membershipEvents.emit({ type: 'membership_changed', workspaceId: ws.id, userId });

    return workspaceView(ws, 'admin');
  }

  /**
   * #332: `scopeWorkspaceId` clamps the result to a single workspace. A
   * workspace-scoped PAT (`auth.via === 'token'`) must not have discovery list
   * workspaces its credential can't address — `list_workspaces` returning
   * memberships beyond the token's ceiling falsely promised access, and every
   * such id then 404'd on `list_databases`/`list_spaces`. Full-account
   * credentials (session/oauth) pass `undefined` and keep seeing all
   * memberships. The clamp intersects with real memberships, so it never widens
   * access — a token whose workspace the user isn't (or is no longer) a member
   * of yields [].
   *
   * Ticket #1446: each workspace is answered with the VIEW of the caller's role in it (see workspace-view.ts), never the row.
   * `boundToResources` is for a token bound to particular spaces or databases: such a credential is a guest wherever it goes
   * (WorkspaceAccessGuard downgrades it the same way for `:ws` routes), so it is shown the guest view whatever role its owner
   * holds. The `role` it is told is still the person's real one, as before.
   */
  async listForUser(userId: string, scopeWorkspaceId?: string, opts: { boundToResources?: boolean } = {}) {
    const mine = await this.db.query.memberships.findMany({
      where: and(eq(memberships.userId, userId), eq(memberships.status, 'active')),
    });
    const scoped = scopeWorkspaceId
      ? mine.filter((m) => m.workspaceId === scopeWorkspaceId)
      : mine;
    if (scoped.length === 0) return [];
    const wss = await this.db.query.workspaces.findMany({
      where: inArray(
        workspaces.id,
        scoped.map((m) => m.workspaceId),
      ),
    });
    const roleByWs = new Map(scoped.map((m) => [m.workspaceId, m.role]));
    return wss.map((w) => {
      const role = roleByWs.get(w.id)!;
      return workspaceView(w, opts.boundToResources ? 'guest' : role, role);
    });
  }

  /**
   * Ticket #1446 - `GET /workspaces/:ws`: the one workspace the guard resolved, in the view of the caller's role HERE. A bound
   * token's membership already arrives downgraded to guest, with its owner's real role kept in `bound.realRole`.
   */
  async getForMembership(membership: Membership) {
    const row = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, membership.workspaceId) });
    if (!row) throw new NotFoundException('Workspace not found');
    return workspaceView(row, membership.role, membership.bound?.realRole ?? membership.role);
  }

  async update(
    id: string,
    patch: {
      name?: string;
      private_attachments?: boolean;
      agents_may_publish_skills?: boolean;
      /** #1180 — null clears it. */
      default_agent_model?: string | null;
      description?: string | null;
      /** #539 — merged over the existing value; a key omitted here is left
       * alone, one explicitly `null` clears just that key. */
      branding?: WorkspaceBranding;
      /** Time off (ticket #1403) — the team calendar's switch. */
      time_off?: boolean;
      /** Ticket #1436 - "Bookings need approval" (off by default) and the sick-leave exemption (on by default). */
      time_off_approvals?: boolean;
      time_off_sick_exempt?: boolean;
      /** Ticket #1435 - the who's-out message switch, the leave-types switch and the zone (null clears it). */
      time_off_whos_out?: boolean;
      time_off_show_leave_types?: boolean;
      time_off_timezone?: string | null;
      /** Ticket #1436 - the number of waiting requests the caller expects turning approvals off to approve. */
      approve_pending_count?: number;
    },
  ) {
    const { private_attachments, agents_may_publish_skills, default_agent_model, description, branding, time_off, time_off_approvals, time_off_sick_exempt, time_off_whos_out, time_off_show_leave_types, time_off_timezone, approve_pending_count, ...rest } = patch;
    // Ticket #1436 - refuse BEFORE anything is written: turning approvals off approves what is waiting, and only with the count in hand.
    if (time_off_approvals === false) {
      const [cur] = await this.db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, id));
      if ((cur?.settings as Record<string, unknown> | undefined)?.['time_off_approvals'] === true) {
        const [{ n } = { n: 0 }] = await this.db.select({ n: sql<number>`count(*)::int` }).from(timeOffBookings).where(and(eq(timeOffBookings.workspaceId, id), eq(timeOffBookings.status, 'pending')));
        if (n > 0 && approve_pending_count !== n) {
          throw codedException(409, 'time_off_pending_confirm', `${n} pending request${n === 1 ? '' : 's'} will be approved. Send approve_pending_count: ${n} to confirm.`, { pending_count: n });
        }
      }
    }
    const set: { name?: string; settings?: Record<string, unknown>; description?: string | null } = {
      ...rest,
      // #400: normalized here, not in the zod schema — templates and the
      // onboarding flow call this service directly and never see the DTO.
      // `undefined` is preserved as "leave alone"; `null` clears it.
      ...(description !== undefined ? { description: normalizeDescription(description) } : {}),
    };
    // Same read-modify-write as the integration settings blobs (slack/github/linear
    // services): `settings` is a shared jsonb bag, so a flag write must merge over
    // the current value rather than clobber it.
    if (private_attachments !== undefined || agents_may_publish_skills !== undefined || default_agent_model !== undefined || branding !== undefined || time_off !== undefined || time_off_approvals !== undefined || time_off_sick_exempt !== undefined || time_off_whos_out !== undefined || time_off_show_leave_types !== undefined || time_off_timezone !== undefined) {
      const current = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, id) });
      const currentSettings = (current?.settings as Record<string, unknown>) ?? {};
      const kept = { ...currentSettings };
      if (time_off_timezone === null) delete kept['time_off_timezone'];
      if (default_agent_model !== undefined) delete kept['default_agent_model']; // null clears it, a string replaces it (below)
      set.settings = {
        ...kept,
        ...(default_agent_model ? { default_agent_model } : {}),
        ...(private_attachments !== undefined ? { private_attachments } : {}),
        ...(agents_may_publish_skills !== undefined ? { agents_may_publish_skills } : {}),
        ...(time_off !== undefined ? { time_off } : {}),
        ...(time_off_approvals !== undefined ? { time_off_approvals } : {}),
        ...(time_off_sick_exempt !== undefined ? { time_off_sick_exempt } : {}),
        ...(time_off_whos_out !== undefined ? { time_off_whos_out } : {}),
        ...(time_off_show_leave_types !== undefined ? { time_off_show_leave_types } : {}),
        ...(time_off_timezone ? { time_off_timezone } : {}),
        // #539 — a SUB-merge, not a replace: patching just `accent_color`
        // must not clear an already-set `logo_url`, the same "field omitted =
        // untouched" rule the outer patch itself follows.
        ...(branding !== undefined
          ? { branding: { ...((currentSettings['branding'] as WorkspaceBranding) ?? {}), ...branding } }
          : {}),
      };
    }
    // Ticket #1436 - what the two approval switches did, for the audit event (only a CHANGE is recorded).
    const was = ((await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, id), columns: { settings: true } }))?.settings ?? {}) as Record<string, unknown>;
    const [ws] = await this.db
      .update(workspaces)
      .set(set)
      .where(eq(workspaces.id, id))
      .returning();
    await this.afterApprovalSwitches(id, was, { time_off_approvals, time_off_sick_exempt });
    // Ticket #1421 — after the write: the Time off projection reads the switch back, so it must already be stored.
    if (time_off !== undefined) this.workspaceEvents.emit({ type: 'time_off_switched', workspaceId: id });
    // Only an admin reaches PATCH (`@MinRole('admin')`), so the answer is the admin view: the same shape GET gives that admin.
    return workspaceView(ws!, 'admin');
  }

  /**
   * Ticket #1436 - turning "Bookings need approval" OFF approves every request still waiting (decided by nobody: `decided_by` null),
   * so off is exactly today's behaviour and nothing is left pending where no one can see it; the Time off database follows through the
   * switch event. Either switch, when it really changed, is one audit event.
   */
  private async afterApprovalSwitches(
    workspaceId: string,
    was: Record<string, unknown>,
    now: { time_off_approvals?: boolean; time_off_sick_exempt?: boolean },
  ) {
    const approvalsWas = was['time_off_approvals'] === true;
    const sickWas = was['time_off_sick_exempt'] !== false;
    const approvals = now.time_off_approvals !== undefined && now.time_off_approvals !== approvalsWas ? now.time_off_approvals : undefined;
    const sick = now.time_off_sick_exempt !== undefined && now.time_off_sick_exempt !== sickWas ? now.time_off_sick_exempt : undefined;
    if (approvals === undefined && sick === undefined) return;
    let approvedPending = 0;
    if (approvals === false) {
      const waiting = await this.db
        .select({ id: timeOffBookings.id, userId: timeOffBookings.userId, kind: timeOffBookings.kind, requestNote: timeOffBookings.requestNote, name: user.name })
        .from(timeOffBookings)
        .innerJoin(user, eq(user.id, timeOffBookings.userId))
        .where(and(eq(timeOffBookings.workspaceId, workspaceId), eq(timeOffBookings.status, 'pending')));
      const done = await this.db
        .update(timeOffBookings)
        .set({ status: 'approved', approverId: null, requestedAt: null, remindedAt: null, decidedBy: null, decidedAt: null, decisionNote: null })
        .where(and(eq(timeOffBookings.workspaceId, workspaceId), eq(timeOffBookings.status, 'pending')))
        .returning({ id: timeOffBookings.id });
      const ids = new Set(done.map((d) => d.id));
      // One audit event PER request approved by the switch (the actor is the admin who flipped it), never a lone summary.
      for (const w of waiting.filter((x) => ids.has(x.id))) {
        await recordRequestApproved(this.db, { workspaceId, object: { kind: 'person', id: w.userId, name: w.name }, extra: { booking: { id: w.id, kind: w.kind }, note: null, request_note: w.requestNote, auto: true } });
      }
      approvedPending = done.length;
    }
    await recordApprovalsSwitched(this.db, {
      workspaceId,
      object: { kind: 'workspace', id: workspaceId, name: 'Time off approvals' },
      extra: { ...(approvals !== undefined ? { approvals, approved_pending: approvedPending } : {}), ...(sick !== undefined ? { sick_exempt: sick } : {}) },
    });
    this.workspaceEvents.emit({ type: 'time_off_switched', workspaceId });
  }

  /** #1180 — the workspace's default model for agents on a Runner, or null (= pass nothing: the customer's own tool default). */
  async defaultAgentModel(workspaceId: string): Promise<string | null> {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId), columns: { settings: true } });
    const v = (ws?.settings as Record<string, unknown> | undefined)?.['default_agent_model'];
    return typeof v === 'string' && v !== '' ? v : null;
  }

  /** #201: is private-attachments mode on for this workspace? Defaults to off
   * (current capability-URL behavior) when unset. */
  async privateAttachmentsEnabled(workspaceId: string): Promise<boolean> {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    return Boolean((ws?.settings as Record<string, unknown> | undefined)?.private_attachments);
  }

  /** #539 — an operator's own brand on the public portal page. Defaults to
   * both null (unbranded) rather than throwing/erroring when a workspace has
   * never set either — every existing shared-view page keeps rendering
   * exactly as it does today until an operator opts in. */
  async branding(workspaceId: string): Promise<WorkspaceBranding> {
    const ws = await this.db.query.workspaces.findFirst({
      where: eq(workspaces.id, workspaceId),
      columns: { settings: true },
    });
    const stored = (ws?.settings as Record<string, unknown> | undefined)?.['branding'] as
      | WorkspaceBranding
      | undefined;
    return { logo_url: stored?.logo_url ?? null, accent_color: stored?.accent_color ?? null };
  }
}
