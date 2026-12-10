import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, or } from 'drizzle-orm';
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
import { daysOf, isWorkingDay } from './time-off.service';

/** What the database is called when it is provisioned. Never how it is found: that is the `time_off` system key. */
export const TIME_OFF_DB_NAME = 'Time off';

/**
 * Every write this projection makes is the system's, never a person's (the Members projection's convention, ADR-0017), and it is the
 * one actor `AccessService.assertSystemWriter` lets write the Time off database and its links.
 */
export const TIME_OFF_PROJECTION_ACTOR = READ_ONLY_SYSTEM_WRITERS.time_off!;

const VACATION = 'Vacation';
const DAY_OFF = 'Day off';

/** One record the database should hold: a whole vacation, or one day off of a swap. `key` is the projection key. */
interface Entry {
  key: string;
  userId: string;
  title: string;
  kind: typeof VACATION | typeof DAY_OFF;
  start: string;
  end: string;
  workedOn: string | null;
  workingDays: number | null;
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
 * A vacation is one record (Start..End, Working days). A swap is one record per day off (Start = End = the day off, Worked on = the
 * day worked instead): a swap's days off are rarely next to each other, and one record spanning them would show days nobody is
 * away. Only current admins and members are projected, exactly the people the calendar page shows.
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
    let existing = await this.findDb(workspaceId);
    if (existing && (!on || existing.deletedAt)) {
      await this.teardown(workspaceId, existing.id);
      existing = undefined;
    }
    if (!on) return;

    const members = await this.membersDb.ensureMembersDb(workspaceId);
    const database = existing ?? (await this.createDb(workspaceId, members.spaceId));
    const schema = await this.ensureSchema(workspaceId, database.id, members.id);
    await this.writeEntries(workspaceId, database.id, schema, await this.entries(workspaceId));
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
  private async ensureSchema(workspaceId: string, databaseId: string, membersId: string) {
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
        { label: DAY_OFF, color: 'blue' },
      ],
    });
    await this.ensureField(databaseId, 'start', { display_name: 'Start', type: 'date' });
    await this.ensureField(databaseId, 'end', { display_name: 'End', type: 'date' });
    await this.ensureField(databaseId, 'worked_on', { display_name: 'Worked on', type: 'date', description: 'A day off of a swap: the day worked instead.' });
    await this.ensureField(databaseId, 'working_days', { display_name: 'Working days', type: 'number', description: 'A vacation: its days Monday to Friday.' });
    // The projection key: the booking id, plus the day off for a swap. Hidden like Members' `user_id`: plumbing, not content.
    await this.ensureField(databaseId, 'entry_key', { display_name: 'Entry key', type: 'text', config: { entity_hidden: true } });

    const defs = await this.db.query.fields.findMany({ where: eq(fieldsTable.databaseId, databaseId) });
    const id = (api: string) => defs.find((f) => f.apiName === api)!.id;
    const kindOptions = await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, id('kind')) });
    // The Timeline's rows show only who and what; every other column (dates, counts, created/updated, the id) is what its bars draw.
    const timelineHidden = defs.filter((f) => !['name', 'person', 'kind'].includes(f.apiName)).map((f) => f.id);
    await this.ensureViews(databaseId, { start: id('start'), end: id('end'), key: id('entry_key'), timelineHidden });
    return {
      relationId: relation.id,
      ids: { kind: id('kind'), start: id('start'), end: id('end'), workedOn: id('worked_on'), workingDays: id('working_days'), key: id('entry_key') },
      kindOption: new Map(kindOptions.map((o) => [o.label, o.id])),
    };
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
  private async entries(workspaceId: string): Promise<Entry[]> {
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
    return bookings.flatMap((b): Entry[] =>
      b.kind === 'swap'
        ? (b.pairs ?? []).map((p) => ({
            key: `${b.id}:${p.off}`,
            userId: b.userId,
            title: `${name.get(b.userId)} · ${DAY_OFF}`,
            kind: DAY_OFF,
            start: p.off,
            end: p.off,
            workedOn: p.work,
            workingDays: null,
          }))
        : [
            {
              key: b.id,
              userId: b.userId,
              title: `${name.get(b.userId)} · ${VACATION}`,
              kind: VACATION,
              start: b.startDate,
              end: b.endDate,
              workedOn: null,
              workingDays: daysOf({ kind: 'vacation', start: b.startDate, end: b.endDate }).filter(isWorkingDay).length,
            },
          ],
    );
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
  ): Promise<void> {
    const { ids, kindOption, relationId } = schema;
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
        worked_on: e.workedOn,
        working_days: e.workingDays,
        entry_key: e.key,
        ...(person ? { person: [person] } : {}),
      };
      const row = byKey.get(e.key);
      byKey.delete(e.key);
      if (!row) {
        const { worked_on, working_days, ...rest } = values;
        await this.records.create(
          workspaceId,
          databaseId,
          { ...rest, ...(worked_on ? { worked_on } : {}), ...(working_days !== null ? { working_days } : {}) },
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
        (v[ids.workedOn] ?? null) === e.workedOn &&
        (v[ids.workingDays] ?? null) === e.workingDays &&
        (!person || (linked.length === 1 && linked[0] === person));
      if (!same) await this.records.update(workspaceId, databaseId, row.id, values, TIME_OFF_PROJECTION_ACTOR, 0, 'automation');
    }
    doomed.push(...[...byKey.values()].map((r) => r.id));
    if (doomed.length) await this.db.delete(recordsTable).where(inArray(recordsTable.id, doomed));
  }
}
