import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import {
  TIME_OFF_DEFAULT_DAYS,
  TIME_OFF_FIRST_YEAR,
  type TimeOffBooking,
  type TimeOffBookingInput,
  type TimeOffCalendar,
  type TimeOffQuery,
} from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, timeOffBookings, user, workspaces } from '../db/schema';
import { codedException } from '../common/coded-exception';
import { TimeOffProjectionSubscriber } from './time-off-projection.subscriber';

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
  // The schema's refinement guarantees a vacation's start/end and a swap's pairs.
  if (input.kind === 'vacation') return { kind: 'vacation', startDate: input.start!, endDate: input.end!, pairs: null };
  const days = input.pairs!.flatMap((p) => [p.off, p.work]).sort();
  const pairs = [...input.pairs!].sort((a, b) => (a.off < b.off ? -1 : 1));
  return { kind: 'swap', startDate: days[0]!, endDate: days.at(-1)!, pairs };
}

function toBooking(row: BookingRow): TimeOffBooking {
  return row.kind === 'swap'
    ? { id: row.id, user_id: row.userId, kind: 'swap', pairs: row.pairs ?? [] }
    : { id: row.id, user_id: row.userId, kind: 'vacation', start: row.startDate, end: row.endDate };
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
  private people(workspaceId: string) {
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

  async calendar(workspaceId: string, me: string, q: TimeOffQuery): Promise<TimeOffCalendar> {
    const people = await this.people(workspaceId);
    const ids = people.map((p) => p.userId);
    const [rows, carried, left] = ids.length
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
          this.carriedInto(workspaceId, people, q.year),
          // Left for the year = what carries into the next one (planned days included).
          this.carriedInto(workspaceId, people, q.year + 1),
        ])
      : [[], new Map<string, number>(), new Map<string, number>()];
    return {
      me,
      people: people.map((p) => ({
        user_id: p.userId,
        name: p.name,
        image: p.image,
        carried_over: carried.get(p.userId) ?? 0,
        days_left: left.get(p.userId) ?? 0,
      })),
      bookings: rows.map(toBooking),
    };
  }

  /**
   * The days each person brings into `year` (Anton, 2026-12-08: unused days carry over, and keep adding up): TIME_OFF_DEFAULT_DAYS
   * for every year from their start to `year − 1`, minus the working days of their vacations in those years. Their start is the
   * year they joined this workspace, never before TIME_OFF_FIRST_YEAR. Nobody sets any of it.
   */
  private async carriedInto(workspaceId: string, people: Array<{ userId: string; joinedAt: Date }>, year: number) {
    const startOf = new Map(people.map((p) => [p.userId, Math.max(TIME_OFF_FIRST_YEAR, p.joinedAt.getUTCFullYear())]));
    const earliest = Math.min(...startOf.values());
    const before = earliest < year
      ? await this.db
          .select({ userId: timeOffBookings.userId, start: timeOffBookings.startDate, end: timeOffBookings.endDate })
          .from(timeOffBookings)
          .where(
            and(
              eq(timeOffBookings.workspaceId, workspaceId),
              eq(timeOffBookings.kind, 'vacation'),
              inArray(timeOffBookings.userId, [...startOf.keys()]),
              lte(timeOffBookings.startDate, `${year - 1}-12-31`),
              gte(timeOffBookings.endDate, `${earliest}-01-01`),
            ),
          )
      : [];
    const used = new Map<string, number>();
    for (const b of before) {
      const from = `${startOf.get(b.userId)}-01-01`;
      const to = `${year - 1}-12-31`;
      const n = daysOf({ kind: 'vacation', start: b.start, end: b.end }).filter((d) => d >= from && d <= to && isWorkingDay(d)).length;
      used.set(b.userId, (used.get(b.userId) ?? 0) + n);
    }
    return new Map(
      [...startOf].map(([userId, start]) => [userId, TIME_OFF_DEFAULT_DAYS * Math.max(0, year - start) - (used.get(userId) ?? 0)]),
    );
  }

  async create(workspaceId: string, userId: string, input: TimeOffBookingInput): Promise<TimeOffBooking> {
    const booking = await this.db.transaction(async (tx) => {
      await this.lockMember(tx, workspaceId, userId);
      await this.assertFree(tx, workspaceId, userId, input, null);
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
