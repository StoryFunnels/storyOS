import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, count, eq, sql } from 'drizzle-orm';
import {
  TIME_OFF_MAX_CUSTOM_TYPES,
  type TimeOffExtraDay,
  type TimeOffExtraDayInput,
  type TimeOffHolidayPreset,
  type TimeOffLeaveTypes,
  type TimeOffPersonTerms,
  type TimeOffTermsList,
  type TimeOffTermsPatch,
  type TimeOffWorkspaceTerms,
} from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { timeOffBookings, timeOffExtraDays, timeOffLeaveTypes, timeOffTerms, timeOffWorkspaceTerms } from '../db/schema';
import { codedException } from '../common/coded-exception';
import { HOLIDAY_PRESETS, HOLIDAY_SOURCE } from './holiday-presets';
import {
  recordDefaultTermsChanged,
  recordDefaultTermsReset,
  recordExtraDaysAdded,
  recordExtraDaysRemoved,
  recordLeaveTypeCreated,
  recordLeaveTypeDeleted,
  recordLeaveTypeRenamed,
  recordTermsChanged,
  recordTermsReset,
} from './time-off-audit';
import { TimeOffProjectionSubscriber } from './time-off-projection.subscriber';
import { TimeOffService } from './time-off.service';
import { applyPatch, holidaysOf, isDefaultTerms, NO_TERMS, resolveTerms, type StoredTerms } from './time-off-terms';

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

  private extraView = (r: typeof timeOffExtraDays.$inferSelect): TimeOffExtraDay => ({
    id: r.id,
    user_id: r.userId,
    year: r.year,
    days: r.days,
    note: r.note,
    created_by: r.createdBy,
    created_at: r.createdAt.toISOString(),
  });

  private view(
    userId: string,
    name: string,
    stored: StoredTerms | undefined,
    workspace: StoredTerms | undefined,
    extra: Array<typeof timeOffExtraDays.$inferSelect>,
    year?: number,
  ): TimeOffPersonTerms {
    const terms = resolveTerms(stored, workspace);
    return {
      user_id: userId,
      name,
      terms,
      is_default: isDefaultTerms(stored),
      ...(year !== undefined
        ? { holidays: [...holidaysOf(terms).values()].filter((h) => h.date >= `${iso(year)}-01-01` && h.date <= `${iso(year)}-12-31`).sort((a, b) => (a.date < b.date ? -1 : 1)) }
        : {}),
      extra_days: extra.filter((e) => e.userId === userId).map(this.extraView),
    };
  }

  /** Everyone's terms: admins only (the controller). `defaults` is the WORKSPACE default (the built-in one when none is set). */
  async list(workspaceId: string): Promise<TimeOffTermsList> {
    const people = await this.timeOff.people(workspaceId);
    const [stored, workspace, extra] = await Promise.all([
      this.timeOff.termsOf(workspaceId),
      this.timeOff.workspaceTermsOf(workspaceId),
      this.timeOff.extraDaysOf(workspaceId),
    ]);
    return {
      defaults: resolveTerms(workspace),
      people: people.map((p) => this.view(p.userId, p.name, stored.get(p.userId), workspace, extra)),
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
    const [stored, workspace, extra] = await Promise.all([
      this.timeOff.termsOf(workspaceId, [userId]),
      this.timeOff.workspaceTermsOf(workspaceId),
      this.timeOff.extraDaysOf(workspaceId, [userId]),
    ]);
    return this.view(userId, person.name, stored.get(userId), workspace, extra, year);
  }

  private async person(workspaceId: string, userId: string) {
    const person = (await this.timeOff.people(workspaceId)).find((p) => p.userId === userId);
    if (!person) throw new NotFoundException('Person not found on the Time off calendar');
    return person;
  }

  private assertNoClash(next: StoredTerms) {
    // A day added AND removed across two requests: the pair is checked here, against what is stored, as well as in the body.
    const clash = (next.addedHolidays ?? []).find((h) => next.removedHolidays?.includes(h.date));
    if (clash) throw codedException(422, 'time_off_holiday_clash', `${clash.date} is both an added and a removed holiday`, { day: clash.date });
  }

  /** Change the keys present (null puts one back to its default). Nothing changed = nothing written and no event. */
  async patch(workspaceId: string, userId: string, patch: TimeOffTermsPatch): Promise<TimeOffPersonTerms> {
    const person = await this.person(workspaceId, userId);
    const [stored, workspace, extra] = await Promise.all([
      this.timeOff.termsOf(workspaceId, [userId]),
      this.timeOff.workspaceTermsOf(workspaceId),
      this.timeOff.extraDaysOf(workspaceId, [userId]),
    ]);
    const before = stored.get(userId);
    const next = applyPatch(before ?? NO_TERMS, patch);
    this.assertNoClash(next);
    await this.assertApprover(workspaceId, userId, patch.approver_id);

    const changes = this.diff(before, next);
    if (Object.keys(changes).length) {
      await this.db.transaction(async (tx) => {
        if (isDefaultTerms(next)) {
          await tx.delete(timeOffTerms).where(and(eq(timeOffTerms.workspaceId, workspaceId), eq(timeOffTerms.userId, userId)));
        } else {
          const values = { ...this.columns(next), approverId: next.approverId };
          await tx
            .insert(timeOffTerms)
            .values({ workspaceId, userId, ...values })
            .onConflictDoUpdate({ target: [timeOffTerms.workspaceId, timeOffTerms.userId], set: { ...values, updatedAt: new Date() } });
        }
        // Ticket #1436: requests still waiting follow the person's NEW approver (null = any admin decides).
        if (changes['approver_id']) {
          await tx
            .update(timeOffBookings)
            .set({ approverId: next.approverId })
            .where(and(eq(timeOffBookings.workspaceId, workspaceId), eq(timeOffBookings.userId, userId), eq(timeOffBookings.status, 'pending')));
        }
        await recordTermsChanged(tx, { workspaceId, object: { kind: 'person', id: userId, name: person.name }, extra: { changes } });
      });
      this.projection.dispatch(workspaceId);
    }
    return this.view(userId, person.name, isDefaultTerms(next) ? undefined : next, workspace, extra);
  }

  /** Ticket #1436: an approver is an active admin or member of the workspace, and never the person themself. */
  private async assertApprover(workspaceId: string, userId: string, approver: string | null | undefined) {
    if (!approver) return;
    if (approver === userId) throw codedException(422, 'time_off_approver_invalid', 'Nobody approves their own time off', { approver_id: approver });
    if (!(await this.timeOff.people(workspaceId)).some((p) => p.userId === approver))
      throw codedException(422, 'time_off_approver_invalid', 'The approver must be an active admin or member of this workspace', { approver_id: approver });
  }

  private columns(next: StoredTerms) {
    return {
      country: next.country,
      allowanceDays: next.allowanceDays,
      workingWeekdays: next.workingWeekdays,
      carryOver: next.carryOver,
      addedHolidays: next.addedHolidays,
      removedHolidays: next.removedHolidays,
    };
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

  // ---- the workspace default (everyone who has not set their own) -------------------------------------------------------------

  async getWorkspace(workspaceId: string): Promise<TimeOffWorkspaceTerms> {
    const stored = await this.timeOff.workspaceTermsOf(workspaceId);
    return { terms: resolveTerms(stored), is_default: isDefaultTerms(stored) };
  }

  /** Same body and rules as a person's PATCH. A change moves everyone who has not set that term themselves. */
  async patchWorkspace(workspaceId: string, patch: TimeOffTermsPatch): Promise<TimeOffWorkspaceTerms> {
    if (patch.approver_id !== undefined) throw codedException(422, 'time_off_approver_per_person', 'An approver is set per person, not as a workspace default');
    const before = await this.timeOff.workspaceTermsOf(workspaceId);
    const next = applyPatch(before ?? NO_TERMS, patch);
    this.assertNoClash(next);
    const changes = this.diff(before, next);
    if (Object.keys(changes).length) {
      await this.db.transaction(async (tx) => {
        if (isDefaultTerms(next)) {
          await tx.delete(timeOffWorkspaceTerms).where(eq(timeOffWorkspaceTerms.workspaceId, workspaceId));
        } else {
          const values = this.columns(next);
          await tx
            .insert(timeOffWorkspaceTerms)
            .values({ workspaceId, ...values })
            .onConflictDoUpdate({ target: [timeOffWorkspaceTerms.workspaceId], set: { ...values, updatedAt: new Date() } });
        }
        await recordDefaultTermsChanged(tx, { workspaceId, object: { kind: 'workspace', id: workspaceId, name: 'Workspace default' }, extra: { changes } });
      });
      this.projection.dispatch(workspaceId);
    }
    return { terms: resolveTerms(isDefaultTerms(next) ? undefined : next), is_default: isDefaultTerms(next) };
  }

  async resetWorkspace(workspaceId: string): Promise<void> {
    const gone = await this.db.transaction(async (tx) => {
      const deleted = await tx.delete(timeOffWorkspaceTerms).where(eq(timeOffWorkspaceTerms.workspaceId, workspaceId)).returning();
      if (deleted.length) await recordDefaultTermsReset(tx, { workspaceId, object: { kind: 'workspace', id: workspaceId, name: 'Workspace default' } });
      return deleted.length;
    });
    if (gone) this.projection.dispatch(workspaceId);
  }

  // ---- one-off extra days ------------------------------------------------------------------------------------------------------

  /** Admin gives (+) or takes (-) days for one person in one year; they add to that year's allowance and carry over like any day. */
  async addExtraDays(workspaceId: string, adminId: string, userId: string, input: TimeOffExtraDayInput): Promise<TimeOffExtraDay> {
    const person = await this.person(workspaceId, userId);
    const row = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(timeOffExtraDays)
        .values({ workspaceId, userId, year: input.year, days: input.days, note: input.note || null, createdBy: adminId })
        .returning();
      await recordExtraDaysAdded(tx, {
        workspaceId,
        object: { kind: 'person', id: userId, name: person.name },
        extra: { year: input.year, days: input.days, note: input.note || null },
      });
      return created!;
    });
    return this.extraView(row);
  }

  async removeExtraDays(workspaceId: string, userId: string, id: string): Promise<void> {
    const person = await this.person(workspaceId, userId);
    await this.db.transaction(async (tx) => {
      const [gone] = await tx
        .delete(timeOffExtraDays)
        .where(and(eq(timeOffExtraDays.id, id), eq(timeOffExtraDays.workspaceId, workspaceId), eq(timeOffExtraDays.userId, userId)))
        .returning();
      if (!gone) throw new NotFoundException('Extra days not found');
      await recordExtraDaysRemoved(tx, {
        workspaceId,
        object: { kind: 'person', id: userId, name: person.name },
        extra: { year: gone.year, days: gone.days, note: gone.note },
      });
    });
  }

  /**
   * `{ key: { from, to } }` for each term the admin's change moved, as STORED: `null` (or `[]`) means "not set here", i.e. the default
   * (the workspace's, for a person). Changing a term to the value it already inherits is still a change: it stops inheriting.
   */
  private diff(a: StoredTerms | undefined, b: StoredTerms): Record<string, { from: unknown; to: unknown }> {
    const x = a ?? NO_TERMS;
    const out: Record<string, { from: unknown; to: unknown }> = {};
    const pairs: Array<[string, unknown, unknown]> = [
      ['country', x.country, b.country],
      ['allowance_days', x.allowanceDays, b.allowanceDays],
      ['working_weekdays', x.workingWeekdays, b.workingWeekdays],
      ['carry_over', x.carryOver, b.carryOver],
      ['approver_id', x.approverId, b.approverId],
      ['added_holidays', x.addedHolidays ?? [], b.addedHolidays ?? []],
      ['removed_holidays', x.removedHolidays ?? [], b.removedHolidays ?? []],
    ];
    for (const [key, from, to] of pairs) if (JSON.stringify(from) !== JSON.stringify(to)) out[key] = { from, to };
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
