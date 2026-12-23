import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, lt, asc } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { recordStatusChanges } from '../db/schema';

export type StatusTransition = {
  recordId: string;
  fieldId: string;
  fromOptionId: string | null;
  toOptionId: string | null;
  fromLabel: string | null;
  toLabel: string | null;
  fromCategory: string | null;
  toCategory: string | null;
  at: Date;
  source: string;
  origin: string;
};

/**
 * Ticket #1511 — the INTERNAL read side of `record_status_changes`, for the progress widgets (ticket #1512). Nothing routes to it: no
 * controller injects it, so this ticket adds no endpoint and exposes no history. Callers pass ids they have ALREADY checked access to
 * (the database and its records); like every service below the controller, it does not re-check.
 *
 * The two questions it is shaped for, and the index each one uses (see the table's doc in db/schema.ts):
 *   - "when did THIS record enter its current status": newest row of (record, field), via the unique key (record_id, field_id, at, ...);
 *   - "the transitions of database X in a window": `record_status_changes_db_field_at_idx` (database_id, field_id, at).
 */
@Injectable()
export class StatusHistoryService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * When the record entered the status it holds NOW, or `null` = UNKNOWN. Never a guess and never "now" or zero: null when the record
   * has no row for the field, and also when its newest row does not END at the current option (a status written by a path that
   * records nothing would otherwise be reported with a stale entry time).
   */
  async enteredCurrentStatusAt(recordId: string, fieldId: string, currentOptionId: string | null): Promise<Date | null> {
    if (currentOptionId === null) return null;
    const [latest] = await this.db
      .select({ to: recordStatusChanges.toOptionId, at: recordStatusChanges.at })
      .from(recordStatusChanges)
      .where(and(eq(recordStatusChanges.recordId, recordId), eq(recordStatusChanges.fieldId, fieldId)))
      .orderBy(desc(recordStatusChanges.at))
      .limit(1);
    return latest && latest.to === currentOptionId ? latest.at : null;
  }

  /** The transitions of one database's status field with `from <= at < to`, oldest first. */
  async transitionsInWindow(databaseId: string, fieldId: string, window: { from: Date; to: Date }, limit = 50_000): Promise<StatusTransition[]> {
    return this.db
      .select({
        recordId: recordStatusChanges.recordId,
        fieldId: recordStatusChanges.fieldId,
        fromOptionId: recordStatusChanges.fromOptionId,
        toOptionId: recordStatusChanges.toOptionId,
        fromLabel: recordStatusChanges.fromLabel,
        toLabel: recordStatusChanges.toLabel,
        fromCategory: recordStatusChanges.fromCategory,
        toCategory: recordStatusChanges.toCategory,
        at: recordStatusChanges.at,
        source: recordStatusChanges.source,
        origin: recordStatusChanges.origin,
      })
      .from(recordStatusChanges)
      .where(
        and(
          eq(recordStatusChanges.databaseId, databaseId),
          eq(recordStatusChanges.fieldId, fieldId),
          gte(recordStatusChanges.at, window.from),
          lt(recordStatusChanges.at, window.to),
        ),
      )
      .orderBy(asc(recordStatusChanges.at))
      .limit(limit);
  }
}
