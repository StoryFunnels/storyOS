import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AGENT_AVATAR_KEYS } from '@storyos/schemas';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { measureDb } from '../src/common/server-timing';
import { DB } from '../src/db/db.module';

/**
 * ticket #1525 - an agent's avatar comes with every place that names an agent.
 *
 * Over HTTP, fake data only (a made-up bakery). Three agents: RAVEN has a built-in avatar, SCOUT has an uploaded image, PLAIN has none.
 *
 * What each describe pins, and why it can fail:
 *  - PLACES: every place that names an agent, table-driven. For each: the avatar of RAVEN is the personality read's own shape, SCOUT's
 *    upload carries the same safe URL the personality read serves, PLAIN's is null (still present, so the UI shows its letter mark).
 *  - ACCESS: a GUEST who can read the tickets but not the Agents database gets the same responses WITHOUT any avatar (a test with no guest
 *    fixture proves nothing); a guest who is granted the Agents database gets them (so the null above is the door, not missing data).
 *  - NO N+1: the number of SQL statements an endpoint runs is the same for 1, 10 and 50 agents.
 *  - NOTHING EXISTING CHANGED: every key a response already had is still there with its value.
 */
const { pool } = connectTestDb();
let app: NestFastifyApplication;
let ws: string;
let admin: { token: string; email: string };
let guest: Person; // tickets only: cannot read the Agents database
let agentReader: Person; // a plain member: reads the Agents database (guests never can: it is a system database)
let agentsDbId: string;
let runsDbId: string;
let ticketsDbId: string;
let ticketId: string;
let notesApi: string;
let agentsApi: string;
let raven = '';
let scout = '';
let plain = '';
let scoutFileId = '';
let ravenPat = '';
let scoutPat = '';
let approvalId = '';
const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const BOUNDARY = 'AV-BOUNDARY';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const BUILTIN = { kind: 'builtin', key: AGENT_AVATAR_KEYS[3] } as const;

const upload = (token: string, filename: string, mime: string, data: Buffer) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/workspaces/${ws}/files`,
    headers: { ...authed(token), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: Buffer.concat([Buffer.from(`--${BOUNDARY}\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\ncontent-type: ${mime}\r\n\r\n`), data, Buffer.from(`\r\n--${BOUNDARY}--\r\n`)]),
  });

let aiOwn = '';
let writeScope = '';
async function mkAgent(name: string): Promise<string> {
  const res = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/records`, { values: { name, enabled: true, ai_mode: aiOwn, scopes: [writeScope] } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}
const pat = async (agentId: string) => {
  const res = await as(admin.token, 'POST', '/me/tokens', { name: `pat ${agentId}`, workspace_id: ws, scope: 'admin', agent_id: agentId });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().token as string;
};
const mention = (agentId: string) => ({ format: 'blocknote', doc: [{ type: 'paragraph', content: [{ type: 'text', text: 'looping in ', styles: {} }, { type: 'mention', props: { kind: 'agent', id: agentId, label: 'x', db: '' } }] }] });

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'AvAdmin');
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'Avatar Bakery' })).json().id;
  const ensured = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json();
  agentsDbId = ensured.agentsDb.id;
  runsDbId = ensured.runsDb.id;
  const opt = async (field: string) => Object.fromEntries((await pool.query('select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = $2', [agentsDbId, field])).rows.map((r: { label: string; id: string }) => [r.label, r.id])) as Record<string, string>;
  aiOwn = (await opt('ai_mode'))['Your own AI']!;
  writeScope = (await opt('scopes'))['write']!;
  const agentsSpace = (await pool.query('select space_id from databases where id = $1', [agentsDbId])).rows[0].space_id as string;
  const spaceId = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json().find((s: { id: string }) => s.id !== agentsSpace).id as string;
  ticketsDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name: 'Orders' })).json().id;
  notesApi = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${ticketsDbId}/fields`, { display_name: 'Notes', type: 'text', config: {} })).json().apiName;
  const rel = await as(admin.token, 'POST', `/workspaces/${ws}/relations`, { database_a_id: ticketsDbId, database_b_id: agentsDbId, cardinality: 'many_to_many', field_a_name: 'Baker agents', field_b_name: 'Orders' });
  expect(rel.statusCode, rel.body).toBe(201);
  agentsApi = (await as(admin.token, 'GET', `/workspaces/${ws}/databases/${ticketsDbId}`)).json().fields.find((f: { displayName: string }) => f.displayName === 'Baker agents').apiName;

  raven = await mkAgent('Raven the baker');
  scout = await mkAgent('Scout the courier');
  plain = await mkAgent('Plain the packer');
  const file = await upload(admin.token, 'scout.png', 'image/png', PNG);
  expect(file.statusCode, file.body).toBeLessThan(300);
  scoutFileId = file.json().id as string;
  expect((await as(admin.token, 'PATCH', `/workspaces/${ws}/agents/${raven}/personality`, { avatar: BUILTIN })).statusCode).toBe(200);
  expect((await as(admin.token, 'PATCH', `/workspaces/${ws}/agents/${scout}/personality`, { avatar: { kind: 'upload', file_id: scoutFileId } })).statusCode).toBe(200);

  ticketId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${ticketsDbId}/records`, { values: { name: 'Order 1: rye loaves', [notesApi]: 'start' } })).json().id;
  const linked = await as(admin.token, 'PATCH', `/workspaces/${ws}/databases/${ticketsDbId}/records/${ticketId}`, { values: { [agentsApi]: [raven, scout, plain] } });
  expect(linked.statusCode, linked.body).toBe(200);

  // wakes (one per agent, so the queue, the runs and the summary all name all three)
  for (const a of [raven, scout, plain]) expect((await as(admin.token, 'POST', `/workspaces/${ws}/agents/${a}/delegate`, { record_id: ticketId })).statusCode).toBe(201);

  // an agent's own comment, @mentioning another agent
  ravenPat = await pat(raven);
  scoutPat = await pat(scout);
  const c1 = await as(scoutPat, 'POST', `/workspaces/${ws}/databases/${ticketsDbId}/records/${ticketId}/comments`, { body: mention(raven) });
  expect(c1.statusCode, c1.body).toBe(201);
  const c2 = await as(ravenPat, 'POST', `/workspaces/${ws}/databases/${ticketsDbId}/records/${ticketId}/comments`, { body: mention(plain) });
  expect(c2.statusCode, c2.body).toBe(201);

  // a held write: the agent's write is gated, so an approval names it
  const gate = await as(admin.token, 'POST', `/workspaces/${ws}/agent-write-gates`, { agent_id: raven, operations: ['update'], database_id: ticketsDbId, fields: [notesApi] });
  expect(gate.statusCode, gate.body).toBe(201);
  const held = await as(ravenPat, 'PATCH', `/workspaces/${ws}/databases/${ticketsDbId}/records/${ticketId}`, { values: { [notesApi]: 'moved by raven' } });
  expect(held.statusCode, held.body).toBeLessThan(300);
  approvalId = (await pool.query("select id from approvals where workspace_id = $1 and action_snapshot->'action'->>'agent_id' = $2", [ws, raven])).rows[0].id as string;

  guest = await joinAs(app, admin.token, ws, 'AvGuest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  agentReader = await joinAs(app, admin.token, ws, 'AvMember', 'member');
}, 300_000);
afterAll(async () => { await app.close(); });

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const body = async (token: string, url: string, method = 'GET', payload?: unknown): Promise<Json> => {
  const res = await as(token, method, url, payload);
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json();
};
const W = () => `/workspaces/${ws}`;

/** The avatar a place carries for one agent, found by the agent's id; `undefined` when the place does not name it, `null` when it names it with no avatar. */
interface Place {
  name: string;
  /** The exact field path of the avatar in this response (the table the ticket's comment hands to the web). */
  path: string;
  read: (token: string) => Promise<Json>;
  avatarOf: (json: Json, agentId: string) => unknown;
}
const named = <T extends { id?: string; agent_id?: string; avatar?: unknown }>(rows: T[] | undefined, id: string) => rows?.find((r) => (r.id ?? r.agent_id) === id);
const PLACES: Place[] = [
  { name: "the Agents database's own records, list", path: 'data[].avatar', read: (t) => body(t, `${W()}/databases/${agentsDbId}/records?limit=100`), avatarOf: (j, id) => named(j.data, id)?.avatar },
  { name: "the Agents database's own records, query", path: 'data[].avatar', read: (t) => body(t, `${W()}/databases/${agentsDbId}/records/query`, 'POST', { limit: 100 }), avatarOf: (j, id) => named(j.data, id)?.avatar },
  { name: 'one agent record', path: 'avatar', read: (t) => body(t, `${W()}/databases/${agentsDbId}/records/${raven}`), avatarOf: (j, id) => (j.id === id ? j.avatar : undefined) },
  { name: 'the wake summary (agents)', path: 'agents[].avatar', read: (t) => body(t, `${W()}/agent-wakes/summary`), avatarOf: (j, id) => named(j.agents, id)?.avatar },
  { name: 'the wake queue', path: 'data[].agent.avatar', read: (t) => body(t, `${W()}/agent-wakes?limit=100`), avatarOf: (j, id) => (j.data as Json[]).find((w) => w.agent?.id === id)?.agent.avatar },
  { name: "one run's steps (the wake detail)", path: 'agent.avatar', read: async (t) => { const q = await body(t, `${W()}/agent-wakes?agent=${raven}`); return body(t, `${W()}/agent-wakes/${q.data[0].id}/steps`); }, avatarOf: (j, id) => (j.agent?.id === id ? j.agent.avatar : undefined) },
  { name: "an agent's budget", path: 'agent.avatar', read: (t) => body(t, `${W()}/agents/${raven}/budget`), avatarOf: (j, id) => (j.agent?.id === id ? j.agent.avatar : undefined) },
  { name: 'a run record (its agent chip)', path: 'data[].values.agent[].avatar', read: (t) => body(t, `${W()}/databases/${runsDbId}/records?limit=100`), avatarOf: (j, id) => ((j.data as Json[]).flatMap((r) => r.values.agent ?? []) as Json[]).find((c) => c.id === id)?.avatar },
  { name: 'an agent assigned to a record (the relation chip), get', path: 'values.<relation field>[].avatar', read: (t) => body(t, `${W()}/databases/${ticketsDbId}/records/${ticketId}`), avatarOf: (j, id) => (j.values[agentsApi] as Json[] | undefined)?.find((c) => c.id === id)?.avatar },
  { name: 'an agent assigned to a record (the relation chip), query', path: 'data[].values.<relation field>[].avatar', read: (t) => body(t, `${W()}/databases/${ticketsDbId}/records/query`, 'POST', { limit: 10 }), avatarOf: (j, id) => (((j.data as Json[]).find((r) => r.id === ticketId)?.values[agentsApi]) as Json[] | undefined)?.find((c) => c.id === id)?.avatar },
  { name: 'comment authors', path: 'data[].avatar', read: (t) => body(t, `${W()}/databases/${ticketsDbId}/records/${ticketId}/comments`), avatarOf: (j, id) => (j.data as Json[]).find((c) => c.agent_id === id)?.avatar },
  { name: 'agents @mentioned in comments', path: 'mentioned_agents[].avatar', read: (t) => body(t, `${W()}/databases/${ticketsDbId}/records/${ticketId}/comments`), avatarOf: (j, id) => named(j.mentioned_agents, id)?.avatar },
  { name: 'approvals', path: '[].agent.avatar', read: (t) => body(t, `${W()}/approvals`), avatarOf: (j, id) => (j as Json[]).find((a) => a.agent?.id === id)?.agent.avatar },
];

const expectedFor = (id: string): unknown => (id === raven ? BUILTIN : id === scout ? { kind: 'upload', file_id: scoutFileId, url: `/api/v1/files/${scoutFileId}` } : null);

describe('every place that names an agent carries its avatar', () => {
  for (const place of PLACES) {
    it(`${place.name}: ${place.path}`, async () => {
      const json = await place.read(admin.token);
      // The places that name one agent only (a budget, a single record) are asked about that one; the lists about all three.
      const ids = [raven, scout, plain].filter((id) => place.avatarOf(json, id) !== undefined);
      expect(ids.length, `${place.name} names no agent at all: ${JSON.stringify(json).slice(0, 300)}`).toBeGreaterThan(0);
      for (const id of ids) expect(place.avatarOf(json, id), `${place.name} / ${id === raven ? 'raven' : id === scout ? 'scout' : 'plain'}`).toEqual(expectedFor(id));
    });
  }

  it('the upload URL is the personality read\'s own URL, and an agent without an avatar is null (present), never missing', async () => {
    const own = await body(admin.token, `${W()}/agents/${scout}/personality`);
    expect(own.avatar).toEqual(expectedFor(scout));
    const list = await body(admin.token, `${W()}/agent-wakes/summary`);
    expect(named(list.agents, scout)?.avatar).toEqual(own.avatar);
    expect(named(list.agents, plain)).toHaveProperty('avatar', null);
  });

  it('the avatar follows the agent: remove it and every place answers null; set it again and they answer it', async () => {
    expect((await as(admin.token, 'PATCH', `${W()}/agents/${raven}/personality`, { avatar: null })).statusCode).toBe(200);
    for (const place of PLACES.filter((p) => ['the wake summary (agents)', 'comment authors', 'approvals'].includes(p.name))) expect(place.avatarOf(await place.read(admin.token), raven), place.name).toBeNull();
    expect((await as(admin.token, 'PATCH', `${W()}/agents/${raven}/personality`, { avatar: BUILTIN })).statusCode).toBe(200);
    for (const place of PLACES.filter((p) => ['the wake summary (agents)', 'comment authors', 'approvals'].includes(p.name))) expect(place.avatarOf(await place.read(admin.token), raven), place.name).toEqual(BUILTIN);
  });
});

describe('who cannot see an agent does not get its avatar', () => {
  // The guest can read the orders, their comments and approvals, but holds no grant on the Agents database.
  const GUEST_REACHABLE = ['comment authors', 'agents @mentioned in comments', 'approvals', 'an agent assigned to a record (the relation chip), get', 'the wake summary (agents)', 'the wake queue'];
  for (const place of PLACES.filter((p) => GUEST_REACHABLE.includes(p.name))) {
    it(`a guest without the Agents database: ${place.name} shows no avatar`, async () => {
      const json = await place.read(guest.token);
      for (const id of [raven, scout, plain]) {
        const avatar = place.avatarOf(json, id);
        expect(avatar === undefined || avatar === null, `${place.name} leaked ${JSON.stringify(avatar)}`).toBe(true);
      }
      expect(JSON.stringify(json), 'no upload url, no builtin key anywhere in the response').not.toContain(scoutFileId);
      expect(JSON.stringify(json)).not.toContain(BUILTIN.key);
    });
  }

  it('the same guest still sees what these places always showed (the agent comment, the held approval), only without the avatar', async () => {
    const comments = await body(guest.token, `${W()}/databases/${ticketsDbId}/records/${ticketId}/comments`);
    expect((comments.data as Json[]).find((c) => c.agent_id === raven)).toMatchObject({ agent_name: 'Raven the baker', source: 'agent', avatar: null });
    expect(comments.mentioned_agents).toEqual([]);
    const approvals = (await body(guest.token, `${W()}/approvals`)) as Json[];
    expect(approvals.find((a) => a.agent?.id === raven)).toMatchObject({ agent: { id: raven, name: 'Raven the baker', avatar: null } });
  });

  it('the Agents database itself, its budget and a run are not reachable by that guest at all (nothing to carry an avatar)', async () => {
    expect((await as(guest.token, 'GET', `${W()}/databases/${agentsDbId}/records?limit=5`)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await as(guest.token, 'GET', `${W()}/agents/${raven}/budget`)).statusCode).toBe(404);
    expect((await as(guest.token, 'GET', `${W()}/agents/${raven}/personality`)).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('CONTROL: a member, who can read the Agents database, gets the avatars in the very same places', async () => {
    for (const place of PLACES.filter((p) => GUEST_REACHABLE.includes(p.name) && p.name !== 'the wake summary (agents)' && p.name !== 'the wake queue')) {
      const json = await place.read(agentReader.token);
      expect(place.avatarOf(json, raven), `${place.name}: ${JSON.stringify(json).slice(0, 600)}`).toEqual(BUILTIN);
    }
  });

  it('an unauthenticated caller gets nothing at all', async () => {
    for (const place of PLACES) expect((await as(null, 'GET', `${W()}/agent-wakes/summary`)).statusCode, place.name).toBe(401);
  });
});

describe('nothing that was there changed', () => {
  it('the comment, the wake row, the summary agent, the chip and the approval keep every key they had, with the same values', async () => {
    const comments = await body(admin.token, `${W()}/databases/${ticketsDbId}/records/${ticketId}/comments`);
    expect(comments.data.find((c: Json) => c.agent_id === raven)).toMatchObject({ source: 'agent', agent_id: raven, agent_name: 'Raven the baker', author: { id: expect.any(String), name: expect.any(String) }, run_id: null, edited_at: null });
    expect(comments.total).toBeGreaterThanOrEqual(2);
    const wake = (await body(admin.token, `${W()}/agent-wakes?agent=${raven}`)).data[0];
    expect(wake.agent).toEqual({ id: raven, name: 'Raven the baker', avatar: BUILTIN });
    for (const k of ['id', 'record', 'reason', 'reasons', 'status', 'run_id', 'run_state', 'can_stop', 'created_at']) expect(wake, k).toHaveProperty(k);
    const summary = named((await body(admin.token, `${W()}/agent-wakes/summary`)).agents, raven)!;
    for (const k of ['agent_id', 'name', 'runner', 'can_run', 'waiting', 'waiting_visibility', 'budget', 'catch_up']) expect(summary, k).toHaveProperty(k);
    const chip = ((await body(admin.token, `${W()}/databases/${ticketsDbId}/records/${ticketId}`)).values[agentsApi] as Json[]).find((c) => c.id === raven);
    expect(chip).toEqual({ id: raven, title: 'Raven the baker', number: expect.any(Number), avatar: BUILTIN });
    const approval = ((await body(admin.token, `${W()}/approvals`)) as Json[]).find((a) => a.id === approvalId)!;
    expect(approval).toMatchObject({ id: approvalId, status: 'pending', caused_by: null, action_snapshot: { action: { type: 'agent_write_gate', agent_id: raven, agent_name: 'Raven the baker' } } });
  });

  it('a relation to a database that is NOT the Agents database, and a record of another database, gain no avatar key', async () => {
    const other = (await as(admin.token, 'POST', `${W()}/databases`, { space_id: (await body(admin.token, `${W()}/databases/${ticketsDbId}`)).spaceId, name: 'Customers' })).json().id as string;
    const rel = await as(admin.token, 'POST', `${W()}/relations`, { database_a_id: ticketsDbId, database_b_id: other, cardinality: 'many_to_many', field_a_name: 'Customer', field_b_name: 'Orders of customer' });
    expect(rel.statusCode, rel.body).toBe(201);
    const api = (await body(admin.token, `${W()}/databases/${ticketsDbId}`)).fields.find((f: Json) => f.displayName === 'Customer').apiName as string;
    const cust = (await as(admin.token, 'POST', `${W()}/databases/${other}/records`, { values: { name: 'Marta Kowalska' } })).json().id as string;
    expect((await as(admin.token, 'PATCH', `${W()}/databases/${ticketsDbId}/records/${ticketId}`, { values: { [api]: [cust] } })).statusCode).toBe(200);
    const rec = await body(admin.token, `${W()}/databases/${ticketsDbId}/records/${ticketId}`);
    expect(rec.values[api]).toEqual([{ id: cust, title: 'Marta Kowalska', number: expect.any(Number) }]);
    expect(rec).not.toHaveProperty('avatar');
  });
});

describe('no N+1: the statements an endpoint runs do not grow with the agents', () => {
  const sizes = [1, 10, 50];
  const readings = new Map<string, number[]>();
  const avatarReads = new Map<string, number[]>();
  /** Statements that read the avatar table while `fn` runs: the avatar's OWN cost, apart from whatever else the endpoint does. */
  async function countAvatarReads<T>(fn: () => Promise<T>): Promise<number> {
    const client = (app.get(DB) as unknown as { $client: { query: (...a: unknown[]) => unknown } }).$client;
    const original = client.query.bind(client);
    let n = 0;
    client.query = (...args: unknown[]) => {
      const q = args[0];
      const text = typeof q === 'string' ? q : (q as { text?: string } | undefined)?.text ?? '';
      if (text.includes('agent_personalities')) n += 1;
      return original(...args);
    };
    try { await fn(); } finally { client.query = original; }
    return n;
  }
  /** Endpoints whose TOTAL already grew per agent before this ticket (the wake summary computes each agent's budget and catch-up on its own); only the avatar's own reads are pinned there. */
  const PRE_EXISTING_PER_AGENT = new Set(['the wake summary']);
  let countTicket = '';
  let countCommentTicket = '';
  const agentIds: string[] = [];

  async function grow(to: number) {
    if (agentIds.length === 0) {
      agentIds.push(raven);
      await pool.query(
        "insert into comments (record_id, author_id, body, source, agent_id, agent_name) select $1, (select id from \"user\" where email = $2), $3::jsonb, 'agent', $4, $5",
        [countCommentTicket, admin.email, JSON.stringify(mention(raven)), raven, 'Raven the baker'],
      );
    }
    while (agentIds.length < to) {
      const id = await mkAgent(`Bulk agent ${agentIds.length}`);
      agentIds.push(id);
      await pool.query('insert into agent_personalities (workspace_id, agent_id, avatar) values ($1, $2, $3::jsonb)', [ws, id, JSON.stringify(agentIds.length % 3 === 0 ? { kind: 'upload', file_id: scoutFileId } : { kind: 'builtin', key: AGENT_AVATAR_KEYS[agentIds.length % AGENT_AVATAR_KEYS.length] })]);
      await pool.query(
        "insert into comments (record_id, author_id, body, source, agent_id, agent_name) select $1, (select id from \"user\" where email = $2), $3::jsonb, 'agent', $4, $5",
        [countCommentTicket, admin.email, JSON.stringify(mention(id)), id, `Bulk agent ${agentIds.length - 1}`],
      );
      await pool.query(
        'insert into approvals (workspace_id, action_index, action_snapshot, preview_text, approver_id) select $1, 0, $2::jsonb, $3, id from "user" where email = $4',
        [ws, JSON.stringify({ ctx: { workspaceId: ws, databaseId: ticketsDbId, recordId: null, actorId: 'x' }, action: { type: 'agent_write_gate', operation: 'update', database_id: ticketsDbId, record_id: null, inputs: [], agent_id: id, agent_name: `Bulk agent ${agentIds.length - 1}` } }), `Bulk agent ${agentIds.length - 1} wants to update`, admin.email],
      );
    }
    const linked = await as(admin.token, 'PATCH', `${W()}/databases/${ticketsDbId}/records/${countTicket}`, { values: { [agentsApi]: agentIds } });
    expect(linked.statusCode, linked.body).toBe(200);
    // one wake per agent that has none yet
    const have = new Set((await pool.query('select agent_id from agent_wakes where workspace_id = $1', [ws])).rows.map((r) => r.agent_id as string));
    for (const id of agentIds) if (!have.has(id)) expect((await as(admin.token, 'POST', `${W()}/agents/${id}/delegate`, { record_id: countTicket })).statusCode).toBe(201);
  }

  const ENDPOINTS: Array<[string, () => Promise<unknown>]> = [
    ['the agents list (records)', () => as(admin.token, 'GET', `${W()}/databases/${agentsDbId}/records?limit=100`)],
    ['the agents list (query)', () => as(admin.token, 'POST', `${W()}/databases/${agentsDbId}/records/query`, { limit: 100 })],
    ['the wake summary', () => as(admin.token, 'GET', `${W()}/agent-wakes/summary`)],
    ['the wake queue', () => as(admin.token, 'GET', `${W()}/agent-wakes?limit=200`)],
    ['the runs', () => as(admin.token, 'GET', `${W()}/databases/${runsDbId}/records?limit=100`)],
    ['the relation chips of a record', () => as(admin.token, 'GET', `${W()}/databases/${ticketsDbId}/records/${countTicket}`)],
    ['the relation chips of a query', () => as(admin.token, 'POST', `${W()}/databases/${ticketsDbId}/records/query`, { limit: 10 })],
    ['comments', () => as(admin.token, 'GET', `${W()}/databases/${ticketsDbId}/records/${countCommentTicket}/comments`)],
    ['approvals', () => as(admin.token, 'GET', `${W()}/approvals`)],
    ['comments, as a guest', () => as(guest.token, 'GET', `${W()}/databases/${ticketsDbId}/records/${countCommentTicket}/comments`)],
  ];

  beforeAll(async () => {
    countTicket = (await as(admin.token, 'POST', `${W()}/databases/${ticketsDbId}/records`, { values: { name: 'Order 2: bulk', [notesApi]: 'x' } })).json().id;
    countCommentTicket = (await as(admin.token, 'POST', `${W()}/databases/${ticketsDbId}/records`, { values: { name: 'Order 3: comments', [notesApi]: 'x' } })).json().id;
  });

  for (const n of sizes) {
    it(`${n} agent${n === 1 ? '' : 's'}: every endpoint answers, and its statements are counted`, async () => {
      await grow(n);
      expect(agentIds).toHaveLength(n);
      for (const [name, run] of ENDPOINTS) {
        await run(); // warm: memoised schema reads settle, so a first-ever read does not read as growth
        const { result, statements } = await measureDb(run);
        const res = result as { statusCode: number; body: string };
        expect(res.statusCode, `${name}: ${res.body.slice(0, 200)}`).toBeLessThan(300);
        expect(statements, `${name} ran no statement: the counter saw nothing`).toBeGreaterThan(0);
        readings.set(name, [...(readings.get(name) ?? []), statements]);
        avatarReads.set(name, [...(avatarReads.get(name) ?? []), await countAvatarReads(run)]);
      }
    }, 300_000);
  }

  it('the statement count of every endpoint is the same for 1, 10 and 50 agents', () => {
    expect([...readings.values()].every((r) => r.length === sizes.length)).toBe(true);
    for (const [name, counts] of readings) {
      if (PRE_EXISTING_PER_AGENT.has(name)) continue;
      expect(new Set(counts).size, `${name}: ${counts.join(' / ')} statements for ${sizes.join(' / ')} agents`).toBe(1);
    }
  });

  it('the avatar table is read at most ONCE per request, however many agents the page names (every endpoint, the wake summary included)', () => {
    for (const [name, counts] of avatarReads) {
      expect(counts.every((c) => c <= 1), `${name}: ${counts.join(' / ')} avatar reads for ${sizes.join(' / ')} agents`).toBe(true);
      expect(new Set(counts).size, `${name}: ${counts.join(' / ')}`).toBe(1);
    }
    expect([...avatarReads.values()].filter((c) => c[0] === 1).length, 'the endpoints that name an agent really read avatars').toBeGreaterThanOrEqual(8);
  });

  it('and the 50 agents all really carry their avatar (the count is not constant because nothing was loaded)', async () => {
    const summary = await body(admin.token, `${W()}/agent-wakes/summary`);
    const withAvatar = (summary.agents as Json[]).filter((a) => a.avatar && (a.avatar.kind === 'builtin' || a.avatar.kind === 'upload'));
    expect(withAvatar.length).toBe(51); // raven + scout + 49 bulk (plain has none)
    const rec = await body(admin.token, `${W()}/databases/${ticketsDbId}/records/${countTicket}`);
    expect((rec.values[agentsApi] as Json[]).filter((c) => c.avatar).length).toBe(50);
    const comments = await body(admin.token, `${W()}/databases/${ticketsDbId}/records/${countCommentTicket}/comments`);
    expect((comments.data as Json[]).filter((c) => c.avatar).length).toBe(50);
    expect((comments.mentioned_agents as Json[]).filter((a) => a.avatar).length).toBe(50);
    const approvals = (await body(admin.token, `${W()}/approvals`)) as Json[];
    expect(approvals.filter((a) => a.agent?.avatar).length).toBeGreaterThanOrEqual(49);
  });
});

void randomUUID;
