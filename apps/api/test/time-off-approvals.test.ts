import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { activityEvents, memberships, notifications, timeOffBookings, timeOffTerms, views as viewsTable } from '../src/db/schema';
import { EmailService } from '../src/mail/email.service';
import { TimeOffProjectionSubscriber } from '../src/time-off/time-off-projection.subscriber';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import { TimeOffReminderService } from '../src/time-off/time-off-reminder.service';

/**
 * Time off approvals (ticket #1436). "Bookings need approval" is a workspace switch, OFF by default; the approver is per person, set by
 * an admin in that person's terms. Called the way people call it: the admin PATCHes the workspace and `/time-off/terms/:user`, people
 * mark days through `/time-off/bookings`, the approver answers through `/time-off/requests/:booking/(approve|decline)`.
 *
 * Fixtures: an admin, the approver (a member), the person asking (Omar), a second member who is nobody's approver, a guest and an
 * outsider from another workspace. A test without the guest, the outsider and the "other member" proves nothing about who is refused.
 *
 * The dates (2027): Mon 4 Jan, Wed 13 Jan, Fri 15 Jan, Mon 18 Jan, Mon 1 Feb. Each test uses its own days so none depends on another.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let approver: Person;
let omar: Person;
let other: Person;
let guest: Person;
let outsider: Person;
let ws: string;
let elsewhere: string;
const mail: Array<{ to: string; subject: string; text?: string }> = [];

const as = (who: { token: string } | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const T = () => `/workspaces/${ws}/time-off`;
const book = (who: Person, body: unknown) => as(who, 'POST', `${T()}/bookings`, body);
const change = (who: Person, id: string, body: unknown) => as(who, 'PUT', `${T()}/bookings/${id}`, body);
const vac = (start: string, end: string, extra: object = {}) => ({ kind: 'vacation', start, end, ...extra });
const setTerms = (who: Person, userId: string, body: unknown) => as(who, 'PATCH', `${T()}/terms/${userId}`, body);
const approve = (who: { token: string } | null, id: string, note?: string) => as(who, 'POST', `${T()}/requests/${id}/approve`, note ? { note } : {});
const decline = (who: { token: string } | null, id: string, note?: string) => as(who, 'POST', `${T()}/requests/${id}/decline`, note ? { note } : {});
const settings = (body: unknown) => as(admin, 'PATCH', `/workspaces/${ws}`, body);
const person = async (name: string): Promise<Person> => {
  const p = await joinAs(app, admin.token, ws, name, 'member');
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
  return p;
};
const calendar = async (who: Person, year = 2027) => {
  const res = await as(who, 'GET', `${T()}?year=${year}&from=${year}-01-01&to=${year}-12-31`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as {
    people: Array<{ user_id: string; days_left: number; carried_over: number; requested?: number }>;
    bookings: Array<{ id: string; user_id: string; status?: string; approver?: { user_id: string; name: string } | null }>;
  };
};
const left = async (who: Person) => (await calendar(admin)).people.find((p) => p.user_id === who.id)!;
const inbox = async (who: Person, type: string) => {
  const res = await as(who, 'GET', `/workspaces/${ws}/notifications?type=${type}`);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().data ?? res.json()) as Array<{ type: string; ref_id?: string; snippet?: string; count?: number }>;
};
const requests = async (who: Person) => {
  const res = await as(who, 'GET', `${T()}/requests`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { mine: Array<Record<string, unknown>>; waiting_for_me: Array<Record<string, unknown> & { as: string }> };
};
const rowOf = async (id: string) => (await db.select().from(timeOffBookings).where(eq(timeOffBookings.id, id)))[0]!;
const events = async (type: string) => {
  const res = await as(admin, 'GET', `/workspaces/${ws}/audit-log?type=${type}&limit=100`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as Array<{ type: string; actor_id?: string; payload: Record<string, unknown> & { object: { id: string; name: string } } }>;
};
const settle = async () => {
  await app.get(TimeOffProjectionSubscriber).settle(ws);
  await app.get(MembersProjectionSubscriber).settle(ws);
};
const membershipOf = async (p: Person) => (await db.select().from(memberships).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id))))[0]!.id;

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  app.get(EmailService).driver = { name: 'capture', send: async (m) => void mail.push(m as never) };
  admin = { ...(await signUpUser(app, 'Appr Admin')), id: '' };
  admin.id = (await as(admin, 'GET', '/me')).json().id;
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Approvals WS' })).json().id;
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, admin.id)));
  approver = await person('Dana Approver');
  omar = await person('Omar Asker');
  other = await person('Other Member');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Appr Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = { ...(await signUpUser(app, 'Appr Outsider')), id: '' };
  outsider.id = (await as(outsider, 'GET', '/me')).json().id;
  elsewhere = (await as(outsider, 'POST', '/workspaces', { name: 'Elsewhere' })).json().id;
  expect((await settings({ time_off: true })).statusCode).toBe(200);
  await settle();
}, 300_000);

afterAll(async () => {
  await app.close();
});

describe('off by default: exactly the behaviour of before', () => {
  it('with an approver set but the switch off, a booking is approved at once and shows nothing new', async () => {
    expect((await setTerms(admin, omar.id, { approver_id: approver.id })).statusCode).toBe(200);
    const res = await book(omar, vac('2027-01-04', '2027-01-05'));
    expect(res.statusCode, res.body).toBe(201);
    expect(Object.keys(res.json()).sort()).toEqual(['end', 'id', 'kind', 'start', 'user_id']);
    const cal = await calendar(admin);
    expect(Object.keys(cal.people.find((p) => p.user_id === omar.id)!).sort()).toEqual(['booked', 'carried_over', 'days_left', 'holidays', 'image', 'name', 'used', 'user_id']);
    expect(cal.bookings.find((b) => b.id === res.json().id)).not.toHaveProperty('status');
    const own = (await calendar(omar)) as unknown as { requires_approval: Record<string, boolean>; approver_name: string | null };
    expect(own.requires_approval, 'switch off: nothing needs approval, whoever has an approver').toEqual({ vacation: false, sick: false, unpaid: false, custom: false, swap: false });
    expect(own.approver_name).toBeNull();
    expect((await requests(omar)).mine).toEqual([]);
    expect(await inbox(approver, 'time_off_requested')).toEqual([]);
    expect(await as(omar, 'DELETE', `${T()}/bookings/${res.json().id}`).then((r) => r.statusCode)).toBe(204);
  });
});

describe('the calendar says whether the caller is an approver for anyone (ticket #1583)', () => {
  const flag = async (who: Person) => ((await calendar(who)) as unknown as { approves_for_anyone: boolean }).approves_for_anyone;

  it('true for the named approver, false for everyone else, whatever the approvals switch says', async () => {
    expect((await setTerms(admin, omar.id, { approver_id: approver.id })).statusCode).toBe(200);
    expect(await flag(approver)).toBe(true);
    for (const who of [omar, other, admin]) expect(await flag(who), who.email).toBe(false);
  });

  it('about the caller only: it is a bare yes/no, with nobody named', async () => {
    const cal = (await calendar(approver)) as unknown as Record<string, unknown>;
    expect(typeof cal.approves_for_anyone).toBe('boolean');
    expect(JSON.stringify(cal)).not.toContain(omar.id + '","approver');
    expect(Object.keys(cal).filter((k) => /approv/.test(k)).sort()).toEqual(['approver_name', 'approves_for_anyone', 'requires_approval']);
  });

  it('false again once nobody has them as approver', async () => {
    expect((await setTerms(admin, omar.id, { approver_id: null })).statusCode).toBe(200);
    expect(await flag(approver)).toBe(false);
    expect((await setTerms(admin, omar.id, { approver_id: approver.id })).statusCode).toBe(200);
    expect(await flag(approver)).toBe(true);
  });
});

describe('who may switch it on and set approvers', () => {
  it('only an admin switches "Bookings need approval"; a member 403, a guest 403, an outsider 404', async () => {
    for (const who of [approver, other, guest]) expect((await as(who, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: true })).statusCode).toBe(403);
    expect((await as(outsider, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: true })).statusCode).toBe(404);
    expect((await settings({ time_off_approvals: 'yes' })).statusCode).toBe(422);
  });

  it('only an admin sets an approver, and it must be a member of the workspace who is not the person', async () => {
    expect((await setTerms(omar, omar.id, { approver_id: omar.id })).statusCode).toBe(403);
    expect((await setTerms(approver, omar.id, { approver_id: approver.id })).statusCode).toBe(403);
    const self = await setTerms(admin, omar.id, { approver_id: omar.id });
    expect(self.statusCode).toBe(422);
    expect(self.json().error.code).toBe('time_off_approver_invalid');
    expect((await setTerms(admin, omar.id, { approver_id: guest.id })).statusCode).toBe(422);
    expect((await setTerms(admin, omar.id, { approver_id: outsider.id })).statusCode).toBe(422);
    expect((await setTerms(admin, omar.id, { approver_id: 'nobody' })).statusCode).toBe(422);
    const ok = await setTerms(admin, omar.id, { approver_id: approver.id });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().terms.approver_id).toBe(approver.id);
    // an approver is per person: never a workspace default
    const wide = await as(admin, 'PATCH', `${T()}/workspace-terms`, { approver_id: approver.id });
    expect(wide.statusCode).toBe(422);
    expect(wide.json().error.code).toBe('time_off_approver_per_person');
  });
});

describe('with approvals on', () => {
  beforeAll(async () => {
    expect((await settings({ time_off_approvals: true })).statusCode).toBe(200);
    expect((await setTerms(admin, omar.id, { approver_id: approver.id })).statusCode).toBe(200);
  });

  it('a person with an approver asks: the booking is pending, counted as requested not used, and shows who it waits for', async () => {
    const before = await left(omar);
    const res = await book(omar, vac('2027-01-13', '2027-01-15'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ status: 'pending', approver: { user_id: approver.id, name: 'Dana Approver' } });
    const after = await left(omar);
    expect(after.days_left, 'a pending request is not used').toBe(before.days_left);
    expect(after.requested).toBe(3);
    const row = await rowOf(res.json().id);
    expect(row).toMatchObject({ status: 'pending', approverId: approver.id });
    expect(row.requestedAt).not.toBeNull();
    expect((await calendar(other)).bookings.find((b) => b.id === res.json().id)).toMatchObject({ status: 'pending' });
  });

  it('a person with no approver is approved at once', async () => {
    const res = await book(other, vac('2027-01-13', '2027-01-13'));
    expect(res.statusCode).toBe(201);
    expect(res.json()).not.toHaveProperty('status');
    expect((await left(other)).requested).toBeUndefined();
  });

  it('the approver gets an Inbox notification AND an email for the request; nobody else does', async () => {
    const mailBefore = mail.length;
    const res = await book(omar, vac('2027-01-18', '2027-01-18'));
    const asked = (await inbox(approver, 'time_off_requested')).filter((n) => n.ref_id === res.json().id);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.snippet).toContain('Omar Asker');
    const sent = mail.slice(mailBefore).filter((m) => m.to === approver.email);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toContain('Omar Asker');
    expect(mail.slice(mailBefore).filter((m) => m.to !== approver.email)).toEqual([]);
    expect((await inbox(other, 'time_off_requested')).filter((n) => n.ref_id === res.json().id)).toEqual([]);
    expect((await inbox(omar, 'time_off_requested')).filter((n) => n.ref_id === res.json().id)).toEqual([]);
    await as(omar, 'DELETE', `${T()}/bookings/${res.json().id}`);
  });

  describe('who may decide', () => {
    let id: string;
    beforeAll(async () => {
      id = (await book(omar, vac('2027-02-01', '2027-02-02'))).json().id;
    });

    it('not the person (403), not another member (403), not a guest (403), not an outsider (404), not a stranger (401)', async () => {
      for (const act of [approve, decline]) {
        const own = await act(omar, id);
        expect(own.statusCode).toBe(403);
        expect(own.json().error.code).toBe('time_off_own_request');
        expect((await act(other, id)).statusCode).toBe(403);
        expect((await act(guest, id)).statusCode).toBe(403);
        expect((await act(outsider, id)).statusCode).toBe(404);
        expect((await act(null, id)).statusCode).toBe(401);
      }
      expect((await rowOf(id)).status).toBe('pending');
    });

    it('nobody decides their own days: an admin with an approver, asking, is refused too', async () => {
      expect((await setTerms(admin, admin.id, { approver_id: approver.id })).statusCode).toBe(200);
      const mine = (await book(admin, vac('2027-03-01', '2027-03-01'))).json();
      expect(mine.status).toBe('pending');
      const refused = await approve(admin, mine.id);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('time_off_own_request');
      expect((await approve(approver, mine.id)).statusCode).toBe(200);
      await setTerms(admin, admin.id, { approver_id: null });
    });

    it('an unknown booking is 404; one from another workspace is 404 too', async () => {
      expect((await approve(approver, '00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
      expect((await as(outsider, 'POST', `/workspaces/${elsewhere}/time-off/requests/${id}/approve`, {})).statusCode).toBe(404);
    });

    it('the queue: the approver and an admin see it under waiting_for_me, the person under mine, another member nothing', async () => {
      const asApprover = (await requests(approver)).waiting_for_me.find((r) => r['id'] === id)!;
      expect(asApprover).toMatchObject({ as: 'approver', user_id: omar.id, name: 'Omar Asker', status: 'pending', kind: 'vacation', start: '2027-02-01', end: '2027-02-02' });
      expect((await requests(admin)).waiting_for_me.find((r) => r['id'] === id)).toMatchObject({ as: 'admin' });
      expect((await requests(omar)).mine.find((r) => r['id'] === id)).toMatchObject({ status: 'pending' });
      expect((await requests(omar)).waiting_for_me.find((r) => r['id'] === id)).toBeUndefined();
      const none = await requests(other);
      expect(none.waiting_for_me.find((r) => r['id'] === id)).toBeUndefined();
      expect(none.mine.find((r) => r['id'] === id)).toBeUndefined();
      expect((await as(guest, 'GET', `${T()}/requests`)).statusCode).toBe(403);
      expect((await as(outsider, 'GET', `${T()}/requests`)).statusCode).toBe(404);
    });

    it('an admin can approve anyone, the approver can; the days then count, the person is told once, and it is audited', async () => {
      const before = await left(omar);
      const mailBefore = mail.length;
      const res = await approve(approver, id, 'Enjoy the break');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ id, status: 'approved', note: 'Enjoy the break', decided_by: { user_id: approver.id, name: 'Dana Approver' } });
      const after = await left(omar);
      expect(after.days_left).toBe(before.days_left - 2);
      expect(after.requested ?? 0).toBe((before.requested ?? 0) - 2);
      const told = (await inbox(omar, 'time_off_decided')).filter((n) => n.ref_id === id);
      expect(told).toHaveLength(1);
      expect(mail.slice(mailBefore).filter((m) => m.to === omar.email)).toHaveLength(1);
      const audited = (await events('time_off.request_approved')).filter((e) => e.payload.object.id === omar.id);
      expect(audited).toHaveLength(1);
      expect(audited[0]!.actor_id).toBe(approver.id);
      expect(audited[0]!.payload).toMatchObject({ note: 'Enjoy the break' });
      expect(JSON.stringify(audited[0]!.payload), 'no day is ever in an audit payload').not.toContain('2027-02');
      // already decided: a second answer is a conflict, from anyone
      for (const who of [approver, admin]) {
        const again = await decline(who, id);
        expect(again.statusCode).toBe(409);
        expect(again.json().error.code).toBe('time_off_not_pending');
      }
      expect((await rowOf(id)).status).toBe('approved');
    });

    it('an admin who is not the approver can decline; the note is optional and over-long notes are refused', async () => {
      const mine = (await book(omar, vac('2027-02-08', '2027-02-08'))).json().id as string;
      expect((await as(admin, 'POST', `${T()}/requests/${mine}/decline`, { note: 'x'.repeat(501) })).statusCode).toBe(422);
      const res = await decline(admin, mine);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ status: 'declined', note: null, decided_by: { user_id: admin.id } });
    });
  });

  describe('declined', () => {
    it('leaves the calendar and holds no day, and its owner reads the approver’s note on their requests', async () => {
      const id = (await book(omar, vac('2027-04-05', '2027-04-07'))).json().id as string;
      const before = await left(omar);
      expect((await decline(approver, id, 'Release week, please move it')).statusCode).toBe(200);
      expect((await calendar(admin)).bookings.find((b) => b.id === id)).toBeUndefined();
      expect(await left(omar)).toMatchObject({ days_left: before.days_left });
      expect((await left(omar)).requested ?? 0).toBe((before.requested ?? 0) - 3);
      expect((await requests(omar)).mine.find((r) => r['id'] === id)).toMatchObject({ status: 'declined', note: 'Release week, please move it', decided_by: { name: 'Dana Approver' } });
      expect((await requests(other)).mine.find((r) => r['id'] === id)).toBeUndefined();
      expect((await requests(approver)).waiting_for_me.find((r) => r['id'] === id)).toBeUndefined();
      // its days are free again
      const again = await book(omar, vac('2027-04-05', '2027-04-05'));
      expect(again.statusCode, again.body).toBe(201);
      await as(omar, 'DELETE', `${T()}/bookings/${again.json().id}`);
      const told = (await inbox(omar, 'time_off_decided')).find((n) => n.ref_id === id)!;
      expect(told.snippet).toContain('declined');
      expect(told.snippet).toContain('Release week');
      expect((await events('time_off.request_declined')).filter((e) => e.payload.object.id === omar.id).some((e) => e.payload['note'] === 'Release week, please move it')).toBe(true);
    });

    it('asking again by changing the dates of a declined booking makes it a new pending request', async () => {
      const id = (await book(omar, vac('2027-04-12', '2027-04-12'))).json().id as string;
      await decline(approver, id, 'no');
      const res = await change(omar, id, vac('2027-04-13', '2027-04-13'));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ status: 'pending' });
      const row = await rowOf(id);
      expect(row).toMatchObject({ status: 'pending', decidedBy: null, decisionNote: null });
      await as(omar, 'DELETE', `${T()}/bookings/${id}`);
    });
  });

  describe('changing and cancelling', () => {
    it('changing the dates of an approved booking makes it pending again; saving the same days changes nothing', async () => {
      const id = (await book(omar, vac('2027-05-03', '2027-05-04'))).json().id as string;
      await approve(approver, id);
      const same = await change(omar, id, vac('2027-05-03', '2027-05-04'));
      expect(same.statusCode).toBe(200);
      expect(same.json()).not.toHaveProperty('status');
      const used = (await left(omar)).days_left;
      const moved = await change(omar, id, vac('2027-05-03', '2027-05-05'));
      expect(moved.json()).toMatchObject({ status: 'pending', approver: { user_id: approver.id } });
      const after = await left(omar);
      expect(after.days_left, 'pending again: the days stop counting as used').toBe(used + 2);
      expect(after.requested).toBeGreaterThanOrEqual(3);
      expect((await inbox(approver, 'time_off_requested')).filter((n) => n.ref_id === id).reduce((n, r) => n + (r.count ?? 1), 0), 'asked again').toBeGreaterThanOrEqual(2);
      await as(omar, 'DELETE', `${T()}/bookings/${id}`);
    });

    it('changing a request still waiting does not ask twice', async () => {
      const id = (await book(omar, vac('2027-05-10', '2027-05-10'))).json().id as string;
      const asked = async () => (await inbox(approver, 'time_off_requested')).filter((n) => n.ref_id === id).reduce((n, r) => n + (r.count ?? 1), 0);
      expect(await asked()).toBe(1);
      expect((await change(omar, id, vac('2027-05-10', '2027-05-11'))).json().status).toBe('pending');
      expect(await asked()).toBe(1);
      await as(omar, 'DELETE', `${T()}/bookings/${id}`);
    });

    it('cancelling never needs approval, whatever the status; and only its owner can', async () => {
      const waiting = (await book(omar, vac('2027-05-17', '2027-05-17'))).json().id as string;
      const done = (await book(omar, vac('2027-05-18', '2027-05-18'))).json().id as string;
      await approve(approver, done);
      for (const id of [waiting, done]) {
        expect((await as(other, 'DELETE', `${T()}/bookings/${id}`)).statusCode).toBe(404);
        expect((await as(approver, 'DELETE', `${T()}/bookings/${id}`)).statusCode).toBe(404);
      }
      expect((await as(omar, 'DELETE', `${T()}/bookings/${waiting}`)).statusCode).toBe(204);
      expect((await as(omar, 'DELETE', `${T()}/bookings/${done}`)).statusCode).toBe(204);
      expect((await requests(approver)).waiting_for_me.find((r) => r['id'] === waiting)).toBeUndefined();
    });

    it('changing the approver of a person re-points their waiting requests', async () => {
      const id = (await book(omar, vac('2027-05-24', '2027-05-24'))).json().id as string;
      expect((await setTerms(admin, omar.id, { approver_id: other.id })).statusCode).toBe(200);
      expect((await rowOf(id)).approverId).toBe(other.id);
      expect((await requests(other)).waiting_for_me.find((r) => r['id'] === id)).toMatchObject({ as: 'approver' });
      expect((await approve(approver, id)).statusCode, 'the old approver no longer may').toBe(403);
      expect((await approve(other, id)).statusCode).toBe(200);
      expect((await setTerms(admin, omar.id, { approver_id: approver.id })).statusCode).toBe(200);
      await as(omar, 'DELETE', `${T()}/bookings/${id}`);
    });
  });

  describe('kinds', () => {
    it('sick leave is exempt by default, and needs approval once the admin turns the exemption off; a swap follows the same rule', async () => {
      const sick = await book(omar, { kind: 'sick', start: '2027-06-01', end: '2027-06-01' });
      expect(sick.statusCode).toBe(201);
      expect(sick.json()).not.toHaveProperty('status');
      expect((await settings({ time_off_sick_exempt: false })).statusCode).toBe(200);
      const strict = await book(omar, { kind: 'sick', start: '2027-06-02', end: '2027-06-02' });
      expect(strict.json()).toMatchObject({ status: 'pending' });
      const swap = await book(omar, { kind: 'swap', pairs: [{ off: '2027-06-08', work: '2027-06-12' }] });
      expect(swap.statusCode, swap.body).toBe(201);
      expect(swap.json()).toMatchObject({ status: 'pending' });
      expect((await settings({ time_off_sick_exempt: true })).statusCode).toBe(200);
      const exempt = await book(omar, { kind: 'sick', start: '2027-06-03', end: '2027-06-03' });
      expect(exempt.json()).not.toHaveProperty('status');
      for (const b of [sick, strict, swap, exempt]) await as(omar, 'DELETE', `${T()}/bookings/${b.json().id}`);
    });

    it('unpaid and custom leave need approval like a vacation, and are not counted against the allowance', async () => {
      const before = await left(omar);
      const unpaid = await book(omar, { kind: 'unpaid', start: '2027-06-14', end: '2027-06-15' });
      expect(unpaid.json()).toMatchObject({ status: 'pending' });
      expect((await left(omar)).requested ?? 0, 'only vacations are "requested" against the allowance').toBe(before.requested ?? 0);
      await as(omar, 'DELETE', `${T()}/bookings/${unpaid.json().id}`);
    });
  });

  describe('an approver who is gone', () => {
    it('the request still waits, and it is the admins who are asked (never silently approved)', async () => {
      const lone = await person('Lone Asker');
      const leaving = await person('Leaving Approver');
      expect((await setTerms(admin, lone.id, { approver_id: leaving.id })).statusCode).toBe(200);
      await db.delete(memberships).where(eq(memberships.id, await membershipOf(leaving)));
      const mailBefore = mail.length;
      const res = await book(lone, vac('2027-07-05', '2027-07-05'));
      expect(res.json()).toMatchObject({ status: 'pending', approver: null });
      expect((await inbox(admin, 'time_off_requested')).filter((n) => n.ref_id === res.json().id)).toHaveLength(1);
      expect(mail.slice(mailBefore).some((m) => m.to === admin.email)).toBe(true);
      expect((await approve(admin, res.json().id)).statusCode).toBe(200);
    });
  });

  describe('the reminder: once, after 3 working days', () => {
    it('is sent to the approver after three working days, not before, and only once', async () => {
      const sweep = (iso: string) => app.get(TimeOffReminderService).sweep(new Date(iso));
      const res = await book(omar, vac('2027-08-02', '2027-08-02'));
      const id = res.json().id as string;
      // requested on a Monday (set the clock back so the days are countable): Tue, Wed = 2 working days; Thu = the third
      await db.update(timeOffBookings).set({ requestedAt: new Date('2027-07-26T09:00:00Z') }).where(eq(timeOffBookings.id, id));
      const mineOnly = async () => (await inbox(approver, 'time_off_reminder')).filter((n) => n.ref_id === id).length;
      await sweep('2027-07-28T10:00:00Z'); // Wednesday: two working days
      expect(await mineOnly()).toBe(0);
      const mailBefore = mail.length;
      // Thursday: the third. Two sweeps at once (two replicas, an overlapping tick): the atomic claim lets exactly one send.
      const sent = await Promise.all([sweep('2027-07-29T10:00:00Z'), sweep('2027-07-29T10:00:00Z')]);
      expect(sent.reduce((a, b) => a + b, 0)).toBe(1);
      expect(await mineOnly()).toBe(1);
      expect(mail.slice(mailBefore).filter((m) => m.to === approver.email)).toHaveLength(1);
      await sweep('2027-07-30T10:00:00Z');
      await sweep('2027-08-05T10:00:00Z');
      expect(await mineOnly(), 'idempotent: one reminder, however often the sweep runs').toBe(1);
      expect((await rowOf(id)).remindedAt).not.toBeNull();
      await as(omar, 'DELETE', `${T()}/bookings/${id}`);
    });

    it('counts the weekend and the approver’s own holidays as no working day, and a decided request is never reminded', async () => {
      const sweep = (iso: string) => app.get(TimeOffReminderService).sweep(new Date(iso));
      const weekend = (await book(omar, vac('2027-09-06', '2027-09-06'))).json().id as string;
      const decided = (await book(omar, vac('2027-09-07', '2027-09-07'))).json().id as string;
      await db.update(timeOffBookings).set({ requestedAt: new Date('2027-08-27T16:00:00Z') }).where(eq(timeOffBookings.id, weekend)); // Friday
      await db.update(timeOffBookings).set({ requestedAt: new Date('2027-08-27T16:00:00Z') }).where(eq(timeOffBookings.id, decided));
      await approve(approver, decided);
      await sweep('2027-08-30T10:00:00Z'); // Monday: one working day since Friday
      await sweep('2027-08-31T10:00:00Z'); // Tuesday: two
      expect((await inbox(approver, 'time_off_reminder')).filter((n) => n.ref_id === weekend)).toHaveLength(0);
      await sweep('2027-09-01T10:00:00Z'); // Wednesday: three
      expect((await inbox(approver, 'time_off_reminder')).filter((n) => n.ref_id === weekend)).toHaveLength(1);
      expect((await inbox(approver, 'time_off_reminder')).filter((n) => n.ref_id === decided)).toHaveLength(0);
      await as(omar, 'DELETE', `${T()}/bookings/${weekend}`);
      await as(omar, 'DELETE', `${T()}/bookings/${decided}`);
    });
  });

  describe('switching it off', () => {
    it('is refused with the count while requests wait, until the caller sends that exact count; then it approves them, one audit event each', async () => {
      const a = (await book(omar, vac('2027-10-04', '2027-10-05'))).json().id as string;
      const b = (await book(omar, vac('2027-10-11', '2027-10-11'))).json().id as string;
      const waiting = (await db.select().from(timeOffBookings).where(and(eq(timeOffBookings.workspaceId, ws), eq(timeOffBookings.status, 'pending')))).length;
      expect(waiting).toBeGreaterThanOrEqual(2);
      const refused = await settings({ time_off_approvals: false });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe('time_off_pending_confirm');
      expect(refused.json().error.meta).toEqual({ pending_count: waiting });
      expect(refused.json().error.message).toContain(`${waiting} pending request`);
      // a stale count is refused too, and nothing changed
      expect((await settings({ time_off_approvals: false, approve_pending_count: waiting - 1 })).statusCode).toBe(409);
      expect((await settings({ time_off_approvals: false, approve_pending_count: 0 })).statusCode).toBe(409);
      expect((await rowOf(a)).status).toBe('pending');
      expect((await as(approver, 'PATCH', `/workspaces/${ws}`, { time_off_approvals: false, approve_pending_count: waiting })).statusCode, 'members cannot').toBe(403);
      const before = (await events('time_off.request_approved')).length;
      const ok = await settings({ time_off_approvals: false, approve_pending_count: waiting });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(await rowOf(a)).toMatchObject({ status: 'approved', approverId: null });
      expect((await rowOf(b)).status).toBe('approved');
      expect((await calendar(admin)).bookings.find((x) => x.id === a)).not.toHaveProperty('status');
      expect((await requests(approver)).waiting_for_me).toEqual([]);
      const approved = (await events('time_off.request_approved')).slice(0, (await events('time_off.request_approved')).length - before);
      expect(approved.filter((e) => e.payload['auto'] === true), 'one event per approved request').toHaveLength(waiting);
      expect(approved.every((e) => e.actor_id === admin.id)).toBe(true);
      const flipped = (await events('time_off.approvals_switched')).map((e) => e.payload);
      expect(flipped.some((p) => p['approvals'] === true)).toBe(true);
      expect(flipped.some((p) => p['approvals'] === false && p['approved_pending'] === waiting)).toBe(true);
      expect((await book(omar, vac('2027-10-06', '2027-10-06'))).json()).not.toHaveProperty('status');
    });

    it('needs no count when nothing waits, and turning it on never does', async () => {
      expect((await settings({ time_off_approvals: true })).statusCode).toBe(200);
      expect((await settings({ time_off_approvals: false })).statusCode).toBe(200);
      expect((await settings({ time_off_approvals: true })).statusCode).toBe(200);
    });
  });
});

describe('a person’s data: export and erasure', () => {
  it('the export carries each booking’s approval and the decisions they made; erasing blanks the decider, the note and the names', async () => {
    expect((await settings({ time_off_approvals: true })).statusCode).toBe(200);
    const asker = await person('Export Asker');
    const decider = await person('Export Decider');
    expect((await setTerms(admin, asker.id, { approver_id: decider.id })).statusCode).toBe(200);
    const id = (await book(asker, vac('2027-11-01', '2027-11-01'))).json().id as string;
    expect((await decline(decider, id, 'Decider private note')).statusCode).toBe(200);

    const askerExport = (await as(admin, 'GET', `/workspaces/${ws}/members/${await membershipOf(asker)}/gdpr/export`)).json();
    expect(askerExport.time_off.bookings[0]).toMatchObject({ status: 'declined', approver_id: decider.id, decided_by: decider.id, decision_note: 'Decider private note' });
    expect(askerExport.time_off_terms).toMatchObject({ approver_id: decider.id });
    const deciderExport = (await as(admin, 'GET', `/workspaces/${ws}/members/${await membershipOf(decider)}/gdpr/export`)).json();
    expect(deciderExport.time_off_decisions_made).toEqual([expect.objectContaining({ booking_id: id, decision: 'declined', note: 'Decider private note' })]);
    expect(JSON.stringify(deciderExport.time_off_decisions_made), 'nothing about the person asking').not.toContain('Export Asker');

    const erased = await as(admin, 'POST', `/workspaces/${ws}/members/${await membershipOf(decider)}/gdpr/anonymize`);
    expect(erased.statusCode, erased.body).toBe(200);
    expect(await rowOf(id)).toMatchObject({ decidedBy: null, decisionNote: null });
    const terms = (await db.select().from(timeOffTerms).where(and(eq(timeOffTerms.workspaceId, ws), eq(timeOffTerms.userId, asker.id))))[0];
    expect(terms?.approverId ?? null).toBeNull();
    const audit = JSON.stringify(await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, ws)));
    expect(audit).not.toContain('Decider private note');

    expect((await as(admin, 'POST', `/workspaces/${ws}/members/${await membershipOf(asker)}/gdpr/anonymize`)).statusCode).toBe(200);
    expect(await db.select().from(timeOffBookings).where(eq(timeOffBookings.userId, asker.id))).toHaveLength(0);
    expect((await db.select().from(notifications).where(and(eq(notifications.workspaceId, ws), eq(notifications.refId, id))))).toHaveLength(0);
    expect(JSON.stringify(await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, ws)))).not.toContain('Export Asker');
  });
});

describe('Otto’s rulings: the requester’s note, and what a caller is told about their OWN approver (ticket #1436)', () => {
  const NOTE = 'Sister’s wedding in Lviv, back on the 14th';
  beforeAll(async () => {
    expect((await settings({ time_off_approvals: true })).statusCode).toBe(200);
    expect((await setTerms(admin, omar.id, { approver_id: approver.id })).statusCode).toBe(200);
  });

  describe('request_note', () => {
    it('is optional, at most 500 characters, and stored on the booking', async () => {
      expect((await book(omar, vac('2027-12-06', '2027-12-06', { request_note: 'x'.repeat(501) }))).statusCode).toBe(422);
      const res = await book(omar, vac('2027-12-06', '2027-12-06', { request_note: NOTE }));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ status: 'pending', request_note: NOTE });
      expect((await rowOf(res.json().id)).requestNote).toBe(NOTE);
      const plain = await book(omar, vac('2027-12-08', '2027-12-08'));
      expect(plain.statusCode).toBe(201);
      expect((await rowOf(plain.json().id)).requestNote).toBeNull();
    });

    it('the approver reads it in waiting_for_me, the person in mine, and a changed booking carries the new note', async () => {
      const id = (await book(omar, vac('2027-12-13', '2027-12-13', { request_note: NOTE }))).json().id as string;
      expect((await requests(approver)).waiting_for_me.find((r) => r['id'] === id)).toMatchObject({ request_note: NOTE, as: 'approver' });
      expect((await requests(omar)).mine.find((r) => r['id'] === id)).toMatchObject({ request_note: NOTE });
      expect((await requests(admin)).waiting_for_me.find((r) => r['id'] === id)).toMatchObject({ request_note: NOTE, as: 'admin' });
      expect((await change(omar, id, vac('2027-12-14', '2027-12-14', { request_note: 'Moved by a day' }))).statusCode).toBe(200);
      expect((await requests(approver)).waiting_for_me.find((r) => r['id'] === id)).toMatchObject({ request_note: 'Moved by a day' });
      const noNote = (await book(omar, vac('2027-12-15', '2027-12-15'))).json().id as string;
      expect((await requests(approver)).waiting_for_me.find((r) => r['id'] === noNote)).toMatchObject({ request_note: null });
    });

    it('a booking with no approver (approved at once) keeps the note on the row but is not a request', async () => {
      const res = await book(other, vac('2027-12-16', '2027-12-16', { request_note: 'Dentist' }));
      expect(res.statusCode).toBe(201);
      expect(res.json()).not.toHaveProperty('status');
      expect((await rowOf(res.json().id)).requestNote).toBe('Dentist');
    });

    it('the decision audit event keeps it, with the decision', async () => {
      const id = (await book(omar, vac('2027-12-20', '2027-12-20', { request_note: NOTE }))).json().id as string;
      expect((await approve(approver, id, 'Enjoy')).statusCode).toBe(200);
      const mine = (await events('time_off.request_approved')).filter((e) => JSON.stringify(e).includes(id));
      expect(mine).toHaveLength(1);
      expect(JSON.stringify(mine[0]), 'the audit event carries the requester’s note').toContain(NOTE);
    });

    it('GDPR: the export carries it; erasing the person removes it from the booking, the audit trail and every notification', async () => {
      const asker = await person('Note Asker');
      const decider = await person('Note Decider');
      expect((await setTerms(admin, asker.id, { approver_id: decider.id })).statusCode).toBe(200);
      const NOTE2 = 'Private reason: chemotherapy appointment';
      const id = (await book(asker, vac('2027-12-21', '2027-12-21', { request_note: NOTE2 }))).json().id as string;
      expect((await approve(decider, id)).statusCode).toBe(200);
      const exp = (await as(admin, 'GET', `/workspaces/${ws}/members/${await membershipOf(asker)}/gdpr/export`)).json();
      expect(exp.time_off.bookings[0]).toMatchObject({ request_note: NOTE2 });
      expect(JSON.stringify(await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, ws)))).toContain(NOTE2);

      expect((await as(admin, 'POST', `/workspaces/${ws}/members/${await membershipOf(asker)}/gdpr/anonymize`)).statusCode).toBe(200);
      expect(await db.select().from(timeOffBookings).where(eq(timeOffBookings.userId, asker.id))).toHaveLength(0);
      expect(JSON.stringify(await db.select().from(activityEvents).where(eq(activityEvents.workspaceId, ws)))).not.toContain(NOTE2);
      expect(JSON.stringify(await db.select().from(notifications).where(eq(notifications.workspaceId, ws)))).not.toContain(NOTE2);
    });
  });

  describe('requires_approval and approver_name: the caller’s OWN, never anyone else’s', () => {
    type Caller = { requires_approval: Record<string, boolean>; approver_name: string | null };
    const NONE = { vacation: false, sick: false, unpaid: false, custom: false, swap: false };
    it('per booking kind, for the caller: a person with an approver needs approval for everything but exempt sick leave, and is told the approver’s name', async () => {
      const cal = (await calendar(omar)) as unknown as Caller;
      expect(cal.requires_approval).toEqual({ vacation: true, sick: false, unpaid: true, custom: true, swap: true });
      expect(cal.approver_name).toBe('Dana Approver');
    });

    it('sick leave needs approval too once the admin turns the exemption off, and is exempt again when it is back on', async () => {
      expect((await settings({ time_off_sick_exempt: false })).statusCode).toBe(200);
      expect(((await calendar(omar)) as unknown as Caller).requires_approval).toEqual({ vacation: true, sick: true, unpaid: true, custom: true, swap: true });
      expect((await settings({ time_off_sick_exempt: true })).statusCode).toBe(200);
      expect(((await calendar(omar)) as unknown as Caller).requires_approval.sick).toBe(false);
    });

    it('a person with no approver, an approver with none of their own, and an admin with none: nothing needs approval, no name', async () => {
      for (const who of [other, approver, admin]) {
        const cal = (await calendar(who)) as unknown as Caller;
        expect(cal.requires_approval, who.id).toEqual(NONE);
        expect(cal.approver_name, who.id).toBeNull();
      }
    });

    it('the answer is the caller’s own: giving someone else an approver changes nothing for the others', async () => {
      expect((await setTerms(admin, other.id, { approver_id: admin.id })).statusCode).toBe(200);
      expect(((await calendar(other)) as unknown as Caller)).toMatchObject({ requires_approval: { vacation: true, sick: false }, approver_name: 'Appr Admin' });
      expect(((await calendar(admin)) as unknown as Caller).requires_approval, 'the admin is nobody’s subject here').toEqual(NONE);
      expect(((await calendar(approver)) as unknown as Caller).approver_name).toBeNull();
      expect((await setTerms(admin, other.id, { approver_id: null })).statusCode).toBe(200);
    });

    it('when the approver has left, it still needs approval (an admin decides) but there is no name to show', async () => {
      const gone = await person('Soon Gone');
      const asker = await person('Gone Asker');
      expect((await setTerms(admin, asker.id, { approver_id: gone.id })).statusCode).toBe(200);
      await db.delete(memberships).where(eq(memberships.id, await membershipOf(gone)));
      const cal = (await calendar(asker)) as unknown as Caller;
      expect(cal.requires_approval.vacation).toBe(true);
      expect(cal.approver_name).toBeNull();
    });

    it('a teammate’s bookings carry neither the approver’s id nor name, whoever is looking (admin and approver included)', async () => {
      const id = (await book(omar, vac('2027-12-22', '2027-12-22'))).json().id as string;
      for (const who of [other, admin, approver]) {
        const cal = await calendar(who);
        const theirs = cal.bookings.find((b) => b.id === id)!;
        expect(theirs, 'the pending booking is on the calendar').toMatchObject({ status: 'pending' });
        expect(theirs, 'no approver key on a teammate’s booking').not.toHaveProperty('approver');
        expect(JSON.stringify(cal.bookings), 'neither id nor name of the approver').not.toContain(approver.id);
        expect(JSON.stringify(cal.bookings)).not.toContain('Dana Approver');
        expect((cal as unknown as { approver_name: string | null }).approver_name).not.toBe('Dana Approver');
      }
      // the owner still sees her own booking's approver
      expect((await calendar(omar)).bookings.find((b) => b.id === id)).toMatchObject({ approver: { user_id: approver.id, name: 'Dana Approver' } });
    });
  });
});

describe('the Time off database (what an agent can wake on)', () => {
  it('has a Status column only while approvals are on, and a declined request is Declined there but off the Calendar', async () => {
    expect((await settings({ time_off_approvals: true })).statusCode).toBe(200);
    const id = (await book(omar, vac('2027-12-30', '2027-12-30'))).json().id as string;
    await settle();
    const dbs = ((await as(admin, 'GET', `/workspaces/${ws}/databases`)).json() as { data?: Array<{ id: string; systemKey: string | null }> }).data ?? ((await as(admin, 'GET', `/workspaces/${ws}/databases`)).json() as Array<{ id: string; systemKey: string | null }>);
    const timeOffDb = dbs.find((d) => d.systemKey === 'time_off')!;
    const full = async () => (await as(admin, 'GET', `/workspaces/${ws}/databases/${timeOffDb.id}`)).json() as { fields: Array<{ apiName: string; options?: Array<{ label: string }> }>; views?: Array<{ type: string; config: { filters?: { field: string; op: string } } }> };
    const fields = (await full()).fields;
    expect(fields.map((f) => f.apiName)).toContain('status');
    expect(fields.find((f) => f.apiName === 'status')!.options!.map((o) => o.label)).toEqual(['Pending', 'Approved', 'Declined']);
    const rec = async () => ((await as(admin, 'GET', `/workspaces/${ws}/databases/${timeOffDb.id}/records?limit=200`)).json().data as Array<{ values: Record<string, unknown> }>).find((r) => JSON.stringify(r.values).includes('2027-12-30'));
    expect(await rec()).toBeDefined();
    await decline(approver, id, 'no');
    await settle();
    const declined = await rec();
    expect(declined, 'kept in the table with Status Declined').toBeDefined();
    const viewsOf = async () => (await db.select().from(viewsTable).where(eq(viewsTable.databaseId, timeOffDb.id))) as Array<{ type: string; config: { filters?: { field: string; op: string } } }>;
    const views = await viewsOf();
    for (const type of ['calendar', 'timeline']) expect(views.find((v) => v.type === type)!.config.filters).toMatchObject({ field: 'status', op: 'neq' });
    expect((await settings({ time_off_approvals: false, approve_pending_count: (await requests(admin)).waiting_for_me.length })).statusCode).toBe(200);
    await settle();
    const after = (await full()).fields;
    expect(after.map((f) => f.apiName)).not.toContain('status');
    const viewsAfter = await viewsOf();
    for (const v of viewsAfter) expect(v.config.filters, `${v.type} has no dangling filter`).toBeUndefined();
  });
});
