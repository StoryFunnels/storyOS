import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomBytes } from 'node:crypto';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { fields, selectOptions, views } from '../src/db/schema';
import { SlackUnfurlService } from '../src/integrations/slack-unfurl.service';
import { SlackSubscriptionsService } from '../src/integrations/slack-subscriptions.service';
import { MyWorkService } from '../src/search/my-work.service';

/**
 * Ticket #1453 — every place where the ORDER of fields / options / views reaches output reads them in a TOTAL order.
 *
 * `fields.position`, `select_options.position` and `views.position` are not unique (the field default is 0), so an `ORDER BY position`
 * alone still ties, and a tie is answered in whatever order the plan happens to produce: the (database_id, api_name) index
 * (alphabetical) or heap order (insertion). Which one Postgres picks flips with table statistics, so the same database exported
 * its CSV columns in two orders across an auto-ANALYZE (ticket #1449 found the same defect in `fieldDefs`).
 *
 * Every fixture below is built so that the UNORDERED answers are the WRONG one. FIVE rows share one position; they are inserted in
 * DESCENDING id order and named so the api_name index agrees with insertion order. Heap order and alphabetical order then both say
 * [t1..t5] and only an explicit (position, id) order says [t5..t1] (a position-only sort leaves the ties wherever the plan put them,
 * so it fails here too, which is the point: the tie-break is the whole fix). Nothing in here retries or sorts an answer before
 * comparing it.
 */
let app: NestFastifyApplication;
let admin: { token: string };
let adminId: string;
let db: Db;
let ws: string;

/** Past every field the API itself creates (they are numbered 0..n), so the tied rows sit at the end and the tie is the only thing under test. */
const TIED_POSITION = 500;
const PREFIXES = ['ffffffff', 'cccccccc', '88888888', '44444444', '00000000'];

/**
 * Five rows to insert IN THIS ORDER: ids descend (t1 has the highest, t5 the lowest) while the names ascend, so insertion order and
 * alphabetical order are [t1..t5] and the (position, id) order is [t5..t1]. The tail is random so a re-run against the same database
 * does not collide on the primary key; the prefix alone decides the order, and these tests rely on nothing else.
 */
function tied() {
  return PREFIXES.map((prefix, i) => ({ id: `${prefix}-0000-4000-8000-${randomBytes(6).toString('hex')}`, name: `t${i + 1}` }));
}
const EXPECTED = ['t5', 't4', 't3', 't2', 't1'];

const as = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(admin.token), payload: payload as never });

async function newDatabase(name: string): Promise<string> {
  const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id as string;
  return (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name })).json().id as string;
}

/** Five fields at ONE position, inserted t1..t5 (descending ids). Returns them in insertion order. */
async function insertTiedFields(databaseId: string, type: 'text' | 'select' | 'workflow' | 'user', namePrefix = '') {
  const rows = tied();
  for (const r of rows) {
    await db.insert(fields).values({ id: r.id, databaseId, displayName: `${namePrefix}${r.name}`, apiName: `${namePrefix}${r.name}`, type, position: TIED_POSITION });
  }
  return rows;
}

beforeAll(async () => {
  app = await createTestApp();
  db = app.get(DB);
  admin = await signUpUser(app, 'Field Order');
  adminId = (await as('GET', '/me')).json().id;
  ws = (await as('POST', '/workspaces', { name: 'Field order WS' })).json().id;
}, 120_000);
afterAll(async () => {
  await app.close();
});

describe('ticket #1453 - CSV export: the columns follow (position, id)', () => {
  it('fields at one position come out in id order, not in heap or alphabetical order', async () => {
    const databaseId = await newDatabase('Export order');
    await insertTiedFields(databaseId, 'text');

    const csv = await as('GET', `/workspaces/${ws}/databases/${databaseId}/export/csv`);
    expect(csv.statusCode).toBe(200);
    const header = csv.body.split('\n')[0]!.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
    expect(header.filter((c) => /^t[1-5]$/.test(c))).toEqual(EXPECTED);
  });
});

describe('ticket #1453 - GET database: fields and views follow (position, id)', () => {
  it('fields at one position come out in id order', async () => {
    const databaseId = await newDatabase('Introspection order');
    await insertTiedFields(databaseId, 'text');

    const body = (await as('GET', `/workspaces/${ws}/databases/${databaseId}`)).json() as { fields: Array<{ apiName: string }> };
    expect(body.fields.map((f) => f.apiName).filter((n) => /^t[1-5]$/.test(n))).toEqual(EXPECTED);
  });

  it('views at one position come out in id order', async () => {
    const databaseId = await newDatabase('Introspection view order');
    for (const r of tied()) await db.insert(views).values({ id: r.id, databaseId, type: 'table', name: `view ${r.name}`, position: TIED_POSITION });

    const body = (await as('GET', `/workspaces/${ws}/databases/${databaseId}`)).json() as { views: Array<{ name: string }> };
    expect(body.views.map((v) => v.name).filter((n) => n.startsWith('view t'))).toEqual(EXPECTED.map((n) => `view ${n}`));
  });
});

describe('ticket #1453 - My Work: dense fields, their options, and the state field it picks', () => {
  /** A database whose tied `select` fields are dense My Work fields, with five tied options on the first of them, and one record assigned to me. */
  async function seededDatabase() {
    const databaseId = await newDatabase('My Work order');
    const rows = await insertTiedFields(databaseId, 'select');
    for (const o of tied()) await db.insert(selectOptions).values({ id: o.id, fieldId: rows[0]!.id, label: `opt ${o.name}`, position: 0 });
    const assignee = (await as('POST', `/workspaces/${ws}/databases/${databaseId}/fields`, { display_name: 'Assignee', type: 'user' })).json().apiName as string;
    await as('POST', `/workspaces/${ws}/databases/${databaseId}/records`, { values: { name: 'Mine', [assignee]: adminId } });
    return { databaseId };
  }

  async function myWorkGroup(databaseId: string) {
    const res = await as('GET', `/workspaces/${ws}/my-work?tab=assigned`);
    expect(res.statusCode).toBe(200);
    const group = (res.json().groups as Array<{ database: { id: string }; fields: Array<{ api_name: string; options?: Array<{ label: string }> }> }>).find(
      (g) => g.database.id === databaseId,
    );
    expect(group, 'the database is in My Work').toBeTruthy();
    return group!;
  }

  it('the dense fields at one position are in id order', async () => {
    const { databaseId } = await seededDatabase();
    const group = await myWorkGroup(databaseId);
    expect(group.fields.map((f) => f.api_name).filter((n) => /^t[1-5]$/.test(n))).toEqual(EXPECTED);
  });

  it('the options of a dense select field at one position are in id order', async () => {
    const { databaseId } = await seededDatabase();
    const group = await myWorkGroup(databaseId);
    // t1 is the field that carries the options (rows[0] above).
    expect(group.fields.find((f) => f.api_name === 't1')!.options?.map((o) => o.label)).toEqual(EXPECTED.map((n) => `opt ${n}`));
  });

  it('the state field is the first workflow field in (position, id), and the other fields it reads come back in that order too', async () => {
    const databaseId = await newDatabase('My Work state order');
    const workflow = await insertTiedFields(databaseId, 'workflow', 'w');
    const users = await insertTiedFields(databaseId, 'user', 'u');
    const mine = app.get(MyWorkService) as unknown as {
      stateAndDue(databaseId: string): Promise<{ stateField: { id: string } | null; userFieldIds: string[] }>;
    };
    const read = await mine.stateAndDue(databaseId);
    expect(read.stateField?.id, 'the last-inserted workflow field has the lowest id of the five tied workflow fields').toBe(workflow[4]!.id);
    expect(read.userFieldIds, 'the tied user fields, lowest id first').toEqual([...users].reverse().map((u) => u.id));
  });
});

describe('ticket #1453 - Slack: the status field it reads is the first workflow field in (position, id)', () => {
  /** Five tied workflow fields, one option each, so the label read back names the field that was chosen. */
  async function tiedWorkflowFields() {
    const databaseId = await newDatabase('Slack order');
    const rows = await insertTiedFields(databaseId, 'workflow', 'w');
    const options = tied();
    const values: Record<string, unknown> = {};
    for (const [i, r] of rows.entries()) {
      await db.insert(selectOptions).values({ id: options[i]!.id, fieldId: r.id, label: `from ${r.name}`, position: 0 });
      values[r.id] = options[i]!.id;
    }
    return { databaseId, rows, values };
  }

  it('the link preview shows the state of the lowest-id workflow field', async () => {
    const { databaseId, values } = await tiedWorkflowFields();
    const unfurl = app.get(SlackUnfurlService) as unknown as { stateOf(databaseId: string, values: Record<string, unknown>): Promise<string | null> };
    expect(await unfurl.stateOf(databaseId, values)).toBe('from t5');
  });

  it('the channel subscription watches the lowest-id workflow field', async () => {
    const { databaseId, rows } = await tiedWorkflowFields();
    const subs = app.get(SlackSubscriptionsService) as unknown as { statusOf(databaseId: string): Promise<{ fieldId: string } | null> };
    expect((await subs.statusOf(databaseId))?.fieldId).toBe(rows[4]!.id);
  });
});
