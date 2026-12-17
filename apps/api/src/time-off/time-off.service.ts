import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import {
  TIME_OFF_FIRST_YEAR,
  type TimeOffBooking,
  type TimeOffBookingInput,
  type TimeOffCalendar,
  type TimeOffQuery,
  type TimeOffRangeKind,
  type TimeOffTerms,
} from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, timeOffBookings, timeOffExtraDays, timeOffLeaveTypes, user, workspaces } from '../db/schema';
import { codedException } from '../common/coded-exception';
import { TimeOffProjectionSubscriber } from './time-off-projection.subscriber';
import { countedDays, holidaysOf, type StoredTerms } from './time-off-terms';
import { resolvedTermsOf, storedTermsOf, storedWorkspaceTerms } from './time-off-terms-store';

type BookingRow = typeof timeOffBookings.$inferSelect;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const DAY_MS = 86_400_000;
const addDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

/** Every calendar day a booking takes: a vacation's whole range, a swap's days off and days worked. */
export function daysOf(b: { kind: string; start: string; end: string; pairs?: Array<{ off: string; work: string }> | null }): string[] {
  if (b.kind === 'swap') return (b.pairs ?? []).flatMap((p) => [p.off, p.work]);
  const out: string[] = [];
  for (let d = b.start; d <= b.end; d = addDay(d)) out.push(d);
  return out;
}

/** Monday to Friday: the days a vacation takes from the person's days (the web's isWeekend, model.ts, is the same rule). */
export const isWorkingDay = (d: string) => {
  const w = new Date(`${d}T00:00:00Z`).getUTCDay();
  return w !== 0 && w !== 6;
};

/** The row a booking input becomes: a swap's range spans its earliest and latest day, so one range query finds both kinds. */
function toRow(input: TimeOffBookingInput) {
  // The schema's refinement guarantees a range kind's start/end (and a custom one's leave_type_id) and a swap's pairs.
  if (input.kind !== 'swap') {
    return {
      kind: input.kind,
      startDate: input.start!,
      endDate: input.end!,
      pairs: null,
      leaveTypeId: input.kind === 'custom' ? input.leave_type_id! : null,
      halfDay: input.half_day ?? null,
    };
  }
  const days = input.pairs!.flatMap((p) => [p.off, p.work]).sort();
  const pairs = [...input.pairs!].sort((a, b) => (a.off < b.off ? -1 : 1));
  return { kind: 'swap', startDate: days[0]!, endDate: days.at(-1)!, pairs, leaveTypeId: null, halfDay: null };
}

function toBooking(row: BookingRow): TimeOffBooking {
  if (row.kind === 'swap') return { id: row.id, user_id: row.userId, kind: 'swap', pairs: row.pairs ?? [] };
  return {
    id: row.id,
    user_id: row.userId,
    kind: row.kind as TimeOffRangeKind,
    start: row.startDate,
    end: row.endDate,
    ...(row.halfDay ? { half_day: row.halfDay as 'am' | 'pm' } : {}),
    ...(row.leaveTypeId ? { leave_type_id: row.leaveTypeId } : {}),
  };
}

/**
 * Time off (ticket #1403). A member writes only their OWN bookings — another member's booking reads as not found, never as
 * forbidden, so an id says nothing about whose it is. There is no manager: an admin writes only their own days too. Everything is
 * off until the workspace's admin turns it on (assertEnabled).
 */
@Injectable()
export class TimeOffService {
  constructor(
    @Inject(DB) private readonly db: Db,
    /** Ticket #1421 — after every committed write, the Time off database in General follows the bookings. */
    private readonly projection: TimeOffProjectionSubscriber,
  ) {}

  /** 404 unless the workspace's admin turned Time off on (Settings → General, `settings.time_off`): it does not exist there. */
  async assertEnabled(workspaceId: string): Promise<void> {
    const [ws] = await this.db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId));
    if ((ws?.settings as Record<string, unknown> | undefined)?.['time_off'] !== true) {
      throw codedException(404, 'time_off_not_enabled', 'Time off is not turned on for this workspace');
    }
  }

  /** The people on the calendar: active members and admins. Guests are not on it, and neither is anyone who left. */
  people(workspaceId: string) {
    return this.db
      .select({ userId: memberships.userId, name: user.name, image: user.image, joinedAt: memberships.createdAt })
      .from(memberships)
      .innerJoin(user, eq(user.id, memberships.userId))
      .where(
        and(
          eq(memberships.workspaceId, workspaceId),
          eq(memberships.status, 'active'),
          inArray(memberships.role, ['admin', 'member']),
        ),
      )
      .orderBy(asc(user.name));
  }

  /**
   * `viewer.role` decides who sees `used` and `booked` (ticket #1452): the caller's own, and everyone's for an admin. The holidays are
   * the one thing about a teammate's terms a member reads, and only their dates and names.
   */
  async calendar(workspaceId: string, viewer: { userId: string; role: string }, q: TimeOffQuery): Promise<TimeOffCalendar> {
    const me = viewer.userId;
    const people = await this.people(workspaceId);
    const ids = people.map((p) => p.userId);
    const [rows, balances] = ids.length
      ? await Promise.all([
          this.db
            .select()
            .from(timeOffBookings)
            .where(
              and(
                eq(timeOffBookings.workspaceId, workspaceId),
                inArray(timeOffBookings.userId, ids),
                lte(timeOffBookings.startDate, q.to),
                gte(timeOffBookings.endDate, q.from),
              ),
            )
            .orderBy(asc(timeOffBookings.startDate)),
          this.balances(workspaceId, people, q.year, q.today ?? new Date().toISOString().slice(0, 10)),
        ])
      : [
          [],
          {
            carried: new Map<string, number>(),
            left: new Map<string, number>(),
            used: new Map<string, number>(),
            booked: new Map<string, number>(),
            holidays: new Map<string, Array<{ date: string; name: string; source: string }>>(),
          },
        ];
    const sees = (id: string) => id === me || viewer.role === 'admin';
    return {
      me,
      people: people.map((p) => ({
        user_id: p.userId,
        name: p.name,
        image: p.image,
        carried_over: balances.carried.get(p.userId) ?? 0,
        days_left: balances.left.get(p.userId) ?? 0,
        // An ADMIN-ADDED day may carry a personal name an admin typed: a teammate reads it as "Day off" (ticket #1452); a preset's public
        // name is public, and the person themself and an admin read every real name.
        holidays: (balances.holidays.get(p.userId) ?? [])
          .filter((h) => h.date >= q.from && h.date <= q.to)
          .map((h) => ({ date: h.date, name: sees(p.userId) || h.source === 'preset' ? h.name : 'Day off' })),
        ...(sees(p.userId) ? { used: balances.used.get(p.userId) ?? 0, booked: balances.booked.get(p.userId) ?? 0 } : {}),
      })),
      bookings: rows.map(toBooking),
    };
  }

  /** Every person's stored terms in the workspace (a person with none is absent: they have no terms of their own). */
  termsOf(workspaceId: string, userIds?: string[]): Promise<Map<string, StoredTerms>> {
    return storedTermsOf(this.db, workspaceId, userIds);
  }

  /** The workspace's own default terms as stored (undefined when nothing is set). */
  workspaceTermsOf(workspaceId: string): Promise<StoredTerms | undefined> {
    return storedWorkspaceTerms(this.db, workspaceId);
  }

  /** THE resolver (person, else workspace default, else built-in): see `resolvedTermsOf` in time-off-terms-store.ts. */
  resolvedTermsOf(workspaceId: string, userIds: string[]): Promise<Map<string, TimeOffTerms>> {
    return resolvedTermsOf(this.db, workspaceId, userIds);
  }

  /** One-off extra days (ticket #1432), oldest first. */
  async extraDaysOf(workspaceId: string, userIds?: string[]) {
    return this.db
      .select()
      .from(timeOffExtraDays)
      .where(and(eq(timeOffExtraDays.workspaceId, workspaceId), ...(userIds ? [inArray(timeOffExtraDays.userId, userIds)] : [])))
      .orderBy(asc(timeOffExtraDays.createdAt));
  }

  /**
   * What each person brought into `year` (`carried`) and has left in it (`left`), from THEIR terms (ticket #1432). With no terms set
   * this is the rule of before (Anton, 2026-12-08: unused days carry over, and keep adding up): the allowance (TIME_OFF_DEFAULT_DAYS)
   * for every year from their start to `year - 1`, minus the working days of their vacations in those years. Their start is the year
   * they joined this workspace, never before TIME_OFF_FIRST_YEAR.
   *
   * A day counts when it is one of the person's working weekdays and not one of their holidays; a half day counts 0.5; only a
   * `vacation` counts at all. Carry-over off: each year stands alone (`carried` is 0, `left` is the allowance minus that year's use, and
   * a year below zero does not follow the person into the next). The terms are the CURRENT terms for every year, so changing one
   * recomputes the whole history: nothing is snapshotted.
   */
  private async balances(workspaceId: string, people: Array<{ userId: string; joinedAt: Date }>, year: number, today: string) {
    const startOf = new Map(people.map((p) => [p.userId, Math.max(TIME_OFF_FIRST_YEAR, p.joinedAt.getUTCFullYear())]));
    const earliest = Math.min(...startOf.values());
    const [bookings, resolved, extras] = await Promise.all([
      earliest <= year
        ? this.db
            .select({ userId: timeOffBookings.userId, start: timeOffBookings.startDate, end: timeOffBookings.endDate, half: timeOffBookings.halfDay })
            .from(timeOffBookings)
            .where(
              and(
                eq(timeOffBookings.workspaceId, workspaceId),
                eq(timeOffBookings.kind, 'vacation'),
                inArray(timeOffBookings.userId, [...startOf.keys()]),
                lte(timeOffBookings.startDate, `${year}-12-31`),
                gte(timeOffBookings.endDate, `${earliest}-01-01`),
              ),
            )
        : [],
      this.resolvedTermsOf(workspaceId, [...startOf.keys()]),
      this.extraDaysOf(workspaceId, [...startOf.keys()]),
    ]);
    const terms = new Map([...resolved].map(([id, t]) => [id, { t, holidays: new Set(holidaysOf(t).keys()) }] as const));
    // extra[user][year] = the one-off days an admin gave (+) or took (-) for that year: they add to that year's allowance.
    const extra = new Map<string, Map<number, number>>();
    for (const e of extras) {
      const perYear = extra.get(e.userId) ?? new Map<number, number>();
      perYear.set(e.year, (perYear.get(e.year) ?? 0) + e.days);
      extra.set(e.userId, perYear);
    }
    // used[user][year] = the days their vacations take in that year.
    const used = new Map<string, Map<number, number>>();
    // Ticket #1452: of the days in `year`, the ones behind `today` (used) and the rest (booked); the two add up to used[user][year].
    const behind = new Map<string, number>();
    for (const b of bookings) {
      const mine = terms.get(b.userId)!;
      const from = `${startOf.get(b.userId)}-01-01`;
      const to = `${year}-12-31`;
      const perYear = used.get(b.userId) ?? new Map<number, number>();
      for (const d of daysOf({ kind: 'vacation', start: b.start, end: b.end })) {
        if (d < from || d > to) continue;
        const n = countedDays(mine.t, mine.holidays, [d], b.half);
        if (n) perYear.set(Number(d.slice(0, 4)), (perYear.get(Number(d.slice(0, 4))) ?? 0) + n);
        if (n && d < today && Number(d.slice(0, 4)) === year) behind.set(b.userId, (behind.get(b.userId) ?? 0) + n);
      }
      used.set(b.userId, perYear);
    }
    const carried = new Map<string, number>();
    const left = new Map<string, number>();
    for (const [userId, start] of startOf) {
      const { t } = terms.get(userId)!;
      const useIn = (a: number, z: number) => {
        let n = 0;
        for (let y = a; y <= z; y++) n += used.get(userId)?.get(y) ?? 0;
        return n;
      };
      const extraIn = (a: number, z: number) => {
        let n = 0;
        for (const [y, d] of extra.get(userId) ?? []) if (y >= a && y <= z) n += d;
        return n;
      };
      if (t.carry_over) {
        carried.set(userId, t.allowance_days * Math.max(0, year - start) + extraIn(-Infinity, year - 1) - useIn(start, year - 1));
        left.set(userId, t.allowance_days * Math.max(0, year + 1 - start) + extraIn(-Infinity, year) - useIn(start, year));
      } else {
        carried.set(userId, 0);
        left.set(userId, year >= start ? t.allowance_days + extraIn(year, year) - useIn(year, year) : 0);
      }
    }
    const usedNow = new Map<string, number>();
    const booked = new Map<string, number>();
    const holidays = new Map<string, Array<{ date: string; name: string; source: string }>>();
    for (const [userId, { t }] of terms) {
      const total = used.get(userId)?.get(year) ?? 0;
      usedNow.set(userId, behind.get(userId) ?? 0);
      booked.set(userId, total - (behind.get(userId) ?? 0));
      // `source` stays inside the service: calendar() uses it to hide an added day's name from teammates and never sends it.
      holidays.set(userId, [...holidaysOf(t).values()].map((h) => ({ date: h.date, name: h.name, source: h.source })).sort((a, b) => (a.date < b.date ? -1 : 1)));
    }
    return { carried, left, used: usedNow, booked, holidays };
  }

  async create(workspaceId: string, userId: string, input: TimeOffBookingInput): Promise<TimeOffBooking> {
    const booking = await this.db.transaction(async (tx) => {
      await this.lockMember(tx, workspaceId, userId);
      await this.assertFree(tx, workspaceId, userId, input, null);
      await this.assertLeaveType(tx, workspaceId, input);
      const [row] = await tx.insert(timeOffBookings).values({ workspaceId, userId, ...toRow(input) }).returning();
      return toBooking(row!);
    });
    this.projection.dispatch(workspaceId);
    return booking;
  }

  /** Replace one of the caller's own bookings with new days (Change dates). */
  async replace(workspaceId: string, userId: string, id: string, input: TimeOffBookingInput): Promise<TimeOffBooking> {
    const booking = await this.db.transaction(async (tx) => {
      await this.lockMember(tx, workspaceId, userId);
      await this.own(tx, workspaceId, userId, id);
      await this.assertFree(tx, workspaceId, userId, input, id);
      await this.assertLeaveType(tx, workspaceId, input);
      const [row] = await tx
        .update(timeOffBookings)
        .set({ ...toRow(input), updatedAt: new Date() })
        .where(eq(timeOffBookings.id, id))
        .returning();
      return toBooking(row!);
    });
    this.projection.dispatch(workspaceId);
    return booking;
  }

  async remove(workspaceId: string, userId: string, id: string): Promise<void> {
    const gone = await this.db
      .delete(timeOffBookings)
      .where(and(eq(timeOffBookings.id, id), eq(timeOffBookings.workspaceId, workspaceId), eq(timeOffBookings.userId, userId)))
      .returning({ id: timeOffBookings.id });
    if (!gone.length) throw new NotFoundException('Booking not found');
    this.projection.dispatch(workspaceId);
  }

  /** A `custom` booking points at a leave type of THIS workspace (422 otherwise: the type is part of what was sent, not a path). */
  private async assertLeaveType(tx: Tx, workspaceId: string, input: TimeOffBookingInput) {
    if (input.kind !== 'custom') return;
    const [row] = await tx
      .select({ id: timeOffLeaveTypes.id })
      .from(timeOffLeaveTypes)
      .where(and(eq(timeOffLeaveTypes.id, input.leave_type_id!), eq(timeOffLeaveTypes.workspaceId, workspaceId)));
    if (!row) throw codedException(422, 'time_off_leave_type_unknown', 'That leave type does not exist in this workspace', { leave_type_id: input.leave_type_id });
  }

  /** One writer per member at a time, so two saves at once cannot both pass the overlap check. */
  private async lockMember(tx: Tx, workspaceId: string, userId: string) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`time-off:${workspaceId}:${userId}`}))`);
  }

  /** The caller's own booking, or 404 — someone else's booking is not found, the same answer as a missing one. */
  private async own(tx: Tx, workspaceId: string, userId: string, id: string) {
    const [row] = await tx
      .select({ id: timeOffBookings.id })
      .from(timeOffBookings)
      .where(and(eq(timeOffBookings.id, id), eq(timeOffBookings.workspaceId, workspaceId), eq(timeOffBookings.userId, userId)));
    if (!row) throw new NotFoundException('Booking not found');
  }

  /** A day already in one of the caller's other bookings never takes a second one (409, naming the day). */
  private async assertFree(tx: Tx, workspaceId: string, userId: string, input: TimeOffBookingInput, except: string | null) {
    const row = toRow(input);
    const wanted = new Set(daysOf({ kind: row.kind, start: row.startDate, end: row.endDate, pairs: row.pairs }));
    const others = await tx
      .select()
      .from(timeOffBookings)
      .where(
        and(
          eq(timeOffBookings.workspaceId, workspaceId),
          eq(timeOffBookings.userId, userId),
          lte(timeOffBookings.startDate, row.endDate),
          gte(timeOffBookings.endDate, row.startDate),
          ...(except ? [ne(timeOffBookings.id, except)] : []),
        ),
      );
    for (const o of others) {
      const clash = daysOf({ kind: o.kind, start: o.startDate, end: o.endDate, pairs: o.pairs }).find((d) => wanted.has(d));
      if (clash) {
        throw codedException(409, 'time_off_overlap', `You already have time off marked on ${clash}`, { day: clash, booking_id: o.id });
      }
    }
  }
}

