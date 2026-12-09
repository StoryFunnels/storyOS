import { z } from 'zod';

/**
 * Time off (ticket #1403) — a team calendar where each member marks their own days, to let colleagues know. Off until the
 * workspace's own admin turns it on (`settings.time_off`, Settings → General); while off every route is a 404. There is no
 * manager: an admin and a member are alike here (Anton, 2026-12-08).
 *
 *   vacation — a range of days, counted against the person's days (TIME_OFF_DEFAULT_DAYS a year, carried over; Mon–Fri only).
 *   swap     — days off, each worked back on another day; never counted.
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
export const timeOffBookingInputSchema = z
  .object({
    kind: z.enum(['vacation', 'swap']),
    start: isoDate.optional(),
    end: isoDate.optional(),
    pairs: z.array(timeOffSwapPairSchema).min(1).max(31).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'vacation') {
      if (!v.start || !v.end) ctx.addIssue({ code: 'custom', path: ['end'], message: 'a vacation needs start and end' });
      else if (v.end < v.start) ctx.addIssue({ code: 'custom', path: ['end'], message: 'end is before start' });
      else if (daysBetween(v.start, v.end) >= MAX_VACATION_DAYS)
        ctx.addIssue({ code: 'custom', path: ['end'], message: `a vacation is at most ${MAX_VACATION_DAYS} days` });
      if (v.pairs) ctx.addIssue({ code: 'custom', path: ['pairs'], message: 'a vacation has no pairs' });
      return;
    }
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
  z.object({ id: z.uuid(), user_id: z.string(), kind: z.literal('vacation'), start: isoDate, end: isoDate }),
  z.object({ id: z.uuid(), user_id: z.string(), kind: z.literal('swap'), pairs: z.array(timeOffSwapPairSchema) }),
]);
export type TimeOffBooking = z.infer<typeof timeOffBookingSchema>;

/** GET …/time-off — the window of days to return bookings for, and the year the days carried over are counted into. */
export const timeOffQuerySchema = z
  .object({
    year: z.coerce.number().int().min(2000).max(2100),
    from: isoDate,
    to: isoDate,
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
   * Days brought into `year` from the years before it, counted by the server (nobody sets it): TIME_OFF_DEFAULT_DAYS for each
   * year from the person's start (the year they joined the workspace, not before TIME_OFF_FIRST_YEAR) to `year − 1`, minus the
   * working days (Mon–Fri) of their vacations in those years. Negative when they took more than they had. 0 in their first year.
   */
  carried_over: z.number().int(),
  /**
   * Days left for `year`: what it holds (TIME_OFF_DEFAULT_DAYS + carried_over) minus the working days of the person's vacations
   * in it, planned ones included — so it is also what will carry into `year + 1`. The one number to quote for "how many days
   * does X have left".
   */
  days_left: z.number().int(),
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
