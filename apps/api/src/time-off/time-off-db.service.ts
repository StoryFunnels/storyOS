import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import {
  databases as databasesTable,
  fields as fieldsTable,
  memberships,
  recordLinks,
  records as recordsTable,
  relations as relationsTable,
  selectOptions,
  timeOffBookings,
  user,
  views as viewsTable,
  workspaces,
} from '../db/schema';
import type { Membership } from '../workspaces/workspace-access.guard';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { MembersDbService } from '../members/members-db.service';
import { RecordsService } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { ViewsService } from '../views/views.service';
import { READ_ONLY_SYSTEM_WRITERS } from '../common/system-databases';
import { daysOf } from './time-off.service';
import { dayId, kindShownTo } from './leave-visibility';
import { countedDays, holidaysOf, resolveTerms } from './time-off-terms';
import { resolvedTermsOf } from './time-off-terms-store';

/** What the database is called when it is provisioned. Never how it is found: that is the `time_off` system key. */
export const TIME_OFF_DB_NAME = 'Time off';

/**
 * Every write this projection makes is the system's, never a person's (the Members projection's convention, ADR-0017), and it is the
 * one actor `AccessService.assertSystemWriter` lets write the Time off database and its links.
 */
export const TIME_OFF_PROJECTION_ACTOR = READ_ONLY_SYSTEM_WRITERS.time_off!;

const VACATION = 'Vacation';
/**
 * Ticket #1458 - the ONLY kinds the database may hold. Every other leave (sick, unpaid, a named leave type, a swap's day off) is `Away`:
 * the day is on the calendar, the reason is not. The database is one set of records read by every member, guest, export, search and
 * agent, so there is no viewer to mask for; what is written here is what everyone reads. The real kind stays in `time_off_bookings`.
 */
const AWAY = 'Away';
/** Who `kindShownTo` is asked about: a member who is neither the owner nor an admin, so it answers what a teammate may know. */
const STRANGER = { userId: '', role: 'member' };
/** A SQL text[] of `items`, for `LIKE ANY (...)`: one bound parameter per item, nothing interpolated into the statement. */
const list = (items: string[]) => sql`ARRAY[${sql.join(items.map((i) => sql`${i}`), sql`, `)}]::text[]`;
/** Options a database provisioned before ticket #1458 still carries. Each names a kind; `pruneKindOptions` removes them once no record uses them. */
const LEGACY_KINDS = ['Day off', 'Sick', 'Unpaid', 'Other'];
/** Ticket #1436: the Status column's options. The column exists only while "Bookings need approval" is on. */
const PENDING = 'Pending';
const APPROVED = 'Approved';
const DECLINED = 'Declined';

/** One record the database should hold: a whole vacation, or one day off of a swap. `key` is the projection key. */
interface Entry {
  key: string;
  userId: string;
  title: string;
  kind: string;
  start: string;
  end: string;
  workingDays: number | null;
  /** Ticket #1436: 'Pending' | 'Approved' | 'Declined' - written only while approvals are on. */
  status: string;
}

/**
 * Ticket #1421 — Time off in the workspace's people model. While Time off is on (`settings.time_off`), the workspace has a "Time
 * off" system database (`system_key = 'time_off'`) in the space that holds Members: a ONE-WAY projection of `time_off_bookings`,
 * the same shape as the Members projection (ADR-0017). Each record's Person links to the person's Members row, and Members gets the
 * reverse "Time off" field, so a person's record lists their days.
 *
 * `time_off_bookings` is the one source of truth (Ievgen and Anton, 2026-12-10: one store, never two that drift). The database is
 * read-only to every person — `AccessService` caps their role on it at viewer, and links into it from the Members side are refused
 * (`READ_ONLY_SYSTEM_KEYS`) — and `reconcile` rebuilds it from the table on every booking change, the switch, a membership change,
 * an erasure and API start, so whatever slipped past is put back. Turning Time off off removes the database and the reverse field.
 *
 * A vacation is one record (Start..End, Working days). Every other leave is "Away" (ticket #1458: see AWAY): a sick, unpaid or named
 * leave is one record (Start..End), and a swap is one record per day off (Start = End = the day off, the day worked instead is not
 * projected): a swap's days off are rarely next to each other, and one record spanning them would show days nobody is away. Only
 * current admins and members are projected, exactly the people the calendar page shows.
 *
 * Ticket #1458 - THE KIND IS MASKED WHEN THE DATABASE IS WRITTEN, for every reader alike. Sick leave is health data, and this database is
 * ordinary records: every member and guest reads it through the list, query, search, export, aggregates, relation chips, history,
 * webhooks and MCP. A database with no per-viewer masking can only be safe by never holding the secret, so `kindShownTo` (the one place
 * that decides what a teammate may know, ticket #1455) is asked once with a plain member who is not the owner, and its answer is what
 * is stored. The person themself and an admin read the real kind where it is masked per viewer: the Time off page and MCP `time_off`.
 * A record whose kind changes is REPLACED, not updated: an in-place update would keep the old kind in the record's history.
 */
@Injectable()
export class TimeOffDbService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly databasesService: DatabasesService,
    private readonly fields: FieldsService,
    private readonly records: RecordsService,
    private readonly relations: RelationsService,
    private readonly views: ViewsService,
    private readonly membersDb: MembersDbService,
  ) {}

  /** The workspace's Time off database by its KEY (never its name), soft-deleted included: the key stays unique while trashed. */
  findDb(workspaceId: string) {
    return this.db.query.databases.findFirst({
      where: and(eq(databasesTable.workspaceId, workspaceId), eq(databasesTable.isSystem, true), eq(databasesTable.systemKey, 'time_off')),
    });
  }

  /** Make the database match the switch and the bookings. Idempotent: a second run with nothing changed writes nothing. */
  async reconcile(workspaceId: string): Promise<void> {
    const [ws] = await this.db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId));
    const on = (ws?.settings as Record<string, unknown> | undefined)?.['time_off'] === true;
    const approvals = (ws?.settings as Record<string, unknown> | undefined)?.['time_off_approvals'] === true;
    let existing = await this.findDb(workspaceId);
    if (existing && (!on || existing.deletedAt)) {
      await this.teardown(workspaceId, existing.id);
      existing = undefined;
    }
    if (!on) return;

    const members = await this.membersDb.ensureMembersDb(workspaceId);
    const database = existing ?? (await this.createDb(workspaceId, members.spaceId));
    const schema = await this.ensureSchema(workspaceId, database.id, members.id, approvals);
    // The options that still name a kind (a database provisioned before ticket #1458). While there are none, there is nothing to scrub.
    const legacy = await this.legacyKindOptionIds(database.id);
    const removed = await this.writeEntries(workspaceId, database.id, schema, await this.entries(workspaceId, approvals), legacy);
    if (legacy.length) await this.scrubLegacyKind(workspaceId, database.id, schema.relationId, legacy, removed);
    await this.pruneKindOptions(database.id);
  }

  /**
   * Off: the relation goes first (`RelationsService.remove` deletes BOTH its fields, so the Members "Time off" field goes with it,
   * and the links cascade), then the database row, whose fields, views and records cascade — and with the records their history.
   * A hard delete, not the trash: it is derived data, rebuilt from the bookings when Time off comes back on, and its content is
   * personal (who was away when).
   */
  async teardown(workspaceId: string, databaseId: string): Promise<void> {
    const rels = await this.db
      .select({ id: relationsTable.id })
      .from(relationsTable)
      .where(or(eq(relationsTable.databaseAId, databaseId), eq(relationsTable.databaseBId, databaseId)));
    for (const r of rels) await this.relations.remove(workspaceId, r.id);
    await this.db.delete(databasesTable).where(eq(databasesTable.id, databaseId));
  }

  private async createDb(workspaceId: string, spaceId: string) {
    const created = (await this.databasesService.create({ workspaceId } as Membership, {
      space_id: spaceId,
      name: TIME_OFF_DB_NAME,
      icon: '🌴',
      description: 'Who is away, kept by Time off. Mark or change days on the Time off page.',
      is_system: true,
      system_key: 'time_off',
    })) as { id: string };
    return (await this.db.query.databases.findFirst({ where: eq(databasesTable.id, created.id) }))!;
  }

  /**
   * The fields, the Person relation to Members and the views, each added only if missing, so a provisioning interrupted halfway
   * finishes on the next run. The relation is checked against the CURRENT Members database: if Members was ever re-provisioned,
   * the old relation went with it and a new one is made.
   */
  private async ensureSchema(workspaceId: string, databaseId: string, membersId: string, approvals: boolean) {
    let relation = await this.db.query.relations.findFirst({
      where: and(eq(relationsTable.databaseAId, databaseId), eq(relationsTable.databaseBId, membersId)),
    });
    if (!relation) {
      // Made first, so Person is the first column after the title. Its reverse field on Members takes this database's name.
      const made = await this.relations.create({ workspaceId } as Membership, {
        database_a_id: databaseId,
        database_b_id: membersId,
        cardinality: 'one_to_many',
        field_a_name: 'Person',
      }, TIME_OFF_PROJECTION_ACTOR);
      relation = (await this.db.query.relations.findFirst({ where: eq(relationsTable.id, made.id) }))!;
    }
    await this.ensureField(databaseId, 'kind', {
      display_name: 'Kind',
      type: 'select',
      options: [
        { label: VACATION, color: 'green' },
        { label: AWAY, color: 'gray' },
      ],
    });
    await this.ensureKindOptions(databaseId);
    await this.ensureField(databaseId, 'start', { display_name: 'Start', type: 'date' });
    await this.ensureField(databaseId, 'end', { display_name: 'End', type: 'date' });
    // Ticket #1458: a swap's day worked instead is not projected (it would name the leave), so the column that held it goes. A hard delete: it is derived.
    await this.db.delete(fieldsTable).where(and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'worked_on')));
    await this.ensureField(databaseId, 'working_days', { display_name: 'Working days', type: 'number', description: 'Its working days (the person’s working weekdays, no holiday of theirs; a half day is 0.5).' });
    // A database provisioned before ticket #1458 describes the column by the kinds it counted: say it without them.
    await this.db
      .update(fieldsTable)
      .set({ description: 'Its working days (the person’s working weekdays, no holiday of theirs; a half day is 0.5).' })
      .where(and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'working_days'), sql`${fieldsTable.description} IS DISTINCT FROM 'Its working days (the person’s working weekdays, no holiday of theirs; a half day is 0.5).'`));
    // The projection key: the booking id, plus the day off for a swap. Hidden like Members' `user_id`: plumbing, not content.
    await this.ensureField(databaseId, 'entry_key', { display_name: 'Entry key', type: 'text', config: { entity_hidden: true } });

    // Ticket #1436: the Status column exists only while approvals are on (so with them off the database is exactly what it was). It is what
    // an agent's state-change trigger binds to ("a request entered Pending / Approved / Declined").
    if (approvals) {
      await this.ensureField(databaseId, 'status', {
        display_name: 'Status',
        type: 'select',
        description: 'Whether the approver has answered: Pending, Approved or Declined.',
        options: [
          { label: PENDING, color: 'yellow' },
          { label: APPROVED, color: 'green' },
          { label: DECLINED, color: 'red' },
        ],
      });
    } else {
      // A hard delete, not `fields.remove` (a soft delete): the column comes back when approvals are switched on again, and a tombstone
      // under the same api_name would be found by `ensureField` and never recreated. Its options go with it (cascade).
      await this.db.delete(fieldsTable).where(and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'status')));
    }
    const defs = await this.db.query.fields.findMany({ where: eq(fieldsTable.databaseId, databaseId) });
    const id = (api: string) => defs.find((f) => f.apiName === api)!.id;
    const statusId = defs.find((f) => f.apiName === 'status')?.id ?? null;
    const kindOptions = await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, id('kind')) });
    // The Timeline's rows show only who and what; every other column (dates, counts, created/updated, the id) is what its bars draw.
    const timelineHidden = defs.filter((f) => !['name', 'person', 'kind'].includes(f.apiName)).map((f) => f.id);
    await this.ensureViews(databaseId, { start: id('start'), end: id('end'), key: id('entry_key'), timelineHidden });
    const statusOptions = statusId ? await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, statusId) }) : [];
    await this.syncDeclinedFilter(databaseId, statusId ? (statusOptions.find((o) => o.label === DECLINED)?.id ?? null) : null);
    return {
      relationId: relation.id,
      ids: { kind: id('kind'), start: id('start'), end: id('end'), workingDays: id('working_days'), key: id('entry_key'), status: statusId },
      kindOption: new Map(kindOptions.map((o) => [o.label, o.id])),
      statusOption: new Map(statusOptions.map((o) => [o.label, o.id])),
    };
  }

  /**
   * Ticket #1436: a declined request disappears from the calendar. The Table keeps it (with Status Declined, which is also what an agent can
   * wake on); the Calendar and the Timeline filter it out. Off = no Status column, so the filter is taken out again rather than left dangling.
   */
  private async syncDeclinedFilter(databaseId: string, declinedOptionId: string | null) {
    const views = await this.db.query.views.findMany({ where: eq(viewsTable.databaseId, databaseId) });
    for (const v of views.filter((x) => x.type === 'calendar' || x.type === 'timeline')) {
      const config = (v.config ?? {}) as Record<string, unknown>;
      const wanted = declinedOptionId ? { field: 'status', op: 'neq', value: declinedOptionId } : null;
      if (JSON.stringify(config['filters'] ?? null) === JSON.stringify(wanted)) continue;
      const rest = { ...config };
      delete rest['filters'];
      await this.db.update(viewsTable).set({ config: wanted ? { ...rest, filters: wanted } : rest }).where(eq(viewsTable.id, v.id));
    }
  }

  /** A database provisioned before ticket #1458 has no Away option: add it, only if missing. */
  private async ensureKindOptions(databaseId: string) {
    const kind = await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'kind')) });
    if (!kind) return;
    const have = new Set((await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, kind.id) })).map((o) => o.label));
    if (!have.has(AWAY)) await this.fields.addOption(databaseId, kind.id, { label: AWAY, color: 'gray' });
  }

  private async legacyKindOptionIds(databaseId: string): Promise<string[]> {
    const kind = await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'kind')) });
    if (!kind) return [];
    const rows = await this.db.select({ id: selectOptions.id }).from(selectOptions).where(and(eq(selectOptions.fieldId, kind.id), inArray(selectOptions.label, LEGACY_KINDS)));
    return rows.map((r) => r.id);
  }

  /**
   * Ticket #1458: deleting a record takes its own history with it (versions, field changes, activity, comments, watchers: cascades), but
   * the old kind was also written where a cascade does not reach, and this removes it, once, on the first run after the deploy (`legacy`
   * is non-empty only then, and the options are pruned right after):
   *   - `relation.linked` / `relation.unlinked` events on the person's Members row, whose payload carries the linked record's TITLE
   *     ("Name · Sick"): visible in the Members record's activity and in the audit log. Matched by this relation and by a title that is not
   *     Vacation or Away, so it also finds the ones of rows deleted long ago, whose ids are no longer known;
   *   - webhook deliveries of the Time off database, stored and pending, whose payload is the whole record (title, Kind): a pending one
   *     would otherwise still be sent. A delivery already sent cannot be taken back; its row is removed too;
   *   - anything else in either table that names a removed record or a legacy option id.
   * Both tables are admin-only to read, and are scrubbed all the same. Idempotent: a second run finds nothing.
   */
  private async scrubLegacyKind(workspaceId: string, databaseId: string, relationId: string, legacyOptionIds: string[], removedRecordIds: string[]) {
    const needles = [...legacyOptionIds, ...removedRecordIds].map((n) => `%${n}%`);
    const notShown = ` · (Vacation|Away)$`;
    await this.db.execute(sql`
      DELETE FROM activity_events
      WHERE workspace_id = ${workspaceId}
        AND ((type IN ('relation.linked', 'relation.unlinked') AND payload->>'relation_id' = ${relationId}
              AND payload #>> '{other,title}' IS NOT NULL AND payload #>> '{other,title}' !~ ${notShown})
          OR payload::text LIKE ANY (${list(needles)}))`);
    await this.db.execute(sql`
      DELETE FROM webhook_deliveries
      WHERE workspace_id = ${workspaceId}
        AND ((payload #>> '{database,id}' = ${databaseId} AND coalesce(payload #>> '{record,title}', '') !~ ${notShown})
          OR payload::text LIKE ANY (${list(needles)}))`);
  }

  /**
   * Ticket #1458: once the records are rewritten, the options that name a kind go (Sick, Unpaid, Other, Day off). A leftover option is a
   * list of the kinds the workspace uses, and a view's "Kind is Sick" filter would still be offered. A hard delete, like every derived part.
   */
  private async pruneKindOptions(databaseId: string) {
    const kind = await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'kind')) });
    if (!kind) return;
    await this.db.delete(selectOptions).where(and(eq(selectOptions.fieldId, kind.id), inArray(selectOptions.label, LEGACY_KINDS)));
  }

  private async ensureField(databaseId: string, apiName: string, spec: Parameters<FieldsService['create']>[1]) {
    const found = await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, apiName)) });
    if (!found) await this.fields.create(databaseId, spec);
  }

  /**
   * Table (the default "All records", newest first), Calendar (by Start) and Timeline (Start to End); the key column hidden in each.
   * The Timeline shows only Name, Person and Kind beside its bars: with every column showing they fill the width and push the bars
   * off screen.
   */
  private async ensureViews(databaseId: string, f: { start: string; end: string; key: string; timelineHidden: string[] }) {
    const existing = await this.db.query.views.findMany({ where: eq(viewsTable.databaseId, databaseId) });
    const hidden = { hidden_field_ids: [f.key] };
    if (!existing.some((v) => v.type === 'calendar')) {
      await this.views.create(databaseId, { name: 'Calendar', type: 'calendar', config: { ...hidden, date_field_id: f.start } as never }, TIME_OFF_PROJECTION_ACTOR);
    }
    if (!existing.some((v) => v.type === 'timeline')) {
      await this.views.create(
        databaseId,
        {
          name: 'Timeline',
          type: 'timeline',
          config: { hidden_field_ids: f.timelineHidden, start_date_field_id: f.start, end_date_field_id: f.end } as never,
        },
        TIME_OFF_PROJECTION_ACTOR,
      );
    }
    for (const v of existing.filter((x) => x.type === 'table')) {
      const config = (v.config ?? {}) as { hidden_field_ids?: string[]; sorts?: unknown[] };
      if (config.hidden_field_ids?.includes(f.key)) continue;
      await this.db
        .update(viewsTable)
        .set({ config: { ...config, hidden_field_ids: [...(config.hidden_field_ids ?? []), f.key], sorts: config.sorts?.length ? config.sorts : [{ field: 'start', direction: 'desc' }] } })
        .where(eq(viewsTable.id, v.id));
    }
  }

  /** What the database should hold: the bookings of the workspace's current admins and members (the calendar's people). */
  private async entries(workspaceId: string, approvals: boolean): Promise<Entry[]> {
    const people = await this.db
      .select({ userId: memberships.userId, name: user.name })
      .from(memberships)
      .innerJoin(user, eq(user.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active'), inArray(memberships.role, ['admin', 'member'])));
    if (!people.length) return [];
    const name = new Map(people.map((p) => [p.userId, p.name]));
    const bookings = await this.db
      .select()
      .from(timeOffBookings)
      .where(and(eq(timeOffBookings.workspaceId, workspaceId), inArray(timeOffBookings.userId, [...name.keys()])));
    // Ticket #1432: a range's working days come from the person's own terms, so a change of terms reaches the database too.
    const termsBy = await resolvedTermsOf(this.db, workspaceId, [...name.keys()]);
    const defaults = resolveTerms(undefined);
    const holidayCache = new Map<string, ReadonlySet<string>>();
    const holidaysFor = (userId: string) => {
      let h = holidayCache.get(userId);
      if (!h) holidayCache.set(userId, (h = new Set(holidaysOf(termsBy.get(userId) ?? defaults).keys())));
      return h;
    };
    const statusLabel = (status: string) => (status === 'pending' ? PENDING : status === 'declined' ? DECLINED : APPROVED);
    return bookings.flatMap((b): Entry[] => {
      // Declined bookings are projected only while approvals are on (a Status of Declined); with them off nothing is ever declined.
      if (b.status === 'declined' && !approvals) return [];
      // Ticket #1458: what a plain member who is not the owner may know. A named leave's name (it could say why), a swap's day worked
      // instead and a count of working days (a swap has none: a number would tell a swap from a sick day) go with the kind.
      const masked = kindShownTo(STRANGER, b.userId, b.kind) !== 'vacation';
      if (b.kind === 'swap') {
        return (b.pairs ?? []).map((p) => ({
          // The key is readable (it is a value of the record): a swap's day carries the same derived id the calendar shows a teammate, so it does not look unlike the rest.
          key: dayId(b.id, p.off),
          userId: b.userId,
          title: `${name.get(b.userId)} · ${AWAY}`,
          kind: AWAY,
          start: p.off,
          end: p.off,
          workingDays: null,
          status: statusLabel(b.status),
        }));
      }
      return [
        {
          key: b.id,
          userId: b.userId,
          title: `${name.get(b.userId)} · ${masked ? AWAY : VACATION}`,
          kind: masked ? AWAY : VACATION,
          start: b.startDate,
          end: b.endDate,
          workingDays: masked ? null : countedDays(termsBy.get(b.userId) ?? defaults, holidaysFor(b.userId), daysOf({ kind: b.kind, start: b.startDate, end: b.endDate }), b.halfDay),
          status: statusLabel(b.status),
        },
      ];
    });
  }

  /**
   * Create what is missing, update what differs, and HARD-delete the rest (a removed booking, a person who left, a row someone
   * slipped in): the delete cascades the record's history, which holds the person's name and days. Records are read raw (values
   * by field id, ADR-0002) and the links straight from `record_links`, so there is no page limit to outgrow.
   */
  private async writeEntries(
    workspaceId: string,
    databaseId: string,
    schema: Awaited<ReturnType<TimeOffDbService['ensureSchema']>>,
    wanted: Entry[],
    legacyOptionIds: string[],
  ): Promise<string[]> {
    const { ids, kindOption, statusOption, relationId } = schema;
    const rows = await this.db.select().from(recordsTable).where(eq(recordsTable.databaseId, databaseId));
    const links = rows.length
      ? await this.db
          .select({ from: recordLinks.fromRecordId, to: recordLinks.toRecordId })
          .from(recordLinks)
          .where(and(eq(recordLinks.relationId, relationId), inArray(recordLinks.fromRecordId, rows.map((r) => r.id))))
      : [];
    const personOf = new Map<string, string[]>();
    for (const l of links) personOf.set(l.from, [...(personOf.get(l.from) ?? []), l.to]);
    const byKey = new Map<string, (typeof rows)[number]>();
    const doomed: string[] = [];
    for (const r of rows) {
      const key = (r.values as Record<string, unknown>)[ids.key];
      if (r.deletedAt || typeof key !== 'string' || byKey.has(key)) doomed.push(r.id);
      else byKey.set(key, r);
    }
    // Ticket #1458: a record whose KIND changes is replaced, never updated. An update would write the old kind into the record's history
    // (versions, field changes, activity) where a member reads it; deleting the record takes its history with it (cascade), and the
    // entry is created again below. This is also how a database provisioned before the ticket (Kind Sick, a leave type's name in the
    // title) is corrected on the first run after the deploy.
    const replaced: string[] = [];
    // A row that is Vacation now but WAS sick (an edit under the old projection updated it in place) still has the old kind in its history.
    const tainted = await this.recordsWithLegacyHistory(rows.map((r) => r.id), legacyOptionIds);
    for (const e of wanted) {
      const row = byKey.get(e.key);
      if (row && ((row.values as Record<string, unknown>)[ids.kind] !== (kindOption.get(e.kind) ?? null) || tainted.has(row.id))) {
        replaced.push(row.id);
        byKey.delete(e.key);
      }
    }
    // The orphans of the key change (a swap's old `booking:day` key) are not in `wanted`: they fall to `doomed` below, history and all.
    if (replaced.length) await this.db.delete(recordsTable).where(inArray(recordsTable.id, replaced));
    const memberRow = await this.membersDb.resolveMembersForUsers(workspaceId, [...new Set(wanted.map((e) => e.userId))]);

    for (const e of wanted) {
      // A person whose Members row is not found (not projected yet, or past what resolveMembersForUsers reads) keeps whatever link
      // the record has: writing an empty one would unlink a correct link on every run.
      const person = memberRow.get(e.userId)?.recordId;
      const values = {
        name: e.title,
        kind: kindOption.get(e.kind) ?? null,
        start: e.start,
        end: e.end,
        working_days: e.workingDays,
        entry_key: e.key,
        ...(ids.status ? { status: statusOption.get(e.status) ?? null } : {}),
        ...(person ? { person: [person] } : {}),
      };
      const row = byKey.get(e.key);
      byKey.delete(e.key);
      if (!row) {
        const { working_days, ...rest } = values;
        await this.records.create(
          workspaceId,
          databaseId,
          { ...rest, ...(working_days !== null ? { working_days } : {}) },
          TIME_OFF_PROJECTION_ACTOR,
          0,
          'automation',
        );
        continue;
      }
      const v = row.values as Record<string, unknown>;
      const linked = personOf.get(row.id) ?? [];
      const same =
        row.title === e.title &&
        v[ids.kind] === values.kind &&
        v[ids.start] === e.start &&
        v[ids.end] === e.end &&
        (v[ids.workingDays] ?? null) === e.workingDays &&
        (!ids.status || v[ids.status] === values.status) &&
        (!person || (linked.length === 1 && linked[0] === person));
      if (!same) await this.records.update(workspaceId, databaseId, row.id, values, TIME_OFF_PROJECTION_ACTOR, 0, 'automation');
    }
    doomed.push(...[...byKey.values()].map((r) => r.id));
    if (doomed.length) await this.db.delete(recordsTable).where(inArray(recordsTable.id, doomed));
    return [...replaced, ...doomed];
  }

  /** The records among `recordIds` whose versions, field changes or activity name one of the legacy kind options. */
  private async recordsWithLegacyHistory(recordIds: string[], legacyOptionIds: string[]): Promise<Set<string>> {
    if (!recordIds.length || !legacyOptionIds.length) return new Set();
    const needles = legacyOptionIds.map((n) => `%${n}%`);
    const res = (await this.db.execute(sql`
      SELECT DISTINCT record_id FROM (
        SELECT record_id FROM record_field_changes WHERE record_id::text IN (${sql.join(recordIds.map((r) => sql`${r}`), sql`, `)}) AND (old_value::text LIKE ANY (${list(needles)}) OR new_value::text LIKE ANY (${list(needles)}))
        UNION ALL SELECT record_id FROM record_versions WHERE record_id::text IN (${sql.join(recordIds.map((r) => sql`${r}`), sql`, `)}) AND (values::text LIKE ANY (${list(needles)}))
        UNION ALL SELECT record_id FROM activity_events WHERE record_id::text IN (${sql.join(recordIds.map((r) => sql`${r}`), sql`, `)}) AND payload::text LIKE ANY (${list(needles)})
      ) t`)) as unknown as { rows?: Array<{ record_id: string }> } & Array<{ record_id: string }>;
    return new Set((res.rows ?? res).map((r) => r.record_id));
  }
}
