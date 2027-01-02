// Time off (ticket #1404) — the calendar's own model: entries, dates, the balance, and how entries map to the API's bookings.
// The bookings themselves come from the API (time-off-data.ts); nothing here is mock data any more.
import { TIME_OFF_DEFAULT_DAYS, type TimeOffBooking, type TimeOffBookingInput } from '@storyos/schemas';
import { formatDayLabel } from '@/lib/format';

/** ISO calendar date, `YYYY-MM-DD`. Every date here is a whole day in UTC, so no time zone can shift it. */
export type Iso = string;
/** The colour family of a mark: a vacation, or either half of a day off worked back. */
export type Kind = 'vacation' | 'swap';
/** A user id. */
export type PersonId = string;

/** `group` = the booking an entry belongs to (the API's booking id): "Change" reopens the whole group. */
/** What a range of days is (ticket #1432): only `vacation` is counted against the person's days. */
/** `away` (ticket #1455): what the server once said for a TEAMMATE's sick / unpaid / named leave / swap day. Since ticket #1460 a teammate's real kind is sent again, so nothing produces it now; the literal stays valid (the schema keeps it) and is never mine, never saved. */
export type Leave = 'vacation' | 'sick' | 'unpaid' | 'custom' | 'away';
export type Vacation = {
  id: string;
  group: string;
  person: PersonId;
  /** Every range of days is drawn and edited as this one shape; `leave` says what it is (absent = a vacation, as before). */
  kind: 'vacation';
  from: Iso;
  to: Iso;
  leave?: Leave;
  /** `custom` only: the admin-named type. */
  leaveTypeId?: string;
  /** A single day taken as only its morning or afternoon. */
  half?: 'am' | 'pm';
  /** Ticket #1436: `pending` = asked for and waiting for its approver: drawn hatched, counted as requested, never as used. Absent = approved. */
  status?: 'pending';
  /** What the person wrote with the request (at most 500 characters); only the owner's own booking carries it. */
  requestNote?: string;
  /** Who a pending request waits for (null = any admin). */
  approver?: { id: string; name: string } | null;
};
export const leaveOf = (e: Vacation): Leave => e.leave ?? 'vacation';
/** One day off (`off`) or one day worked back (`work`); `pair` is the id of the other half, absent while unpaired. */
export type SwapDay = {
  id: string;
  group: string;
  person: PersonId;
  kind: 'off' | 'work';
  day: Iso;
  pair?: string;
  status?: 'pending';
};
export type Entry = Vacation | SwapDay;

/** Someone on the calendar, with the days they bring into this year (counted by the server from the years before; nobody sets it). */
export interface Person {
  id: PersonId;
  name: string;
  /** Absent for a teammate (ticket #1455: a member never reads another person's balance): never defaulted to 0, only my own row is read. */
  carriedOver?: number;
  /** Ticket #1457: their public holidays in the loaded window (dates and names only; an admin-added day reads "Day off" to teammates). */
  holidays: { date: Iso; name: string }[];
  /** Present only on my own row (and every row for an admin): working days of vacation before today / from today on. */
  used?: number;
  booked?: number;
  /** Ticket #1447: days left for the year, where the API sends it (my own row; every row for an admin). Absent for a teammate of a plain member, never 0. */
  daysLeft?: number;
  /** Ticket #1583: vacation days asked for and waiting for approval (not counted yet). Only where `used` is; absent = none. */
  requested?: number;
}

// Today is the real local date. Computed once per page load: a page left open over midnight keeps yesterday until a reload.
const now = new Date();
export const TODAY: Iso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
export const YEAR = now.getFullYear();

// ---- entries ---------------------------------------------------------------------------------------------------

let seq = 0;
/** A temporary id for an entry not saved yet; the API gives the real one. */
const nid = () => `new-${++seq}`;
/** The first and last day an entry covers. */
export const span = (e: Entry): [Iso, Iso] =>
  e.kind === 'vacation' ? [e.from, e.to] : [e.day, e.day];
/** `group` = the booking being changed, so a change replaces it instead of adding a second one. */
export const newVacation = (
  person: PersonId,
  from: Iso,
  to: Iso,
  group: string = nid(),
  extra: Pick<Vacation, 'leave' | 'leaveTypeId' | 'half' | 'requestNote'> = {},
): Entry[] => [{ id: nid(), group, person, kind: 'vacation', from, to, ...extra }];
/** Days off and days worked booked together: the i-th of each are a pair; the rest stay unpaired. */
export function newSwap(person: PersonId, offs: Iso[], works: Iso[], group: string = nid()): Entry[] {
  const o = offs.map((day) => ({ id: nid(), group, person, kind: 'off' as const, day }));
  const w = works.map((day) => ({ id: nid(), group, person, kind: 'work' as const, day }));
  return [
    ...o.map((x, i) => ({ ...x, pair: w[i]?.id })),
    ...w.map((x, i) => ({ ...x, pair: o[i]?.id })),
  ];
}
/** Without the given ids; a half whose other half went is left unpaired. */
export const without = (entries: Entry[], ids: string[]): Entry[] =>
  entries
    .filter((e) => !ids.includes(e.id))
    .map((e) =>
      e.kind !== 'vacation' && e.pair && ids.includes(e.pair) ? { ...e, pair: undefined } : e,
    );

// ---- the API's bookings ----------------------------------------------------------------------------------------

/** The API's bookings as calendar entries: a vacation is one entry, a swap two per pair (the day off and the day worked). */
export function fromBookings(bookings: TimeOffBooking[]): Entry[] {
  return bookings.flatMap((b): Entry[] => {
    if (b.kind === 'swap')
      return b.pairs.flatMap((p, i): SwapDay[] => [
        { id: `${b.id}:o${i}`, group: b.id, person: b.user_id, kind: 'off', day: p.off, pair: `${b.id}:w${i}`, ...(b.status === 'pending' ? { status: 'pending' as const } : {}) },
        { id: `${b.id}:w${i}`, group: b.id, person: b.user_id, kind: 'work', day: p.work, pair: `${b.id}:o${i}`, ...(b.status === 'pending' ? { status: 'pending' as const } : {}) },
      ]);
    // A declined request is not on the calendar (the person sees why on their own page, from the requests read).
    if (b.status === 'declined') return [];
    // Sick, unpaid and named leave (ticket #1432) are drawn and edited as the same range, tagged with what they are: only a
    // `vacation` is counted against the days (vacationUse), and saving one sends its own kind back, never a vacation.
    return [
      {
        id: b.id, group: b.id, person: b.user_id, kind: 'vacation', from: b.start, to: b.end,
        ...(b.kind !== 'vacation' ? { leave: b.kind } : {}),
        ...(b.leave_type_id ? { leaveTypeId: b.leave_type_id } : {}),
        ...(b.half_day ? { half: b.half_day } : {}),
        ...(b.request_note ? { requestNote: b.request_note } : {}),
        ...(b.status === 'pending' ? { status: 'pending' as const, approver: b.approver ? { id: b.approver.user_id, name: b.approver.name } : null } : {}),
      },
    ];
  });
}

/** One booking's entries as what the API takes; null when nothing savable is left (no vacation, no complete pair). */
export function toBookingInput(group: Entry[]): TimeOffBookingInput | null {
  const vac = group.find((e): e is Vacation => e.kind === 'vacation');
  if (vac) {
    const leave = leaveOf(vac);
    return {
      // `away` is only ever a teammate's entry as the server shows it to me: it is never mine, so it is never saved.
      kind: leave as TimeOffBookingInput['kind'],
      start: vac.from,
      end: vac.to,
      ...(leave === 'custom' && vac.leaveTypeId ? { leave_type_id: vac.leaveTypeId } : {}),
      ...(vac.half && vac.from === vac.to ? { half_day: vac.half } : {}),
      ...(vac.requestNote ? { request_note: vac.requestNote } : {}),
    };
  }
  const byId = new Map(group.map((e) => [e.id, e]));
  const pairs = group.flatMap((e) => {
    const w = e.kind === 'off' && e.pair ? byId.get(e.pair) : undefined;
    return e.kind === 'off' && w && w.kind === 'work' ? [{ off: e.day, work: w.day }] : [];
  });
  return pairs.length ? { kind: 'swap', pairs: pairs.sort((a, b) => (a.off < b.off ? -1 : 1)) } : null;
}

/** `was` = the booking before the op, so the op can be undone exactly (inverseOf). */
export type BookingOp =
  | { op: 'remove'; id: string; was: TimeOffBookingInput | null }
  | { op: 'replace'; id: string; input: TimeOffBookingInput; was: TimeOffBookingInput | null }
  | { op: 'create'; input: TimeOffBookingInput };

/**
 * What to send so the server holds `next` where it held `seen` — for `me`'s bookings only (nobody writes anyone else's).
 * Removals go first, so days a removed booking held are free before a new one takes them; a changed booking keeps its id
 * (one atomic PUT, never a remove + create that could lose it halfway).
 */
export function diffBookings(seen: Entry[], next: Entry[], me: PersonId): BookingOp[] {
  const groups = (list: Entry[]) => {
    const m = new Map<string, Entry[]>();
    for (const e of list) if (e.person === me) m.set(e.group, [...(m.get(e.group) ?? []), e]);
    return m;
  };
  const before = groups(seen);
  const after = groups(next);
  const ops: BookingOp[] = [];
  for (const [id, g] of before) {
    const now = after.get(id) && toBookingInput(after.get(id)!);
    const was = toBookingInput(g);
    if (!now) ops.push({ op: 'remove', id, was });
    else if (JSON.stringify(now) !== JSON.stringify(was)) ops.push({ op: 'replace', id, input: now, was });
  }
  for (const [id, g] of after) {
    const input = before.has(id) ? null : toBookingInput(g);
    if (input) ops.push({ op: 'create', input });
  }
  return ops.sort((a, b) => Number(a.op !== 'remove') - Number(b.op !== 'remove'));
}

/**
 * The op that undoes `op` once it went through: a created booking is removed (by the id the server gave it), a removed one is
 * created again, a replaced one gets its old days back. Undo sends exactly these, never "the whole calendar as it was" — that
 * would also revert a save made in between. null = nothing to undo.
 */
export function inverseOf(op: BookingOp, createdId?: string): BookingOp | null {
  if (op.op === 'create') return createdId ? { op: 'remove', id: createdId, was: op.input } : null;
  if (!op.was) return null;
  return op.op === 'remove'
    ? { op: 'create', input: op.was }
    : { op: 'replace', id: op.id, input: op.was, was: op.input };
}

// ---- dates -----------------------------------------------------------------------------------------------------

const toDate = (d: Iso) => new Date(`${d}T00:00:00Z`);
export const addDays = (d: Iso, n: number): Iso =>
  new Date(toDate(d).getTime() + n * 86_400_000).toISOString().slice(0, 10);
/** 0 = Sunday … 6 = Saturday. */
export const weekday = (d: Iso) => toDate(d).getUTCDay();
/** Monday of the week `d` falls in. */
export const weekStart = (d: Iso) => addDays(d, -((weekday(d) + 6) % 7));
/** Six Monday-first weeks from the week the month starting on `first` begins in: every month the same size, no blank days. */
export function sixWeeks(first: Iso): Iso[][] {
  return [0, 1, 2, 3, 4, 5].map((w) =>
    eachDay(addDays(weekStart(first), w * 7), addDays(weekStart(first), w * 7 + 6)),
  );
}
export const addMonths = (first: Iso, n: number): Iso => {
  const d = toDate(first);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)).toISOString().slice(0, 10);
};
export const fmtMonthYear = (first: Iso) =>
  formatDayLabel(toDate(first), 'monthYearLong', { utc: true, locale: 'en-GB' });
export const isWeekend = (d: Iso) => weekday(d) === 0 || weekday(d) === 6;

export function eachDay(from: Iso, to: Iso): Iso[] {
  const out: Iso[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export const workingDays = (from: Iso, to: Iso) =>
  eachDay(from, to).filter((d) => !isWeekend(d)).length;
/** "Fri 20 Nov", through the shared formatter (pinned to en-GB for the prototype's fixed wording). */
export function fmtDay(d: Iso): string {
  const date = toDate(d);
  const o = { utc: true, locale: 'en-GB' };
  return `${formatDayLabel(date, 'weekdayShort', o)} ${date.getUTCDate()} ${formatDayLabel(date, 'month', o)}`;
}
export const fmtMonth = (d: Iso) =>
  formatDayLabel(toDate(d), 'month', { utc: true, locale: 'en-GB' });

/** "28–31 Dec", "23 Mar – 2 Apr", or one day as "Fri 20 Nov". */
export function fmtRange(from: Iso, to: Iso): string {
  if (from === to) return fmtDay(from);
  const a = toDate(from);
  const b = toDate(to);
  if (fmtMonth(from) === fmtMonth(to)) return `${a.getUTCDate()}–${b.getUTCDate()} ${fmtMonth(to)}`;
  return `${a.getUTCDate()} ${fmtMonth(from)} – ${b.getUTCDate()} ${fmtMonth(to)}`;
}

// ---- balance ---------------------------------------------------------------------------------------------------

/**
 * Which days count for a person (ticket #1432): their working weekdays (ISO 1 = Monday), minus their holidays. The DEFAULT is
 * today's rule exactly, Mon–Fri and no holiday, so nothing moves until an admin sets something. This MIRRORS the server's rule to
 * preview a selection and split used from planned; the number a person is told they have left is the server's (days_left).
 */
export interface Counting {
  weekdays: number[];
  holidays: ReadonlySet<Iso>;
}
export const DEFAULT_COUNTING: Counting = { weekdays: [1, 2, 3, 4, 5], holidays: new Set() };
const isoWeekday = (d: Iso) => weekday(d) || 7;
/** A day that counts: one of the person's working weekdays and not a holiday of theirs. */
export const countsOn = (c: Counting, d: Iso) => c.weekdays.includes(isoWeekday(d)) && !c.holidays.has(d);
/** How many days a range takes from the person's days: 0 unless it is a vacation; a half day 0.5. */
export function countedDays(c: Counting, from: Iso, to: Iso, leave: Leave = 'vacation', half?: 'am' | 'pm'): number {
  if (leave !== 'vacation') return 0;
  const n = eachDay(from, to).filter((d) => countsOn(c, d)).length;
  return half && from === to ? n * 0.5 : n;
}

/**
 * Vacation working days already taken (on or before today) vs still planned, in today's year, against this year's days: the
 * `allowance` (24 unless an admin set it, plus any extra days) plus `carriedOver` from the years before (the server counts that).
 * Days marked after the fact count like any other: that is how a person enters what they used before the calendar existed.
 */
export function vacationUse(
  entries: Entry[],
  person: PersonId,
  carriedOver: number,
  today: Iso = TODAY,
  counting: Counting = DEFAULT_COUNTING,
  allowance: number = TIME_OFF_DEFAULT_DAYS,
) {
  const total = allowance + carriedOver;
  const year = today.slice(0, 4);
  let used = 0;
  let planned = 0;
  let requested = 0;
  for (const e of entries) {
    if (e.person !== person || e.kind !== 'vacation' || leaveOf(e) !== 'vacation') continue;
    for (const d of eachDay(e.from, e.to)) {
      if (!countsOn(counting, d) || !d.startsWith(year)) continue;
      const n = e.half && e.from === e.to ? 0.5 : 1;
      // A pending request is asked for, not taken: it never reduces what is left until its approver says yes (ticket #1436).
      if (e.status === 'pending') requested += n;
      else if (d <= today) used += n;
      else planned += n;
    }
  }
  return { used, planned, requested, left: total - used, free: Math.max(0, total - used - planned - requested) };
}

/** "Fri 20 Nov", or "Mon 23 – Fri 27 Nov" with the weekday on both ends: a teammate reads the first and last day at a glance. */
export function fmtSpan(from: Iso, to: Iso): string {
  if (from === to) return fmtDay(from);
  const a = fmtDay(from);
  return `${fmtMonth(from) === fmtMonth(to) ? a.split(' ').slice(0, 2).join(' ') : a} – ${fmtDay(to)}`;
}
