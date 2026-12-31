import { NotFoundException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PURGE_NOT_BEFORE } from '../activity/activity-retention.service';
import { windowClock } from '../activity/history-window';
import type { Db } from '../db/client';
import { RecordsService } from './records.service';

// Ticket #1577 — these tests are about restore/preview/list, not the plan window (that is test/version-history-window.test.ts).
// The window reads the REAL clock from PURGE_NOT_BEFORE (2026-12-27 UTC) on and then needs a join this fake db does not have, so
// the file passed until that date and failed 10/10 from it. Pin the read-side clock to just before the date: the file no longer
// depends on when it runs.
let realWindowNow: typeof windowClock.now;
beforeAll(() => {
  realWindowNow = windowClock.now;
  windowClock.now = () => new Date(PURGE_NOT_BEFORE.getTime() - 24 * 60 * 60 * 1000);
});
afterAll(() => {
  windowClock.now = realWindowNow;
});

const WORKSPACE_ID = 'ws-1';
const DATABASE_ID = 'db-1';
const RECORD_ID = 'rec-1';
const ACTOR_ID = 'user-1';

const baseRow = {
  id: RECORD_ID,
  databaseId: DATABASE_ID,
  number: 1,
  title: 'Current title',
  values: { field_a: 'current value' },
  computedValues: {},
  position: 'a0',
  createdBy: ACTOR_ID,
  updatedBy: ACTOR_ID,
  deletedAt: null,
  createdAt: new Date('2026-07-01T00:00:00Z'),
  updatedAt: new Date('2026-07-10T00:00:00Z'),
};

/** Fake Db exposing only the query/transaction surface RecordsService touches for versions. */
function makeDb(opts: {
  row?: typeof baseRow | null;
  version?: { id: string; recordId: string; title: string; values: unknown } | null;
  versionRows?: Array<{
    id: string;
    title: string;
    actorId: string | null;
    createdAt: Date;
    source?: string;
    agentId?: string | null;
    agentName?: string | null;
  }>;
}) {
  const inserted: Array<{ table: string; values: unknown }> = [];
  const updated: Array<{ table: string; patch: unknown }> = [];
  let tableTag = '';
  // ticket #1577: what the history-window read did. `joins` = how often historyFloor reached its workspace lookup (the join);
  // `wheres` = the conditions the version-list query was built with.
  const joins: unknown[] = [];
  const wheres: unknown[] = [];

  const db = {
    query: {
      records: {
        findFirst: vi.fn().mockResolvedValue(opts.row === undefined ? baseRow : opts.row),
      },
      fields: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      // ticket #1363: fieldDefs() also reads the database's identifier prefix (none here)
      databases: {
        findFirst: vi.fn().mockResolvedValue({ identifierPrefix: null }),
      },
      selectOptions: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      recordVersions: {
        findFirst: vi.fn().mockResolvedValue(opts.version === undefined ? null : opts.version),
        findMany: vi.fn().mockResolvedValue(opts.versionRows ?? []),
      },
    },
    // #851 — listVersions now reads through the select builder (it needs the exact microsecond
    // text of created_at for its cursor), so the fake exposes that chain too. The paging
    // behaviour itself is exercised against a real database in test/keyset-siblings.test.ts.
    select: vi.fn(() => ({
      from: () => ({
        // ticket #1386 historyFloor: records JOIN databases -> the record's workspace. Only reached once the window is open.
        innerJoin: () => ({
          where: () => ({
            limit: async () => {
              joins.push(1);
              return [{ workspaceId: WORKSPACE_ID }];
            },
          }),
        }),
        where: (cond: unknown) => {
          wheres.push(cond);
          return {
            // #1180: restoreVersion by an agent source looks up whether the database is the Agents system database (.where().limit()):
            // in this fake it is an ordinary database, so no row. The real refusal is tested in test/agent-tools-model.test.ts.
            limit: async () => [],
            orderBy: () => ({
              limit: async () =>
                (opts.versionRows ?? []).map((r) => ({ ...r, cursorTs: r.createdAt.toISOString().replace('Z', '000Z') })),
            }),
          };
        },
      }),
    })),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        insert: (_table: { _tag?: string }) => {
          // drizzle table objects don't carry a friendly name; tag by call order instead.
          tableTag = tableTag === '' ? 'record_versions' : 'activity_events';
          return {
            values: async (v: unknown) => {
              inserted.push({ table: tableTag, values: v });
              return [];
            },
          };
        },
        update: (_table: unknown) => ({
          set: (patch: unknown) => {
            updated.push({ table: 'records', patch });
            return {
              where: () => ({
                returning: async () => [{ ...baseRow, ...(patch as object) }],
              }),
            };
          },
        }),
      };
      return cb(tx);
    },
  };
  return { db: db as unknown as Db, inserted, updated, joins, wheres };
}

function makeService(db: Db, historyRetentionDays = Infinity) {
  return new RecordsService(
    db,
    { notify: vi.fn() } as never,
    { emit: vi.fn() } as never,
    { syncRecordMentions: vi.fn() } as never,
    { recordWrites: vi.fn() } as never,
    // #31: these unit tests exercise paths that never reach history capture;
    // an unlimited window keeps them honest either way (a 0 would silently
    // disable capture and make a future capture test pass for the wrong reason).
    { getLimits: vi.fn().mockResolvedValue({ historyRetentionDays }) } as never,
    // #469: these unit tests never exercise a guest-scoped call (membership is
    // always omitted), so AccessService is never consulted.
    { effectiveForDatabase: vi.fn() } as never,
    // #273: these unit tests never exercise notifyWatchers' email leg.
    { notify: vi.fn() } as never,
    // #599: these unit tests never exercise duplicate(), so AttachmentsService
    // is never consulted.
    { duplicateAll: vi.fn() } as never,
    // #542 Phase 2: these unit tests never exercise a delete path, so the
    // action-class gate is never consulted.
    { check: vi.fn().mockResolvedValue({ held: false }) } as never,
    // #231: these unit tests never define a validation rule.
    { enforce: vi.fn().mockResolvedValue(undefined) } as never,
    // #1104: no per-agent write gate is declared in these unit tests.
    { check: vi.fn().mockResolvedValue({ held: false }), matching: vi.fn().mockResolvedValue([]) } as never,
    // #1178: no run credential in these unit tests, so the agent's delete policy is never consulted.
    { holdIfAgentPolicy: vi.fn().mockResolvedValue(undefined) } as never,
  );
}

describe('RecordsService.restoreVersion', () => {
  it('throws NotFoundException when the version does not exist (or belongs to another record)', async () => {
    const { db } = makeDb({ version: null });
    const service = makeService(db);
    await expect(
      service.restoreVersion(WORKSPACE_ID, DATABASE_ID, RECORD_ID, 'missing-version', ACTOR_ID),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('is a no-op (no writes) when the version snapshot matches the current row', async () => {
    const { db, inserted, updated } = makeDb({
      version: { id: 'v1', recordId: RECORD_ID, title: baseRow.title, values: baseRow.values },
    });
    const service = makeService(db);
    const result = await service.restoreVersion(WORKSPACE_ID, DATABASE_ID, RECORD_ID, 'v1', ACTOR_ID);
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
    expect(result.title).toBe(baseRow.title);
  });

  it('snapshots the current state, writes the target snapshot back, and logs an activity event', async () => {
    const { db, inserted, updated } = makeDb({
      version: {
        id: 'v1',
        recordId: RECORD_ID,
        title: 'Old title',
        values: { field_a: 'old value' },
      },
    });
    const service = makeService(db);
    const result = await service.restoreVersion(WORKSPACE_ID, DATABASE_ID, RECORD_ID, 'v1', ACTOR_ID);

    // The state we're about to overwrite gets captured first, so the restore is itself undoable.
    const versionSnapshot = inserted.find((i) => i.table === 'record_versions');
    expect(versionSnapshot?.values).toMatchObject({
      workspaceId: WORKSPACE_ID,
      recordId: RECORD_ID,
      title: baseRow.title,
      values: baseRow.values,
    });

    // The record row is overwritten with the target snapshot, not merged.
    expect(updated[0]?.patch).toMatchObject({ values: { field_a: 'old value' }, title: 'Old title' });

    // The restore shows up in the existing activity trail like a normal edit.
    const activity = inserted.find((i) => i.table === 'activity_events');
    expect(activity?.values).toMatchObject({
      type: 'record.updated',
      payload: {
        diff: { field_a: { from: 'current value', to: 'old value' }, title: { from: 'Current title', to: 'Old title' } },
        restored_from_version_id: 'v1',
      },
    });

    expect(result.title).toBe('Old title');
  });

  it('#677 — threads source/agentId/agentName through to BOTH the snapshot and the activity event', async () => {
    const { db, inserted } = makeDb({
      version: { id: 'v1', recordId: RECORD_ID, title: 'Old title', values: { field_a: 'old value' } },
    });
    const service = makeService(db);
    await service.restoreVersion(WORKSPACE_ID, DATABASE_ID, RECORD_ID, 'v1', ACTOR_ID, 'agent', 'agent-1', 'Bot');

    const versionSnapshot = inserted.find((i) => i.table === 'record_versions');
    expect(versionSnapshot?.values).toMatchObject({ source: 'agent', agentId: 'agent-1', agentName: 'Bot' });
    const activity = inserted.find((i) => i.table === 'activity_events');
    expect(activity?.values).toMatchObject({ source: 'agent', agentId: 'agent-1', agentName: 'Bot' });
  });

  it('#677 — defaults to source: human with no agent badge when the caller passes nothing extra', async () => {
    const { db, inserted } = makeDb({
      version: { id: 'v1', recordId: RECORD_ID, title: 'Old title', values: { field_a: 'old value' } },
    });
    const service = makeService(db);
    await service.restoreVersion(WORKSPACE_ID, DATABASE_ID, RECORD_ID, 'v1', ACTOR_ID);

    const versionSnapshot = inserted.find((i) => i.table === 'record_versions');
    expect(versionSnapshot?.values).toMatchObject({ source: 'human', agentId: undefined, agentName: undefined });
  });
});

describe('RecordsService.getVersion (#39 — restore preview)', () => {
  it('throws NotFoundException when the version does not exist (or belongs to another record)', async () => {
    const { db } = makeDb({ version: null });
    const service = makeService(db);
    await expect(service.getVersion(DATABASE_ID, RECORD_ID, 'missing-version')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('previews an empty diff when the version snapshot matches the current row', async () => {
    const { db } = makeDb({
      version: { id: 'v1', recordId: RECORD_ID, title: baseRow.title, values: baseRow.values },
    });
    const service = makeService(db);
    const result = await service.getVersion(DATABASE_ID, RECORD_ID, 'v1');
    expect(result.preview).toEqual([]);
    expect(result.id).toBe('v1');
  });

  it('previews each differing field named from the CURRENT record\'s perspective (restoring goes current → old)', async () => {
    const { db, inserted, updated } = makeDb({
      version: {
        id: 'v1',
        recordId: RECORD_ID,
        title: 'Old title',
        values: { field_a: 'old value' },
      },
    });
    const service = makeService(db);
    const result = await service.getVersion(DATABASE_ID, RECORD_ID, 'v1');

    // Same direction restoreVersion's own diff logs: current -> old, since
    // that is what applying this restore will actually change.
    const titleEntry = result.preview.find((p) => p.field_id === null);
    expect(titleEntry).toMatchObject({ current_display: baseRow.title, restored_display: 'Old title' });

    const fieldEntry = result.preview.find((p) => p.field_name === '(deleted field)');
    expect(fieldEntry).toMatchObject({ current_display: 'current value', restored_display: 'old value' });

    // Read-only: previewing must never write anything, unlike restoreVersion.
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });
});

describe('RecordsService.listVersions', () => {
  it('maps rows to the public shape — including #677 attribution — and reports no next cursor on the last page', async () => {
    const rows = [
      { id: 'v2', title: 'B', actorId: ACTOR_ID, createdAt: new Date('2026-07-02T00:00:00Z'), source: 'agent', agentId: 'agent-1', agentName: 'Bot' },
      { id: 'v1', title: 'A', actorId: ACTOR_ID, createdAt: new Date('2026-07-01T00:00:00Z'), source: 'human', agentId: null, agentName: null },
    ];
    const { db } = makeDb({ versionRows: rows });
    const service = makeService(db);
    const result = await service.listVersions(RECORD_ID, 50);
    expect(result.data).toEqual([
      { id: 'v2', title: 'B', actor_id: ACTOR_ID, source: 'agent', agent_id: 'agent-1', agent_name: 'Bot', created_at: rows[0]!.createdAt },
      { id: 'v1', title: 'A', actor_id: ACTOR_ID, source: 'human', agent_id: null, agent_name: null, created_at: rows[1]!.createdAt },
    ]);
    expect(result.has_more).toBe(false);
    expect(result.next_cursor).toBeNull();
  });

  it('signals has_more and a usable cursor when the page is full', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      id: `v${i}`,
      title: `T${i}`,
      actorId: ACTOR_ID,
      createdAt: new Date(2026, 6, 3 - i),
    }));
    const { db } = makeDb({ versionRows: rows });
    const service = makeService(db);
    const result = await service.listVersions(RECORD_ID, 2);
    expect(result.data).toHaveLength(2);
    expect(result.has_more).toBe(true);
    expect(result.next_cursor).not.toBeNull();
  });
});

// ticket #1577 — BOTH sides of PURGE_NOT_BEFORE (ticket #1386), so pinning the clock before the date does not just hide the
// after-date path. Before: no floor, and not even the workspace lookup. After: the join runs and the plan window is the floor.
describe('RecordsService.listVersions — history window around PURGE_NOT_BEFORE', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const dialect = new PgDialect();
  /** Instants bound into the version-list query (drizzle binds a timestamp as an ISO string): for a first page the plan-window floor is the only one. */
  const dateParams = (cond: unknown) =>
    dialect
      .sqlToQuery(cond as never)
      .params.filter((p): p is string => typeof p === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(p))
      .map((p) => new Date(p));

  const withClock = async (now: Date, run: () => Promise<void>) => {
    const prev = windowClock.now;
    windowClock.now = () => now;
    try {
      await run();
    } finally {
      windowClock.now = prev;
    }
  };

  it('before the date: no floor and no workspace lookup, even for a 7-day plan', async () => {
    await withClock(new Date(PURGE_NOT_BEFORE.getTime() - 1), async () => {
      const { db, joins, wheres } = makeDb({ versionRows: [] });
      await makeService(db, 7).listVersions(RECORD_ID, 50);
      expect(joins).toHaveLength(0);
      expect(dateParams(wheres[0])).toEqual([]);
    });
  });

  it('on the date: the join runs and the plan window is the floor', async () => {
    await withClock(PURGE_NOT_BEFORE, async () => {
      const { db, joins, wheres } = makeDb({ versionRows: [] });
      await makeService(db, 7).listVersions(RECORD_ID, 50);
      expect(joins).toHaveLength(1);
      expect(dateParams(wheres[0]).map((d) => d.getTime())).toEqual([PURGE_NOT_BEFORE.getTime() - 7 * DAY]);
    });
  });

  it('after the date: an unlimited plan (self-hosted) still joins but applies no floor', async () => {
    await withClock(new Date(PURGE_NOT_BEFORE.getTime() + 30 * DAY), async () => {
      const { db, joins, wheres } = makeDb({ versionRows: [] });
      await makeService(db, Infinity).listVersions(RECORD_ID, 50);
      expect(joins).toHaveLength(1);
      expect(dateParams(wheres[0])).toEqual([]);
    });
  });
});
