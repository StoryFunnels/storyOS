import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, recentOpens, records, spaceDocuments, spaces, views } from '../db/schema';
import { AccessService } from '../access/access.service';
import { RecordsService } from '../records/records.service';
import type { Membership } from '../workspaces/workspace-access.guard';

/**
 * Ticket #1550 - the places a person OPENED last: Home's "recently used". Read docs/architecture/home-api.md before changing the rules.
 *
 * `GET /recent` answers "what did I CHANGE" (it reads the activity trail); this answers "what did I OPEN" - databases, views, documents
 * and records - which nothing recorded before. The load-bearing rules, each pinned by test/recent-opens.test.ts:
 *
 * 1. PRIVATE. Every query below is keyed on the caller's own user id and workspace; nothing here is reachable by an admin, a token, the
 *    audit log, the activity feed or an export (the routes are `@SessionOnly`, the table is in no export, no event is ever written).
 * 2. What is stored is only (person, place, when). NO name or title: a name is read live, so a rename, or losing access, can never show a
 *    stale one.
 * 3. A place is shown only if the caller can read it NOW. Every entry is resolved against the viewer's CURRENT access on every read
 *    (deleted, trashed, unshared, someone else's personal view - all simply absent); one stale entry never fails the list.
 * 4. One entry per place (primary key), the latest opening only, at most RECENT_OPENS_KEEP per person and workspace; older ones are pruned.
 * 5. Opening is not a write per page view: see RECENT_OPENS_THROTTLE_MINUTES.
 */

export const RECENT_OPEN_KINDS = ['database', 'view', 'document', 'record'] as const;
export type RecentOpenKind = (typeof RECENT_OPEN_KINDS)[number];

/** The most places remembered per person and workspace. Home shows a handful; 50 survives a day of hopping without the table growing. */
export const RECENT_OPENS_KEEP = 50;

/**
 * An opening is NOT written again while the place is still the person's newest entry and was opened less than this long ago.
 *
 * Why 5: a person working inside one place (editing a record, flicking between a database and its record, a page that re-reports on
 * focus) reports it again and again, and each report would be a write for no visible change - the list shows names, not times, so a
 * newest entry that is a few minutes old reads the same. It is NOT a plain "skip if under 5 minutes": opening A, then B, then A again
 * within 5 minutes must put A back on top, so a place that is not currently the newest is always written. The first report of a place
 * after 5 minutes (or after any other place was opened) writes.
 */
export const RECENT_OPENS_THROTTLE_MINUTES = 5;

/** What the caller may see about one place, resolved from live data. */
export interface OpenedPlace {
  kind: RecentOpenKind;
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  /** A view's type (table, board, ...); null for the other kinds. */
  view_type: string | null;
  /** A record's number in its database; null for the other kinds. */
  number: number | null;
  /** The database the place lives in (a view of a database, a record); null for a database itself, a document, or a dashboard. */
  database: { id: string; name: string } | null;
  space: { id: string; name: string };
}

type Resolved = { place: OpenedPlace | null; exists: boolean };

const key = (kind: string, id: string) => `${kind}:${id}`;

@Injectable()
export class RecentOpensService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
    private readonly recordsService: RecordsService,
  ) {}

  /**
   * Remember that the caller opened a place. 404 (the same answer whether it does not exist or they may not read it) when they cannot
   * read it: nothing is stored for a place the person cannot see. `recorded: false` is the throttle skipping a repeat, not an error.
   */
  async record(membership: Membership, kind: RecentOpenKind, id: string): Promise<{ recorded: boolean }> {
    const resolved = (await this.resolve(membership, [{ kind, id }])).get(key(kind, id));
    if (!resolved?.place) throw new NotFoundException('Not found');

    const written = await this.db
      .insert(recentOpens)
      .values({ workspaceId: membership.workspaceId, userId: membership.userId, kind, targetId: id })
      .onConflictDoUpdate({
        target: [recentOpens.workspaceId, recentOpens.userId, recentOpens.kind, recentOpens.targetId],
        set: { openedAt: sql`now()` },
        // The throttle: update only when the stored opening is old, or when something newer has been opened since (this place is not on top).
        setWhere: sql`${recentOpens.openedAt} < now() - make_interval(mins => ${RECENT_OPENS_THROTTLE_MINUTES})
          OR EXISTS (SELECT 1 FROM recent_opens newer WHERE newer.workspace_id = recent_opens.workspace_id AND newer.user_id = recent_opens.user_id
                       AND newer.opened_at > recent_opens.opened_at)`,
      })
      .returning({ openedAt: recentOpens.openedAt });
    if (written.length === 0) return { recorded: false };

    // Keep the newest RECENT_OPENS_KEEP; the rest are forgotten. Runs only when a row was actually written.
    await this.db.execute(sql`
      DELETE FROM recent_opens
      WHERE workspace_id = ${membership.workspaceId}::uuid AND user_id = ${membership.userId}
        AND (kind, target_id) IN (
          SELECT kind, target_id FROM recent_opens
          WHERE workspace_id = ${membership.workspaceId}::uuid AND user_id = ${membership.userId}
          ORDER BY opened_at DESC, kind, target_id
          OFFSET ${RECENT_OPENS_KEEP})`);
    return { recorded: true };
  }

  /** The caller's own recently opened places, newest first, each resolved against what they can read NOW. */
  async list(membership: Membership, limit: number) {
    const rows = await this.db
      .select({ kind: recentOpens.kind, targetId: recentOpens.targetId, openedAt: recentOpens.openedAt })
      .from(recentOpens)
      .where(and(eq(recentOpens.workspaceId, membership.workspaceId), eq(recentOpens.userId, membership.userId)))
      .orderBy(desc(recentOpens.openedAt), recentOpens.kind, recentOpens.targetId)
      .limit(RECENT_OPENS_KEEP);

    const resolved = await this.resolve(membership, rows.map((r) => ({ kind: r.kind as RecentOpenKind, id: r.targetId })));

    // A row whose place no longer exists AT ALL (hard-deleted) is dead weight: forget it. A place that is only hidden (trashed, or
    // not shared with this person right now) is kept - restoring or re-sharing brings it back, and the cap ages it out otherwise.
    const gone = rows.filter((r) => resolved.get(key(r.kind, r.targetId))?.exists === false);
    if (gone.length > 0) {
      await this.db.execute(sql`
        DELETE FROM recent_opens
        WHERE workspace_id = ${membership.workspaceId}::uuid AND user_id = ${membership.userId}
          AND (kind, target_id) IN (${sql.join(gone.map((g) => sql`(${g.kind}, ${g.targetId}::uuid)`), sql`, `)})`);
    }

    const items = rows
      .map((r) => ({ opened_at: r.openedAt, place: resolved.get(key(r.kind, r.targetId))?.place ?? null }))
      .filter((r): r is { opened_at: Date; place: OpenedPlace } => r.place !== null)
      .slice(0, limit)
      .map((r) => ({ ...r.place, opened_at: r.opened_at }));
    // #884 - a guest sees the local title of a record whose computed title reads data they cannot.
    const recordItems = items.filter((i) => i.kind === 'record').map((i) => ({ id: i.id, title: i.name, ref: i }));
    await this.recordsService.narrowTitles(membership, recordItems);
    for (const r of recordItems) r.ref.name = r.title || 'Untitled';
    return { items };
  }

  /**
   * Resolve entries to what the viewer may see, in a fixed number of queries per kind (never one per entry).
   *
   * `exists: false` means the place is not in this workspace at all; `place: null` with `exists: true` means it is there but the
   * viewer must not see it (trashed, its database or space trashed, someone else's personal view or personal space, no access).
   * One rule per kind, each the one the place's own read route applies:
   *   database - `effectiveForDatabase` (a guest sees only what was granted); never inside someone else's personal space.
   *   view     - a personal view only to its owner; a database's view needs that database; a dashboard needs the space's door
   *              (`canSeePersonal` + `visibleSpaceIds`, NEVER `assertSpace`: a guest with a database-only grant sees the space).
   *   document - `effectiveForSpace` (what `assertSpace(viewer)` is) in a space the viewer may see.
   *   record   - `effectiveForRecord`, which also honours a guest's record-scoped grant.
   */
  private async resolve(membership: Membership, entries: Array<{ kind: RecentOpenKind; id: string }>): Promise<Map<string, Resolved>> {
    const out = new Map<string, Resolved>();
    const ids = (kind: RecentOpenKind) => [...new Set(entries.filter((e) => e.kind === kind).map((e) => e.id))];
    const ws = membership.workspaceId;
    const visibleSpaces = await this.access.visibleSpaceIds(membership);
    const spaceOk = (s: { personal: boolean; ownerUserId: string | null; deletedAt: Date | null }) =>
      s.deletedAt === null && this.access.canSeePersonal(membership, s);

    const dbIds = ids('database');
    if (dbIds.length) {
      const rows = await this.db
        .select({ d: databases, s: spaces })
        .from(databases)
        .innerJoin(spaces, eq(spaces.id, databases.spaceId))
        .where(and(eq(databases.workspaceId, ws), inArray(databases.id, dbIds)));
      const live = rows.filter((r) => r.d.deletedAt === null && spaceOk(r.s));
      const roles = await this.access.effectiveForDatabases(membership, live.map((r) => ({ id: r.d.id, spaceId: r.d.spaceId })));
      for (const r of rows) {
        const readable = live.includes(r) && roles.get(r.d.id) != null;
        out.set(key('database', r.d.id), {
          exists: true,
          place: readable
            ? { kind: 'database', id: r.d.id, name: r.d.name, icon: r.d.icon, color: r.d.color, view_type: null, number: null, database: null, space: { id: r.s.id, name: r.s.name } }
            : null,
        });
      }
    }

    const viewIds = ids('view');
    if (viewIds.length) {
      const rows = await this.db
        .select({ v: views, d: databases, s: spaces })
        .from(views)
        .leftJoin(databases, eq(databases.id, views.databaseId))
        .innerJoin(spaces, sql`${spaces.id} = coalesce(${views.spaceId}, ${databases.spaceId})`)
        .where(and(eq(spaces.workspaceId, ws), inArray(views.id, viewIds)));
      const dbOnes = rows.filter((r) => r.d && r.v.deletedAt === null && r.d.deletedAt === null && spaceOk(r.s));
      const roles = await this.access.effectiveForDatabases(membership, dbOnes.map((r) => ({ id: r.d!.id, spaceId: r.d!.spaceId })));
      for (const r of rows) {
        const mine = r.v.ownerUserId === null || r.v.ownerUserId === membership.userId;
        let readable = mine && r.v.deletedAt === null && spaceOk(r.s);
        if (readable && r.d) readable = r.d.deletedAt === null && roles.get(r.d.id) != null;
        if (readable && !r.d) readable = visibleSpaces === null || visibleSpaces.has(r.s.id);
        out.set(key('view', r.v.id), {
          exists: true,
          place: readable
            ? {
                kind: 'view',
                id: r.v.id,
                name: r.v.name,
                icon: null,
                color: null,
                view_type: r.v.type,
                number: null,
                database: r.d ? { id: r.d.id, name: r.d.name } : null,
                space: { id: r.s.id, name: r.s.name },
              }
            : null,
        });
      }
    }

    const docIds = ids('document');
    if (docIds.length) {
      const rows = await this.db
        .select({ doc: spaceDocuments, s: spaces })
        .from(spaceDocuments)
        .innerJoin(spaces, eq(spaces.id, spaceDocuments.spaceId))
        .where(and(eq(spaceDocuments.workspaceId, ws), inArray(spaceDocuments.id, docIds)));
      const roleBySpace = new Map<string, boolean>();
      for (const r of rows) {
        if (!roleBySpace.has(r.s.id)) roleBySpace.set(r.s.id, spaceOk(r.s) && (await this.access.effectiveForSpace(membership, r.s.id)) !== null);
      }
      for (const r of rows) {
        const readable = r.doc.deletedAt === null && roleBySpace.get(r.s.id) === true;
        out.set(key('document', r.doc.id), {
          exists: true,
          place: readable
            ? { kind: 'document', id: r.doc.id, name: r.doc.title || 'Untitled', icon: r.doc.icon, color: null, view_type: null, number: null, database: null, space: { id: r.s.id, name: r.s.name } }
            : null,
        });
      }
    }

    const recIds = ids('record');
    if (recIds.length) {
      const rows = await this.db
        .select({ r: { id: records.id, title: records.title, number: records.number, databaseId: records.databaseId, deletedAt: records.deletedAt }, d: databases, s: spaces })
        .from(records)
        .innerJoin(databases, eq(databases.id, records.databaseId))
        .innerJoin(spaces, eq(spaces.id, databases.spaceId))
        .where(and(eq(databases.workspaceId, ws), inArray(records.id, recIds)));
      const live = rows.filter((r) => r.r.deletedAt === null && r.d.deletedAt === null && spaceOk(r.s));
      const roles = await this.access.effectiveForRecords(membership, live.map((r) => ({ id: r.r.id, databaseId: r.d.id, spaceId: r.d.spaceId })));
      for (const r of rows) {
        const readable = live.includes(r) && roles.get(r.r.id) != null;
        out.set(key('record', r.r.id), {
          exists: true,
          place: readable
            ? {
                kind: 'record',
                id: r.r.id,
                name: r.r.title,
                icon: null,
                color: null,
                view_type: null,
                number: r.r.number,
                database: { id: r.d.id, name: r.d.name },
                space: { id: r.s.id, name: r.s.name },
              }
            : null,
        });
      }
    }

    for (const e of entries) if (!out.has(key(e.kind, e.id))) out.set(key(e.kind, e.id), { exists: false, place: null });
    return out;
  }
}
