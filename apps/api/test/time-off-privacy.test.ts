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
 * Ticket #1455 - Time off privacy: a plain member reads no teammate's days_left / carried_over / used / booked / requested. (Ticket #1455
 * also masked a teammate's sick, unpaid, named leave and swap as "away"; ticket #1460 reversed that part: the real kind is shown.)
 * The person themself and an admin read everything as before; an approver reads
 * the requester's days_left INSIDE the request and nowhere else. A guest is 403 and an outsider 404, exactly as before.
 *
 * Fixtures: an admin, Omar (a member with his own deal: 30 days, so his balance reveals it), Mate (a plain member: the viewer who must
 * learn nothing), Dana (a member who is Omar's approver), a guest and an outsider. A test without Mate, the guest and the outsider
 * proves nothing about who is refused. 2027-06-15 is a Tuesday.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let omar: Person;
let mate: Person;
let dana: Person;
let guest: Person;
let outsider: Person;
let ws: string;
let leaveTypeId: string;

const as = (who: { token: string } | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const T = () => `/workspaces/${ws}/time-off`;
const WINDOW = 'year=2027&from=2027-01-01&to=2027-12-31&today=2027-06-15';
type Booking = { id: string; user_id: string; kind: string; start?: string; end?: string; half_day?: string; leave_type_id?: string; pairs?: unknown; status?: string; approver?: unknown };
type Cal = { me: string; people: Array<Record<string, unknown> & { user_id: string }>; bookings: Booking[] };
const read = async (who: Person): Promise<{ cal: Cal; raw: string }> => {
  const res = await as(who, 'GET', `${T()}?${WINDOW}`);
  expect(res.statusCode, res.body).toBe(200);
  return { cal: res.json() as Cal, raw: res.body };
};
const entry = (cal: Cal, who: Person) => cal.people.find((p) => p.user_id === who.id)!;
const person = async (name: string): Promise<Person> => {
  const p = await joinAs(app, admin.token, ws, name, 'member');
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
  return p;
};
const book = async (who: Person, body: object) => {
  const res = await as(who, 'POST', `${T()}/bookings`, body);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as Booking;
};
const BALANCE_KEYS = ['carried_over', 'days_left', 'used', 'booked'];
const sickId: { id: string } = { id: '' };

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  admin = { ...(await signUpUser(app, 'Priv Admin')), id: '' };
  admin.id = (await as(admin, 'GET', '/me')).json().id;
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Privacy WS' })).json().id;
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, admin.id)));
  omar = await person('Priv Omar');
  mate = await person('Priv Mate');
  dana = await person('Priv Dana');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Priv Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = { ...(await signUpUser(app, 'Priv Outsider')), id: '' };
  expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: true })).statusCode).toBe(200);

  // Omar's own deal: 30 days, carry-over off so each year stands alone (his 2027 balance is 30 - 5 = 25). Mate: 24, carry-over off.
  expect((await as(admin, 'PATCH', `${T()}/terms/${omar.id}`, { allowance_days: 30, carry_over: false })).statusCode).toBe(200);
  expect((await as(admin, 'PATCH', `${T()}/terms/${mate.id}`, { carry_over: false })).statusCode).toBe(200);
  leaveTypeId = (await as(admin, 'POST', `${T()}/leave-types`, { name: 'Medical appointment' })).json().id;
  await book(omar, { kind: 'vacation', start: '2027-06-07', end: '2027-06-11' });
  sickId.id = (await book(omar, { kind: 'sick', start: '2027-06-01', end: '2027-06-02' })).id;
  await book(omar, { kind: 'sick', start: '2027-06-03', end: '2027-06-03', half_day: 'am' });
  await book(omar, { kind: 'unpaid', start: '2027-09-06', end: '2027-09-10' });
  await book(omar, { kind: 'custom', start: '2027-10-04', end: '2027-10-05', leave_type_id: leaveTypeId });
  await book(omar, { kind: 'swap', pairs: [{ off: '2027-11-05', work: '2027-11-06' }, { off: '2027-11-12', work: '2027-11-13' }] });
  await book(mate, { kind: 'sick', start: '2027-02-01', end: '2027-02-02' });
  await book(mate, { kind: 'vacation', start: '2027-02-15', end: '2027-02-16' });
}, 300_000);

afterAll(async () => {
  await app.close();
});

describe('balances: the person themself and an admin only', () => {
  it('a plain member reads a teammate\'s entry with NO days_left, carried_over, used or booked: exactly name, image, user_id, holidays', async () => {
    const { cal } = await read(mate);
    expect(Object.keys(entry(cal, omar)).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
    expect(Object.keys(entry(cal, dana)).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
    expect(Object.keys(entry(cal, admin)).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
  });

  it('a member keeps their OWN balance: carried_over, days_left, used and booked', async () => {
    const { cal } = await read(mate);
    expect(Object.keys(entry(cal, mate)).sort()).toEqual(['booked', 'carried_over', 'days_left', 'holidays', 'image', 'name', 'used', 'user_id']);
    expect(entry(cal, mate).days_left).toBe(24 - 2);
  });

  it('an admin reads everyone\'s: every entry keeps all the old numbers', async () => {
    const { cal } = await read(admin);
    for (const who of [omar, mate, dana, admin]) {
      for (const key of BALANCE_KEYS) expect(entry(cal, who), `${who.id} ${key}`).toHaveProperty(key);
    }
    // Omar's deal: 30 a year, carry-over on, 5 vacation days: the number an admin may read and a teammate may not.
    expect(entry(cal, omar).days_left).toBe(30 - 5);
    expect(entry(cal, omar).used).toBe(5);
  });

  it('the raw body of a member holds one balance and it is theirs: no teammate number appears anywhere in it', async () => {
    const { raw, cal } = await read(mate);
    for (const key of BALANCE_KEYS) expect(raw.split(`"${key}"`).length - 1, key).toBe(1);
    expect(raw).not.toContain('"requested"');
    // Omar's entry holds no number at all, and his 25 / 5 are not in the body as anything of his (a user id may contain digits: look at values).
    expect(Object.values(entry(cal, omar)).filter((v) => typeof v === 'number')).toEqual([]);
  });

  it('the days a member is told about are unchanged for the person: a teammate\'s privacy does not touch their own entry', async () => {
    const { cal } = await read(omar);
    expect(entry(cal, omar)).toMatchObject({ days_left: 25, used: 5, booked: 0 });
    expect(Object.keys(entry(cal, mate)).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
  });

  it('a guest is still refused (403) and an outsider still 404', async () => {
    expect((await as(guest, 'GET', `${T()}?${WINDOW}`)).statusCode).toBe(403);
    expect((await as(outsider, 'GET', `${T()}?${WINDOW}`)).statusCode).toBe(404);
    expect((await as(guest, 'GET', `${T()}/requests`)).statusCode).toBe(403);
    expect((await as(outsider, 'GET', `${T()}/requests`)).statusCode).toBe(404);
  });
});

describe('leave kind: a teammate\'s real kind is shown to every member (ticket #1460), the balance is not', () => {
  const of = (b: Booking[], who: Person) => b.filter((x) => x.user_id === who.id);
  const ALL_KINDS = ['custom', 'sick', 'sick', 'swap', 'unpaid', 'vacation'];

  it('a member sees a teammate\'s vacation, sick, unpaid, named leave and swap as what they are; nothing reads "away"', async () => {
    const { cal } = await read(dana);
    expect(of(cal.bookings, omar).map((b) => b.kind).sort()).toEqual(ALL_KINDS);
    expect(JSON.stringify({ people: cal.people, bookings: cal.bookings })).not.toContain('"away"');
    expect(cal.bookings.some((b) => b.kind === 'away')).toBe(false);
  });

  it('what must be KEPT: the booking\'s id, owner, days and half day as the person has them', async () => {
    const { cal } = await read(mate);
    const sick = of(cal.bookings, omar).find((b) => b.id === sickId.id)!;
    expect(sick).toEqual({ id: sickId.id, user_id: omar.id, kind: 'sick', start: '2027-06-01', end: '2027-06-02' });
    const half = of(cal.bookings, omar).find((b) => b.start === '2027-06-03')!;
    expect(half).toMatchObject({ kind: 'sick', half_day: 'am', end: '2027-06-03' });
  });

  it('a teammate\'s named leave carries its leave_type_id, and a swap its working days (pairs), exactly as the person reads them', async () => {
    const { cal } = await read(mate);
    const custom = of(cal.bookings, omar).find((b) => b.kind === 'custom')!;
    expect(custom).toMatchObject({ start: '2027-10-04', end: '2027-10-05', leave_type_id: leaveTypeId });
    const swap = of(cal.bookings, omar).find((b) => b.kind === 'swap')!;
    expect(swap.pairs).toEqual([{ off: '2027-11-05', work: '2027-11-06' }, { off: '2027-11-12', work: '2027-11-13' }]);
    // Whatever a member reads of a teammate's booking, the person reads too: the same objects, id for id.
    const own = (await read(omar)).cal;
    expect(of(cal.bookings, omar)).toEqual(of(own.bookings, omar));
  });

  it('the person themself and an admin read every real kind', async () => {
    expect(of((await read(omar)).cal.bookings, omar).map((b) => b.kind).sort()).toEqual(ALL_KINDS);
    const { cal } = await read(admin);
    expect(of(cal.bookings, omar).map((b) => b.kind).sort()).toEqual(ALL_KINDS);
    expect(of(cal.bookings, mate).map((b) => b.kind).sort()).toEqual(['sick', 'vacation']);
  });

  it('IN THE SAME RESPONSE a teammate\'s sick day is "sick" and their balance is still absent (opening the kind opened nothing else)', async () => {
    const { cal, raw } = await read(mate);
    expect(of(cal.bookings, omar).some((b) => b.kind === 'sick')).toBe(true);
    expect(Object.keys(entry(cal, omar)).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
    expect(Object.values(entry(cal, omar)).filter((v) => typeof v === 'number')).toEqual([]);
    for (const key of BALANCE_KEYS) expect(raw.split(`"${key}"`).length - 1, key).toBe(1); // only Mate's own
    expect(raw).not.toContain('"requested"');
  });

  it('a window that holds only a teammate\'s sick leave shows it as sick', async () => {
    const res = await as(mate, 'GET', `${T()}?year=2027&from=2027-06-01&to=2027-06-02&today=2027-06-15`);
    expect((res.json() as Cal).bookings.map((b) => [b.user_id, b.kind])).toEqual([[omar.id, 'sick']]);
  });
});

describe('with approvals on: a teammate\'s pending request, and the approver', () => {
  let request: Booking;
  beforeAll(async () => {
    expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: true })).statusCode).toBe(200);
    expect((await as(admin, 'PATCH', `${T()}/terms/${omar.id}`, { approver_id: dana.id })).statusCode).toBe(200);
    request = await book(omar, { kind: 'vacation', start: '2027-07-05', end: '2027-07-06', request_note: 'trip' });
    expect(request.status).toBe('pending');
  });

  it('a member sees a teammate\'s pending request as pending, no approver and no note (unchanged), and no `requested` count for them', async () => {
    const { cal, raw } = await read(mate);
    const b = cal.bookings.find((x) => x.id === request.id)!;
    expect(b).toEqual({ id: request.id, user_id: omar.id, kind: 'vacation', start: '2027-07-05', end: '2027-07-06', status: 'pending' });
    expect(Object.keys(entry(cal, omar)).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
    expect(raw).not.toContain('"requested"');
  });

  it('the person and an admin still read `requested`', async () => {
    expect(entry((await read(omar)).cal, omar).requested).toBe(2);
    expect(entry((await read(admin)).cal, omar).requested).toBe(2);
  });

  it('the APPROVER reads the requester\'s days_left inside the request: the number the person has left, before this request', async () => {
    const res = await as(dana, 'GET', `${T()}/requests`);
    expect(res.statusCode, res.body).toBe(200);
    const waiting = (res.json() as { waiting_for_me: Array<{ id: string; as: string; days_left?: number }> }).waiting_for_me;
    expect(waiting.map((w) => [w.id, w.as, w.days_left])).toEqual([[request.id, 'approver', 25]]);
  });

  it('an admin reads it inside the request too; the person\'s own `mine` list carries none', async () => {
    const adminSees = (await as(admin, 'GET', `${T()}/requests`)).json() as { waiting_for_me: Array<{ id: string; days_left?: number }>; mine: unknown[] };
    expect(adminSees.waiting_for_me.find((w) => w.id === request.id)!.days_left).toBe(25);
    const own = (await as(omar, 'GET', `${T()}/requests`)).json() as { mine: Array<Record<string, unknown>>; waiting_for_me: unknown[] };
    expect(own.mine).toHaveLength(1);
    expect(own.mine[0]).not.toHaveProperty('days_left');
    expect(own.waiting_for_me).toEqual([]);
  });

  it('the approver reads it NOWHERE else: on the calendar, Omar\'s entry has no balance for Dana, and a member who decides nothing sees no request at all', async () => {
    const { cal } = await read(dana);
    expect(Object.keys(entry(cal, omar)).sort()).toEqual(['holidays', 'image', 'name', 'user_id']);
    const matesRequests = (await as(mate, 'GET', `${T()}/requests`)).json() as { mine: unknown[]; waiting_for_me: unknown[] };
    expect(matesRequests.waiting_for_me).toEqual([]);
    expect(JSON.stringify(matesRequests)).not.toContain('days_left');
  });

  it('the number is the one of the year the request starts in: a request in 2028 is counted against 2028', async () => {
    const next = await book(omar, { kind: 'vacation', start: '2028-02-07', end: '2028-02-08' });
    const waiting = ((await as(dana, 'GET', `${T()}/requests`)).json() as { waiting_for_me: Array<{ id: string; days_left?: number }> }).waiting_for_me;
    // Carry-over is off, so 2028 stands alone: his 30 days, nothing used in it (this request is pending, not used). 2027's was 25.
    expect(waiting.find((w) => w.id === next.id)!.days_left).toBe(30);
    expect(waiting.find((w) => w.id === request.id)!.days_left).toBe(25);
  });

  it('a guest and an outsider are refused the requests as before', async () => {
    expect((await as(guest, 'GET', `${T()}/requests`)).statusCode).toBe(403);
    expect((await as(outsider, 'GET', `${T()}/requests`)).statusCode).toBe(404);
  });
});
