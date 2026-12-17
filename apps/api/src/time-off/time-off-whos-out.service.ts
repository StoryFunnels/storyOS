import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { TimeOffBooking } from '@storyos/schemas';
import { env } from '../config/env';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, timeOffLeaveTypes, workspaces } from '../db/schema';
import { NotificationsService } from '../notifications/notifications.service';
import { SlackService, escapeSlackText } from '../integrations/slack.service';
import { isoWeekday, resolveTerms } from './time-off-terms';
import { storedWorkspaceTerms } from './time-off-terms-store';
import { TimeOffService } from './time-off.service';

/** Local hour from which the message goes out: the first sweep at or after it. */
export const WHOS_OUT_HOUR = 8;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "9 Jan": no locale, so a test and a server in any zone read the same. */
export function shortDate(day: string): string {
  return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
}

/** The calendar day and hour in `timeZone` at `now` (an unknown zone falls back to UTC rather than throwing in a sweep). */
export function localMoment(now: Date, timeZone: string): { date: string; hour: number } {
  const parts = (zone: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  let p: Intl.DateTimeFormatPart[];
  try {
    p = parts(timeZone);
  } catch {
    p = parts('UTC');
  }
  const get = (t: string) => p.find((x) => x.type === t)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

export interface OutToday {
  name: string;
  /** What is said: "vacation", "away", "sick", a named leave, optionally with "am"/"pm" and "back 9 Jan". */
  detail: string;
}

/** `Out today: Anton (vacation, back 9 Jan), Illia (away)`. */
export function whosOutText(out: OutToday[]): string {
  return `Out today: ${out.map((o) => `${o.name} (${o.detail})`).join(', ')}`;
}

function nextWorkingDay(after: string, weekdays: number[]): string {
  const t = new Date(`${after}T00:00:00Z`);
  for (let i = 0; i < 14; i++) {
    t.setUTCDate(t.getUTCDate() + 1);
    const d = t.toISOString().slice(0, 10);
    if (weekdays.includes(isoWeekday(d))) return d;
  }
  return after;
}

/**
 * Ticket #1435 - "Out today: ..." once each working morning, when someone is away. Off until an admin turns it on
 * (`workspaces.settings.time_off_whos_out`), in the admin's zone (`time_off_timezone`, UTC by default).
 *
 * Once per day, across restarts and replicas: the day is CLAIMED with one conditional UPDATE of `settings.time_off_whos_out_last` BEFORE
 * anything is sent (the same order as the my-work digest), so a crash loses one message and never sends two. Nobody out: nothing is
 * claimed and nothing is sent, so someone marked away later that morning is still announced by the next sweep, once.
 *
 * What it says is what a PLAIN MEMBER would read on the calendar (the message goes to everyone): the viewer is a member who is nobody's
 * teammate, so leave-visibility.ts shows a vacation as a vacation and every other kind as "away" unless the admin allowed types. Only
 * approved bookings. Delivered to the Slack connection when there is one; when it is missing or the post fails, as an Inbox notification
 * to every person on the calendar, once.
 */
@Injectable()
export class TimeOffWhosOutService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TimeOffWhosOutService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly timeOff: TimeOffService,
    private readonly notifications: NotificationsService,
    private readonly slack: SlackService,
  ) {}

  onModuleInit() {
    if (env().NODE_ENV !== 'test') this.timer = setInterval(() => void this.sweep(), 10 * 60 * 1000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass at `now`; public so tests drive it with a clock. Returns how many workspaces were told. */
  async sweep(now: Date = new Date(), only?: string): Promise<number> {
    const rows = await this.db
      .select({ id: workspaces.id, settings: workspaces.settings })
      .from(workspaces)
      .where(
        and(
          sql`${workspaces.settings} ->> 'time_off' = 'true'`,
          sql`${workspaces.settings} ->> 'time_off_whos_out' = 'true'`,
          ...(only ? [eq(workspaces.id, only)] : []),
        ),
      );
    let told = 0;
    for (const ws of rows) {
      try {
        const zone = (ws.settings as Record<string, unknown>)['time_off_timezone'];
        if (await this.tell(ws.id, now, typeof zone === 'string' ? zone : 'UTC')) told += 1;
      } catch (error) {
        this.logger.warn(`time off who's out failed for ${ws.id}: ${String(error)}`);
      }
    }
    return told;
  }

  /** Who is out on `date`, as a plain member reads it. Empty = nobody. */
  async outOn(workspaceId: string, date: string): Promise<OutToday[]> {
    const cal = await this.timeOff.calendar(workspaceId, { userId: '', role: 'member' }, { year: Number(date.slice(0, 4)), from: date, to: date, today: date });
    const weekdays = resolveTerms(undefined, await storedWorkspaceTerms(this.db, workspaceId)).working_weekdays;
    const approved = cal.bookings.filter((b) => !b.status);
    const typeIds = [...new Set(approved.flatMap((b) => ('leave_type_id' in b && b.leave_type_id ? [b.leave_type_id] : [])))];
    const types = typeIds.length ? await this.db.select({ id: timeOffLeaveTypes.id, name: timeOffLeaveTypes.name }).from(timeOffLeaveTypes).where(inArray(timeOffLeaveTypes.id, typeIds)) : [];
    const typeName = new Map(types.map((t) => [t.id, t.name]));
    const names = new Map(cal.people.map((p) => [p.user_id, p.name]));
    const byPerson = new Map<string, string>();
    for (const b of approved as TimeOffBooking[]) {
      if (b.kind === 'swap') continue; // a real swap only reaches a member's eyes as `away` days below, or with types allowed
      if (b.start > date || b.end < date) continue;
      const word = b.kind === 'custom' ? (b.leave_type_id ? typeName.get(b.leave_type_id) : undefined) ?? 'leave' : b.kind;
      const half = b.half_day ? [b.half_day] : [];
      const back = b.kind !== 'away' && !b.half_day ? [`back ${shortDate(nextWorkingDay(b.end, weekdays))}`] : [];
      if (!byPerson.has(b.user_id)) byPerson.set(b.user_id, [word, ...half, ...back].join(', '));
    }
    for (const b of approved as TimeOffBooking[]) {
      if (b.kind !== 'swap') continue;
      const off = b.pairs.some((p) => p.off === date);
      if (off && !byPerson.has(b.user_id)) byPerson.set(b.user_id, 'swap day');
    }
    return [...byPerson.entries()].map(([id, detail]) => ({ name: names.get(id) ?? 'Someone', detail })).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async tell(workspaceId: string, now: Date, zone: string): Promise<boolean> {
    const { date, hour } = localMoment(now, zone);
    if (hour < WHOS_OUT_HOUR) return false;
    const weekdays = resolveTerms(undefined, await storedWorkspaceTerms(this.db, workspaceId)).working_weekdays;
    if (!weekdays.includes(isoWeekday(date))) return false;
    const out = await this.outOn(workspaceId, date);
    if (!out.length) return false;
    const claimed = await this.db
      .update(workspaces)
      .set({ settings: sql`jsonb_set(${workspaces.settings}, '{time_off_whos_out_last}', to_jsonb(${date}::text), true)` })
      .where(and(eq(workspaces.id, workspaceId), sql`COALESCE(${workspaces.settings} ->> 'time_off_whos_out_last', '') < ${date}`))
      .returning({ id: workspaces.id });
    if (!claimed.length) return false; // another tick or replica has it
    const text = whosOutText(out);
    if (!(await this.viaSlack(workspaceId, text))) await this.viaInbox(workspaceId, text);
    return true;
  }

  private async viaSlack(workspaceId: string, text: string): Promise<boolean> {
    try {
      const cfg = await this.slack.getConfig(workspaceId);
      if (!cfg.has_token && !cfg.has_webhook) return false;
      await this.slack.sendMessage(workspaceId, { text: escapeSlackText(text) });
      return true;
    } catch (error) {
      // The status/code only (SlackService already reduces it to one): never a token, never a URL.
      this.logger.warn(`time off who's out: Slack did not take it for ${workspaceId} (${error instanceof Error ? error.message : 'error'}); sending it to the Inbox`);
      return false;
    }
  }

  private async viaInbox(workspaceId: string, text: string): Promise<void> {
    const people = await this.db
      .select({ id: memberships.userId, role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active'), inArray(memberships.role, ['admin', 'member'])));
    const ids = people.map((p) => p.id);
    if (!ids.length) return;
    const actorId = people.find((p) => p.role === 'admin')?.id ?? ids[0]!;
    // `notify` takes at most 20 recipients a call.
    for (let i = 0; i < ids.length; i += 20) {
      await this.notifications.notify({ workspaceId, actorId, type: 'time_off_whos_out', recipients: ids.slice(i, i + 20), snippet: text, allowSelf: true });
    }
  }
}
