import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { AGENT_REMOVE_MANAGER_ONLY, AGENT_TRIGGER_MANAGER_ONLY } from '../src/records/agent-manager';
import { ActionAccessGuardService } from '../src/automations/action-access-guard.service';

/**
 * ticket #1401 — follows #1389 (only an admin or the agent's manager changes an agent's settings) to the records around an agent.
 *
 *  - A TRIGGER record (Agent Triggers database) binds an agent to a database, and whoever holds one wakes that agent, which then runs as
 *    its manager. Binding a trigger to an agent (on create, on update, by a link from either side), and changing, deleting, restoring or
 *    duplicating a trigger bound to an agent, is for an admin or that agent's manager.
 *  - DELETING or RESTORING an agent record is for an admin or its manager (single, batch, bulk job, trash restore, batch restore).
 *  - Running or delegating to an agent by hand is admin-only already (the agents controller is `@MinRole('admin')`): pinned here.
 *  - An automation rule cannot write the Agents or Agent Triggers database at all (#1353, no action on a system database): pinned here.
 *
 * Fixtures: an ADMIN, the MANAGER (a member who hires the agent and binds a trigger to it) and an OTHER member who manages neither.
 * Every refusal checks the stored state is unchanged, not only the status code. Asked over a session and over a personal access token
 * (what the MCP server calls) alike.
 */
let app: NestFastifyApplication;
let ws = '';
let agentsDbId = '';
let triggersDbId = '';
let admin: Person;
let manager: Person;
let other: Person;
let otherPat = '';
let agent = '';
let trigger = '';
const { pool } = connectTestDb();
vi.setConfig({ testTimeout: 120_000 });

const as = (token: string, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const recs = (db: string, suffix = '') => `/workspaces/${ws}/databases/${db}/records${suffix}`;
const deletedAt = async (id: string) => (await pool.query('select deleted_at from records where id = $1', [id])).rows[0]?.deleted_at as Date | null;
const values = async (id: string) => (await pool.query('select values from records where id = $1', [id])).rows[0].values as Record<string, unknown>;
const agentsOf = async (triggerId: string) =>
  (await pool.query('select to_record_id from record_links where from_record_id = $1', [triggerId])).rows.map((r: { to_record_id: string }) => r.to_record_id);
const triggerCount = async () => Number((await pool.query('select count(*)::int as n from records where database_id = $1 and deleted_at is null', [triggersDbId])).rows[0].n);
/** A trigger the other member makes for themselves, bound to no agent: theirs to edit, and the start of every "bind it" attempt. */
const ownUnbound = async (token: string) => {
  const res = await as(token, 'POST', recs(triggersDbId), { values: { name: 'Unbound', enabled: true } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
const expectRefused = (res: { statusCode: number; body: string; json: () => { error: { message: string } } }, message: string) => {
  expect(res.statusCode, res.body).toBe(403);
  expect(res.json().error.message).toBe(message);
};

beforeAll(async () => {
  app = await createTestApp();
  const a = await signUpUser(app, 'AgentTriggersAdmin');
  ws = (await call(app, a.token, 'POST', '/workspaces', { name: 'Agent triggers WS' })).json().id;
  admin = { ...a, id: (await call(app, a.token, 'GET', '/me')).json().id };
  const pack = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json();
  agentsDbId = pack.agentsDb.id;
  triggersDbId = pack.triggersDb.id;
  manager = await joinAs(app, admin.token, ws, 'AgentTriggersManager', 'member');
  other = await joinAs(app, admin.token, ws, 'AgentTriggersOther', 'member');
  const pat = await as(other.token, 'POST', '/me/tokens', { name: 'other mcp', workspace_id: ws, scope: 'write' });
  expect(pat.statusCode, pat.body).toBeLessThan(300);
  otherPat = pat.json().token as string;

  const hired = await as(manager.token, 'POST', recs(agentsDbId), { values: { name: 'Manager owned agent', enabled: true } });
  expect(hired.statusCode, hired.body).toBe(201);
  agent = hired.json().id as string;
  // The manager binds a trigger to their own agent through the records API (the route members reach).
  const bound = await as(manager.token, 'POST', recs(triggersDbId), { values: { name: 'Manager trigger', agent: [agent], enabled: true } });
  expect(bound.statusCode, bound.body).toBe(201);
  trigger = bound.json().id as string;
  expect(await agentsOf(trigger)).toEqual([agent]);
  // The premise: the other member reaches both databases (system databases cannot be restricted) and can read both records.
  expect((await as(other.token, 'GET', recs(agentsDbId, `/${agent}`))).statusCode).toBe(200);
  expect((await as(other.token, 'GET', recs(triggersDbId, `/${trigger}`))).statusCode).toBe(200);
}, 240_000);
afterAll(async () => { await app.close(); });

describe('#1401 a member who does not manage an agent cannot bind, change or remove its triggers', () => {
  for (const via of ['session', 'MCP (personal access token)'] as const) {
    const token = () => (via === 'session' ? other.token : otherPat);

    describe(`over ${via}`, () => {
      it('creating a trigger bound to the agent is refused (403), one at a time and in a batch, and none is created', async () => {
        const before = await triggerCount();
        expectRefused(await as(token(), 'POST', recs(triggersDbId), { values: { name: 'Hijack', agent: [agent], enabled: true } }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, '/batch'), { records: [{ values: { name: 'Hijack', agent: [agent], enabled: true } }] }), AGENT_TRIGGER_MANAGER_ONLY);
        expect(await triggerCount()).toBe(before);
      });

      it('the bespoke POST /agents/triggers route is refused (403)', async () => {
        const res = await as(token(), 'POST', `/workspaces/${ws}/agents/triggers`, { agent, database_id: agentsDbId, relation_field_id: agentsDbId });
        expect(res.statusCode, res.body).toBe(403);
      });

      it("binding the member's own trigger to the agent by PATCH, upsert-free update, or the links API (either side) is refused (403)", async () => {
        const mine = await ownUnbound(token());
        expectRefused(await as(token(), 'PATCH', recs(triggersDbId, `/${mine}`), { values: { agent: [agent] } }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, `/${mine}/links/agent`), { record_ids: [agent] }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'PUT', recs(triggersDbId, `/${mine}/links/agent`), { record_ids: [agent] }), AGENT_TRIGGER_MANAGER_ONLY);
        const batch = await as(token(), 'PATCH', recs(triggersDbId, '/batch'), { record_ids: [mine], values: { agent: [agent] } });
        expect(batch.json().updated, batch.body).toBe(0);
        expect(await agentsOf(mine)).toEqual([]);
        // From the agent's side: adding a trigger to the agent's own Triggers field is a change to the agent.
        const fromAgent = await as(token(), 'POST', recs(agentsDbId, `/${agent}/links/triggers`), { record_ids: [mine] });
        expect(fromAgent.statusCode, fromAgent.body).toBe(403);
        expect(await agentsOf(mine)).toEqual([]);
        // ...and the member's own unbound trigger is still theirs to edit: the rule is "the agent's manager", not "nobody".
        expect((await as(token(), 'PATCH', recs(triggersDbId, `/${mine}`), { values: { enabled: false } })).statusCode).toBe(200);
      });

      it("changing the manager's trigger (PATCH, batch, bulk job, move) or unlinking it from the agent is refused (403), and nothing changed", async () => {
        const stored = await values(trigger);
        expectRefused(await as(token(), 'PATCH', recs(triggersDbId, `/${trigger}`), { values: { enabled: false } }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'PATCH', recs(triggersDbId, `/${trigger}`), { values: { agent: [] } }), AGENT_TRIGGER_MANAGER_ONLY);
        const batch = await as(token(), 'PATCH', recs(triggersDbId, '/batch'), { record_ids: [trigger], values: { enabled: false } });
        expect(batch.json().updated, batch.body).toBe(0);
        expect(batch.json().failed[0].message).toBe(AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, '/batch-jobs'), { op: 'update', record_ids: [trigger], values: { enabled: false } }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, `/${trigger}/move`), { values: { enabled: false } }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'DELETE', recs(triggersDbId, `/${trigger}/links/agent`), { record_ids: [agent] }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'PUT', recs(triggersDbId, `/${trigger}/links/agent`), { record_ids: [] }), AGENT_TRIGGER_MANAGER_ONLY);
        // Taking the trigger over from another agent's side moves it off this agent: refused the same way.
        const mine = await as(token(), 'POST', recs(agentsDbId), { values: { name: 'Other hires their own' } });
        expect(mine.statusCode, mine.body).toBe(201);
        expectRefused(await as(token(), 'POST', recs(agentsDbId, `/${mine.json().id}/links/triggers`), { record_ids: [trigger] }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'PATCH', recs(agentsDbId, `/${mine.json().id}`), { values: { triggers: [trigger] } }), AGENT_TRIGGER_MANAGER_ONLY);
        expect(await values(trigger)).toEqual(stored);
        expect(await agentsOf(trigger)).toEqual([agent]);
      });

      it("deleting the manager's trigger (single, batch, bulk job) and duplicating it are refused (403), and it is still there", async () => {
        const before = await triggerCount();
        expectRefused(await as(token(), 'DELETE', recs(triggersDbId, `/${trigger}`)), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, '/batch-delete'), { record_ids: [trigger] }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, '/batch-jobs'), { op: 'delete', record_ids: [trigger] }), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, `/${trigger}/duplicate`)), AGENT_TRIGGER_MANAGER_ONLY);
        expect(await deletedAt(trigger)).toBeNull();
        expect(await triggerCount()).toBe(before);
      });

      it("restoring the manager's deleted trigger from the trash is refused (403), one at a time and in a batch", async () => {
        expect((await as(manager.token, 'DELETE', recs(triggersDbId, `/${trigger}`))).statusCode).toBe(200);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, `/${trigger}/restore`)), AGENT_TRIGGER_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(triggersDbId, '/batch-restore'), { record_ids: [trigger] }), AGENT_TRIGGER_MANAGER_ONLY);
        expect(await deletedAt(trigger)).not.toBeNull();
        expect((await as(manager.token, 'POST', recs(triggersDbId, `/${trigger}/restore`))).statusCode).toBeLessThan(300);
      });
    });
  }
});

describe('#1401 a member who does not manage an agent cannot delete, restore, run or delegate to it', () => {
  for (const via of ['session', 'MCP (personal access token)'] as const) {
    const token = () => (via === 'session' ? other.token : otherPat);

    describe(`over ${via}`, () => {
      it('deleting the agent (single, batch, bulk job) is refused (403), and it is not deleted', async () => {
        expectRefused(await as(token(), 'DELETE', recs(agentsDbId, `/${agent}`)), AGENT_REMOVE_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(agentsDbId, '/batch-delete'), { record_ids: [agent] }), AGENT_REMOVE_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(agentsDbId, '/batch-jobs'), { op: 'delete', record_ids: [agent] }), AGENT_REMOVE_MANAGER_ONLY);
        expect(await deletedAt(agent)).toBeNull();
      });

      it('restoring the agent from the trash is refused (403), one at a time and in a batch', async () => {
        expect((await as(manager.token, 'DELETE', recs(agentsDbId, `/${agent}`))).statusCode).toBe(200);
        expectRefused(await as(token(), 'POST', recs(agentsDbId, `/${agent}/restore`)), AGENT_REMOVE_MANAGER_ONLY);
        expectRefused(await as(token(), 'POST', recs(agentsDbId, '/batch-restore'), { record_ids: [agent] }), AGENT_REMOVE_MANAGER_ONLY);
        expect(await deletedAt(agent)).not.toBeNull();
        expect((await as(manager.token, 'POST', recs(agentsDbId, `/${agent}/restore`))).statusCode).toBeLessThan(300);
      });

      it('running the agent and delegating a record to it are refused (403)', async () => {
        expect((await as(token(), 'POST', `/workspaces/${ws}/agents/${agent}/run`)).statusCode).toBe(403);
        expect((await as(token(), 'POST', `/workspaces/${ws}/agents/${agent}/delegate`, { record_id: trigger })).statusCode).toBe(403);
      });
    });
  }

  it('an automation action on, or writing into, the Agents or Agent Triggers database never runs, whoever owns the rule (#1353)', async () => {
    const guard = app.get(ActionAccessGuardService);
    for (const databaseId of [agentsDbId, triggersDbId]) {
      const record = { id: databaseId === agentsDbId ? agent : trigger } as never;
      await expect(guard.check({ type: 'set_values', values: { enabled: false } } as never, { workspaceId: ws, databaseId, record, actorId: manager.id, ruleId: agent })).rejects.toMatchObject({
        response: { code: 'automation_system_database' },
      });
    }
  });
});

describe('#1401 MUST KEEP: the manager and an admin still bind, change, remove and restore', () => {
  for (const who of ['manager', 'admin'] as const) {
    const person = () => (who === 'manager' ? manager : admin);

    it(`the ${who} binds a trigger to the agent (create and links API), changes it, deletes it and restores it`, async () => {
      const made = await as(person().token, 'POST', recs(triggersDbId), { values: { name: `${who} binds`, agent: [agent], enabled: true } });
      expect(made.statusCode, made.body).toBe(201);
      const id = made.json().id as string;
      expect((await as(person().token, 'PATCH', recs(triggersDbId, `/${id}`), { values: { enabled: false } })).statusCode).toBe(200);
      expect((await as(person().token, 'PUT', recs(triggersDbId, `/${id}/links/agent`), { record_ids: [] })).statusCode).toBeLessThan(300);
      expect((await as(person().token, 'POST', recs(triggersDbId, `/${id}/links/agent`), { record_ids: [agent] })).statusCode).toBeLessThan(300);
      expect(await agentsOf(id)).toEqual([agent]);
      const dup = await as(person().token, 'POST', recs(triggersDbId, `/${id}/duplicate`));
      expect(dup.statusCode, dup.body).toBeLessThan(300);
      expect((await as(person().token, 'POST', recs(triggersDbId, '/batch-delete'), { record_ids: [id, dup.json().id] })).statusCode).toBeLessThan(300);
      expect((await as(person().token, 'POST', recs(triggersDbId, '/batch-restore'), { record_ids: [id] })).statusCode).toBeLessThan(300);
      expect((await as(person().token, 'DELETE', recs(triggersDbId, `/${id}`))).statusCode).toBe(200);
      expect((await as(person().token, 'POST', recs(triggersDbId, `/${id}/restore`))).statusCode).toBeLessThan(300);
      expect(await deletedAt(id)).toBeNull();
    });

    it(`the ${who} deletes the agent and restores it`, async () => {
      expect((await as(person().token, 'DELETE', recs(agentsDbId, `/${agent}`))).statusCode).toBe(200);
      expect((await as(person().token, 'POST', recs(agentsDbId, '/batch-restore'), { record_ids: [agent] })).statusCode).toBeLessThan(300);
      expect((await as(person().token, 'POST', recs(agentsDbId, '/batch-delete'), { record_ids: [agent] })).statusCode).toBeLessThan(300);
      expect((await as(person().token, 'POST', recs(agentsDbId, `/${agent}/restore`))).statusCode).toBeLessThan(300);
      expect(await deletedAt(agent)).toBeNull();
    });
  }

  it('an admin runs the agent by hand', async () => {
    // The tests above delete and restore this agent, and a restored agent comes back switched off (ticket #1373): a person turns it on again.
    expect((await as(admin.token, 'PATCH', recs(agentsDbId, `/${agent}`), { values: { enabled: true } })).statusCode).toBe(200);
    const res = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agent}/run`);
    expect(res.statusCode, res.body).toBeLessThan(300);
  });

  it('a member still deletes and restores an agent they hired, and a trigger bound to no agent is anyone\'s', async () => {
    const hired = await as(other.token, 'POST', recs(agentsDbId), { values: { name: 'Other hires and fires' } });
    const id = hired.json().id as string;
    expect((await as(other.token, 'POST', recs(triggersDbId), { values: { name: 'Others own binding', agent: [id] } })).statusCode).toBe(201);
    expect((await as(other.token, 'DELETE', recs(agentsDbId, `/${id}`))).statusCode).toBe(200);
    expect((await as(other.token, 'POST', recs(agentsDbId, `/${id}/restore`))).statusCode).toBeLessThan(300);
    const unbound = await ownUnbound(manager.token);
    expect((await as(other.token, 'DELETE', recs(triggersDbId, `/${unbound}`))).statusCode).toBe(200);
  });
});
