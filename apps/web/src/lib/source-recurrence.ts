/**
 * #340 — pure helpers for the Sources "Sync from…" recurrence picker. Kept out
 * of the dialog component so the form-state → API-recurrence mapping and the
 * human labels are unit-tested (source-recurrence.unit.test.ts) rather than
 * only exercised through the UI.
 *
 * Wall-clock slots are interpreted in UTC by the scheduler (see the API's
 * recurrence.ts), so the picker deals in plain hour/minute/weekday numbers.
 */

export type SourceRecurrence =
  | { kind: 'hourly'; minute: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; weekday: number; hour: number; minute: number };

export type RecurrenceKind = SourceRecurrence['kind'];

/** Default for a new source: daily at 09:00 — matches the API's default. */
export const DEFAULT_RECURRENCE: SourceRecurrence = { kind: 'daily', hour: 9, minute: 0 };

/** 0=Sunday … 6=Saturday, matching JS `Date.getUTCDay()` and the API schema. */
export const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const REPEAT_LABELS: Record<RecurrenceKind, string> = {
  daily: 'Every day',
  weekly: 'Every week',
  hourly: 'Every hour',
};

/** The flat form state the picker binds to. */
export interface RecurrenceFormState {
  kind: RecurrenceKind;
  /** "HH:MM" for daily/weekly. */
  timeOfDay: string;
  /** 0..6 for weekly. */
  weekday: number;
  /** 0..59 for hourly. */
  minute: number;
}

export const DEFAULT_RECURRENCE_FORM: RecurrenceFormState = {
  kind: 'daily',
  timeOfDay: '09:00',
  weekday: 1,
  minute: 0,
};

function parseTimeOfDay(value: string): { hour: number; minute: number } {
  const [h, m] = value.split(':');
  const hour = Math.min(Math.max(Number(h) || 0, 0), 23);
  const minute = Math.min(Math.max(Number(m) || 0, 0), 59);
  return { hour, minute };
}

/** Form state → the API recurrence body. */
export function buildRecurrence(form: RecurrenceFormState): SourceRecurrence {
  if (form.kind === 'hourly') {
    return { kind: 'hourly', minute: Math.min(Math.max(form.minute || 0, 0), 59) };
  }
  const { hour, minute } = parseTimeOfDay(form.timeOfDay);
  if (form.kind === 'weekly') {
    return { kind: 'weekly', weekday: Math.min(Math.max(form.weekday, 0), 6), hour, minute };
  }
  return { kind: 'daily', hour, minute };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * A human label for a source's cadence. Prefers the #340 recurrence; falls
 * back to the legacy coarse `schedule` string for sources that predate it.
 */
export function describeRecurrence(
  recurrence: SourceRecurrence | null | undefined,
  schedule: string,
): string {
  if (!recurrence) {
    return { '15m': 'Every 15 minutes', hour: 'Hourly', day: 'Daily' }[schedule] ?? schedule;
  }
  switch (recurrence.kind) {
    case 'hourly':
      return `Hourly at :${pad2(recurrence.minute)}`;
    case 'daily':
      return `Daily at ${pad2(recurrence.hour)}:${pad2(recurrence.minute)} UTC`;
    case 'weekly':
      return `Weekly on ${WEEKDAY_LABELS[recurrence.weekday]} at ${pad2(recurrence.hour)}:${pad2(
        recurrence.minute,
      )} UTC`;
  }
}

/** A saved recurrence → the picker's flat form state, so editing starts from what the source already does. */
export function recurrenceToForm(recurrence: SourceRecurrence): RecurrenceFormState {
  switch (recurrence.kind) {
    case 'hourly':
      return { ...DEFAULT_RECURRENCE_FORM, kind: 'hourly', minute: recurrence.minute };
    case 'daily':
      return { ...DEFAULT_RECURRENCE_FORM, kind: 'daily', timeOfDay: `${pad2(recurrence.hour)}:${pad2(recurrence.minute)}` };
    case 'weekly':
      return { ...DEFAULT_RECURRENCE_FORM, kind: 'weekly', weekday: recurrence.weekday, timeOfDay: `${pad2(recurrence.hour)}:${pad2(recurrence.minute)}` };
  }
}

/** The most recent slot at or before `now`. Mirrors `previousSlot` in apps/api/src/sources/recurrence.ts (UTC wall-clock). */
function previousSlot(r: SourceRecurrence, now: Date): Date {
  const slot = new Date(now);
  if (r.kind === 'hourly') {
    slot.setUTCMinutes(r.minute, 0, 0);
    if (slot.getTime() > now.getTime()) slot.setUTCHours(slot.getUTCHours() - 1);
    return slot;
  }
  slot.setUTCHours(r.hour, r.minute, 0, 0);
  if (r.kind === 'weekly') {
    slot.setUTCDate(slot.getUTCDate() - ((slot.getUTCDay() - r.weekday + 7) % 7));
    if (slot.getTime() > now.getTime()) slot.setUTCDate(slot.getUTCDate() - 7);
    return slot;
  }
  if (slot.getTime() > now.getTime()) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}

/** The slot after `previousSlot(now)`: the first instant strictly after `now` that matches the recurrence. */
function nextSlot(r: SourceRecurrence, now: Date): Date {
  const slot = previousSlot(r, now);
  if (r.kind === 'hourly') slot.setUTCHours(slot.getUTCHours() + 1);
  else if (r.kind === 'daily') slot.setUTCDate(slot.getUTCDate() + 1);
  else slot.setUTCDate(slot.getUTCDate() + 7);
  return slot;
}

export type NextRun = { kind: 'due' } | { kind: 'at'; at: Date };

/**
 * When a recurrence source runs next. The API has no stored "next run": the scheduler (every minute) runs a source when its last
 * sync is older than the most recent slot (`isRecurrenceDue`). So a source that has never synced, or has not synced since the last
 * slot, is due on the next tick; otherwise it waits for the next slot. This is that same rule, so the answer shown is the one the
 * scheduler will act on, not a guess from the pattern alone. A legacy source (no recurrence) has none to report.
 */
export function nextRun(recurrence: SourceRecurrence | null | undefined, lastSyncAt: string | null | undefined, now: Date): NextRun | null {
  if (!recurrence) return null;
  const last = lastSyncAt ? new Date(lastSyncAt) : null;
  if (!last || last.getTime() < previousSlot(recurrence, now).getTime()) return { kind: 'due' };
  return { kind: 'at', at: nextSlot(recurrence, now) };
}
