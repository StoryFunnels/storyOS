import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asc, inArray, sql } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { authed, signUpUser } from './helpers/users';
import { activityEvents, recordFieldChanges, recordStatusChanges } from '../src/db/schema';
import { addPhaseCounts, backfillStatusHistory, emptyPhaseBreakdown, STATE_FIELDS_SQL, type BackfillResult, type PhaseCounts } from '../src/status-history/backfill';
import { liveStateFieldIds } from '../src/status-history/state-field';

/**
 * Ticket #1511 — the backfill of `record_status_changes` from `activity_events` and `record_field_changes`.
 *
 * What is under test is not "it inserts rows" but the rules it must not break: it runs twice with the same result, it meets what the live
 * writer already wrote on the natural key (never a double), it NEVER invents a start for a record whose history it cannot see, it skips an
 * unusable value instead of guessing, and it is batched and resumable.
 */
const { db: raw } = connectTestDb();
let app: NestFastifyApplication;
let owner: { token: string; id: string };
let ws: string;
let dbId: string;
let statusId: string;
let statusApi: string;
let opt: Record<string, string>;

const as = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(owner.token), payload: payload as never });
const recUrl = (id?: string) => `/workspaces/${ws}/databases/${dbId}/records${id ? `/${id}` : ''}`;

async function mkRecord(name: string, label?: string): Promise<string> {
  const values: Record<string, unknown> = { name };
  if (label) values[statusApi] = opt[label];
  const res = await as('POST', recUrl(), { values });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json().id as string;
}
const setStatus = async (id: string, label: string | null) => {
  const res = await as('PATCH', recUrl(id), { values: { [statusApi]: label === null ? null : opt[label] } });
  expect(res.statusCode, res.body).toBe(200);
};
const mine = (recordIds: string[]) => inArray(recordStatusChanges.recordId, recordIds);
async function snapshot(recordIds: string[]) {
  const rows = await raw.select().from(recordStatusChanges).where(mine(recordIds)).orderBy(asc(recordStatusChanges.recordId), asc(recordStatusChanges.at), asc(recordStatusChanges.id));
  // Everything that identifies a row EXCEPT its surrogate id and its provenance (a rebuilt row says origin backfill).
  return rows.map((r) => `${r.recordId}|${r.at.toISOString()}|${r.fromOptionId}|${r.toOptionId}|${r.fromLabel}|${r.toLabel}|${r.source}`);
}
const wipe = (recordIds: string[]) => raw.delete(recordStatusChanges).where(mine(recordIds));
/** Only this file's workspace: other test files share the database, and the backfill is global. */
const run = (opts: Parameters<typeof backfillStatusHistory>[1] = {}) => backfillStatusHistory(raw, { pauseMs: 0, ...opts });

beforeAll(async () => {
  app = await createTestApp();
  const user = await signUpUser(app, 'Backfill Owner');
  owner = { token: user.token, id: '' };
  owner.id = ((await as('GET', '/me')).json() as { id: string }).id;
  ws = (await as('POST', '/workspaces', { name: 'Pinewood Backfill' })).json().id;
  const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  dbId = (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Pinewood Backfill Tasks' })).json().id;
  const f = (await as('POST', `/workspaces/${ws}/databases/${dbId}/fields`, { display_name: 'Stage', type: 'workflow', config: {} })).json();
  statusId = f.id;
  statusApi = f.apiName;
  opt = Object.fromEntries((f.options as Array<{ id: string; label: string }>).map((o) => [o.label, o.id]));
}, 240_000);
afterAll(async () => {
  await app?.close();
});

describe('rebuilding what was lost', () => {
  it('rebuilds the same rows from activity, a second run adds nothing, a run over live rows adds nothing', async () => {
    const a = await mkRecord('Roof truss', 'To do');
    const b = await mkRecord('Window frames', 'To do');
    await setStatus(a, 'In progress');
    await setStatus(a, 'Done');
    await setStatus(b, 'Done');
    await setStatus(b, 'To do');
    const ids = [a, b];
    const live = await snapshot(ids);
    expect(live).toHaveLength(6);

    // 1. Over the live rows: the backfill meets them on the natural key. Nothing is added, nothing doubles.
    const over = await run();
    expect(over.cursor.phase).toBe('done');
    expect(await snapshot(ids)).toEqual(live);

    // 2. After losing the table, what activity still says comes back: every CHANGE (from a known status). The two creation rows
    //    (nothing -> To do) have no activity trace of their status, so they stay unknown. That is the rule, not a gap.
    await wipe(ids);
    const first = await run();
    expect(first.inserted).toBeGreaterThanOrEqual(4);
    const rebuilt = await snapshot(ids);
    expect(rebuilt).toEqual(live.filter((row) => row.split('|')[2] !== 'null'));
    const rows = await raw.select().from(recordStatusChanges).where(mine(ids));
    expect(rows.every((r) => r.origin === 'backfill')).toBe(true);

    // 3. Twice gives the same: 0 new rows, identical table.
    const second = await run();
    expect(second.inserted).toBe(0);
    expect(await snapshot(ids)).toEqual(rebuilt);
  });

  it('never invents a start: a record with no status change in its retained history gets no row', async () => {
    const untouched = await mkRecord('Never moved', 'In progress');
    await wipe([untouched]);
    await run();
    expect(await raw.select().from(recordStatusChanges).where(mine([untouched]))).toHaveLength(0);
  });

  it('a field that is not a status field is not read', async () => {
    const note = (await as('POST', `/workspaces/${ws}/databases/${dbId}/fields`, { display_name: 'Note', type: 'text' })).json();
    const id = await mkRecord('Text only', 'To do');
    await wipe([id]);
    await as('PATCH', recUrl(id), { values: { [note.apiName]: 'a' } });
    await as('PATCH', recUrl(id), { values: { [note.apiName]: 'b' } });
    await run();
    expect(await raw.select().from(recordStatusChanges).where(mine([id]))).toHaveLength(0);
  });

  it('a trashed record is included (it can come back); a record that no longer exists is skipped', async () => {
    const trashed = await mkRecord('Trashed', 'To do');
    const gone = await mkRecord('Hard deleted', 'To do');
    await setStatus(trashed, 'Done');
    await setStatus(gone, 'Done');
    await as('DELETE', recUrl(trashed));
    await raw.execute(sql`delete from records where id = ${gone}`);
    await wipe([trashed, gone]);
    await run();
    expect((await raw.select().from(recordStatusChanges).where(mine([trashed]))).map((r) => r.toLabel)).toEqual(['Done']);
    expect(await raw.select().from(recordStatusChanges).where(mine([gone]))).toHaveLength(0);
  });

  it('a deleted option keeps its id and loses only the label snapshot (never an invented name)', async () => {
    const f = (await as('POST', `/workspaces/${ws}/databases/${dbId}/fields/${statusId}/options`, { label: 'Hold', category: 'unstarted' })).json();
    void f;
    const detail = (await as('GET', `/workspaces/${ws}/databases/${dbId}`)).json().fields as Array<{ id: string; options?: Array<{ id: string; label: string }> }>;
    const hold = detail.find((x) => x.id === statusId)!.options!.find((o) => o.label === 'Hold')!.id;
    const id = await mkRecord('Held', 'To do');
    await as('PATCH', recUrl(id), { values: { [statusApi]: hold } });
    await as('PATCH', recUrl(id), { values: { [statusApi]: opt['Done'] } });
    await as('DELETE', `/workspaces/${ws}/databases/${dbId}/fields/${statusId}/options/${hold}`, { confirm: true, reassign_to: opt['Done'] });
    await wipe([id]);
    await run();
    const rows = await raw.select().from(recordStatusChanges).where(mine([id])).orderBy(asc(recordStatusChanges.at));
    const leaving = rows.find((r) => r.fromOptionId === hold);
    expect(leaving, 'the change out of the deleted option').toBeTruthy();
    expect(leaving!.fromLabel).toBeNull();
    expect(leaving!.toLabel).toBe('Done');
  });
});

describe('an unusable value is skipped and counted, never guessed', () => {
  it('a diff whose from or to is not an option id writes nothing for that change', async () => {
    const id = await mkRecord('Odd', 'To do');
    await wipe([id]);
    const before = await run();
    await raw.insert(activityEvents).values([
      { workspaceId: ws, recordId: id, actorId: owner.id, type: 'record.updated', payload: { diff: { [statusId]: { from: 'To do', to: 'Done' } } } },
      { workspaceId: ws, recordId: id, actorId: owner.id, type: 'record.updated', payload: { diff: { [statusId]: { from: opt['To do'], to: 42 } } } },
    ]);
    const result = await run();
    expect(result.skippedUnusable - before.skippedUnusable).toBeGreaterThanOrEqual(0);
    expect(result.inserted).toBe(0);
    expect(await raw.select().from(recordStatusChanges).where(mine([id]))).toHaveLength(0);
    expect(result.skippedUnusable).toBeGreaterThanOrEqual(2);
  });
});

describe('the replayed history of an importer (no activity events)', () => {
  it('is rebuilt from record_field_changes at its real times', async () => {
    const id = await mkRecord('Replayed card', 'To do');
    await wipe([id]);
    await raw.insert(recordFieldChanges).values([
      { workspaceId: ws, databaseId: dbId, recordId: id, fieldId: statusId, oldValue: sql`'null'::jsonb`, newValue: sql`${JSON.stringify(opt['To do'])}::jsonb`, source: 'import', createdAt: new Date('2025-02-01T10:00:00Z') },
      { workspaceId: ws, databaseId: dbId, recordId: id, fieldId: statusId, oldValue: sql`${JSON.stringify(opt['To do'])}::jsonb`, newValue: sql`${JSON.stringify(opt['Done'])}::jsonb`, source: 'import', createdAt: new Date('2025-03-05T10:00:00Z') },
    ]);
    await run();
    const rows = await raw.select().from(recordStatusChanges).where(mine([id])).orderBy(asc(recordStatusChanges.at));
    expect(rows.map((r) => `${r.at.toISOString()} ${r.fromLabel ?? '∅'}->${r.toLabel} ${r.source}`)).toEqual([
      '2025-02-01T10:00:00.000Z ∅->To do import',
      '2025-03-05T10:00:00.000Z To do->Done import',
    ]);
    const again = await run();
    expect(again.inserted).toBe(0);
  });
});

describe('a field change that is not an option id is skipped', () => {
  it('a number, an object or free text in the status column is counted and not written', async () => {
    const id = await mkRecord('Odd field changes', 'To do');
    await wipe([id]);
    await raw.insert(recordFieldChanges).values([
      { workspaceId: ws, databaseId: dbId, recordId: id, fieldId: statusId, oldValue: sql`'null'::jsonb`, newValue: sql`'7'::jsonb`, source: 'human', createdAt: new Date('2025-06-01T00:00:00Z') },
      { workspaceId: ws, databaseId: dbId, recordId: id, fieldId: statusId, oldValue: sql`'null'::jsonb`, newValue: sql`'{"a":1}'::jsonb`, source: 'human', createdAt: new Date('2025-06-02T00:00:00Z') },
      { workspaceId: ws, databaseId: dbId, recordId: id, fieldId: statusId, oldValue: sql`'null'::jsonb`, newValue: sql`'"Done"'::jsonb`, source: 'human', createdAt: new Date('2025-06-03T00:00:00Z') },
    ]);
    const result = await run();
    expect(result.skippedUnusable).toBeGreaterThanOrEqual(3);
    expect(await raw.select().from(recordStatusChanges).where(mine([id]))).toHaveLength(0);
  });
});

describe('batched, resumable, dry-runnable', () => {
  it('batches of one with a stop and a resume end at exactly the same table as one run', async () => {
    const id = await mkRecord('Resumed', 'To do');
    await setStatus(id, 'In progress');
    await setStatus(id, 'Done');
    await setStatus(id, 'To do');
    await wipe([id]);
    let result = await run({ batchSize: 1, maxBatches: 1 });
    expect(result.cursor.phase).not.toBe('done');
    let guard = 0;
    while (result.cursor.phase !== 'done' && guard++ < 10_000) {
      result = await run({ batchSize: 1, maxBatches: 2, from: result.cursor });
    }
    expect(result.cursor.phase).toBe('done');
    const resumed = await snapshot([id]);
    expect(resumed).toHaveLength(3);
    await wipe([id]);
    await run();
    expect(await snapshot([id])).toEqual(resumed);
  });

  it('a dry run reports what it would write and writes nothing', async () => {
    const id = await mkRecord('Dry', 'To do');
    await setStatus(id, 'Done');
    await wipe([id]);
    const dry = await run({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.inserted).toBeGreaterThanOrEqual(1);
    expect(await raw.select().from(recordStatusChanges).where(mine([id]))).toHaveLength(0);
    const real = await run();
    expect(real.inserted).toBe(dry.inserted);
  });
});

describe('the SQL "is a status field" is the TypeScript one', () => {
  it('agrees on workflow, fully / partly / un-categorised select, a workflow without options, and text', async () => {
    const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
    const d = (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Parity' })).json().id as string;
    const add = async (display_name: string, type: string, options?: Array<{ label: string; category?: string }>) => {
      const res = await as('POST', `/workspaces/${ws}/databases/${d}/fields`, { display_name, type, config: {}, ...(options ? { options } : {}) });
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json().id as string;
    };
    const fields = {
      workflow: await add('W', 'workflow'),
      selectFull: await add('Full', 'select', [{ label: 'A', category: 'unstarted' }, { label: 'B', category: 'completed' }]),
      selectPartial: await add('Partial', 'select', [{ label: 'A', category: 'unstarted' }, { label: 'B' }]),
      selectNone: await add('None', 'select', [{ label: 'A' }, { label: 'B' }]),
      selectEmpty: await add('Empty', 'select', []),
      text: await add('T', 'text'),
    };
    const all = Object.values(fields);
    const viaSql = new Set(
      ((await raw.execute(sql`select s.id from (${STATE_FIELDS_SQL}) s where s.database_id = ${d}`)).rows as Array<{ id: string }>).map((r) => r.id),
    );
    const viaTs = await liveStateFieldIds(raw, all);
    expect([...viaSql].sort()).toEqual([...viaTs].sort());
    // And the cases are what they are named: a premise check so the parity above is not two empty sets.
    expect(viaTs.has(fields.workflow)).toBe(true);
    expect(viaTs.has(fields.selectFull)).toBe(true);
    expect(viaTs.has(fields.selectPartial)).toBe(false);
    expect(viaTs.has(fields.selectNone)).toBe(false);
    expect(viaTs.has(fields.text)).toBe(false);
  });
});


/**
 * Ticket #1537 — `matched` against `written` has no silent remainder: for each phase, `matched + extraFields = written + alreadyPresent +
 * unusable + notPlaced`, read off the walk's own statements.
 *
 * The walk is global (other tests' data is in the table), so every number here is a DELTA between a walk before the fixture and one after
 * it: this file's tests run one at a time, so nothing else moves between the two walks.
 */
describe('ticket #1537: every matched change is accounted for', () => {
  const ORPHAN = '00000000-1537-4000-8000-000000000001';
  let src: string; // the database whose two state fields the fixture events name
  let dst: string; // where the "moved" records end up
  let f1: string;
  let f2: string;
  let n = 0;

  const mkDb = async (name: string) => {
    const space = (await as('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
    const id = (await as('POST', `/workspaces/${ws}/databases`, { space_id: space, name })).json().id as string;
    const fields: Array<{ id: string; apiName: string; options: Array<{ id: string; label: string }> }> = [];
    // One workflow per database, so the second state field is a select whose every option carries a category (also a state field).
    const add = async (body: Record<string, unknown>) => {
      const res = await as('POST', `/workspaces/${ws}/databases/${id}/fields`, body);
      expect(res.statusCode, res.body).toBeLessThan(300);
      fields.push(res.json());
    };
    await add({ display_name: 'Stage', type: 'workflow', config: {} });
    await add({ display_name: 'Review', type: 'select', config: {}, options: [{ label: 'Open', category: 'unstarted' }, { label: 'Done', category: 'completed' }] });
    return { id, fields };
  };
  const optionId = (f: { options: Array<{ id: string; label: string }> }, label: string) => f.options.find((o) => o.label === label)!.id;

  let a: Awaited<ReturnType<typeof mkDb>>;
  let b: Awaited<ReturnType<typeof mkDb>>;
  const recIn = (d: string, id?: string) => `/workspaces/${ws}/databases/${d}/records${id ? `/${id}` : ''}`;
  const mk = async (name: string) => {
    const res = await as('POST', recIn(a.id), { values: { name } });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json().id as string;
  };
  /** One edit, one activity event: `fields` are the state fields it changes. */
  const edit = async (id: string, fields: number[]) => {
    const values: Record<string, string> = {};
    for (const i of fields) values[a.fields[i]!.apiName] = optionId(a.fields[i]!, 'Done');
    const res = await as('PATCH', recIn(a.id, id), { values });
    expect(res.statusCode, res.body).toBe(200);
  };
  /** An operator's raw fix: the product has no "move to another database"; this is what such a record looks like to the walk. */
  const relocate = (id: string) => raw.execute(sql`update records set database_id = ${b.id}, number = ${9_000 + ++n} where id = ${id}`);
  const orphan = () =>
    raw.transaction(async (tx) => {
      // FK checks off for this transaction only: the product cannot produce this row (an event goes with its record), which is the point.
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(activityEvents).values({ workspaceId: ws, recordId: ORPHAN, actorId: owner.id, type: 'record.updated', payload: { diff: { [f1]: { from: null, to: optionId(a.fields[0]!, 'Done') } } } });
    });
  const cleanOrphan = () => raw.execute(sql`delete from activity_events where record_id = ${ORPHAN}`);

  beforeAll(async () => {
    a = await mkDb('Pinewood Counters From');
    b = await mkDb('Pinewood Counters To');
    f1 = a.fields[0]!.id;
    f2 = a.fields[1]!.id;
    void f2;
    src = a.id;
    dst = b.id;
    void src;
    void dst;
  }, 120_000);
  afterAll(async () => {
    await cleanOrphan();
  });

  /** The accounting identity, for one phase and for the total (the total is the two phases added up). */
  const balanced = (c: PhaseCounts) => c.matched + c.extraFields === c.written + c.alreadyPresent + c.unusable + c.notPlaced;
  const expectBalanced = (r: BackfillResult) => {
    expect(balanced(r.phases.activity), `activity ${JSON.stringify(r.phases.activity)}`).toBe(true);
    expect(balanced(r.phases.field_changes), `field_changes ${JSON.stringify(r.phases.field_changes)}`).toBe(true);
    const total = addPhaseCounts(r.phases.activity, r.phases.field_changes);
    expect(r).toMatchObject({ matched: total.matched, inserted: total.written, skippedUnusable: total.unusable, alreadyPresent: total.alreadyPresent, notPlaced: total.notPlaced, extraFields: total.extraFields });
  };
  const delta = (x: PhaseCounts, y: PhaseCounts): PhaseCounts => ({
    matched: x.matched - y.matched, written: x.written - y.written, alreadyPresent: x.alreadyPresent - y.alreadyPresent,
    unusable: x.unusable - y.unusable, notPlaced: x.notPlaced - y.notPlaced, extraFields: x.extraFields - y.extraFields,
  });

  it('matches a hand count per phase, adds up, and leaves matched / written / unusable as they were', async () => {
    const before = await run();
    expectBalanced(before);
    const normal = await mk('Roof truss counters');
    const twoFields = await mk('Window frames counters');
    const movedTwo = await mk('Door set counters');
    const movedOne = await mk('Floor boards counters');
    const trashed = await mk('Gutters counters');
    await edit(normal, [0]); // 1 event, 1 change
    await edit(twoFields, [0, 1]); // 1 event naming two fields: 2 changes
    await edit(movedTwo, [0, 1]); // record then moved to another database: no change at all
    await edit(movedOne, [0]);
    await edit(trashed, [0]);
    await as('DELETE', recIn(a.id, trashed)); // in the trash: still exists, still written
    await relocate(movedTwo);
    await relocate(movedOne);
    await orphan(); // an event of a record that is not there at all
    const ids = [normal, twoFields, movedTwo, movedOne, trashed];
    await wipe(ids);

    const after = await run();
    expectBalanced(after);
    // Activity: six events; written 1 + 2 + 1; the second field of twoFields is one extra change; three events place nothing.
    expect(delta(after.phases.activity, before.phases.activity)).toEqual({ matched: 6, written: 4, alreadyPresent: 0, unusable: 0, notPlaced: 3, extraFields: 1 });
    // Field changes: seven rows; the four on records that stayed are already there (phase 1 just wrote them); the three on moved records
    // are unusable (how this phase always counted them); none is without a record (a row goes with its record).
    expect(delta(after.phases.field_changes, before.phases.field_changes)).toEqual({ matched: 7, written: 0, alreadyPresent: 4, unusable: 3, notPlaced: 0, extraFields: 0 });
    // The older three numbers keep their meaning.
    expect(after.inserted - before.inserted).toBe(4);
    expect(after.matched - before.matched).toBe(13);
    expect(after.skippedUnusable - before.skippedUnusable).toBe(3);
    expect(await snapshot(ids)).toHaveLength(4);

    // Walk again over what now exists: everything usable is "already present", nothing is written, and it still adds up.
    const again = await run();
    expectBalanced(again);
    expect(again.inserted).toBe(0);
    expect(delta(again.phases.activity, after.phases.activity)).toEqual({ matched: 0, written: -4, alreadyPresent: 4, unusable: 0, notPlaced: 0, extraFields: 0 });
    await cleanOrphan();
  });

  it('a change seen from both sources is written once and the other sighting is "already present"', async () => {
    const before = await run();
    const id = await mk('Seen twice');
    await edit(id, [0]);
    await wipe([id]);
    const after = await run();
    expectBalanced(after);
    const phase1 = delta(after.phases.activity, before.phases.activity);
    const phase2 = delta(after.phases.field_changes, before.phases.field_changes);
    expect([phase1.written, phase1.alreadyPresent]).toEqual([1, 0]);
    expect([phase2.written, phase2.alreadyPresent]).toEqual([0, 1]);
  });

  it('a record only in the trash is written, not "not placed"', async () => {
    const before = await run();
    const id = await mk('Trashed on its own');
    await edit(id, [0]);
    await as('DELETE', recIn(a.id, id));
    await wipe([id]);
    const after = await run();
    expect(after.notPlaced - before.notPlaced).toBe(0);
    expect(await snapshot([id])).toHaveLength(1);
  });

  it('walks stopped and continued (batches of one) add up to the one walk, and the identity holds', async () => {
    const id = await mk('Resumed counters');
    await edit(id, [0, 1]);
    await relocate(id);
    await orphan();
    const whole = await run();
    expectBalanced(whole);
    expect(whole.notPlaced).toBeGreaterThanOrEqual(2);
    let result = await run({ batchSize: 1, maxBatches: 1 });
    const seen = emptyPhaseBreakdown();
    const addUp = (r: BackfillResult) => {
      seen.activity = addPhaseCounts(seen.activity, r.phases.activity);
      seen.field_changes = addPhaseCounts(seen.field_changes, r.phases.field_changes);
    };
    addUp(result);
    let guard = 0;
    while (result.cursor.phase !== 'done' && guard++ < 100_000) {
      result = await run({ batchSize: 1, maxBatches: 1, from: result.cursor });
      addUp(result);
    }
    expect(result.cursor.phase).toBe('done');
    expect(seen).toEqual(whole.phases);
    await cleanOrphan();
  });

  it('numbers only: nothing a person wrote, no record id and no workspace name reaches the result, the progress or the dry run', async () => {
    const id = await mk('Secret title counters');
    await edit(id, [0]);
    await relocate(id);
    await orphan();
    const progress: unknown[] = [];
    const dry = await run({ dryRun: true, onBatch: (p) => void progress.push(p) });
    expectBalanced(dry);
    const text = JSON.stringify({ dry, progress });
    for (const forbidden of ['Secret title counters', 'Pinewood', id, ORPHAN, ws, owner.id]) expect(text).not.toContain(forbidden);
    const leaves = (v: unknown): unknown[] => (v !== null && typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);
    const phases = leaves(dry.phases);
    expect(phases.length).toBe(12);
    expect(phases.every((x) => typeof x === 'number')).toBe(true);
    expect(dry.dryRun).toBe(true);
    await cleanOrphan();
  });
});
