import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, asc, eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { connectTestDb } from './helpers/db';
import { activityEvents, documentVersions } from '../src/db/schema';

/**
 * Ticket #1530 - DocumentsService.restoreVersion() read the document BEFORE its transaction opened and then wrote `existing.version + 1`
 * with an unconditional UPDATE: the shape ticket #1529 fixed in put(). Restore takes no expected_version (it is "make the document this
 * version", whatever the document is now), so the defect is not a wrong 409; it is that two writers who both read version N both wrote
 * N+1, and the later UPDATE overwrote the earlier one's content with nothing keeping it:
 *   - two restores at once: both snapshot the SAME prior content under the SAME version number (a duplicate in the history, and the
 *     first restore's result is gone from it);
 *   - a restore racing a save: the save's text is overwritten and was never snapshotted, so it is unrecoverable.
 * Now the read, the snapshot and the write all happen under the per-record lock put() takes, so writers are serialised and each one
 * snapshots exactly what the one before it left. What these tests hold on to (mutations are named in each): no version number appears
 * twice, none is skipped, every displaced text is in the history, there is one activity row per restore, and the version a stale save
 * is told about is the one after the restore.
 */
const { db: testDb, pool } = connectTestDb();
let app: NestFastifyApplication;
let admin: { token: string; email: string };
let ws: string;
let dbId: string;

const as = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(admin.token), payload: payload as never });
const text = (t: string) => [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }];
const plain = (blocks: unknown): string => JSON.stringify(blocks).match(/"text":"([^"]*)"/)?.[1] ?? '';
const docUrl = (rec: string) => `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`;
const newRecord = async (title: string) => {
  const r = await as('POST', `/workspaces/${ws}/databases/${dbId}/records`, { values: { name: title } });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string };
};
const save = (rec: string, version: number, t: string) => as('PUT', docUrl(rec), { content: text(t), expected_version: version });
/** A record whose document has been saved `count` times: texts v1..vN, document version N, snapshots for versions 1..N-1. */
const seeded = async (title: string, count: number) => {
  const rec = await newRecord(title);
  let version = 0;
  for (let i = 1; i <= count; i++) {
    const r = await save(rec.id, version, `v${i}`);
    expect(r.statusCode, r.body).toBe(200);
    version = r.json().version;
  }
  return { id: rec.id, version };
};
const history = async (rec: string) =>
  (await testDb.select().from(documentVersions).where(eq(documentVersions.recordId, rec)).orderBy(asc(documentVersions.version), asc(documentVersions.createdAt))).map((v) => ({
    version: v.version,
    text: plain(v.content),
    id: v.id,
  }));
const restoreEvents = async (rec: string) =>
  (await testDb.select().from(activityEvents).where(and(eq(activityEvents.recordId, rec), eq(activityEvents.type, 'document.edited')))).filter((e) => (e.payload as Record<string, unknown>).restored_from_version_id);
const restore = (rec: string, versionId: string) => as('POST', `${docUrl(rec)}/versions/${versionId}/restore`);
const current = async (rec: string) => (await as('GET', docUrl(rec))).json() as { version: number; content: unknown };

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'Restore Race Admin');
  ws = (await as('POST', '/workspaces', { name: 'Restore Race WS' })).json().id;
  const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  dbId = (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Issues' })).json().id;
}, 120_000);
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('ticket #1530: restoring a document version is serialised per record', () => {
  it('eight restores at once to different versions: every one lands, the history has no duplicate or missing number, no text is lost (mutation: read the document before the lock -> duplicate version numbers)', async () => {
    const rec = await seeded('ISSUE restore storm', 4); // texts v1..v4, version 4, snapshots 1..3
    const before = await history(rec.id);
    expect(before.map((v) => v.version)).toEqual([1, 2, 3]);
    // eight restores, cycling through the three captured versions (two of them are asked for twice)
    const targets = Array.from({ length: 8 }, (_, i) => before[i % 3]!);
    const results = await Promise.all(targets.map((t) => restore(rec.id, t.id)));
    // restore has no expected_version, so none is refused: each is applied on top of the one before it
    expect(results.map((r) => r.statusCode), results.map((r) => r.body).join('\n')).toEqual(Array(8).fill(201));
    const landed = results.map((r) => r.json().version as number).sort((a, b) => a - b);
    expect(landed, 'each restore produced its own version number').toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    const after = await history(rec.id);
    // snapshots for 1..11: every state the document was ever in except the live one (12)
    expect(after.map((v) => v.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(after.slice(0, 3)).toEqual(before); // what was there stays as it was
    expect((await current(rec.id)).version).toBe(12);
    // v4 (the text that was live when the storm began) is the snapshot of version 4, and nothing was overwritten without being kept
    expect(after[3]!.text).toBe('v4');
    // the live text is the one the LAST restore wrote, and it is also what the response of the restore that took version 12 carried
    const last = results.find((r) => r.json().version === 12)!;
    expect(plain((await current(rec.id)).content)).toBe(plain(last.json().content));
    // one activity row per restore, each naming the version it restored from
    const events = await restoreEvents(rec.id);
    expect(events).toHaveLength(8);
    expect(events.map((e) => (e.payload as Record<string, unknown>).restored_from_version_id).sort()).toEqual(targets.map((t) => t.id).sort());
  });

  it('two restores to different versions at once: the second snapshots what the first left, so the first result is in the history (mutation: read the document before the lock -> both snapshot v4 under version 4)', async () => {
    const rec = await seeded('ISSUE two restores', 4);
    const [v1, v2] = await history(rec.id);
    const [a, b] = await Promise.all([restore(rec.id, v1!.id), restore(rec.id, v2!.id)]);
    expect([a.statusCode, b.statusCode], `${a.body}\n${b.body}`).toEqual([201, 201]);
    expect([a.json().version, b.json().version].sort()).toEqual([5, 6]);
    const after = await history(rec.id);
    expect(after.map((v) => v.version)).toEqual([1, 2, 3, 4, 5]);
    const winner = a.json().version === 5 ? a : b; // took version 5 first, so it is the text snapshotted as version 5
    expect(after[3]!.text).toBe('v4');
    expect(after[4]!.text).toBe(plain(winner.json().content));
    expect(await restoreEvents(rec.id)).toHaveLength(2);
  });

  it('a restore racing a save of the same expected_version: the save either lands and is then kept by the restore, or is refused with the current version; nothing is silently overwritten (mutation: read the document before the lock -> the save text is lost and version 5 appears twice)', async () => {
    const outcomes = { saveThenRestore: 0, restoreThenSave: 0 };
    for (let round = 0; round < 12; round++) {
      const rec = await seeded(`ISSUE restore vs save ${round}`, 4);
      const target = (await history(rec.id))[0]!; // v1
      const [saveRes, restoreRes] = await Promise.all([save(rec.id, rec.version, `saved ${round}`), restore(rec.id, target.id)]);
      expect(restoreRes.statusCode, restoreRes.body).toBe(201);
      const after = await history(rec.id);
      const live = await current(rec.id);
      if (saveRes.statusCode === 200) {
        // the save went first (version 5), the restore replaced it (version 6) and kept it as snapshot 5
        outcomes.saveThenRestore++;
        expect(saveRes.json().version).toBe(5);
        expect(restoreRes.json().version).toBe(6);
        expect(after.map((v) => v.version)).toEqual([1, 2, 3, 4, 5]);
        expect(after[3]!.text).toBe('v4');
        expect(after[4]!.text).toBe(`saved ${round}`);
        expect(live.version).toBe(6);
        expect(plain(live.content)).toBe('v1');
      } else {
        // the restore went first (version 5); the save, made against version 4, is told so
        outcomes.restoreThenSave++;
        expect(saveRes.statusCode, saveRes.body).toBe(409);
        expect(saveRes.json().error.details[0].message).toBe('current version is 5');
        expect(restoreRes.json().version).toBe(5);
        expect(after.map((v) => v.version)).toEqual([1, 2, 3, 4]);
        expect(live.version).toBe(5);
        expect(plain(live.content)).toBe('v1');
      }
      expect(await restoreEvents(rec.id)).toHaveLength(1);
      const saved = await testDb.select().from(activityEvents).where(and(eq(activityEvents.recordId, rec.id), eq(activityEvents.type, 'document.edited')));
      // the sitting row for the saves plus the restore row; a refused save adds nothing
      expect(saved.length).toBe(2);
    }
    // not a assertion about which order wins (that is the scheduler's), only a record of what this run saw
    expect(outcomes.saveThenRestore + outcomes.restoreThenSave).toBe(12);
  });

  it('a save with a version from before a restore is refused 409 and names the version the restore made (MUST KEEP: the stale-save 409)', async () => {
    const rec = await seeded('ISSUE stale after restore', 3);
    const target = (await history(rec.id))[0]!;
    const restored = await restore(rec.id, target.id);
    expect(restored.statusCode, restored.body).toBe(201);
    expect(restored.json().version).toBe(4);
    const stale = await save(rec.id, rec.version, 'stale');
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error.details[0].message).toBe('current version is 4');
    expect(plain((await current(rec.id)).content)).toBe('v1');
  });

  it('one restore alone is unchanged: snapshots the live text, bumps the version once, one activity row; a version of another record is still 404 (MUST KEEP)', async () => {
    const rec = await seeded('ISSUE single restore', 3);
    const other = await seeded('ISSUE other record', 3);
    const [first] = await history(rec.id);
    const [foreign] = await history(other.id);
    expect((await restore(rec.id, foreign!.id)).statusCode).toBe(404);
    const r = await restore(rec.id, first!.id);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().version).toBe(4);
    expect(plain(r.json().content)).toBe('v1');
    expect((await history(rec.id)).map((v) => [v.version, v.text])).toEqual([[1, 'v1'], [2, 'v2'], [3, 'v3']]);
    expect(await restoreEvents(rec.id)).toHaveLength(1);
    expect(await restoreEvents(other.id)).toHaveLength(0);
  });
});
