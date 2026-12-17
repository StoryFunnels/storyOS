import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { TimeOffBooking, TimeOffFeed } from '@storyos/schemas';
import { env } from '../config/env';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, timeOffLeaveTypes, userPreferences, workspaces } from '../db/schema';
import { icsEventsOf, type FeedLabels } from './time-off-feed-events';
import { renderIcs } from './time-off-ics';
import { mintFeedToken, parseFeedToken, verifyFeedSignature } from './time-off-feed-token';
import { TimeOffService } from './time-off.service';

interface FeedState {
  v: number;
  on: boolean;
}

/** A feed reads from a month back to a little over a year ahead: what a calendar app shows without paging. */
const DAYS_BACK = 31;
const DAYS_AHEAD = 400;

/**
 * Ticket #1435 - a person's private calendar feed (iCal).
 *
 * Storage is the person's own `user_preferences.preferences.timeOffFeed.<workspace> = { v, on }` and nothing else (no table, no stored
 * secret): the URL is a signed token (`time-off-feed-token.ts`) over the workspace, the person, their membership and `v`. Turning the feed
 * on mints v; rotating bumps v (the old URL stops at once); turning it off sets `on` false; turning it on again bumps v so an address that
 * was switched off never wakes up. The blob is written ONLY through the atomic statements below: the preferences PATCH merges a group at
 * a time and keeps keys it does not know, so a person saving a date format does not reset their feed.
 *
 * What the feed SHOWS is exactly what that person's calendar shows them, because it is built from `TimeOffService.calendar` with the
 * person's real role: leave-visibility.ts decides what a teammate's sick / unpaid / named leave reads as, and only APPROVED bookings
 * (a pending request is a calendar entry in the app, never in someone's Google Calendar). Their own holidays are in it, a teammate's are
 * not. A guest, a person who left and anyone whose feed is off or rotated get the same nothing: `resolve` returns null and the route 404s.
 */
@Injectable()
export class TimeOffFeedService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly timeOff: TimeOffService,
  ) {}

  private async stateOf(workspaceId: string, userId: string): Promise<FeedState | null> {
    const [row] = await this.db.select({ p: userPreferences.preferences }).from(userPreferences).where(eq(userPreferences.userId, userId));
    const s = ((row?.p ?? {}) as { timeOffFeed?: Record<string, Partial<FeedState>> }).timeOffFeed?.[workspaceId];
    return s && Number.isInteger(s.v) && (s.v as number) >= 1 ? { v: s.v as number, on: s.on === true } : null;
  }

  /** The person's CURRENT membership of the workspace as a person on the calendar (member or admin, active): a guest has none. */
  private async membershipOf(workspaceId: string, userId: string) {
    const [m] = await this.db
      .select({ id: memberships.id, role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId), eq(memberships.status, 'active'), inArray(memberships.role, ['admin', 'member'])));
    return m ?? null;
  }

  private urlOf(token: string): string {
    return `${env().API_URL.replace(/\/$/, '')}/api/v1/public/time-off-feed/${token}.ics`;
  }

  async status(workspaceId: string, userId: string): Promise<TimeOffFeed> {
    const [s, m] = await Promise.all([this.stateOf(workspaceId, userId), this.membershipOf(workspaceId, userId)]);
    if (!s?.on || !m) return { enabled: false, url: null };
    return { enabled: true, url: this.urlOf(mintFeedToken(workspaceId, userId, m.id, s.v)) };
  }

  /** One atomic statement: the next version (or the first), `on` as given. Postgres re-reads the row under its lock, so two taps do not both mint the same v. */
  private async write(workspaceId: string, userId: string, mode: 'bump' | 'off'): Promise<void> {
    const first = JSON.stringify({ timeOffFeed: { [workspaceId]: { v: 1, on: mode === 'bump' } } });
    const path = sql`ARRAY['timeOffFeed', ${workspaceId}]::text[]`;
    const current = sql`${userPreferences.preferences} #> ${path}`;
    const next =
      mode === 'bump'
        ? sql`jsonb_build_object('v', COALESCE((${current} ->> 'v')::int, 0) + 1, 'on', true)`
        : sql`jsonb_build_object('v', COALESCE((${current} ->> 'v')::int, 1), 'on', false)`;
    await this.db
      .insert(userPreferences)
      .values({ userId, preferences: JSON.parse(first) as Record<string, unknown>, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: {
          preferences: sql`jsonb_set(
            jsonb_set(${userPreferences.preferences}, '{timeOffFeed}', COALESCE(${userPreferences.preferences} -> 'timeOffFeed', '{}'::jsonb), true),
            ${path}, ${next}, true)`,
          updatedAt: new Date(),
        },
      });
  }

  /** Turn the feed on (a no-op when it is already on). A feed that was switched off comes back at a NEW address. */
  async enable(workspaceId: string, userId: string): Promise<TimeOffFeed> {
    const s = await this.stateOf(workspaceId, userId);
    if (!s?.on) await this.write(workspaceId, userId, 'bump');
    return this.status(workspaceId, userId);
  }

  /** A new address: the old one stops verifying the moment this commits. Also turns the feed on. */
  async rotate(workspaceId: string, userId: string): Promise<TimeOffFeed> {
    await this.write(workspaceId, userId, 'bump');
    return this.status(workspaceId, userId);
  }

  async revoke(workspaceId: string, userId: string): Promise<void> {
    if (await this.stateOf(workspaceId, userId)) await this.write(workspaceId, userId, 'off');
  }

  /**
   * The feed behind a public URL, or null for every way it can be wrong: a malformed token, a bad signature, a person who is not on the
   * calendar (a guest, someone who left), a feed that is off or rotated, a workspace without Time off. The caller answers all of them alike.
   */
  async resolve(rawToken: string): Promise<{ workspaceId: string; userId: string; role: string } | null> {
    const parsed = parseFeedToken(rawToken);
    if (!parsed) return null;
    const [m] = await this.db
      .select({ workspaceId: memberships.workspaceId, userId: memberships.userId, role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.id, parsed.membershipId), eq(memberships.status, 'active'), inArray(memberships.role, ['admin', 'member'])));
    if (!m || !verifyFeedSignature(parsed, m.workspaceId, m.userId)) return null;
    const s = await this.stateOf(m.workspaceId, m.userId);
    if (!s?.on || s.v !== parsed.version) return null;
    const [ws] = await this.db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, m.workspaceId));
    if ((ws?.settings as Record<string, unknown> | undefined)?.['time_off'] !== true) return null;
    return { workspaceId: m.workspaceId, userId: m.userId, role: m.role };
  }

  /** The .ics text for a resolved feed. */
  async render(who: { workspaceId: string; userId: string; role: string }, now: Date = new Date()): Promise<string> {
    const day = (offset: number) => new Date(now.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    const from = day(-DAYS_BACK);
    const to = day(DAYS_AHEAD);
    const viewer = { userId: who.userId, role: who.role };
    const cal = await this.timeOff.calendar(who.workspaceId, viewer, { year: Number(day(0).slice(0, 4)), from, to, today: day(0) });
    // Only approved bookings: an approved booking carries no `status`, a pending one does.
    const bookings: TimeOffBooking[] = cal.bookings.filter((b) => !b.status);
    const typeIds = [...new Set(bookings.flatMap((b) => ('leave_type_id' in b && b.leave_type_id ? [b.leave_type_id] : [])))];
    const types = typeIds.length
      ? await this.db.select({ id: timeOffLeaveTypes.id, name: timeOffLeaveTypes.name }).from(timeOffLeaveTypes).where(inArray(timeOffLeaveTypes.id, typeIds))
      : [];
    const labels: FeedLabels = { people: new Map(cal.people.map((p) => [p.user_id, p.name])), leaveTypes: new Map(types.map((t) => [t.id, t.name])) };
    const mine = cal.people.find((p) => p.user_id === who.userId);
    const events = icsEventsOf(bookings, mine?.holidays ?? [], who.userId, labels);
    const [ws] = await this.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, who.workspaceId));
    return renderIcs(`Time off - ${ws?.name ?? 'StoryOS'}`, events, now);
  }
}
