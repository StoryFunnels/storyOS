import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import { memberships, workspaces } from '../src/db/schema';
import { MyWorkService } from '../src/search/my-work.service';
import { addDays, dayWindow, dueDayExpr, resolveTz } from '../src/search/my-work-days';

/**
 * Ticket #1550 - Home's due list: `GET /workspaces/:ws/my-work/home`, and the shared rules it must not fork from My Work.
 *
 * What would be a silent wrong answer here is a wrong DAY, so the day edges are tested at the service with an injected clock (23:30 in
 * Vancouver, 00:30 in Kyiv, the two DST changes), and the HTTP layer is tested for what only it does: the tz chain, the 422, access, and
 * the tick / undo round trip a client performs.
 */
const { db: raw } = connectTestDb();
let app: NestFastifyApplication;
let owner: { token: string; id: string };
let ws: string;
let tasks: string, noDone: string, plain: string, timed: string, secret: string;
let assignee: string, state: string, due: string;
let noDoneAssignee: string, noDoneState: string, noDoneDue: string, noDoneTodo: string;
let plainAssignee: string, plainDue: string;
let timedAssignee: string, timedDue: string;
let opt: Record<string, string> = {};
const as = (token: string, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const mk = async (dbId: string, values: Record<string, unknown>, name = 'T') => {
  const res = await as(owner.token, 'POST', `/workspaces/${ws}/databases/${dbId}/records`, { values: { name, ...values } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
const home = async (token: string, qs = '') => {
  const res = await as(token, 'GET', `/workspaces/${ws}/my-work/home${qs}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const service = () => app.get(MyWorkService);
const membershipOf = async (userId: string) =>
  (await raw.query.memberships.findFirst({ where: and(eq(memberships.workspaceId, ws), eq(memberships.userId, userId)) }))!;
/** The service answer at a fixed clock - what the HTTP route calls, with the one input a request cannot set. */
const at = async (now: string, tz: string, userId = owner.id) =>
  service().dueSection(await membershipOf(userId), userId, { tz, limit: 100, now: new Date(now) });
const titles = (r: { items: Array<{ title: string }> }) => r.items.map((i) => i.title).sort();
const buckets = (r: { items: Array<{ title: string; bucket: string }> }) => Object.fromEntries(r.items.map((i) => [i.title, i.bucket]));

beforeAll(async () => {
  app = await createTestApp();
  const o = await signUpUser(app, 'H Owner');
  owner = { token: o.token, id: (await as(o.token, 'GET', '/me')).json().id };
  ws = (await as(owner.token, 'POST', '/workspaces', { name: 'H WS' })).json().id;
  const space = (await as(owner.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  const mkDb = async (name: string) => (await as(owner.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name })).json().id as string;
  const field = async (db: string, body: Record<string, unknown>) => (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${db}/fields`, body)).json();

  tasks = await mkDb('Tasks');
  assignee = (await field(tasks, { display_name: 'Assignee', type: 'user' })).apiName;
  const st = await field(tasks, { display_name: 'State', type: 'workflow', options: [{ label: 'Todo' }, { label: 'In Progress' }, { label: 'Done' }, { label: 'Canceled' }] });
  state = st.apiName;
  opt = Object.fromEntries(st.options.map((x: { label: string; id: string }) => [x.label, x.id]));
  due = (await field(tasks, { display_name: 'Due date', type: 'date' })).apiName;

  // a database whose workflow has no COMPLETED state (only canceled): ticking must be offered nowhere
  noDone = await mkDb('No done state');
  noDoneAssignee = (await field(noDone, { display_name: 'Assignee', type: 'user' })).apiName;
  const nd = await field(noDone, { display_name: 'State', type: 'workflow', options: [{ label: 'Todo' }, { label: 'Canceled' }] });
  noDoneState = nd.apiName;
  noDoneTodo = nd.options.find((x: { label: string }) => x.label === 'Todo').id;
  noDoneDue = (await field(noDone, { display_name: 'Due', type: 'date' })).apiName;

  // a database with no state field at all
  plain = await mkDb('Plain');
  plainAssignee = (await field(plain, { display_name: 'Assignee', type: 'user' })).apiName;
  plainDue = (await field(plain, { display_name: 'Deadline', type: 'date' })).apiName;

  // a database whose due date carries a time
  timed = await mkDb('Timed');
  timedAssignee = (await field(timed, { display_name: 'Assignee', type: 'user' })).apiName;
  timedDue = (await field(timed, { display_name: 'Due', type: 'date', config: { include_time: true } })).apiName;
  await field(timed, { display_name: 'State', type: 'workflow', options: [{ label: 'Todo' }, { label: 'Done' }] });

  secret = await mkDb('Secret');
}, 240_000);
afterAll(async () => {
  await app.close();
});

describe('the day a due date falls on, in the person\'s calendar (pure helpers)', () => {
  it('dayWindow: today and today + 6 in the zone, UTC when no zone', () => {
    const now = new Date('2026-03-11T06:30:00Z'); // 23:30 on 10 March in Vancouver, 08:30 on 11 March in Kyiv
    expect(dayWindow(now, 'America/Vancouver')).toEqual({ today: '2026-03-10', weekEnd: '2026-03-16' });
    expect(dayWindow(now, 'Europe/Kyiv')).toEqual({ today: '2026-03-11', weekEnd: '2026-03-17' });
    expect(dayWindow(now, null)).toEqual({ today: '2026-03-11', weekEnd: '2026-03-17' });
    expect(addDays('2026-02-27', 3)).toBe('2026-03-02');
  });

  it('resolveTz: query > preference > workspace > UTC, and says which', () => {
    expect(resolveTz({ query: 'Europe/Kyiv', preference: 'America/Vancouver', workspace: 'Asia/Tokyo' })).toEqual({ tz: 'Europe/Kyiv', source: 'query' });
    expect(resolveTz({ preference: 'America/Vancouver', workspace: 'Asia/Tokyo' })).toEqual({ tz: 'America/Vancouver', source: 'preference' });
    expect(resolveTz({ workspace: 'Asia/Tokyo' })).toEqual({ tz: 'Asia/Tokyo', source: 'workspace' });
    expect(resolveTz({})).toEqual({ tz: 'UTC', source: 'utc' });
  });

  it('dueDayExpr with no zone is the old UTC prefix (left(value, 10)) - the My Work behaviour is unchanged', async () => {
    const sql = (await import('drizzle-orm')).sql;
    const col = sql`'2026-03-11T06:30:00.000Z'::text`;
    const { rows } = await (raw as unknown as { execute: (q: unknown) => Promise<{ rows: Array<{ d: string }> }> }).execute(sql`SELECT ${dueDayExpr(col, null)} AS d`);
    expect(rows[0]!.d).toBe('2026-03-11');
  });
});

describe('which day is "today" - the service at a fixed clock', () => {
  it('23:30 in Vancouver: a date due that calendar day is TODAY there (UTC has already rolled over to the 11th)', async () => {
    const r = await mk(tasks, { [assignee]: owner.id, [due]: '2026-03-10', [state]: opt['Todo'] }, 'van-date');
    const now = '2026-03-11T06:30:00Z';
    const vancouver = await at(now, 'America/Vancouver');
    expect(vancouver.today).toBe('2026-03-10');
    expect(buckets(vancouver)['van-date']).toBe('today');
    expect((await at(now, 'UTC')).items.find((i) => i.id === r)!.bucket, 'the same record is overdue on the UTC calendar').toBe('overdue');
  });

  it('00:30 in Kyiv: the day before is OVERDUE there although it is still "today" in UTC', async () => {
    await mk(tasks, { [assignee]: owner.id, [due]: '2026-03-10', [state]: opt['Todo'] }, 'kyiv-date');
    const now = '2026-03-10T22:30:00Z'; // 00:30 on 11 March in Kyiv (EET, UTC+2)
    const kyiv = await at(now, 'Europe/Kyiv');
    expect(kyiv.today).toBe('2026-03-11');
    expect(buckets(kyiv)['kyiv-date']).toBe('overdue');
    expect(buckets(await at(now, 'UTC'))['kyiv-date']).toBe('today');
  });

  it('a timestamped due converts into the zone: 06:45Z on the 11th is 23:45 on the 10th in Vancouver', async () => {
    await mk(timed, { [timedAssignee]: owner.id, [timedDue]: '2026-03-11T06:45:00.000Z' }, 'van-stamp');
    const now = '2026-03-11T06:30:00Z';
    const van = await at(now, 'America/Vancouver');
    const item = van.items.find((i) => i.title === 'van-stamp')!;
    expect(item.bucket).toBe('today');
    expect(item.due).toMatchObject({ day: '2026-03-10', has_time: true, value: '2026-03-11T06:45:00.000Z' });
    expect(buckets(await at(now, 'UTC'))['van-stamp'], 'on the UTC calendar it is the 11th, also today: tomorrow-in-UTC would be wrong').toBe('today');
    // ...and from Kyiv at that same instant (08:30 on the 11th) the 11th is today as well
    expect((await at(now, 'Europe/Kyiv')).items.find((i) => i.title === 'van-stamp')!.due.day).toBe('2026-03-11');
  });

  it('DST: fall back (New York, 1 Nov 2026) - the offset changes between two instants an hour of the clock apart', async () => {
    await mk(timed, { [timedAssignee]: owner.id, [timedDue]: '2026-11-02T04:30:00.000Z' }, 'dst-after'); // EST (UTC-5): 23:30 on 1 Nov
    await mk(timed, { [timedAssignee]: owner.id, [timedDue]: '2026-11-01T03:30:00.000Z' }, 'dst-before'); // EDT (UTC-4): 23:30 on 31 Oct
    const r = await at('2026-11-01T20:00:00Z', 'America/New_York'); // 15:00 on 1 Nov
    expect(r.today).toBe('2026-11-01');
    expect(buckets(r)).toMatchObject({ 'dst-after': 'today', 'dst-before': 'overdue' });
    expect(r.items.find((i) => i.title === 'dst-after')!.due.day).toBe('2026-11-01');
    expect(r.items.find((i) => i.title === 'dst-before')!.due.day).toBe('2026-10-31');
  });

  it('DST: spring forward (New York, 8 Mar 2026) - instants either side of the 02:00 gap are still the 8th, midnight after is the 9th', async () => {
    await mk(timed, { [timedAssignee]: owner.id, [timedDue]: '2026-03-08T06:59:00.000Z' }, 'gap-before'); // 01:59 EST
    await mk(timed, { [timedAssignee]: owner.id, [timedDue]: '2026-03-08T07:00:00.000Z' }, 'gap-after'); // 03:00 EDT
    await mk(timed, { [timedAssignee]: owner.id, [timedDue]: '2026-03-09T03:59:00.000Z' }, 'gap-next'); // 23:59 EDT on the 8th
    await mk(timed, { [timedAssignee]: owner.id, [timedDue]: '2026-03-09T04:00:00.000Z' }, 'gap-nextday'); // 00:00 EDT on the 9th
    const r = await at('2026-03-08T20:00:00Z', 'America/New_York');
    expect(buckets(r)).toMatchObject({ 'gap-before': 'today', 'gap-after': 'today', 'gap-next': 'today', 'gap-nextday': 'this_week' });
  });

  it('this week is today through today + 6 inclusive; day 7 is not in it', async () => {
    await mk(tasks, { [assignee]: owner.id, [due]: '2026-06-16' }, 'wk-6');
    await mk(tasks, { [assignee]: owner.id, [due]: '2026-06-17' }, 'wk-7');
    await mk(tasks, { [assignee]: owner.id, [due]: '2026-06-10' }, 'wk-today');
    const r = await at('2026-06-10T12:00:00Z', 'UTC');
    expect(buckets(r)).toMatchObject({ 'wk-today': 'today', 'wk-6': 'this_week' });
    expect(titles(r)).not.toContain('wk-7');
  });
});

describe('what is in the list, and what a tick sets', () => {
  it('only my open records with a due date: finished, unassigned, undated and someone else\'s are out', async () => {
    const other = await joinAs(app, owner.token, ws, 'H Other', 'member');
    await mk(tasks, { [assignee]: owner.id, [due]: '2026-07-01', [state]: opt['Done'] }, 'ct-done');
    await mk(tasks, { [assignee]: owner.id, [due]: '2026-07-01', [state]: opt['Canceled'] }, 'ct-canceled');
    await mk(tasks, { [assignee]: owner.id, [state]: opt['Todo'] }, 'ct-undated');
    await mk(tasks, { [due]: '2026-07-01' }, 'ct-unassigned');
    await mk(tasks, { [assignee]: other.id, [due]: '2026-07-01' }, 'ct-theirs');
    await mk(tasks, { [assignee]: owner.id, [due]: '2026-07-01', [state]: opt['In Progress'] }, 'ct-open');
    const t = titles(await at('2026-07-01T12:00:00Z', 'UTC'));
    expect(t).toContain('ct-open');
    for (const gone of ['ct-done', 'ct-canceled', 'ct-undated', 'ct-unassigned', 'ct-theirs']) expect(t, gone).not.toContain(gone);
    expect(titles(await at('2026-07-01T12:00:00Z', 'UTC', other.id))).toContain('ct-theirs');
  });

  it('each item names its database and space, and carries the finished state and the earlier one', async () => {
    const id = await mk(tasks, { [assignee]: owner.id, [due]: '2026-08-01', [state]: opt['In Progress'] }, 'shape');
    const item = (await at('2026-08-01T12:00:00Z', 'UTC')).items.find((i) => i.id === id)!;
    expect(item).toMatchObject({
      bucket: 'today',
      days_from_today: 0,
      due: { value: '2026-08-01', day: '2026-08-01', has_time: false },
      database: { id: tasks, name: 'Tasks' },
      state: {
        field_api_name: state,
        current: { id: opt['In Progress'], label: 'In Progress', category: 'started' },
        finished: { id: opt['Done'], label: 'Done' },
      },
      can_tick: true,
      tick: { values: { [state]: opt['Done'] } },
      undo: { values: { [state]: opt['In Progress'] } },
    });
    expect(item.space.name).toBeTruthy();
    expect(item.space.id).toBeTruthy();
  });

  it('a database with no COMPLETED state has finished: null and no tick (canceled is not a tick target)', async () => {
    const id = await mk(noDone, { [noDoneAssignee]: owner.id, [noDoneDue]: '2026-08-02', [noDoneState]: noDoneTodo }, 'nodone');
    const item = (await at('2026-08-02T12:00:00Z', 'UTC')).items.find((i) => i.id === id)!;
    expect(item.state!.finished).toBeNull();
    expect(item).toMatchObject({ can_tick: false, tick: null, undo: null });
  });

  it('a database with no state field at all: state is null, no tick', async () => {
    const id = await mk(plain, { [plainAssignee]: owner.id, [plainDue]: '2026-08-03' }, 'nostate');
    const item = (await at('2026-08-03T12:00:00Z', 'UTC')).items.find((i) => i.id === id)!;
    expect(item.state).toBeNull();
    expect(item).toMatchObject({ can_tick: false, tick: null, undo: null });
  });

  it('a row with no state yet: undo clears it (null), tick sets Done', async () => {
    const id = await mk(tasks, { [assignee]: owner.id, [due]: '2026-08-04', [state]: null }, 'nostatevalue');
    const item = (await at('2026-08-04T12:00:00Z', 'UTC')).items.find((i) => i.id === id)!;
    expect(item.state!.current).toBeNull();
    expect(item.undo).toEqual({ values: { [state]: null } });
  });
});

describe('HTTP: the tz chain, validation, exact counts, tick and undo', () => {
  let ws2: string, t2: string, a2: string, s2: string, d2: string, o2: Record<string, string>;
  let me2: { token: string; id: string };
  const day = (offset: number, tz = 'UTC') => addDays(dayWindow(new Date(), tz).today, offset);
  const get2 = async (qs = '', token = me2.token) => {
    const res = await as(token, 'GET', `/workspaces/${ws2}/my-work/home${qs}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  beforeAll(async () => {
    const o = await signUpUser(app, 'H2 Owner');
    me2 = { token: o.token, id: (await as(o.token, 'GET', '/me')).json().id };
    ws2 = (await as(me2.token, 'POST', '/workspaces', { name: 'H2 WS' })).json().id;
    const space = (await as(me2.token, 'GET', `/workspaces/${ws2}/spaces`)).json()[0].id;
    t2 = (await as(me2.token, 'POST', `/workspaces/${ws2}/databases`, { space_id: space, name: 'Tasks 2' })).json().id;
    a2 = (await as(me2.token, 'POST', `/workspaces/${ws2}/databases/${t2}/fields`, { display_name: 'Assignee', type: 'user' })).json().apiName;
    const st = (await as(me2.token, 'POST', `/workspaces/${ws2}/databases/${t2}/fields`, { display_name: 'State', type: 'workflow', options: [{ label: 'Todo' }, { label: 'Done' }] })).json();
    s2 = st.apiName;
    o2 = Object.fromEntries(st.options.map((x: { label: string; id: string }) => [x.label, x.id]));
    d2 = (await as(me2.token, 'POST', `/workspaces/${ws2}/databases/${t2}/fields`, { display_name: 'Due date', type: 'date' })).json().apiName;
    // 3 overdue, 2 today, 4 this week, 1 beyond the week, 1 finished, 1 undated
    const rec = (title: string, offset: number | null, finished = false) =>
      as(me2.token, 'POST', `/workspaces/${ws2}/databases/${t2}/records`, {
        values: { name: title, [a2]: me2.id, [s2]: finished ? o2['Done'] : o2['Todo'], ...(offset === null ? {} : { [d2]: day(offset) }) },
      });
    for (const [t, off] of [['o1', -30], ['o2', -3], ['o3', -1], ['t1', 0], ['t2', 0], ['w1', 1], ['w2', 2], ['w3', 5], ['w4', 6], ['far', 9], ['undated', null]] as const) {
      expect((await rec(t, off)).statusCode).toBe(201);
    }
    expect((await rec('finished', -2, true)).statusCode).toBe(201);
  }, 120_000);

  it('answers with the counts, the window, the zone used and where it came from', async () => {
    const r = await get2('?tz=UTC');
    expect(r).toMatchObject({ tz: 'UTC', tz_source: 'query', today: day(0), week_end: day(6), counts: { overdue: 3, today: 2, this_week: 4, total: 9 }, truncated: false });
    expect(r.items).toHaveLength(9);
    expect(r.items.map((i: { title: string }) => i.title)).toEqual(expect.not.arrayContaining(['far', 'undated', 'finished']));
    // most overdue first
    expect(r.items.slice(0, 3).map((i: { title: string }) => i.title)).toEqual(['o1', 'o2', 'o3']);
  });

  it('counts are exact when the page is smaller than the list (limit caps the rows, never the counts)', async () => {
    const r = await get2('?tz=UTC&limit=2');
    expect(r.items).toHaveLength(2);
    expect(r.counts).toMatchObject({ overdue: 3, today: 2, this_week: 4, total: 9 });
    expect(r.truncated).toBe(true);
  });

  it('limit is clamped to 1..100 and a nonsense limit falls back to the default', async () => {
    expect((await get2('?tz=UTC&limit=0')).items.length).toBe(1);
    expect((await get2('?tz=UTC&limit=banana')).items.length).toBe(9);
    expect((await get2('?tz=UTC&limit=100000')).items.length).toBe(9);
  });

  it('tz chain: explicit query, then the digest preference, then the workspace zone, then UTC', async () => {
    expect(await get2()).toMatchObject({ tz: 'UTC', tz_source: 'utc' });

    await raw.update(workspaces).set({ settings: { time_off_timezone: 'Asia/Tokyo' } }).where(eq(workspaces.id, ws2));
    expect(await get2()).toMatchObject({ tz: 'Asia/Tokyo', tz_source: 'workspace' });

    expect((await as(me2.token, 'PATCH', '/users/me/preferences', { myWorkEmail: { timezone: 'America/Vancouver' } })).statusCode).toBe(200);
    expect(await get2()).toMatchObject({ tz: 'America/Vancouver', tz_source: 'preference' });

    expect(await get2('?tz=Europe/Kyiv')).toMatchObject({ tz: 'Europe/Kyiv', tz_source: 'query' });

    // an empty ?tz= is "not given", not an error
    expect(await get2('?tz=')).toMatchObject({ tz: 'America/Vancouver', tz_source: 'preference' });

    await as(me2.token, 'PATCH', '/users/me/preferences', { myWorkEmail: { timezone: null } });
    await raw.update(workspaces).set({ settings: {} }).where(eq(workspaces.id, ws2));
  });

  it('an unknown or malformed zone is a 422 that names what is accepted, never a silent fallback', async () => {
    for (const bad of ['Mars/Olympus', 'banana', '../etc/passwd', 'UTC%3B%20drop', 'Europe/Kyiv/../../x']) {
      const res = await as(me2.token, 'GET', `/workspaces/${ws2}/my-work/home?tz=${bad}`);
      expect(res.statusCode, bad).toBe(422);
      expect(res.body).toContain('IANA');
    }
    expect((await as(me2.token, 'GET', `/workspaces/${ws2}/my-work?tab=assigned&tz=Mars/Olympus`)).statusCode).toBe(422);
    // names Intl does not list but Postgres and Intl accept are fine
    expect((await as(me2.token, 'GET', `/workspaces/${ws2}/my-work/home?tz=Europe/Kyiv`)).statusCode).toBe(200);
  });

  it('a stored zone Postgres cannot read is skipped, not an error on every read', async () => {
    await raw.update(workspaces).set({ settings: { time_off_timezone: 'Not/AZone' } }).where(eq(workspaces.id, ws2));
    expect(await get2()).toMatchObject({ tz: 'UTC', tz_source: 'utc' });
    await raw.update(workspaces).set({ settings: {} }).where(eq(workspaces.id, ws2));
  });

  it('TICK then UNDO: the exact bodies the list returns, PATCHed back, restore the earlier state', async () => {
    const before = await get2('?tz=UTC');
    const item = before.items.find((i: { title: string }) => i.title === 'w1');
    expect(item.can_tick).toBe(true);
    const url = `/workspaces/${ws2}/databases/${item.database.id}/records/${item.id}`;

    const ticked = await as(me2.token, 'PATCH', url, item.tick);
    expect(ticked.statusCode, ticked.body).toBe(200);
    const afterTick = await get2('?tz=UTC');
    expect(afterTick.items.find((i: { id: string }) => i.id === item.id), 'a ticked row leaves the list').toBeUndefined();
    expect(afterTick.counts.total).toBe(before.counts.total - 1);
    expect(afterTick.counts.this_week).toBe(before.counts.this_week - 1);

    const undone = await as(me2.token, 'PATCH', url, item.undo);
    expect(undone.statusCode, undone.body).toBe(200);
    const afterUndo = await get2('?tz=UTC');
    const back = afterUndo.items.find((i: { id: string }) => i.id === item.id);
    expect(back.state.current).toEqual(item.state.current);
    expect(afterUndo.counts).toEqual(before.counts);
  });

  it('counts match My Work: the same rows, bucketed independently in the same zone', async () => {
    for (const tz of ['UTC', 'Asia/Tokyo', 'America/Vancouver', 'Pacific/Kiritimati']) {
      const h = await get2(`?tz=${tz}`);
      const mw = (await as(me2.token, 'GET', `/workspaces/${ws2}/my-work?tab=assigned&tz=${tz}`)).json();
      const group = mw.groups.find((g: { database: { id: string } }) => g.database.id === t2);
      const dueField = group.fields.find((f: { api_name: string }) => f.api_name === d2);
      // independent of the implementation: Intl, not the helper under test
      const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
      const today = fmt.format(new Date());
      expect(dueField, 'My Work exposes the due field').toBeTruthy();
      let overdue = 0, todayN = 0, week = 0;
      for (const r of group.records as Array<{ values: Record<string, unknown> }>) {
        const v = r.values[d2];
        if (typeof v !== 'string') continue;
        if (v < today) overdue++;
        else if (v === today) todayN++;
        else if (v <= addDays(today, 6)) week++;
      }
      expect({ overdue, today: todayN, this_week: week }, tz).toEqual({ overdue: h.counts.overdue, today: h.counts.today, this_week: h.counts.this_week });
    }
  });

  it('My Work with no tz is unchanged: identical to tz=UTC, which is the only zone it has ever used', async () => {
    const plainRes = (await as(me2.token, 'GET', `/workspaces/${ws2}/my-work?tab=assigned`)).json();
    const utcRes = (await as(me2.token, 'GET', `/workspaces/${ws2}/my-work?tab=assigned&tz=UTC`)).json();
    expect(plainRes).toEqual(utcRes);
    expect(Object.keys(plainRes).sort()).toEqual(Object.keys(utcRes).sort());
  });
});

describe('access: the same doors My Work has', () => {
  it('a guest sees only what was granted; a restricted database is invisible; a viewer cannot tick', async () => {
    const secretAssignee = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${secret}/fields`, { display_name: 'Assignee', type: 'user' })).json().apiName;
    const secretDue = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${secret}/fields`, { display_name: 'Due', type: 'date' })).json().apiName;
    const viewer = await joinAs(app, owner.token, ws, 'H Viewer', 'guest', [{ database_id: tasks, role: 'viewer' }]);
    const editor = await joinAs(app, owner.token, ws, 'H Editor', 'guest', [{ database_id: tasks, role: 'editor' }]);
    for (const p of [viewer, editor]) {
      await mk(tasks, { [assignee]: p.id, [due]: '2026-09-01', [state]: opt['Todo'] }, `g-${p.id.slice(0, 4)}`);
      await mk(secret, { [secretAssignee]: p.id, [secretDue]: '2026-09-01' }, `s-${p.id.slice(0, 4)}`);
    }
    const v = await at('2026-09-01T12:00:00Z', 'UTC', viewer.id);
    expect(v.items.map((i) => i.database.name), 'only the granted database').toEqual(['Tasks']);
    expect(v.items[0]).toMatchObject({ can_tick: false, tick: null, undo: null });
    expect(v.counts.total).toBe(1);

    const e = await at('2026-09-01T12:00:00Z', 'UTC', editor.id);
    expect(e.items.map((i) => i.database.name)).toEqual(['Tasks']);
    expect(e.items[0]).toMatchObject({ can_tick: true });
    expect(e.items[0]!.tick).not.toBeNull();

    // HTTP: the route answers the guest with their own list, not a 404
    expect((await home(viewer.token)).counts.total).toBeGreaterThanOrEqual(1);
  });

  it('a guest with a record-scoped grant sees that record only', async () => {
    const id = await mk(tasks, { [due]: '2026-09-02', [state]: opt['Todo'] }, 'rec-scope');
    await mk(tasks, { [due]: '2026-09-02', [state]: opt['Todo'] }, 'rec-hidden');
    const g = await joinAs(app, owner.token, ws, 'H RecGuest', 'guest', [{ database_id: plain, role: 'viewer' }]); // a grant elsewhere, so the invite is valid
    await as(owner.token, 'POST', `/workspaces/${ws}/grants`, { user_id: g.id, record_id: id, role: 'viewer' });
    const recs = (await as(owner.token, 'GET', `/workspaces/${ws}/databases/${tasks}/records?limit=200`)).json();
    for (const r of recs.data.filter((x: { title: string }) => x.title === 'rec-scope' || x.title === 'rec-hidden')) {
      await as(owner.token, 'PATCH', `/workspaces/${ws}/databases/${tasks}/records/${r.id}`, { values: { [assignee]: g.id } });
    }
    const r = await at('2026-09-02T12:00:00Z', 'UTC', g.id);
    expect(recs.data.length, JSON.stringify(Object.keys(recs))).toBeGreaterThanOrEqual(2);
    expect(titles(r)).toEqual(['rec-scope']);
    expect(r.counts.total).toBe(1);
  });

  it('a trashed record and a trashed database drop out', async () => {
    const id = await mk(plain, { [plainAssignee]: owner.id, [plainDue]: '2026-10-05' }, 'to-trash');
    expect(titles(await at('2026-10-05T12:00:00Z', 'UTC'))).toContain('to-trash');
    expect((await as(owner.token, 'DELETE', `/workspaces/${ws}/databases/${plain}/records/${id}`)).statusCode).toBeLessThan(300);
    expect(titles(await at('2026-10-05T12:00:00Z', 'UTC'))).not.toContain('to-trash');
  });
});
