import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { and, eq, or, sql } from 'drizzle-orm';
import { runWithCredential, runWithEventOrigin } from '../common/credential-context';
import { env } from '../config/env';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, workspaces } from '../db/schema';
import { MembershipEventsService } from '../events/membership-events.service';
import { WorkspaceEventsService } from '../events/workspace-events.service';
import { TimeOffDbService } from './time-off-db.service';

/**
 * Ticket #1421 — runs the Time off projection (`TimeOffDbService.reconcile`) whenever what it reads may have changed: a booking
 * written (TimeOffService calls `dispatch`), the switch (`time_off_switched`), and any membership change (someone joined, left,
 * changed role or was erased — the calendar shows only current admins and members). On boot it reconciles every workspace that has
 * Time off on or still has its database, so a deploy brings existing bookings in and an interrupted run finishes.
 *
 * Serialised per workspace like the Members projection, and coalesced: a run that is queued and not yet started already covers any
 * later change, so a burst of saves costs one or two runs, not one each. A failure is a warning, never an error for the write that
 * caused it: the bookings are the truth and the next run catches up.
 */
@Injectable()
export class TimeOffProjectionSubscriber implements OnModuleInit {
  private readonly logger = new Logger(TimeOffProjectionSubscriber.name);
  private readonly chains = new Map<string, Promise<void>>();
  private readonly queued = new Set<string>();
  /** The last run's failure per workspace, until a run succeeds: an erasure must not report success over it (#418). */
  private readonly failed = new Map<string, unknown>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly projection: TimeOffDbService,
    private readonly workspaceEvents: WorkspaceEventsService,
    private readonly membershipEvents: MembershipEventsService,
  ) {}

  onModuleInit(): void {
    this.workspaceEvents.subscribe((e) => this.dispatch(e.workspaceId));
    this.membershipEvents.subscribe((e) => this.dispatch(e.workspaceId));
    if (env().NODE_ENV !== 'test') {
      void this.backfillAll().catch((error) => this.logger.warn(`Time off boot reconcile failed: ${String(error)}`));
    }
  }

  dispatch(workspaceId: string): void {
    if (this.queued.has(workspaceId)) return;
    this.queued.add(workspaceId);
    const next = (this.chains.get(workspaceId) ?? Promise.resolve())
      .then(async () => {
        this.queued.delete(workspaceId);
        // Not the request's credential or event origin: the run is the system's, not the token or Runner run of whoever booked a day.
        await runWithCredential(null, () => runWithEventOrigin(null, () => this.projection.reconcile(workspaceId)));
        this.failed.delete(workspaceId);
      })
      .catch((error) => {
        this.failed.set(workspaceId, error);
        this.logger.warn(`Time off projection failed for workspace ${workspaceId}: ${String(error)}`);
      })
      .finally(() => {
        if (this.chains.get(workspaceId) === next) this.chains.delete(workspaceId);
      });
    this.chains.set(workspaceId, next);
  }

  /**
   * Waits for the workspace's queued runs (tests, and both erasures, which must not return before the rows are gone). With `rethrow`,
   * a failed last run is thrown instead of swallowed: an erasure that left a person's days behind must not answer success.
   */
  async settle(workspaceId: string, rethrow = false): Promise<void> {
    while (this.chains.has(workspaceId)) await this.chains.get(workspaceId);
    if (rethrow && this.failed.has(workspaceId)) throw this.failed.get(workspaceId);
  }

  private async backfillAll(): Promise<void> {
    const rows = await this.db
      .selectDistinct({ id: workspaces.id })
      .from(workspaces)
      .leftJoin(databases, and(eq(databases.workspaceId, workspaces.id), eq(databases.systemKey, 'time_off')))
      .where(or(sql`${workspaces.settings}->>'time_off' = 'true'`, sql`${databases.id} IS NOT NULL`));
    for (const { id } of rows) {
      this.dispatch(id);
      await this.settle(id);
    }
  }
}
