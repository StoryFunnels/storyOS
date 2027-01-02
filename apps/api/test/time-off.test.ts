import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { and, eq } from 'drizzle-orm';
import { memberships, timeOffBookings } from '../src/db/schema';

/**
 * Time off (ticket #1403). Called the way its users call it: the workspace's own admin turns it on (PATCH /workspaces/:ws, the
 * switch in Settings → General), members mark days through the API. There is no manager: an admin and a member are equal here, each marks their own days and
 * sees everyone's. 24 days a year, and what is not used carries over: the server counts the days brought into a year
 * (`carried_over`) and the days left in it (`days_left`); the web counts the year live while days are picked (model.ts vacationUse).
 * The people: an admin, two members, a guest, and an outsider from another workspace — a test without the guest and the
 * outsider proves nothing about who is refused.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let member: Person;
let other: Person;
let guest: Person;
let outsider: Person;
let ws: string;
let elsewhere: string;

const as = (who: { token: string } | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const WINDOW = 'year=2027&from=2027-01-01&to=2027-12-31';
const calendar = (who: Person, q = WINDOW) => as(who, 'GET', `/workspaces/${ws}/time-off?${q}`);
const book = (who: Person, body: unknown) => as(who, 'POST', `/workspaces/${ws}/time-off/bookings`, body);
const vacation = (start: string, end: string) => ({ kind: 'vacation', start, end });
/** The switch in Settings → General: `settings.time_off` through the ordinary workspace update, admin only. */
const setFlag = (on: boolean, who: Person = admin) => as(who, 'PATCH', `/workspaces/${ws}`, { time_off: on });

async function signUpPerson(name: string): Promise<Person> {
  const u = await signUpUser(app, name);
  return { ...u, id: (await as(u, 'GET', '/me')).json().id };
}

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  admin = await signUpPerson('TimeOff Admin');
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Time Off WS' })).json().id;
  member = await joinAs(app, admin.token, ws, 'TimeOff Member', 'member');
  other = await joinAs(app, admin.token, ws, 'TimeOff Other', 'member');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'TimeOff Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = await signUpPerson('TimeOff Outsider');
  elsewhere = (await as(outsider, 'POST', '/workspaces', { name: 'Elsewhere' })).json().id;
});

afterAll(async () => {
  await app.close();
});

describe('turning Time off on: the workspace admin, in Settings → General', () => {
  it('is off by default: every route 404s and the workspace settings say it is off', async () => {
    const res = await calendar(member);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('time_off_not_enabled');
    expect((await book(member, vacation('2027-03-01', '2027-03-05'))).statusCode).toBe(404);
    const someId = '00000000-0000-4000-8000-000000000000';
    expect((await as(member, 'PUT', `/workspaces/${ws}/time-off/bookings/${someId}`, vacation('2027-03-01', '2027-03-05'))).json().error.code).toBe('time_off_not_enabled');
    expect((await as(member, 'DELETE', `/workspaces/${ws}/time-off/bookings/${someId}`)).json().error.code).toBe('time_off_not_enabled');
    expect((await as(member, 'GET', `/workspaces/${ws}`)).json().settings.time_off).toBe(false); // ticket #1446: a member view always answers it, false when never stored
  });

  it('a member cannot turn it on, nor a guest (403); it stays off', async () => {
    expect((await setFlag(true, member)).statusCode).toBe(403);
    expect((await setFlag(true, guest)).statusCode).toBe(403);
    expect((await calendar(member)).statusCode).toBe(404);
  });

  it('the workspace admin turns it on; the workspace says so and the calendar answers', async () => {
    expect((await setFlag(true)).statusCode).toBe(200);
    expect((await as(member, 'GET', `/workspaces/${ws}`)).json().settings.time_off).toBe(true);
    expect((await calendar(member)).statusCode).toBe(200);
  });

  it("is this workspace's own: another workspace still does not have it", async () => {
    expect((await as(outsider, 'GET', `/workspaces/${elsewhere}/time-off?${WINDOW}`)).statusCode).toBe(404);
  });
});

describe('who sees the calendar', () => {
  it('members and admins are on it, alike: no allowance, no manager; the guest is not', async () => {
    const body = (await calendar(member)).json();
    expect(body.me).toBe(member.id);
    const ids = body.people.map((p: { user_id: string }) => p.user_id).sort();
    expect(ids).toEqual([admin.id, member.id, other.id].sort());
    expect(Object.keys(body).sort()).toEqual(['approver_name', 'approves_for_anyone', 'bookings', 'me', 'people', 'requires_approval']);
    const person = body.people.find((p: { user_id: string }) => p.user_id === member.id);
    // Ticket #1452: holidays (always) and, for the caller's own entry, used and booked.
    expect(Object.keys(person).sort()).toEqual(['booked', 'carried_over', 'days_left', 'holidays', 'image', 'name', 'used', 'user_id']);
    expect(person).toMatchObject({ name: 'TimeOff Member', image: null });
    // The admin reads the same calendar, and there is no allowance to set.
    expect(Object.keys((await calendar(admin)).json()).sort()).toEqual(['approver_name', 'approves_for_anyone', 'bookings', 'me', 'people', 'requires_approval']);
    expect((await as(admin, 'PUT', `/workspaces/${ws}/time-off/allowances/${member.id}`, { year: 2027, days: 20, carried_over: 0 })).statusCode).toBe(404);
  });

  it('a guest gets 403 and someone from another workspace 404', async () => {
    expect((await calendar(guest)).statusCode).toBe(403);
    expect((await calendar(outsider)).statusCode).toBe(404);
    expect((await book(outsider, vacation('2027-03-01', '2027-03-05'))).statusCode).toBe(404);
  });
});

describe('bookings', () => {
  let vac: string;

  it('a member marks a vacation; a teammate sees it under their name', async () => {
    const res = await book(member, vacation('2027-03-01', '2027-03-05'));
    expect(res.statusCode).toBe(201);
    vac = res.json().id;
    const seen = (await calendar(other)).json().bookings;
    expect(seen).toContainEqual({ id: vac, user_id: member.id, kind: 'vacation', start: '2027-03-01', end: '2027-03-05' });
  });

  it('a swap keeps its pairs, sorted by the day off', async () => {
    const res = await book(member, { kind: 'swap', pairs: [{ off: '2027-04-09', work: '2027-04-10' }, { off: '2027-04-02', work: '2027-04-03' }] });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      kind: 'swap',
      pairs: [{ off: '2027-04-02', work: '2027-04-03' }, { off: '2027-04-09', work: '2027-04-10' }],
    });
  });

  it('a day already marked never takes a second booking (409 naming the day), whichever kind lands on it', async () => {
    const res = await book(member, vacation('2027-03-05', '2027-03-08'));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('time_off_overlap');
    expect(res.json().error.meta).toMatchObject({ day: '2027-03-05', booking_id: vac });
    // A swap whose day WORKED falls inside the vacation.
    expect((await book(member, { kind: 'swap', pairs: [{ off: '2027-02-26', work: '2027-03-03' }] })).statusCode).toBe(409);
  });

  it('what a filter must KEEP: the day after a vacation, and a teammate on the same days', async () => {
    expect((await book(member, vacation('2027-03-06', '2027-03-07'))).statusCode).toBe(201);
    expect((await book(other, vacation('2027-03-01', '2027-03-05'))).statusCode).toBe(201);
  });

  it('refuses a malformed booking (422)', async () => {
    for (const body of [
      vacation('2027-05-10', '2027-05-01'),
      { kind: 'vacation', start: '2027-05-01' },
      { kind: 'vacation', start: '2027-05-01', end: '2027-05-02', pairs: [{ off: '2027-05-01', work: '2027-05-02' }] },
      { kind: 'swap', pairs: [] },
      { kind: 'swap', pairs: [{ off: '2027-05-03', work: '2027-05-03' }] },
      { kind: 'swap', pairs: [{ off: '2027-05-03', work: '2027-05-08' }, { off: '2027-05-04', work: '2027-05-08' }] },
      vacation('2027-02-30', '2027-03-01'),
      vacation('2027-01-01', '2028-01-02'), // 367 days; 366 is the most
    ]) {
      expect((await book(member, body)).statusCode, JSON.stringify(body)).toBe(422);
    }
  });

  it('Change dates: the owner moves a booking; it may overlap its own old days but not another booking', async () => {
    const moved = await as(member, 'PUT', `/workspaces/${ws}/time-off/bookings/${vac}`, vacation('2027-03-02', '2027-03-05'));
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ id: vac, start: '2027-03-02', end: '2027-03-05' });
    const clash = await as(member, 'PUT', `/workspaces/${ws}/time-off/bookings/${vac}`, vacation('2027-03-02', '2027-03-06'));
    expect(clash.statusCode).toBe(409);
  });

  it("nobody writes someone else's booking, the admin included: it reads as not found", async () => {
    expect((await as(admin, 'PUT', `/workspaces/${ws}/time-off/bookings/${vac}`, vacation('2027-03-02', '2027-03-03'))).statusCode).toBe(404);
    expect((await as(other, 'DELETE', `/workspaces/${ws}/time-off/bookings/${vac}`)).statusCode).toBe(404);
    expect((await as(guest, 'DELETE', `/workspaces/${ws}/time-off/bookings/${vac}`)).statusCode).toBe(403);
    const still = (await calendar(member)).json().bookings.find((b: { id: string }) => b.id === vac);
    expect(still).toMatchObject({ start: '2027-03-02', end: '2027-03-05' });
  });

  it('the owner removes it; it is gone for everyone, and a second remove is a 404', async () => {
    expect((await as(member, 'DELETE', `/workspaces/${ws}/time-off/bookings/${vac}`)).statusCode).toBe(204);
    expect((await calendar(other)).json().bookings.map((b: { id: string }) => b.id)).not.toContain(vac);
    expect((await as(member, 'DELETE', `/workspaces/${ws}/time-off/bookings/${vac}`)).statusCode).toBe(404);
  });

  // How the year starts (Anton, 2026-12-08): no one types a balance in; each person marks the days they already used, after the fact.
  // Ticket #1578. This test books "3 days ago" by the REAL clock, so it must not share a person with the fixed-date tests below: on
  // 31 Dec - 7 Jan that day falls inside 2026-12-28..2027-01-04 and `member`'s own window was refused as an overlap (409).
  // A person of its own cannot collide with a fixed window whatever day it runs.
  it('a day already past this year can be marked, and reads back like any other', async () => {
    const early = await joinAs(app, admin.token, ws, 'TimeOff Early', 'member');
    const past = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const res = await book(early, vacation(past, past));
    expect(res.statusCode).toBe(201);
    const seen = (await calendar(other, `year=${past.slice(0, 4)}&from=${past}&to=${past}`)).json().bookings;
    expect(seen).toContainEqual({ id: res.json().id, user_id: early.id, kind: 'vacation', start: past, end: past });
    expect((await book(early, vacation(past, past))).statusCode).toBe(409); // still refused for the same person: the overlap rule is intact
  });

  // Ticket #1578: the day the real-clock test above can land on (31 Dec) is pinned here so it does not depend on when this runs.
  it('the same day marked by two people is not an overlap, and the same person cannot mark it twice', async () => {
    const a = await joinAs(app, admin.token, ws, 'TimeOff Same Day A', 'member');
    const b = await joinAs(app, admin.token, ws, 'TimeOff Same Day B', 'member');
    expect((await book(a, vacation('2026-12-31', '2026-12-31'))).statusCode).toBe(201);
    expect((await book(b, vacation('2026-12-28', '2027-01-04'))).statusCode).toBe(201);
    expect((await book(a, vacation('2026-12-28', '2027-01-04'))).statusCode).toBe(409);
  });

  it('returns only bookings that touch the window asked for', async () => {
    expect((await book(member, vacation('2026-12-28', '2027-01-04'))).statusCode).toBe(201);
    expect((await book(member, vacation('2028-06-01', '2028-06-02'))).statusCode).toBe(201);
    const ranges = (await calendar(member)).json().bookings.filter((b: { kind: string }) => b.kind === 'vacation').map((b: { start: string }) => b.start);
    expect(ranges).toContain('2026-12-28');
    expect(ranges).not.toContain('2028-06-01');
  });
});

// Anton, 2026-12-08: "переноситься, накопичувальна система". Nobody sets a number; the server counts it from the bookings.
describe('days carried over (24 a year from the person’s start, minus every vacation working day since)', () => {
  let carrier: Person;
  let newcomer: Person;
  let veteran: Person;
  const joined = (who: Person, at: string) =>
    db.update(memberships).set({ createdAt: new Date(at) }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, who.id)));
  // Read as an ADMIN: a member no longer reads a teammate's balance (ticket #1455); these tests are about the counting, not who may read it.
  const carried = async (who: Person, year: number) =>
    (await calendar(admin, `year=${year}&from=${year}-01-01&to=${year}-01-02`)).json().people.find((p: { user_id: string }) => p.user_id === who.id)
      .carried_over as number;

  beforeAll(async () => {
    carrier = await joinAs(app, admin.token, ws, 'TimeOff Carrier', 'member');
    newcomer = await joinAs(app, admin.token, ws, 'TimeOff Newcomer', 'member');
    veteran = await joinAs(app, admin.token, ws, 'TimeOff Veteran', 'member');
    await joined(carrier, '2026-03-02T09:00:00Z');
    await joined(newcomer, '2027-02-01T09:00:00Z');
    await joined(veteran, '2024-05-06T09:00:00Z');
  });

  it('the first year brings nothing in; one day used in 2026 leaves 23 to carry: 2027 holds 24 + 23 = 47', async () => {
    expect((await book(carrier, vacation('2026-06-03', '2026-06-03'))).statusCode).toBe(201); // a Wednesday
    expect(await carried(carrier, 2026)).toBe(0);
    expect(await carried(carrier, 2027)).toBe(23);
    expect(await carried(carrier, 2028)).toBe(47);
  });

  it('counts working days only, each in its own year; swaps, days before the start and a teammate’s days do not count', async () => {
    // Thu 31 Dec 2026 – Mon 4 Jan 2027: 31 Dec is 2026's, Fri 1 and Mon 4 Jan are 2027's, the weekend is nobody's.
    expect((await book(carrier, vacation('2026-12-31', '2027-01-04'))).statusCode).toBe(201);
    expect((await book(carrier, { kind: 'swap', pairs: [{ off: '2026-09-04', work: '2026-09-05' }] })).statusCode).toBe(201);
    expect((await book(carrier, vacation('2025-11-03', '2025-11-07'))).statusCode).toBe(201); // before Time off started
    expect((await book(veteran, vacation('2026-06-01', '2026-06-05'))).statusCode).toBe(201);
    expect(await carried(carrier, 2027)).toBe(22); // 24 − (3 Jun + 31 Dec)
    expect(await carried(carrier, 2028)).toBe(44); // 48 − 2 in 2026 − 2 in 2027
  });

  it('starts the year someone joined, never before 2026: a newcomer of 2027 starts at 24, not 48; an old hand is counted from 2026', async () => {
    expect(await carried(newcomer, 2027)).toBe(0);
    expect(await carried(newcomer, 2028)).toBe(24);
    expect(await carried(veteran, 2026)).toBe(0);
    expect(await carried(veteran, 2027)).toBe(19); // 24 − 5
  });

  it('goes below zero when more was taken than there was', async () => {
    expect((await book(newcomer, vacation('2027-03-01', '2027-04-30'))).statusCode).toBe(201); // 45 working days
    expect(await carried(newcomer, 2028)).toBe(24 - 45);
  });

  // For an agent asking "how many days does X have left" (MCP time_off): one number from the server, planned days included.
  it('days_left is what the year holds minus what is marked in it, planned days included: what will carry into the next year', async () => {
    const left = async (who: Person, year: number) =>
      (await calendar(admin, `year=${year}&from=${year}-01-01&to=${year}-01-02`)).json().people.find((p: { user_id: string }) => p.user_id === who.id)
        .days_left as number;
    expect(await left(carrier, 2026)).toBe(22); // 24 − 3 Jun − 31 Dec
    expect(await left(carrier, 2027)).toBe(44); // 22 + 24 − Fri 1 + Mon 4 Jan
    expect(await left(newcomer, 2027)).toBe(24 - 45);
    expect(await left(veteran, 2026)).toBe(19);
    expect(await left(carrier, 2027)).toBe(await carried(carrier, 2028));
  });
});

describe('a person’s time off is their personal data', () => {
  it('is in their GDPR export', async () => {
    const members = (await as(admin, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user_id: string }>;
    const membership = members.find((m) => m.user_id === member.id)!;
    const res = await as(admin, 'GET', `/workspaces/${ws}/members/${membership.id}/gdpr/export`);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().time_off)).toEqual(['bookings']);
    expect(res.json().time_off.bookings.length).toBeGreaterThan(0);
  });

  it('someone who left is off the calendar, with their bookings', async () => {
    expect((await book(other, vacation('2027-08-02', '2027-08-06'))).statusCode).toBe(201);
    const members = (await as(admin, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user_id: string }>;
    const membership = members.find((m) => m.user_id === other.id)!;
    expect((await as(admin, 'DELETE', `/workspaces/${ws}/members/${membership.id}`)).statusCode).toBeLessThan(300);
    const body = (await calendar(member)).json();
    expect(body.people.map((p: { user_id: string }) => p.user_id)).not.toContain(other.id);
    expect(body.bookings.map((b: { user_id: string }) => b.user_id)).not.toContain(other.id);
    // And they can no longer reach it.
    expect((await calendar(other)).statusCode).toBe(404);
    expect((await book(other, vacation('2027-09-06', '2027-09-07'))).statusCode).toBe(404);
  });

  it('erasing a member here deletes their bookings (read from the table, not the calendar, which hides them anyway); a teammate keeps theirs', async () => {
    const leaver = await joinAs(app, admin.token, ws, 'TimeOff Leaver', 'member');
    expect((await book(leaver, vacation('2027-10-04', '2027-10-08'))).statusCode).toBe(201);
    expect((await book(member, vacation('2027-10-04', '2027-10-08'))).statusCode).toBe(201);
    const rows = async (userId: string) =>
      (await db.select().from(timeOffBookings).where(and(eq(timeOffBookings.workspaceId, ws), eq(timeOffBookings.userId, userId)))).length;
    const members = (await as(admin, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user_id: string }>;
    const res = await as(admin, 'POST', `/workspaces/${ws}/members/${members.find((m) => m.user_id === leaver.id)!.id}/gdpr/anonymize`);
    expect(res.statusCode).toBe(200);
    expect(res.json().removed.time_off_bookings).toBe(1);
    expect(await rows(leaver.id)).toBe(0);
    expect(await rows(member.id)).toBeGreaterThan(0);
  });
});

describe('turning the flag off', () => {
  it('hides the feature again; nothing is deleted', async () => {
    expect((await setFlag(false)).statusCode).toBeLessThan(300);
    expect((await calendar(member)).statusCode).toBe(404);
    expect((await as(member, 'GET', `/workspaces/${ws}`)).json().settings.time_off).toBe(false);
    expect((await setFlag(true)).statusCode).toBeLessThan(300);
    expect((await calendar(member)).json().bookings.length).toBeGreaterThan(0);
  });
});
