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

export const timeOffBookingSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.uuid(),
    user_id: z.string(),
    kind: z.enum(TIME_OFF_RANGE_KINDS),
    start: isoDate,
    end: isoDate,
    /** Present only on a half day. */
    half_day: timeOffHalfDaySchema.optional(),
    /** Present only on a `custom` leave. */
    leave_type_id: z.uuid().optional(),
  }),
  z.object({ id: z.uuid(), user_id: z.string(), kind: z.literal('swap'), pairs: z.array(timeOffSwapPairSchema) }),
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
  carried_over: z.number(),
  /**
   * Days left for `year`: what it holds (TIME_OFF_DEFAULT_DAYS + carried_over) minus the working days of the person's vacations
   * in it, planned ones included — so it is also what will carry into `year + 1`. The one number to quote for "how many days
   * does X have left".
   */
  days_left: z.number(),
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
});
export type TimeOffPerson = z.infer<typeof timeOffPersonSchema>;

export const timeOffCalendarSchema = z.object({
  /** The caller's user id. */
  me: z.string(),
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
