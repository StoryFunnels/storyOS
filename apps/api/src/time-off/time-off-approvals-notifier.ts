import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, timeOffBookings, user, workspaces } from '../db/schema';
import { env } from '../config/env';
import { EmailService } from '../mail/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { NotificationType } from '../notifications/notifications.service';

type Booking = typeof timeOffBookings.$inferSelect;

/** The days of a booking in words: "2026-01-13 - 2026-01-15", "2026-01-13 (am)", or a swap's number of days off. */
export function describeDays(b: Pick<Booking, 'kind' | 'startDate' | 'endDate' | 'halfDay' | 'pairs'>): string {
  if (b.kind === 'swap') return `${b.pairs?.length ?? 0} day${b.pairs?.length === 1 ? '' : 's'} off (swap)`;
  if (b.startDate === b.endDate) return `${b.startDate}${b.halfDay ? ` (${b.halfDay})` : ''}`;
  return `${b.startDate} - ${b.endDate}`;
}

/**
 * Ticket #1436 - the three messages of Time off approvals: a request waits for you, your request was decided, and a request has waited
 * three working days. Each is an Inbox notification (bare, `refId` = the booking) AND an email, the pair every outward feature sends
 * (see TrialRemindersService). Best-effort like every notification: a failure here never fails the booking or the decision.
 * Depends on nothing of Time off but the tables, so TimeOffService can call it without a cycle.
 */
@Injectable()
export class TimeOffApprovalsNotifier {
  private readonly logger = new Logger(TimeOffApprovalsNotifier.name);
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationsService,
    private readonly email: EmailService,
  ) {}

  /** The workspace's active admins, or `except` removed. */
  async adminIds(workspaceId: string, except?: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, 'admin'), eq(memberships.status, 'active')));
    return rows.map((r) => r.id).filter((id) => id !== except);
  }

  private async send(
    workspaceId: string,
    actorId: string,
    type: NotificationType,
    stage: 'requested' | 'approved' | 'declined' | 'reminder',
    booking: Booking,
    recipients: string[],
    person: string,
    decider?: string,
    note?: string | null,
  ) {
    try {
      if (!recipients.length) return;
      const days = describeDays(booking);
      const snippet = {
        requested: `${person} asked for time off: ${days}`,
        reminder: `${person}'s time off (${days}) is still waiting for an answer`,
        approved: `${decider} approved your time off: ${days}`,
        declined: `${decider} declined your time off: ${days}${note ? ` - ${note}` : ''}`,
      }[stage];
      await this.notifications.notify({ workspaceId, actorId, type, recipients, snippet, refId: booking.id, allowSelf: true });
      const [ws] = await this.db.select({ name: workspaces.name, slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, workspaceId));
      const people = await this.db.select({ email: user.email }).from(user).where(inArray(user.id, recipients));
      const url = `${env().WEB_URL.replace(/\/$/, '')}/w/${ws?.slug ?? ''}/time-off`;
      for (const p of people) {
        await this.email.send(
          { kind: 'time-off-request', to: p.email, stage, personName: person, days, ...(decider ? { deciderName: decider } : {}), ...(note ? { note } : {}), workspaceName: ws?.name ?? 'your workspace', url },
          workspaceId,
        );
      }
    } catch (error) {
      this.logger.warn(`time off ${stage} message failed: ${String(error)}`);
    }
  }

  requested(workspaceId: string, booking: Booking, requester: { id: string; name: string }, recipients: string[]) {
    return this.send(workspaceId, requester.id, 'time_off_requested', 'requested', booking, recipients.filter((r) => r !== requester.id), requester.name);
  }

  decided(workspaceId: string, booking: Booking, decider: { id: string; name: string }, decision: 'approved' | 'declined', note: string | null) {
    return this.send(workspaceId, decider.id, 'time_off_decided', decision, booking, [booking.userId], '', decider.name, note);
  }

  reminder(workspaceId: string, booking: Booking, requesterName: string, recipients: string[]) {
    return this.send(workspaceId, 'system', 'time_off_reminder', 'reminder', booking, recipients, requesterName);
  }
}
