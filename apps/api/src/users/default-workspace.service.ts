import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, userPreferences } from '../db/schema';

/** The connection a caller already holds: the plain one, or a transaction. */
type Runner = Pick<Db, 'update'>;

/**
 * Ticket #1400 - drop a person's default workspace when it is THIS workspace, because their membership of it just ended. Called at every
 * place a membership is removed (a member removed, a person erased), inside the same transaction where there is one. A no-op when their
 * default is another workspace or none. (`DefaultWorkspaceService.get` also checks the membership on read, so a missed call can never
 * surface a workspace the person is not in; this keeps the row honest and means a later re-invite does not resurrect an old choice.)
 */
export async function clearDefaultWorkspace(runner: Runner, userId: string, workspaceId: string): Promise<void> {
  await runner
    .update(userPreferences)
    .set({ defaultWorkspaceId: null })
    .where(and(eq(userPreferences.userId, userId), eq(userPreferences.defaultWorkspaceId, workspaceId)));
}

/** The workspace that opens at the app root for a person (ticket #1400). */
@Injectable()
export class DefaultWorkspaceService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * The person's default workspace id, or null: none set, or the stored one is a workspace they are not an ACTIVE member of (a pending
   * invite is not membership). Read-only: a stale id is answered as null, never rewritten here.
   */
  async get(userId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: userPreferences.defaultWorkspaceId })
      .from(userPreferences)
      .innerJoin(
        memberships,
        and(eq(memberships.workspaceId, userPreferences.defaultWorkspaceId), eq(memberships.userId, userPreferences.userId), eq(memberships.status, 'active')),
      )
      .where(eq(userPreferences.userId, userId))
      .limit(1);
    return row?.id ?? null;
  }

  /**
   * Set (or, with null, clear) the default. A workspace the person is not an active member of is a 404 with the same words whether it
   * exists or not, as everywhere else in this API: the answer must not reveal which workspace ids exist. Any role may have a default,
   * a guest included: it only chooses where the app root lands among the workspaces they can already open.
   */
  async set(userId: string, workspaceId: string | null): Promise<string | null> {
    if (workspaceId !== null) {
      const member = await this.db.query.memberships.findFirst({
        where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId), eq(memberships.status, 'active')),
        columns: { id: true },
      });
      if (!member) throw new NotFoundException('Workspace not found');
    }
    await this.db
      .insert(userPreferences)
      .values({ userId, defaultWorkspaceId: workspaceId })
      .onConflictDoUpdate({ target: userPreferences.userId, set: { defaultWorkspaceId: workspaceId, updatedAt: new Date() } });
    return workspaceId;
  }
}
