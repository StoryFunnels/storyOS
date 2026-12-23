import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { authed, signUpUser } from './helpers/users';
import { liveFormUrl, trackFormToken } from './helpers/form-token';
import { recordFieldChanges, recordStatusChanges, records } from '../src/db/schema';
import { AutomationActionsService } from '../src/automations/actions.service';
import { BulkRecordJobsService } from '../src/records/bulk-record-jobs.service';
import { RecordsService } from '../src/records/records.service';
import { TokensService } from '../src/tokens/tokens.service';
import { EntitlementsService } from '../src/billing/entitlements.service';
import { ImportHistoryService } from '../src/migration-framework/import-history.service';
import { StatusHistoryService } from '../src/status-history/status-history.service';
import { insertStatusChanges } from '../src/status-history/capture';

/**
 * Ticket #1511 — every way a status can change writes a row to `record_status_changes`, on every plan.
 *
 * Table-driven: one case per write path, each driven through the REAL entry point (an HTTP route, or the service the route / the
 * automation executor / the importer calls), against fake Pinewood data. A case asserts the whole row (from, to, source, label
 * snapshots), never just "a row appeared", and the cases that must write NOTHING (a no-op, a non-status edit) are in the same table so
 * a hook that fires too often fails here too.
 */
const { db: raw } = connectTestDb();
let app: NestFastifyApplication;
let owner: { token: string; id: string };
let ws: string;
let dbId: string;
let statusId: string;
let statusApi: string;
let opt: Record<string, string>; // label -> option id
let recordsService: RecordsService;
let actions: AutomationActionsService;
let tokens: TokensService;
let jobs: BulkRecordJobsService;
let importHistory: ImportHistoryService;
let history: StatusHistoryService;
let agentToken: string;
let mcpToken: string;

const as = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
const recUrl = (id?: string) => `/workspaces/${ws}/databases/${dbId}/records${id ? `/${id}` : ''}`;

async function mk(name: string, label?: string): Promise<string> {
  const values: Record<string, unknown> = { name };
  if (label) values[statusApi] = opt[label];
  const res = await as(owner.token, 'POST', recUrl(), { values });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json().id as string;
}
const patch = (id: string, label: string | null, token = owner.token) =>
  as(token, 'PATCH', recUrl(id), { values: { [statusApi]: label === null ? null : opt[label] } });

async function rowsOf(recordId: string) {
  return raw
    .select()
    .from(recordStatusChanges)
    .where(eq(recordStatusChanges.recordId, recordId))
    .orderBy(asc(recordStatusChanges.at), asc(recordStatusChanges.id));
}
/** The trail as a readable list: "from -> to (source)". */
async function trail(recordId: string): Promise<string[]> {
  return (await rowsOf(recordId)).map((r) => `${r.fromLabel ?? '∅'} -> ${r.toLabel ?? '∅'} (${r.source})`);
}
async function addOption(label: string, category: string): Promise<string> {
  const res = await as(owner.token, 'POST', `/workspaces/${ws}/databases/${dbId}/fields/${statusId}/options`, { label, category });
  expect(res.statusCode, res.body).toBeLessThan(300);
  const detail = (await as(owner.token, 'GET', `/workspaces/${ws}/databases/${dbId}`)).json().fields as Array<{ id: string; options?: Array<{ id: string; label: string }> }>;
  return detail.find((f) => f.id === statusId)!.options!.find((o) => o.label === label)!.id;
}
const idsOf = async (rows: Array<{ id: string }>) => rows.map((r) => r.id);

beforeAll(async () => {
  app = await createTestApp();
  recordsService = app.get(RecordsService, { strict: false });
  actions = app.get(AutomationActionsService, { strict: false });
  tokens = app.get(TokensService, { strict: false });
  jobs = app.get(BulkRecordJobsService, { strict: false });
  importHistory = app.get(ImportHistoryService, { strict: false });
  history = app.get(StatusHistoryService, { strict: false });
  const user = await signUpUser(app, 'Status History Owner');
  const me = (await as(user.token, 'GET', '/me')).json();
  owner = { token: user.token, id: me.id };
  ws = (await as(owner.token, 'POST', '/workspaces', { name: 'Pinewood Status' })).json().id;
  const space = (await as(owner.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  dbId = (await as(owner.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Pinewood Tasks' })).json().id;
  const field = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${dbId}/fields`, { display_name: 'Stage', type: 'workflow', config: {} })).json();
  statusId = field.id;
  statusApi = field.apiName;
  opt = Object.fromEntries((field.options as Array<{ id: string; label: string }>).map((o) => [o.label, o.id]));
  expect(Object.keys(opt)).toEqual(['To do', 'In progress', 'Done']);
  agentToken = (await tokens.create(owner.id, ws, 'Pinewood agent', 'admin', true, 'agent')).token;
  mcpToken = ((await as(owner.token, 'POST', '/me/tokens', { name: 'Pinewood MCP', workspace_id: ws, scope: 'admin' })).json() as { token: string }).token;
}, 240_000);

afterAll(async () => {
  await app?.close();
});

describe('the premise: Stage is a status field, a plain text field is not', () => {
  it('a text field edit writes nothing', async () => {
    const note = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${dbId}/fields`, { display_name: 'Note', type: 'text' })).json();
    const id = await mk('Premise', 'To do');
    await as(owner.token, 'PATCH', recUrl(id), { values: { [note.apiName]: 'hello' } });
    expect(await trail(id)).toEqual(['∅ -> To do (human)']);
  });
});

describe('every write path that can change a status, one case each', () => {
  type Case = { path: string; run: () => Promise<string>; expected: string[] };
  const cases: Case[] = [
    {
      path: 'PATCH /records/:rec (UI / API)',
      run: async () => {
        const id = await mk('P1', 'To do');
        expect((await patch(id, 'In progress')).statusCode).toBe(200);
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> In progress (human)'],
    },
    {
      path: 'POST /records with an initial status (from = none)',
      run: async () => mk('P2', 'In progress'),
      expected: ['∅ -> In progress (human)'],
    },
    {
      path: 'PATCH clears the status (to = none)',
      run: async () => {
        const id = await mk('P3', 'Done');
        await patch(id, null);
        return id;
      },
      expected: ['∅ -> Done (human)', 'Done -> ∅ (human)'],
    },
    {
      path: 'no-op PATCH (same status) and a non-status edit write nothing',
      run: async () => {
        const id = await mk('P4', 'To do');
        await patch(id, 'To do');
        await as(owner.token, 'PATCH', recUrl(id), { values: { name: 'P4 renamed' } });
        return id;
      },
      expected: ['∅ -> To do (human)'],
    },
    {
      path: 'PATCH /records/batch',
      run: async () => {
        const id = await mk('P5', 'To do');
        const res = await as(owner.token, 'PATCH', `${recUrl()}/batch`, { record_ids: [id], values: { [statusApi]: opt['Done'] } });
        expect(res.statusCode, res.body).toBeLessThan(300);
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> Done (human)'],
    },
    {
      path: 'POST /records/batch-update-undo (restoreVersion)',
      run: async () => {
        const id = await mk('P6', 'To do');
        const res = await as(owner.token, 'PATCH', `${recUrl()}/batch`, { record_ids: [id], values: { [statusApi]: opt['Done'] } });
        const undo = await as(owner.token, 'POST', `${recUrl()}/batch-update-undo`, { restorable: res.json().restorable });
        expect(undo.statusCode, undo.body).toBeLessThan(300);
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> Done (human)', 'Done -> To do (human)'],
    },
    {
      path: 'POST /records/batch (create many)',
      run: async () => {
        const res = await as(owner.token, 'POST', `${recUrl()}/batch`, { records: [{ values: { name: 'P7', [statusApi]: opt['In progress'] } }] });
        expect(res.statusCode, res.body).toBeLessThan(300);
        return (res.json().data as Array<{ id: string }>)[0]!.id;
      },
      expected: ['∅ -> In progress (human)'],
    },
    {
      path: 'POST /records/:rec/duplicate',
      run: async () => {
        const src = await mk('P8', 'Done');
        const res = await as(owner.token, 'POST', `${recUrl(src)}/duplicate`);
        expect(res.statusCode, res.body).toBeLessThan(300);
        return res.json().id as string;
      },
      expected: ['∅ -> Done (human)'],
    },
    {
      path: 'POST /records/:rec/move with a value patch (kanban drop)',
      run: async () => {
        const id = await mk('P9', 'To do');
        const res = await as(owner.token, 'POST', `${recUrl(id)}/move`, { values: { [statusApi]: opt['In progress'] } });
        expect(res.statusCode, res.body).toBeLessThan(300);
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> In progress (human)'],
    },
    {
      path: 'POST /records/:rec/move without values (a reorder) writes nothing',
      run: async () => {
        const id = await mk('P10', 'To do');
        const other = await mk('P10b', 'To do');
        const res = await as(owner.token, 'POST', `${recUrl(id)}/move`, { after_record_id: other });
        expect(res.statusCode, res.body).toBeLessThan(300);
        return id;
      },
      expected: ['∅ -> To do (human)'],
    },
    {
      path: 'POST /records/:rec/versions/:v/restore',
      run: async () => {
        const id = await mk('P11', 'To do');
        await patch(id, 'Done');
        const versions = (await as(owner.token, 'GET', `${recUrl(id)}/versions`)).json().data as Array<{ id: string }>;
        const oldest = versions[versions.length - 1]!;
        const res = await as(owner.token, 'POST', `${recUrl(id)}/versions/${oldest.id}/restore`);
        expect(res.statusCode, res.body).toBeLessThan(300);
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> Done (human)', 'Done -> To do (human)'],
    },
    {
      path: 'MCP: a personal access token stamps source mcp',
      run: async () => {
        const id = await mk('P12', 'To do');
        await patch(id, 'Done', mcpToken);
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> Done (mcp)'],
    },
    {
      path: 'agent: a Tyron / agent credential stamps source agent',
      run: async () => {
        const id = await mk('P13', 'To do');
        await patch(id, 'In progress', agentToken);
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> In progress (agent)'],
    },
    {
      path: 'create over MCP stamps source mcp',
      run: async () => {
        const res = await as(mcpToken, 'POST', recUrl(), { values: { name: 'P14', [statusApi]: opt['To do'] } });
        expect(res.statusCode, res.body).toBeLessThan(300);
        return res.json().id as string;
      },
      expected: ['∅ -> To do (mcp)'],
    },
    {
      path: 'automation: set_values action (also what a button press runs)',
      run: async () => {
        const id = await mk('P15', 'To do');
        const record = await recordsService.get(dbId, id);
        await actions.execute(
          [{ type: 'set_values', values: { [statusApi]: opt['Done'] } } as never],
          { workspaceId: ws, databaseId: dbId, record, actorId: owner.id } as never,
        );
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> Done (automation)'],
    },
    {
      path: 'automation: create_record action with a status',
      run: async () => {
        const seed = await mk('P16 seed', 'To do');
        const record = await recordsService.get(dbId, seed);
        await actions.execute(
          [{ type: 'create_record', database_id: dbId, values: { name: 'P16 made by rule', [statusApi]: opt['In progress'] } } as never],
          { workspaceId: ws, databaseId: dbId, record, actorId: owner.id } as never,
        );
        const [made] = await raw.select({ id: records.id }).from(records).where(and(eq(records.databaseId, dbId), sql`${records.title} = 'P16 made by rule'`));
        return made!.id;
      },
      expected: ['∅ -> In progress (automation)'],
    },
    {
      path: 'bulk job (POST /records/batch-jobs, drained by the worker)',
      run: async () => {
        const id = await mk('P17', 'To do');
        const res = await as(owner.token, 'POST', `${recUrl()}/batch-jobs`, { op: 'update', record_ids: [id], values: { [statusApi]: opt['Done'] } });
        expect(res.statusCode, res.body).toBeLessThan(300);
        for (let i = 0; i < 20; i++) await jobs.tick();
        return id;
      },
      expected: ['∅ -> To do (human)', 'To do -> Done (human)'],
    },
    {
      path: 'service upsert, create branch',
      run: async () => {
        const key = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${dbId}/fields`, { display_name: 'Ext key', type: 'text', config: { unique: true } })).json();
        const up = (await recordsService.upsert(ws, dbId, key.apiName, { name: 'P18', [key.apiName]: 'pw-18', [statusApi]: opt['To do'] }, owner.id, 'human')) as { id?: string; record?: { id: string } };
        return (up.record?.id ?? up.id)!;
      },
      expected: ['∅ -> To do (human)'],
    },
  ];

  for (const c of cases) {
    it(c.path, async () => {
      const id = await c.run();
      expect(await trail(id)).toEqual(c.expected);
    });
  }
});

describe('what a row holds', () => {
  it('carries label and category snapshots, the field, the database and the workspace', async () => {
    const id = await mk('Snapshot', 'To do');
    await patch(id, 'Done');
    const [first, second] = await rowsOf(id);
    expect(first).toMatchObject({ workspaceId: ws, databaseId: dbId, recordId: id, fieldId: statusId, fromOptionId: null, toOptionId: opt['To do'], toLabel: 'To do', toCategory: 'unstarted', origin: 'write' });
    expect(second).toMatchObject({ fromOptionId: opt['To do'], toOptionId: opt['Done'], fromLabel: 'To do', toLabel: 'Done', fromCategory: 'unstarted', toCategory: 'completed' });
  });

  it('keeps the label it had when the option is later renamed or deleted (a snapshot, not a join)', async () => {
    const blockedId = await addOption('Blocked', 'started');
    const id = await mk('Snapshot2');
    expect((await rowsOf(id))[0]).toMatchObject({ toLabel: 'To do' }); // the default first status
    await as(owner.token, 'PATCH', recUrl(id), { values: { [statusApi]: blockedId } });
    await as(owner.token, 'PATCH', `/workspaces/${ws}/databases/${dbId}/fields/${statusId}/options/${blockedId}`, { label: 'Waiting' });
    const del = await as(owner.token, 'DELETE', `/workspaces/${ws}/databases/${dbId}/fields/${statusId}/options/${blockedId}`, { confirm: true, reassign_to: opt['In progress'] });
    expect(del.statusCode, del.body).toBeLessThan(300);
    const rows = await rowsOf(id);
    // The row entering Blocked still says Blocked: not the new name, not null.
    expect(rows[1]).toMatchObject({ toOptionId: blockedId, toLabel: 'Blocked' });
  });
});

describe('fields.service paths that rewrite many records at once', () => {
  it('removing an option with reassign_to moves every record on it, in one history row each', async () => {
    const parked = await addOption('Parked', 'unstarted');
    const a = await mk('Opt A');
    const b = await mk('Opt B');
    for (const r of [a, b]) await as(owner.token, 'PATCH', recUrl(r), { values: { [statusApi]: parked } });
    const del = await as(owner.token, 'DELETE', `/workspaces/${ws}/databases/${dbId}/fields/${statusId}/options/${parked}`, { confirm: true, reassign_to: opt['Done'] });
    expect(del.statusCode, del.body).toBeLessThan(300);
    for (const r of [a, b]) expect(await trail(r)).toEqual(['∅ -> To do (human)', 'To do -> Parked (human)', 'Parked -> Done (human)']);
  });

  it('removing an option without reassign_to clears the status, and records the clearing', async () => {
    const ice = await addOption('Icebox', 'unstarted');
    const a = await mk('Ice A');
    await as(owner.token, 'PATCH', recUrl(a), { values: { [statusApi]: ice } });
    const del = await as(owner.token, 'DELETE', `/workspaces/${ws}/databases/${dbId}/fields/${statusId}/options/${ice}`, { confirm: true });
    expect(del.statusCode, del.body).toBeLessThan(300);
    expect(await trail(a)).toEqual(['∅ -> To do (human)', 'To do -> Icebox (human)', 'Icebox -> ∅ (human)']);
  });

  it('turning a text column into a workflow gives each record that already held a matching value an entering row, and nobody else a row', async () => {
    const d = (await as(owner.token, 'POST', `/workspaces/${ws}/databases`, { space_id: (await as(owner.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id, name: 'Pinewood Convert' })).json().id as string;
    const f = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${d}/fields`, { display_name: 'Phase', type: 'text' })).json();
    const mkIn = async (name: string, phase?: string) =>
      (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${d}/records`, { values: { name, ...(phase ? { [f.apiName]: phase } : {}) } })).json().id as string;
    const withValue = await mkIn('Has phase', 'Planned');
    const without = await mkIn('No phase');
    const res = await as(owner.token, 'POST', `/workspaces/${ws}/databases/${d}/fields/${f.id}/change-type`, { type: 'workflow' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const got = await raw.select().from(recordStatusChanges).where(inArray(recordStatusChanges.recordId, [withValue, without]));
    expect(got.map((r) => r.recordId)).toEqual([withValue]);
    expect(got[0]).toMatchObject({ fromOptionId: null, toLabel: 'Planned', source: 'human', databaseId: d });
  });
});

describe('imports', () => {
  it('a CSV import with a status column marks its rows source import', async () => {
    const boundary = 'X-STATUS-BOUNDARY';
    const csv = ['Name,Stage', 'Imported card,Done'].join('\n');
    const mapping = JSON.stringify([
      { column: 'Name', to: { kind: 'title' } },
      { column: 'Stage', to: { kind: 'existing', field_id: statusId } },
    ]);
    const part = (n: string, v: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
    const payload = part('mapping', mapping) + part('dry_run', 'false') + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="d.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`;
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${ws}/databases/${dbId}/import`,
      headers: { ...authed(owner.token), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    expect(res.statusCode, res.body).toBe(201);
    const [rec] = await raw.select({ id: records.id }).from(records).where(and(eq(records.databaseId, dbId), sql`${records.title} = 'Imported card'`));
    expect(rec, 'the import created the record').toBeTruthy();
    expect(await trail(rec!.id)).toEqual(['∅ -> Done (import)']);
  });

  it('replaying a source system\'s history writes the REAL times, and a second replay is the same set', async () => {
    const id = await mk('Replayed'); // a new record takes the first option by default: that one write is a human row
    const t = (iso: string) => new Date(iso);
    const items = [
      {
        recordId: id,
        changes: [
          { at: t('2025-03-10T08:00:00.000Z'), actorUserId: null, oldValue: null, newValue: opt['To do']! },
          { at: t('2025-04-02T09:30:00.000Z'), actorUserId: null, oldValue: opt['To do']!, newValue: opt['In progress']! },
          { at: t('2025-05-03T00:00:00.000Z'), actorUserId: null, oldValue: opt['In progress']!, newValue: opt['Done']! },
        ],
      },
    ];
    await importHistory.replaceImportedFieldHistory(ws, dbId, statusId, items);
    const first = await rowsOf(id);
    const replayed = first.filter((r) => r.source === 'import');
    expect(replayed.map((r) => r.at.toISOString())).toEqual(['2025-03-10T08:00:00.000Z', '2025-04-02T09:30:00.000Z', '2025-05-03T00:00:00.000Z']);
    expect(replayed.every((r) => r.origin === 'replay')).toBe(true);
    await importHistory.replaceImportedFieldHistory(ws, dbId, statusId, items);
    expect((await rowsOf(id)).filter((r) => r.source === 'import')).toHaveLength(3);
    // The replay replaces the IMPORTED set only: what a person did stays.
    await patch(id, 'In progress');
    await importHistory.replaceImportedFieldHistory(ws, dbId, statusId, items);
    expect((await rowsOf(id)).filter((r) => r.source === 'human')).toHaveLength(2);
  });
});

describe('forms', () => {
  it('a public form submit that sets the status writes the entering row', async () => {
    const nameField = ((await as(owner.token, 'GET', `/workspaces/${ws}/databases/${dbId}`)).json().fields as Array<{ id: string; type: string }>).find((f) => f.type === 'title')!;
    const view = await as(owner.token, 'POST', `/workspaces/${ws}/databases/${dbId}/views`, {
      name: 'Intake form',
      type: 'form',
      config: { sorts: [], hidden_field_ids: [], card_field_ids: [], column_widths: {}, form: { title: 'Intake', access: 'public', public_token: 'tok-status', fields: [{ field_id: nameField.id, required: true }, { field_id: statusId }] } },
    });
    trackFormToken({ config: { form: { public_token: 'tok-status' } } }, view);
    expect(view.statusCode, view.body).toBe(201);
    const res = await app.inject({ method: 'POST', url: `/api/v1${liveFormUrl('/public/forms/tok-status')}`, payload: { values: { name: 'Form card', [statusApi]: opt['In progress'] } } as never });
    expect(res.statusCode, res.body).toBe(201);
    const [rec] = await raw.select({ id: records.id }).from(records).where(and(eq(records.databaseId, dbId), sql`${records.title} = 'Form card'`));
    expect(rec).toBeTruthy();
    expect((await trail(rec!.id)).length).toBe(1);
    expect((await trail(rec!.id))[0]).toMatch(/^∅ -> In progress \(/);
  });
});

describe('on every plan: capture does not depend on the history window', () => {
  it('with historyRetentionDays = 0 no record_field_changes row is written, and the status row still is', async () => {
    const entitlements = app.get(EntitlementsService, { strict: false });
    const w = (await as(owner.token, 'POST', '/workspaces', { name: 'Pinewood Free' })).json().id as string;
    const space = (await as(owner.token, 'GET', `/workspaces/${w}/spaces`)).json()[0].id;
    const d = (await as(owner.token, 'POST', `/workspaces/${w}/databases`, { space_id: space, name: 'Free tasks' })).json().id as string;
    const f = (await as(owner.token, 'POST', `/workspaces/${w}/databases/${d}/fields`, { display_name: 'Stage', type: 'workflow', config: {} })).json();
    const o = Object.fromEntries((f.options as Array<{ id: string; label: string }>).map((x) => [x.label, x.id]));
    const real = entitlements.getLimits.bind(entitlements);
    const spy = vi.spyOn(entitlements, 'getLimits').mockImplementation(async (workspaceId: string) => {
      const limits = await real(workspaceId);
      return workspaceId === w ? { ...limits, historyRetentionDays: 0 } : limits;
    });
    try {
      const rec = (await as(owner.token, 'POST', `/workspaces/${w}/databases/${d}/records`, { values: { name: 'Free card', [f.apiName]: o['To do'] } })).json().id as string;
      const res = await as(owner.token, 'PATCH', `/workspaces/${w}/databases/${d}/records/${rec}`, { values: { [f.apiName]: o['Done'] } });
      expect(res.statusCode, res.body).toBe(200);
      const fieldChanges = await raw.select().from(recordFieldChanges).where(eq(recordFieldChanges.recordId, rec));
      expect(fieldChanges, 'premise: the plan-gated history is OFF').toHaveLength(0);
      expect(await trail(rec)).toEqual(['∅ -> To do (human)', 'To do -> Done (human)']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the life of a record', () => {
  it('moving a record to the trash keeps its status history, and restoring it keeps it too', async () => {
    const id = await mk('Trashed', 'To do');
    await patch(id, 'Done');
    expect((await as(owner.token, 'DELETE', recUrl(id))).statusCode).toBeLessThan(300);
    expect(await trail(id)).toHaveLength(2);
    expect((await as(owner.token, 'POST', `${recUrl(id)}/restore`)).statusCode).toBeLessThan(300);
    expect(await trail(id)).toHaveLength(2);
  });

  it('hard-deleting the record deletes its status history (and only its own)', async () => {
    const gone = await mk('Gone', 'To do');
    const stays = await mk('Stays', 'To do');
    await patch(gone, 'Done');
    await raw.delete(records).where(eq(records.id, gone));
    expect(await rowsOf(gone)).toHaveLength(0);
    expect(await rowsOf(stays)).toHaveLength(1);
  });

  it('deleting the database deletes its status history', async () => {
    const space = (await as(owner.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
    const d = (await as(owner.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Pinewood Doomed' })).json().id as string;
    const f = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${d}/fields`, { display_name: 'Stage', type: 'workflow', config: {} })).json();
    const o = (f.options as Array<{ id: string }>)[0]!.id;
    await as(owner.token, 'POST', `/workspaces/${ws}/databases/${d}/records`, { values: { name: 'Doomed card', [f.apiName]: o } });
    const before = await raw.select().from(recordStatusChanges).where(eq(recordStatusChanges.databaseId, d));
    expect(before).toHaveLength(1);
    await raw.execute(sql`delete from databases where id = ${d}`);
    expect(await raw.select().from(recordStatusChanges).where(eq(recordStatusChanges.databaseId, d))).toHaveLength(0);
  });
});

describe('a duplicate never aborts a write', () => {
  it('the same change at the same instant is written once and does not throw (the natural key)', async () => {
    const id = await mk('Twice', 'To do');
    const at = new Date('2026-01-02T03:04:05.000Z');
    const change = { recordId: id, fieldId: statusId, from: opt['To do']!, to: opt['Done']!, at };
    const ctx = { workspaceId: ws, databaseId: dbId, source: 'human' as const };
    expect(await insertStatusChanges(raw, ctx, [change])).toBe(1);
    expect(await insertStatusChanges(raw, ctx, [change])).toBe(0);
    expect((await rowsOf(id)).filter((r) => r.at.getTime() === at.getTime())).toHaveLength(1);
    // A null start is part of the key as a VALUE: two "from nothing" rows at one instant are one row too.
    const first = { recordId: id, fieldId: statusId, from: null, to: opt['In progress']!, at: new Date('2026-01-03T00:00:00.000Z') };
    expect(await insertStatusChanges(raw, ctx, [first])).toBe(1);
    expect(await insertStatusChanges(raw, ctx, [first])).toBe(0);
  });
});

describe('the internal read side (for ticket #1512)', () => {
  it('"entered current status at" is the newest row, and UNKNOWN (null) when nothing says so', async () => {
    const id = await mk('Reader', 'To do');
    await patch(id, 'Done');
    const rows = await rowsOf(id);
    expect(await history.enteredCurrentStatusAt(id, statusId, opt['Done']!)).toEqual(rows[1]!.at);
    // A record whose latest row does not end at the current option: unknown, never the stale time.
    expect(await history.enteredCurrentStatusAt(id, statusId, opt['In progress']!)).toBeNull();
    // A record with no history at all: unknown, never "now".
    await raw.execute(sql`delete from record_status_changes where record_id = ${id}`);
    expect(await history.enteredCurrentStatusAt(id, statusId, opt['Done']!)).toBeNull();
    expect(await history.enteredCurrentStatusAt(id, statusId, null)).toBeNull();
  });

  it('"transitions of database X in a window" returns only that database, field and window, oldest first', async () => {
    const a = await mk('Window A', 'To do');
    await patch(a, 'Done');
    const all = await history.transitionsInWindow(dbId, statusId, { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) });
    expect(all.some((t) => t.recordId === a)).toBe(true);
    const ats = all.map((t) => t.at.getTime());
    expect([...ats].sort((x, y) => x - y)).toEqual(ats);
    expect(await history.transitionsInWindow(dbId, statusId, { from: new Date('2000-01-01'), to: new Date('2000-01-02') })).toEqual([]);
  });
});
