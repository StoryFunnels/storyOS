import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { AGENT_RESTORE_BY_AGENT } from '../src/records/agent-manager';
import { BulkRecordJobsService } from '../src/records/bulk-record-jobs.service';

/**
 * tickets #1356 and #1373 — one root: restoring a trashed agent record was a plain undelete. It looked at neither the credential doing
 * the restore (#1356) nor the credential and access the agent had when it was trashed (#1373).
 *
 *  - #1356: a restore of an AGENT record by an agent-ORIGIN credential (an agent-bound token, a run credential, Tyron's token) is refused
 *    (403), one at a time and in a batch. An agent credential acts as its manager, so the manager rule of #1401 passes it; the record it
 *    would revive can hold wider settings than the credential. A person (session or an ordinary personal access token, which is what a
 *    person's MCP client holds) restores as before.
 *  - #1373: trashing an agent revokes every credential minted for it, so restoring the record never revives one. The restored agent comes
 *    back SWITCHED OFF: a manager or admin turns it back on, and mints a new token, on purpose. Its settings are kept as stored.
 *
 * Fixtures: an ADMIN, the MANAGER (hires the agents) and an OTHER member who manages neither. Every refusal checks the stored state
 * (deleted_at, enabled, token revoked_at), not only the status code. A guest/limited-role fixture adds nothing here: the Agents database
 * is a system database every member reaches, and the rule is keyed on the credential and on who manages the agent.
 */
let app: NestFastifyApplication;
let ws = '';
let agentsDbId = '';
let ledger = '';
let admin: Person;
let manager: Person;
let other: Person;
let aiOwn = '';
let scopeIds: Record<string, string> = {};
const { pool } = connectTestDb();
vi.setConfig({ testTimeout: 120_000 });

const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const recs = (db: string, suffix = '') => `/workspaces/${ws}/databases/${db}/records${suffix}`;
const deletedAt = async (id: string) => (await pool.query('select deleted_at from records where id = $1', [id])).rows[0]?.deleted_at as Date | null;
const enabledOf = async (id: string) => (await as(manager.token, 'GET', recs(agentsDbId, `/${id}`))).json().values.enabled as boolean;
const storedValues = async (id: string) => (await pool.query('select values from records where id = $1', [id])).rows[0].values as Record<string, unknown>;
const revokedAt = async (tokenId: string) => (await pool.query('select revoked_at from api_tokens where id = $1', [tokenId])).rows[0]?.revoked_at as Date | null;
/** A wide agent: write scope, enabled, with an instruction so the record has some settings to keep. */
const hire = async (as_: Person, name: string, extra: Record<string, unknown> = {}) => {
  const res = await as(as_.token, 'POST', recs(agentsDbId), { values: { name, enabled: true, ai_mode: aiOwn, scopes: [scopeIds['write']], ...extra } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
/** An agent-origin token for `agent`, minted by its manager. Its authority is the agent OWNER's. */
const mint = async (agent: string, who: Person = manager) => {
  const res = await as(who.token, 'POST', '/me/tokens', { name: `agent ${agent.slice(0, 4)}`, workspace_id: ws, scope: 'write', agent_id: agent });
  expect(res.statusCode, res.body).toBe(201);
  return { id: res.json().id as string, token: res.json().token as string };
};
/** 200 for a live credential, 401 for a refused one: the cheapest authenticated read. */
const status = async (token: string) => (await as(token, 'POST', recs(ledger, '/query'), { limit: 1 })).statusCode;
const live = (code: number) => code >= 200 && code < 300;
const expectRefused = (res: { statusCode: number; body: string; json: () => { error: { message: string } } }) => {
  expect(res.statusCode, res.body).toBe(403);
  expect(res.json().error.message).toBe(AGENT_RESTORE_BY_AGENT);
};

beforeAll(async () => {
  app = await createTestApp();
  const a = await signUpUser(app, 'RestoreCredAdmin');
  ws = (await call(app, a.token, 'POST', '/workspaces', { name: 'Restore credential WS' })).json().id;
  admin = { ...a, id: (await call(app, a.token, 'GET', '/me')).json().id };
  agentsDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json().agentsDb.id;
  const opt = async (field: string) =>
    Object.fromEntries((await pool.query('select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = $2', [agentsDbId, field])).rows.map((r: { label: string; id: string }) => [r.label, r.id]));
  aiOwn = (await opt('ai_mode'))['Your own AI']!;
  scopeIds = await opt('scopes');
  manager = await joinAs(app, admin.token, ws, 'RestoreCredManager', 'member');
  other = await joinAs(app, admin.token, ws, 'RestoreCredOther', 'member');
  const general = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id as string;
  ledger = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: general, name: 'Pinewood Ledger' })).json().id as string;
}, 240_000);
afterAll(async () => { await app.close(); });

describe('#1356 an agent credential cannot restore an agent record from the trash', () => {
  it('refuses a restore, single and batch, by an agent-bound token, and the record stays in the trash', async () => {
    const restorer = await hire(manager, 'Pinewood Restorer');
    const victim = await hire(manager, 'Pinewood Wide Agent');
    const tok = await mint(restorer);
    expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${victim}`))).statusCode).toBeLessThan(300);
    expectRefused(await as(tok.token, 'POST', recs(agentsDbId, `/${victim}/restore`)));
    expectRefused(await as(tok.token, 'POST', recs(agentsDbId, '/batch-restore'), { record_ids: [victim] }));
    expect(await deletedAt(victim)).not.toBeNull();
    // The same credential may not slip the agent through a bulk job either (the job restores nothing: it only knows update and delete).
    const job = await as(tok.token, 'POST', recs(agentsDbId, '/batch-jobs'), { op: 'restore', record_ids: [victim] });
    expect(job.statusCode, job.body).toBeGreaterThanOrEqual(400);
    expect(await deletedAt(victim)).not.toBeNull();
  });

  it('refuses it for a Tyron-style agent-origin token with no agent id too (the label is not the only door)', async () => {
    const victim = await hire(manager, 'Pinewood Wide Agent Two');
    // An ordinary token the manager minted, relabelled the way Tyron's turn token is: origin agent, no agent id.
    const minted = await as(manager.token, 'POST', '/me/tokens', { name: 'turn', workspace_id: ws, scope: 'write' });
    expect(minted.statusCode, minted.body).toBe(201);
    await pool.query("update api_tokens set origin = 'agent' where id = $1", [minted.json().id]);
    expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${victim}`))).statusCode).toBeLessThan(300);
    expectRefused(await as(minted.json().token as string, 'POST', recs(agentsDbId, `/${victim}/restore`)));
    expect(await deletedAt(victim)).not.toBeNull();
  });

  describe('MUST KEEP', () => {
    it('the manager (session), the manager over an ordinary personal access token, and an admin restore the agent', async () => {
      const pat = await as(manager.token, 'POST', '/me/tokens', { name: 'mcp', workspace_id: ws, scope: 'write' });
      expect(pat.statusCode, pat.body).toBe(201);
      for (const [label, token, batch] of [
        ['manager session', manager.token, false],
        ['manager pat', pat.json().token as string, true],
        ['admin session', admin.token, false],
      ] as const) {
        const id = await hire(manager, `Pinewood ${label}`);
        expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${id}`))).statusCode, label).toBeLessThan(300);
        const res = batch ? await as(token, 'POST', recs(agentsDbId, '/batch-restore'), { record_ids: [id] }) : await as(token, 'POST', recs(agentsDbId, `/${id}/restore`));
        expect(res.statusCode, `${label}: ${res.body}`).toBeLessThan(300);
        expect(await deletedAt(id), label).toBeNull();
      }
    });

    it('an agent credential still restores a record in an ordinary database (the rule is about agent records, not about restoring)', async () => {
      const agent = await hire(manager, 'Pinewood Housekeeper');
      const tok = await mint(agent);
      const made = await as(tok.token, 'POST', recs(ledger), { values: { name: 'Q3 invoice' } });
      expect(made.statusCode, made.body).toBe(201);
      const id = made.json().id as string;
      expect((await as(tok.token, 'DELETE', recs(ledger, `/${id}`))).statusCode).toBeLessThan(300);
      const one = await as(tok.token, 'POST', recs(ledger, `/${id}/restore`));
      expect(one.statusCode, one.body).toBeLessThan(300);
      expect((await as(tok.token, 'POST', recs(ledger, '/batch-delete'), { record_ids: [id] })).statusCode).toBeLessThan(300);
      expect((await as(tok.token, 'POST', recs(ledger, '/batch-restore'), { record_ids: [id] })).statusCode).toBeLessThan(300);
      expect(await deletedAt(id)).toBeNull();
      // and its own values are untouched by the restore (only an agent record is ever switched off).
      expect((await storedValues(id))).not.toHaveProperty('enabled');
    });

    it('a member who does not manage the agent is still refused by the manager rule, not by this one (#1401 unchanged)', async () => {
      const id = await hire(manager, 'Pinewood Managed');
      expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${id}`))).statusCode).toBeLessThan(300);
      const res = await as(other.token, 'POST', recs(agentsDbId, `/${id}/restore`));
      expect(res.statusCode).toBe(403);
      expect(res.json().error.message).not.toBe(AGENT_RESTORE_BY_AGENT);
      expect(await deletedAt(id)).not.toBeNull();
    });
  });
});

describe('#1373 trashing an agent revokes its credentials, and a restore brings it back switched off', () => {
  it('a token minted for the agent stops working on trash, stays dead after restore, and a freshly minted one works', async () => {
    const agent = await hire(manager, 'Pinewood Cut Off');
    const tok = await mint(agent);
    expect(live(await status(tok.token))).toBe(true);
    expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${agent}`))).statusCode).toBeLessThan(300);
    expect(await status(tok.token)).toBe(401);
    expect(await revokedAt(tok.id)).not.toBeNull(); // revoked, not merely unresolvable while the record is in the trash
    expect((await as(manager.token, 'POST', recs(agentsDbId, `/${agent}/restore`))).statusCode).toBeLessThan(300);
    expect(await status(tok.token)).toBe(401); // the old credential does not come back with the record
    const fresh = await mint(agent);
    expect(live(await status(fresh.token))).toBe(true); // granted again, on purpose
  });

  it('the same holds for a batch delete and a batch restore, and for a bulk-job delete', async () => {
    const a = await hire(manager, 'Pinewood Batch A');
    const b = await hire(manager, 'Pinewood Batch B');
    const c = await hire(manager, 'Pinewood Job C');
    const [ta, tb, tc] = [await mint(a), await mint(b), await mint(c)];
    expect((await as(manager.token, 'POST', recs(agentsDbId, '/batch-delete'), { record_ids: [a, b] })).statusCode).toBeLessThan(300);
    const job = await as(manager.token, 'POST', recs(agentsDbId, '/batch-jobs'), { op: 'delete', record_ids: [c] });
    expect(job.statusCode, job.body).toBeLessThan(300);
    // The job runs on a timer in production: drive it by hand, as the bulk-job tests do.
    for (let i = 0; i < 10; i += 1) await app.get(BulkRecordJobsService).tick();
    expect(await deletedAt(c)).not.toBeNull();
    for (const t of [ta, tb, tc]) expect(await revokedAt(t.id)).not.toBeNull();
    expect((await as(manager.token, 'POST', recs(agentsDbId, '/batch-restore'), { record_ids: [a, b, c] })).statusCode).toBeLessThan(300);
    for (const t of [ta, tb, tc]) expect(await status(t.token)).toBe(401);
  });

  it('the restored agent is switched off, its other settings are kept, and the manager can switch it back on', async () => {
    const agent = await hire(manager, 'Pinewood Wide Open', { monthly_run_cap: 25 });
    const before = await storedValues(agent);
    expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${agent}`))).statusCode).toBeLessThan(300);
    const res = await as(manager.token, 'POST', recs(agentsDbId, `/${agent}/restore`));
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.json().values.enabled).toBe(false);
    const after = await storedValues(agent);
    const enabledId = (await pool.query("select id from fields where database_id = $1 and api_name = 'enabled'", [agentsDbId])).rows[0].id as string;
    expect(after[enabledId]).toBe(false);
    expect({ ...after, [enabledId]: before[enabledId] }).toEqual(before); // nothing else changed: scopes, instructions, mode are kept
    expect(await enabledOf(agent)).toBe(false);
    const on = await as(manager.token, 'PATCH', recs(agentsDbId, `/${agent}`), { values: { enabled: true } });
    expect(on.statusCode, on.body).toBe(200);
    // the restore is on the record's trail, naming what it did
    const ev = await pool.query("select payload from activity_events where record_id = $1 and type = 'record.restored'", [agent]);
    expect(ev.rows[0].payload).toMatchObject({ agent_switched_off: true });
  });

  it('an agent that was already off stays off, and a batch restore switches every restored agent off', async () => {
    const off = await hire(manager, 'Pinewood Already Off', { enabled: false });
    const on = await hire(manager, 'Pinewood Was On');
    expect((await as(manager.token, 'POST', recs(agentsDbId, '/batch-delete'), { record_ids: [off, on] })).statusCode).toBeLessThan(300);
    expect((await as(manager.token, 'POST', recs(agentsDbId, '/batch-restore'), { record_ids: [off, on] })).statusCode).toBeLessThan(300);
    const enabledId = (await pool.query("select id from fields where database_id = $1 and api_name = 'enabled'", [agentsDbId])).rows[0].id as string;
    expect((await storedValues(off))[enabledId]).toBe(false);
    expect((await storedValues(on))[enabledId]).toBe(false);
  });

  describe('MUST KEEP', () => {
    it("trashing one agent leaves another agent's token, and the manager's own tokens, working", async () => {
      const gone = await hire(manager, 'Pinewood Gone');
      const stays = await hire(manager, 'Pinewood Stays');
      const goneTok = await mint(gone);
      const staysTok = await mint(stays);
      const pat = await as(manager.token, 'POST', '/me/tokens', { name: 'mcp', workspace_id: ws, scope: 'write' });
      expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${gone}`))).statusCode).toBeLessThan(300);
      expect(await status(goneTok.token)).toBe(401);
      expect(live(await status(staysTok.token))).toBe(true);
      expect(await revokedAt(staysTok.id)).toBeNull();
      expect(live(await status(pat.json().token as string))).toBe(true);
      expect(live(await status(manager.token))).toBe(true);
    });

    it("a delete that is refused revokes nothing: another member cannot cut an agent's credential by trying to trash it", async () => {
      const agent = await hire(manager, 'Pinewood Not Yours');
      const tok = await mint(agent);
      const res = await as(other.token, 'DELETE', recs(agentsDbId, `/${agent}`));
      expect(res.statusCode).toBe(403);
      expect(await revokedAt(tok.id)).toBeNull();
      expect(live(await status(tok.token))).toBe(true);
      expect(await deletedAt(agent)).toBeNull();
    });

    it('trashing and restoring a record in an ordinary database touches no token and no value', async () => {
      const agent = await hire(manager, 'Pinewood Bystander');
      const tok = await mint(agent);
      const made = await as(manager.token, 'POST', recs(ledger), { values: { name: 'Q4 invoice' } });
      const id = made.json().id as string;
      const before = await storedValues(id);
      expect((await as(manager.token, 'DELETE', recs(ledger, `/${id}`))).statusCode).toBeLessThan(300);
      expect((await as(manager.token, 'POST', recs(ledger, `/${id}/restore`))).statusCode).toBeLessThan(300);
      expect(await storedValues(id)).toEqual(before);
      expect(await revokedAt(tok.id)).toBeNull();
    });

    it('an admin trashing and restoring the manager’s agent gets the same result: credentials revoked, restored off', async () => {
      const agent = await hire(manager, 'Pinewood Admin Cleanup');
      const tok = await mint(agent, admin); // an admin may mint for any agent
      expect((await as(admin.token, 'DELETE', recs(agentsDbId, `/${agent}`))).statusCode).toBeLessThan(300);
      expect(await revokedAt(tok.id)).not.toBeNull();
      expect((await as(admin.token, 'POST', recs(agentsDbId, `/${agent}/restore`))).statusCode).toBeLessThan(300);
      expect(await status(tok.token)).toBe(401);
      expect(await enabledOf(agent)).toBe(false);
    });
  });
});
