import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, gte, inArray, lt, lte, ne, sql } from 'drizzle-orm';
import {
  TIME_OFF_FIRST_YEAR,
  type TimeOffBooking,
  type TimeOffBookingInput,
  TIME_OFF_DECIDED_DEFAULT_MONTHS,
  type TimeOffDecided,
  type TimeOffDecidedQuery,
  type TimeOffDecidedRow,
  type TimeOffCalendar,
  type TimeOffQuery,
  type TimeOffRangeKind,
  type TimeOffRequest,
  type TimeOffRequests,
  type TimeOffStatus,
  type TimeOffTerms,
} from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { activityEvents, memberships, timeOffBookings, timeOffExtraDays, timeOffLeaveTypes, user, workspaces } from '../db/schema';
import { codedException } from '../common/coded-exception';
import { TimeOffApprovalsNotifier } from './time-off-approvals-notifier';
import { cursorTimestampSql, encodeKeysetCursor, keysetCondition } from '../activity/keyset-cursor';
import { bookingsVisibleTo, canSeeBalance, kindShownTo } from './leave-visibility';
import { DECISION_EVENT_TYPES, recordRequestApproved, recordRequestDeclined } from './time-off-audit';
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

/**
 * Ticket #1436: a booking shows `status` only when it is not simply approved, so with approvals off it is unchanged. Its `approver` and
 * `request_note` are shown ONLY to its owner (`viewerId`): a teammate sees a pending booking as pending and nothing about who decides it or why.
 */
function toBooking(row: BookingRow, viewerId: string, approverName?: Map<string, string>): TimeOffBooking {
  const own = row.userId === viewerId;
  const approval =
    row.status === 'approved'
      ? {}
      : {
          status: row.status as TimeOffStatus,
          ...(own ? { approver: row.approverId && approverName?.has(row.approverId) ? { user_id: row.approverId, name: approverName.get(row.approverId)! } : null } : {}),
        };
  const note = own && row.requestNote ? { request_note: row.requestNote } : {};
  if (row.kind === 'swap') return { id: row.id, user_id: row.userId, kind: 'swap', pairs: row.pairs ?? [], ...approval, ...note };
  return {
    id: row.id,
    user_id: row.userId,
    kind: row.kind as TimeOffRangeKind,
    start: row.startDate,
    end: row.endDate,
    ...(row.halfDay ? { half_day: row.halfDay as 'am' | 'pm' } : {}),
    ...(row.leaveTypeId ? { leave_type_id: row.leaveTypeId } : {}),
    ...approval,
    ...note,
  };
}

/**
 * Ticket #1436 - THE rule for "does a booking of this kind wait for an approver": approvals on, the person HAS an approver, and not
 * sick leave while it is exempt. The booking path (`approvalFor`) and what the calendar tells the caller (`requires_approval`) both ask
 * this, so what the web shows and what the server does cannot drift.
 */
function needsApproval(settings: { on: boolean; sickExempt: boolean }, hasApprover: boolean, kind: string): boolean {
  return settings.on && hasApprover && !(kind === 'sick' && settings.sickExempt);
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
    /** Ticket #1436 - the Inbox notification and the email of a request and of a decision. */
    private readonly notifier: TimeOffApprovalsNotifier,
  ) {}

  /** Ticket #1436: the two workspace switches. Approvals are OFF unless an admin turned them on; sick leave is exempt unless the admin turned that off. */
  async approvalSettings(workspaceId: string): Promise<{ on: boolean; sickExempt: boolean }> {
    const [ws] = await this.db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId));
    const st = (ws?.settings ?? {}) as Record<string, unknown>;
    return { on: st['time_off_approvals'] === true, sickExempt: st['time_off_sick_exempt'] !== false };
  }

  /**
   * Ticket #1436 - does this new or changed booking of `userId` wait for an approver? Only with approvals on, only for a person who HAS an
   * approver (none = approved at once), and never for sick leave while it is exempt. `recipients` = who is asked: the approver, or every
   * admin when the person's approver has since left (a request is never silently approved because its approver is gone).
   */
  private async approvalFor(workspaceId: string, userId: string, kind: string) {
    const settings = await this.approvalSettings(workspaceId);
    const none = { pending: false as const, approverId: null as string | null, recipients: [] as string[] };
    const own = (await storedTermsOf(this.db, workspaceId, [userId])).get(userId);
    const wanted = own?.approverId ?? null;
    if (!needsApproval(settings, wanted !== null, kind)) return none;
    if (!wanted) return none;
    const active = (await this.people(workspaceId)).some((p) => p.userId === wanted);
    return {
      pending: true as const,
      approverId: active ? wanted : null,
      recipients: active ? [wanted] : await this.notifier.adminIds(workspaceId, userId),
    };
  }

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
   * Who sees what (ticket #1455, rules in leave-visibility.ts): the BALANCE fields (`carried_over`, `days_left`, `used`, `booked`,
   * `requested`) are the caller's own and, for an admin, everyone's; a teammate of a member has none of them. A teammate's leave KIND
   * (sick, unpaid, named leave, swap) is open to every member (ticket #1460). The holidays are the one thing about a teammate's terms a member reads, and only their dates and
   * names (ticket #1452).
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
                // Ticket #1436: a declined booking is gone from the calendar (its owner reads it on /requests).
                ne(timeOffBookings.status, 'declined'),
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
            requested: new Map<string, number>(),
            used: new Map<string, number>(),
            booked: new Map<string, number>(),
            holidays: new Map<string, Array<{ date: string; name: string; source: string }>>(),
          },
        ];
    const sees = (id: string) => canSeeBalance(viewer, id);
    const names = new Map(people.map((p) => [p.userId, p.name]));
    // Ticket #1436: what the CALLER is told about their OWN approver - never anyone else's.
    const settings = await this.approvalSettings(workspaceId);
    const myApprover = settings.on ? ((await storedTermsOf(this.db, workspaceId, [me])).get(me)?.approverId ?? null) : null;
    const asks = (kind: TimeOffBookingInput['kind']) => needsApproval(settings, myApprover !== null, kind);
    // Ticket #1583: is the CALLER the named approver of anyone (another active person)? A yes/no about the caller, never who.
    const approvees = ids.length > 0 ? [...(await storedTermsOf(this.db, workspaceId, ids.filter((id) => id !== me))).values()].filter((t) => t.approverId === me) : [];
    return {
      me,
      approves_for_anyone: approvees.length > 0,
      requires_approval: { vacation: asks('vacation'), sick: asks('sick'), unpaid: asks('unpaid'), custom: asks('custom'), swap: asks('swap') },
      approver_name: myApprover ? (names.get(myApprover) ?? null) : null,
      people: people.map((p) => ({
        user_id: p.userId,
        name: p.name,
        image: p.image,
        // An ADMIN-ADDED day may carry a personal name an admin typed: a teammate reads it as "Day off" (ticket #1452); a preset's public
        // name is public, and the person themself and an admin read every real name.
        holidays: (balances.holidays.get(p.userId) ?? [])
          .filter((h) => h.date >= q.from && h.date <= q.to)
          .map((h) => ({ date: h.date, name: sees(p.userId) || h.source === 'preset' ? h.name : 'Day off' })),
        ...(sees(p.userId)
          ? {
              carried_over: balances.carried.get(p.userId) ?? 0,
              days_left: balances.left.get(p.userId) ?? 0,
              used: balances.used.get(p.userId) ?? 0,
              booked: balances.booked.get(p.userId) ?? 0,
              ...(balances.requested.get(p.userId) ? { requested: balances.requested.get(p.userId)! } : {}),
            }
          : {}),
      })),
      bookings: bookingsVisibleTo(viewer, rows.map((r) => toBooking(r, me, names))),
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
            .select({ userId: timeOffBookings.userId, start: timeOffBookings.startDate, end: timeOffBookings.endDate, half: timeOffBookings.halfDay, status: timeOffBookings.status })
            .from(timeOffBookings)
            .where(
              and(
                eq(timeOffBookings.workspaceId, workspaceId),
                eq(timeOffBookings.kind, 'vacation'),
                // Ticket #1436: approved days are USED, pending ones are REQUESTED (counted apart below), declined ones count for nothing.
                inArray(timeOffBookings.status, ['approved', 'pending']),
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
    // Only APPROVED days are in `used`, as in days_left: a pending request is `requested`, a declined one is not read at all.
    const behind = new Map<string, number>();
    const requested = new Map<string, number>();
    for (const b of bookings) {
      const mine = terms.get(b.userId)!;
      const from = `${startOf.get(b.userId)}-01-01`;
      const to = `${year}-12-31`;
      const perYear = used.get(b.userId) ?? new Map<number, number>();
      for (const d of daysOf({ kind: 'vacation', start: b.start, end: b.end })) {
        if (d < from || d > to) continue;
        const n = countedDays(mine.t, mine.holidays, [d], b.half);
        if (b.status === 'pending') {
          if (n && Number(d.slice(0, 4)) === year) requested.set(b.userId, (requested.get(b.userId) ?? 0) + n);
          continue;
        }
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
    return { carried, left, requested, used: usedNow, booked, holidays };
  }

  async create(workspaceId: string, userId: string, input: TimeOffBookingInput): Promise<TimeOffBooking> {
    const ask = await this.approvalFor(workspaceId, userId, input.kind);
    const row = await this.db.transaction(async (tx) => {
      await this.lockMember(tx, workspaceId, userId);
      await this.assertFree(tx, workspaceId, userId, input, null);
      await this.assertLeaveType(tx, workspaceId, input);
      const [created] = await tx
        .insert(timeOffBookings)
        .values({ workspaceId, userId, ...toRow(input), requestNote: input.request_note?.trim() || null, ...this.requestColumns(ask) })
        .returning();
      return created!;
    });
    this.projection.dispatch(workspaceId);
    if (ask.pending) await this.announce(workspaceId, row, ask.recipients);
    return toBooking(row, userId, await this.namesOf(row));
  }

  /** The columns of a booking that is (re-)requested, or approved at once. */
  private requestColumns(ask: { pending: boolean; approverId: string | null }) {
    return ask.pending
      ? { status: 'pending', approverId: ask.approverId, requestedAt: new Date(), decidedBy: null, decidedAt: null, decisionNote: null, remindedAt: null }
      : { status: 'approved', approverId: null, requestedAt: null, decidedBy: null, decidedAt: null, decisionNote: null, remindedAt: null };
  }

  private async announce(workspaceId: string, row: BookingRow, recipients: string[]) {
    const [me] = await this.db.select({ name: user.name }).from(user).where(eq(user.id, row.userId));
    await this.notifier.requested(workspaceId, row, { id: row.userId, name: me?.name ?? 'Someone' }, recipients);
  }

  private async namesOf(row: BookingRow): Promise<Map<string, string>> {
    if (!row.approverId) return new Map();
    const [u] = await this.db.select({ name: user.name }).from(user).where(eq(user.id, row.approverId));
    return new Map(u ? [[row.approverId, u.name]] : []);
  }

  /**
   * Replace one of the caller's own bookings with new days (Change dates). With approvals on, changing the days makes the booking
   * pending again (an approved one stops counting until it is approved again; a declined one is asked again); saving the very same
   * days changes nothing. A change to a booking that is still pending keeps its place (it is not asked twice, nor reminded again).
   */
  async replace(workspaceId: string, userId: string, id: string, input: TimeOffBookingInput): Promise<TimeOffBooking> {
    const ask = await this.approvalFor(workspaceId, userId, input.kind);
    const { row, announce } = await this.db.transaction(async (tx) => {
      await this.lockMember(tx, workspaceId, userId);
      const before = await this.own(tx, workspaceId, userId, id);
      await this.assertFree(tx, workspaceId, userId, input, id);
      await this.assertLeaveType(tx, workspaceId, input);
      const next = toRow(input);
      const same =
        before.kind === next.kind &&
        before.startDate === next.startDate &&
        before.endDate === next.endDate &&
        JSON.stringify(before.pairs) === JSON.stringify(next.pairs) &&
        before.leaveTypeId === next.leaveTypeId &&
        before.halfDay === next.halfDay;
      // Same days, and not declined: nothing to decide again.
      const requestNote = input.request_note?.trim() || null;
      if (same && before.status !== 'declined') {
        // Nothing to decide again; a changed note is still saved.
        if (before.requestNote === requestNote) return { row: before, announce: false };
        const [noted] = await tx.update(timeOffBookings).set({ requestNote, updatedAt: new Date() }).where(eq(timeOffBookings.id, id)).returning();
        return { row: noted!, announce: false };
      }
      const stillWaiting = before.status === 'pending' && ask.pending;
      const columns = stillWaiting ? { status: 'pending', approverId: ask.approverId } : this.requestColumns(ask);
      const [updated] = await tx
        .update(timeOffBookings)
        .set({ ...next, requestNote, ...columns, updatedAt: new Date() })
        .where(eq(timeOffBookings.id, id))
        .returning();
      return { row: updated!, announce: ask.pending && !stillWaiting };
    });
    this.projection.dispatch(workspaceId);
    if (announce) await this.announce(workspaceId, row, ask.recipients);
    return toBooking(row, userId, await this.namesOf(row));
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
      .select()
      .from(timeOffBookings)
      .where(and(eq(timeOffBookings.id, id), eq(timeOffBookings.workspaceId, workspaceId), eq(timeOffBookings.userId, userId)));
    if (!row) throw new NotFoundException('Booking not found');
    return row;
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
          ne(timeOffBookings.status, 'declined'), // ticket #1436: a declined booking holds no day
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

  // ---- Ticket #1436: approvals ------------------------------------------------------------------------------------------------

  /** One booking as a request: who, which days, who it waits for, and how it was decided. */
  private async requestViews(workspaceId: string, rows: BookingRow[]): Promise<TimeOffRequest[]> {
    const ids = [...new Set(rows.flatMap((r) => [r.userId, r.approverId, r.decidedBy]).filter((x): x is string => !!x))];
    const names = new Map(ids.length ? (await this.db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids))).map((u) => [u.id, u.name] as const) : []);
    return rows.map((r) => ({
      id: r.id,
      user_id: r.userId,
      name: names.get(r.userId) ?? '',
      kind: r.kind as TimeOffRequest['kind'],
      start: r.startDate,
      end: r.endDate,
      ...(r.kind === 'swap' ? { pairs: r.pairs ?? [] } : {}),
      ...(r.halfDay ? { half_day: r.halfDay as 'am' | 'pm' } : {}),
      ...(r.leaveTypeId ? { leave_type_id: r.leaveTypeId } : {}),
      status: r.status as TimeOffStatus,
      approver: r.approverId ? { user_id: r.approverId, name: names.get(r.approverId) ?? '' } : null,
      request_note: r.requestNote,
      requested_at: r.requestedAt?.toISOString() ?? null,
      decided_by: r.decidedAt ? { user_id: r.decidedBy, name: r.decidedBy ? (names.get(r.decidedBy) ?? null) : null } : null,
      decided_at: r.decidedAt?.toISOString() ?? null,
      note: r.decisionNote,
    }));
  }

  /** Ticket #1455: each request's requester's days left for the year the request starts in, keyed by request id (before the request: pending days are not used). */
  private async daysLeftFor(workspaceId: string, requests: TimeOffRequest[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!requests.length) return out;
    const today = new Date().toISOString().slice(0, 10);
    const everyone = await this.people(workspaceId);
    for (const year of new Set(requests.map((r) => Number(r.start.slice(0, 4))))) {
      const ofYear = requests.filter((r) => Number(r.start.slice(0, 4)) === year);
      const who = everyone.filter((p) => ofYear.some((r) => r.user_id === p.userId));
      if (!who.length) continue;
      const { left } = await this.balances(workspaceId, who, year, today);
      for (const r of ofYear) if (left.has(r.user_id)) out.set(r.id, left.get(r.user_id)!);
    }
    return out;
  }

  /** My own pending and declined bookings (a declined one carries the approver's note), and the pending ones I may decide. */
  async requests(workspaceId: string, me: { userId: string; role: string }): Promise<TimeOffRequests> {
    const rows = await this.db
      .select()
      .from(timeOffBookings)
      .where(
        and(
          eq(timeOffBookings.workspaceId, workspaceId),
          inArray(timeOffBookings.status, ['pending', 'declined']),
          me.role === 'admin' ? undefined : sql`(${timeOffBookings.userId} = ${me.userId} OR ${timeOffBookings.approverId} = ${me.userId})`,
        ),
      )
      .orderBy(asc(timeOffBookings.startDate));
    const people = new Set((await this.people(workspaceId)).map((p) => p.userId));
    const views = await this.requestViews(workspaceId, rows.filter((r) => r.userId === me.userId || (r.status === 'pending' && people.has(r.userId))));
    const waiting = views.filter((v) => v.status === 'pending' && v.user_id !== me.userId);
    const left = await this.daysLeftFor(workspaceId, waiting);
    return {
      mine: views.filter((v) => v.user_id === me.userId),
      waiting_for_me: waiting.map((v) => ({
        ...v,
        as: v.approver?.user_id === me.userId ? ('approver' as const) : ('admin' as const),
        // Ticket #1455: the ONE place an approver reads a requester's balance - inside the request, never on the calendar.
        ...(left.has(v.id) ? { days_left: left.get(v.id)! } : {}),
      })),
    };
  }

  /**
   * Ticket #1451 - the decisions already made, newest first (see `timeOffDecidedQuerySchema`). The SOURCE is the audit events
   * `time_off.request_approved` / `_declined` that `decide()` and the approvals switch write (never purged: no record id), not the booking
   * row, because the row forgets: editing a booking, or switching approvals off, clears its decided_* columns, and removing it takes the
   * decision with it. The booking is joined only for its days, which no event carries. A booking decided before ticket #1436 was never
   * "decided" (it was simply approved, no decider, no event) and is not here; a decided_* column with no event behind it cannot be
   * written (both happen in one transaction), so there is no second source to fall back to.
   *
   * WHO SEES WHAT: `mine` = decisions on the caller's own requests; `approver` = decisions the caller made, every decision for an admin.
   * Nobody ever gets a row about another person's request unless they decided it or are an admin. The kind goes through `kindShownTo`
   * and no balance (days_left, used, ...) is in a row: both are leave-visibility.ts's rules, as for GET …/requests.
   */
  async decided(workspaceId: string, me: { userId: string; role: string }, q: TimeOffDecidedQuery): Promise<TimeOffDecided> {
    const to = q.to ?? null;
    const anchor = to ? new Date(`${to}T00:00:00Z`) : new Date();
    const floor = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() - TIME_OFF_DECIDED_DEFAULT_MONTHS, anchor.getUTCDate()));
    const from = q.from ?? floor.toISOString().slice(0, 10);
    const personOf = sql<string | null>`${activityEvents.payload}->'object'->>'id'`;
    const events = await this.db
      .select({
        id: activityEvents.id,
        type: activityEvents.type,
        actorId: activityEvents.actorId,
        payload: activityEvents.payload,
        decidedAt: activityEvents.createdAt,
        cursorTs: cursorTimestampSql(activityEvents.createdAt),
      })
      .from(activityEvents)
      .where(
        and(
          eq(activityEvents.workspaceId, workspaceId),
          // Literals, never bound parameters: the partial index (activity_time_off_decisions_idx) is only proved to apply to constants.
          q.status ? sql`${activityEvents.type} = ${sql.raw(`'${DECISION_EVENT_TYPES[q.status]}'`)}` : sql`${activityEvents.type} IN (${sql.raw(Object.values(DECISION_EVENT_TYPES).map((t) => `'${t}'`).join(', '))})`,
          q.view === 'mine' ? sql`${personOf} = ${me.userId}` : me.role === 'admin' ? undefined : eq(activityEvents.actorId, me.userId),
          gte(activityEvents.createdAt, new Date(`${from}T00:00:00Z`)),
          to ? lt(activityEvents.createdAt, new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS)) : undefined,
          keysetCondition(activityEvents.createdAt, activityEvents.id, q.cursor),
        ),
      )
      .orderBy(desc(activityEvents.createdAt), desc(activityEvents.id))
      .limit(q.limit + 1);
    const page = events.slice(0, q.limit);
    const last = page[page.length - 1];
    const bookingIdOf = (e: (typeof page)[number]) => {
      const id = ((e.payload as { booking?: { id?: unknown } }).booking ?? {}).id;
      return typeof id === 'string' ? id : null;
    };
    const bookingIds = [...new Set(page.map(bookingIdOf).filter((x): x is string => !!x))];
    const bookings = new Map(
      bookingIds.length
        ? (await this.db.select().from(timeOffBookings).where(and(eq(timeOffBookings.workspaceId, workspaceId), inArray(timeOffBookings.id, bookingIds)))).map((b) => [b.id, b] as const)
        : [],
    );
    const personIds = page.map((e) => (e.payload as { object?: { id?: string } }).object?.id);
    const nameIds = [...new Set([...personIds, ...page.map((e) => e.actorId)].filter((x): x is string => !!x))];
    const names = new Map(nameIds.length ? (await this.db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, nameIds))).map((u) => [u.id, u.name] as const) : []);
    const data: TimeOffDecidedRow[] = [];
    for (const e of page) {
      const payload = e.payload as { object?: { id?: string; name?: string }; booking?: { id?: string; kind?: string }; note?: string | null; request_note?: string | null; auto?: boolean };
      const bookingId = bookingIdOf(e);
      const ownerId = payload.object?.id;
      if (!bookingId || !ownerId) continue;
      const b = bookings.get(bookingId);
      const kind = kindShownTo(me, ownerId, b?.kind ?? payload.booking?.kind ?? 'vacation') as TimeOffDecidedRow['kind'];
      data.push({
        id: e.id,
        booking_id: bookingId,
        user_id: ownerId,
        name: names.get(ownerId) ?? payload.object?.name ?? '',
        kind,
        start: b?.startDate ?? null,
        end: b?.endDate ?? null,
        ...(b?.kind === 'swap' ? { pairs: b.pairs ?? [] } : {}),
        ...(b?.halfDay ? { half_day: b.halfDay as 'am' | 'pm' } : {}),
        ...(b?.leaveTypeId ? { leave_type_id: b.leaveTypeId } : {}),
        decision: e.type === DECISION_EVENT_TYPES.approved ? 'approved' : 'declined',
        decided_by: { user_id: e.actorId, name: e.actorId ? (names.get(e.actorId) ?? null) : null },
        decided_at: e.decidedAt.toISOString(),
        note: payload.note ?? null,
        request_note: payload.request_note ?? null,
        auto: payload.auto === true,
        booking_status: b ? (b.status as TimeOffStatus) : null,
      });
    }
    return { data, next_cursor: events.length > q.limit && last ? encodeKeysetCursor({ t: last.cursorTs, id: last.id }) : null, from, to };
  }

  /**
   * Approve or decline a pending request. The caller is the booking's approver or an admin, and never its owner (nobody decides their own
   * days, an admin included). Decided under a row lock and with `status = 'pending'` in the WHERE, so two deciders cannot both win.
   * Declining keeps the row (status declined, with the note) so its owner can read why; it holds no day and counts for nothing.
   */
  async decide(
    workspaceId: string,
    me: { userId: string; role: string },
    id: string,
    decision: 'approved' | 'declined',
    note: string | undefined,
  ): Promise<TimeOffRequest> {
    const [pre] = await this.db.select().from(timeOffBookings).where(and(eq(timeOffBookings.id, id), eq(timeOffBookings.workspaceId, workspaceId)));
    if (!pre) throw new NotFoundException('Booking not found');
    if (pre.userId === me.userId) throw codedException(403, 'time_off_own_request', 'Nobody decides their own time off', {});
    if (me.role !== 'admin' && pre.approverId !== me.userId) throw new ForbiddenException('Only the approver of this request, or an admin, can decide it');
    const [person] = await this.db.select({ name: user.name }).from(user).where(eq(user.id, pre.userId));
    const [decider] = await this.db.select({ name: user.name }).from(user).where(eq(user.id, me.userId));
    const text = note?.trim() || null;
    // ONE instant for the booking's decided_at and the audit event's created_at: the decided history (ticket #1451) reads the event and
    // GET /requests reads the booking, and two clocks (the event's default is the transaction's now()) made them differ by a millisecond.
    const at = new Date();
    const row = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(timeOffBookings)
        .set({ status: decision, decidedBy: me.userId, decidedAt: at, decisionNote: text, updatedAt: at })
        .where(and(eq(timeOffBookings.id, id), eq(timeOffBookings.workspaceId, workspaceId), eq(timeOffBookings.status, 'pending')))
        .returning();
      if (!updated) throw codedException(409, 'time_off_not_pending', 'This request has already been decided or changed', { booking_id: id });
      const event = { workspaceId, object: { kind: 'person' as const, id: pre.userId, name: person?.name ?? '' }, extra: { booking: { id, kind: pre.kind }, note: text, request_note: pre.requestNote }, at };
      await (decision === 'approved' ? recordRequestApproved(tx, event) : recordRequestDeclined(tx, event));
      return updated;
    });
    this.projection.dispatch(workspaceId);
    await this.notifier.decided(workspaceId, row, { id: me.userId, name: decider?.name ?? 'Your approver' }, decision, text);
    return (await this.requestViews(workspaceId, [row]))[0]!;
  }
}
