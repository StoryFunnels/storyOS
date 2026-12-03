import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { RecordsService } from '../src/records/records.service';

/**
 * ticket #1389 — the Agents database is a system database and cannot be restricted, so every member reaches it with creator access.
 * An agent that exists may be changed only by a workspace ADMIN or the person who HIRED it (its manager, the record's creator), on every
 * door that updates a record: PATCH, the upsert endpoint, move with a value patch, batch update, a bulk job, CSV import (upsert), version
 * restore and batch-update undo. The same doors over a personal access token are what the MCP server calls (`update_record`,
 * `upsert_record`, `update_records`, `enqueue_bulk_record_job`, `restore_version`, `undo_batch_update`, `move_record`), so each is asked
 * with the member's PAT too. Copy and duplicate only CREATE: copying someone's agent makes a new agent the copier manages, and the
 * original is untouched, which is asserted rather than assumed.
 *
 * Fixtures: an ADMIN, the MANAGER (a member who hires the agent) and an OTHER member who does not manage it. Every refusal checks the
 * stored row is unchanged, not only the status code.
 */
let app: NestFastifyApplication;
let ws = '';
let agentsDbId = '';
let admin: Person;
let manager: Person;
let other: Person;
let otherPat = '';
let scopeIds: Record<string, string> = {};
let triggerIds: Record<string, string> = {};
let victim = '';
const VICTIM = 'Manager owned agent';
const { pool } = connectTestDb();
vi.setConfig({ testTimeout: 120_000 });

const as = (token: string, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const recs = (suffix = '') => `/workspaces/${ws}/databases/${agentsDbId}/records${suffix}`;
const fieldId = async (apiName: string) => (await pool.query('select id from fields where database_id = $1 and api_name = $2', [agentsDbId, apiName])).rows[0].id as string;
const row = async (id: string) => (await pool.query('select title, values, created_by from records where id = $1', [id])).rows[0] as { title: string; values: Record<string, unknown>; created_by: string };
const opt = async (field: string) =>
  Object.fromEntries((await pool.query('select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = $2', [agentsDbId, field])).rows.map((r: { label: string; id: string }) => [r.label, r.id]));

let before: { title: string; values: Record<string, unknown> } = { title: '', values: {} };
const unchanged = async () => {
  const now = await row(victim);
  expect(now.title).toBe(before.title);
  expect(now.values).toEqual(before.values);
};
/** A person's own change to the victim, then the stored state every refusal below is compared against. */
const snapshot = async () => {
  const r = await row(victim);
  before = { title: r.title, values: r.values };
};

const multipart = (fields: Record<string, string>, csv: string) => {
  const boundary = 'X-1389-BOUNDARY';
  const parts = Object.entries(fields).map(([n, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`);
  return { payload: parts.join(''), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
};
const importCap = async (token: string, dryRun: boolean, cap: number) => {
  const body = multipart(
    {
      mapping: JSON.stringify([
        { column: 'Name', to: { kind: 'title' } },
        { column: 'Cap', to: { kind: 'existing', field_id: await fieldId('monthly_run_cap') } },
      ]),
      upsert: JSON.stringify({ column: 'Name', on_match: 'update', on_no_match: 'skip' }),
      dry_run: dryRun ? 'true' : 'false',
    },
    `Name,Cap\n${VICTIM},${cap}`,
  );
  return app.inject({ method: 'POST', url: `/api/v1/workspaces/${ws}/databases/${agentsDbId}/import`, headers: { ...authed(token), ...body.headers }, payload: body.payload as never });
};
const latestVersion = async () => {
  const res = await as(manager.token, 'GET', recs(`/${victim}/versions`));
  expect(res.statusCode, res.body).toBe(200);
  const data = res.json().data as Array<{ id: string }>;
  expect(data.length).toBeGreaterThan(0);
  return data[0]!.id;
};

beforeAll(async () => {
  app = await createTestApp();
  const a = await signUpUser(app, 'AgentSettingsAdmin');
  ws = (await call(app, a.token, 'POST', '/workspaces', { name: 'Agent settings WS' })).json().id;
  admin = { ...a, id: (await call(app, a.token, 'GET', '/me')).json().id };
  agentsDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json().agentsDb.id;
  scopeIds = await opt('scopes');
  triggerIds = await opt('trigger');
  manager = await joinAs(app, admin.token, ws, 'AgentSettingsManager', 'member');
  other = await joinAs(app, admin.token, ws, 'AgentSettingsOther', 'member');
  const pat = await as(other.token, 'POST', '/me/tokens', { name: 'other mcp', workspace_id: ws, scope: 'write' });
  expect(pat.statusCode, pat.body).toBeLessThan(300);
  otherPat = pat.json().token as string;

  // A unique field, so the upsert endpoint has a key to match the agent on.
  const handle = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/fields`, { display_name: 'Handle', type: 'text', config: { unique: true } });
  expect(handle.statusCode, handle.body).toBe(201);
  const res = await as(manager.token, 'POST', recs(), { values: { name: VICTIM, handle: 'victim-handle', enabled: true, scopes: [scopeIds['read']], monthly_run_cap: 10 } });
  expect(res.statusCode, res.body).toBe(201);
  victim = res.json().id as string;
  // The premise: the other member really does reach the Agents database (it cannot be restricted) and can read the agent.
  expect((await as(other.token, 'GET', recs(`/${victim}`))).statusCode).toBe(200);
  await snapshot();
}, 240_000);
afterAll(async () => { await app.close(); });

describe('#1389 a member who does not manage an agent cannot change its settings', () => {
  for (const via of ['session', 'MCP (personal access token)'] as const) {
    const token = () => (via === 'session' ? other.token : otherPat);

    describe(`over ${via}`, () => {
      it('PATCH of monthly_run_cap is refused (403) and nothing changed', async () => {
        const res = await as(token(), 'PATCH', recs(`/${victim}`), { values: { monthly_run_cap: 100000 } });
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json().error.message).toBe(RecordsService.AGENT_MANAGER_ONLY);
        await unchanged();
      });

      it('PATCH of every other kind of setting is refused too: budget, scopes, target databases, tools, model, trigger, enabled, name, instructions', async () => {
        const patches: Array<Record<string, unknown>> = [
          { monthly_token_budget: 1 },
          { scopes: [scopeIds['admin']] },
          { target_databases: agentsDbId },
          { target_spaces: 'Anywhere' },
          { tools: 'list_records' },
          { model: 'some-model' },
          { trigger: triggerIds['Automation'] },
          { enabled: false },
          { name: 'Renamed by someone else' },
          { instructions: 'Do something else' },
        ];
        for (const values of patches) {
          const res = await as(token(), 'PATCH', recs(`/${victim}`), { values });
          expect(res.statusCode, `${JSON.stringify(values)}: ${res.body}`).toBe(403);
        }
        await unchanged();
      });

      it('the upsert endpoint matching the agent is refused (403)', async () => {
        const res = await as(token(), 'POST', recs('/upsert'), { key_field: 'handle', values: { handle: 'victim-handle', monthly_run_cap: 100000 } });
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json().error.message).toBe(RecordsService.AGENT_MANAGER_ONLY);
        await unchanged();
      });

      it('move with a value patch is refused (403), and the card did not move either', async () => {
        const pos = (await pool.query('select position from records where id = $1', [victim])).rows[0].position;
        const res = await as(token(), 'POST', recs(`/${victim}/move`), { values: { monthly_run_cap: 100000 } });
        expect(res.statusCode, res.body).toBe(403);
        expect((await pool.query('select position from records where id = $1', [victim])).rows[0].position).toBe(pos);
        await unchanged();
      });

      it('batch update is refused per record (nothing updated) and a bulk job is refused when it is enqueued (403)', async () => {
        const res = await as(token(), 'PATCH', recs('/batch'), { record_ids: [victim], values: { monthly_run_cap: 100000 } });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().updated).toBe(0);
        expect(res.json().failed[0].message).toBe(RecordsService.AGENT_MANAGER_ONLY);
        const job = await as(token(), 'POST', recs('/batch-jobs'), { op: 'update', record_ids: [victim], values: { monthly_run_cap: 100000 } });
        expect(job.statusCode, job.body).toBe(403);
        await unchanged();
      });

      it('CSV import upsert (on_match update) is refused (403) and its dry run reports the refusal on the row', async () => {
        const live = await importCap(token(), false, 100000);
        expect(live.statusCode, live.body).toBe(403);
        await unchanged();
        const dry = await importCap(token(), true, 100000);
        expect(dry.statusCode, dry.body).toBe(201);
        expect(dry.json().will_update).toBe(0);
        expect(dry.json().will_refuse).toBe(1);
        expect(JSON.stringify(dry.json().warnings)).toContain(`refused: ${RecordsService.AGENT_MANAGER_ONLY}`);
      });

      it('restoring a version of the agent is refused (403), and so is undoing a batch update', async () => {
        // The manager changes the cap, so there is a version holding the old value to go back to; then the refusals compare to that.
        expect((await as(manager.token, 'PATCH', recs(`/${victim}`), { values: { monthly_run_cap: 11 } })).statusCode).toBe(200);
        await snapshot();
        const version = await latestVersion();
        const res = await as(token(), 'POST', recs(`/${victim}/versions/${version}/restore`));
        expect(res.statusCode, res.body).toBe(403);
        const undo = await as(token(), 'POST', recs('/batch-update-undo'), { restorable: [{ record_id: victim, version_id: version }] });
        expect(undo.json().restored).toBe(0);
        expect(undo.json().failed[0].message).toBe(RecordsService.AGENT_MANAGER_ONLY);
        await unchanged();
      });

      it('copy and duplicate only create: the copy is an agent the copier manages, and the original is untouched', async () => {
        // The unique Handle would make any copy a conflict, so the manager clears it for this test and puts it back after.
        expect((await as(manager.token, 'PATCH', recs(`/${victim}`), { values: { handle: null } })).statusCode).toBe(200);
        await snapshot();
        const copy = await as(token(), 'POST', `/workspaces/${ws}/databases/${agentsDbId}/records/copy`, { record_ids: [victim], target_database_id: agentsDbId, dry_run: false });
        expect(copy.statusCode, copy.body).toBeLessThan(300);
        const dup = await as(token(), 'POST', recs(`/${victim}/duplicate`));
        expect(dup.statusCode, dup.body).toBeLessThan(300);
        await unchanged();
        const copies = (await pool.query('select id, created_by from records where database_id = $1 and id <> $2 and title like $3 and deleted_at is null', [agentsDbId, victim, `${VICTIM}%`])).rows as Array<{ id: string; created_by: string }>;
        expect(copies.length).toBeGreaterThanOrEqual(2);
        for (const c of copies) expect([other.id]).toContain(c.created_by);
        // ...and the copier may change their own copy, which shows the rule is "manager", not "nobody".
        const own = await as(token(), 'PATCH', recs(`/${copies[0]!.id}`), { values: { monthly_run_cap: 3 } });
        expect(own.statusCode, own.body).toBe(200);
        await pool.query('update records set deleted_at = now() where id = any($1)', [copies.map((c) => c.id)]);
        expect((await as(manager.token, 'PATCH', recs(`/${victim}`), { values: { handle: 'victim-handle' } })).statusCode).toBe(200);
        await snapshot();
      });
    });
  }
});

describe('#1389 MUST KEEP: the manager and an admin still change agent settings', () => {
  for (const who of ['manager', 'admin'] as const) {
    const person = () => (who === 'manager' ? manager : admin);

    it(`the ${who} changes monthly_run_cap and other settings by PATCH`, async () => {
      const res = await as(person().token, 'PATCH', recs(`/${victim}`), { values: { monthly_run_cap: 20, scopes: [scopeIds['write']], trigger: triggerIds['Manual'], enabled: true } });
      expect(res.statusCode, res.body).toBe(200);
      expect((await row(victim)).values[await fieldId('monthly_run_cap')]).toBe(20);
    });

    it(`the ${who} changes it by batch update, a bulk job and a CSV import (dry run and commit)`, async () => {
      const batch = await as(person().token, 'PATCH', recs('/batch'), { record_ids: [victim], values: { monthly_run_cap: 21 } });
      expect(batch.json().updated, batch.body).toBe(1);
      const job = await as(person().token, 'POST', recs('/batch-jobs'), { op: 'update', record_ids: [victim], values: { monthly_run_cap: 22 } });
      expect(job.statusCode, job.body).toBeLessThan(300);
      const dry = await importCap(person().token, true, 23);
      expect(dry.json().will_update, dry.body).toBe(1);
      expect(dry.json().will_refuse).toBe(0);
      const live = await importCap(person().token, false, 23);
      expect(live.statusCode, live.body).toBeLessThan(300);
      expect((await row(victim)).values[await fieldId('monthly_run_cap')]).toBe(23);
    });

    it(`the ${who} restores a version and moves the card with a value patch`, async () => {
      const version = await latestVersion();
      const res = await as(person().token, 'POST', recs(`/${victim}/versions/${version}/restore`));
      expect(res.statusCode, res.body).toBeLessThan(300);
      const move = await as(person().token, 'POST', recs(`/${victim}/move`), { values: { monthly_run_cap: 24 } });
      expect(move.statusCode, move.body).toBeLessThan(300);
      expect((await row(victim)).values[await fieldId('monthly_run_cap')]).toBe(24);
    });
  }

  it("the manager's own MCP token (a PAT) changes the manager's agent", async () => {
    const pat = (await as(manager.token, 'POST', '/me/tokens', { name: 'manager mcp', workspace_id: ws, scope: 'write' })).json().token as string;
    const res = await as(pat, 'PATCH', recs(`/${victim}`), { values: { monthly_run_cap: 25 } });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('an admin is not held to the rule for an agent another admin hired either, and a member still hires (creates) an agent', async () => {
    const hired = await as(other.token, 'POST', recs(), { values: { name: 'Other hires their own', monthly_run_cap: 1 } });
    expect(hired.statusCode, hired.body).toBe(201);
    const res = await as(admin.token, 'PATCH', recs(`/${hired.json().id}`), { values: { monthly_run_cap: 2 } });
    expect(res.statusCode, res.body).toBe(200);
    // ...and the manager of one agent is not the manager of another's.
    const cross = await as(manager.token, 'PATCH', recs(`/${hired.json().id}`), { values: { monthly_run_cap: 3 } });
    expect(cross.statusCode, cross.body).toBe(403);
  });
});
