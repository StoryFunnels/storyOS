import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { asc, inArray, sql } from 'drizzle-orm';

// Before ANY import: a Stripe key is what makes this deployment "hosted", which puts the version-history purge on its per-plan path.
vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_status_history_backfill_runner';
});

import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { authed, signUpUser } from './helpers/users';
import { activityEvents, recordStatusChanges, recordVersions, billingSubscriptions } from '../src/db/schema';
import { StatusHistoryBackfillService } from '../src/status-history/backfill-runner';
import { backfillStatusHistory } from '../src/status-history/backfill';
import { ActivityRetentionService, PURGE_NOT_BEFORE } from '../src/activity/activity-retention.service';
import { VersionHistoryRetentionService } from '../src/activity/version-history-retention.service';

/**
 * Ticket #1521 — the status-history backfill runs by itself, remembers where it is and when it finished, runs on ONE node at a time, and
 * the two purges delete nothing until it has finished.
 *
 * Every service built here has its OWN state row and lock key (`BACKFILL_CONFIG`), so the suites that run after this one still see the
 * installation as finished (global-setup.ts) and nothing in here disturbs them.
 */
const { db: raw, pool } = connectTestDb();
let app: NestFastifyApplication;
let owner: { token: string; id: string };
let ws: string;
let dbId: string;
let statusApi: string;
let statusId: string;
let opt: Record<string, string>;
let ids: string[] = [];
let keySeq = 0;
const DAY = 24 * 60 * 60 * 1000;
/** A clock AFTER the 2026-12-27 date: the date gate is open, so the only thing that can hold a purge is the backfill. */
const AFTER_27_DEC = new Date(PURGE_NOT_BEFORE.getTime() + 3 * DAY);

const as = (method: string, url: string, payload?: unknown) => app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(owner.token), payload: payload as never });
const recUrl = (id?: string) => `/workspaces/${ws}/databases/${dbId}/records${id ? `/${id}` : ''}`;
const mkRecord = async (name: string, label: string) => {
  const res = await as('POST', recUrl(), { values: { name, [statusApi]: opt[label] } });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json().id as string;
};
const setStatus = async (id: string, label: string) => expect((await as('PATCH', recUrl(id), { values: { [statusApi]: opt[label] } })).statusCode).toBe(200);

/** A runner with its own state row and lock: a stand-in for one server of the installation. `servers(key)` of the same key are "two servers". */
let uniq = 0;
const lockFor = (key: string) => 1_521_100_000 + [...key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 1_000_000, 0);
const server = (key: string) => new StatusHistoryBackfillService(raw, pool, { key, lockKey: lockFor(key) });
const freshKey = () => `test_backfill_${process.pid}_${Date.now()}_${uniq++}`;
const stateOf = async (key: string) => ((await raw.execute(sql`SELECT value FROM installation_state WHERE key = ${key}`)) as unknown as { rows: Array<{ value: Record<string, unknown> }> }).rows[0]?.value;
const rowsOf = async () => {
  const rows = await raw.select().from(recordStatusChanges).where(inArray(recordStatusChanges.recordId, ids)).orderBy(asc(recordStatusChanges.recordId), asc(recordStatusChanges.at), asc(recordStatusChanges.id));
  return rows.map((r) => `${r.recordId}|${r.at.toISOString()}|${r.fromOptionId}|${r.toOptionId}|${r.fromLabel}|${r.toLabel}|${r.source}`);
};
const wipe = () => raw.delete(recordStatusChanges).where(inArray(recordStatusChanges.recordId, ids));
const SMALL = { batchSize: 2, pauseMs: 0 };
/** For the tests that walk the whole shared table more than once: the seam still falls inside a batch boundary, with far fewer round trips. */
const MEDIUM = { batchSize: 5, pauseMs: 0 };

beforeAll(async () => {
  app = await createTestApp();
  const user = await signUpUser(app, 'Runner Owner');
  owner = { token: user.token, id: '' };
  owner.id = ((await as('GET', '/me')).json() as { id: string }).id;
  ws = (await as('POST', '/workspaces', { name: 'Pinewood Runner' })).json().id;
  const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  dbId = (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Pinewood Runner Tasks' })).json().id;
  const f = (await as('POST', `/workspaces/${ws}/databases/${dbId}/fields`, { display_name: 'Stage', type: 'workflow', config: {} })).json();
  statusApi = f.apiName;
  statusId = f.id;
  opt = Object.fromEntries((f.options as Array<{ id: string; label: string }>).map((o) => [o.label, o.id]));
  // Old activity the status table does not have yet: five records, each moved a few times.
  for (const name of ['Roof truss', 'Window frames', 'Door set', 'Floor boards', 'Gutters']) {
    const id = await mkRecord(name, 'To do');
    await setStatus(id, 'In progress');
    await setStatus(id, 'Done');
    ids.push(id);
  }
  await wipe(); // the live writer wrote them; what the backfill has to rebuild is what activity still says
}, 240_000);
afterAll(async () => {
  await raw.execute(sql`DELETE FROM installation_state WHERE key LIKE ${'test_backfill_%'}`);
  await app?.close();
});

describe('it runs by itself and remembers', () => {
  it('fills the history without any command, marks itself finished, and a finished one does nothing', async () => {
    const key = freshKey();
    const s = server(key);
    expect(await s.isFinished()).toBe(false);
    expect(await s.status()).toMatchObject({ state: 'not_started', purgesHeld: true, finishedAt: null });

    const result = await s.runOnce(SMALL);
    expect(result.outcome).toBe('finished');
    expect(result.resumedFrom).toBeNull();
    expect(result.batches).toBeGreaterThanOrEqual(3); // 5 records x 2 changes = 10 events at 2 a batch
    expect(await s.isFinished()).toBe(true);
    const status = await s.status();
    expect(status).toMatchObject({ state: 'finished', purgesHeld: false, failedAttempts: 0 });
    expect(status.finishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(status.written).toBeGreaterThanOrEqual(10);
    expect((await rowsOf()).length).toBe(10);

    expect((await s.runOnce(SMALL)).outcome).toBe('already_finished');
    expect(await rowsOf()).toHaveLength(10);
  });

  it('the position is saved after every batch, in one row of installation_state, as counts and a cursor only', async () => {
    await wipe();
    const key = freshKey();
    const seen: Array<{ batch: number; cursor: unknown }> = [];
    await server(key).runOnce({ ...SMALL, afterSave: async (n) => void seen.push({ batch: n, cursor: ((await stateOf(key))!.cursor as unknown) }) });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.map((x) => x.batch)).toEqual(seen.map((_, i) => i + 1));
    // The saved cursor moves forward batch by batch (it is what a restart continues from).
    expect(new Set(seen.map((x) => JSON.stringify(x.cursor))).size).toBe(seen.length);
    const value = (await stateOf(key))!;
    expect(Object.keys(value).sort()).toEqual(['counts', 'cursor', 'dropped', 'failedAttempts', 'finishedAt', 'lastFailureAt', 'lastFailureCode', 'startedAt']);
    expect(JSON.stringify(value)).not.toMatch(/Roof truss|Window frames|Pinewood/);
  });
});

describe('stopped halfway and started again: the same result as one clean run', () => {
  it('a crash before the position is saved, and a crash right after it, both continue and end with the identical table', async () => {
    await wipe();
    const cleanKey = freshKey();
    const clean = await server(cleanKey).runOnce(SMALL);
    const cleanRows = await rowsOf();
    expect(cleanRows).toHaveLength(10);

    for (const when of ['beforeSave', 'afterSave'] as const) {
      await wipe();
      const key = freshKey();
      const crashing = server(key);
      const boom = new Error('injected crash');
      await expect(crashing.runOnce({ ...SMALL, [when]: (n: number) => { if (n === 2) throw boom; } })).rejects.toBe(boom);
      expect(await crashing.isFinished()).toBe(false);
      const halfway = (await stateOf(key))!;
      expect((await rowsOf()).length, 'it really stopped halfway').toBeLessThan(cleanRows.length);
      // beforeSave: batch 2's rows are written but its position is not (the position is batch 1's). afterSave: the position is batch 2's.
      expect((halfway.counts as { batches: number }).batches).toBe(when === 'beforeSave' ? 1 : 2);

      const again = await server(key).runOnce(SMALL);
      expect(again.outcome).toBe('finished');
      expect(again.resumedFrom, 'it continued from the saved position, it did not start again').toEqual(halfway.cursor);
      expect(again.resumedFrom).not.toBeNull();
      expect(again.batches).toBeLessThan(clean.batches);
      expect(await rowsOf(), `${when}: same table as one clean run`).toEqual(cleanRows);
      // The counts carry over a restart: one tally for the installation.
      expect(((await stateOf(key))!.counts as { batches: number }).batches).toBeGreaterThanOrEqual(clean.batches);
    }
  });

  it('a failed attempt is retried by itself with a pause, says so with the error CODE and counts (never the message), and the cleanup stays on hold meanwhile', async () => {
    await wipe();
    const key = freshKey();
    const s = new StatusHistoryBackfillService(raw, pool, { key, lockKey: lockFor(key), retryBaseMs: 40, busyRecheckMs: 40 });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let attempts = 0;
    let lines: string[] = [];
    try {
      s.start({
        ...SMALL,
        beforeSave: (n) => {
          if (attempts === 0 && n === 2) {
            attempts += 1;
            throw Object.assign(new Error('could not write row for Roof truss'), { code: 'ECONNRESET' });
          }
        },
      });
      // Held while it is failing / retrying, then finished by itself.
      await vi.waitFor(async () => expect(await s.isFinished()).toBe(true), { timeout: 20_000, interval: 50 });
      lines = warn.mock.calls.map((c) => String(c[0]));
    } finally {
      s.onModuleDestroy();
      warn.mockRestore();
    }
    expect(attempts).toBe(1);
    const failure = lines.find((l) => l.includes('status-history backfill failed'));
    expect(failure, lines.join('\n')).toBeTruthy();
    expect(failure).toContain('ECONNRESET');
    expect(failure).not.toContain('Roof truss');
    expect((await rowsOf())).toHaveLength(10);
    // A success of a batch clears the failure tally; the failure itself stays on record.
    expect(await s.status()).toMatchObject({ state: 'finished', failedAttempts: 0, lastFailureCode: 'ECONNRESET' });
  });

  it('while it is failing the state says so: unfinished, with the failure code and a count of failed attempts', async () => {
    const key = freshKey();
    const s = new StatusHistoryBackfillService(raw, pool, { key, lockKey: lockFor(key), retryBaseMs: 10_000, busyRecheckMs: 10_000 });
    s.start({ ...SMALL, beforeSave: () => { throw Object.assign(new Error('x'), { code: '57014' }); } });
    try {
      await vi.waitFor(async () => expect((await s.status()).failedAttempts).toBe(1), { timeout: 10_000, interval: 25 });
    } finally {
      s.onModuleDestroy();
    }
    expect(await s.status()).toMatchObject({ state: 'in_progress', purgesHeld: true, failedAttempts: 1, lastFailureCode: '57014' });
    expect(await s.holdReason()).toMatch(/has not finished.*1 failed attempts, last error code 57014/);
  });
});

describe('ticket #1537: the accounting of matched changes survives a stop and a restart without counting twice', () => {
  const ORPHAN = '00000000-1537-4000-8000-0000000000a1';
  const dropped = async (key: string) => (await stateOf(key))!.dropped as { alreadyPresent: number; notPlaced: number; extraFields: number; phases: Record<string, Record<string, number>> } | null;
  /** matched + extraFields = written + alreadyPresent + unusable + notPlaced, per phase, from what the saved state holds. */
  const identity = (c: Record<string, number>) => c.matched! + c.extraFields! === c.written! + c.alreadyPresent! + c.unusable! + c.notPlaced!;
  let movedTitle = '';
  let movedId = '';
  const cleanOrphan = () => raw.execute(sql`delete from activity_events where record_id = ${ORPHAN}`);

  beforeAll(async () => {
    // A record that lives in another database than the status field its event names, and an event of a record that is not there at all.
    const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
    const elsewhere = (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Pinewood Runner Elsewhere' })).json().id as string;
    movedTitle = 'Gate posts runner counters';
    movedId = await mkRecord(movedTitle, 'To do');
    await setStatus(movedId, 'Done');
    await raw.execute(sql`update records set database_id = ${elsewhere}, number = 9501 where id = ${movedId}`);
    await raw.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(activityEvents).values({ workspaceId: ws, recordId: ORPHAN, actorId: owner.id, type: 'record.updated', payload: { diff: { [statusId]: { from: null, to: opt['Done'] } } } });
    });
  }, 60_000);
  afterAll(async () => {
    await cleanOrphan();
  });

  it('a clean run, and a run stopped and continued (before or after the position is saved), report the same numbers, equal to one plain walk', { timeout: 180_000 }, async () => {
    const plain = await backfillStatusHistory(raw, { pauseMs: 0 });
    expect(plain.notPlaced).toBeGreaterThanOrEqual(2);
    expect(plain.alreadyPresent).toBeGreaterThanOrEqual(1);

    // Find the first batch after which the saved tally already holds BOTH fixture counts: stopping there puts the seam inside the counting.
    const probeKey = freshKey();
    let seamBatch = 0;
    await server(probeKey).runOnce({
      ...MEDIUM,
      afterSave: async (n: number) => {
        const d = await dropped(probeKey);
        if (!seamBatch && d && d.notPlaced >= 2) seamBatch = n;
      },
    });
    expect(seamBatch, 'premise: the fixture is reached by a batch of its own').toBeGreaterThan(1);
    const clean = (await dropped(probeKey))!;
    expect(clean.alreadyPresent).toBe(plain.alreadyPresent);
    expect(clean.notPlaced).toBe(plain.notPlaced);
    expect(clean.extraFields).toBe(plain.extraFields);
    expect(clean.phases).toEqual(plain.phases);
    expect(identity(clean.phases.activity!) && identity(clean.phases.field_changes!), 'the accounting adds up').toBe(true);

    for (const when of ['beforeSave', 'afterSave'] as const) {
      const key = freshKey();
      const boom = new Error('injected crash');
      await expect(server(key).runOnce({ ...MEDIUM, [when]: (n: number) => { if (n === seamBatch) throw boom; } })).rejects.toBe(boom);
      const halfway = (await dropped(key))!;
      // beforeSave: this batch's rows are written but its tally is not saved yet (so it is repeated, and must be added once).
      // afterSave: the tally already includes it (so the continuation starts after it).
      const atSeam = halfway.notPlaced >= 2;
      expect(atSeam, `${when}: the stop is on the seam`).toBe(when === 'afterSave');
      await server(key).runOnce(MEDIUM);
      const resumed = (await dropped(key))!;
      expect(identity(resumed.phases.activity!) && identity(resumed.phases.field_changes!), `${when}: adds up after the resume`).toBe(true);
      expect(await dropped(key), `${when}: identical to the clean run, nothing counted twice at the seam`).toEqual(clean);
    }
  });

  it('is numbers only in the saved state, the status and the overview, with no title, record id or workspace name', async () => {
    const key = freshKey();
    const s = server(key);
    await s.runOnce(MEDIUM);
    const text = JSON.stringify({ state: await stateOf(key), status: await s.status() });
    for (const forbidden of [movedTitle, movedId, ORPHAN, ws, 'Pinewood']) expect(text).not.toContain(forbidden);
    const leaves = (v: unknown): unknown[] => (v !== null && typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);
    expect(leaves((await dropped(key))!).every((x) => typeof x === 'number')).toBe(true);
    const status = await s.status();
    expect(status.alreadyPresent).toBe((await dropped(key))!.alreadyPresent);
    expect(status.notPlaced).toBe((await dropped(key))!.notPlaced);
    expect(status.extraFields).toBe((await dropped(key))!.extraFields);
    expect(Object.keys(status.phases!).sort()).toEqual(['activity', 'field_changes']);
  });

  it('a run that began before these numbers existed reports them as NOT COUNTED (null), never as 0; one that has not started is null too', async () => {
    const fresh = server(freshKey());
    expect(await fresh.status()).toMatchObject({ state: 'not_started', alreadyPresent: null, notPlaced: null, extraFields: null, phases: null });

    // A saved position from before this change: batches walked, no `dropped` in the row.
    const key = freshKey();
    const crashing = server(key);
    await expect(crashing.runOnce({ ...MEDIUM, afterSave: (n: number) => { if (n === 1) throw new Error('stop'); } })).rejects.toThrow('stop');
    await raw.execute(sql`UPDATE installation_state SET value = value - 'dropped' WHERE key = ${key}`);
    expect((await stateOf(key))!.dropped).toBeUndefined();
    const s = server(key);
    await s.runOnce(MEDIUM);
    expect(await s.status()).toMatchObject({ state: 'finished', alreadyPresent: null, notPlaced: null, extraFields: null, phases: null });
    expect((await stateOf(key))!.dropped, 'it stays "not counted" after the finish').toBeNull();
  });
});

describe('two servers starting together do not run it twice', () => {
  it('while one walks, the other finds the lock taken and writes nothing; afterwards it sees it finished', async () => {
    await wipe();
    const key = freshKey();
    const a = server(key);
    const b = server(key);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let aIsInBatchOne!: () => void;
    const inBatchOne = new Promise<void>((resolve) => (aIsInBatchOne = resolve));
    const walkA = a.runOnce({ ...SMALL, beforeSave: async (n) => { if (n === 1) { aIsInBatchOne(); await held; } } });
    await inBatchOne;

    const total = async () => Number((((await raw.execute(sql`SELECT count(*)::int AS n FROM record_status_changes`)) as unknown as { rows: Array<{ n: number }> }).rows[0]!.n));
    const before = await total();
    const rival = await b.runOnce(SMALL);
    expect(rival).toEqual({ outcome: 'busy', resumedFrom: null, batches: 0 });
    expect(await total(), 'the rival wrote nothing').toBe(before);

    release();
    const first = await walkA;
    expect(first.outcome).toBe('finished');
    expect(first.resumedFrom).toBeNull();
    expect(await rowsOf()).toHaveLength(10);
    expect((await b.runOnce(SMALL)).outcome).toBe('already_finished');
  });

  it('the lock is released when a run ends, even by a failure, so the next server can take over from the saved position', async () => {
    await wipe();
    const key = freshKey();
    const dying = server(key);
    await expect(dying.runOnce({ ...SMALL, afterSave: (n) => { if (n === 1) throw new Error('node died'); } })).rejects.toThrow('node died');
    const takeover = await server(key).runOnce(SMALL);
    expect(takeover.outcome).toBe('finished');
    expect(takeover.resumedFrom).not.toBeNull();
  });

  it('start() answers at once: nothing is awaited, so the start-up and the health check never wait for it', async () => {
    const key = freshKey();
    const s = server(key);
    const t0 = Date.now();
    const out = s.start({ batchSize: 1, pauseMs: 200 }) as unknown;
    expect(out).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(50);
    s.onModuleDestroy();
  });
});

describe('the two cleanups wait for it, on and after 27 December', () => {
  const NOW = AFTER_27_DEC;
  const old = new Date(NOW.getTime() - 400 * DAY);

  it('the activity purge deletes nothing while the backfill is unfinished, says why with counts only, and works as before once it has finished', async () => {
    const [ev] = await raw.insert(activityEvents).values({ workspaceId: ws, recordId: ids[0]!, actorId: owner.id, type: 'record.created', payload: {}, createdAt: old }).returning({ id: activityEvents.id });
    const exists = async () => (await raw.select({ id: activityEvents.id }).from(activityEvents).where(inArray(activityEvents.id, [ev!.id]))).length;
    const purge = app.get(ActivityRetentionService);
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const key = freshKey();
    const unfinished = server(key);
    try {
      const held = await purge.purge({ now: NOW, retentionDays: 30, pauseMs: 0, backfill: unfinished });
      expect(held).toMatchObject({ deleted: 0, held: true, heldFor: 'backfill', disabled: false });
      expect(await exists(), 'nothing was deleted').toBe(1);
      const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('activity_events purge held'));
      expect(line).toMatch(/status-history backfill has not finished \(not started: 0 batches, 0 rows written\); nothing is deleted until it has/);

      await unfinished.runOnce(SMALL);
      const after = await purge.purge({ now: NOW, retentionDays: 30, pauseMs: 0, backfill: unfinished });
      expect(after.held).toBe(false);
      expect(after.deleted).toBeGreaterThanOrEqual(1);
      expect(await exists(), 'the old event is deleted once the backfill has finished').toBe(0);
    } finally {
      log.mockRestore();
    }
  });

  it('the version-history purge likewise: nothing deleted while unfinished, the old rows go once it has finished', async () => {
    await raw.insert(billingSubscriptions).values({ workspaceId: ws, plan: 'free' }).onConflictDoNothing();
    const [older, newest] = await raw
      .insert(recordVersions)
      .values([
        { workspaceId: ws, recordId: ids[1]!, title: 'v1', values: {}, createdAt: old },
        { workspaceId: ws, recordId: ids[1]!, title: 'v2', values: {}, createdAt: new Date(old.getTime() + DAY) },
      ])
      .returning({ id: recordVersions.id });
    const present = async () => new Set((await raw.select({ id: recordVersions.id }).from(recordVersions).where(inArray(recordVersions.id, [older!.id, newest!.id]))).map((r) => r.id));
    const purge = app.get(VersionHistoryRetentionService);
    const key = freshKey();
    const unfinished = server(key);

    const held = await purge.purge({ now: NOW, perPlan: true, pauseMs: 0, backfill: unfinished });
    expect(held).toMatchObject({ deleted: 0, held: true, heldFor: 'backfill' });
    expect(await present()).toEqual(new Set([older!.id, newest!.id]));

    await unfinished.runOnce(SMALL);
    const after = await purge.purge({ now: NOW, perPlan: true, pauseMs: 0, backfill: unfinished });
    expect(after.held).toBe(false);
    expect(after.deleted).toBeGreaterThanOrEqual(1);
    // (the record has newer versions from the writes above, so neither old row is its baseline)
    expect(await present()).toEqual(new Set());
  });

  it('the date still holds on its own: a finished backfill does not open a purge before 27 December', async () => {
    const done = server(freshKey());
    await done.runOnce(SMALL);
    const before = new Date(PURGE_NOT_BEFORE.getTime() - DAY);
    expect(await app.get(ActivityRetentionService).purge({ now: before, retentionDays: 30, backfill: done })).toMatchObject({ held: true, heldFor: 'date', deleted: 0 });
    expect(await app.get(VersionHistoryRetentionService).purge({ now: before, perPlan: true, backfill: done })).toMatchObject({ held: true, heldFor: 'date', deleted: 0 });
  });

  it('the wiring: with no seam the purges ask the real service of this installation (test files run one at a time, so the shared row is flipped and restored here)', async () => {
    const real = app.get(StatusHistoryBackfillService);
    expect(await real.isFinished()).toBe(true);
    const saved = (await stateOf('status_history_backfill'))!;
    try {
      await raw.execute(sql`UPDATE installation_state SET value = value - 'finishedAt' WHERE key = 'status_history_backfill'`);
      expect(await real.isFinished()).toBe(false);
      expect(await app.get(ActivityRetentionService).purge({ now: NOW, retentionDays: 30, pauseMs: 0 })).toMatchObject({ held: true, heldFor: 'backfill', deleted: 0 });
      expect(await app.get(VersionHistoryRetentionService).purge({ now: NOW, perPlan: true, pauseMs: 0 })).toMatchObject({ held: true, heldFor: 'backfill', deleted: 0 });
    } finally {
      await raw.execute(sql`UPDATE installation_state SET value = ${JSON.stringify(saved)}::jsonb WHERE key = 'status_history_backfill'`);
    }
    expect(await real.isFinished()).toBe(true);
  });
});
