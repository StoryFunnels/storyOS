import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq, sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { joinAs } from './helpers/members';
import { authed, signUpUser } from './helpers/users';
import { records } from '../src/db/schema';

/**
 * ticket #1484 - count_records_grouped returned option ids and user ids, and nothing in one call said which label or person they were.
 *
 * What is pinned here: the key stays the raw id (so every caller written against #750 keeps working), a `label` (+ `category`) rides
 * next to it for an option, a `name` for a person and for a linked record, and `created_at` / `updated_at` group by week and month.
 * Every assertion on a name is also an assertion on who may NOT get one: a guest has no person names, and a linked record's title is
 * the one that caller may read (#884), not the stored one.
 */
let app: NestFastifyApplication;
let admin: { token: string; email: string };
let ws: string;
let space: string;

const call = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });

const grouped = async (db: string, body: unknown, token = admin.token) => {
  const res = await call(token, 'POST', `/workspaces/${ws}/databases/${db}/records/aggregate/grouped`, body);
  return { status: res.statusCode, text: res.body, body: res.json() };
};
const ok = (res: { statusCode: number; body: string }) => {
  expect(res.statusCode, res.body).toBeLessThan(300);
  return JSON.parse(res.body);
};
const newDatabase = async (name: string) => ok(await call(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name }));
const newField = async (db: string, payload: unknown) => ok(await call(admin.token, 'POST', `/workspaces/${ws}/databases/${db}/fields`, payload));
const newRecord = async (db: string, values: Record<string, unknown>) => ok(await call(admin.token, 'POST', `/workspaces/${ws}/databases/${db}/records`, { values }));
const byKey = (groups: Array<{ key: string | null; [k: string]: unknown }>) => new Map(groups.map((g) => [g.key, g]));

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'GroupedNamesAdmin');
  ws = (await call(admin.token, 'POST', '/workspaces', { name: 'Names Co' })).json().id;
  space = (await call(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
}, 120_000);

afterAll(async () => {
  await app.close();
});

describe('ticket #1484 - an option group carries its label (and category) next to the id', () => {
  it('a state: key stays the option id, label and category are added', async () => {
    const db = (await newDatabase('Issues')).id;
    const state = await newField(db, {
      display_name: 'State',
      type: 'select',
      options: [
        { label: 'Backlog', category: 'backlog' },
        { label: 'In Review', category: 'started' },
        { label: 'Shipped', category: 'completed' },
      ],
    });
    const opt = new Map<string, string>(state.options.map((o: { id: string; label: string }) => [o.label, o.id]));
    for (const [label, n] of [['Backlog', 3], ['In Review', 2], ['Shipped', 1]] as const) {
      for (let i = 0; i < n; i++) await newRecord(db, { name: `${label} ${i}`, [state.apiName]: opt.get(label) });
    }

    const { status, body } = await grouped(db, { op: 'count', group_by: state.apiName });
    expect(status).toBe(200);
    const groups = byKey(body.groups);
    // exact objects, so a dropped key, a renamed key or a stray extra field all fail
    expect(groups.get(opt.get('Backlog')!)).toEqual({ key: opt.get('Backlog'), label: 'Backlog', category: 'backlog', value: 3 });
    expect(groups.get(opt.get('In Review')!)).toEqual({ key: opt.get('In Review'), label: 'In Review', category: 'started', value: 2 });
    expect(groups.get(opt.get('Shipped')!)).toEqual({ key: opt.get('Shipped'), label: 'Shipped', category: 'completed', value: 1 });
  });

  it('a plain select option has a label and no category field at all', async () => {
    const db = (await newDatabase('Plain')).id;
    const kind = await newField(db, { display_name: 'Kind', type: 'select', options: [{ label: 'Bug' }, { label: 'Chore' }] });
    const bug = kind.options.find((o: { label: string }) => o.label === 'Bug').id;
    await newRecord(db, { name: 'a', [kind.apiName]: bug });
    await newRecord(db, { name: 'b' });
    const { body } = await grouped(db, { op: 'count', group_by: kind.apiName });
    const groups = byKey(body.groups);
    expect(groups.get(bug)).toEqual({ key: bug, label: 'Bug', value: 1 });
    // the no-value group has nothing to name and is not given something invented
    expect(groups.get(null)).toEqual({ key: null, value: 1 });
    expect(body.groups).toHaveLength(2);
  });

  it('a workflow field, and a multi_select (one group per option)', async () => {
    const db = (await newDatabase('Wf')).id;
    const wf = await newField(db, { display_name: 'Status', type: 'workflow', options: [{ label: 'Todo' }, { label: 'Done' }] });
    const tags = await newField(db, { display_name: 'Tags', type: 'multi_select', options: [{ label: 'red' }, { label: 'blue' }] });
    const id = (f: { options: Array<{ id: string; label: string }> }, label: string) => f.options.find((o) => o.label === label)!.id;
    await newRecord(db, { name: 'one', [wf.apiName]: id(wf, 'Todo'), [tags.apiName]: [id(tags, 'red'), id(tags, 'blue')] });
    await newRecord(db, { name: 'two', [wf.apiName]: id(wf, 'Done'), [tags.apiName]: [id(tags, 'red')] });

    const wfGroups = byKey((await grouped(db, { op: 'count', group_by: wf.apiName })).body.groups);
    expect(wfGroups.get(id(wf, 'Todo'))).toMatchObject({ key: id(wf, 'Todo'), label: 'Todo', value: 1 });
    expect(wfGroups.get(id(wf, 'Done'))).toMatchObject({ key: id(wf, 'Done'), label: 'Done', value: 1 });
    // a workflow option always has a category, and it is the one the field reports
    const todoCategory = wf.options.find((o: { label: string }) => o.label === 'Todo').category;
    expect(todoCategory).toBeTruthy();
    expect(wfGroups.get(id(wf, 'Todo'))!.category).toBe(todoCategory);

    const tagGroups = byKey((await grouped(db, { op: 'count', group_by: tags.apiName })).body.groups);
    expect(tagGroups.get(id(tags, 'red'))).toEqual({ key: id(tags, 'red'), label: 'red', value: 2 });
    expect(tagGroups.get(id(tags, 'blue'))).toEqual({ key: id(tags, 'blue'), label: 'blue', value: 1 });
  });

  it('a record holding an option id that no longer exists is a group with its key and no label', async () => {
    const db = (await newDatabase('Stale')).id;
    const kind = await newField(db, { display_name: 'Kind', type: 'select', options: [{ label: 'Keep' }] });
    const rec = await newRecord(db, { name: 'x' });
    const orphan = '11111111-2222-4333-8444-555555555555';
    // written straight to the row: the API refuses an unknown option, which is exactly why a dangling id can only get here by deletion
    await app.get<Db>(DB).update(records).set({ values: sql`jsonb_build_object(${kind.id}::text, ${orphan}::text)` }).where(eq(records.id, rec.id));
    const { body } = await grouped(db, { op: 'count', group_by: kind.apiName });
    expect(body.groups).toEqual([{ key: orphan, value: 1 }]);
  });
});

describe('ticket #1484 - a person group carries a name, for the caller who may list members', () => {
  let db: string;
  let ownerField: string;
  let ada: { id: string; token: string };
  let guest: { id: string; token: string };

  beforeAll(async () => {
    db = (await newDatabase('Assigned')).id;
    ada = await joinAs(app, admin.token, ws, 'Ada Lovelace', 'member');
    guest = await joinAs(app, admin.token, ws, 'Grace Guest', 'guest', [{ database_id: db, role: 'viewer' }]);
    ownerField = (await newField(db, { display_name: 'Owner', type: 'user' })).apiName;
    await newRecord(db, { name: 'r1', [ownerField]: ada.id });
    await newRecord(db, { name: 'r2', [ownerField]: ada.id });
    await newRecord(db, { name: 'r3' });
  }, 60_000);

  it('the key is still the user id; the name is added', async () => {
    const { status, body } = await grouped(db, { op: 'count', group_by: ownerField });
    expect(status).toBe(200);
    expect(byKey(body.groups).get(ada.id)).toEqual({ key: ada.id, name: 'Ada Lovelace', value: 2 });
    expect(byKey(body.groups).get(null)).toEqual({ key: null, value: 1 });
  });

  it('a member gets the same names', async () => {
    const { body } = await grouped(db, { op: 'count', group_by: ownerField }, ada.token);
    expect(byKey(body.groups).get(ada.id)).toMatchObject({ name: 'Ada Lovelace' });
  });

  it('a guest gets the counts and the id, and no person name anywhere in the response', async () => {
    const { status, body, text } = await grouped(db, { op: 'count', group_by: ownerField }, guest.token);
    expect(status).toBe(200);
    expect(byKey(body.groups).get(ada.id)).toEqual({ key: ada.id, value: 2 });
    expect(text).not.toContain('Ada');
    expect(text).not.toContain('Lovelace');
  });
});

describe('ticket #1484 - a relation group carries the linked record\'s name, as that caller may read it', () => {
  let orders: string;
  let invoices: string;
  let invoiceField: string;
  let invoiceA: string;
  let invoiceB: string;
  let guest: { id: string; token: string };
  const SECRET = 'cfo@hidden-customer.example';

  beforeAll(async () => {
    const customers = (await newDatabase('Customers')).id;
    invoices = (await newDatabase('Invoices')).id;
    orders = (await newDatabase('Orders')).id;
    const email = await newField(customers, { display_name: 'Email', type: 'text' });
    // Invoices -> Customers, and a lookup of the email, so a COMPUTED invoice title reads a database a guest may not
    const toCustomer = ok(await call(admin.token, 'POST', `/workspaces/${ws}/relations`, {
      database_a_id: invoices, database_b_id: customers, cardinality: 'one_to_many', field_a_name: 'Customer', field_b_name: 'Invoices',
    }));
    await newField(invoices, { display_name: 'Cust Email', type: 'lookup', config: { relation_field_id: toCustomer.field_a.id, target_field_api_name: email.apiName } });
    const titleField = ok(await call(admin.token, 'GET', `/workspaces/${ws}/databases/${invoices}`)).fields.find((f: { type: string }) => f.type === 'title');
    ok(await call(admin.token, 'PATCH', `/workspaces/${ws}/databases/${invoices}/fields/${titleField.id}`, {
      config: { name_mode: 'computed', source: 'concat("Invoice to ", {Cust Email})' },
    }));
    const customer = await newRecord(customers, { name: 'Hidden Holdings', [email.apiName]: SECRET });
    invoiceA = (await newRecord(invoices, {})).id;
    invoiceB = (await newRecord(invoices, {})).id;
    ok(await call(admin.token, 'PUT', `/workspaces/${ws}/databases/${invoices}/records/${invoiceA}/links/${toCustomer.field_a.id}`, { record_ids: [customer.id] }));
    // Orders -> Invoices: each order has ONE invoice (the single side), so Orders can group by it
    const toInvoice = ok(await call(admin.token, 'POST', `/workspaces/${ws}/relations`, {
      database_a_id: orders, database_b_id: invoices, cardinality: 'one_to_many', field_a_name: 'Invoice', field_b_name: 'Orders',
    }));
    invoiceField = toInvoice.field_a.api_name;
    const link = async (invoice: string, n: number) => {
      for (let i = 0; i < n; i++) {
        const o = await newRecord(orders, { name: `order ${invoice.slice(0, 4)} ${i}` });
        ok(await call(admin.token, 'POST', `/workspaces/${ws}/databases/${orders}/records/${o.id}/links/${invoiceField}`, { record_ids: [invoice] }));
      }
    };
    await link(invoiceA, 2);
    await link(invoiceB, 1);
    await newRecord(orders, { name: 'no invoice' });
    // wait for the computed title to settle for the owner
    for (let i = 0; i < 60; i++) {
      const t = ok(await call(admin.token, 'GET', `/workspaces/${ws}/databases/${invoices}/records/${invoiceA}`)).title;
      if (t === `Invoice to ${SECRET}`) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    guest = await joinAs(app, admin.token, ws, 'Order Guest', 'guest', [
      { database_id: orders, role: 'viewer' },
      { database_id: invoices, role: 'viewer' },
    ]);
  }, 120_000);

  it('the owner gets the linked record\'s full title as `name`, key unchanged', async () => {
    const { status, body } = await grouped(orders, { op: 'count', group_by: invoiceField });
    expect(status).toBe(200);
    const groups = byKey(body.groups);
    expect(groups.get(invoiceA)).toEqual({ key: invoiceA, name: `Invoice to ${SECRET}`, value: 2 });
    expect(groups.get(invoiceB)).toMatchObject({ key: invoiceB, value: 1 });
    expect(groups.get(null)).toEqual({ key: null, value: 1 });
  });

  it('a guest who reads both databases gets the title THEY may read, never the hidden address', async () => {
    const { status, body, text } = await grouped(orders, { op: 'count', group_by: invoiceField }, guest.token);
    expect(status).toBe(200);
    expect(byKey(body.groups).get(invoiceA)).toEqual({ key: invoiceA, name: 'Invoice to —', value: 2 });
    for (const needle of [SECRET, 'hidden-customer', 'Hidden Holdings']) expect(text).not.toContain(needle);
  });

  it('a guest who cannot read the linked database cannot group by the relation at all, and the refusal names nothing', async () => {
    const lonely = await joinAs(app, admin.token, ws, 'Orders Only', 'guest', [{ database_id: orders, role: 'viewer' }]);
    const { status, text } = await grouped(orders, { op: 'count', group_by: invoiceField }, lonely.token);
    expect(status).toBe(422);
    for (const needle of [SECRET, 'Invoice to', 'Hidden']) expect(text).not.toContain(needle);
  });

  it('a linked record that has been deleted keeps its key and gets no name', async () => {
    // soft-deleted in place, the link row left behind, so the group is still there to be named
    await app.get<Db>(DB).update(records).set({ deletedAt: new Date() }).where(eq(records.id, invoiceB));
    const { body } = await grouped(orders, { op: 'count', group_by: invoiceField });
    expect(byKey(body.groups).get(invoiceB)).toEqual({ key: invoiceB, value: 1 });
    expect(byKey(body.groups).get(invoiceA)).toMatchObject({ name: `Invoice to ${SECRET}` });
  });
});

describe('ticket #1484 - created_at and updated_at group by week and month (UTC)', () => {
  let db: string;
  const setCreated = async (id: string, iso: string) => {
    await app.get<Db>(DB).update(records).set({ createdAt: new Date(iso) }).where(eq(records.id, id));
  };
  const setUpdated = async (id: string, iso: string) => {
    await app.get<Db>(DB).update(records).set({ updatedAt: new Date(iso) }).where(eq(records.id, id));
  };

  // Hand-computed. 2026-01-05 is a Monday (2026-01-01 is a Thursday), so ISO weeks start 2025-12-29, 2026-01-05, 2026-01-12.
  const CREATED = [
    ['2025-12-31T23:59:59Z', '2025-12-29', '2025-12-01'], // Wednesday: the week began in the previous year and month
    ['2026-01-04T23:59:59Z', '2025-12-29', '2026-01-01'], // Sunday 23:59:59 UTC: still the week of 12-29
    ['2026-01-05T00:00:00Z', '2026-01-05', '2026-01-01'], // Monday 00:00:00 UTC: the first instant of the next week
    ['2026-01-11T12:00:00Z', '2026-01-05', '2026-01-01'], // Sunday
    ['2026-01-12T00:00:00Z', '2026-01-12', '2026-01-01'], // Monday
    ['2026-01-31T23:59:59Z', '2026-01-26', '2026-01-01'], // last second of January (a Saturday; its Monday is 01-26)
    ['2026-02-01T00:00:00Z', '2026-01-26', '2026-02-01'], // first second of February (a Sunday)
  ] as const;

  beforeAll(async () => {
    db = (await newDatabase('Timeline')).id;
    for (const [i, [iso]] of CREATED.entries()) {
      const rec = await newRecord(db, { name: `r${i}` });
      await setCreated(rec.id, iso);
      await setUpdated(rec.id, iso === CREATED[0][0] ? '2026-03-02T00:00:00Z' : '2026-02-15T10:00:00Z');
    }
  }, 60_000);

  const tally = (groups: Array<{ key: string | null; value: number | null }>) => Object.fromEntries(groups.map((g) => [String(g.key), g.value]));

  it('by week: the key is the ISO Monday, and a Sunday-night and a Monday-midnight record fall in different weeks', async () => {
    const { status, body } = await grouped(db, { op: 'count', group_by: 'created_at', group_by_granularity: 'week' });
    expect(status).toBe(200);
    expect(body.group_by).toBe('created_at');
    expect(tally(body.groups)).toEqual({ '2025-12-29': 2, '2026-01-05': 2, '2026-01-12': 1, '2026-01-26': 2 });
  });

  it('by month: the key is the first of the month, and the last second of January stays in January', async () => {
    const { body } = await grouped(db, { op: 'count', group_by: 'created_at', group_by_granularity: 'month' });
    expect(tally(body.groups)).toEqual({ '2025-12-01': 1, '2026-01-01': 5, '2026-02-01': 1 });
  });

  it('updated_at groups on its own column, not created_at', async () => {
    const { body } = await grouped(db, { op: 'count', group_by: 'updated_at', group_by_granularity: 'month' });
    expect(tally(body.groups)).toEqual({ '2026-02-01': 6, '2026-03-01': 1 });
    const weeks = await grouped(db, { op: 'count', group_by: 'updated_at', group_by_granularity: 'week' });
    // 2026-03-02 is a Monday; 2026-02-15 is a Sunday whose Monday is 2026-02-09
    expect(tally(weeks.body.groups)).toEqual({ '2026-02-09': 6, '2026-03-02': 1 });
  });

  it('a group carries only key and value: a timestamp bucket has nothing to name', async () => {
    const { body } = await grouped(db, { op: 'count', group_by: 'created_at', group_by_granularity: 'month' });
    for (const g of body.groups) expect(Object.keys(g).sort()).toEqual(['key', 'value']);
  });

  it('quarter and year work too, and the filter still narrows what is counted', async () => {
    const q = await grouped(db, { op: 'count', group_by: 'created_at', group_by_granularity: 'quarter' });
    expect(tally(q.body.groups)).toEqual({ '2025-10-01': 1, '2026-01-01': 6 });
    const y = await grouped(db, { op: 'count', group_by: 'created_at', group_by_granularity: 'year' });
    expect(tally(y.body.groups)).toEqual({ '2025-01-01': 1, '2026-01-01': 6 });
    const filtered = await grouped(db, { op: 'count', group_by: 'created_at', group_by_granularity: 'month', q: 'r0' });
    expect(tally(filtered.body.groups)).toEqual({ '2025-12-01': 1 });
  });

  it('grouping by created_at without a granularity is refused, naming what is missing', async () => {
    const { status, text } = await grouped(db, { op: 'count', group_by: 'created_at' });
    expect(status).toBe(422);
    expect(text).toContain('group_by_granularity');
  });

  it('created_by is still not groupable (only the two timestamps were added)', async () => {
    const { status, text } = await grouped(db, { op: 'count', group_by: 'created_by' });
    expect(status).toBe(422);
    expect(text).toContain('cannot group by');
  });

  it('a record-scoped guest counts only the records they can read, per week', async () => {
    const visible = (await call(admin.token, 'POST', `/workspaces/${ws}/databases/${db}/records/query`, { limit: 1, sorts: [{ field: 'created_at', direction: 'asc' }] })).json().data[0];
    const guest = await signUpUser(app, 'Timeline Guest');
    const invite = await call(admin.token, 'POST', `/workspaces/${ws}/invites`, { email: guest.email, role: 'guest', grants: [{ record_id: visible.id, role: 'viewer' }] });
    const token = new URL(invite.json().accept_url).searchParams.get('token')!;
    await call(guest.token, 'POST', '/invites/accept', { token });
    const { status, body } = await grouped(db, { op: 'count', group_by: 'created_at', group_by_granularity: 'week' }, guest.token);
    expect(status).toBe(200);
    expect(tally(body.groups)).toEqual({ '2025-12-29': 1 });
  });
});
