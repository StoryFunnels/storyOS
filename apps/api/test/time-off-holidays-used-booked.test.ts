import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { memberships } from '../src/db/schema';

/**
 * Ticket #1452: the calendar tells a member each teammate's public holidays (dates and names, nothing else), and splits a balance into
 * `used` (behind today) and `booked` (today on). Called as its users call it: an admin sets terms, people mark days, everyone reads
 * `GET /time-off`. A plain MEMBER fixture and an ADMIN fixture both read it, plus a guest and an outsider for who is refused.
 *
 * 2027-06-15 is a Tuesday. Omar (carry-over off, no country): vacations Jun 7-11 (5 working days), Jun 15 half day (0.5), Jul 5-9 (5).
 * With today = 2027-06-15: used 5, booked 5.5, days_left 24 - 10.5 = 13.5.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let omar: Person;
let dana: Person;
let mate: Person;
let guest: Person;
let outsider: Person;
let ws: string;

const as = (who: { token: string } | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const T = () => `/workspaces/${ws}/time-off`;
const WINDOW = 'year=2027&from=2027-01-01&to=2027-12-31';
type CalPerson = { user_id: string; days_left: number; carried_over: number; holidays: Array<{ date: string; name: string }>; used?: number; booked?: number };
const read = async (who: Person, q = `${WINDOW}&today=2027-06-15`) => {
  const res = await as(who, 'GET', `${T()}?${q}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { people: CalPerson[] };
};
const of = (cal: { people: CalPerson[] }, who: Person) => cal.people.find((p) => p.user_id === who.id)!;
const person = async (name: string): Promise<Person> => {
  const p = await joinAs(app, admin.token, ws, name, 'member');
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
  return p;
};
const book = async (who: Person, body: object) => expect((await as(who, 'POST', `${T()}/bookings`, body)).statusCode).toBe(201);

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  admin = { ...(await signUpUser(app, 'Hub Admin')), id: '' };
  admin.id = (await as(admin, 'GET', '/me')).json().id;
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Hub WS' })).json().id;
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, admin.id)));
  omar = await person('Hub Omar');
  dana = await person('Hub Dana');
  mate = await person('Hub Mate');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Hub Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = { ...(await signUpUser(app, 'Hub Outsider')), id: '' };
  expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: true })).statusCode).toBe(200);

  // Omar: carry-over off so the year stands alone.
  expect((await as(admin, 'PATCH', `${T()}/terms/${omar.id}`, { carry_over: false })).statusCode).toBe(200);
  await book(omar, { kind: 'vacation', start: '2027-06-07', end: '2027-06-11' });
  await book(omar, { kind: 'vacation', start: '2027-06-15', end: '2027-06-15', half_day: 'pm' });
  await book(omar, { kind: 'vacation', start: '2027-07-05', end: '2027-07-09' });
  // Sick and unpaid leave count in neither.
  await book(omar, { kind: 'sick', start: '2027-06-01', end: '2027-06-04' });
  await book(omar, { kind: 'unpaid', start: '2027-09-06', end: '2027-09-10' });

  // Dana: Ukraine (2027-08-24 is a holiday inside her Aug 23-27 week), one more day added by the admin with a name, one removed.
  expect(
    (await as(admin, 'PATCH', `${T()}/terms/${dana.id}`, { country: 'UA', carry_over: false, allowance_days: 20, added_holidays: [{ date: '2027-08-25', name: 'Dana wedding' }], removed_holidays: ['2027-01-01'] })).statusCode,
  ).toBe(200);
  await book(dana, { kind: 'vacation', start: '2027-08-23', end: '2027-08-27' });
});

afterAll(async () => {
  await app.close();
});

describe('used and booked: a balance split at today', () => {
  it('the worked example: used 5, booked 5.5, and what days_left lost is exactly used + booked', async () => {
    const p = of(await read(admin), omar);
    expect(p.used).toBe(5);
    expect(p.booked).toBe(5.5);
    expect(p.days_left).toBe(24 - 10.5);
    expect(p.used! + p.booked!).toBe(24 - p.days_left);
  });

  it('today is a day booked, yesterday a day used: moving today one day on moves the half day from booked to used', async () => {
    const p = of(await read(admin, `${WINDOW}&today=2027-06-16`), omar);
    expect(p.used).toBe(5.5);
    expect(p.booked).toBe(5);
    const early = of(await read(admin, `${WINDOW}&today=2027-01-01`), omar);
    expect([early.used, early.booked]).toEqual([0, 10.5]);
    const late = of(await read(admin, `${WINDOW}&today=2028-01-01`), omar);
    expect([late.used, late.booked]).toEqual([10.5, 0]);
  });

  it('without `today` the server uses its own day, and the two parts still add up to the same total', async () => {
    const p = of(await read(admin, WINDOW), omar);
    expect(p.used! + p.booked!).toBe(10.5);
  });

  it('a holiday inside a vacation counts in neither part, and the person\'s own allowance is not touched by the split', async () => {
    const p = of(await read(admin), dana);
    // Aug 23-27 is five weekdays; 24 Aug (UA preset) and 25 Aug (added) are holidays of hers: 3 days, all ahead.
    expect([p.used, p.booked]).toEqual([0, 3]);
    expect(p.days_left).toBe(20 - 3);
  });

  it('a year with nothing in it is 0 and 0, not absent', async () => {
    const p = of(await read(admin, 'year=2026&from=2026-01-01&to=2026-12-31&today=2026-06-01'), omar);
    expect([p.used, p.booked]).toEqual([0, 0]);
  });

  it('the old fields keep their meaning (days_left is the year\'s allowance minus every marked working day, planned ones included)', async () => {
    const p = of(await read(admin), omar);
    expect(p.carried_over).toBe(0);
    expect(p.days_left).toBe(13.5);
  });
});

describe('who reads used and booked', () => {
  it('a member reads their OWN; an admin reads everyone\'s; a member does not get a teammate\'s', async () => {
    const mine = of(await read(omar), omar);
    expect([mine.used, mine.booked]).toEqual([5, 5.5]);
    const mateView = await read(mate);
    for (const who of [omar, dana, admin]) {
      const p = of(mateView, who);
      expect('used' in p, `a member must not read ${who.id}'s used`).toBe(false);
      expect('booked' in p).toBe(false);
    }
    const own = of(mateView, mate);
    expect([own.used, own.booked]).toEqual([0, 0]);
    const adminView = await read(admin);
    for (const who of [omar, dana, mate]) expect(typeof of(adminView, who).used).toBe('number');
  });

  it('a guest is refused and an outsider finds nothing', async () => {
    expect((await as(guest, 'GET', `${T()}?${WINDOW}`)).statusCode).toBe(403);
    expect((await as(outsider, 'GET', `${T()}?${WINDOW}`)).statusCode).toBe(404);
  });
});

describe('holidays: a teammate\'s days, dates and names only', () => {
  it('a plain member reads Dana\'s holidays from her resolved terms: preset, plus the day added, minus the day removed', async () => {
    const days = of(await read(mate), dana).holidays;
    expect(days.find((h) => h.date === '2027-08-24')).toEqual({ date: '2027-08-24', name: 'Independence Day' });
    // An admin-ADDED day reads "Day off" to a teammate; the preset day keeps its public name.
    expect(days.find((h) => h.date === '2027-08-25')).toEqual({ date: '2027-08-25', name: 'Day off' });
    expect(days.find((h) => h.date === '2027-01-01')).toBeUndefined();
    expect(days.map((h) => h.date)).toEqual([...days.map((h) => h.date)].sort());
    // Omar has no country: no holidays, and the field is still there.
    expect(of(await read(mate), omar).holidays).toEqual([]);
  });

  it('only the window asked for', async () => {
    const aug = of(await read(mate, 'year=2027&from=2027-08-01&to=2027-08-31&today=2027-06-15'), dana).holidays;
    expect(aug.map((h) => h.date)).toEqual(['2027-08-24', '2027-08-25']);
  });

  it('the person themself and an admin read the real name of an added day; every date is the same for everyone', async () => {
    const mine = of(await read(dana), dana).holidays;
    const adminSees = of(await read(admin), dana).holidays;
    const matesSees = of(await read(mate), dana).holidays;
    expect(mine).toEqual(adminSees);
    expect(mine.find((h) => h.date === '2027-08-25')?.name).toBe('Dana wedding');
    expect(mine.map((h) => h.date)).toEqual(matesSees.map((h) => h.date));
    expect(mine.find((h) => h.date === '2027-08-24')?.name).toBe('Independence Day');
  });

  it('the real name of an added day is nowhere in a teammate\'s raw response, and is in the person\'s own', async () => {
    const q = `${WINDOW}&today=2027-06-15`;
    expect((await as(mate, 'GET', `${T()}?${q}`)).body).not.toContain('Dana wedding');
    expect((await as(omar, 'GET', `${T()}?${q}`)).body).not.toContain('Dana wedding');
    expect((await as(dana, 'GET', `${T()}?${q}`)).body).toContain('Dana wedding');
    expect((await as(admin, 'GET', `${T()}?${q}`)).body).toContain('Dana wedding');
  });

  it('NOTHING else about the terms leaves with them: a member\'s view of a teammate has exactly name, image, user_id and holidays (no balance since ticket #1455)', async () => {
    const res = await as(mate, 'GET', `${T()}?${WINDOW}&today=2027-06-15`);
    const body = res.json() as { people: Array<Record<string, unknown>> };
    const danaView = body.people.find((p) => p.user_id === dana.id)!;
    expect(Object.keys(danaView).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
    for (const h of danaView.holidays as Array<Record<string, unknown>>) expect(Object.keys(h).sort()).toEqual(['date', 'name']);
    // The caller's OWN `approver_name` (ticket #1436) sits beside `people`; what must not leak is a teammate's, so scan the people.
    const raw = JSON.stringify(body.people);
    for (const word of ['allowance', 'working_weekdays', 'country', 'approver', 'source', 'removed_holidays', 'added_holidays', 'preset_years', 'extra_days']) {
      expect(raw, `"${word}" must not appear in a member's calendar`).not.toContain(word);
    }
  });

  it('the terms routes stay admin and self only: a member still cannot read a teammate\'s terms', async () => {
    expect((await as(mate, 'GET', `${T()}/terms/${dana.id}`)).statusCode).toBe(403);
    expect((await as(mate, 'GET', `${T()}/terms`)).statusCode).toBe(403);
    expect((await as(dana, 'GET', `${T()}/terms/me`)).statusCode).toBe(200);
  });

  it('the workspace default country reaches a person who set none', async () => {
    expect((await as(admin, 'PATCH', `${T()}/workspace-terms`, { country: 'PH' })).statusCode).toBe(200);
    try {
      const ph = of(await read(mate), mate).holidays;
      expect(ph.length).toBeGreaterThan(0);
      expect(of(await read(mate), dana).holidays.find((h) => h.date === '2027-08-24')?.name).toBe('Independence Day');
    } finally {
      expect((await as(admin, 'DELETE', `${T()}/workspace-terms`)).statusCode).toBe(204);
    }
  });
});

describe('with approvals on (ticket #1436): only APPROVED days are used or booked, the same days days_left lost', () => {
  it('a pending request counts in neither, a declined one in neither, an approved one in booked; used + booked still = what days_left lost', async () => {
    const pia = await person('Hub Pia');
    expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: true })).statusCode).toBe(200);
    try {
      expect((await as(admin, 'PATCH', `${T()}/terms/${pia.id}`, { approver_id: admin.id, carry_over: false })).statusCode).toBe(200);
      const ask = async (start: string, end: string) => {
        const res = await as(pia, 'POST', `${T()}/bookings`, { kind: 'vacation', start, end });
        expect(res.statusCode, res.body).toBe(201);
        expect(res.json().status).toBe('pending');
        return res.json().id as string;
      };
      const pending = await ask('2027-03-01', '2027-03-05');
      const toDecline = await ask('2027-04-05', '2027-04-09');
      const toApprove = await ask('2027-10-04', '2027-10-08');
      const now = async () => of(await read(admin), pia);
      // Nothing is approved yet: neither part, and days_left has lost nothing.
      let p = await now();
      expect([p.used, p.booked, p.days_left]).toEqual([0, 0, 24]);
      expect((await as(admin, 'POST', `${T()}/requests/${toDecline}/decline`, { note: 'no' })).statusCode).toBe(200);
      expect((await as(admin, 'POST', `${T()}/requests/${toApprove}/approve`, {})).statusCode).toBe(200);
      p = await now();
      expect([p.used, p.booked, p.days_left]).toEqual([0, 5, 19]);
      // The pending one is still pending, and approving it moves 5 more days into used (it is behind 2027-06-15).
      expect((await as(admin, 'POST', `${T()}/requests/${pending}/approve`, {})).statusCode).toBe(200);
      p = await now();
      expect([p.used, p.booked, p.days_left]).toEqual([5, 5, 14]);
      expect(p.used! + p.booked!).toBe(24 - p.days_left);
    } finally {
      expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: false })).statusCode).toBe(200);
    }
  });
});
