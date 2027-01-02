import { z } from 'zod';

/**
 * Time off (ticket #1403) — a team calendar where each member marks their own days, to let colleagues know. Off until the
 * workspace's own admin turns it on (`settings.time_off`, Settings → General); while off every route is a 404. There is no
 * manager: an admin and a member are alike here (Anton, 2026-12-08).
 *
 *   vacation — a range of days, counted against the person's days (their allowance a year, TIME_OFF_DEFAULT_DAYS unless an admin set
 *              it; carried over unless an admin turned that off; their working weekdays only, never a holiday of theirs).
 *   sick, unpaid, custom — a range of days, tracked and shown on the calendar, NEVER counted against the days. `custom` is one of the
 *              extra types an admin named (leave_type_id).
 *   swap     — days off, each worked back on another day; never counted.
 *
 * Ticket #1432 — per-person TERMS, set by a workspace admin only (members read their own): a country's public-holiday preset plus single
 * days added or removed, the allowance, the working weekdays, carry-over on or off. With nothing set every person has exactly the terms
 * of before (TIME_OFF_DEFAULT_*), so no balance moves until an admin sets something. Terms apply to the person's WHOLE history: change
 * the allowance or a holiday and every year's balance is recomputed from the new terms (nothing is snapshotted per year).
 *
 * Dates are calendar days (`YYYY-MM-DD`), not instants: no time zone can move them.
 */
/**
 * Vacation days a year, the same for everyone; nobody sets it. What is not used carries over, year after year (Anton,
 * 2026-12-08): the days for year N are TIME_OFF_DEFAULT_DAYS × the years from the person's start to N, minus every working day
 * of vacation they marked in those years. Days used before the calendar existed are marked after the fact, like any other.
 */
export const TIME_OFF_DEFAULT_DAYS = 24;
/** The year Time off started: nobody's days are counted from before it, however long they have been in the workspace. */
export const TIME_OFF_FIRST_YEAR = 2026;

const isoDate = z.iso.date();
const MAX_VACATION_DAYS = 366;
const DAY_MS = 86_400_000;
const daysBetween = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS;

export const timeOffSwapPairSchema = z.object({
  /** The day taken off. */
  off: isoDate,
  /** The day worked instead. */
  work: isoDate,
});

/**
 * What a member sends to create or replace one of their own bookings. One flat object (not a union) so the API can declare
 * it as a request DTO: a vacation carries `start` + `end`, a swap carries `pairs`, and the other kind's fields are refused.
 */
/** Every kind that is a range of days (everything but a swap). Only `vacation` is counted against the person's days. */
export const TIME_OFF_RANGE_KINDS = ['vacation', 'sick', 'unpaid', 'custom'] as const;
export type TimeOffRangeKind = (typeof TIME_OFF_RANGE_KINDS)[number];
export const TIME_OFF_KINDS = [...TIME_OFF_RANGE_KINDS, 'swap'] as const;
export const timeOffHalfDaySchema = z.enum(['am', 'pm']);

export const timeOffBookingInputSchema = z
  .object({
    kind: z.enum(TIME_OFF_KINDS),
    start: isoDate.optional(),
    end: isoDate.optional(),
    pairs: z.array(timeOffSwapPairSchema).min(1).max(31).optional(),
    /** `custom` only: the admin-named type this is. */
    leave_type_id: z.uuid().optional(),
    /** A single-day booking that takes only the morning or the afternoon: counts 0.5 (a vacation) or nothing (the other kinds). */
    half_day: timeOffHalfDaySchema.optional(),
    /** Ticket #1436: a word to the approver with the request (at most 500 characters). Kept on the booking; only its owner, the approver and admins read it. */
    request_note: z.string().trim().max(500).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind !== 'swap') {
      if (!v.start || !v.end) ctx.addIssue({ code: 'custom', path: ['end'], message: `${v.kind === 'custom' ? 'a leave' : `a ${v.kind}`} needs start and end` });
      else if (v.end < v.start) ctx.addIssue({ code: 'custom', path: ['end'], message: 'end is before start' });
      else if (daysBetween(v.start, v.end) >= MAX_VACATION_DAYS)
        ctx.addIssue({ code: 'custom', path: ['end'], message: `a ${v.kind === 'custom' ? 'leave' : v.kind} is at most ${MAX_VACATION_DAYS} days` });
      if (v.pairs) ctx.addIssue({ code: 'custom', path: ['pairs'], message: `a ${v.kind} has no pairs` });
      if (v.kind === 'custom' && !v.leave_type_id) ctx.addIssue({ code: 'custom', path: ['leave_type_id'], message: 'a custom leave needs leave_type_id' });
      if (v.kind !== 'custom' && v.leave_type_id) ctx.addIssue({ code: 'custom', path: ['leave_type_id'], message: 'only a custom leave has a leave_type_id' });
      if (v.half_day && v.start && v.end && v.start !== v.end) ctx.addIssue({ code: 'custom', path: ['half_day'], message: 'a half day is a single day: start and end must be the same day' });
      return;
    }
    if (v.leave_type_id) ctx.addIssue({ code: 'custom', path: ['leave_type_id'], message: 'a swap has no leave_type_id' });
    if (v.half_day) ctx.addIssue({ code: 'custom', path: ['half_day'], message: 'a swap has no half day' });
    if (!v.pairs) return ctx.addIssue({ code: 'custom', path: ['pairs'], message: 'a swap needs pairs: [{ off, work }]' });
    if (v.start || v.end) ctx.addIssue({ code: 'custom', path: ['start'], message: 'a swap has no start or end: its days are its pairs' });
    const seen = new Set<string>();
    v.pairs.forEach((p, i) => {
      for (const [key, day] of [['off', p.off], ['work', p.work]] as const) {
        if (seen.has(day)) ctx.addIssue({ code: 'custom', path: ['pairs', i, key], message: `${day} is used twice in this swap` });
        seen.add(day);
      }
    });
  });
export type TimeOffBookingInput = z.infer<typeof timeOffBookingInputSchema>;

/**
 * Ticket #1436 - approvals. Present ONLY when a booking is not simply approved (so, with approvals off, a booking looks exactly as
 * before): `status` 'pending' (waiting for its approver; shown as Pending, counted as requested, not used) or 'declined' (only ever
 * returned to its owner). `approver` is who it waits for; null = no one in particular, any admin can decide.
 */
export const timeOffStatusSchema = z.enum(['pending', 'approved', 'declined']);
export type TimeOffStatus = z.infer<typeof timeOffStatusSchema>;
const approvalFields = {
  status: timeOffStatusSchema.optional(),
  /** Only on the CALLER's own booking: another person's approver is never shown to anyone on the calendar (admins and approvers read it on /requests). */
  approver: z.object({ user_id: z.string(), name: z.string() }).nullable().optional(),
  /** Only on the caller's own booking, and only when they sent one. */
  request_note: z.string().optional(),
};

/**
 * Ticket #1455 made a member read a teammate's sick, unpaid, named leave and swap as `away`; ticket #1460 reversed it: every viewer reads
 * the real kind, so the server no longer produces `away`. It stays a valid response value only so a client typed against ticket #1455
 * keeps compiling; do not build on it. Nobody can book `away`.
 */
export const TIME_OFF_AWAY = 'away' as const;

export const timeOffBookingSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.uuid(),
    user_id: z.string(),
    /** The real kind, for every viewer (ticket #1460). `away` (ticket #1455) is no longer sent: see TIME_OFF_AWAY. */
    kind: z.enum([...TIME_OFF_RANGE_KINDS, TIME_OFF_AWAY]),
    start: isoDate,
    end: isoDate,
    /** Present only on a half day. */
    half_day: timeOffHalfDaySchema.optional(),
    /** Present only on a `custom` leave. */
    leave_type_id: z.uuid().optional(),
    ...approvalFields,
  }),
  z.object({ id: z.uuid(), user_id: z.string(), kind: z.literal('swap'), pairs: z.array(timeOffSwapPairSchema), ...approvalFields }),
]);
export type TimeOffBooking = z.infer<typeof timeOffBookingSchema>;

/** GET …/time-off — the window of days to return bookings for, and the year the days carried over are counted into. */
export const timeOffQuerySchema = z
  .object({
    year: z.coerce.number().int().min(2000).max(2100),
    from: isoDate,
    to: isoDate,
    /**
     * Ticket #1452 - the viewer's own calendar day, which splits `used` (before it) from `booked` (from it on). Default: the server's
     * UTC day. A calendar day, not an instant, so no time zone is guessed on the server.
     */
    today: isoDate.describe('Your own calendar day (YYYY-MM-DD): days before it are `used`, from it on `booked`. Default: the server UTC day.').optional(),
  })
  .refine((q) => q.from <= q.to && daysBetween(q.from, q.to) <= 1100, {
    message: 'from must be on or before to, and the window at most three years',
    path: ['to'],
  });
export type TimeOffQuery = z.infer<typeof timeOffQuerySchema>;

/**
 * Ticket #1455 - THE BALANCE FIELDS (`carried_over`, `days_left`, `used`, `booked`, `requested`) are present for the CALLER's own entry and
 * for every entry when the caller is an admin; for a teammate of a plain member they are ABSENT (with per-person terms a balance reveals
 * the deal). So they are optional here, and a reader must not treat "absent" as 0. Who may see them is decided in one place:
 * apps/api/src/time-off/leave-visibility.ts.
 */
export const timeOffPersonSchema = z.object({
  user_id: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  /**
   * Days brought into `year` from the years before it, counted by the server (nobody sets it): their allowance (TIME_OFF_DEFAULT_DAYS unless set) for each
   * year from the person's start (the year they joined the workspace, not before TIME_OFF_FIRST_YEAR) to `year − 1`, minus the
   * working days (their working weekdays, no holiday of theirs, a half day 0.5) of their vacations in those years. Negative when they took more than they had. 0 in their first year, and always 0 when an admin turned carry-over off. A whole number
   * until an admin sets a fractional allowance or someone books a half day (then a multiple of 0.5).
   */
  carried_over: z.number().optional(),
  /**
   * Days left for `year`: what it holds (TIME_OFF_DEFAULT_DAYS + carried_over) minus the working days of the person's vacations
   * in it, planned ones included — so it is also what will carry into `year + 1`. The one number to quote for "how many days
   * does X have left".
   */
  days_left: z.number().optional(),
  /**
   * Ticket #1452 - this person's public holidays (their RESOLVED terms: own country, days added and removed, the workspace default behind)
   * that fall in the requested `from`..`to` window. Dates and names ONLY, for every person to every member (a day an ADMIN added for the person is named "Day off" to everyone but that person and admins; a preset's public name is shown to all): no source, country,
   * allowance, working weekdays, carry-over or approver comes with them. Always present (an empty list when none).
   */
  holidays: z.array(z.object({ date: isoDate, name: z.string() })),
  /**
   * Ticket #1452 - the working days of this person's vacations in `year` that are already behind them (before `today`), counted by the
   * same rule as `days_left` (their working weekdays, no holiday of theirs, a half day 0.5). Present only for the caller themself and
   * for an admin: a member never gets a teammate's. `used + booked` is exactly what the year's vacations take out of `days_left`.
   */
  used: z.number().optional(),
  /** Ticket #1452 - the same days from `today` on (today included): marked, not taken yet. Present only where `used` is. */
  booked: z.number().optional(),
  /**
   * Ticket #1436: working days of vacations waiting for approval in `year` (requested, not used: they are not in days_left). Present only when above 0
   * AND (ticket #1455) only where `used` is.
   */
  requested: z.number().optional(),
});
export type TimeOffPerson = z.infer<typeof timeOffPersonSchema>;

export const timeOffRequiresApprovalSchema = z.object({
  vacation: z.boolean(),
  sick: z.boolean(),
  unpaid: z.boolean(),
  custom: z.boolean(),
  swap: z.boolean(),
});
export type TimeOffRequiresApproval = z.infer<typeof timeOffRequiresApprovalSchema>;

export const timeOffCalendarSchema = z.object({
  /** The caller's user id. */
  me: z.string(),
  /**
   * Ticket #1436 - about the CALLER only, per kind of booking: does a new or changed booking of THAT kind wait for an approver? False for
   * every kind when approvals are off or the caller has no approver; false for `sick` while sick leave is exempt (the default); true
   * otherwise. The web needs nothing else (no workspace flag) to decide "Add" versus "Request".
   */
  requires_approval: timeOffRequiresApprovalSchema,
  /** The caller's OWN approver's name: null when there is none, when approvals are off, or when the approver has left (an admin decides then). Never anyone else's. */
  approver_name: z.string().nullable(),
  /** Ticket #1583: whether the CALLER is the named approver of at least one other active person. About the caller only: it never says who. Independent of the approvals switch. */
  approves_for_anyone: z.boolean(),
  /** Every member and admin of the workspace (no guests), the caller included. */
  people: z.array(timeOffPersonSchema),
  /** Bookings of those people that touch the requested window. */
  bookings: z.array(timeOffBookingSchema),
});
export type TimeOffCalendar = z.infer<typeof timeOffCalendarSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------
// Ticket #1432 — per-person terms and leave types. Read: GET …/time-off/terms/{user|me}. Write (workspace admin only): PATCH/DELETE.
// ---------------------------------------------------------------------------------------------------------------------------------

/** What today's behaviour is, and so what a person has until an admin sets something. */
export const TIME_OFF_DEFAULT_WEEKDAYS = [1, 2, 3, 4, 5] as const;
export const TIME_OFF_DEFAULT_CARRY_OVER = true;
export const TIME_OFF_MAX_ALLOWANCE = 366;
export const TIME_OFF_MAX_CUSTOM_TYPES = 20;

/** The country presets shipped with the app (the data file says which years it holds). */
export const TIME_OFF_HOLIDAY_COUNTRIES = ['UA', 'US', 'PH'] as const;
export const timeOffCountrySchema = z.enum(TIME_OFF_HOLIDAY_COUNTRIES);
export type TimeOffCountry = z.infer<typeof timeOffCountrySchema>;

/** ISO weekdays: 1 = Monday … 7 = Sunday. */
export const timeOffWeekdaySchema = z.number().int().min(1).max(7);

const holidayNameSchema = z.string().trim().min(1).max(80);
export const timeOffAddedHolidaySchema = z.object({ date: isoDate, name: holidayNameSchema.optional() });
export type TimeOffAddedHoliday = z.infer<typeof timeOffAddedHolidaySchema>;

/**
 * PATCH …/time-off/terms/{user}: only the keys present change; `null` puts one back to its default; an array replaces the whole list
 * (`[]` clears it). A day in both `added_holidays` and `removed_holidays` is refused (422).
 */
export const timeOffTermsPatchSchema = z
  .object({
    country: timeOffCountrySchema.nullable().optional(),
    allowance_days: z
      .number()
      .min(0)
      .max(TIME_OFF_MAX_ALLOWANCE)
      .refine((n) => Number.isInteger(n * 2), { message: 'allowance_days is a multiple of 0.5' })
      .nullable()
      .optional(),
    working_weekdays: z.array(timeOffWeekdaySchema).min(1).max(7).nullable().optional(),
    carry_over: z.boolean().nullable().optional(),
    /** Ticket #1436: who approves this person's bookings (an active admin or member, never the person). null = nobody: auto-approved. Per person only. */
    approver_id: z.string().min(1).nullable().optional(),
    added_holidays: z.array(timeOffAddedHolidaySchema).max(100).optional(),
    removed_holidays: z.array(isoDate).max(100).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.working_weekdays && new Set(v.working_weekdays).size !== v.working_weekdays.length)
      ctx.addIssue({ code: 'custom', path: ['working_weekdays'], message: 'a weekday is listed twice' });
    const added = (v.added_holidays ?? []).map((h) => h.date);
    if (new Set(added).size !== added.length) ctx.addIssue({ code: 'custom', path: ['added_holidays'], message: 'a day is added twice' });
    const removed = v.removed_holidays ?? [];
    if (new Set(removed).size !== removed.length) ctx.addIssue({ code: 'custom', path: ['removed_holidays'], message: 'a day is removed twice' });
    const both = added.find((d) => removed.includes(d));
    if (both) ctx.addIssue({ code: 'custom', path: ['removed_holidays'], message: `${both} is both added and removed` });
  });
export type TimeOffTermsPatch = z.infer<typeof timeOffTermsPatchSchema>;

/** The terms a person has, defaults filled in. */
export const timeOffTermsSchema = z.object({
  country: timeOffCountrySchema.nullable(),
  allowance_days: z.number(),
  working_weekdays: z.array(timeOffWeekdaySchema),
  carry_over: z.boolean(),
  /** Ticket #1436: the person's approver, or null (always null on the workspace default: an approver is per person). */
  approver_id: z.string().nullable(),
  added_holidays: z.array(timeOffAddedHolidaySchema),
  removed_holidays: z.array(isoDate),
  /** The years the country's preset holds days for (`null` with no country): outside them the preset contributes no holiday. */
  preset_years: z.object({ from: z.number().int(), to: z.number().int() }).nullable(),
});
export type TimeOffTerms = z.infer<typeof timeOffTermsSchema>;

export const timeOffHolidaySchema = z.object({ date: isoDate, name: z.string(), source: z.enum(['preset', 'added']) });
export type TimeOffHoliday = z.infer<typeof timeOffHolidaySchema>;

export const timeOffPersonTermsSchema = z.object({
  user_id: z.string(),
  name: z.string(),
  terms: timeOffTermsSchema,
  /** True when nothing is set: this person has exactly the defaults. */
  is_default: z.boolean(),
  /** Their holidays in `year` (the preset's, plus the ones added, minus the ones removed). Only when the request asks with `?year=`. */
  holidays: z.array(timeOffHolidaySchema).optional(),
  /** One-off days an admin added (+) or took off (−) for this person, oldest first. They are part of the balance's sum. */
  extra_days: z.array(z.lazy(() => timeOffExtraDaySchema)),
});
export type TimeOffPersonTerms = z.infer<typeof timeOffPersonTermsSchema>;

export const timeOffTermsQuerySchema = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() });
export type TimeOffTermsQuery = z.infer<typeof timeOffTermsQuerySchema>;

export const timeOffTermsListSchema = z.object({
  defaults: timeOffTermsSchema,
  people: z.array(timeOffPersonTermsSchema),
});
export type TimeOffTermsList = z.infer<typeof timeOffTermsListSchema>;

export const timeOffHolidayPresetSchema = z.object({
  country: timeOffCountrySchema,
  name: z.string(),
  years: z.object({ from: z.number().int(), to: z.number().int() }),
  /** Where the days come from, in words (a maintained public dataset, copied into the app; nothing is fetched at run time). */
  source: z.string(),
  holidays: z.array(z.object({ date: isoDate, name: z.string() })),
});
export type TimeOffHolidayPreset = z.infer<typeof timeOffHolidayPresetSchema>;

const leaveTypeName = z.string().trim().min(1).max(60);
export const timeOffLeaveTypeInputSchema = z.object({ name: leaveTypeName });
export type TimeOffLeaveTypeInput = z.infer<typeof timeOffLeaveTypeInputSchema>;

export const timeOffLeaveTypesSchema = z.object({
  /** Vacation, Sick, Unpaid, Swap: fixed, never renamed or removed. */
  built_in: z.array(z.object({ kind: z.enum(TIME_OFF_KINDS), name: z.string(), counts_against_allowance: z.boolean() })),
  /** Named by an admin; booked as `kind: "custom"` with this id. Tracked and shown, never counted against the days. */
  custom: z.array(z.object({ id: z.uuid(), name: z.string(), counts_against_allowance: z.literal(false) })),
});
export type TimeOffLeaveTypes = z.infer<typeof timeOffLeaveTypesSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------
// Ticket #1432 (scope added 2026-12-16) - the workspace's DEFAULT terms, and one-off extra days per person.
// Precedence, one rule: person's own value, else the workspace default, else the built-in default (24 days, Mon-Fri, carry-over on,
// no country). Holidays: the person's own country beats the workspace's; a day the person adds is a holiday and a day the person
// removes is not, whatever the workspace says; every other day of the workspace's list applies to them too.
// ---------------------------------------------------------------------------------------------------------------------------------

/** GET/PATCH …/time-off/workspace-terms: the terms of everyone who has not set their own. PATCH takes the same body as a person's. */
export const timeOffWorkspaceTermsSchema = z.object({
  terms: timeOffTermsSchema,
  /** True when the workspace has set nothing: its default is the built-in one. */
  is_default: z.boolean(),
});
export type TimeOffWorkspaceTerms = z.infer<typeof timeOffWorkspaceTermsSchema>;

export const TIME_OFF_MAX_EXTRA_DAYS = 366;
const extraDaysAmount = z
  .number()
  .min(-TIME_OFF_MAX_EXTRA_DAYS)
  .max(TIME_OFF_MAX_EXTRA_DAYS)
  .refine((n) => n !== 0, { message: 'days is not 0' })
  .refine((n) => Number.isInteger(n * 2), { message: 'days is a multiple of 0.5' });

/** POST …/time-off/extra-days/{user}: `days` is added to (or, negative, taken from) that year's allowance. */
export const timeOffExtraDayInputSchema = z.object({
  year: z.number().int().min(2000).max(2100),
  days: extraDaysAmount,
  note: z.string().trim().max(200).optional(),
});
export type TimeOffExtraDayInput = z.infer<typeof timeOffExtraDayInputSchema>;

export const timeOffExtraDaySchema = z.object({
  id: z.string().uuid(),
  user_id: z.string(),
  year: z.number().int(),
  days: z.number(),
  note: z.string().nullable(),
  /** The admin who added it. */
  created_by: z.string().nullable(),
  created_at: z.string(),
});
export type TimeOffExtraDay = z.infer<typeof timeOffExtraDaySchema>;

// ---------------------------------------------------------------------------------------------------------------------------------
// Ticket #1436 - approvals. Off by default (workspace setting `time_off_approvals`, PATCH /workspaces/{ws}). With it on, a new or changed
// booking of a person who HAS an approver is pending until the approver (or any admin, never the person) decides. Sick leave is exempt
// unless `time_off_sick_exempt` is turned off. Cancelling never needs approval.
// ---------------------------------------------------------------------------------------------------------------------------------
export const TIME_OFF_REMINDER_WORKING_DAYS = 3;
export const timeOffDecisionInputSchema = z.object({ note: z.string().trim().max(500).optional() });
export type TimeOffDecisionInput = z.infer<typeof timeOffDecisionInputSchema>;

export const timeOffRequestSchema = z.object({
  id: z.uuid(),
  user_id: z.string(),
  name: z.string(),
  kind: z.enum(TIME_OFF_KINDS),
  start: isoDate,
  end: isoDate,
  pairs: z.array(timeOffSwapPairSchema).optional(),
  half_day: timeOffHalfDaySchema.optional(),
  leave_type_id: z.uuid().optional(),
  status: timeOffStatusSchema,
  approver: z.object({ user_id: z.string(), name: z.string() }).nullable(),
  /** What the person wrote with the request, if anything. */
  request_note: z.string().nullable(),
  requested_at: z.string().nullable(),
  decided_by: z.object({ user_id: z.string().nullable(), name: z.string().nullable() }).nullable(),
  decided_at: z.string().nullable(),
  /** The approver's note on a decision, if any. */
  note: z.string().nullable(),
});
export type TimeOffRequest = z.infer<typeof timeOffRequestSchema>;

/** GET …/time-off/requests: `mine` = my bookings that are pending or declined; `waiting_for_me` = pending ones I can decide (I am the approver, or an admin), never my own. */
export const timeOffRequestsSchema = z.object({
  mine: z.array(timeOffRequestSchema),
  waiting_for_me: z.array(
    timeOffRequestSchema.extend({
      as: z.enum(['approver', 'admin']),
      /**
       * Ticket #1455 - the requester's days left for the year the request starts in (what they have BEFORE this request: a pending request
       * is not used yet), so the one who decides can see what the days are drawn from. Only here and never on the calendar: a plain member
       * approver reads no balance anywhere else. Always present from the server; optional only so older mocks still type.
       */
      days_left: z.number().optional(),
    }),
  ),
});
export type TimeOffRequests = z.infer<typeof timeOffRequestsSchema>;

/**
 * Ticket #1451 - decided history. GET …/time-off/requests/decided: the decisions already made, newest first, read from the audit events
 * ticket #1436 writes (`time_off.request_approved` / `time_off.request_declined`, kept for good: an event with no record is never purged).
 *   view=mine (default)  decisions on MY OWN requests: what each was decided, by whom, when, with the note. Any member.
 *   view=approver        decisions I MADE (an admin: everyone's). A member who is nobody's approver gets an empty list, not a 403.
 * `from`/`to` are calendar days (UTC) on the day it was decided, `to` inclusive; without `from` the window is the 12 months before `to`
 * (before today when `to` is absent), and the answer says which window it used. `status` keeps approved or declined only.
 */
export const TIME_OFF_DECIDED_DEFAULT_MONTHS = 12;
export const timeOffDecidedQuerySchema = z
  .object({
    view: z.enum(['mine', 'approver']).default('mine'),
    status: z.enum(['approved', 'declined']).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(500).optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from must be on or before to', path: ['to'] });
export type TimeOffDecidedQuery = z.infer<typeof timeOffDecidedQuerySchema>;

export const timeOffDecidedRowSchema = z.object({
  /** The decision's own id (the audit event): unique per decision, so a booking decided twice is two rows. */
  id: z.uuid(),
  booking_id: z.uuid(),
  user_id: z.string(),
  /** Who asked. */
  name: z.string(),
  /** The kind of leave, as the viewer may read it (leave-visibility.ts: the real kind, for every viewer). */
  kind: z.enum(TIME_OFF_KINDS),
  /** The booking's days as they stand now; null (with `booking_status` null) when the booking has since been removed. */
  start: isoDate.nullable(),
  end: isoDate.nullable(),
  pairs: z.array(timeOffSwapPairSchema).optional(),
  half_day: timeOffHalfDaySchema.optional(),
  leave_type_id: z.uuid().optional(),
  /** What was decided. */
  decision: z.enum(['approved', 'declined']),
  decided_by: z.object({ user_id: z.string().nullable(), name: z.string().nullable() }),
  decided_at: z.string(),
  /** The decider's note, if any. */
  note: z.string().nullable(),
  /** What the person wrote with the request, if anything. */
  request_note: z.string().nullable(),
  /** True for an approval made by an admin switching approvals off (decided_by is that admin). */
  auto: z.boolean(),
  /** The booking's status now: differs from `decision` when it was changed after the decision; null when removed. */
  booking_status: timeOffStatusSchema.nullable(),
});
export type TimeOffDecidedRow = z.infer<typeof timeOffDecidedRowSchema>;

export const timeOffDecidedSchema = z.object({
  data: z.array(timeOffDecidedRowSchema),
  /** Pass back as `cursor` for the next page; null on the last. */
  next_cursor: z.string().nullable(),
  /** The window used (calendar days, UTC): `from` is the default when the caller sent none; `to` is null = up to now. */
  from: isoDate,
  to: isoDate.nullable(),
});
export type TimeOffDecided = z.infer<typeof timeOffDecidedSchema>;

/**
 * Ticket #1435 - a person's private calendar feed (an iCal URL they add to Google, Apple or Outlook by URL). Read: GET …/time-off/feed.
 * Turn on: POST …/time-off/feed. New address (the old one stops): POST …/time-off/feed/rotate. Off: DELETE …/time-off/feed.
 * `url` is a capability URL - whoever holds it reads the feed - so it is only ever answered to its own person, and is null while the feed is off.
 */
export const timeOffFeedSchema = z.object({
  enabled: z.boolean(),
  url: z.string().nullable(),
});
export type TimeOffFeed = z.infer<typeof timeOffFeedSchema>;

/** Ticket #1435 - an IANA zone name ("Europe/Berlin"): what `time_off_timezone` accepts. Checked by the runtime's own zone database. */
export const timeOffTimezoneSchema = z.string().trim().min(1).max(64).refine(
  (v) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: v });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'not a time zone name (use one like "Europe/Berlin")' },
);
