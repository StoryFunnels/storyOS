import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { RecordsService } from '../src/records/records.service';

/**
 * Ticket #1449 — the key order of a record's `values` is a function of the FIELD ORDER, not of which plan Postgres picked.
 *
 * `fieldDefs()` read a database's fields with no ORDER BY, and `project()` emits `values` in the order of those defs. Postgres is free to
 * answer that query by the `(database_id, api_name)` unique index (alphabetical) or by heap order (insertion order), and it flips between
 * them when table statistics change, which autovacuum's auto-ANALYZE does on its own in the middle of a test run. So the same record
 * read twice could come back with its keys in two different orders: `pack-install-system-databases` snapshots Members as a string
 * before and after an install, and failed merge-queue runs 49944890886 and 50048155389 on exactly that: same record, same values,
 * `{email, role, active, user_id}` before and `{active, email, role, user_id}` after.
 *
 * This forces BOTH plans on purpose (a transaction-local `SET LOCAL`, so nothing leaks to other tests) instead of waiting for an
 * ANALYZE, and asserts the two reads agree and follow the fields' own positions.
 */
let app: NestFastifyApplication;
let admin: { token: string };
let db: Db;
let records: RecordsService;

const as = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(admin.token), payload: payload as never });

beforeAll(async () => {
  app = await createTestApp();
  db = app.get(DB);
  records = app.get(RecordsService);
  admin = await signUpUser(app, 'Values Key Order');
}, 120_000);
afterAll(async () => { await app.close(); });

/** `fieldDefs` on one connection with the planner pinned to a single access path. */
async function fullDefsUnder(databaseId: string, planner: 'index' | 'heap') {
  return db.transaction(async (tx) => {
    if (planner === 'index') await tx.execute(sql`set local enable_seqscan = off; set local enable_bitmapscan = off`);
    else await tx.execute(sql`set local enable_indexscan = off; set local enable_indexonlyscan = off; set local enable_bitmapscan = off`);
    return records.fieldDefs(databaseId, tx as unknown as Db);
  });
}
const defsUnder = async (databaseId: string, planner: 'index' | 'heap') => (await fullDefsUnder(databaseId, planner)).map((d) => d.api_name);

/** Members is projected in the background (its fields and the creator's row arrive after the workspace does): wait until it is whole. */
async function projectedMembers(ws: string) {
  for (let i = 0; i < 100; i++) {
    const dbs = (await as('GET', `/workspaces/${ws}/databases`)).json() as Array<{ id: string; name: string; isSystem?: boolean }>;
    const members = dbs.find((d) => d.isSystem && d.name === 'Members');
    if (members) {
      const fields = ((await as('GET', `/workspaces/${ws}/databases/${members.id}`)).json() as { fields: Array<{ apiName: string }> }).fields.map((f) => f.apiName);
      const rows = ((await as('GET', `/workspaces/${ws}/databases/${members.id}/records?limit=5`)).json() as { data: unknown[] }).data;
      if (fields.includes('user_id') && fields.includes('active') && rows.length > 0) return members;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Members was never projected');
}

describe('ticket #1449 - fieldDefs is ordered, so a record\'s values keys are too', () => {
  it('the index plan and the heap plan return the fields in the same order: the fields\' own position order', async () => {
    const ws = (await as('POST', '/workspaces', { name: `Key order ${Date.now()}` })).json().id as string;
    const members = await projectedMembers(ws);
    const detail = (await as('GET', `/workspaces/${ws}/databases/${members.id}`)).json() as { fields: Array<{ apiName: string; position: number }> };
    const byPosition = [...detail.fields].sort((a, b) => a.position - b.position).map((f) => f.apiName);

    const viaIndex = await defsUnder(members.id, 'index');
    const viaHeap = await defsUnder(members.id, 'heap');
    expect(viaHeap, 'both access paths must agree').toEqual(viaIndex);
    expect(viaIndex, 'and follow the fields\' own order, not the alphabet and not the heap').toEqual(byPosition);
  });

  it('a Members record\'s `values` keys come out in field order whichever plan read the fields', async () => {
    const ws = (await as('POST', '/workspaces', { name: `Key order rec ${Date.now()}` })).json().id as string;
    const members = await projectedMembers(ws);
    const row = (await db.query.records.findFirst({ where: (r, { eq }) => eq(r.databaseId, members.id) }))!;
    const keysUnder = async (planner: 'index' | 'heap') => Object.keys(records.project(row, await fullDefsUnder(members.id, planner)).values);
    const viaIndex = await keysUnder('index');
    const viaHeap = await keysUnder('heap');
    expect(viaHeap, 'the same stored row, projected through either plan').toEqual(viaIndex);
    expect(viaIndex, 'Members is projected Email, Role, Active, User ID in that field order').toEqual(['email', 'role', 'active', 'user_id']);
  });

  it('what the HTTP list answers matches, and is unchanged by a re-ANALYZE of the fields table', async () => {
    const ws = (await as('POST', '/workspaces', { name: `Key order http ${Date.now()}` })).json().id as string;
    const members = await projectedMembers(ws);
    const keys = async () => Object.keys((await as('GET', `/workspaces/${ws}/databases/${members.id}/records?limit=5`)).json().data[0].values);
    const before = await keys();
    await db.execute(sql`analyze fields`);
    expect(await keys(), 'the same record read again after ANALYZE').toEqual(before);
    expect(before).toEqual(['email', 'role', 'active', 'user_id']);
  });
});
