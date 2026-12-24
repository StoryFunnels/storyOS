import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import { recentOpens, records } from '../src/db/schema';
import { RECENT_OPENS_KEEP } from '../src/recent-opens/recent-opens.service';

/**
 * Ticket #1550 - Home reads on a workspace shaped like a real one: 36 databases, ~60 records each, most assigned to me and dated around
 * today. Two jobs:
 *   1. The number of SQL statements must NOT grow with the number of databases (no N+1): the same request on 6 databases and on 36 issues
 *      the same number of statements. This is the assertion; it cannot flake.
 *   2. The wall-clock time of each endpoint is MEASURED and printed (and written to HOME_API_TIMINGS if set), with only a generous ceiling
 *      asserted: a timing assertion tight enough to catch a regression would flake on a busy CI box.
 */
const { db: raw } = connectTestDb();
let app: NestFastifyApplication;
const DBS = 36;
const PER_DB = 60;
let admin: { token: string; id: string };
let member: { token: string; id: string };
let guest: { token: string; id: string };
let ws: string;
let space: string;
const as = (token: string, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);

let counting = 0;
const original = pg.Client.prototype.query;
function startCounting() {
  counting = 0;
  (pg.Client.prototype as unknown as { query: unknown }).query = function (this: unknown, ...args: unknown[]) {
    counting++;
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  };
}
function stopCounting() {
  (pg.Client.prototype as unknown as { query: unknown }).query = original;
  return counting;
}
async function measure(label: string, token: string, method: string, url: string, payload?: unknown) {
  await as(token, method, url, payload); // warm: first call pays for plan caches and lazy imports
  const times: number[] = [];
  let queries = 0;
  for (let i = 0; i < 5; i++) {
    startCounting();
    const t0 = performance.now();
    const res = await as(token, method, url, payload);
    times.push(performance.now() - t0);
    queries = stopCounting();
    expect(res.statusCode, `${label}: ${res.body.slice(0, 200)}`).toBeLessThan(300);
  }
  times.sort((a, b) => a - b);
  const median = times[2]!;
  results[label] = { ms_median: Math.round(median * 10) / 10, ms_max: Math.round(times[4]! * 10) / 10, sql_statements: queries };
  return { median, queries };
}
const results: Record<string, { ms_median: number; ms_max: number; sql_statements: number }> = {};

async function buildDatabases(count: number, tag: string, ownerId: string) {
  const out: Array<{ id: string; assignee: string; due: string; state: string }> = [];
  for (let i = 0; i < count; i++) {
    const id = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: `${tag} ${i}` })).json().id as string;
    const assignee = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${id}/fields`, { display_name: 'Assignee', type: 'user' })).json().apiName as string;
    const st = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${id}/fields`, { display_name: 'State', type: 'workflow', options: [{ label: 'Todo' }, { label: 'Done' }] })).json();
    const due = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${id}/fields`, { display_name: 'Due date', type: 'date' })).json().apiName as string;
    out.push({ id, assignee, due, state: st.apiName });
    // ~60 records straight into the table: the route's cost is what is measured, not 2000 sign-ups
    const fieldRows = (await raw.query.fields.findMany({ where: (f, { eq }) => eq(f.databaseId, id) })) as Array<{ id: string; apiName: string }>;
    const fid = Object.fromEntries(fieldRows.map((f) => [f.apiName, f.id]));
    const opts = Object.fromEntries(st.options.map((o: { label: string; id: string }) => [o.label, o.id]));
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    await raw.insert(records).values(
      Array.from({ length: PER_DB }, (_, n) => ({
        databaseId: id,
        title: `${tag} ${i} rec ${n}`,
        number: n + 1,
        position: `a${String(n).padStart(4, '0')}`,
        values: { [fid[assignee]!]: ownerId, [fid[st.apiName]!]: n % 5 === 0 ? opts['Done'] : opts['Todo'], [fid[due]!]: day((n % 20) - 8) },
      })),
    );
  }
  return out;
}

beforeAll(async () => {
  app = await createTestApp();
  const o = await signUpUser(app, 'P Admin');
  admin = { token: o.token, id: (await as(o.token, 'GET', '/me')).json().id };
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'P WS' })).json().id;
  space = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  member = await joinAs(app, admin.token, ws, 'P Member', 'member');
}, 120_000);
afterAll(async () => {
  stopCounting();
  if (process.env['HOME_API_TIMINGS']) writeFileSync(process.env['HOME_API_TIMINGS'], JSON.stringify(results, null, 2));
  console.log(`HOME API TIMINGS (${DBS} databases x ${PER_DB} records)\n${JSON.stringify(results, null, 2)}`);
  await app.close();
});

describe(`Home reads on ${DBS} databases`, () => {
  it('Home due: the statement count is the same on 6 databases as on 36 (no N+1), and it is fast', async () => {
    const first = await buildDatabases(6, 'Small', admin.id);
    const small = await measure('home_due (6 databases, admin)', admin.token, 'GET', `/workspaces/${ws}/my-work/home?tz=America/Vancouver`);
    const smallMyWork = await measure('my_work assigned (6 databases, admin) - baseline', admin.token, 'GET', `/workspaces/${ws}/my-work?tab=assigned&tz=America/Vancouver`);
    expect(first).toHaveLength(6);

    await buildDatabases(DBS - 6, 'Large', admin.id);
    const big = await measure('home_due (36 databases, admin)', admin.token, 'GET', `/workspaces/${ws}/my-work/home?tz=America/Vancouver`);
    const bigMyWork = await measure('my_work assigned (36 databases, admin) - baseline', admin.token, 'GET', `/workspaces/${ws}/my-work?tab=assigned&tz=America/Vancouver`);
    expect(big.queries, 'Home due issues the same number of statements however many databases there are').toBe(small.queries);
    expect(big.median, 'a generous ceiling, not a benchmark').toBeLessThan(3000);
    // My Work is the baseline the home list shares its rules with; it is allowed to grow with databases, Home is not
    expect(bigMyWork.queries).toBeGreaterThanOrEqual(smallMyWork.queries);
    const res = (await as(admin.token, 'GET', `/workspaces/${ws}/my-work/home?tz=America/Vancouver&limit=100`)).json();
    expect(res.counts.total).toBeGreaterThan(36 * 20);
    expect(res.items.length).toBe(100);
    expect(res.truncated).toBe(true);
  }, 300_000);

  it('Home due for a member who holds grants and for a guest (the access narrowing runs per database for a guest only)', async () => {
    const dbs = (await raw.query.databases.findMany({ where: (d, { eq }) => eq(d.workspaceId, ws), columns: { id: true, name: true } })).filter((d) => d.name.startsWith('Large'));
    const g = await joinAs(app, admin.token, ws, 'P Guest', 'guest', [{ database_id: dbs[0]!.id, role: 'viewer' }]);
    guest = g;
    const m = await measure('home_due (36 databases, member with nothing assigned)', member.token, 'GET', `/workspaces/${ws}/my-work/home?tz=Europe/Kyiv`);
    const gm = await measure('home_due (36 databases, guest with 1 database)', guest.token, 'GET', `/workspaces/${ws}/my-work/home?tz=Europe/Kyiv`);
    expect(m.median).toBeLessThan(3000);
    expect(gm.median).toBeLessThan(3000);
  }, 120_000);

  it('Recently opened: list with a full 50 entries, and the throttled write', async () => {
    const mine = (await raw.query.databases.findMany({ where: (d, { eq }) => eq(d.workspaceId, ws), columns: { id: true } })).map((d) => d.id);
    const some = await raw.query.records.findMany({ where: (r, { inArray }) => inArray(r.databaseId, mine), columns: { id: true }, limit: RECENT_OPENS_KEEP });
    expect(some).toHaveLength(RECENT_OPENS_KEEP);
    await raw.insert(recentOpens).values(some.map((r, i) => ({ workspaceId: ws, userId: admin.id, kind: 'record', targetId: r.id, openedAt: new Date(Date.now() - (i + 1) * 3_600_000) })));
    const l = await measure(`recent_opened list (${RECENT_OPENS_KEEP} entries, limit 50)`, admin.token, 'GET', `/workspaces/${ws}/recent/opened?limit=50`);
    const l10 = await measure('recent_opened list (50 stored, default limit 10)', admin.token, 'GET', `/workspaces/${ws}/recent/opened`);
    const w = await measure('recent_opened POST (a repeat inside the throttle window: no write)', admin.token, 'POST', `/workspaces/${ws}/recent/opened`, { kind: 'record', id: some[0]!.id });
    expect(l.median).toBeLessThan(3000);
    expect(l10.median).toBeLessThan(3000);
    expect(w.median).toBeLessThan(3000);
    // the list resolves by KIND, not by entry: 50 records cost the same statements as 5
    startCounting();
    expect((await as(admin.token, 'GET', `/workspaces/${ws}/recent/opened?limit=50`)).statusCode).toBe(200);
    const fifty = stopCounting();
    await raw.delete(recentOpens).where(eq(recentOpens.workspaceId, ws));
    await raw.insert(recentOpens).values(some.slice(0, 5).map((r) => ({ workspaceId: ws, userId: admin.id, kind: 'record', targetId: r.id })));
    startCounting();
    expect((await as(admin.token, 'GET', `/workspaces/${ws}/recent/opened?limit=50`)).statusCode).toBe(200);
    const five = stopCounting();
    expect(fifty, '50 entries cost the same statements as 5: batched per kind').toBe(five);
  }, 120_000);
});
