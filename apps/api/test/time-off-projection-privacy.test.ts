import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { activityEvents, fields, memberships, recordFieldChanges, recordVersions, records, selectOptions } from '../src/db/schema';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import { TimeOffProjectionSubscriber } from '../src/time-off/time-off-projection.subscriber';
import { TIME_OFF_PROJECTION_ACTOR } from '../src/time-off/time-off-db.service';
import { RecordsService } from '../src/records/records.service';
import { WebhooksService } from '../src/webhooks/webhooks.service';

/**
 * Ticket #1458 - the projected "Time off" database (ticket #1421) must not tell a member a teammate's REAL leave kind.
 *
 * The projection is ONE set of records read by everyone, so there is no viewer to mask for: whatever it holds is what the records list,
 * query, get, search, export, aggregates, relation chips, history, webhooks and every agent read. Ticket #1455's rule (a teammate's sick,
 * unpaid, named leave and swap are `away`, a vacation is a vacation) is therefore applied when the database is WRITTEN, for every reader
 * alike, and the real kind lives only in `time_off_bookings`, which the calendar API and the MCP `time_off` tool read per viewer.
 *
 * Fixtures: an admin, Omar (whose sick / unpaid / named / swap days are the secret), Mate (a plain member, the viewer who must learn
 * nothing), a guest with a viewer grant on the space that holds the database, and an outsider. A test without Mate and the guest proves
 * nothing about who is refused. Every sweep looks for the WORDS, in the raw body: a structured check would miss a leak in a new field.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let omar: Person;
let mate: Person;
let guest: Person;
let outsider: Person;
let ws: string;
let toDb: string;
let membersDb: string;
let webhooks: WebhooksService;
let sent: Array<{ url: string; body: string }> = [];

const as = (who: Person | null, method: string, url: string, payload?: unknown) => call(app, who?.token ?? null, method, url, payload);
const settle = async () => {
  await app.get(TimeOffProjectionSubscriber).settle(ws);
  await app.get(MembersProjectionSubscriber).settle(ws);
};
const T = () => `/workspaces/${ws}/time-off`;
const book = async (who: Person, body: object) => {
  const res = await as(who, 'POST', `${T()}/bookings`, body);
  expect(res.statusCode, res.body).toBe(201);
  await settle();
  return res.json() as { id: string };
};
type Rec = { id: string; title: string; values: Record<string, unknown> };
const databasesOf = async (who: Person) => (await as(who, 'GET', `/workspaces/${ws}/databases`)).json() as Array<{ id: string; systemKey: string | null }>;
const R = (id = toDb) => `/workspaces/${ws}/databases/${id}`;

/** What must never be readable by a teammate, lower-cased: the kinds, the named leave's name, and the label of a swap's day off. */
const SECRETS = ['sick', 'unpaid', 'medical appointment', 'day off', 'swap'];
const leaks = (body: string) => SECRETS.filter((w) => body.toLowerCase().includes(w));
const noLeak = (label: string, body: string) => expect(leaks(body), `${label} leaked ${leaks(body).join(', ')}:\n${body.slice(0, 600)}`).toEqual([]);

const rowsOf = async (who: Person) => {
  const res = await as(who, 'GET', `${R()}/records?limit=200`);
  expect(res.statusCode, res.body).toBe(200);
  return { raw: res.body, rows: res.json().data as Rec[] };
};
const kindField = async () => (await db.query.fields.findFirst({ where: and(eq(fields.databaseId, toDb), eq(fields.apiName, 'kind')) }))!;
const kindLabels = async () => (await db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, (await kindField()).id) })).map((o) => o.label).sort();

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  webhooks = app.get(WebhooksService);
  webhooks.fetcher = async (url, init) => {
    sent.push({ url, body: init.body });
    return { status: 200 };
  };
  const signUp = async (name: string): Promise<Person> => {
    const u = await signUpUser(app, name);
    return { ...u, id: (await as({ ...u, id: '' }, 'GET', '/me')).json().id };
  };
  admin = await signUp('Proj Admin');
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Projection Privacy WS' })).json().id;
  await db.update(memberships).set({ createdAt: new Date('2026-01-15T00:00:00Z') }).where(and(eq(memberships.workspaceId, ws), eq(memberships.userId, admin.id)));
  omar = await joinAs(app, admin.token, ws, 'Proj Omar', 'member');
  mate = await joinAs(app, admin.token, ws, 'Proj Mate', 'member');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Proj Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  outsider = await signUp('Proj Outsider');
  expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: true })).statusCode).toBe(200);
  await settle();
  const dbs = await databasesOf(admin);
  toDb = dbs.find((d) => d.systemKey === 'time_off')!.id;
  membersDb = dbs.find((d) => d.systemKey === 'members')!.id;

  // The webhook is created BEFORE the secrets are booked: it is what an external system hears as they are projected.
  expect((await as(admin, 'POST', `/workspaces/${ws}/webhooks`, { url: 'https://example.com/leave-hook', events: ['record.created', 'record.updated'] })).statusCode).toBe(201);
  const leaveType = (await as(admin, 'POST', `${T()}/leave-types`, { name: 'Medical appointment' })).json().id as string;
  await book(omar, { kind: 'vacation', start: '2027-06-07', end: '2027-06-11' });
  await book(omar, { kind: 'sick', start: '2027-06-01', end: '2027-06-02' });
  await book(omar, { kind: 'unpaid', start: '2027-09-06', end: '2027-09-10' });
  await book(omar, { kind: 'custom', start: '2027-10-04', end: '2027-10-05', leave_type_id: leaveType });
  await book(omar, { kind: 'swap', pairs: [{ off: '2027-11-05', work: '2027-11-06' }, { off: '2027-11-12', work: '2027-11-13' }] });
  await book(mate, { kind: 'sick', start: '2027-02-01', end: '2027-02-02' });
  await webhooks.tick();
}, 300_000);

afterAll(async () => {
  await app.close();
});

describe('what the database holds: a vacation is a vacation, everything else is "Away"', () => {
  it('Omar\'s vacation keeps its Kind and title; his sick, unpaid, named-leave and swap days are Kind Away titled "Away", with no Worked on', async () => {
    const { rows } = await rowsOf(mate);
    const omarRows = rows.filter((r) => r.title.startsWith('Proj Omar'));
    expect(omarRows.map((r) => r.title).sort()).toEqual(['Proj Omar · Away', 'Proj Omar · Away', 'Proj Omar · Away', 'Proj Omar · Away', 'Proj Omar · Away', 'Proj Omar · Vacation']);
    const away = omarRows.filter((r) => r.title.endsWith('Away'));
    const kindId = (await kindField()).id;
    const opt = new Map((await db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, kindId) })).map((o) => [o.id, o.label]));
    expect(new Set(away.map((r) => opt.get(r.values['kind'] as string)))).toEqual(new Set(['Away']));
    expect(away.map((r) => r.values['worked_on'] ?? null)).toEqual(away.map(() => null));
    // Nothing else tells one away day from another: no count (a swap has none) and a key of the same shape (a swap's was `booking:day`).
    expect(away.map((r) => r.values['working_days'] ?? null)).toEqual(away.map(() => null));
    for (const r of away) expect(String(r.values['entry_key']), r.title).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // The dates stay: everyone on the calendar has always seen WHO is away and WHEN.
    expect(away.map((r) => r.values['start']).sort()).toEqual(['2027-06-01', '2027-09-06', '2027-10-04', '2027-11-05', '2027-11-12']);
  });

  it('the Kind column offers only Vacation and Away: a leftover Sick / Unpaid / Other / Day off option would name the kinds', async () => {
    expect(await kindLabels()).toEqual(['Away', 'Vacation']);
    const def = await as(mate, 'GET', R());
    expect(def.statusCode).toBe(200);
    noLeak('the database definition', def.body);
  });
});

describe('every way a MEMBER can read the database tells nothing about a teammate\'s kind', () => {
  it('records list', async () => noLeak('records list', (await rowsOf(mate)).raw));

  it('records query, filtered by Kind and by a person', async () => {
    const all = await as(mate, 'POST', `${R()}/records/query`, { limit: 200 });
    expect(all.statusCode, all.body).toBeLessThan(300);
    noLeak('records query', all.body);
    const byKind = await as(mate, 'POST', `${R()}/records/query`, { filter: { field: 'kind', op: 'neq', value: 'Vacation' }, limit: 200 });
    noLeak('records query by kind', byKind.body);
  });

  it('get one record, a sick one and a named-leave one', async () => {
    const { rows } = await rowsOf(mate);
    for (const r of rows.filter((x) => x.title.startsWith('Proj Omar'))) {
      const res = await as(mate, 'GET', `${R()}/records/${r.id}`);
      expect(res.statusCode, res.body).toBe(200);
      noLeak(`record ${r.title}`, res.body);
    }
  });

  it('group-by / count: a count grouped by Kind has the groups Vacation and Away and no other', async () => {
    const res = await as(mate, 'POST', `${R()}/records/aggregate/grouped`, { op: 'count', group_by: 'kind' });
    expect(res.statusCode, res.body).toBe(200);
    noLeak('grouped count', res.body);
    expect((res.json().groups as Array<{ label?: string; key?: unknown }>).length).toBeLessThanOrEqual(2);
    const total = await as(mate, 'POST', `${R()}/records/aggregate`, { op: 'count' });
    expect(total.statusCode).toBe(200);
  });

  it('search: neither the kind nor the leave type\'s name finds anything, and a search for the person shows "Away"', async () => {
    for (const q of ['Sick', 'Unpaid', 'Medical', 'Day off']) {
      const res = await as(mate, 'GET', `/workspaces/${ws}/search?q=${encodeURIComponent(q)}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body.toLowerCase(), `search for ${q}`).not.toContain('proj omar');
      noLeak(`search ${q}`, res.body);
    }
    const byName = await as(mate, 'GET', `/workspaces/${ws}/search?q=${encodeURIComponent('Proj Omar')}`);
    expect(byName.body).toContain('Away');
    noLeak('search by name', byName.body);
  });

  it('CSV export', async () => {
    const res = await as(mate, 'GET', `${R()}/export/csv`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain('Proj Omar · Away');
    noLeak('csv export', res.body);
  });

  it('relation chips: the Members record\'s "Time off" field and the Person link name no kind', async () => {
    const res = await as(mate, 'GET', `${R(membersDb)}/records?limit=200`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain('Proj Omar');
    noLeak('members records', res.body);
  });

  it('a record\'s history: activity, versions and changes', async () => {
    const { rows } = await rowsOf(mate);
    for (const r of rows.filter((x) => x.title.startsWith('Proj Omar'))) {
      for (const path of ['activity', 'versions', 'versions/changes']) {
        const res = await as(mate, 'GET', `${R()}/records/${r.id}/${path}`);
        expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
        noLeak(`${r.title} ${path}`, res.body);
      }
    }
  });

  it('my work', async () => {
    const res = await as(mate, 'GET', `/workspaces/${ws}/my-work`);
    expect(res.statusCode, res.body).toBe(200);
    noLeak('my-work', res.body);
  });

  it('webhooks: what an external system was told as the days were projected', async () => {
    // The webhook dispatcher is shared by every test database in this file's run: only this workspace's deliveries.
    const bodies = sent.map((s) => s.body).filter((b) => (JSON.parse(b) as { workspace?: { id?: string } }).workspace?.id === ws);
    expect(bodies.length, 'the projection reached the webhook').toBeGreaterThan(0);
    for (const b of bodies) noLeak('a webhook payload', b);
    expect(bodies.some((b) => b.includes('Proj Omar · Away'))).toBe(true);
  });

  it('a GUEST with a viewer grant on the space is refused the database on every route (it is for admins and members), and a search finds nothing of it', async () => {
    expect((await databasesOf(guest)).find((d) => d.id === toDb)).toBeUndefined();
    for (const [method, path, body] of [
      ['GET', `${R()}/records?limit=200`, undefined],
      ['POST', `${R()}/records/query`, { limit: 200 }],
      ['GET', `${R()}/export/csv`, undefined],
      ['POST', `${R()}/records/aggregate/grouped`, { op: 'count', group_by: 'kind' }],
    ] as const) {
      const res = await as(guest, method, path, body);
      expect(res.statusCode, `${method} ${path}`).toBe(404);
      noLeak(`guest ${path}`, res.body);
    }
    for (const q of ['Sick', 'Proj Omar']) {
      const res = await as(guest, 'GET', `/workspaces/${ws}/search?q=${encodeURIComponent(q)}`);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('Proj Omar');
      noLeak(`guest search ${q}`, res.body);
    }
  });

  it('an outsider is refused, as before', async () => {
    expect((await as(outsider, 'GET', `${R()}/records`)).statusCode).toBe(404);
    expect((await as(null, 'GET', `${R()}/records`)).statusCode).toBe(401);
  });
});

describe('the person themself and an admin still read the real kind where they always could: the Time off page and the MCP time_off tool', () => {
  it('Omar reads his own sick, unpaid, named leave and swap; an admin reads all of them; Mate reads "away"', async () => {
    const W = 'year=2027&from=2027-01-01&to=2027-12-31&today=2027-06-15';
    const kinds = async (who: Person) => {
      const res = await as(who, 'GET', `${T()}?${W}`);
      expect(res.statusCode, res.body).toBe(200);
      return (res.json().bookings as Array<{ user_id: string; kind: string }>).filter((b) => b.user_id === omar.id).map((b) => b.kind);
    };
    expect(new Set(await kinds(omar))).toEqual(new Set(['vacation', 'sick', 'unpaid', 'custom', 'swap']));
    expect(new Set(await kinds(admin))).toEqual(new Set(['vacation', 'sick', 'unpaid', 'custom', 'swap']));
    expect(new Set(await kinds(mate))).toEqual(new Set(['vacation', 'away']));
  });

  it('the database shows the owner and the admin the same Away as everyone: one set of records, no viewer to mask for', async () => {
    for (const who of [omar, admin]) {
      const { raw, rows } = await rowsOf(who);
      noLeak(`records for ${who.email}`, raw);
      expect(rows.some((r) => r.title === 'Proj Omar · Away')).toBe(true);
    }
  });
});

describe('what already shipped is corrected by the next run, and leaves no trace of the real kind', () => {
  it('a legacy database (Kind Sick, a named-leave title, a swap\'s Worked on, history of the change) is rewritten, its history gone, its options pruned', async () => {
    const records$ = app.get(RecordsService);
    const kind = await kindField();
    const [sickOpt] = await db.insert(selectOptions).values([{ fieldId: kind.id, label: 'Sick', color: 'red' }, { fieldId: kind.id, label: 'Unpaid', color: 'gray' }, { fieldId: kind.id, label: 'Day off', color: 'blue' }]).returning();
    const { rows } = await rowsOf(admin);
    const victim = rows.find((r) => r.title === 'Proj Omar · Away' && r.values['start'] === '2027-06-01')!;
    // Exactly what the old projection wrote and kept: the real kind in the column and the title, with the change in the record's history.
    await records$.update(ws, toDb, victim.id, { kind: sickOpt!.id, name: 'Proj Omar · Sick' }, TIME_OFF_PROJECTION_ACTOR, 0, 'automation');
    expect((await rowsOf(mate)).raw.toLowerCase()).toContain('sick');
    expect((await db.select().from(recordVersions).where(eq(recordVersions.recordId, victim.id))).length).toBeGreaterThan(0);
    await db.update(records).set({ updatedAt: new Date() }).where(eq(records.id, victim.id));

    app.get(TimeOffProjectionSubscriber).dispatch(ws);
    await settle();

    const after = await rowsOf(mate);
    noLeak('records after the correction', after.raw);
    expect(await kindLabels()).toEqual(['Away', 'Vacation']);
    const stillThere = after.rows.find((r) => r.title === 'Proj Omar · Away' && r.values['start'] === '2027-06-01');
    expect(stillThere, 'the day is still on the calendar').toBeDefined();
    // The old record is gone with everything that named its kind: a rewrite in place would have kept "Sick" in its history.
    expect(after.rows.map((r) => r.id)).not.toContain(victim.id);
    expect(await db.select().from(recordVersions).where(eq(recordVersions.recordId, victim.id))).toEqual([]);
    expect(await db.select().from(recordFieldChanges).where(eq(recordFieldChanges.recordId, victim.id))).toEqual([]);
    expect(await db.select().from(activityEvents).where(eq(activityEvents.recordId, victim.id))).toEqual([]);
    const ids = after.rows.map((r) => r.id);
    for (const table of [recordVersions, recordFieldChanges]) {
      const hist = await db.select().from(table).where(inArray(table.recordId, ids));
      noLeak('history of the corrected rows', JSON.stringify(hist));
    }
  });

  it('a second run with nothing changed rewrites nothing', async () => {
    const before = (await rowsOf(admin)).rows.map((r) => r.id).sort();
    app.get(TimeOffProjectionSubscriber).dispatch(ws);
    await settle();
    expect((await rowsOf(admin)).rows.map((r) => r.id).sort()).toEqual(before);
  });

  it('a booking edited from vacation to sick becomes Away through a fresh record, never an in-place change that would keep the old kind in history', async () => {
    const b = await book(mate, { kind: 'vacation', start: '2027-08-02', end: '2027-08-03' });
    const was = (await rowsOf(admin)).rows.find((r) => r.title === 'Proj Mate · Vacation')!;
    expect((await as(mate, 'PUT', `${T()}/bookings/${b.id}`, { kind: 'sick', start: '2027-08-02', end: '2027-08-03' })).statusCode).toBe(200);
    await settle();
    const now = (await rowsOf(mate)).rows.filter((r) => r.values['start'] === '2027-08-02');
    expect(now.map((r) => r.title)).toEqual(['Proj Mate · Away']);
    expect(now[0]!.id).not.toBe(was.id);
    expect(await db.select().from(recordVersions).where(eq(recordVersions.recordId, was.id))).toEqual([]);
  });
});
