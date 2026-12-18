import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { activityEvents, memberships, notifications, userPreferences, workspaces } from '../src/db/schema';
import { mintFeedToken } from '../src/time-off/time-off-feed-token';
import { TimeOffWhosOutService } from '../src/time-off/time-off-whos-out.service';
import { TimeOffModule } from '../src/time-off/time-off.module';
import { SlackService } from '../src/integrations/slack.service';

/**
 * Ticket #1435 - the private calendar feed (iCal) and the who's-out message.
 *
 * Fixtures: an admin, Omar (a member with every kind of leave), Mate (a plain member: the viewer who must learn nothing), a guest, an
 * outsider (a member of ANOTHER workspace) and that other workspace. A test without the guest, the outsider and Mate proves nothing about
 * who is refused. Dates are in 2027, after the real clock, so a booking is never in the past: 2027-06-15 is a Tuesday. The feed's own window
 * runs from the real today, so the feed tests book relative to it.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let omar: Person;
let mate: Person;
let guest: Person;
let outsider: Person;
let ws: string;
let other: string;

const as = (who: { token: string } | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const T = () => `/workspaces/${ws}/time-off`;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const person = async (name: string) => joinAs(app, admin.token, ws, name, 'member');
const book = async (who: Person, body: object) => {
  const res = await as(who, 'POST', `${T()}/bookings`, body);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string };
};
const pathOf = (url: string) => new URL(url).pathname;
const turnOn = async (who: Person): Promise<string> => {
  const res = await as(who, 'POST', `${T()}/feed`);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { url: string }).url;
};
const fetchFeed = (url: string) => app.inject({ method: 'GET', url: pathOf(url) });
const ics = async (url: string) => {
  const res = await fetchFeed(url);
  expect(res.statusCode, res.body).toBe(200);
  return res.body;
};
const tokenOf = (url: string) => pathOf(url).split('/').pop()!.replace(/\.ics$/, '');

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  admin = { ...(await signUpUser(app, 'Feed Admin')), id: '' };
  admin.id = (await as(admin, 'GET', '/me')).json().id;
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Feed WS' })).json().id;
  omar = await person('Feed Omar');
  mate = await person('Feed Mate');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Feed Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = { ...(await signUpUser(app, 'Feed Outsider')), id: '' };
  outsider.id = (await as(outsider, 'GET', '/me')).json().id;
  other = (await as(outsider, 'POST', '/workspaces', { name: 'Other WS' })).json().id;
  expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: true })).statusCode).toBe(200);
  expect((await as(outsider, 'PATCH', `/workspaces/${other}`, { time_off: true })).statusCode).toBe(200);
  const medical = (await as(admin, 'POST', `${T()}/leave-types`, { name: 'Medical appointment' })).json().id;
  await book(omar, { kind: 'vacation', start: day(10), end: day(12) });
  await book(omar, { kind: 'sick', start: day(20), end: day(21) });
  await book(omar, { kind: 'unpaid', start: day(30), end: day(30) });
  await book(omar, { kind: 'custom', start: day(40), end: day(40), leave_type_id: medical });
  await book(mate, { kind: 'vacation', start: day(15), end: day(15), half_day: 'am' });
  expect((await as(admin, 'PATCH', `${T()}/terms/${mate.id}`, { added_holidays: [{ date: day(50), name: 'Mate private day' }] })).statusCode).toBe(200);
}, 300_000);

afterAll(async () => {
  await app.close();
});

describe('managing my own feed', () => {
  it('is off until I turn it on, then answers one secret .ics URL, the same on every read and on a second turn-on', async () => {
    expect((await as(mate, 'GET', `${T()}/feed`)).json()).toEqual({ enabled: false, url: null });
    const url = await turnOn(mate);
    expect(url.length - url.indexOf('/api/v1')).toBeLessThan(100 + 30); // the token itself is far under Fastify's 100-character path parameter limit
    expect(url).toMatch(/\/api\/v1\/public\/time-off-feed\/[A-Za-z0-9_-]{27}\.[A-Za-z0-9_-]{43}\.ics$/);
    expect((await as(mate, 'GET', `${T()}/feed`)).json()).toEqual({ enabled: true, url });
    expect(await turnOn(mate)).toBe(url);
  });

  it('is a signed-in session only: a personal API token (a script, a connected AI) is refused, so the secret URL is never handed to one', async () => {
    const minted = await as(mate, 'POST', '/me/tokens', { name: 'feed-refusal', workspace_id: ws, scope: 'write' });
    expect(minted.statusCode, minted.body).toBe(201);
    const apiToken = { token: minted.json().token as string };
    for (const [method, path] of [['GET', '/feed'], ['POST', '/feed'], ['POST', '/feed/rotate'], ['DELETE', '/feed']] as const) {
      const res = await as(apiToken, method, `${T()}${path}`);
      expect(res.statusCode, `${method} ${path}`).toBe(403);
      expect(res.body).not.toContain('time-off-feed/');
    }
  });

  it('a guest gets no feed (403) and an outsider none (404): the routes, with no :user to ask for another person', async () => {
    for (const method of ['GET', 'POST']) expect((await as(guest, method, `${T()}/feed`)).statusCode, method).toBe(403);
    expect((await as(guest, 'POST', `${T()}/feed/rotate`)).statusCode).toBe(403);
    expect((await as(guest, 'DELETE', `${T()}/feed`)).statusCode).toBe(403);
    for (const method of ['GET', 'POST']) expect((await as(outsider, method, `${T()}/feed`)).statusCode, method).toBe(404);
    expect((await as(null, 'GET', `${T()}/feed`)).statusCode).toBe(401);
  });

  it('answers 404 while Time off is off for the workspace', async () => {
    const quiet = (await as(admin, 'POST', '/workspaces', { name: 'No Time Off' })).json().id;
    expect((await as(admin, 'GET', `/workspaces/${quiet}/time-off/feed`)).statusCode).toBe(404);
  });
});

describe('what the feed contains', () => {
  it('is a valid iCalendar file with CRLF lines, all-day events and an exclusive DTEND', async () => {
    const url = await turnOn(mate);
    const res = await fetchFeed(url);
    expect(res.headers['content-type']).toMatch(/^text\/calendar/);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.body.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(res.body.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(res.body.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    const d = (offset: number) => day(offset).replace(/-/g, '');
    // Omar's vacation: three days, so DTEND is the day AFTER the last one.
    expect(res.body).toContain(`DTSTART;VALUE=DATE:${d(10)}\r\nDTEND;VALUE=DATE:${d(13)}\r\nSUMMARY:Feed Omar - Vacation`);
  });

  it('a plain member reads a teammate\'s REAL kind (sick as sick, a named leave by its name), and never a note, a balance, an approver or an allowance', async () => {
    const body = await ics(await turnOn(mate));
    expect(body).toContain('SUMMARY:Feed Omar - Vacation');
    expect(body).toContain('SUMMARY:Feed Omar - Sick');
    expect(body).toContain('SUMMARY:Feed Omar - Unpaid leave');
    expect(body).toContain('SUMMARY:Feed Omar - Medical appointment');
    expect(body).not.toContain('Away');
    for (const secret of ['days_left', 'allowance', 'approver', 'requested', 'Doctor note']) expect(body, secret).not.toContain(secret);
    expect(body).toContain('SUMMARY:Feed Mate - Vacation (am)');
  });

  it('the person themself and an admin read the real kinds, including a named leave\'s name', async () => {
    for (const who of [omar, admin]) {
      const body = await ics(await turnOn(who));
      expect(body, who.id).toContain('SUMMARY:Feed Omar - Sick');
      expect(body).toContain('SUMMARY:Feed Omar - Unpaid leave');
      expect(body).toContain('SUMMARY:Feed Omar - Medical appointment');
    }
  });

  it('holds only the viewer\'s OWN holidays: a teammate\'s added day is not in anyone else\'s feed', async () => {
    expect(await ics(await turnOn(mate))).toContain('SUMMARY:Holiday: Mate private day');
    expect(await ics(await turnOn(omar))).not.toContain('Mate private day');
    expect(await ics(await turnOn(admin))).not.toContain('Mate private day');
  });

  it('there is no "show leave types" setting any more: the key is not accepted, and the calendar and the feed say the same thing', async () => {
    const res = await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off_show_leave_types: true });
    expect(res.statusCode).toBe(422); // the strict schema refuses the retired key
    const [row] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, ws));
    expect(Object.keys(row!.settings as object)).not.toContain('time_off_show_leave_types');
    const cal = (await as(mate, 'GET', `${T()}?year=${day(0).slice(0, 4)}&from=${day(0)}&to=${day(60)}`)).json() as { bookings: Array<{ kind: string }> };
    expect(cal.bookings.some((b) => b.kind === 'sick')).toBe(true);
    expect(cal.bookings.some((b) => b.kind === 'away')).toBe(false);
    expect(await ics(await turnOn(mate))).toContain('Feed Omar - Sick');
  });

  it('holds approved bookings only: a request that waits, and one that was declined, are not in anyone\'s calendar app', async () => {
    const p = await person('Feed Pending');
    expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: true })).statusCode).toBe(200);
    expect((await as(admin, 'PATCH', `${T()}/terms/${p.id}`, { approver_id: admin.id })).statusCode).toBe(200);
    const mateUrl = await turnOn(mate);
    const waiting = await book(p, { kind: 'vacation', start: day(60), end: day(61) });
    const declined = await book(p, { kind: 'vacation', start: day(70), end: day(71) });
    expect((await as(admin, 'POST', `${T()}/requests/${declined.id}/decline`, {})).statusCode).toBe(200);
    let body = await ics(mateUrl);
    expect(body).not.toContain('Feed Pending');
    expect((await as(admin, 'POST', `${T()}/requests/${waiting.id}/approve`, {})).statusCode).toBe(200);
    body = await ics(mateUrl);
    expect(body).toContain('SUMMARY:Feed Pending - Vacation');
    expect(body.match(/Feed Pending/g)).toHaveLength(1);
    expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: false })).statusCode).toBe(200);
  });
});

describe('the URL is a capability: every wrong one is the same 404', () => {
  it('a forged signature, a garbage token, another person\'s payload with my signature and a truncated token are all 404 with identical bodies', async () => {
    const url = await turnOn(omar);
    const token = tokenOf(url);
    const [payload, sig] = token.split('.') as [string, string];
    // The FIRST character: all 6 bits count there. (The last one holds only 4 real bits, so swapping it can decode to the same bytes.)
    const flip = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
    const mateMembership = (await db.select().from(memberships).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, mate.id))))[0]!;
    const asMate = mintFeedToken(ws, omar.id, mateMembership.id, 1).split('.')[0]!; // Mate's membership, signed for Omar's person: not a signature of Mate's
    const wrongVersion = mintFeedToken(ws, omar.id, (await db.select().from(memberships).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, omar.id))))[0]!.id, 99).split('.')[0]!;
    const wrong = [`${payload}.${flip}`, 'garbage', `${asMate}.${sig}`, `${wrongVersion}.${sig}`, token.slice(0, 20), `${payload}.${sig}x`, '.', `${payload}.`, `${payload}.${sig.slice(0, 20)}`];
    const bodies = new Set<string>();
    for (const w of wrong) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/public/time-off-feed/${w}.ics` });
      expect(res.statusCode, w).toBe(404);
      expect(res.body, w).not.toContain(w); // the answer never echoes what was sent
      bodies.add(JSON.stringify({ ...(res.json() as { error: Record<string, unknown> }).error, request_id: undefined }));
    }
    expect(bodies.size).toBe(1);
    expect((await fetchFeed(url)).statusCode).toBe(200);
  });

  it('one spelling only: a token whose final character is swapped for one that decodes to the SAME bytes is refused, in either part, with the same 404', async () => {
    const url = await turnOn(omar);
    const [payload, sig] = tokenOf(url).split('.') as [string, string];
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    // The last character of each part carries 4 real bits; the low 2 are ignored by the decoder. Same top 4 bits, different low 2: same bytes.
    const sameBytes = (part: string) => {
      const i = ALPHABET.indexOf(part.slice(-1));
      return part.slice(0, -1) + ALPHABET[(i & ~3) | ((i + 1) & 3)];
    };
    const twinSig = sameBytes(sig);
    const twinPayload = sameBytes(payload);
    expect(twinSig).not.toBe(sig);
    expect(Buffer.from(twinSig, 'base64url').equals(Buffer.from(sig, 'base64url'))).toBe(true); // the premise: really the same 32 bytes
    expect(Buffer.from(twinPayload, 'base64url').equals(Buffer.from(payload, 'base64url'))).toBe(true);
    const bodies = new Set<string>();
    for (const w of [`${payload}.${twinSig}`, `${twinPayload}.${sig}`]) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/public/time-off-feed/${w}.ics` });
      expect(res.statusCode, w).toBe(404);
      bodies.add(JSON.stringify({ ...(res.json() as { error: Record<string, unknown> }).error, request_id: undefined }));
    }
    expect(bodies.size).toBe(1);
    expect((await fetchFeed(url)).statusCode).toBe(200); // the real spelling still works
  });

  it('a rotated URL stops at once and the new one works; a revoked one is dead and a re-enabled feed is at a NEW address', async () => {
    const u1 = await turnOn(omar);
    const rotated = await as(omar, 'POST', `${T()}/feed/rotate`);
    expect(rotated.statusCode).toBe(200);
    const u2 = (rotated.json() as { url: string }).url;
    expect(u2).not.toBe(u1);
    expect((await fetchFeed(u1)).statusCode).toBe(404);
    expect((await fetchFeed(u2)).statusCode).toBe(200);
    expect((await as(omar, 'DELETE', `${T()}/feed`)).statusCode).toBe(204);
    expect((await as(omar, 'GET', `${T()}/feed`)).json()).toEqual({ enabled: false, url: null });
    expect((await fetchFeed(u2)).statusCode).toBe(404);
    const u3 = await turnOn(omar);
    expect(new Set([u1, u2, u3]).size).toBe(3);
    expect((await fetchFeed(u1)).statusCode).toBe(404);
    expect((await fetchFeed(u2)).statusCode).toBe(404);
    expect((await fetchFeed(u3)).statusCode).toBe(200);
  });

  it('one person\'s rotation does not touch another\'s feed', async () => {
    const m = await turnOn(mate);
    await as(omar, 'POST', `${T()}/feed/rotate`);
    expect((await fetchFeed(m)).statusCode).toBe(200);
  });

  it('a guest and an outsider get 404 even holding a validly signed token and an "on" record for it', async () => {
    const guestMembership = (await db.select().from(memberships).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, guest.id))))[0]!;
    const outsiderMembership = (await db.select().from(memberships).where(and(eq(memberships.workspaceId, other), eq(memberships.userId, outsider.id))))[0]!;
    await db
      .insert(userPreferences)
      .values({ userId: guest.id, preferences: { timeOffFeed: { [ws]: { v: 1, on: true } } } })
      .onConflictDoUpdate({ target: userPreferences.userId, set: { preferences: { timeOffFeed: { [ws]: { v: 1, on: true } } } } });
    const forGuest = `/api/v1/public/time-off-feed/${mintFeedToken(ws, guest.id, guestMembership.id, 1)}.ics`;
    expect((await app.inject({ method: 'GET', url: forGuest })).statusCode).toBe(404);
    // The outsider is a real member, but of ANOTHER workspace: a token for THIS one names a membership they do not have.
    await db
      .insert(userPreferences)
      .values({ userId: outsider.id, preferences: { timeOffFeed: { [ws]: { v: 1, on: true } } } })
      .onConflictDoUpdate({ target: userPreferences.userId, set: { preferences: { timeOffFeed: { [ws]: { v: 1, on: true } } } } });
    const forOutsider = `/api/v1/public/time-off-feed/${mintFeedToken(ws, outsider.id, outsiderMembership.id, 1)}.ics`;
    expect((await app.inject({ method: 'GET', url: forOutsider })).statusCode).toBe(404);
  });

  it('stops for someone who is no longer on the calendar, and does not come back if they return', async () => {
    const p = await person('Feed Leaver');
    const url = await turnOn(p);
    expect((await fetchFeed(url)).statusCode).toBe(200);
    await db.update(memberships).set({ status: 'pending' }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
    expect((await fetchFeed(url)).statusCode).toBe(404);
    await db.update(memberships).set({ status: 'active' }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
    expect((await fetchFeed(url)).statusCode).toBe(200);
    // Erased: the membership row AND the stored version go. A new membership of the same person is a NEW row, so the old URL stays dead.
    await db.delete(memberships).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
    await db.delete(userPreferences).where(eq(userPreferences.userId, p.id));
    expect((await fetchFeed(url)).statusCode).toBe(404);
    await db.insert(memberships).values({ workspaceId: ws, userId: p.id, role: 'member', status: 'active' });
    await db.insert(userPreferences).values({ userId: p.id, preferences: { timeOffFeed: { [ws]: { v: 1, on: true } } } });
    expect((await fetchFeed(url)).statusCode, 'a returning person must not wake the old URL').toBe(404);
  });

  it('is 404 once the admin turns Time off off', async () => {
    const url = await turnOn(mate);
    expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: false })).statusCode).toBe(200);
    expect((await fetchFeed(url)).statusCode).toBe(404);
    expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: true })).statusCode).toBe(200);
    expect((await fetchFeed(url)).statusCode).toBe(200);
  });

  it('saving an unrelated preference does not reset the feed address', async () => {
    const url = await turnOn(mate);
    const res = await as(mate, 'PATCH', '/users/me/preferences', { regional: { dateFormat: 'DMY' } });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect((await as(mate, 'GET', `${T()}/feed`)).json()).toEqual({ enabled: true, url });
    expect((await fetchFeed(url)).statusCode).toBe(200);
  });

  it('the token is never written to the audit log or an Inbox notification', async () => {
    const url = await turnOn(mate);
    const rotated = ((await as(mate, 'POST', `${T()}/feed/rotate`)).json() as { url: string }).url;
    for (const u of [url, rotated]) {
      const sig = tokenOf(u).split('.')[1]!;
      const hits = await db.select({ n: sql<number>`count(*)::int` }).from(activityEvents).where(sql`${activityEvents.payload}::text LIKE ${`%${sig}%`}`);
      expect(hits[0]!.n).toBe(0);
      const inbox = await db.select({ n: sql<number>`count(*)::int` }).from(notifications).where(sql`${notifications.snippet} LIKE ${`%${sig}%`}`);
      expect(inbox[0]!.n).toBe(0);
    }
  });
});

describe("the who's-out message", () => {
  let service: TimeOffWhosOutService;
  let slack: SlackService;
  const flags = (patch: object) => as(admin, 'PATCH', `/workspaces/${ws}`, patch);
  const sent = async (text?: string) =>
    (await db.select().from(notifications).where(and(eq(notifications.workspaceId, ws), eq(notifications.type, 'time_off_whos_out' as never)))).filter((n) => (text ? n.snippet === text : true));
  const at = (iso: string) => new Date(iso);
  const recipients = async () =>
    (await db.select({ id: memberships.userId }).from(memberships).where(and(eq(memberships.workspaceId, ws), eq(memberships.status, 'active'), sql`${memberships.role} IN ('admin','member')`))).map((m) => m.id);

  beforeAll(async () => {
    service = app.get(TimeOffWhosOutService);
    slack = app.select(TimeOffModule).get(SlackService);
    await book(omar, { kind: 'vacation', start: '2027-06-14', end: '2027-06-18' });
    await book(mate, { kind: 'sick', start: '2027-06-15', end: '2027-06-15' });
  });

  it('is off by default: nothing is sent until an admin turns it on', async () => {
    expect(await service.sweep(at('2027-06-15T09:00:00Z'), ws)).toBe(0);
    expect(await sent()).toHaveLength(0);
  });

  it('says who is out, once, to every person on the calendar and nobody else: a vacation and a sick day, each with its return day', async () => {
    expect((await flags({ time_off_whos_out: true })).statusCode).toBe(200);
    expect(await service.sweep(at('2027-06-15T09:00:00Z'), ws)).toBe(1);
    const rows = await sent();
    const text = 'Out today: Feed Mate (sick, back 16 Jun), Feed Omar (vacation, back 21 Jun)';
    expect(rows.map((r) => r.snippet)).toEqual(Array(rows.length).fill(text));
    const onCalendar = await recipients();
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set(onCalendar));
    expect(onCalendar).toEqual(expect.arrayContaining([admin.id, omar.id, mate.id]));
    expect(rows.some((r) => r.userId === guest.id || r.userId === outsider.id)).toBe(false);
    // Once: a second sweep the same day, and one an hour later, send nothing.
    expect(await service.sweep(at('2027-06-15T09:00:00Z'), ws)).toBe(0);
    expect(await service.sweep(at('2027-06-15T10:00:00Z'), ws)).toBe(0);
    expect(await sent()).toHaveLength(rows.length);
  });

  it('sends nothing on a weekend, and nothing on a working day when nobody is out', async () => {
    // Someone IS out on the weekend (a booking over it), and still nothing is said: the guard is the weekday, not an empty list.
    await book(omar, { kind: 'sick', start: '2027-06-19', end: '2027-06-20' });
    expect(await service.outOn(ws, '2027-06-19')).toHaveLength(1);
    expect(await service.sweep(at('2027-06-19T09:00:00Z'), ws)).toBe(0); // Saturday
    expect(await service.sweep(at('2027-06-20T09:00:00Z'), ws)).toBe(0); // Sunday
    expect(await service.sweep(at('2027-06-21T09:00:00Z'), ws)).toBe(0); // Monday: Omar is back, nobody is out
    expect(await sent('Out today: Feed Omar (vacation, back 21 Jun)')).toHaveLength(0);
  });

  it('waits for the morning in the workspace time zone', async () => {
    await book(omar, { kind: 'vacation', start: '2027-06-22', end: '2027-06-22' });
    expect((await flags({ time_off_timezone: 'America/Los_Angeles' })).statusCode).toBe(200);
    expect(await service.sweep(at('2027-06-22T09:00:00Z'), ws)).toBe(0); // 02:00 in Los Angeles
    expect(await service.sweep(at('2027-06-22T15:30:00Z'), ws)).toBe(1); // 08:30
    expect((await flags({ time_off_timezone: 'Not/AZone' })).statusCode).toBe(422);
    expect((await flags({ time_off_timezone: null })).statusCode).toBe(200);
  });

  it('says the real kind of each person, with no "away" and no setting to hide it', async () => {
    await book(mate, { kind: 'sick', start: '2027-06-23', end: '2027-06-23' });
    expect(await service.sweep(at('2027-06-23T09:00:00Z'), ws)).toBe(1);
    const rows = await sent('Out today: Feed Mate (sick, back 24 Jun)');
    expect(rows).not.toHaveLength(0);
    expect(rows.every((r) => !/away/i.test(r.snippet ?? ''))).toBe(true);
  });

  it('announces approved bookings only', async () => {
    const p = await person('Feed Waiting');
    expect((await flags({ time_off_approvals: true })).statusCode).toBe(200);
    expect((await as(admin, 'PATCH', `${T()}/terms/${p.id}`, { approver_id: admin.id })).statusCode).toBe(200);
    await book(p, { kind: 'vacation', start: '2027-06-28', end: '2027-06-28' });
    expect(await service.sweep(at('2027-06-28T09:00:00Z'), ws)).toBe(0);
    expect((await flags({ time_off_approvals: false, approve_pending_count: 1 })).statusCode).toBe(200);
  });

  it('goes to Slack when it is connected and then NOT to the Inbox', async () => {
    await book(omar, { kind: 'vacation', start: '2027-06-29', end: '2027-06-29' });
    await slack.saveConfig(ws, { bot_token: 'xoxb-test-not-real', default_channel: 'C0TEST' });
    const posted: string[] = [];
    slack.fetcher = async (_url, init) => {
      posted.push(String(init?.body ?? ''));
      return { status: 200, text: async () => JSON.stringify({ ok: true }) };
    };
    const before = (await sent()).length;
    expect(await service.sweep(at('2027-06-29T09:00:00Z'), ws)).toBe(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('Out today: Feed Omar (vacation, back 30 Jun)');
    expect((await sent()).length).toBe(before);
  });

  it('falls back to the Inbox, once, when Slack does not take it', async () => {
    await book(omar, { kind: 'vacation', start: '2027-06-30', end: '2027-06-30' });
    let calls = 0;
    slack.fetcher = async () => {
      calls += 1;
      return { status: 200, text: async () => JSON.stringify({ ok: false, error: 'channel_not_found' }) };
    };
    const before = (await sent()).length;
    expect(await service.sweep(at('2027-06-30T09:00:00Z'), ws)).toBe(1);
    const rows = await sent('Out today: Feed Omar (vacation, back 1 Jul)');
    expect(rows).toHaveLength((await recipients()).length);
    const counts = rows.map((r) => `${r.userId}:${r.count}`).sort();
    // A second sweep sends nothing: neither another Slack call nor another Inbox hit (a repeat within a minute would raise `count`).
    expect(await service.sweep(at('2027-06-30T09:05:00Z'), ws)).toBe(0);
    expect(calls).toBe(1);
    expect((await sent('Out today: Feed Omar (vacation, back 1 Jul)')).map((r) => `${r.userId}:${r.count}`).sort()).toEqual(counts);
    expect(before).toBeGreaterThanOrEqual(0);
    await slack.disconnect(ws);
  });
  // Kept LAST: the once-a-day claim only moves forward, so these 2028 days must come after the 2027 ones above.
  it('opens exactly at 08:00 local time, across a daylight-saving change, and then only once that day', async () => {
    await book(omar, { kind: 'vacation', start: '2028-03-10', end: '2028-03-10' }); // a Friday, still PST (UTC-8): 08:00 is 16:00Z
    await book(omar, { kind: 'vacation', start: '2028-03-13', end: '2028-03-13' }); // the Monday after the clocks went forward (12 Mar 2028) (PDT, UTC-7): 08:00 is 15:00Z
    expect((await flags({ time_off_timezone: 'America/Los_Angeles' })).statusCode).toBe(200);
    expect(await service.sweep(at('2028-03-10T15:59:00Z'), ws)).toBe(0); // 07:59 PST
    expect(await service.sweep(at('2028-03-10T16:00:00Z'), ws)).toBe(1); // 08:00 PST
    expect(await service.sweep(at('2028-03-10T16:10:00Z'), ws)).toBe(0); // already claimed today
    expect(await service.sweep(at('2028-03-13T14:59:00Z'), ws)).toBe(0); // 07:59 PDT: still early, though 14:59Z would read 06:59 PST
    expect(await service.sweep(at('2028-03-13T15:00:00Z'), ws)).toBe(1); // 08:00 PDT
    expect(await service.sweep(at('2028-03-13T23:00:00Z'), ws)).toBe(0); // the evening: claimed
    expect((await flags({ time_off_timezone: null })).statusCode).toBe(200);
  });
});
