import { and, eq, inArray } from 'drizzle-orm';
import type { TimeOffTerms } from '@storyos/schemas';
import type { Db } from '../db/client';
import { timeOffTerms, timeOffWorkspaceTerms } from '../db/schema';
import { resolveTerms, type StoredTerms } from './time-off-terms';

/**
 * Ticket #1432 - reading terms from the database. A free function over `Db`, not a service method, so the Time off projection (which
 * the calendar service itself depends on) can use the same resolver without a circular provider.
 */
export function storedOf(r: {
  country: string | null;
  allowanceDays: number | null;
  workingWeekdays: number[] | null;
  carryOver: boolean | null;
  approverId?: string | null;
  addedHolidays: Array<{ date: string; name?: string }> | null;
  removedHolidays: string[] | null;
}): StoredTerms {
  return {
    country: r.country,
    allowanceDays: r.allowanceDays,
    workingWeekdays: r.workingWeekdays,
    carryOver: r.carryOver,
    approverId: r.approverId ?? null,
    addedHolidays: r.addedHolidays,
    removedHolidays: r.removedHolidays,
  };
}

/** The terms people have set for themselves (a person with none is absent). */
export async function storedTermsOf(db: Db, workspaceId: string, userIds?: string[]): Promise<Map<string, StoredTerms>> {
  const rows = await db
    .select()
    .from(timeOffTerms)
    .where(and(eq(timeOffTerms.workspaceId, workspaceId), ...(userIds ? [inArray(timeOffTerms.userId, userIds)] : [])));
  return new Map(rows.map((r) => [r.userId, storedOf(r)]));
}

/** The workspace's own default as stored (undefined when nothing is set). */
export async function storedWorkspaceTerms(db: Db, workspaceId: string): Promise<StoredTerms | undefined> {
  const [row] = await db.select().from(timeOffWorkspaceTerms).where(eq(timeOffWorkspaceTerms.workspaceId, workspaceId));
  return row ? storedOf(row) : undefined;
}

/**
 * THE entry point for "what are these people's terms": each person's own terms with the workspace default behind them, resolved by
 * `resolveTerms` (person, else workspace, else built-in). Every id in `userIds` is in the map. Approvals (ticket #1436) call this.
 */
export async function resolvedTermsOf(db: Db, workspaceId: string, userIds: string[]): Promise<Map<string, TimeOffTerms>> {
  const [own, workspace] = await Promise.all([storedTermsOf(db, workspaceId, userIds), storedWorkspaceTerms(db, workspaceId)]);
  return new Map(userIds.map((id) => [id, resolveTerms(own.get(id), workspace)]));
}
