import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { TIME_OFF_REMINDER_WORKING_DAYS } from '@storyos/schemas';
import { env } from '../config/env';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { timeOffBookings, user } from '../db/schema';
import { TimeOffApprovalsNotifier } from './time-off-approvals-notifier';
import { holidaysOf, resolveTerms, workingDaysAfter } from './time-off-terms';
import { resolvedTermsOf } from './time-off-terms-store';

/**
 * Ticket #1436 - ONE reminder to a request's approver once it has waited 3 working days. Same shape as TrialRemindersService: an hourly
 * setInterval (not in tests; they call `sweep`), and an atomic claim (`UPDATE ... SET reminded_at = now() WHERE reminded_at IS NULL
 * AND status = 'pending' RETURNING`) before anything is sent, so two overlapping sweeps, two replicas or a restart send it once.
 *
 * Working days are the APPROVER's: their working weekdays and holidays from their resolved terms (ticket #1432's resolver), counted on
 * calendar days in UTC (there is no per-person time zone). A request made on a Monday has waited 3 working days on Thursday. With no
 * approver (theirs left), the reminder goes to every admin and the admins' working days are the built-in Monday to Friday.
 */
@Injectable()
export class TimeOffReminderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TimeOffReminderService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifier: TimeOffApprovalsNotifier,
  ) {}

  onModuleInit() {
    if (env().NODE_ENV !== 'test') this.timer = setInterval(() => void this.sweep(), 60 * 60 * 1000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass; public so tests (and a duplicate tick) can run it. Returns how many reminders it sent. */
  async sweep(now: Date = new Date()): Promise<number> {
    const today = now.toISOString().slice(0, 10);
    const candidates = await this.db
      .select()
      .from(timeOffBookings)
      .where(and(eq(timeOffBookings.status, 'pending'), isNull(timeOffBookings.remindedAt), sql`${timeOffBookings.requestedAt} IS NOT NULL`));
    let sent = 0;
    for (const b of candidates) {
      try {
        const asked = b.requestedAt!.toISOString().slice(0, 10);
        const t = b.approverId ? (await resolvedTermsOf(this.db, b.workspaceId, [b.approverId])).get(b.approverId)! : resolveTerms(undefined);
        const waited = workingDaysAfter(t, new Set(holidaysOf(t).keys()), asked, today);
        if (waited < TIME_OFF_REMINDER_WORKING_DAYS) continue;
        const claimed = await this.db
          .update(timeOffBookings)
          .set({ remindedAt: now })
          .where(and(eq(timeOffBookings.id, b.id), eq(timeOffBookings.status, 'pending'), isNull(timeOffBookings.remindedAt)))
          .returning();
        if (!claimed.length) continue; // another tick got there first
        const recipients = b.approverId ? [b.approverId] : await this.notifier.adminIds(b.workspaceId, b.userId);
        const [who] = await this.db.select({ name: user.name }).from(user).where(eq(user.id, b.userId));
        await this.notifier.reminder(b.workspaceId, claimed[0]!, who?.name ?? 'Someone', recipients);
        sent += 1;
      } catch (error) {
        this.logger.warn(`time off reminder failed for booking ${b.id}: ${String(error)}`);
      }
    }
    return sent;
  }
}
