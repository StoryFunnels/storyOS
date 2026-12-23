import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { activityEvents, memberships, timeOffBookings } from '../src/db/schema';
import { EmailService } from '../src/mail/email.service';
import { TimeOffProjectionSubscriber } from '../src/time-off/time-off-projection.subscriber';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';

/**
 * Time off decided history (ticket #1451): GET /time-off/requests/decided, read from the audit events ticket #1436 writes, and the
 * `time_off_requests` MCP tool's `decided` action over the same route. Called the way people call it: the admin PATCHes the workspace and the
 * terms, people book through /bookings, approvers decide through /requests/:id/(approve|decline).
 *
 * Fixtures (invented Pinewood people): an admin, two approvers (Dana for Omar, Bea for Pia), the two askers, a member who decides nothing, a
 * guest, and an outsider from a workspace with Time off off. Without the "decides nothing" member, the guest and the outsider nothing here
 * would prove who is refused or shown nothing.
 *
 * The four decisions, oldest first (2027 days, each its own so none depends on another):
 *   D1 Omar  vacation Mon 1 - Tue 2 Mar  APPROVED by Dana, note "Enjoy"
 *   D2 Omar  unpaid   Mon 8 Mar           DECLINED by Dana, note "Release week"
 *   D3 Pia   sick     Mon 15 Mar          APPROVED by Bea, no note (sick leave needs approval here: the exemption is switched off)
 *   D4 Pia   vacation Mon 22 Mar          DECLINED by the admin, note "Admin call"
 */
const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');

let app: NestFastifyApplication;
let baseUrl: string;
let db: Db;
let admin: Person, dana: Person, bea: Person, omar: Person, pia: Person, idle: Person, guest: Person, outsider: Person;
let ws: string;
let elsewhere: string;
const D: Record<'D1' | 'D2' | 'D3' | 'D4', { booking: string; event: string }> = {} as never;

const as = (who: { token: string } | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const T = () => `/workspaces/${ws}/time-off`;
const book = (who: Person, body: unknown) => as(who, 'POST', `${T()}/bookings`, body);
const range = (kind: string, start: string, end = start) => ({ kind, start, end });
const decide = (who: Person, id: string, how: 'approve' | 'decline', note?: string) => as(who, 'POST', `${T()}/requests/${id}/${how}`, note ? { note } : {});
const settings = (body: unknown) => as(admin, 'PATCH', `/workspaces/${ws}`, body);
const person = async (name: string) => {
  const p = await joinAs(app, admin.token, ws, name, 'member');
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, p.id)));
  return p;
};
type Row = {
  id: string;
  booking_id: string;
  user_id: string;
  name: string;
  kind: string;
  start: string | null;
  end: string | null;
  decision: 'approved' | 'declined';
  decided_by: { user_id: string | null; name: string | null };
  decided_at: string;
  note: string | null;
  request_note: string | null;
  auto: boolean;
  booking_status: string | null;
  [k: string]: unknown;
};
type Page = { data: Row[]; next_cursor: string | null; from: string; to: string | null };
const decided = async (who: Person, query = ''): Promise<Page> => {
  const res = await as(who, 'GET', `${T()}/requests/decided${query ? `?${query}` : ''}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Page;
};
const bookingsOf = (page: Page) => page.data.map((r) => r.booking_id);
const bookingOf = (key: keyof typeof D) => D[key].booking;

// ---- MCP, the real server over its in-memory transport, against this app listening on a port ----
type Mcp = {
  callTool(a: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
  close(): Promise<void>;
};
async function connect(token: string): Promise<Mcp> {
  const dyn = (p: string) => import(/* @vite-ignore */ p);
  const { buildServer } = await dyn(`${MCP}/src/server.ts`);
  const { makeClientFor } = await dyn(`${MCP}/src/client.ts`);
  const sdk = `${MCP}/node_modules/@modelcontextprotocol/sdk/dist/esm`;
  const { Client } = await dyn(`${sdk}/client/index.js`);
  const { InMemoryTransport } = await dyn(`${sdk}/inMemory.js`);
  const server = await buildServer(makeClientFor(token, baseUrl));
  const client = new Client({ name: 'time-off-decided-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client as Mcp;
}
async function tool(who: Person, args: Record<string, unknown>) {
  const c = await connect(who.token);
  try {
    const r = await c.callTool({ name: 'time_off_requests', arguments: { workspace: ws, ...args } });
    const text = r.content.map((x) => x.text ?? '').join('\n');
    return { isError: Boolean(r.isError), text, json: () => JSON.parse(text) as Page };
  } finally {
    await c.close();
  }
}

beforeAll(async () => {
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  db = app.get<Db>(DB);
  app.get(EmailService).driver = { name: 'capture', send: async () => undefined as never };
  admin = { ...(await signUpUser(app, 'Decided Admin')), id: '' };
  admin.id = (await as(admin, 'GET', '/me')).json().id;
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Decided WS' })).json().id;
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, admin.id)));
  dana = await person('Dana Approver');
  bea = await person('Bea Approver');
  omar = await person('Omar Asker');
  pia = await person('Pia Asker');
  idle = await person('Ines Idle');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Decided Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = { ...(await signUpUser(app, 'Decided Outsider')), id: '' };
  outsider.id = (await as(outsider, 'GET', '/me')).json().id;
  elsewhere = (await as(outsider, 'POST', '/workspaces', { name: 'Elsewhere' })).json().id;
  expect((await settings({ time_off: true, time_off_approvals: true, time_off_sick_exempt: false })).statusCode).toBe(200);
  expect((await as(admin, 'PATCH', `${T()}/terms/${omar.id}`, { approver_id: dana.id })).statusCode).toBe(200);
  expect((await as(admin, 'PATCH', `${T()}/terms/${pia.id}`, { approver_id: bea.id })).statusCode).toBe(200);
  await app.get(TimeOffProjectionSubscriber).settle(ws);
  await app.get(MembersProjectionSubscriber).settle(ws);

  const ask = async (who: Person, body: unknown) => {
    const res = await book(who, body);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().status).toBe('pending');
    return res.json().id as string;
  };
  const eventOf = async (booking: string) => (await db.select().from(activityEvents).where(and(eq(activityEvents.workspaceId, ws), inArray(activityEvents.type, ['time_off.request_approved', 'time_off.request_declined']))))
    .find((e) => (e.payload as { booking: { id: string } }).booking.id === booking)!.id;
  const one = async (key: keyof typeof D, who: Person, body: unknown, by: Person, how: 'approve' | 'decline', note?: string) => {
    const booking = await ask(who, body);
    const res = await decide(by, booking, how, note);
    expect(res.statusCode, res.body).toBe(200);
    D[key] = { booking, event: await eventOf(booking) };
  };
  await one('D1', omar, range('vacation', '2027-03-01', '2027-03-02'), dana, 'approve', 'Enjoy');
  await one('D2', omar, range('unpaid', '2027-03-08'), dana, 'decline', 'Release week');
  await one('D3', pia, range('sick', '2027-03-15'), bea, 'approve');
  await one('D4', pia, range('vacation', '2027-03-22'), admin, 'decline', 'Admin call');
}, 300_000);

afterAll(async () => {
  await app.close();
});

describe('an approver sees what they decided, and only that', () => {
  it('Dana sees exactly her two decisions, newest first, each with the decision, who, when, the note and the days', async () => {
    const page = await decided(dana, 'view=approver');
    expect(bookingsOf(page)).toEqual([bookingOf('D2'), bookingOf('D1')]);
    expect(page.data[0]).toMatchObject({
      id: D.D2.event,
      user_id: omar.id,
      name: 'Omar Asker',
      kind: 'unpaid',
      start: '2027-03-08',
      end: '2027-03-08',
      decision: 'declined',
      decided_by: { user_id: dana.id, name: 'Dana Approver' },
      note: 'Release week',
      auto: false,
      booking_status: 'declined',
    });
    expect(page.data[1]).toMatchObject({ kind: 'vacation', start: '2027-03-01', end: '2027-03-02', decision: 'approved', note: 'Enjoy', booking_status: 'approved' });
    for (const row of page.data) expect(new Date(row.decided_at).getTime(), 'decided_at is a real instant').toBeGreaterThan(Date.now() - 3_600_000);
    expect(page.next_cursor).toBeNull();
  });

  it('Bea sees only her one; the admin, who decided D4, sees only that one as an approver', async () => {
    expect(bookingsOf(await decided(bea, 'view=approver'))).toEqual([bookingOf('D3')]);
    expect(bookingsOf(await decided(admin, 'view=approver&status=declined'))).toEqual([bookingOf('D4'), bookingOf('D2')]);
  });

  it('a member who is nobody\'s approver gets an empty list, not an error; the asker sees none of the decisions as an approver', async () => {
    expect((await decided(idle, 'view=approver')).data).toEqual([]);
    expect((await decided(omar, 'view=approver')).data, 'being the subject of a decision is not having made it').toEqual([]);
  });
});

describe('an admin sees everyone\'s', () => {
  it('view=approver for an admin lists all four, whoever decided', async () => {
    const page = await decided(admin, 'view=approver');
    expect(bookingsOf(page)).toEqual([bookingOf('D4'), bookingOf('D3'), bookingOf('D2'), bookingOf('D1')]);
    expect(page.data.map((r) => r.decided_by.name)).toEqual(['Decided Admin', 'Bea Approver', 'Dana Approver', 'Dana Approver']);
  });

  it('but view=mine is still the admin\'s own requests only (none): it never widens', async () => {
    expect((await decided(admin, 'view=mine')).data).toEqual([]);
  });
});

describe('a person sees only their own past requests', () => {
  it('Omar\'s mine is D1 and D2 with the approver\'s note; Pia\'s is D3 and D4; neither sees the other\'s', async () => {
    const o = await decided(omar);
    expect(bookingsOf(o)).toEqual([bookingOf('D2'), bookingOf('D1')]);
    expect(o.data.map((r) => r.note)).toEqual(['Release week', 'Enjoy']);
    expect(o.data.every((r) => r.user_id === omar.id)).toBe(true);
    const p = await decided(pia, 'view=mine');
    expect(bookingsOf(p)).toEqual([bookingOf('D4'), bookingOf('D3')]);
    expect(p.data.every((r) => r.user_id === pia.id)).toBe(true);
  });

  it('an approver\'s own mine is theirs, not the requests they decided; the member with no requests has none', async () => {
    expect((await decided(dana, 'view=mine')).data).toEqual([]);
    expect((await decided(bea)).data).toEqual([]);
    expect((await decided(idle)).data).toEqual([]);
  });

  it('a guest is refused (403) and an outsider gets 404, as for the other time-off routes; so does a missing token (401)', async () => {
    expect((await as(guest, 'GET', `${T()}/requests/decided`)).statusCode).toBe(403);
    expect((await as(guest, 'GET', `${T()}/requests`)).statusCode, 'the existing endpoint refuses a guest the same way').toBe(403);
    expect((await as(outsider, 'GET', `${T()}/requests/decided`)).statusCode).toBe(404);
    expect((await as(null, 'GET', `${T()}/requests/decided`)).statusCode).toBe(401);
  });

  it('Time off switched off: 404, as the other routes answer', async () => {
    const res = await as(outsider, 'GET', `/workspaces/${elsewhere}/time-off/requests/decided`);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('time_off_not_enabled');
  });
});

describe('the same privacy rules as GET /requests', () => {
  it('a row carries no balance, no approver routing and nothing a teammate could use: the same keys for an approver and for an admin', async () => {
    const keys = ['auto', 'booking_id', 'booking_status', 'decided_at', 'decided_by', 'decision', 'end', 'id', 'kind', 'name', 'note', 'request_note', 'start', 'user_id'];
    for (const [who, q] of [[dana, 'view=approver'], [admin, 'view=approver'], [omar, '']] as const) {
      const page = await decided(who, q);
      for (const row of page.data) {
        expect(Object.keys(row).sort(), `${who.email} ${q}`).toEqual(keys);
        for (const secret of ['days_left', 'carried_over', 'used', 'booked', 'requested', 'approver']) expect(row).not.toHaveProperty(secret);
      }
    }
  });

  it('the leave kind is the real one for every viewer (ticket #1460): sick reads as sick to Bea and the admin, as it does on the calendar', async () => {
    for (const who of [bea, admin, pia]) {
      const row = (await decided(who, who === pia ? '' : 'view=approver')).data.find((r) => r.booking_id === bookingOf('D3'))!;
      expect(row.kind).toBe('sick');
    }
  });

  it('what the owner reads on GET /requests for a declined booking is what the decided row says: kind, days, note, who decided', async () => {
    const mine = (await as(omar, 'GET', `${T()}/requests`)).json().mine as Array<Record<string, any>>;
    const declined = mine.find((m) => m.id === bookingOf('D2'))!;
    const row = (await decided(omar, 'status=declined')).data[0]!;
    expect(row).toMatchObject({ kind: declined.kind, start: declined.start, end: declined.end, note: declined.note, decided_at: declined.decided_at, decided_by: declined.decided_by, name: declined.name });
  });

  it('the booking\'s decided_at and the decision\'s are ONE instant, to the microsecond (two clocks made them differ by a millisecond)', async () => {
    for (const key of ['D1', 'D2', 'D3', 'D4'] as const) {
      const res = await db.execute(sql`SELECT (b.decided_at = e.created_at) AS same FROM time_off_bookings b, activity_events e WHERE b.id = ${D[key].booking}::uuid AND e.id = ${D[key].event}::uuid AND b.decided_at IS NOT NULL`);
      const rows = ((res as unknown as { rows?: unknown[] }).rows ?? res) as unknown[];
      // D1 and D2 were moved in time by later tests of this file only after this one runs; a booking whose decided_* was cleared has no row here.
      expect(rows, key).toEqual([{ same: true }]);
    }
  });

  it('an approver never reads a request of someone they did not decide: Dana asks for Pia\'s window and gets nothing of Pia\'s', async () => {
    const page = await decided(dana, 'view=approver&from=2000-01-01');
    expect(page.data.filter((r) => r.user_id === pia.id)).toEqual([]);
    const idles = await decided(idle, 'view=approver&from=2000-01-01');
    expect(idles.data).toEqual([]);
  });
});

describe('the status filter keeps what it names and drops the rest', () => {
  it('approved keeps D3 and D1; declined keeps D4 and D2; neither silently empties', async () => {
    expect(bookingsOf(await decided(admin, 'view=approver&status=approved'))).toEqual([bookingOf('D3'), bookingOf('D1')]);
    expect(bookingsOf(await decided(admin, 'view=approver&status=declined'))).toEqual([bookingOf('D4'), bookingOf('D2')]);
    expect(bookingsOf(await decided(omar, 'status=approved'))).toEqual([bookingOf('D1')]);
    expect(bookingsOf(await decided(omar, 'status=declined'))).toEqual([bookingOf('D2')]);
  });

  it('a status that is not a decision is refused, not ignored: pending would otherwise read as "everything"', async () => {
    expect((await as(admin, 'GET', `${T()}/requests/decided?status=pending`)).statusCode).toBe(422);
    expect((await as(admin, 'GET', `${T()}/requests/decided?view=everyone`)).statusCode).toBe(422);
  });
});

describe('what did I approve last month: from / to', () => {
  it('from and to are days on which it was decided, to inclusive; the answer echoes the window used', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    expect(bookingsOf(await decided(dana, `view=approver&from=${today}&to=${today}`))).toEqual([bookingOf('D2'), bookingOf('D1')]);
    expect(bookingsOf(await decided(dana, `view=approver&from=${tomorrow}`))).toEqual([]);
    expect(bookingsOf(await decided(dana, `view=approver&to=${yesterday}`))).toEqual([]);
    const page = await decided(dana, `view=approver&from=${yesterday}&to=${tomorrow}`);
    expect(page).toMatchObject({ from: yesterday, to: tomorrow });
  });

  it('the default window is the 12 months before today, and says so; before `to` when `to` is given', async () => {
    const page = await decided(dana, 'view=approver');
    const expected = new Date(); expected.setUTCFullYear(expected.getUTCFullYear() - 1);
    expect(page.from).toBe(expected.toISOString().slice(0, 10));
    expect(page.to).toBeNull();
    expect((await decided(dana, 'view=approver&to=2025-06-30')).from).toBe('2024-06-30');
  });

  it('from after to, a bad date and a bad limit are 422', async () => {
    for (const q of ['from=2027-02-01&to=2027-01-01', 'from=yesterday', 'to=2027-13-01', 'limit=0', 'limit=101', 'limit=abc']) {
      expect((await as(admin, 'GET', `${T()}/requests/decided?${q}`)).statusCode, q).toBe(422);
    }
  });
});

describe('pagination', () => {
  const walk = async (who: Person, q: string, limit: number) => {
    const seen: Row[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const page: Page = await decided(who, `${q}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.data);
      if (!page.next_cursor) return seen;
      expect(page.data, 'a page with a next cursor is full').toHaveLength(limit);
      cursor = page.next_cursor;
    }
    throw new Error('never ended');
  };

  it('limit 1 and 3 walk all four decisions in the same order, once each, and the last page has no cursor', async () => {
    const all = await decided(admin, 'view=approver');
    for (const limit of [1, 2, 3]) {
      const walked = await walk(admin, 'view=approver', limit);
      expect(walked.map((r) => r.id), `limit ${limit}`).toEqual(all.data.map((r) => r.id));
    }
    expect(all.data).toHaveLength(4);
  });

  it('decisions sharing one instant (the same transaction stamps them alike) are neither skipped nor repeated at a page boundary', async () => {
    const instant = new Date();
    const events = Object.values(D).map((d) => d.event);
    await db.update(activityEvents).set({ createdAt: instant }).where(inArray(activityEvents.id, events));
    const walked = await walk(admin, 'view=approver', 1);
    expect(walked.map((r) => r.id)).toEqual([...events].sort().reverse());
    expect(new Set(walked.map((r) => r.id)).size).toBe(4);
    // Put the order back for the tests after this one (D1 oldest ... D4 newest, minutes apart).
    for (const [i, key] of (['D1', 'D2', 'D3', 'D4'] as const).entries()) {
      await db.update(activityEvents).set({ createdAt: new Date(instant.getTime() - (3 - i) * 60_000) }).where(eq(activityEvents.id, D[key].event));
    }
  });

  it('a cursor that does not parse is ignored (page one again), as every other cursor of the product', async () => {
    expect(bookingsOf(await decided(admin, 'view=approver&cursor=not-a-cursor'))).toHaveLength(4);
  });
});

describe('older than the window', () => {
  it('a decision from 14 months ago is not in the default 12 months, is when from reaches back, and is when `to` moves the window', async () => {
    const old = new Date(); old.setUTCMonth(old.getUTCMonth() - 14);
    await db.update(activityEvents).set({ createdAt: old }).where(eq(activityEvents.id, D.D1.event));
    expect(bookingsOf(await decided(admin, 'view=approver'))).not.toContain(bookingOf('D1'));
    expect(bookingsOf(await decided(omar))).toEqual([bookingOf('D2')]);
    const back = new Date(old.getTime() - 86_400_000).toISOString().slice(0, 10);
    expect(bookingsOf(await decided(omar, `from=${back}`))).toEqual([bookingOf('D2'), bookingOf('D1')]);
    const stop = new Date(old.getTime() + 86_400_000).toISOString().slice(0, 10);
    expect(bookingsOf(await decided(omar, `to=${stop}`)), 'to moves the default window with it').toEqual([bookingOf('D1')]);
    await db.update(activityEvents).set({ createdAt: new Date(Date.now() - 4 * 60_000) }).where(eq(activityEvents.id, D.D1.event));
  });
});

describe('decisions outlive the booking, and the booking row\'s own memory', () => {
  it('a request changed after it was approved goes back to pending, and its decision stays in the history with its days as they stand', async () => {
    const res = await as(omar, 'PUT', `${T()}/bookings/${bookingOf('D1')}`, range('vacation', '2027-03-03', '2027-03-04'));
    expect(res.statusCode, res.body).toBe(200);
    const row = (await decided(omar)).data.find((r) => r.booking_id === bookingOf('D1'))!;
    expect(row).toMatchObject({ decision: 'approved', note: 'Enjoy', decided_by: { name: 'Dana Approver' }, booking_status: 'pending', start: '2027-03-03' });
    // The booking row forgot it (decided_* cleared when it was changed): the history did not.
    const stored = (await db.select().from(timeOffBookings).where(eq(timeOffBookings.id, bookingOf('D1'))))[0]!;
    expect(stored.decidedAt).toBeNull();
    expect(stored.decidedBy).toBeNull();
  });

  it('a removed booking keeps its decision row: who, when, the note and the kind, with no days and no status', async () => {
    expect((await as(omar, 'DELETE', `${T()}/bookings/${bookingOf('D2')}`)).statusCode).toBe(204);
    const row = (await decided(dana, 'view=approver')).data.find((r) => r.booking_id === bookingOf('D2'))!;
    expect(row).toMatchObject({ decision: 'declined', note: 'Release week', kind: 'unpaid', start: null, end: null, booking_status: null, name: 'Omar Asker' });
  });

  it('a booking with a decided_* column but no decision event behind it is not a decision here (the history is the events)', async () => {
    const res = await book(idle, range('unpaid', '2027-04-12'));
    const id = res.json().id as string;
    await db.update(timeOffBookings).set({ status: 'approved', decidedBy: dana.id, decidedAt: new Date(), decisionNote: 'forged column' }).where(eq(timeOffBookings.id, id));
    expect(bookingsOf(await decided(idle))).not.toContain(id);
    expect(bookingsOf(await decided(dana, 'view=approver'))).not.toContain(id);
  });

  it('a booking approved before there were approvals (default status, never decided) is not in anybody\'s history', async () => {
    const [legacy] = await db.insert(timeOffBookings).values({ workspaceId: ws, userId: omar.id, kind: 'vacation', startDate: '2027-05-03', endDate: '2027-05-04' }).returning();
    expect(legacy!.status).toBe('approved');
    expect(bookingsOf(await decided(omar))).not.toContain(legacy!.id);
    expect(bookingsOf(await decided(admin, 'view=approver'))).not.toContain(legacy!.id);
  });
});

describe('an approval made by switching approvals off', () => {
  it('is one row per request, flagged auto, decided by the admin who flipped it; the requester\'s approver does not have it', async () => {
    const ask = await book(omar, range('unpaid', '2027-06-07'));
    expect(ask.json().status).toBe('pending');
    const asked = ask.json().id as string;
    // Two wait: this one, and D1's booking, which went back to pending when Omar changed it above.
    const off = await settings({ time_off_approvals: false, approve_pending_count: 2 });
    expect(off.statusCode, off.body).toBe(200);
    const row = (await decided(omar)).data.find((r) => r.booking_id === asked)!;
    expect(row).toMatchObject({ decision: 'approved', auto: true, decided_by: { user_id: admin.id, name: 'Decided Admin' }, note: null, booking_status: 'approved' });
    expect(bookingsOf(await decided(admin, 'view=approver'))).toContain(asked);
    expect(bookingsOf(await decided(dana, 'view=approver'))).not.toContain(asked);
    // D1's booking was approved a second time by the switch: two decisions of one booking are two rows, the older kept.
    const d1 = (await decided(omar)).data.filter((r) => r.booking_id === bookingOf('D1'));
    expect(d1.map((r) => [r.decision, r.auto]).sort()).toEqual([['approved', false], ['approved', true]]);
  });
});

describe('a former approver', () => {
  it('Dana leaves the workspace: what she decided stays in Omar\'s history and the admin\'s, under her name; she can no longer ask', async () => {
    const memberId = (await db.select().from(memberships).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, dana.id))))[0]!.id;
    expect((await as(admin, 'DELETE', `/workspaces/${ws}/members/${memberId}`)).statusCode).toBe(200);
    const mine = await decided(omar, 'status=declined');
    expect(mine.data[0]).toMatchObject({ booking_id: bookingOf('D2'), decided_by: { user_id: dana.id, name: 'Dana Approver' }, note: 'Release week' });
    expect((await decided(admin, 'view=approver')).data.filter((r) => r.decided_by.user_id === dana.id).length).toBeGreaterThan(0);
    expect((await as(dana, 'GET', `${T()}/requests/decided?view=approver`)).statusCode, 'no longer a member: nothing of this workspace').toBe(404);
  });

  it('Omar gets a new approver: Bea does not inherit what Dana decided, and Dana\'s decisions are not re-attributed', async () => {
    expect((await as(admin, 'PATCH', `${T()}/terms/${omar.id}`, { approver_id: bea.id })).statusCode).toBe(200);
    const bea1 = (await decided(bea, 'view=approver')).data;
    expect(bea1.every((r) => r.decided_by.user_id === bea.id)).toBe(true);
    expect(bea1.map((r) => r.booking_id)).toEqual([bookingOf('D3')]);
  });
});

describe('another workspace\'s decisions', () => {
  it('never appear: a decision made in a second workspace is in neither the admin\'s nor anybody\'s list here', async () => {
    const o = (m: string, url: string, body?: unknown) => as(outsider, m, `/workspaces/${elsewhere}${url}`, body);
    expect((await o('PATCH', '', { time_off: true, time_off_approvals: true })).statusCode).toBe(200);
    const boss = await joinAs(app, outsider.token, elsewhere, 'Elsewhere Boss', 'member');
    const asker = await joinAs(app, outsider.token, elsewhere, 'Elsewhere Asker', 'member');
    expect((await o('PATCH', `/time-off/terms/${asker.id}`, { approver_id: boss.id })).statusCode).toBe(200);
    const id = (await as(asker, 'POST', `/workspaces/${elsewhere}/time-off/bookings`, range('unpaid', '2027-08-02'))).json().id as string;
    expect((await as(boss, 'POST', `/workspaces/${elsewhere}/time-off/requests/${id}/approve`, {})).statusCode).toBe(200);
    // Sanity: it IS in its own workspace's list.
    const there = await as(outsider, 'GET', `/workspaces/${elsewhere}/time-off/requests/decided?view=approver`);
    expect((there.json() as Page).data.map((r) => r.booking_id)).toEqual([id]);
    for (const [who, q] of [[admin, 'view=approver'], [bea, 'view=approver'], [omar, '']] as const) expect(bookingsOf(await decided(who, q))).not.toContain(id);
    // And a member of THIS workspace cannot reach that one's list at all.
    expect((await as(admin, 'GET', `/workspaces/${elsewhere}/time-off/requests/decided`)).statusCode).toBe(404);
  });
});

describe('through MCP: the approver\'s AI lists its past decisions', () => {
  it('time_off_requests action=decided returns the very rows the API does, for the approver and for the asker', async () => {
    const viaApi = await decided(bea, 'view=approver');
    const viaMcp = await tool(bea, { action: 'decided', view: 'approver' });
    expect(viaMcp.isError, viaMcp.text).toBe(false);
    expect(viaMcp.json()).toEqual(viaApi);
    expect(viaApi.data.length).toBeGreaterThan(0);
    const mineApi = await decided(pia);
    const mineMcp = await tool(pia, { action: 'decided' });
    expect(mineMcp.json()).toEqual(mineApi);
    expect(mineApi.data.map((r) => r.user_id)).toEqual([pia.id, pia.id]);
  });

  it('the filters pass through: status, from, to, limit and cursor', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const first = await tool(admin, { action: 'decided', view: 'approver', status: 'declined', from: today, to: today, limit: 1 });
    expect(first.json().data).toHaveLength(1);
    expect(first.json().data[0]!.decision).toBe('declined');
    expect(first.json().next_cursor).not.toBeNull();
    const second = await tool(admin, { action: 'decided', view: 'approver', status: 'declined', from: today, to: today, limit: 1, cursor: first.json().next_cursor });
    expect(second.json().data[0]!.id).not.toBe(first.json().data[0]!.id);
    expect(second.json()).toEqual(await decided(admin, `view=approver&status=declined&from=${today}&to=${today}&limit=1&cursor=${encodeURIComponent(first.json().next_cursor!)}`));
  });

  it('the AI sees what its person sees and no more: a member who decides nothing gets an empty list, never someone else\'s', async () => {
    const res = await tool(idle, { action: 'decided', view: 'approver' });
    expect(res.json().data).toEqual([]);
    const other = await tool(omar, { action: 'decided', view: 'approver' });
    expect(other.json().data).toEqual([]);
  });

  it('a bad filter reaches the AI as an error, not as an empty list', async () => {
    const res = await tool(admin, { action: 'decided', status: 'pending' });
    expect(res.isError).toBe(true);
  });
});
