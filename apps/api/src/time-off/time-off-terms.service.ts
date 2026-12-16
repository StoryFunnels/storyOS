import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, count, eq, sql } from 'drizzle-orm';
import {
  TIME_OFF_MAX_CUSTOM_TYPES,
  type TimeOffHolidayPreset,
  type TimeOffLeaveTypes,
  type TimeOffPersonTerms,
  type TimeOffTerms,
  type TimeOffTermsList,
  type TimeOffTermsPatch,
} from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { timeOffBookings, timeOffLeaveTypes, timeOffTerms } from '../db/schema';
import { codedException } from '../common/coded-exception';
import { HOLIDAY_PRESETS, HOLIDAY_SOURCE } from './holiday-presets';
import { recordLeaveTypeCreated, recordLeaveTypeDeleted, recordLeaveTypeRenamed, recordTermsChanged, recordTermsReset } from './time-off-audit';
import { TimeOffProjectionSubscriber } from './time-off-projection.subscriber';
import { TimeOffService } from './time-off.service';
import { effectiveTerms, holidaysOf, isDefaultTerms, NO_TERMS, type StoredTerms } from './time-off-terms';

/** The kinds that are always there, with what they do to the days. Never renamed, never removed. */
const BUILT_IN: TimeOffLeaveTypes['built_in'] = [
  { kind: 'vacation', name: 'Vacation', counts_against_allowance: true },
  { kind: 'sick', name: 'Sick', counts_against_allowance: false },
  { kind: 'unpaid', name: 'Unpaid', counts_against_allowance: false },
  { kind: 'swap', name: 'Day off (swap)', counts_against_allowance: false },
];
/** An admin-named type may not shadow one of these (compared case-insensitively). */
const RESERVED_NAMES = new Set(['vacation', 'sick', 'unpaid', 'swap', 'day off', 'day off (swap)']);

const iso = (n: number) => String(n).padStart(4, '0');

/**
 * Ticket #1432 - a person's Time off terms and the workspace's leave types. Writes are the workspace ADMIN's alone (the controller's
 * MinRole); a member reads only their own terms. Every change is an audit event (`time-off-audit.ts`) and re-runs the Time off
 * projection, because a vacation's `Working days` there is counted from these terms.
 */
@Injectable()
export class TimeOffTermsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly timeOff: TimeOffService,
    private readonly projection: TimeOffProjectionSubscriber,
  ) {}

  private view(userId: string, name: string, stored: StoredTerms | undefined, year?: number): TimeOffPersonTerms {
    const terms = effectiveTerms(stored);
    return {
      user_id: userId,
      name,
      terms,
      is_default: isDefaultTerms(stored),
      ...(year !== undefined
        ? { holidays: [...holidaysOf(terms).values()].filter((h) => h.date >= `${iso(year)}-01-01` && h.date <= `${iso(year)}-12-31`).sort((a, b) => (a.date < b.date ? -1 : 1)) }
        : {}),
    };
  }

  /** Everyone's terms: admins only (the controller). */
  async list(workspaceId: string): Promise<TimeOffTermsList> {
    const people = await this.timeOff.people(workspaceId);
    const stored = await this.timeOff.termsOf(workspaceId);
    return {
      defaults: effectiveTerms(undefined),
      people: people.map((p) => this.view(p.userId, p.name, stored.get(p.userId))),
    };
  }

  /**
   * One person's terms. `target` is a user id or `me`. A member reads only their own (403 for anyone else's: they can see the calendar
   * and days left of everyone, but not how another person's terms are set); an admin reads anyone's. Someone who is not on the
   * calendar (a guest, someone who left, a stranger) is 404, the same for an admin.
   */
  async get(workspaceId: string, me: { userId: string; role: string }, target: string, year?: number): Promise<TimeOffPersonTerms> {
    const userId = target === 'me' ? me.userId : target;
    if (userId !== me.userId && me.role !== 'admin') throw new ForbiddenException('Only an admin reads another person’s Time off terms');
    const person = await this.person(workspaceId, userId);
    return this.view(userId, person.name, (await this.timeOff.termsOf(workspaceId, [userId])).get(userId), year);
  }

  private async person(workspaceId: string, userId: string) {
    const person = (await this.timeOff.people(workspaceId)).find((p) => p.userId === userId);
    if (!person) throw new NotFoundException('Person not found on the Time off calendar');
    return person;
  }

  /** Change the keys present (null puts one back to its default). Nothing changed = nothing written and no event. */
  async patch(workspaceId: string, userId: string, patch: TimeOffTermsPatch): Promise<TimeOffPersonTerms> {
    const person = await this.person(workspaceId, userId);
    const before = (await this.timeOff.termsOf(workspaceId, [userId])).get(userId);
    const had = before ?? NO_TERMS;
    const next: StoredTerms = {
      country: patch.country !== undefined ? patch.country : had.country,
      allowanceDays: patch.allowance_days !== undefined ? patch.allowance_days : had.allowanceDays,
      workingWeekdays: patch.working_weekdays !== undefined ? (patch.working_weekdays ? [...patch.working_weekdays].sort((a, b) => a - b) : null) : had.workingWeekdays,
      carryOver: patch.carry_over !== undefined ? patch.carry_over : had.carryOver,
      addedHolidays: patch.added_holidays !== undefined ? (patch.added_holidays.length ? [...patch.added_holidays].sort((a, b) => (a.date < b.date ? -1 : 1)) : null) : had.addedHolidays,
      removedHolidays: patch.removed_holidays !== undefined ? (patch.removed_holidays.length ? [...patch.removed_holidays].sort() : null) : had.removedHolidays,
    };
    // A day added AND removed across two requests: the pair is checked here, against what is stored, as well as in the body.
    const clash = (next.addedHolidays ?? []).find((h) => next.removedHolidays?.includes(h.date));
    if (clash) throw codedException(422, 'time_off_holiday_clash', `${clash.date} is both an added and a removed holiday`, { day: clash.date });

    const changes = this.diff(effectiveTerms(before), effectiveTerms(next));
    if (Object.keys(changes).length) {
      await this.db.transaction(async (tx) => {
        if (isDefaultTerms(next)) {
          await tx.delete(timeOffTerms).where(and(eq(timeOffTerms.workspaceId, workspaceId), eq(timeOffTerms.userId, userId)));
        } else {
          const values = {
            country: next.country,
            allowanceDays: next.allowanceDays,
            workingWeekdays: next.workingWeekdays,
            carryOver: next.carryOver,
            addedHolidays: next.addedHolidays,
            removedHolidays: next.removedHolidays,
          };
          await tx
            .insert(timeOffTerms)
            .values({ workspaceId, userId, ...values })
            .onConflictDoUpdate({ target: [timeOffTerms.workspaceId, timeOffTerms.userId], set: { ...values, updatedAt: new Date() } });
        }
        await recordTermsChanged(tx, { workspaceId, object: { kind: 'person', id: userId, name: person.name }, extra: { changes } });
      });
      this.projection.dispatch(workspaceId);
    }
    return this.view(userId, person.name, isDefaultTerms(next) ? undefined : next);
  }

  /** Back to all defaults. Idempotent: a person with nothing set answers 204 and writes nothing. */
  async reset(workspaceId: string, userId: string): Promise<void> {
    const person = await this.person(workspaceId, userId);
    const gone = await this.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(timeOffTerms)
        .where(and(eq(timeOffTerms.workspaceId, workspaceId), eq(timeOffTerms.userId, userId)))
        .returning();
      if (deleted.length) await recordTermsReset(tx, { workspaceId, object: { kind: 'person', id: userId, name: person.name } });
      return deleted.length;
    });
    if (gone) this.projection.dispatch(workspaceId);
  }

  /** `{ key: { from, to } }` for each EFFECTIVE value that moved. */
  private diff(a: TimeOffTerms, b: TimeOffTerms): Record<string, { from: unknown; to: unknown }> {
    const out: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of ['country', 'allowance_days', 'working_weekdays', 'carry_over', 'added_holidays', 'removed_holidays'] as const) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) out[key] = { from: a[key], to: b[key] };
    }
    return out;
  }

  presets(): TimeOffHolidayPreset[] {
    return (Object.keys(HOLIDAY_PRESETS) as Array<keyof typeof HOLIDAY_PRESETS>).map((country) => ({
      country,
      ...HOLIDAY_PRESETS[country],
      source: HOLIDAY_SOURCE,
    }));
  }

  // ---- leave types ------------------------------------------------------------------------------------------------------------

  async leaveTypes(workspaceId: string): Promise<TimeOffLeaveTypes> {
    const rows = await this.db.select().from(timeOffLeaveTypes).where(eq(timeOffLeaveTypes.workspaceId, workspaceId)).orderBy(timeOffLeaveTypes.name);
    return { built_in: BUILT_IN, custom: rows.map((r) => ({ id: r.id, name: r.name, counts_against_allowance: false as const })) };
  }

  private async assertNameFree(workspaceId: string, name: string, exceptId: string | null) {
    if (RESERVED_NAMES.has(name.toLowerCase())) throw codedException(409, 'time_off_leave_type_exists', `“${name}” is already a leave type`, { name });
    const [clash] = await this.db
      .select({ id: timeOffLeaveTypes.id })
      .from(timeOffLeaveTypes)
      .where(and(eq(timeOffLeaveTypes.workspaceId, workspaceId), sql`lower(${timeOffLeaveTypes.name}) = ${name.toLowerCase()}`));
    if (clash && clash.id !== exceptId) throw codedException(409, 'time_off_leave_type_exists', `“${name}” is already a leave type`, { name });
  }

  async createLeaveType(workspaceId: string, name: string) {
    await this.assertNameFree(workspaceId, name, null);
    const n = (await this.db.select({ n: count() }).from(timeOffLeaveTypes).where(eq(timeOffLeaveTypes.workspaceId, workspaceId)))[0]?.n ?? 0;
    if (n >= TIME_OFF_MAX_CUSTOM_TYPES) throw codedException(422, 'time_off_leave_type_limit', `A workspace has at most ${TIME_OFF_MAX_CUSTOM_TYPES} named leave types`, { limit: TIME_OFF_MAX_CUSTOM_TYPES });
    return this.db.transaction(async (tx) => {
      const [row] = await tx.insert(timeOffLeaveTypes).values({ workspaceId, name }).returning();
      await recordLeaveTypeCreated(tx, { workspaceId, object: { kind: 'leave_type', id: row!.id, name } });
      return { id: row!.id, name: row!.name, counts_against_allowance: false as const };
    });
  }

  private async leaveType(workspaceId: string, id: string) {
    const [row] = await this.db.select().from(timeOffLeaveTypes).where(and(eq(timeOffLeaveTypes.id, id), eq(timeOffLeaveTypes.workspaceId, workspaceId)));
    if (!row) throw new NotFoundException('Leave type not found');
    return row;
  }

  async renameLeaveType(workspaceId: string, id: string, name: string) {
    const row = await this.leaveType(workspaceId, id);
    if (row.name === name) return { id, name, counts_against_allowance: false as const };
    await this.assertNameFree(workspaceId, name, id);
    await this.db.transaction(async (tx) => {
      await tx.update(timeOffLeaveTypes).set({ name, updatedAt: new Date() }).where(eq(timeOffLeaveTypes.id, id));
      await recordLeaveTypeRenamed(tx, { workspaceId, object: { kind: 'leave_type', id, name }, extra: { from: row.name } });
    });
    this.projection.dispatch(workspaceId); // the Time off database titles a custom leave by its type's name
    return { id, name, counts_against_allowance: false as const };
  }

  /** 409 while any booking uses the type: a booking never loses what it was marked as. */
  async deleteLeaveType(workspaceId: string, id: string): Promise<void> {
    const row = await this.leaveType(workspaceId, id);
    const n = (await this.db.select({ n: count() }).from(timeOffBookings).where(eq(timeOffBookings.leaveTypeId, id)))[0]?.n ?? 0;
    if (n > 0) throw codedException(409, 'time_off_leave_type_in_use', `${n} booking${n === 1 ? ' uses' : 's use'} “${row.name}”; it cannot be deleted`, { bookings: n });
    try {
      await this.db.transaction(async (tx) => {
        await tx.delete(timeOffLeaveTypes).where(eq(timeOffLeaveTypes.id, id));
        await recordLeaveTypeDeleted(tx, { workspaceId, object: { kind: 'leave_type', id, name: row.name } });
      });
    } catch (error) {
      // A booking marked with it between the count above and the delete: the FK is RESTRICT, so say what the count would have.
      const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code === '23503') throw codedException(409, 'time_off_leave_type_in_use', `A booking uses “${row.name}”; it cannot be deleted`);
      throw error;
    }
  }
}
