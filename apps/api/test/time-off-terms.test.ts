import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { activityEvents, memberships, records as recordsTable, selectOptions, timeOffBookings, timeOffExtraDays, timeOffTerms } from '../src/db/schema';
import { TimeOffProjectionSubscriber } from '../src/time-off/time-off-projection.subscriber';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import { HOLIDAY_PRESETS } from '../src/time-off/holiday-presets';
import { RecordsService } from '../src/records/records.service';
import { MembersDbService } from '../src/members/members-db.service';

/**
 * Time off terms (ticket #1432): per person, set by the workspace admin only. Called the way people call it: the admin turns Time
 * off on and PATCHes `/time-off/terms/:user`; members mark days through `/time-off/bookings`. Every person starts in 2026 (their
 * membership date is set, so no result depends on the day the suite runs). Fixtures: an admin, members, a guest and an outsider from
 * another workspace; a test without the guest and the outsider proves nothing about who is refused.
 *
 * The dates: 2026-12-21 is a Monday, 2027-01-01 a Friday, 2027-03-01 a Monday, 2027-04-05 a Monday.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let member: Person;
let guest: Person;
let outsider: Person;
let ws: string;
let elsewhere: string;

const as = (who: { token: string } | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const T = () => `/workspaces/${ws}/time-off`;
const book = (who: Person, body: unknown) => as(who, 'POST', `${T()}/bookings`, body);
const vac = (start: string, end: string, extra: object = {}) => ({ kind: 'vacation', start, end, ...extra });
const setTerms = (who: Person, userId: string, body: unknown) => as(who, 'PATCH', `${T()}/terms/${userId}`, body);
const person = async (name: string): Promise<Person> => {
  const p = await joinAs(app, admin.token, ws, name, 'member');
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
  return p;
};
/** A person's numbers for a year, from the calendar the way the page reads them. */
const numbers = async (who: Person, year: number) => {
  const res = await as(admin, 'GET', `${T()}?year=${year}&from=${year}-01-01&to=${year}-12-31`);
  expect(res.statusCode, res.body).toBe(200);
  const p = (res.json().people as Array<{ user_id: string; carried_over: number; days_left: number }>).find((x) => x.user_id === who.id)!;
  return { carried: p.carried_over, left: p.days_left };
};
const settle = async () => {
  await app.get(TimeOffProjectionSubscriber).settle(ws);
  await app.get(MembersProjectionSubscriber).settle(ws);
};
const auditEvents = async (type: string) => {
  const res = await as(admin, 'GET', `/workspaces/${ws}/audit-log?type=${type}&limit=100`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as Array<{ type: string; actor_id?: string; payload: { object: { id: string; name: string }; changes?: Record<string, { from: unknown; to: unknown }>; from?: string } }>;
};

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  admin = { ...(await signUpUser(app, 'Terms Admin')), id: '' };
  admin.id = (await as(admin, 'GET', '/me')).json().id;
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Terms WS' })).json().id;
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, admin.id)));
  member = await person('Terms Member');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Terms Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = { ...(await signUpUser(app, 'Terms Outsider')), id: '' };
  outsider.id = (await as(outsider, 'GET', '/me')).json().id;
  elsewhere = (await as(outsider, 'POST', '/workspaces', { name: 'Elsewhere' })).json().id;
  expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: true })).statusCode).toBe(200);
  await settle();
});

afterAll(async () => {
  await app.close();
});

describe('nothing set: every person has exactly the terms of before', () => {
  it('reads as the defaults, and the balance is 24 a year minus Monday-to-Friday days, no holiday', async () => {
    const p = await person('Terms Plain');
    const own = await as(p, 'GET', `${T()}/terms/me`);
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({
      user_id: p.id,
      is_default: true,
      terms: { country: null, allowance_days: 24, working_weekdays: [1, 2, 3, 4, 5], carry_over: true, added_holidays: [], removed_holidays: [], preset_years: null },
    });
    // 25 Dec and 1 Jan (Fridays, holidays in Ukraine) are just days here: Mon 21 Dec .. Fri 8 Jan = 15 working days, 9 of them in 2026.
    expect((await book(p, vac('2026-12-21', '2027-01-08'))).statusCode).toBe(201);
    expect(await numbers(p, 2026)).toEqual({ carried: 0, left: 24 - 9 });
    expect(await numbers(p, 2027)).toEqual({ carried: 24 - 9, left: 48 - 15 });
  });
});

describe('who may write terms: the workspace admin only', () => {
  it('a member gets 403 on their own terms and on anyone else’s; a guest 403; an outsider 404; the admin 200', async () => {
    const body = { allowance_days: 30 };
    expect((await setTerms(member, member.id, body)).statusCode).toBe(403);
    expect((await setTerms(member, admin.id, body)).statusCode).toBe(403);
    expect((await setTerms(member, 'me', body)).statusCode).toBe(403);
    expect((await as(member, 'DELETE', `${T()}/terms/${member.id}`)).statusCode).toBe(403);
    expect((await setTerms(guest, member.id, body)).statusCode).toBe(403);
    expect((await setTerms(outsider, member.id, body)).statusCode).toBe(404);
    expect((await as(null, 'PATCH', `${T()}/terms/${member.id}`, body)).statusCode).toBe(401);
    // None of it changed anything.
    expect((await as(member, 'GET', `${T()}/terms/me`)).json().terms.allowance_days).toBe(24);
    expect((await setTerms(admin, member.id, body)).statusCode).toBe(200);
    expect((await as(member, 'GET', `${T()}/terms/me`)).json().terms.allowance_days).toBe(30);
    expect((await setTerms(admin, member.id, { allowance_days: null })).json().is_default).toBe(true);
  });

  it('the admin sets their own terms too (there is no manager to do it for them)', async () => {
    expect((await setTerms(admin, 'me', { carry_over: false })).statusCode).toBe(200);
    expect((await as(admin, 'GET', `${T()}/terms/${admin.id}`)).json().terms.carry_over).toBe(false);
    expect((await as(admin, 'DELETE', `${T()}/terms/me`)).statusCode).toBe(204);
  });

  it('a member reads their own terms and the presets and leave types; not anyone else’s and not the list; a guest reads none', async () => {
    expect((await as(member, 'GET', `${T()}/terms/me`)).statusCode).toBe(200);
    expect((await as(member, 'GET', `${T()}/terms/${member.id}`)).statusCode).toBe(200);
    expect((await as(member, 'GET', `${T()}/terms/${admin.id}`)).statusCode).toBe(403);
    expect((await as(member, 'GET', `${T()}/terms`)).statusCode).toBe(403);
    expect((await as(member, 'GET', `${T()}/holiday-presets`)).statusCode).toBe(200);
    expect((await as(member, 'GET', `${T()}/leave-types`)).statusCode).toBe(200);
    for (const url of ['terms/me', 'terms', 'holiday-presets', 'leave-types']) expect((await as(guest, 'GET', `${T()}/${url}`)).statusCode, url).toBe(403);
    for (const url of ['terms/me', 'terms', 'holiday-presets', 'leave-types']) expect((await as(outsider, 'GET', `/workspaces/${ws}/time-off/${url}`)).statusCode, url).toBe(404);
    expect((await as(outsider, 'GET', `/workspaces/${elsewhere}/time-off/terms/me`)).statusCode).toBe(404); // not enabled there
  });

  it('the admin reads everyone: the list holds the defaults and every person on the calendar, and not the guest', async () => {
    const res = await as(admin, 'GET', `${T()}/terms`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.defaults).toMatchObject({ allowance_days: 24, working_weekdays: [1, 2, 3, 4, 5], carry_over: true, country: null });
    const ids = body.people.map((p: { user_id: string }) => p.user_id);
    expect(ids).toContain(member.id);
    expect(ids).toContain(admin.id);
    expect(ids).not.toContain(guest.id);
    // A guest, an outsider and a stranger are not people on the calendar: 404, never a row made up for them.
    expect((await setTerms(admin, guest.id, { allowance_days: 5 })).statusCode).toBe(404);
    expect((await setTerms(admin, outsider.id, { allowance_days: 5 })).statusCode).toBe(404);
    expect((await as(admin, 'GET', `${T()}/terms/nobody`)).statusCode).toBe(404);
  });

  it('every route is a 404 while Time off is off', async () => {
    const fresh = (await as(outsider, 'POST', '/workspaces', { name: 'Off WS' })).json().id as string;
    for (const [m, url] of [['GET', 'terms'], ['GET', 'terms/me'], ['PATCH', `terms/${outsider.id}`], ['DELETE', `terms/${outsider.id}`], ['GET', 'holiday-presets'], ['GET', 'leave-types'], ['POST', 'leave-types']] as const) {
      const res = await as(outsider, m, `/workspaces/${fresh}/time-off/${url}`, m === 'PATCH' ? { allowance_days: 1 } : m === 'POST' ? { name: 'x' } : undefined);
      expect(res.statusCode, `${m} ${url}`).toBe(404);
      expect(res.json().error.code).toBe('time_off_not_enabled');
    }
  });
});

describe('the Ukraine preset: holidays are never working days', () => {
  let ukr: Person;
  it('a vacation 21 Dec 2026 to 8 Jan 2027 does not count 25 Dec or 1 Jan; 7 Jan is not in the preset, so it counts', async () => {
    ukr = await person('Terms Ukraine');
    const set = await setTerms(admin, ukr.id, { country: 'UA' });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().terms).toMatchObject({ country: 'UA', preset_years: { from: 2026, to: 2028 } });
    expect(set.json().is_default).toBe(false);
    const holidays = (await as(ukr, 'GET', `${T()}/terms/me?year=2026`)).json().holidays as Array<{ date: string; source: string }>;
    expect(holidays.map((h) => h.date)).toContain('2026-12-25');
    expect(holidays.every((h) => h.source === 'preset' && h.date.startsWith('2026-'))).toBe(true);
    const next = (await as(ukr, 'GET', `${T()}/terms/me?year=2027`)).json().holidays as Array<{ date: string }>;
    expect(next.map((h) => h.date)).toContain('2027-01-01');
    expect(next.map((h) => h.date)).not.toContain('2027-01-07');

    expect((await book(ukr, vac('2026-12-21', '2027-01-08'))).statusCode).toBe(201);
    // 15 Monday-to-Friday days, minus Fri 25 Dec and Fri 1 Jan = 13: 9 − 1 = 8 of them in 2026, 6 − 1 = 5 in 2027 (Mon 4 .. Fri 8 Jan; Thu 7 Jan counts).
    expect(await numbers(ukr, 2026)).toEqual({ carried: 0, left: 24 - 8 });
    expect(await numbers(ukr, 2027)).toEqual({ carried: 24 - 8, left: 48 - 13 });
  });

  it('a holiday that falls on a weekend takes nothing twice: 8 Mar 2026 (a Sunday) changes no count', async () => {
    const p = await person('Terms Sunday');
    await setTerms(admin, p.id, { country: 'UA' });
    expect(HOLIDAY_PRESETS.UA.holidays.some((h) => h.date === '2026-03-08')).toBe(true);
    expect((await book(p, vac('2026-03-02', '2026-03-13'))).statusCode).toBe(201); // Mon 2 .. Fri 13 Mar: 10 working days, 8 Mar is a Sunday
    expect(await numbers(p, 2026)).toEqual({ carried: 0, left: 24 - 10 });
  });

  it('a holiday removed from the preset counts again; one added is skipped; both are named in the person’s holidays', async () => {
    const p = await person('Terms Edited');
    await setTerms(admin, p.id, { country: 'UA', removed_holidays: ['2026-12-25'], added_holidays: [{ date: '2026-12-23', name: 'Company day' }] });
    expect((await book(p, vac('2026-12-21', '2026-12-25'))).statusCode).toBe(201);
    expect((await numbers(p, 2026)).left).toBe(24 - 4); // Mon 21, Tue 22, Thu 24, Fri 25 (removed from the preset); Wed 23 is the added day
    const holidays = (await as(p, 'GET', `${T()}/terms/me?year=2026`)).json().holidays as Array<{ date: string; name: string; source: string }>;
    expect(holidays.find((h) => h.date === '2026-12-23')).toEqual({ date: '2026-12-23', name: 'Company day', source: 'added' });
    expect(holidays.map((h) => h.date)).not.toContain('2026-12-25');
  });

  it('beyond the years the preset holds it contributes no holiday, and the terms say which years those are', async () => {
    const own = (await as(ukr, 'GET', `${T()}/terms/me?year=2031`)).json();
    expect(own.holidays).toEqual([]);
    expect(own.terms.preset_years).toEqual({ from: 2026, to: 2028 });
  });

  it('serves the three presets from the app: Ukraine, the United States, the Philippines, 2026 to 2028, with a source note', async () => {
    const res = await as(member, 'GET', `${T()}/holiday-presets`);
    const presets = res.json() as Array<{ country: string; years: { from: number; to: number }; source: string; holidays: Array<{ date: string }> }>;
    expect(presets.map((p) => p.country)).toEqual(['UA', 'US', 'PH']);
    for (const p of presets) {
      expect(p.years).toEqual({ from: 2026, to: 2028 });
      expect(p.source).toMatch(/Nager/);
      const years = new Set(p.holidays.map((h) => h.date.slice(0, 4)));
      for (const y of ['2026', '2027', '2028']) expect(years.has(y), `${p.country} ${y}`).toBe(true);
    }
    expect(presets.find((p) => p.country === 'US')!.holidays.map((h) => h.date)).toContain('2026-12-25');
    expect(presets.find((p) => p.country === 'PH')!.holidays.map((h) => h.date)).toContain('2026-12-30');
  });
});

describe('allowance, working weekdays, half days', () => {
  it('allowance 20 and Monday to Thursday: a Mon-Fri week takes 4, and the year holds 20', async () => {
    const p = await person('Terms Parttime');
    const set = await setTerms(admin, p.id, { allowance_days: 20, working_weekdays: [4, 1, 3, 2] });
    expect(set.json().terms).toMatchObject({ allowance_days: 20, working_weekdays: [1, 2, 3, 4] });
    expect((await book(p, vac('2027-03-01', '2027-03-05'))).statusCode).toBe(201); // the Friday is not their day
    expect(await numbers(p, 2026)).toEqual({ carried: 0, left: 20 });
    expect(await numbers(p, 2027)).toEqual({ carried: 20, left: 40 - 4 });
  });

  it('a half day takes 0.5 (the balance becomes a half number); a half day on a day they do not work takes nothing', async () => {
    const p = await person('Terms Half');
    const res = await book(p, vac('2027-04-05', '2027-04-05', { half_day: 'am' }));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ kind: 'vacation', start: '2027-04-05', end: '2027-04-05', half_day: 'am' });
    expect(await numbers(p, 2027)).toEqual({ carried: 24, left: 48 - 0.5 });
    const sat = await book(p, vac('2027-04-10', '2027-04-10', { half_day: 'pm' })); // a Saturday
    expect(sat.statusCode).toBe(201);
    expect(await numbers(p, 2027)).toEqual({ carried: 24, left: 48 - 0.5 });
  });

  it('a half day is a single day, on a range kind: a range, a swap, or an unknown half is 422', async () => {
    const p = await person('Terms HalfRules');
    expect((await book(p, vac('2027-05-03', '2027-05-04', { half_day: 'am' }))).statusCode).toBe(422);
    expect((await book(p, { kind: 'swap', pairs: [{ off: '2027-05-07', work: '2027-05-08' }], half_day: 'am' })).statusCode).toBe(422);
    expect((await book(p, vac('2027-05-03', '2027-05-03', { half_day: 'noon' }))).statusCode).toBe(422);
    expect((await book(p, vac('2027-05-03', '2027-05-03', { half_day: 'pm' }))).statusCode).toBe(201);
  });

  it('a Saturday-working person loses a Saturday that is their holiday: weekends are only skipped when they are not worked', async () => {
    const p = await person('Terms Saturday');
    await setTerms(admin, p.id, { working_weekdays: [1, 2, 3, 4, 5, 6] });
    expect((await book(p, vac('2027-06-07', '2027-06-12'))).statusCode).toBe(201); // Mon .. Sat = 6
    expect((await numbers(p, 2027)).left).toBe(48 - 6);
    await setTerms(admin, p.id, { added_holidays: [{ date: '2027-06-12' }] }); // the Saturday becomes a holiday: 5
    expect((await numbers(p, 2027)).left).toBe(48 - 5);
  });

  it('refuses what is not a term: an allowance that is not a multiple of 0.5 or is negative, a weekday 0 or 8, none worked, a day twice, a day both added and removed', async () => {
    const p = member.id;
    for (const bad of [
      { allowance_days: 20.3 },
      { allowance_days: -1 },
      { allowance_days: 400 },
      { working_weekdays: [0, 1] },
      { working_weekdays: [8] },
      { working_weekdays: [] },
      { working_weekdays: [1, 1] },
      { country: 'FR' },
      { added_holidays: [{ date: '2027-02-30' }] },
      { added_holidays: [{ date: '2027-02-01' }, { date: '2027-02-01' }] },
      { added_holidays: [{ date: '2027-02-01' }], removed_holidays: ['2027-02-01'] },
    ]) {
      const res = await setTerms(admin, p, bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(422);
    }
    expect((await as(admin, 'GET', `${T()}/terms/${p}`)).json().is_default).toBe(true);
  });
});

describe('sick, unpaid and named leave: tracked and shown, never counted', () => {
  it('Sick and Unpaid appear on the calendar and leave the balance exactly where it was', async () => {
    const p = await person('Terms Sick');
    const before = await numbers(p, 2027);
    const sick = await book(p, { kind: 'sick', start: '2027-07-05', end: '2027-07-09' });
    expect(sick.statusCode, sick.body).toBe(201);
    expect(sick.json()).toMatchObject({ kind: 'sick', start: '2027-07-05', end: '2027-07-09' });
    expect((await book(p, { kind: 'unpaid', start: '2027-07-12', end: '2027-07-16' })).statusCode).toBe(201);
    expect((await book(p, { kind: 'sick', start: '2027-07-19', end: '2027-07-19', half_day: 'am' })).statusCode).toBe(201);
    expect(await numbers(p, 2027)).toEqual(before);
    // Read as the person: a member reads a teammate's sick and unpaid as "away" (ticket #1455, time-off-privacy.test.ts).
    const cal = await as(p, 'GET', `${T()}?year=2027&from=2027-07-01&to=2027-07-31`);
    const mine = (cal.json().bookings as Array<{ user_id: string; kind: string }>).filter((b) => b.user_id === p.id);
    expect(mine.map((b) => b.kind).sort()).toEqual(['sick', 'sick', 'unpaid']);
    // And a day already marked is not marked twice, whatever the kind.
    expect((await book(p, vac('2027-07-07', '2027-07-08'))).statusCode).toBe(409);
  });

  it('a named type: admin creates it, anyone books it, it never reduces the days; a booking needs its type', async () => {
    const created = await as(admin, 'POST', `${T()}/leave-types`, { name: 'Study leave' });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    expect(created.json()).toMatchObject({ name: 'Study leave', counts_against_allowance: false });
    const list = (await as(member, 'GET', `${T()}/leave-types`)).json();
    expect(list.built_in.map((t: { kind: string; counts_against_allowance: boolean }) => [t.kind, t.counts_against_allowance])).toEqual([
      ['vacation', true],
      ['sick', false],
      ['unpaid', false],
      ['swap', false],
    ]);
    expect(list.custom).toEqual([{ id, name: 'Study leave', counts_against_allowance: false }]);

    const p = await person('Terms Study');
    const before = await numbers(p, 2027);
    const res = await book(p, { kind: 'custom', leave_type_id: id, start: '2027-08-02', end: '2027-08-06' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ kind: 'custom', leave_type_id: id });
    expect(await numbers(p, 2027)).toEqual(before);
    // The shape rules: custom needs its type, the others refuse one, and the type must be this workspace's.
    expect((await book(p, { kind: 'custom', start: '2027-09-06', end: '2027-09-06' })).statusCode).toBe(422);
    expect((await book(p, { kind: 'sick', leave_type_id: id, start: '2027-09-06', end: '2027-09-06' })).statusCode).toBe(422);
    const unknown = await book(p, { kind: 'custom', leave_type_id: '00000000-0000-4000-8000-000000000000', start: '2027-09-06', end: '2027-09-06' });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().error.code).toBe('time_off_leave_type_unknown');
    const other = (await as(outsider, 'POST', `/workspaces/${elsewhere}/time-off/leave-types`, { name: 'Elsewhere type' })).statusCode;
    expect(other).toBe(404); // Time off is off there; a type of another workspace could never be created to be borrowed
    // In use: it cannot be deleted from under the booking. Once the booking is gone it can.
    const inUse = await as(admin, 'DELETE', `${T()}/leave-types/${id}`);
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json().error.code).toBe('time_off_leave_type_in_use');
    expect((await as(p, 'DELETE', `${T()}/bookings/${res.json().id}`)).statusCode).toBe(204);
    expect((await as(admin, 'DELETE', `${T()}/leave-types/${id}`)).statusCode).toBe(204);
    expect((await as(admin, 'DELETE', `${T()}/leave-types/${id}`)).statusCode).toBe(404);
  });

  it('only an admin names, renames or deletes a type; names are unique and may not shadow a built-in one', async () => {
    const made = await as(admin, 'POST', `${T()}/leave-types`, { name: 'Parental' });
    expect(made.statusCode).toBe(201);
    const id = made.json().id as string;
    expect((await as(member, 'POST', `${T()}/leave-types`, { name: 'Mine' })).statusCode).toBe(403);
    expect((await as(member, 'PATCH', `${T()}/leave-types/${id}`, { name: 'Mine' })).statusCode).toBe(403);
    expect((await as(member, 'DELETE', `${T()}/leave-types/${id}`)).statusCode).toBe(403);
    expect((await as(guest, 'POST', `${T()}/leave-types`, { name: 'Mine' })).statusCode).toBe(403);
    expect((await as(outsider, 'POST', `/workspaces/${ws}/time-off/leave-types`, { name: 'Mine' })).statusCode).toBe(404);
    for (const name of ['parental', 'PARENTAL', 'Vacation', 'sick', 'Unpaid', 'swap']) {
      const dup = await as(admin, 'POST', `${T()}/leave-types`, { name });
      expect(dup.statusCode, name).toBe(409);
      expect(dup.json().error.code).toBe('time_off_leave_type_exists');
    }
    expect((await as(admin, 'POST', `${T()}/leave-types`, { name: '   ' })).statusCode).toBe(422);
    expect((await as(admin, 'PATCH', `${T()}/leave-types/${id}`, { name: 'Parental leave' })).json().name).toBe('Parental leave');
    expect((await as(admin, 'PATCH', `${T()}/leave-types/00000000-0000-4000-8000-000000000000`, { name: 'x' })).statusCode).toBe(404);
    expect((await as(admin, 'DELETE', `${T()}/leave-types/${id}`)).statusCode).toBe(204);
  });
});

describe('carry-over, year boundaries and changing terms afterwards', () => {
  it('carry-over off: each year stands alone, and a year spent past zero does not follow them into the next', async () => {
    const p = await person('Terms NoCarry');
    await setTerms(admin, p.id, { carry_over: false });
    // Mon 28 Dec 2026 .. Fri 8 Jan 2027: 4 working days in 2026 (28-31), 6 in 2027 (Fri 1, Mon 4 .. Fri 8).
    expect((await book(p, vac('2026-12-28', '2027-01-08'))).statusCode).toBe(201);
    expect(await numbers(p, 2026)).toEqual({ carried: 0, left: 24 - 4 });
    expect(await numbers(p, 2027)).toEqual({ carried: 0, left: 24 - 6 });
    // 30 days in 2027 take it to -6, and 2028 still starts at the allowance.
    expect((await book(p, vac('2027-02-01', '2027-03-12'))).statusCode).toBe(201); // 6 weeks = 30 working days
    expect((await numbers(p, 2027)).left).toBe(24 - 6 - 30);
    expect(await numbers(p, 2028)).toEqual({ carried: 0, left: 24 });
  });

  it('carry-over on (the default): the same booking carries the unused days across the year boundary', async () => {
    const p = await person('Terms Carry');
    expect((await book(p, vac('2026-12-28', '2027-01-08'))).statusCode).toBe(201);
    expect(await numbers(p, 2026)).toEqual({ carried: 0, left: 24 - 4 });
    expect(await numbers(p, 2027)).toEqual({ carried: 24 - 4, left: 48 - 10 });
  });

  it('changing terms recomputes every year from the new terms, at once; going back restores the numbers', async () => {
    const p = await person('Terms Retro');
    expect((await book(p, vac('2026-12-21', '2027-01-08'))).statusCode).toBe(201);
    const was = [await numbers(p, 2026), await numbers(p, 2027)];
    await setTerms(admin, p.id, { allowance_days: 30, country: 'UA' });
    // 6 more days a year, and two Fridays that were counted are now holidays: 15 days became 13.
    expect(await numbers(p, 2026)).toEqual({ carried: 0, left: 30 - 8 });
    expect(await numbers(p, 2027)).toEqual({ carried: 30 - 8, left: 60 - 13 });
    expect((await as(admin, 'DELETE', `${T()}/terms/${p.id}`)).statusCode).toBe(204);
    expect([await numbers(p, 2026), await numbers(p, 2027)]).toEqual(was);
  });

  it('null puts one term back to its default and leaves the others; an array replaces the whole list; DELETE is idempotent', async () => {
    const p = await person('Terms Patch');
    await setTerms(admin, p.id, { country: 'US', allowance_days: 18, carry_over: false, working_weekdays: [1, 2], added_holidays: [{ date: '2027-02-01' }], removed_holidays: ['2027-01-01'] });
    const res = await setTerms(admin, p.id, { allowance_days: null, added_holidays: [{ date: '2027-03-01', name: 'Founders day' }], removed_holidays: [] });
    expect(res.json().terms).toMatchObject({
      country: 'US',
      allowance_days: 24,
      carry_over: false,
      working_weekdays: [1, 2],
      added_holidays: [{ date: '2027-03-01', name: 'Founders day' }],
      removed_holidays: [],
    });
    expect((await setTerms(admin, p.id, { country: null, carry_over: null, working_weekdays: null, added_holidays: [] })).json().is_default).toBe(true);
    expect((await db.select().from(timeOffTerms).where(eq(timeOffTerms.userId, p.id))).length).toBe(0); // no row of nulls is kept
    expect((await as(admin, 'DELETE', `${T()}/terms/${p.id}`)).statusCode).toBe(204);
    expect((await as(admin, 'DELETE', `${T()}/terms/${p.id}`)).statusCode).toBe(204);
  });

  it('the workspace time zone moves nothing: a booking is calendar days, so the same days count wherever it is read', async () => {
    const p = await person('Terms Zone');
    await setTerms(admin, p.id, { country: 'UA' });
    expect((await book(p, vac('2026-12-24', '2026-12-28'))).statusCode).toBe(201); // Thu 24, [Fri 25 holiday], Mon 28
    const left = (await numbers(p, 2026)).left;
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const res = await app.inject({ method: 'GET', url: `/api/v1${T()}?year=2026&from=2026-01-01&to=2026-12-31`, headers: { authorization: `Bearer ${admin.token}`, 'x-timezone': tz } });
      const mine = (res.json().people as Array<{ user_id: string; days_left: number }>).find((x) => x.user_id === p.id)!;
      expect(mine.days_left).toBe(left);
    }
    expect(left).toBe(24 - 2);
  });
});

describe('the Time off database follows the terms', () => {
  it('Working days is counted from the person’s terms, and a Sick leave is projected as Away, with no count (ticket #1458)', async () => {
    const p = await person('Terms Projected');
    await setTerms(admin, p.id, { country: 'UA', working_weekdays: [1, 2, 3, 4] });
    expect((await book(p, vac('2026-12-21', '2026-12-25'))).statusCode).toBe(201); // Mon-Thu = 4; Fri 25 is a holiday and not a day they work
    expect((await book(p, { kind: 'sick', start: '2026-12-28', end: '2026-12-29' })).statusCode).toBe(201);
    await settle();
    const dbs = (await as(admin, 'GET', `/workspaces/${ws}/databases`)).json() as Array<{ id: string; systemKey: string | null }>;
    const toDb = dbs.find((d) => d.systemKey === 'time_off')!;
    const read = async () =>
      (await as(admin, 'GET', `/workspaces/${ws}/databases/${toDb.id}/records?limit=200`)).json().data as Array<{ title: string; values: Record<string, unknown> }>;
    const vacation = (await read()).find((r) => r.title === 'Terms Projected · Vacation')!;
    expect(vacation.values['working_days']).toBe(4);
    // Ticket #1458: the database is read by every member, so a sick day is "Away" with no count: a count would tell it from a swap (which has none).
    const sick = (await read()).find((r) => r.title === 'Terms Projected · Away')!;
    expect(sick.values['working_days'] ?? null).toBeNull();
    expect(sick.values['start']).toBe('2026-12-28');
    const kindLabel = async (v: unknown) => (await db.query.selectOptions.findFirst({ where: eq(selectOptions.id, v as string) }))?.label;
    expect(await kindLabel(sick.values['kind'])).toBe('Away');
    expect(await kindLabel(vacation.values['kind'])).toBe('Vacation');
    // A change of terms reaches the database too.
    await setTerms(admin, p.id, { working_weekdays: [1, 2] });
    await settle();
    expect((await read()).find((r) => r.title === 'Terms Projected · Vacation')!.values['working_days']).toBe(2); // Mon 21, Tue 22
  });
});

describe('audit: every change to terms and leave types is an event, by the admin who made it', () => {
  it('a change records who, for whom, and what moved (from and to); a change that moves nothing records nothing', async () => {
    const p = await person('Terms Audited');
    await setTerms(admin, p.id, { allowance_days: 21, country: 'PH' });
    const events = (await auditEvents('time_off.terms_changed')).filter((e) => e.payload.object.id === p.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.actor_id).toBe(admin.id);
    expect(events[0]!.payload.object.name).toBe('Terms Audited');
    expect(events[0]!.payload.changes).toMatchObject({ allowance_days: { from: null, to: 21 }, country: { from: null, to: 'PH' } }); // as stored: null = not set here
    await setTerms(admin, p.id, { allowance_days: 21 }); // already 21: nothing moved
    await setTerms(admin, p.id, {}); // nothing asked
    expect((await auditEvents('time_off.terms_changed')).filter((e) => e.payload.object.id === p.id)).toHaveLength(1);
    // A refused write records nothing either.
    await setTerms(member, p.id, { allowance_days: 99 });
    expect((await auditEvents('time_off.terms_changed')).filter((e) => e.payload.object.id === p.id)).toHaveLength(1);
    // A reset is its own event; resetting what is already default is not.
    await as(admin, 'DELETE', `${T()}/terms/${p.id}`);
    await as(admin, 'DELETE', `${T()}/terms/${p.id}`);
    expect((await auditEvents('time_off.terms_reset')).filter((e) => e.payload.object.id === p.id)).toHaveLength(1);
  });

  it('leave types: created, renamed (with the old name) and deleted are events', async () => {
    const made = await as(admin, 'POST', `${T()}/leave-types`, { name: 'Audit leave' });
    const id = made.json().id as string;
    await as(admin, 'PATCH', `${T()}/leave-types/${id}`, { name: 'Audit leave 2' });
    await as(admin, 'DELETE', `${T()}/leave-types/${id}`);
    const of = async (t: string) => (await auditEvents(t)).filter((e) => e.payload.object.id === id);
    expect((await of('time_off.leave_type_created'))[0]!.payload.object.name).toBe('Audit leave');
    const renamed = (await of('time_off.leave_type_renamed'))[0]!;
    expect(renamed.payload.object.name).toBe('Audit leave 2');
    expect(renamed.payload.from).toBe('Audit leave');
    expect(await of('time_off.leave_type_deleted')).toHaveLength(1);
    // Only an admin reads the audit log.
    expect((await as(member, 'GET', `/workspaces/${ws}/audit-log?type=time_off.terms_changed`)).statusCode).toBe(403);
  });
});

describe('the workspace default: everyone who has not set their own', () => {
  const W = () => `${T()}/workspace-terms`;
  const holidayDates = async (who: Person, year: number) =>
    ((await as(who, 'GET', `${T()}/terms/me?year=${year}`)).json().holidays as Array<{ date: string }>).map((h) => h.date);

  it('who may read and write it: a member reads, only an admin writes; a guest 403, an outsider 404', async () => {
    expect((await as(member, 'GET', W())).json()).toMatchObject({ is_default: true, terms: { allowance_days: 24, country: null, carry_over: true } });
    expect((await as(member, 'PATCH', W(), { allowance_days: 99 })).statusCode).toBe(403);
    expect((await as(member, 'DELETE', W())).statusCode).toBe(403);
    expect((await as(guest, 'GET', W())).statusCode).toBe(403);
    expect((await as(guest, 'PATCH', W(), { allowance_days: 9 })).statusCode).toBe(403);
    expect((await as(outsider, 'GET', `/workspaces/${ws}/time-off/workspace-terms`)).statusCode).toBe(404);
    expect((await as(outsider, 'PATCH', `/workspaces/${ws}/time-off/workspace-terms`, { allowance_days: 9 })).statusCode).toBe(404);
    expect((await as(admin, 'PATCH', W(), { allowance_days: 400 })).statusCode).toBe(422);
    expect((await as(admin, 'PATCH', W(), { country: 'FR' })).statusCode).toBe(422);
    expect((await as(member, 'GET', W())).json().is_default).toBe(true); // nothing above changed anything
  });

  it('precedence: the person’s own value, else the workspace’s, else the built-in; and back to today’s numbers when it is removed', async () => {
    const inherits = await person('Default Inherits');
    const own = await person('Default Own');
    const usa = await person('Default USA');
    await setTerms(admin, own.id, { allowance_days: 30 });
    await setTerms(admin, usa.id, { country: 'US' });
    for (const p of [inherits, own, usa]) expect((await book(p, vac('2026-08-24', '2026-08-24'))).statusCode).toBe(201); // Mon: Ukraine's Independence Day
    const before = [await numbers(inherits, 2026), await numbers(own, 2026), await numbers(usa, 2026)];
    expect(before).toEqual([{ carried: 0, left: 23 }, { carried: 0, left: 29 }, { carried: 0, left: 23 }]);

    const set = await as(admin, 'PATCH', W(), { country: 'UA', allowance_days: 20, working_weekdays: [1, 2, 3, 4], carry_over: false });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toMatchObject({ is_default: false, terms: { country: 'UA', allowance_days: 20, working_weekdays: [1, 2, 3, 4], carry_over: false } });
    // The person with nothing set takes all of it: UA's 24 Aug is a holiday (it costs nothing), 20 days, no carry-over.
    expect(await numbers(inherits, 2026)).toEqual({ carried: 0, left: 20 });
    expect(await holidayDates(inherits, 2026)).toContain('2026-08-24');
    expect((await as(inherits, 'GET', `${T()}/terms/me`)).json()).toMatchObject({ is_default: true, terms: { country: 'UA', allowance_days: 20 } });
    // Their own allowance beats the workspace's, the rest still comes from it.
    expect(await numbers(own, 2026)).toEqual({ carried: 0, left: 30 });
    expect((await as(own, 'GET', `${T()}/terms/me`)).json().terms).toMatchObject({ country: 'UA', allowance_days: 30, carry_over: false });
    // Their own country beats the workspace's: the US calendar, not Ukraine's, so 24 Aug counts again.
    expect(await numbers(usa, 2026)).toEqual({ carried: 0, left: 19 });
    const usHolidays = await holidayDates(usa, 2026);
    expect(usHolidays).toContain('2026-07-03'); // observed Friday 3 July
    expect(usHolidays).not.toContain('2026-08-24');
    // The workspace's own default is read back too, and the GET /terms list says what the default is.
    expect((await as(admin, 'GET', `${T()}/terms`)).json().defaults).toMatchObject({ country: 'UA', allowance_days: 20 });

    expect((await as(admin, 'DELETE', W())).statusCode).toBe(204);
    expect((await as(admin, 'DELETE', W())).statusCode).toBe(204); // idempotent
    expect((await as(member, 'GET', W())).json().is_default).toBe(true);
    expect([await numbers(inherits, 2026), await numbers(own, 2026), await numbers(usa, 2026)]).toEqual(before);
  });

  it('holiday lists: the person’s added day is a holiday and their removed day is not, whatever the workspace says; the rest of the workspace’s list applies', async () => {
    const p = await person('Default Lists');
    await as(admin, 'PATCH', W(), { country: 'UA', added_holidays: [{ date: '2026-06-01', name: 'Company day' }], removed_holidays: ['2026-12-25'] });
    const base = await holidayDates(p, 2026);
    expect(base).toContain('2026-06-01'); // the workspace's added day
    expect(base).not.toContain('2026-12-25'); // the workspace's removed preset day
    expect(base).toContain('2026-08-24');
    await setTerms(admin, p.id, { added_holidays: [{ date: '2026-12-25' }], removed_holidays: ['2026-06-01'] });
    const mine = await holidayDates(p, 2026);
    expect(mine).toContain('2026-12-25'); // the person adds back what the workspace removed
    expect(mine).not.toContain('2026-06-01'); // the person removes what the workspace added
    expect(mine).toContain('2026-08-24'); // everything else is still the workspace's
    const q = await person('Default Lists Two');
    expect(await holidayDates(q, 2026)).not.toContain('2026-12-25'); // a person who set nothing keeps the workspace's list
    await as(admin, 'DELETE', W());
  });

  it('is audited with who and what moved (and a change that moves nothing records nothing)', async () => {
    await as(admin, 'PATCH', W(), { allowance_days: 26 });
    await as(admin, 'PATCH', W(), { allowance_days: 26 });
    await as(member, 'PATCH', W(), { allowance_days: 5 });
    const changed = (await auditEvents('time_off.default_terms_changed')).filter((e) => e.payload.changes && 'allowance_days' in e.payload.changes && e.payload.changes.allowance_days!.to === 26);
    expect(changed).toHaveLength(1);
    expect(changed[0]!.actor_id).toBe(admin.id);
    expect(changed[0]!.payload.object).toMatchObject({ kind: 'workspace', id: ws });
    await as(admin, 'DELETE', W());
    expect((await auditEvents('time_off.default_terms_reset')).length).toBeGreaterThanOrEqual(1);
  });
});

describe('extra days: one-off days an admin gives or takes, with a note', () => {
  const X = (who: Person | string) => `${T()}/extra-days/${typeof who === 'string' ? who : who.id}`;

  it('+2 joins that year’s balance and carries over like any day; a negative one takes from it', async () => {
    const p = await person('Extra Plus');
    const plain = await numbers(p, 2027);
    const add = await as(admin, 'POST', X(p), { year: 2027, days: 2, note: 'overtime in March' });
    expect(add.statusCode, add.body).toBe(201);
    expect(add.json()).toMatchObject({ user_id: p.id, year: 2027, days: 2, note: 'overtime in March', created_by: admin.id });
    expect(await numbers(p, 2027)).toEqual({ carried: plain.carried, left: plain.left + 2 });
    expect(await numbers(p, 2028)).toEqual({ carried: (await numbers(p, 2027)).left, left: plain.left + 24 + 2 });
    expect(await numbers(p, 2026)).toEqual({ carried: 0, left: 24 }); // a later year's extra changes nothing before it
    const minus = await as(admin, 'POST', X(p), { year: 2027, days: -0.5, note: 'half day owed' });
    expect(minus.statusCode).toBe(201);
    expect((await numbers(p, 2027)).left).toBe(plain.left + 1.5);
    // The person sees them in their own terms; both are listed, oldest first.
    const mine = (await as(p, 'GET', `${T()}/terms/me`)).json().extra_days as Array<{ days: number; note: string }>;
    expect(mine.map((e) => [e.days, e.note])).toEqual([[2, 'overtime in March'], [-0.5, 'half day owed']]);
    // Taking one back restores the number.
    expect((await as(admin, 'DELETE', `${X(p)}/${add.json().id}`)).statusCode).toBe(204);
    expect((await numbers(p, 2027)).left).toBe(plain.left - 0.5);
    expect((await as(admin, 'DELETE', `${X(p)}/${add.json().id}`)).statusCode).toBe(404);
  });

  it('with carry-over off the extra days stay in their own year', async () => {
    const p = await person('Extra NoCarry');
    await setTerms(admin, p.id, { carry_over: false });
    await as(admin, 'POST', X(p), { year: 2027, days: 3 });
    expect(await numbers(p, 2027)).toEqual({ carried: 0, left: 27 });
    expect(await numbers(p, 2028)).toEqual({ carried: 0, left: 24 });
  });

  it('admin only: a member (own included) and a guest get 403, an outsider 404; nothing changed', async () => {
    const before = await numbers(member, 2027);
    expect((await as(member, 'POST', X(member), { year: 2027, days: 5 })).statusCode).toBe(403);
    expect((await as(member, 'POST', X(admin), { year: 2027, days: 5 })).statusCode).toBe(403);
    expect((await as(guest, 'POST', X(member), { year: 2027, days: 5 })).statusCode).toBe(403);
    expect((await as(outsider, 'POST', `/workspaces/${ws}/time-off/extra-days/${member.id}`, { year: 2027, days: 5 })).statusCode).toBe(404);
    const made = await as(admin, 'POST', X(member), { year: 2027, days: 1 });
    expect((await as(member, 'DELETE', `${X(member)}/${made.json().id}`)).statusCode).toBe(403);
    expect((await as(guest, 'DELETE', `${X(member)}/${made.json().id}`)).statusCode).toBe(403);
    expect((await numbers(member, 2027)).left).toBe(before.left + 1);
    await as(admin, 'DELETE', `${X(member)}/${made.json().id}`);
    // A person who is not on the calendar gets nothing made up.
    expect((await as(admin, 'POST', X(guest), { year: 2027, days: 1 })).statusCode).toBe(404);
    expect((await as(admin, 'POST', X('nobody'), { year: 2027, days: 1 })).statusCode).toBe(404);
  });

  it('refuses what is not an amount: 0, not a multiple of 0.5, past 366, a year out of range, a note over 200 characters', async () => {
    for (const bad of [{ year: 2027, days: 0 }, { year: 2027, days: 0.3 }, { year: 2027, days: 400 }, { year: 1999, days: 1 }, { year: 2027, days: 1, note: 'x'.repeat(201) }, { days: 1 }]) {
      expect((await as(admin, 'POST', X(member), bad)).statusCode, JSON.stringify(bad)).toBe(422);
    }
  });

  it('is audited by the admin with the year, the days and the note; a removal is its own event', async () => {
    const p = await person('Extra Audited');
    const add = await as(admin, 'POST', X(p), { year: 2027, days: 2, note: 'on-call weekend' });
    await as(admin, 'DELETE', `${X(p)}/${add.json().id}`);
    const added = (await auditEvents('time_off.extra_days_added')).filter((e) => e.payload.object.id === p.id);
    expect(added).toHaveLength(1);
    expect(added[0]!.actor_id).toBe(admin.id);
    expect(added[0]!.payload).toMatchObject({ year: 2027, days: 2, note: 'on-call weekend' });
    expect((await auditEvents('time_off.extra_days_removed')).filter((e) => e.payload.object.id === p.id)).toHaveLength(1);
  });

  it('is in the person’s data export, and erasing them deletes the days and blanks the name and the note in the audit lines', async () => {
    const p = await person('Extra Leaver');
    await as(admin, 'POST', X(p), { year: 2027, days: 2, note: 'Leaver worked the launch weekend' });
    const exp = await as(admin, 'GET', `/workspaces/${ws}/members/${await membershipOf(p)}/gdpr/export`);
    expect(exp.json().time_off_extra_days).toEqual([expect.objectContaining({ year: 2027, days: 2, note: 'Leaver worked the launch weekend' })]);
    const res = await as(admin, 'POST', `/workspaces/${ws}/members/${await membershipOf(p)}/gdpr/anonymize`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().removed.time_off_extra_days).toBe(1);
    const left = await db.select().from(timeOffExtraDays).where(eq(timeOffExtraDays.userId, p.id));
    expect(left).toHaveLength(0);
    const events = (await auditEvents('time_off.extra_days_added')).filter((e) => e.payload.object.id === p.id);
    expect(events[0]!.payload.object.name).toBe('(erased)');
    expect(JSON.stringify(await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, ws)))).not.toContain('launch weekend');
  });
});

describe('personal data: the settings and the new kinds are in the export and go on erasure', () => {
  it('the export carries the terms (null when none) and each booking’s half day and leave type', async () => {
    const p = await person('Terms Exported');
    const type = (await as(admin, 'POST', `${T()}/leave-types`, { name: 'Export leave' })).json().id as string;
    const none = await as(admin, 'GET', `/workspaces/${ws}/members/${await membershipOf(p)}/gdpr/export`);
    expect(none.json().time_off_terms).toBeNull();
    await setTerms(admin, p.id, { country: 'UA', allowance_days: 22, added_holidays: [{ date: '2027-02-01', name: 'Day' }], removed_holidays: ['2027-01-01'] });
    await book(p, vac('2027-04-05', '2027-04-05', { half_day: 'pm' }));
    await book(p, { kind: 'custom', leave_type_id: type, start: '2027-04-12', end: '2027-04-13' });
    await book(p, { kind: 'sick', start: '2027-04-19', end: '2027-04-19' });
    const res = await as(admin, 'GET', `/workspaces/${ws}/members/${await membershipOf(p)}/gdpr/export`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.time_off_terms).toMatchObject({ country: 'UA', allowance_days: 22, working_weekdays: null, carry_over: null, added_holidays: [{ date: '2027-02-01', name: 'Day' }], removed_holidays: ['2027-01-01'] });
    const bookings = body.time_off.bookings as Array<{ kind: string; half_day: string | null; leave_type: { id: string; name: string } | null }>;
    expect(bookings.map((b) => b.kind).sort()).toEqual(['custom', 'sick', 'vacation']);
    expect(bookings.find((b) => b.kind === 'vacation')!.half_day).toBe('pm');
    expect(bookings.find((b) => b.kind === 'custom')!.leave_type).toEqual({ id: type, name: 'Export leave' });
    // Never anyone else's terms.
    expect(JSON.stringify(body)).not.toContain('Terms Ukraine');
  });

  it('erasing a member deletes their terms and their bookings of every kind, and blanks their name in the audit events; a teammate keeps theirs', async () => {
    const leaver = await person('Terms Leaver');
    const stays = await person('Terms Stays');
    await setTerms(admin, leaver.id, { allowance_days: 15 });
    await setTerms(admin, stays.id, { allowance_days: 16 });
    await book(leaver, { kind: 'unpaid', start: '2027-10-04', end: '2027-10-08' });
    const rowsOf = async (u: string) => (await db.select().from(timeOffTerms).where(and(eq(timeOffTerms.workspaceId, ws), eq(timeOffTerms.userId, u)))).length;
    expect(await rowsOf(leaver.id)).toBe(1);
    const res = await as(admin, 'POST', `/workspaces/${ws}/members/${await membershipOf(leaver)}/gdpr/anonymize`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().removed.time_off_terms).toBe(1);
    expect(res.json().removed.time_off_bookings).toBe(1);
    expect(await rowsOf(leaver.id)).toBe(0);
    expect(await rowsOf(stays.id)).toBe(1);
    expect((await db.select().from(timeOffBookings).where(eq(timeOffBookings.userId, leaver.id))).length).toBe(0);
    const events = (await auditEvents('time_off.terms_changed')).filter((e) => e.payload.object.id === leaver.id);
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(e.payload.object.name).toBe('(erased)');
    const kept = (await auditEvents('time_off.terms_changed')).filter((e) => e.payload.object.id === stays.id);
    expect(kept[0]!.payload.object.name).toBe('Terms Stays');
    expect(await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, ws)).then((r) => JSON.stringify(r))).not.toContain('Terms Leaver');
  });

  it('a Time off run already in flight when the member is erased cannot leave their name in the history of their Members row (ticket #1450)', async () => {
    const leaver = await person('Inflight Leaver');
    await settle();
    const membersDb = app.get(MembersDbService);
    const row = (await membersDb.resolveMembersForUsers(ws, [leaver.id])).get(leaver.id)!;
    expect(row, 'the Members row is projected before the booking').toBeTruthy();
    const records = app.get(RecordsService);
    const real = records.create.bind(records);
    let reached!: () => void;
    const projectionIsCreating = new Promise<void>((resolve) => (reached = resolve));
    // Hold the projection's create of THIS person's Time off record until the erasure has wiped their Members row, which is the
    // order a run that read the booking before it was deleted produces under load.
    const spy = vi.spyOn(records, 'create').mockImplementation(async (...args: Parameters<typeof records.create>) => {
      if (JSON.stringify(args[2]).includes('Inflight Leaver')) {
        reached();
        for (let i = 0; i < 400; i++) {
          const [r] = await db.select({ title: recordsTable.title }).from(recordsTable).where(eq(recordsTable.id, row.recordId));
          if (r?.title === 'Deleted user') break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      return real(...args);
    });
    try {
      expect((await book(leaver, { kind: 'unpaid', start: '2027-11-01', end: '2027-11-02' })).statusCode).toBe(201);
      await projectionIsCreating;
      const res = await as(admin, 'POST', `/workspaces/${ws}/members/${await membershipOf(leaver)}/gdpr/anonymize`);
      expect(res.statusCode, res.body).toBe(200);
    } finally {
      spy.mockRestore();
    }
    await settle();
    const events = await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, ws));
    expect(JSON.stringify(events)).not.toContain('Inflight Leaver');
  });
});

async function membershipOf(p: Person): Promise<string> {
  const members = (await as(admin, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user_id: string }>;
  return members.find((m) => m.user_id === p.id)!.id;
}
