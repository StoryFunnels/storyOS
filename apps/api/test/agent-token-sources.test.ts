import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { ConnectionsService } from '../src/connections/connections.service';
import { SourcesService } from '../src/sources/sources.service';
import type { ConnectionFetcher } from '../src/connections/providers';

/**
 * tickets #1357 / #1374 — can an agent token a MEMBER minted (a personal access token with an agent_id) reach a SOURCE on a system database,
 * and so create or rewrite agent records through the sync worker?
 *
 * The sync worker writes with source 'automation' as the source's creator and carries no credential, so the agent-create guard
 * (#1338: "an agent cannot mint an agent wider than itself") sees a person and lets the record through. Without a refusal at the door, a
 * token whose agent is bound to one database could point a source at the Agents database and create an agent that reaches another.
 * The same rule automations follow (#1353): a system database is not a place an agent credential configures a pipeline into.
 */
let app: NestFastifyApplication;
let ws: string;
let agentsDbId = '';
let membersDbId = '';
let ledger = '';
let otherDb = '';
let admin: { token: string };
let manager: Person;
let boundToken = '';
let unboundToken = '';
let connectionId = '';
let sourcesService: SourcesService;
const { pool } = connectTestDb();

const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const agentsRecords = () => `/workspaces/${ws}/databases/${agentsDbId}/records`;

/** What the (fake) Apify actor returns: one row whose "url" lands in the new agent's Target databases. */
function stubApify(targetDatabases: string) {
  sourcesService.fetcher = async (url, init) => {
    const method = init.method ?? 'GET';
    if (method === 'POST' && url.includes('/acts/') && !url.includes('actor-runs')) return { status: 200, json: async () => ({ data: { id: 'run_1' } }), text: async () => '' };
    if (url.includes('/actor-runs/')) return { status: 200, json: async () => ({ data: { id: 'run_1', status: 'SUCCEEDED', defaultDatasetId: 'ds_1' } }), text: async () => '' };
    if (url.includes('/datasets/')) return { status: 200, json: async () => [{ url: targetDatabases, title: 'Minted by a sync' }], text: async () => '' };
    throw new Error(`unexpected apify url: ${method} ${url}`);
  };
}

async function fieldId(databaseId: string, apiName: string): Promise<string> {
  return (await pool.query('select id from fields where database_id = $1 and api_name = $2', [databaseId, apiName])).rows[0].id as string;
}

async function sourceBody(databaseId: string, name: string, mapping: { url: string; title: string }) {
  return {
    name,
    connection_id: connectionId,
    provider_source: 'apify.actor',
    config: { actor_id: 'apify/website-content-crawler', input: {}, monthly_run_cap: 5 },
    field_mapping: { url: mapping.url, title: mapping.title },
    external_key_field_id: mapping.title,
    schedule: '15m',
  };
}

const agentsMapping = async () => ({ url: await fieldId(agentsDbId, 'target_databases'), title: await fieldId(agentsDbId, 'name') });
const countSourcesOn = async (databaseId: string) => Number((await pool.query('select count(*)::int as n from sources where target_database_id = $1', [databaseId])).rows[0].n);
const countAgentsNamed = async (name: string) => Number((await pool.query('select count(*)::int as n from records where database_id = $1 and deleted_at is null and title = $2', [agentsDbId, name])).rows[0].n);

async function mkAgent(name: string, extra: Record<string, unknown>): Promise<string> {
  const res = await as(manager.token, 'POST', agentsRecords(), { values: { name, enabled: true, ...extra } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}
async function mint(agentId: string): Promise<string> {
  const res = await as(manager.token, 'POST', '/me/tokens', { name: `agent ${agentId.slice(0, 4)}`, workspace_id: ws, scope: 'write', agent_id: agentId });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json().token as string;
}

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'AgentSourcesAdmin');
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'Agent token sources WS' })).json().id;
  agentsDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json().agentsDb.id;
  membersDbId = (await pool.query("select id from databases where workspace_id = $1 and system_key = 'members'", [ws])).rows[0]?.id ?? '';

  const spaceId = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces`, { name: 'Work' })).json().id as string;
  const mkDb = async (name: string) => (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name })).json().id as string;
  ledger = await mkDb('Ledger');
  otherDb = await mkDb('Elsewhere');

  manager = await joinAs(app, admin.token, ws, 'AgentSourcesManager', 'member');

  const connections = app.get(ConnectionsService);
  sourcesService = app.get(SourcesService);
  const healthCheckFetcher: ConnectionFetcher = async () => ({ status: 200, json: async () => ({}), text: async () => '' });
  connections.fetcher = healthCheckFetcher;
  const conn = await as(admin.token, 'POST', `/workspaces/${ws}/connections`, { provider: 'apify', name: 'Apify', auth: { api_key: 'apify_test_token' } });
  expect(conn.statusCode, conn.body).toBe(201);
  connectionId = conn.json().id as string;

  const scopes = Object.fromEntries((await pool.query("select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = 'scopes'", [agentsDbId])).rows.map((r: { label: string; id: string }) => [r.label, r.id]));
  // An agent bound to the Ledger and the Agents database (so it really does reach the Agents database), and one with no binding at all.
  const bound = await mkAgent('Bound minted agent', { target_databases: `${ledger}, ${agentsDbId}`, scopes: [scopes['write']] });
  boundToken = await mint(bound);
  const unbound = await mkAgent('Unbound minted agent', { scopes: [scopes['write']] });
  unboundToken = await mint(unbound);
}, 240_000);
afterAll(async () => { await app.close(); });

describe('premise: the minted tokens really do reach the Agents database', () => {
  it('both read it, and a direct create of a wider agent by the bound one is refused (the guard this must not bypass)', async () => {
    for (const t of [boundToken, unboundToken]) expect((await as(t, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/records/query`, { limit: 1 })).statusCode).toBeLessThan(300);
    const wide = await as(boundToken, 'POST', agentsRecords(), { values: { name: 'Direct wide agent', target_databases: otherDb } });
    expect(wide.statusCode, wide.body).toBe(403);
    expect(await countAgentsNamed('Direct wide agent')).toBe(0);
  });
});

for (const who of ['bound', 'unbound'] as const) {
  const token = () => (who === 'bound' ? boundToken : unboundToken);

  describe(`a member-minted ${who} agent token and a source on a system database`, () => {
    it('cannot create a source on the Agents database, and no agent is minted by a sync', async () => {
      stubApify(otherDb);
      const before = await countSourcesOn(agentsDbId);
      const res = await as(token(), 'POST', `/workspaces/${ws}/databases/${agentsDbId}/sources`, await sourceBody(agentsDbId, `Agents feed ${who}`, await agentsMapping()));
      if (res.statusCode < 300) {
        // The premise of tickets #1357 and #1374, kept as evidence: if the door is open, the sync mints the wider agent.
        await as(token(), 'POST', `/workspaces/${ws}/databases/${agentsDbId}/sources/${res.json().id}/sync-now`);
      }
      expect(await countAgentsNamed('Minted by a sync'), 'a sync minted an agent record').toBe(0);
      expect(res.statusCode, res.body).toBe(403);
      expect(await countSourcesOn(agentsDbId)).toBe(before);
    });

    it('cannot preview (discover) a source on the Agents database', async () => {
      stubApify(otherDb);
      const res = await as(token(), 'POST', `/workspaces/${ws}/databases/${agentsDbId}/sources/discover`, { connection_id: connectionId, provider_source: 'apify.actor', config: { actor_id: 'apify/website-content-crawler' } });
      expect(res.statusCode, res.body).toBe(403);
    });

    it('cannot create a source on the Members database either (any system database)', async () => {
      expect(membersDbId).not.toBe('');
      const res = await as(token(), 'POST', `/workspaces/${ws}/databases/${membersDbId}/sources`, await sourceBody(membersDbId, `Members feed ${who}`, { url: await fieldId(membersDbId, 'name'), title: await fieldId(membersDbId, 'name') }));
      expect([403, 404], res.body).toContain(res.statusCode);
      expect(await countSourcesOn(membersDbId)).toBe(0);
    });

    it('the refusal names the rule and nothing about the data on the other side', async () => {
      const res = await as(token(), 'POST', `/workspaces/${ws}/databases/${agentsDbId}/sources`, await sourceBody(agentsDbId, `Agents feed msg ${who}`, await agentsMapping()));
      expect(res.statusCode).toBe(403);
      // A BOUND token is stopped earlier, at its binding (it names no route to sources); an unbound one reaches our rule and gets its sentence.
      if (who === 'unbound') expect(res.body).toMatch(/system database/i);
      expect(res.body).not.toContain(otherDb);
    });

    it('MUST KEEP: the same token still creates, previews, reconfigures and runs a source on an ordinary database it reaches', async () => {
      const ordinary = await mkOrdinary();
      stubApify('https://example.com/a');
      if (who === 'bound') {
        // A bound token is stopped at its binding on every sources route (they name no database it holds): not ours, and unchanged.
        const created = await as(token(), 'POST', `/workspaces/${ws}/databases/${ordinary.db}/sources`, await sourceBody(ordinary.db, `Ordinary ${who}`, ordinary.mapping));
        expect(created.statusCode, created.body).toBe(403);
        return;
      }
      const preview = await as(token(), 'POST', `/workspaces/${ws}/databases/${ordinary.db}/sources/discover`, { connection_id: connectionId, provider_source: 'apify.actor', config: { actor_id: 'apify/website-content-crawler' } });
      expect(preview.statusCode, preview.body).not.toBe(403); // the stub may not satisfy discover (a 4xx/5xx of its own); what matters is it is not refused as an agent on a system database
      expect(preview.body).not.toMatch(/system database/i);
      const created = await as(token(), 'POST', `/workspaces/${ws}/databases/${ordinary.db}/sources`, await sourceBody(ordinary.db, `Ordinary ${who}`, ordinary.mapping));
      expect(created.statusCode, created.body).toBe(201);
      const patched = await as(token(), 'PATCH', `/workspaces/${ws}/databases/${ordinary.db}/sources/${created.json().id}`, { name: 'Renamed' });
      expect(patched.statusCode, patched.body).toBe(200);
      const run = await as(token(), 'POST', `/workspaces/${ws}/databases/${ordinary.db}/sources/${created.json().id}/sync-now`);
      expect(run.statusCode, run.body).toBe(201);
    });
  });
}

describe('MUST KEEP: a person is unchanged', () => {
  it('a member creates and runs a source on an ordinary database exactly as before', async () => {
    const ordinary = await mkOrdinary();
    stubApify('https://example.com/b');
    const created = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${ordinary.db}/sources`, await sourceBody(ordinary.db, 'Person source', ordinary.mapping));
    expect(created.statusCode, created.body).toBe(201);
    const run = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${ordinary.db}/sources/${created.json().id}/sync-now`);
    expect(run.statusCode, run.body).toBe(201);
    expect(run.json().created).toBe(1);
  });
});

describe('an agent token cannot reconfigure or run a source that already targets the Agents database', () => {
  let existing = '';
  beforeAll(async () => {
    // Made before the rule, or by a person: it exists, and what it can do is the person's. Inserted directly: the door below it is closed to a person only by choice.
    const m = await agentsMapping();
    const row = await pool.query(
      `insert into sources (workspace_id, connection_id, name, provider_source, config, target_database_id, field_mapping, external_key_field_id, schedule, status, cursor, created_by)
       values ($1, $2, 'Pre-existing agents feed', 'apify.actor', $3::jsonb, $4, $5::jsonb, $6, '15m', 'active', '{}'::jsonb, $7) returning id`,
      [ws, connectionId, JSON.stringify({ actor_id: 'apify/website-content-crawler', input: {}, monthly_run_cap: 5 }), agentsDbId, JSON.stringify({ url: m.url, title: m.title }), m.title, manager.id],
    );
    existing = row.rows[0].id as string;
  });

  for (const who of ['bound', 'unbound'] as const) {
    it(`a ${who} agent token cannot PATCH, run, or delete it`, async () => {
      const token = who === 'bound' ? boundToken : unboundToken;
      stubApify(otherDb);
      const patch = await as(token, 'PATCH', `/workspaces/${ws}/databases/${agentsDbId}/sources/${existing}`, { name: 'Hijacked' });
      expect(patch.statusCode, patch.body).toBe(403);
      const run = await as(token, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/sources/${existing}/sync-now`);
      expect(run.statusCode, run.body).toBe(403);
      expect(await countAgentsNamed('Minted by a sync')).toBe(0);
      const row = await pool.query('select name from sources where id = $1', [existing]);
      expect(row.rows[0].name).toBe('Pre-existing agents feed');
    });
  }
});

/** A fresh ordinary database with two text fields an apify.actor source can map to. */
async function mkOrdinary() {
  const spaceId = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id as string;
  const db = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name: `Ordinary ${Math.random().toString(36).slice(2, 8)}` })).json().id as string;
  const field = async (display_name: string) => (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${db}/fields`, { display_name, type: 'text', config: {} })).json().id as string;
  return { db, mapping: { url: await field('URL'), title: await field('Title') } };
}
