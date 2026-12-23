import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, asc, eq, sql } from 'drizzle-orm';
import { webhookEventSchema } from '@storyos/schemas';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { joinAs } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { DocumentsService } from '../src/documents/documents.service';
import { activityEvents, databases, documentVersions, spaces } from '../src/db/schema';

/**
 * Ticket #1483 - the description editor autosaves every few seconds, and one sitting used to write one `document.edited` row per save
 * (about 50 for one person in twelve minutes), burying the status changes in the audit log. One person editing one description in one
 * sitting is now ONE entry: `created_at` is its first save, `payload` carries started_at, ended_at and edit_count.
 *
 * What these tests hold on to, each one mutation-checked (the check is named in the test): the 50 saves are ONE row; a different person,
 * a status change, a comment, a restore and the idle window each END the sitting; two saves at once do not both insert; every save still
 * snapshots the prior text, so a state from inside the sitting restores; nothing the personal-space rule hides is shown; and the
 * webhook outbox has no document type to deliver (so folding rows cannot lose a delivery).
 */
const { db: testDb, pool } = connectTestDb();
let app: NestFastifyApplication;
let admin: { token: string; email: string };
let editor: { token: string; email: string; id: string };
let ws: string;
let dbId: string;
let adminId: string;

const as = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
const text = (t: string) => [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }];
const newRecord = async (title: string) => {
  const r = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${dbId}/records`, { values: { name: title } });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string };
};
const docUrl = (rec: string) => `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`;
/** One save through the HTTP API, with the version the caller read (the editor's own contract). */
const save = async (token: string, rec: string, version: number, t: string) => {
  const r = await as(token, 'PUT', docUrl(rec), { content: text(t), expected_version: version });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().version as number;
};
interface Entry { id: string; type: string; createdAt: Date; actorId: string | null; payload: Record<string, unknown> }
/** The record's activity rows, oldest first (the order they happened in). */
const events = async (rec: string, type?: string): Promise<Entry[]> =>
  (await testDb.select().from(activityEvents).where(and(eq(activityEvents.recordId, rec), ...(type ? [eq(activityEvents.type, type)] : []))).orderBy(asc(activityEvents.createdAt), asc(activityEvents.id))) as Entry[];
const edits = (rec: string) => events(rec, 'document.edited');
const versions = async (rec: string) => (await as(admin.token, 'GET', `${docUrl(rec)}/versions?limit=100`)).json().data as Array<{ id: string; version: number }>;
const auditEntries = async (rec: string, type = 'document.edited') => {
  const res = await as(admin.token, 'GET', `/workspaces/${ws}/audit-log?limit=100&entity=${rec}&type=${type}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as Array<{ kind: string; type?: string; payload: Record<string, unknown>; created_at: string }>;
};

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'Sitting Admin');
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'Sittings WS' })).json().id;
  const space = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  dbId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Issues' })).json().id;
  adminId = (await as(admin.token, 'GET', '/me')).json().id;
  editor = await joinAs(app, admin.token, ws, 'Sitting Editor', 'member');
}, 120_000);
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('ticket #1483: one person, one sitting, one entry', () => {
  it('50 saves a second apart by one person are ONE entry: start, end and the count (mutation: always insert -> 50 rows)', async () => {
    const rec = await newRecord('ISSUE long sitting');
    let version = 0;
    for (let i = 0; i < 50; i++) version = await save(admin.token, rec.id, version, `draft ${i}`);
    const rows = await edits(rec.id);
    expect(rows).toHaveLength(1);
    const p = rows[0]!.payload;
    expect(p.edit_count).toBe(50);
    // created_at is the FIRST save and started_at says the same thing in the payload; the end is the last save.
    expect(p.started_at).toBe(rows[0]!.createdAt.toISOString().replace(/\.(\d{3})\d*Z$/, '.$1Z'));
    expect(new Date(p.ended_at as string).getTime()).toBeGreaterThan(new Date(p.started_at as string).getTime());
    // the audit log READ returns the single entry with its start and end, not 50 rows
    const entries = await auditEntries(rec.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.payload).toMatchObject({ edit_count: 50, started_at: p.started_at, ended_at: p.ended_at });
    expect(new Date(entries[0]!.created_at).toISOString()).toBe(rows[0]!.createdAt.toISOString());
  });

  it('every save still snapshots the prior text, so an early state of the sitting restores (mutation: stop capturing versions -> restore 404)', async () => {
    const rec = await newRecord('ISSUE restore from sitting');
    let version = 0;
    for (let i = 1; i <= 6; i++) version = await save(admin.token, rec.id, version, `text ${i}`);
    expect(await edits(rec.id)).toHaveLength(1);
    const list = await versions(rec.id);
    expect(list).toHaveLength(5); // the first save has no prior text; each later save keeps the one before it
    const earliest = list.find((v) => v.version === 1)!; // "text 1", the first text of the sitting
    const restored = await as(admin.token, 'POST', `${docUrl(rec.id)}/versions/${earliest.id}/restore`);
    expect(restored.statusCode, restored.body).toBe(201);
    expect(restored.json().content).toEqual(text('text 1'));
    expect((await as(admin.token, 'GET', docUrl(rec.id))).json().content).toEqual(text('text 1'));
  });

  it('a restore is its OWN entry (never absorbed into the sitting), and the next edit starts another', async () => {
    const rec = await newRecord('ISSUE restore entry');
    let version = 0;
    for (let i = 1; i <= 3; i++) version = await save(admin.token, rec.id, version, `t${i}`);
    const first = (await versions(rec.id)).find((v) => v.version === 1)!;
    const restored = await as(admin.token, 'POST', `${docUrl(rec.id)}/versions/${first.id}/restore`);
    version = restored.json().version;
    await save(admin.token, rec.id, version, 'after restore');
    const rows = await edits(rec.id);
    expect(rows.map((r) => (r.payload.restored_from_version_id ? 'restore' : `edit x${r.payload.edit_count}`))).toEqual(['edit x3', 'restore', 'edit x1']);
  });

  it('a different person in between starts a new entry, and the first person returning starts another (mutation: drop the actor check -> 1 row)', async () => {
    const rec = await newRecord('ISSUE two people');
    let version = await save(admin.token, rec.id, 0, 'a1');
    version = await save(admin.token, rec.id, version, 'a2');
    version = await save(editor.token, rec.id, version, 'b1');
    version = await save(admin.token, rec.id, version, 'a3');
    const rows = await edits(rec.id);
    expect(rows.map((r) => [r.actorId === adminId ? 'admin' : 'editor', r.payload.edit_count])).toEqual([['admin', 2], ['editor', 1], ['admin', 1]]);
  });

  it('a status or field change between two saves splits them, and the log stays in true order (mutation: look at the last description row instead of the last event -> 1 description row)', async () => {
    const rec = await newRecord('ISSUE status between');
    let version = await save(admin.token, rec.id, 0, 's1');
    version = await save(admin.token, rec.id, version, 's2');
    const patch = await as(admin.token, 'PATCH', `/workspaces/${ws}/databases/${dbId}/records/${rec.id}`, { values: { name: 'ISSUE status between, renamed' } });
    expect(patch.statusCode, patch.body).toBeLessThan(300);
    version = await save(admin.token, rec.id, version, 's3');
    version = await save(admin.token, rec.id, version, 's4');
    const trail = (await events(rec.id)).filter((e) => e.type !== 'record.created').map((e) => (e.type === 'document.edited' ? `edit x${e.payload.edit_count}` : e.type));
    expect(trail).toEqual(['edit x2', 'record.updated', 'edit x2']);
    // MUST KEEP: the change itself is still its own entry in the audit log, once, between the two description entries
    const log = (await as(admin.token, 'GET', `/workspaces/${ws}/audit-log?limit=100&entity=${rec.id}`)).json().data as Array<{ kind: string; type?: string; field?: string }>;
    expect(log.filter((r) => r.kind === 'field_change')).toHaveLength(1);
    expect(log.filter((r) => r.type === 'record.updated')).toHaveLength(1);
    expect(log.filter((r) => r.type === 'document.edited')).toHaveLength(2);
  });

  it('a comment by someone else in between also ends the sitting', async () => {
    const rec = await newRecord('ISSUE comment between');
    let version = await save(admin.token, rec.id, 0, 'c1');
    const c = await as(editor.token, 'POST', `/workspaces/${ws}/databases/${dbId}/records/${rec.id}/comments`, { body: [{ type: 'text', text: 'looks good' }] });
    expect(c.statusCode, c.body).toBeLessThan(300);
    version = await save(admin.token, rec.id, version, 'c2');
    expect((await edits(rec.id)).map((r) => r.payload.edit_count)).toEqual([1, 1]);
  });

  it('a save after the idle window is a new entry; one inside it is not (mutation: no idle check -> 1 row; window too short -> 2)', async () => {
    const rec = await newRecord('ISSUE idle');
    let version = await save(admin.token, rec.id, 0, 'i1');
    version = await save(admin.token, rec.id, version, 'i2');
    // 4 minutes of quiet: still the same sitting. The clock is moved by editing the rows (the whole record's history together, so the
    // order of its events is unchanged), never by sleeping.
    const shift = (minutes: number, quietFor: number) => testDb.execute(sql`UPDATE activity_events SET created_at = created_at - make_interval(mins => ${minutes}),
      payload = CASE WHEN type = 'document.edited' THEN jsonb_set(payload, '{ended_at}', to_jsonb(to_char((now() - make_interval(mins => ${quietFor})) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) ELSE payload END
      WHERE record_id = ${rec.id}`);
    await shift(4, 4);
    version = await save(admin.token, rec.id, version, 'i3');
    expect((await edits(rec.id)).map((r) => r.payload.edit_count)).toEqual([3]);
    // 6 minutes of quiet after that save: a new sitting.
    await shift(6, 6);
    version = await save(admin.token, rec.id, version, 'i4');
    const rows = await edits(rec.id);
    expect(rows.map((r) => r.payload.edit_count)).toEqual([3, 1]);
    expect(rows[1]!.createdAt.getTime()).toBeGreaterThan(rows[0]!.createdAt.getTime());
  });

  it('a different source or a different credential is a different entry, so the attribution on a row stays true (mutation: drop the source check -> 1 row)', async () => {
    const rec = await newRecord('ISSUE source');
    const docs = app.get(DocumentsService);
    let version = await save(admin.token, rec.id, 0, 'h1');
    const agent = await docs.put(ws, dbId, rec.id, text('from an agent'), version, adminId, 'agent');
    await docs.put(ws, dbId, rec.id, text('from an agent again'), agent.version, adminId, 'agent');
    const rows = await testDb.select().from(activityEvents).where(and(eq(activityEvents.recordId, rec.id), eq(activityEvents.type, 'document.edited'))).orderBy(asc(activityEvents.createdAt));
    expect(rows.map((r) => [r.source, (r.payload as { edit_count: number }).edit_count])).toEqual([['human', 1], ['agent', 2]]);
  });

  it('a row written before this change (empty payload) is folded into, and reads as one earlier save', async () => {
    const rec = await newRecord('ISSUE legacy row');
    const version = await save(admin.token, rec.id, 0, 'l1');
    await testDb.update(activityEvents).set({ payload: {} }).where(and(eq(activityEvents.recordId, rec.id), eq(activityEvents.type, 'document.edited')));
    await save(admin.token, rec.id, version, 'l2');
    const rows = await edits(rec.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ edit_count: 2 });
    expect(rows[0]!.payload.started_at).toBe(rows[0]!.createdAt.toISOString().replace(/\.(\d{3})\d*Z$/, '.$1Z'));
  });

  it('saves at the same moment: eight with one expected_version, exactly one wins, seven get 409, and the sitting is one row (HTTP path)', async () => {
    // Ticket #1529. This test used to expect eight 200s, which held only when every request read the version before any committed (a lost
    // update) and failed with "current version is 2" whenever one committed first. The contract is optimistic locking: for one
    // expected_version exactly ONE save wins. (mutations: version check outside the lock -> a second 200 or a 500; no check -> eight 200s;
    // always-insert -> 8 rows.)
    const rec = await newRecord('ISSUE concurrent http');
    const version = await save(admin.token, rec.id, 0, 'first');
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => as(admin.token, 'PUT', docUrl(rec.id), { content: text(`racing ${i}`), expected_version: version })));
    expect(results.map((r) => r.statusCode).sort(), results.map((r) => r.body).join('\n')).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
    for (const r of results.filter((x) => x.statusCode === 409)) expect(r.json().error.details[0].message).toBe(`current version is ${version + 1}`);
    expect((await as(admin.token, 'GET', docUrl(rec.id))).json().version).toBe(version + 1);
    const rows = await edits(rec.id);
    expect(rows).toHaveLength(1);
    // the first save plus the one winner: a rejected save is not an edit
    expect(rows[0]!.payload.edit_count).toBe(2);
  });

  it('eight FIRST saves at once (expected_version 0): one creates the document, the rest get 409, never a 500', async () => {
    const rec = await newRecord('ISSUE concurrent first');
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => as(admin.token, 'PUT', docUrl(rec.id), { content: text(`first ${i}`), expected_version: 0 })));
    expect(results.map((r) => r.statusCode).sort(), results.map((r) => r.body).join('\n')).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
    const rows = await edits(rec.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.edit_count).toBe(1);
  });

  it('the per-record lock is what stops two writers both finding "no sitting yet" (mutation: remove the advisory lock -> 8 rows)', async () => {
    const rec = await newRecord('ISSUE concurrent lock');
    const docs = app.get(DocumentsService) as unknown as {
      db: typeof testDb;
      recordDescriptionEdit(tx: unknown, e: { workspaceId: string; recordId: string; actorId: string; source: 'human' }): Promise<void>;
    };
    const run = () => docs.db.transaction(async (tx) => { await docs.recordDescriptionEdit(tx, { workspaceId: ws, recordId: rec.id, actorId: adminId, source: 'human' }); await new Promise((r) => setTimeout(r, 40)); });
    await Promise.all(Array.from({ length: 8 }, run));
    const rows = await edits(rec.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.edit_count).toBe(8);
  });
});

describe('ticket #1483: what must keep working', () => {
  it('the webhook outbox has no document type: folding rows cannot lose a delivery (if this fails, decide delivery per sitting before changing it)', () => {
    expect(webhookEventSchema.options as string[]).not.toContain('document.edited');
    expect((webhookEventSchema.options as string[]).some((t) => t.startsWith('document'))).toBe(false);
  });

  it('the search "recent" list is ordered by when a sitting ENDED, not when it began (mutation: order by created_at -> the sitting sinks)', async () => {
    // Its own workspace: the list is the caller's 10 most recent records, and the shared one holds more than that.
    const ownWs = (await as(admin.token, 'POST', '/workspaces', { name: 'Recency WS' })).json().id as string;
    const ownSpace = (await as(admin.token, 'GET', `/workspaces/${ownWs}/spaces`)).json()[0].id;
    const ownDb = (await as(admin.token, 'POST', `/workspaces/${ownWs}/databases`, { space_id: ownSpace, name: 'Issues' })).json().id as string;
    const mk = async (name: string) => (await as(admin.token, 'POST', `/workspaces/${ownWs}/databases/${ownDb}/records`, { values: { name } })).json() as { id: string };
    const a = await mk('ISSUE recency A');
    const b = await mk('ISSUE recency B');
    const url = `/workspaces/${ownWs}/databases/${ownDb}/records/${a.id}/document`;
    const first = await as(admin.token, 'PUT', url, { content: text('r1'), expected_version: 0 });
    await as(admin.token, 'PUT', url, { content: text('r2'), expected_version: first.json().version });
    // A's sitting began ten minutes ago and is still going; B was touched five minutes ago.
    await testDb.execute(sql`UPDATE activity_events SET created_at = now() - interval '10 minutes' WHERE record_id = ${a.id}`);
    await testDb.execute(sql`UPDATE activity_events SET created_at = now() - interval '5 minutes' WHERE record_id = ${b.id}`);
    const recent = (await as(admin.token, 'GET', `/workspaces/${ownWs}/recent`)).json().records as Array<{ id: string }>;
    expect(recent.map((r) => r.id)).toEqual([a.id, b.id]);
  });

  it("personal-space content: the same single row, and the admin log still carries no payload and no title for it", async () => {
    const memberPersonal = (await as(editor.token, 'POST', `/workspaces/${ws}/spaces/personal`)).json().id as string;
    const pDb = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: (await testDb.select({ id: spaces.id }).from(spaces).where(eq(spaces.workspaceId, ws)).limit(1))[0]!.id, name: 'Private lens DB' })).json().id as string;
    const rec = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${pDb}/records`, { values: { name: 'Dentist notes, private' } })).json() as { id: string };
    await testDb.update(databases).set({ spaceId: memberPersonal }).where(eq(databases.id, pDb));
    // the owner of the personal space edits it; the admin's audit log must not learn the sitting
    const url = `/workspaces/${ws}/databases/${pDb}/records/${rec.id}/document`;
    let version = 0;
    for (let i = 0; i < 4; i++) {
      const r = await as(editor.token, 'PUT', url, { content: text(`private ${i}`), expected_version: version });
      expect(r.statusCode, r.body).toBe(200);
      version = r.json().version;
    }
    expect(await edits(rec.id)).toHaveLength(1);
    const res = await as(admin.token, 'GET', `/workspaces/${ws}/audit-log?limit=100&entity=${rec.id}`);
    const raw = res.body;
    expect(raw).not.toContain('Dentist notes');
    const rows = res.json().data as Array<{ type?: string; payload?: Record<string, unknown>; record: { withheld: boolean } | null }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.record?.withheld).toBe(true);
      expect(r.payload === undefined || Object.keys(r.payload).length === 0, JSON.stringify(r)).toBe(true);
    }
  });

  it('version rows are untouched by the fold: one per save after the first (the count a restore depends on)', async () => {
    const rec = await newRecord('ISSUE version count');
    let version = 0;
    for (let i = 0; i < 12; i++) version = await save(admin.token, rec.id, version, `v${i}`);
    const rows = await testDb.select({ id: documentVersions.id }).from(documentVersions).where(eq(documentVersions.recordId, rec.id));
    expect(rows).toHaveLength(11);
    expect(await edits(rec.id)).toHaveLength(1);
  });
});
