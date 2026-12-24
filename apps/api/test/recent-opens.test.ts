import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import { activityEvents, recentOpens, records } from '../src/db/schema';
import { RECENT_OPENS_KEEP, RECENT_OPENS_THROTTLE_MINUTES } from '../src/recent-opens/recent-opens.service';

/**
 * Ticket #1550 - the places a person OPENED last (Home's "recently used"): `POST` / `GET /workspaces/:ws/recent/opened`.
 *
 * `GET /recent` already answers "what did I CHANGE". This is "what did I OPEN", and the rules that matter are the ones a bug here breaks
 * silently: it is private from everyone (admins included), it only ever shows what the viewer can read NOW, and one stale entry never
 * costs the whole list.
 */
const { db: raw } = connectTestDb();
let app: NestFastifyApplication;
let admin: { token: string; id: string };
let ws: string, space: string, dbA: string, dbB: string;
let recA1: string, recA2: string;
const as = (token: string, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const base = () => `/workspaces/${ws}/recent/opened`;
const open = (token: string, kind: string, id: string) => as(token, 'POST', base(), { kind, id });
const list = async (token: string, qs = '') => {
  const res = await as(token, 'GET', `${base()}${qs}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().items as Array<{ kind: string; id: string; name: string; database: { id: string; name: string } | null; space: { id: string; name: string }; opened_at: string; number: number | null; view_type: string | null }>;
};
const keys = (items: Array<{ kind: string; id: string }>) => items.map((i) => `${i.kind}:${i.id}`);
const stored = (userId: string) => raw.select().from(recentOpens).where(and(eq(recentOpens.workspaceId, ws), eq(recentOpens.userId, userId)));
const age = (userId: string, kind: string, id: string, minutes: number) =>
  raw.execute(sql`UPDATE recent_opens SET opened_at = now() - make_interval(mins => ${minutes}) WHERE workspace_id = ${ws}::uuid AND user_id = ${userId} AND kind = ${kind} AND target_id = ${id}::uuid`);
const mkRec = async (db: string, name: string, token = admin.token) => {
  const res = await as(token, 'POST', `/workspaces/${ws}/databases/${db}/records`, { values: { name } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
const clear = (userId: string) => raw.delete(recentOpens).where(and(eq(recentOpens.workspaceId, ws), eq(recentOpens.userId, userId)));

beforeAll(async () => {
  app = await createTestApp();
  const o = await signUpUser(app, 'R Admin');
  admin = { token: o.token, id: (await as(o.token, 'GET', '/me')).json().id };
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'R WS' })).json().id;
  space = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  dbA = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Alpha' })).json().id;
  dbB = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Beta' })).json().id;
  recA1 = await mkRec(dbA, 'First');
  recA2 = await mkRec(dbA, 'Second');
}, 120_000);
afterAll(async () => {
  await app.close();
});

describe('opening a place puts it first, once', () => {
  it('a database, a view, a document and a record: each lands first, with live names and where it lives', async () => {
    await clear(admin.id);
    const view = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${dbA}/views`, { name: 'Board', type: 'table', config: { sorts: [], hidden_field_ids: [], card_field_ids: [], column_widths: {} } })).json();
    const doc = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces/${space}/documents`, { title: 'Plan' })).json();
    const places = [['database', dbA], ['view', view.id], ['document', doc.id], ['record', recA1]] as const;
    for (const [kind, id] of places) {
      const res = await open(admin.token, kind, id);
      expect(res.statusCode, `${kind}: ${res.body}`).toBe(200);
      expect(res.json()).toEqual({ recorded: true });
      expect(keys(await list(admin.token))[0], `${kind} is first`).toBe(`${kind}:${id}`);
    }
    const items = await list(admin.token);
    expect(keys(items)).toEqual(['record', 'document', 'view', 'database'].map((k) => `${k}:${places.find((p) => p[0] === k)![1]}`));
    const byKind = Object.fromEntries(items.map((i) => [i.kind, i]));
    expect(byKind['database']).toMatchObject({ name: 'Alpha', database: null, space: { id: space } });
    expect(byKind['view']).toMatchObject({ name: 'Board', view_type: 'table', database: { id: dbA, name: 'Alpha' } });
    expect(byKind['document']).toMatchObject({ name: 'Plan', database: null, space: { id: space } });
    expect(byKind['record']).toMatchObject({ name: 'First', database: { id: dbA, name: 'Alpha' }, number: expect.any(Number) });
    expect(byKind['record']!.space.name).toBeTruthy();
  });

  it('opening the same place again adds no second entry (one row per person and place)', async () => {
    await clear(admin.id);
    await open(admin.token, 'record', recA1);
    await open(admin.token, 'database', dbB);
    await age(admin.id, 'record', recA1, RECENT_OPENS_THROTTLE_MINUTES + 1);
    await open(admin.token, 'record', recA1);
    const items = await list(admin.token);
    expect(keys(items)).toEqual([`record:${recA1}`, `database:${dbB}`]);
    expect(await stored(admin.id)).toHaveLength(2);
  });

  it('names are read live, never stored: a rename shows at once; the row holds no name', async () => {
    await clear(admin.id);
    const id = await mkRec(dbA, 'Before');
    await open(admin.token, 'record', id);
    expect((await list(admin.token))[0]!.name).toBe('Before');
    expect((await as(admin.token, 'PATCH', `/workspaces/${ws}/databases/${dbA}/records/${id}`, { values: { name: 'After' } })).statusCode).toBe(200);
    expect((await list(admin.token))[0]!.name).toBe('After');
    expect(Object.keys((await stored(admin.id))[0]!).sort()).toEqual(['kind', 'openedAt', 'targetId', 'userId', 'workspaceId']);
  });

  it('limit: default 10, at most 50, at least 1', async () => {
    await clear(admin.id);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await mkRec(dbB, `lim-${i}`));
    for (const id of ids) await open(admin.token, 'record', id);
    expect(await list(admin.token)).toHaveLength(10);
    expect(await list(admin.token, '?limit=12')).toHaveLength(12);
    expect(await list(admin.token, '?limit=3')).toHaveLength(3);
    expect(await list(admin.token, '?limit=0')).toHaveLength(1);
    expect(await list(admin.token, '?limit=100000')).toHaveLength(12);
    expect(await list(admin.token, '?limit=banana')).toHaveLength(10);
  });

  it('rejects an unknown kind and a malformed id with 422, and an unknown place with 404 (nothing stored)', async () => {
    await clear(admin.id);
    expect((await as(admin.token, 'POST', base(), { kind: 'space', id: space })).statusCode).toBe(422);
    expect((await as(admin.token, 'POST', base(), { kind: 'record', id: 'nope' })).statusCode).toBe(422);
    expect((await open(admin.token, 'record', '00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect(await stored(admin.id)).toHaveLength(0);
  });
});

describe('the write throttle: not a write per page view', () => {
  it(`skips a repeat of the NEWEST place inside ${RECENT_OPENS_THROTTLE_MINUTES} minutes (recorded: false, row untouched)`, async () => {
    await clear(admin.id);
    expect((await open(admin.token, 'record', recA1)).json()).toEqual({ recorded: true });
    const [before] = await stored(admin.id);
    for (let i = 0; i < 3; i++) expect((await open(admin.token, 'record', recA1)).json()).toEqual({ recorded: false });
    const [after] = await stored(admin.id);
    expect(after!.openedAt.getTime(), 'a skipped open leaves the timestamp alone').toBe(before!.openedAt.getTime());
  });

  it('writes when the stored opening is older than the window', async () => {
    await clear(admin.id);
    await open(admin.token, 'record', recA1);
    await age(admin.id, 'record', recA1, RECENT_OPENS_THROTTLE_MINUTES + 1);
    const [aged] = await stored(admin.id);
    expect((await open(admin.token, 'record', recA1)).json()).toEqual({ recorded: true });
    expect((await stored(admin.id))[0]!.openedAt.getTime()).toBeGreaterThan(aged!.openedAt.getTime());
  });

  it('does NOT skip when the place is young but no longer the newest: A, B, A puts A back on top', async () => {
    await clear(admin.id);
    await open(admin.token, 'record', recA1);
    await new Promise((r) => setTimeout(r, 15));
    await open(admin.token, 'record', recA2);
    await new Promise((r) => setTimeout(r, 15));
    expect((await open(admin.token, 'record', recA1)).json()).toEqual({ recorded: true });
    expect(keys(await list(admin.token))).toEqual([`record:${recA1}`, `record:${recA2}`]);
  });

  it('the throttle is per person: another member opening the same place still records', async () => {
    const m = await joinAs(app, admin.token, ws, 'R Throttle', 'member');
    await clear(admin.id);
    await open(admin.token, 'record', recA1);
    expect((await open(m.token, 'record', recA1)).json()).toEqual({ recorded: true });
  });
});

describe('the cap: the newest RECENT_OPENS_KEEP places, the rest pruned', () => {
  it(`keeps ${RECENT_OPENS_KEEP}, drops the oldest, and prunes only the caller's own rows`, async () => {
    const bystander = await joinAs(app, admin.token, ws, 'R Bystander', 'member');
    await clear(admin.id);
    await clear(bystander.id);
    const ids: string[] = [];
    // 52 rows inserted straight, oldest first - the route's job is the prune, not 52 slow sign-ups
    for (let i = 0; i < RECENT_OPENS_KEEP + 2; i++) ids.push(await mkRec(dbB, `cap-${i}`));
    await raw.insert(recentOpens).values(ids.map((id, i) => ({ workspaceId: ws, userId: admin.id, kind: 'record', targetId: id, openedAt: new Date(Date.now() - (ids.length - i) * 60_000 * 10) })));
    await open(bystander.token, 'record', ids[0]!);
    // one more real open triggers the prune
    const extra = await mkRec(dbB, 'cap-extra');
    expect((await open(admin.token, 'record', extra)).json()).toEqual({ recorded: true });
    const rows = await stored(admin.id);
    expect(rows).toHaveLength(RECENT_OPENS_KEEP);
    const kept = new Set(rows.map((r) => r.targetId));
    expect(kept.has(extra), 'the newest survives').toBe(true);
    expect(kept.has(ids[0]!), 'the oldest was pruned').toBe(false);
    expect(kept.has(ids[2]!), 'the third oldest was pruned (52 + 1 - 50 = 3 went)').toBe(false);
    expect(kept.has(ids[3]!), 'the fourth oldest is the oldest kept').toBe(true);
    expect(await stored(bystander.id), 'someone else\'s list is not pruned by mine').toHaveLength(1);
  });
});

describe('PRIVATE: nobody reads another person\'s list, admins included', () => {
  it('each person has their own list; an admin sees their own, not the member\'s', async () => {
    const m = await joinAs(app, admin.token, ws, 'R Private', 'member');
    await clear(admin.id);
    await open(m.token, 'record', recA2);
    await open(admin.token, 'record', recA1);
    expect(keys(await list(m.token))).toEqual([`record:${recA2}`]);
    expect(keys(await list(admin.token))).toEqual([`record:${recA1}`]);
  });

  it('there is no route that takes a user id: the person is always the session, never a parameter', async () => {
    const m = await joinAs(app, admin.token, ws, 'R Param', 'member');
    await open(m.token, 'record', recA2);
    for (const qs of [`?user_id=${m.id}`, `?userId=${m.id}`, `?member=${m.id}`]) {
      const items = await list(admin.token, qs);
      expect(keys(items), qs).not.toContain(`record:${recA2}`);
    }
    for (const path of [`${base()}/${m.id}`, `/workspaces/${ws}/members/${m.id}/recent/opened`]) {
      expect((await as(admin.token, 'GET', path)).statusCode, path).toBeGreaterThanOrEqual(400);
    }
  });

  it('a token of any kind is refused before anything runs - no PAT can read or write the list', async () => {
    const pat = (await as(admin.token, 'POST', '/me/tokens', { name: 'p', workspace_id: ws, scope: 'write' })).json().token as string;
    expect((await as(pat, 'GET', base())).statusCode).toBeGreaterThanOrEqual(401);
    expect((await as(pat, 'GET', base())).statusCode).toBeLessThan(500);
    expect((await open(pat, 'record', recA1)).statusCode).toBeGreaterThanOrEqual(401);
    expect(await as(pat, 'GET', base()).then((r) => r.body)).not.toContain(recA1);
  });

  it('opening a place writes nothing to the audit log, the activity trail or the export', async () => {
    const m = await joinAs(app, admin.token, ws, 'R Trail', 'member');
    await new Promise((r) => setTimeout(r, 300)); // let the join's own background events settle first
    const activityBefore = (await raw.select({ n: sql<number>`count(*)::int` }).from(activityEvents).where(eq(activityEvents.workspaceId, ws)))[0]!.n;
    const auditRes = await as(admin.token, 'GET', `/workspaces/${ws}/audit-log?limit=100`);
    expect(auditRes.statusCode, 'the audit read itself works (else the comparison below proves nothing)').toBe(200);
    const auditBefore = auditRes.json();
    await open(m.token, 'record', recA1);
    await open(m.token, 'database', dbA);
    const activityAfter = (await raw.select({ n: sql<number>`count(*)::int` }).from(activityEvents).where(eq(activityEvents.workspaceId, ws)))[0]!.n;
    expect(activityAfter, 'no activity event').toBe(activityBefore);
    const auditAfter = (await as(admin.token, 'GET', `/workspaces/${ws}/audit-log?limit=100`)).json();
    expect(auditAfter, 'the audit log did not move').toEqual(auditBefore);
    expect(JSON.stringify(auditAfter)).not.toContain('opened');
    // what an admin CAN read of the workspace carries no trace of it
    const zip = await as(admin.token, 'GET', `/workspaces/${ws}/export/workspace.zip`);
    expect(zip.statusCode).toBe(200);
    expect(zip.rawPayload.toString('latin1')).not.toContain('recent_opens');
    expect((await as(admin.token, 'GET', `/workspaces/${ws}/recent`)).json().items?.map?.((i: { id: string }) => i.id) ?? []).not.toContain('opened');
  });

  it('the schema holds no name or title to leak (names are read live)', async () => {
    const cols = (await raw.execute(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'recent_opens' ORDER BY column_name`)).rows as Array<{ column_name: string }>;
    expect(cols.map((c) => c.column_name)).toEqual(['kind', 'opened_at', 'target_id', 'user_id', 'workspace_id']);
  });
});

describe('a place the viewer cannot read now never appears - and never costs the list', () => {
  it('a trashed record disappears, comes back when restored, and its neighbours stay', async () => {
    await clear(admin.id);
    const a = await mkRec(dbA, 'keep-me');
    const b = await mkRec(dbA, 'trash-me');
    await open(admin.token, 'record', a);
    await new Promise((r) => setTimeout(r, 10));
    await open(admin.token, 'record', b);
    expect(keys(await list(admin.token))).toEqual([`record:${b}`, `record:${a}`]);
    expect((await as(admin.token, 'DELETE', `/workspaces/${ws}/databases/${dbA}/records/${b}`)).statusCode).toBeLessThan(300);
    expect(keys(await list(admin.token))).toEqual([`record:${a}`]);
    expect(await stored(admin.id), 'a trashed place is hidden, not forgotten').toHaveLength(2);
  });

  it('a trashed database hides itself and the records, views inside it', async () => {
    await clear(admin.id);
    const tmp = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Temp' })).json().id as string;
    const r = await mkRec(tmp, 'inside');
    await open(admin.token, 'database', tmp);
    await open(admin.token, 'record', r);
    await open(admin.token, 'record', recA1);
    expect(await list(admin.token)).toHaveLength(3);
    expect((await as(admin.token, 'DELETE', `/workspaces/${ws}/databases/${tmp}`, { confirm: 'Temp' })).statusCode).toBeLessThan(300);
    expect(keys(await list(admin.token))).toEqual([`record:${recA1}`]);
  });

  it('a deleted document disappears', async () => {
    await clear(admin.id);
    const doc = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces/${space}/documents`, { title: 'Gone' })).json();
    await open(admin.token, 'document', doc.id);
    expect(await list(admin.token)).toHaveLength(1);
    expect((await as(admin.token, 'DELETE', `/workspaces/${ws}/documents/${doc.id}`)).statusCode).toBeLessThan(300);
    expect(await list(admin.token)).toHaveLength(0);
  });

  it('a row whose place no longer exists AT ALL is forgotten on the next read; the rest of the list is intact', async () => {
    await clear(admin.id);
    const doomed = await mkRec(dbA, 'hard-gone');
    await open(admin.token, 'record', doomed);
    await new Promise((r) => setTimeout(r, 10));
    await open(admin.token, 'record', recA1);
    await raw.delete(records).where(eq(records.id, doomed));
    expect(keys(await list(admin.token))).toEqual([`record:${recA1}`]);
    expect(await stored(admin.id), 'the dangling row was removed').toHaveLength(1);
  });

  it('a guest sees only what they were granted; losing the grant removes it at once, getting it back restores it', async () => {
    const g = await joinAs(app, admin.token, ws, 'R Guest', 'guest', [{ database_id: dbA, role: 'viewer' }]);
    // the guest can open what they hold...
    expect((await open(g.token, 'record', recA1)).statusCode).toBe(200);
    expect((await open(g.token, 'database', dbA)).statusCode).toBe(200);
    // ...and not what they do not (404, the same answer as for a place that does not exist)
    expect((await open(g.token, 'database', dbB)).statusCode).toBe(404);
    expect((await open(g.token, 'record', await mkRec(dbB, 'not-yours'))).statusCode).toBe(404);
    expect((await open(g.token, 'document', (await as(admin.token, 'POST', `/workspaces/${ws}/spaces/${space}/documents`, { title: 'Whole-space doc' })).json().id)).statusCode).toBe(404);
    expect(keys(await list(g.token)).sort()).toEqual([`database:${dbA}`, `record:${recA1}`].sort());

    // a stale entry planted for a place they never had: it does not show, and it does not break the list
    await raw.insert(recentOpens).values({ workspaceId: ws, userId: g.id, kind: 'database', targetId: dbB });
    expect(keys(await list(g.token)).sort()).toEqual([`database:${dbA}`, `record:${recA1}`].sort());

    // the grant is revoked
    const grants = (await as(admin.token, 'GET', `/workspaces/${ws}/grants?user_id=${g.id}`)).json().data as Array<{ id: string }>;
    for (const gr of grants) expect((await as(admin.token, 'DELETE', `/workspaces/${ws}/grants/${gr.id}`)).statusCode).toBeLessThan(300);
    expect(await list(g.token)).toEqual([]);
    expect((await open(g.token, 'database', dbA)).statusCode).toBe(404);

    // and returned
    expect((await as(admin.token, 'POST', `/workspaces/${ws}/grants`, { user_id: g.id, database_id: dbA, role: 'viewer' })).statusCode).toBeLessThan(300);
    expect(keys(await list(g.token))).toContain(`database:${dbA}`);
  });

  it('a record-scoped guest sees that record, and the database it sits in is not implied', async () => {
    const host = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Host' })).json().id as string;
    const shared = await mkRec(host, 'shared-one');
    const hidden = await mkRec(host, 'hidden-one');
    const g = await joinAs(app, admin.token, ws, 'R RecGuest', 'guest', [{ database_id: dbA, role: 'viewer' }]);
    await as(admin.token, 'POST', `/workspaces/${ws}/grants`, { user_id: g.id, record_id: shared, role: 'viewer' });
    expect((await open(g.token, 'record', shared)).statusCode).toBe(200);
    expect((await open(g.token, 'record', hidden)).statusCode).toBe(404);
    expect((await open(g.token, 'database', host)).statusCode).toBe(404);
    expect(keys(await list(g.token))).toEqual([`record:${shared}`]);
  });

  it('a restricted database is closed to a member with no grant, and open again when granted', async () => {
    const closed = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Closed' })).json().id as string;
    const rec = await mkRec(closed, 'private-row');
    const m = await joinAs(app, admin.token, ws, 'R Member', 'member');
    expect((await open(m.token, 'database', closed)).statusCode).toBe(200);
    expect((await as(admin.token, 'PATCH', `/workspaces/${ws}/databases/${closed}`, { restricted: true })).statusCode).toBe(200);
    expect(keys(await list(m.token))).not.toContain(`database:${closed}`);
    expect((await open(m.token, 'record', rec)).statusCode).toBe(404);
    expect((await as(admin.token, 'POST', `/workspaces/${ws}/grants`, { user_id: m.id, database_id: closed, role: 'viewer' })).statusCode).toBeLessThan(300);
    expect(keys(await list(m.token))).toContain(`database:${closed}`);
  });

  it('a personal view is its owner\'s alone: another member and an admin cannot open it, and it never lists for them', async () => {
    const m = await joinAs(app, admin.token, ws, 'R Personal', 'member');
    const pv = (await as(m.token, 'POST', `/workspaces/${ws}/databases/${dbA}/views/personal`, { name: 'Mine', type: 'table', config: { sorts: [], hidden_field_ids: [], card_field_ids: [], column_widths: {} } })).json();
    expect((await open(m.token, 'view', pv.id)).statusCode).toBe(200);
    expect(keys(await list(m.token))).toContain(`view:${pv.id}`);
    expect((await open(admin.token, 'view', pv.id)).statusCode, 'an admin cannot open a member\'s personal view').toBe(404);
    // a planted entry for it in the admin's list stays invisible
    await raw.insert(recentOpens).values({ workspaceId: ws, userId: admin.id, kind: 'view', targetId: pv.id });
    expect(keys(await list(admin.token))).not.toContain(`view:${pv.id}`);
  });
});

describe('it goes with the person', () => {
  it('removing a member deletes their list; the others are untouched', async () => {
    const gone = await joinAs(app, admin.token, ws, 'R Leaver', 'member');
    const stay = await joinAs(app, admin.token, ws, 'R Stayer', 'member');
    await open(gone.token, 'record', recA1);
    await open(stay.token, 'record', recA1);
    const members = (await as(admin.token, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user: { email: string } }>;
    const mid = members.find((x) => x.user.email === gone.email)!.id;
    expect((await as(admin.token, 'DELETE', `/workspaces/${ws}/members/${mid}`)).statusCode).toBeLessThan(300);
    expect(await stored(gone.id)).toHaveLength(0);
    expect(await stored(stay.id)).toHaveLength(1);
  });

  it('a GDPR anonymise of the member deletes their list, and their own export carries it', async () => {
    const p = await joinAs(app, admin.token, ws, 'R Erased', 'member');
    await open(p.token, 'record', recA1);
    const members = (await as(admin.token, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user: { email: string } }>;
    const mid = members.find((x) => x.user.email === p.email)!.id;
    const exp = await as(admin.token, 'GET', `/workspaces/${ws}/members/${mid}/gdpr/export`);
    expect(exp.statusCode, exp.body).toBe(200);
    expect(exp.json().recently_opened).toEqual([expect.objectContaining({ kind: 'record', target_id: recA1 })]);
    const anon = await as(admin.token, 'POST', `/workspaces/${ws}/members/${mid}/gdpr/anonymize`);
    expect(anon.statusCode, anon.body).toBe(200);
    expect(anon.json().removed.recent_opens).toBe(1);
    expect(await stored(p.id)).toHaveLength(0);
  });

  it('deleting the workspace cascades (the table has an FK to workspaces)', async () => {
    const other = (await as(admin.token, 'POST', '/workspaces', { name: 'R Doomed' })).json().id as string;
    const sp = (await as(admin.token, 'GET', `/workspaces/${other}/spaces`)).json()[0].id as string;
    const d = (await as(admin.token, 'POST', `/workspaces/${other}/databases`, { space_id: sp, name: 'D' })).json().id as string;
    expect((await as(admin.token, 'POST', `/workspaces/${other}/recent/opened`, { kind: 'database', id: d })).statusCode).toBe(200);
    await raw.execute(sql`DELETE FROM workspaces WHERE id = ${other}::uuid`);
    expect((await raw.select().from(recentOpens).where(eq(recentOpens.workspaceId, other)))).toHaveLength(0);
  });
});
