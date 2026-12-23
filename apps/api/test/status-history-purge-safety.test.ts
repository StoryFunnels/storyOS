import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// Before ANY import: a Stripe key is what makes this deployment "hosted", which is what puts both purges on their per-plan path.
vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_status_history_detection';
});

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { signUpUser } from './helpers/users';
import { call } from './helpers/members';
import { activityEvents, billingSubscriptions, recordFieldChanges, recordStatusChanges, recordVersions } from '../src/db/schema';
import { ActivityRetentionService, PURGE_NOT_BEFORE } from '../src/activity/activity-retention.service';
import { VersionHistoryRetentionService } from '../src/activity/version-history-retention.service';

/**
 * Ticket #1511 — the status history survives both purges, and nobody reads it by accident.
 *
 * The table exists because activity (30 days on Free) and version history (14 days on Free) are deleted on schedule from 2026-12-27.
 * What is under test is the claim that the purges never touch it, shown with a clock AFTER that date and with rows OLDER than every plan
 * window, next to the rows the purges DO delete (otherwise "kept" proves nothing: a purge that deleted nothing would pass).
 */
const { db: raw } = connectTestDb();
let app: NestFastifyApplication;
const DAY = 24 * 60 * 60 * 1000;
const AFTER = new Date(PURGE_NOT_BEFORE.getTime() + 400 * DAY);
const ago = (days: number) => new Date(AFTER.getTime() - days * DAY);
const OPEN = new Date(0);

type Plan = 'free' | 'pro' | 'business' | 'enterprise';
async function newWs(plan: Plan) {
  const owner = await signUpUser(app, `Purge Owner ${Math.random().toString(36).slice(2, 8)}`);
  const as = (method: string, url: string, payload?: unknown) => call(app, owner.token, method, url, payload);
  const ws = (await as('POST', '/workspaces', { name: `Purge ${plan}` })).json().id as string;
  if (plan !== 'free') await raw.insert(billingSubscriptions).values({ workspaceId: ws, plan });
  const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id as string;
  const db = (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Pinewood Purge' })).json().id as string;
  const field = (await as('POST', `/workspaces/${ws}/databases/${db}/fields`, { display_name: 'Stage', type: 'workflow', config: {} })).json();
  const opt = Object.fromEntries((field.options as Array<{ id: string; label: string }>).map((o) => [o.label, o.id]));
  const rec = (await as('POST', `/workspaces/${ws}/databases/${db}/records`, { values: { name: 'Purged card', [field.apiName]: opt['To do'] } })).json().id as string;
  return { as, ws, db, rec, fieldId: field.id as string, opt };
}
type Ws = Awaited<ReturnType<typeof newWs>>;

/** One OLD row in each of the three things a purge deletes, and one OLD status row (older than every plan window, Enterprise's 1825 days included). */
async function seedOld(w: Ws, label: string) {
  const [event] = await raw.insert(activityEvents).values({ workspaceId: w.ws, recordId: w.rec, type: 'comment.created', payload: {}, createdAt: ago(3000) }).returning({ id: activityEvents.id });
  // The NEWEST version of a record is its restore baseline and is never purged, so a newer one sits beside the old one.
  const [version] = await raw.insert(recordVersions).values({ workspaceId: w.ws, recordId: w.rec, title: 'Old card version', values: {}, createdAt: ago(3000) }).returning({ id: recordVersions.id });
  await raw.insert(recordVersions).values({ workspaceId: w.ws, recordId: w.rec, title: 'Baseline card version', values: {}, createdAt: ago(2990) });
  const [change] = await raw.insert(recordFieldChanges).values({ workspaceId: w.ws, databaseId: w.db, recordId: w.rec, fieldId: null, oldValue: 'a', newValue: 'b', createdAt: ago(3000) }).returning({ id: recordFieldChanges.id });
  const [status] = await raw
    .insert(recordStatusChanges)
    .values({ workspaceId: w.ws, databaseId: w.db, recordId: w.rec, fieldId: w.fieldId, fromOptionId: w.opt['To do']!, toOptionId: w.opt['Done']!, fromLabel: label, toLabel: label, at: ago(3000), source: 'human' })
    .returning({ id: recordStatusChanges.id });
  return { event: event!.id, version: version!.id, change: change!.id, status: status!.id };
}
const there = async (ids: { event: string; version: string; change: string; status: string }) => ({
  event: (await raw.select({ id: activityEvents.id }).from(activityEvents).where(eq(activityEvents.id, ids.event))).length === 1,
  version: (await raw.select({ id: recordVersions.id }).from(recordVersions).where(eq(recordVersions.id, ids.version))).length === 1,
  change: (await raw.select({ id: recordFieldChanges.id }).from(recordFieldChanges).where(eq(recordFieldChanges.id, ids.change))).length === 1,
  status: (await raw.select({ id: recordStatusChanges.id }).from(recordStatusChanges).where(eq(recordStatusChanges.id, ids.status))).length === 1,
});

beforeAll(async () => {
  app = await createTestApp();
}, 240_000);
afterAll(async () => {
  await app?.close();
});

describe('both purges, run with a clock after 27 December 2026, leave the status history alone on every plan', () => {
  const plans: Plan[] = ['free', 'pro', 'business', 'enterprise'];
  for (const plan of plans) {
    it(`${plan}: old activity, version history and field changes are deleted by the purges (when the plan says so); the old status row is not`, async () => {
      const w = await newWs(plan);
      const old = await seedOld(w, `STATUS-${plan}`);
      expect(Object.values(await there(old)), 'premise: all four rows exist before').toEqual([true, true, true, true]);

      const activity = await app.get(ActivityRetentionService).purge({ now: AFTER, notBefore: OPEN, pauseMs: 0, perPlan: true, retentionDays: undefined });
      const versions = await app.get(VersionHistoryRetentionService).purge({ now: AFTER, notBefore: OPEN, pauseMs: 0, perPlan: true });
      expect(activity.held || versions.held).toBe(false);

      const after = await there(old);
      expect(after.status, 'the status history is never purged').toBe(true);
      // 3000 days is older than every window (Enterprise: 1825 for version history; activity is kept forever on Enterprise).
      expect(after.version, 'premise: the version-history purge ran over this workspace').toBe(false);
      expect(after.change, 'premise: and deleted its old field change').toBe(false);
      if (plan !== 'enterprise') expect(after.event, 'premise: the activity purge ran over this workspace').toBe(false);
    });
  }

  it('the gate holds the real default clock: before 27 December nothing is deleted at all, the status row included', async () => {
    const w = await newWs('free');
    const old = await seedOld(w, 'STATUS-GATE');
    const before = new Date(PURGE_NOT_BEFORE.getTime() - DAY);
    const activity = await app.get(ActivityRetentionService).purge({ now: before, pauseMs: 0, perPlan: true, retentionDays: undefined });
    const versions = await app.get(VersionHistoryRetentionService).purge({ now: before, pauseMs: 0, perPlan: true });
    expect(activity.held).toBe(true);
    expect(versions.held).toBe(true);
    expect(Object.values(await there(old))).toEqual([true, true, true, true]);
  });
});

describe('deleting a record deletes its status history, the purges do not', () => {
  it('a record that is gone takes its status rows with it', async () => {
    const w = await newWs('pro');
    const old = await seedOld(w, 'STATUS-CASCADE');
    await raw.execute(sql`delete from records where id = ${w.rec}`);
    expect((await there(old)).status).toBe(false);
  });
});

describe('nobody reads the status history by accident: a person sees only what the plan sold', () => {
  const SECRET = 'SECRET-STATUS-LABEL';
  it('the audit log, the activity feeds and the record history do not return the status table', async () => {
    const w = await newWs('free');
    await seedOld(w, SECRET);
    // Newer than any window too, so the plan limit is not what hides it.
    await raw.insert(recordStatusChanges).values({ workspaceId: w.ws, databaseId: w.db, recordId: w.rec, fieldId: w.fieldId, fromOptionId: w.opt['To do']!, toOptionId: w.opt['Done']!, fromLabel: SECRET, toLabel: SECRET, at: new Date(), source: 'human' });
    const urls = [
      `/workspaces/${w.ws}/audit-log`,
      `/workspaces/${w.ws}/databases/${w.db}/activity`,
      `/workspaces/${w.ws}/databases/${w.db}/records/${w.rec}/activity`,
      `/workspaces/${w.ws}/databases/${w.db}/records/${w.rec}/versions`,
      `/workspaces/${w.ws}/databases/${w.db}/records/${w.rec}/versions/changes`,
    ];
    for (const url of urls) {
      const res = await w.as('GET', url);
      expect(res.statusCode, `${url}: ${res.body}`).toBeLessThan(500);
      expect(res.body, `${url} must not carry the status history`).not.toContain(SECRET);
    }
  });

  it('only the schema, the capture, the backfill, the importer replay and the internal read service reference the table', () => {
    const root = join(__dirname, '..', 'src');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) {
          // Comments may name the table; code may not.
          const text = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\/\/.*$/gm, '');
          if (/recordStatusChanges|record_status_changes/.test(text)) hits.push(relative(root, full));
        }
      }
    };
    walk(root);
    expect(hits.sort()).toEqual(
      [
        'db/schema.ts',
        'migration-framework/import-history.service.ts', // writes (importer replay)
        'status-history/backfill.ts', // writes (backfill)
        'status-history/capture.ts', // writes (live capture)
        'status-history/status-history.service.ts', // the internal read side, no route
      ].sort(),
    );
  });

  it('no controller injects the read service: this ticket adds no route', () => {
    const root = join(__dirname, '..', 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.controller\.ts$/.test(name) && /StatusHistoryService|status-history/.test(readFileSync(full, 'utf8'))) offenders.push(relative(root, full));
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

