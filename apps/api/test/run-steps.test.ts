import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call, grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { AccessService } from '../src/access/access.service';
import { maskRunState } from '../src/runners/run-state';
import { RunStepsService } from '../src/runners/run-steps.service';
import { RunnerSweeperService } from '../src/runners/runner-sweeper.service';
import { RUN_STEPS_MAX_PER_RUN, RUN_STEPS_TTL_MS, STEP_VERBS, cleanStep, toolKey } from '../src/runners/run-steps';

/**
 * Ticket #1497 — the Runner reports each step while a run is going; people who can see the run read them.
 *
 * Every guard below is paired with the case it must KEEP (the sanctioned read still works), because a filter that deletes everything
 * passes every "must not leak" assertion. The three viewers the ticket names are all here: a MEMBER who may open everything, a MEMBER
 * who may read the run but not what it touched, and a GUEST. The leak assertions grep the SERIALIZED response, not a field.
 */
const SECRET_RECORD_TITLE = 'Acme contract renewal CONFIDENTIAL';
const SECRET_DB_NAME = 'Contracts CONFIDENTIAL';
const SECRET_DOC_TITLE = 'Legal memo CONFIDENTIAL';
const OPEN_DOC_TITLE = 'Sales playbook';
const MACHINE = 'SECRET-MACHINE-1497';

let app: NestFastifyApplication;
let ws: string;
let agentsDbId: string;
let ticketsDbId: string;
let secretDbId: string;
let secretRecord: string;
let secretDoc: string;
let openDoc: string;
let personalDoc: string;
let ticket: string;
let agent: string;
let admin: { token: string; email: string };
let owner: Person;
let member: Person;
let narrow: Person;
let guest: Person;
let blindGuest: Person;
let runnerToken: string;
let otherRunnerToken: string;
let wakeId: string;
let nonce: string;
let runId: string;
let credential: string;
const { pool } = connectTestDb();

const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const asRunner = (token: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: { ...authed(token), ...headers }, payload: payload as never });
const post = (steps: unknown[], extra: Record<string, unknown> = {}, token = runnerToken, id = wakeId, n = nonce) =>
  asRunner(token, 'POST', `/runner/v1/wakes/${id}/steps`, { nonce: n, steps, ...extra });
const read = (who: { token: string }, query = '', id = wakeId) => as(who.token, 'GET', `/workspaces/${ws}/agent-wakes/${id}/steps${query}`);

async function pairRunner(by: Person, machine: string): Promise<{ token: string; id: string }> {
  const code = (await as(by.token, 'POST', `/workspaces/${ws}/runners/pairing-codes`)).json() as { code: string };
  const tools = [{ id: 'claude-code', name: 'Claude Code', installed: true, version: '2.1.104', logged_in: true }];
  const paired = await asRunner('x', 'POST', '/runner/v1/pair', { code: code.code, machine_name: machine, tools, runner_version: '0.1.0', protocol_version: 1 });
  expect(paired.statusCode, paired.body).toBe(201);
  const { token, runner } = paired.json() as { token: string; runner: { id: string } };
  expect((await as(by.token, 'POST', `/workspaces/${ws}/runners/${runner.id}/activate`, { tool: 'claude-code' })).statusCode).toBe(200);
  return { token, id: runner.id };
}

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'StepsAdmin');
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'Run steps WS' })).json().id;
  const ensured = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json();
  agentsDbId = ensured.agentsDb.id;
  const spaceId = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  ticketsDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name: 'Tickets' })).json().id;
  secretDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name: SECRET_DB_NAME })).json().id;
  await setRestricted(app, admin.token, ws, 'database', secretDbId);
  const legalSpace = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces`, { name: 'Legal CONFIDENTIAL' })).json().id as string;
  await setRestricted(app, admin.token, ws, 'space', legalSpace);
  secretRecord = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${secretDbId}/records`, { values: { name: SECRET_RECORD_TITLE } })).json().id;
  secretDoc = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces/${legalSpace}/documents`, { title: SECRET_DOC_TITLE })).json().id;
  openDoc = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces/${spaceId}/documents`, { title: OPEN_DOC_TITLE })).json().id;
  const personal = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces/personal`)).json().id as string;
  personalDoc = (await as(admin.token, 'POST', `/workspaces/${ws}/spaces/${personal}/documents`, { title: 'Admin private notes CONFIDENTIAL' })).json().id;
  owner = await joinAs(app, admin.token, ws, 'StepsOwner', 'member');
  narrow = await joinAs(app, admin.token, ws, 'StepsNarrow', 'member');
  member = await joinAs(app, admin.token, ws, 'StepsMember', 'member');
  // `member` is let into the restricted database and space; `narrow` is not (a restricted resource is closed to every non-admin without a grant).
  await grant(app, admin.token, ws, member.id, { database_id: secretDbId }, 'viewer');
  await grant(app, admin.token, ws, member.id, { space_id: legalSpace }, 'viewer');
  // The guest may read the Agents database and comment on the tickets: the wake is theirs to see, the contracts and the legal space are not.
  guest = await joinAs(app, admin.token, ws, 'StepsGuest', 'guest', [
    { database_id: ticketsDbId, role: 'commenter' },
    { database_id: agentsDbId, role: 'viewer' },
  ]);
  // A guest with no grant on the Agents database at all: the whole run is behind a door they cannot open.
  blindGuest = await joinAs(app, admin.token, ws, 'StepsBlind', 'guest', [{ database_id: ticketsDbId, role: 'commenter' }]);

  const aiOpts = await pool.query("select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = 'ai_mode'", [agentsDbId]);
  const ownAi = aiOpts.rows.find((r: { label: string }) => r.label === 'Your own AI').id;
  agent = (await as(owner.token, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/records`, { values: { name: 'Steps bot', enabled: true, ai_mode: ownAi } })).json().id as string;
  ticket = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${ticketsDbId}/records`, { values: { name: 'Delegated ticket' } })).json().id;

  const mine = await pairRunner(owner, MACHINE);
  runnerToken = mine.token;
  expect((await as(owner.token, 'PUT', `/workspaces/${ws}/runner-assignments/${agent}`, { runner_id: mine.id })).statusCode).toBe(200);
  otherRunnerToken = (await pairRunner(member, 'OTHER-MACHINE')).token;
  expect((await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agent}/delegate`, { record_id: ticket })).statusCode).toBe(201);
  const claimed = await asRunner(runnerToken, 'POST', '/runner/v1/claim', { wait_seconds: 0 });
  expect(claimed.statusCode, claimed.body).toBe(200);
  const got = (claimed.json() as { wakes: Array<{ id: string; nonce: string; credential: { token: string } }> }).wakes[0]!;
  wakeId = got.id;
  nonce = got.nonce;
  credential = got.credential.token;
  runId = (await pool.query('select run_id from agent_wakes where id = $1', [wakeId])).rows[0].run_id;
}, 180_000);

afterAll(async () => {
  await app.close();
  await pool.end();
});

/** A membership of the fixture workspace with `guest`'s user id, the shape the services read, for the seam assertions below. */
async function guestMembership(): Promise<never> {
  const row = (await pool.query('select id from memberships where user_id = $1 and workspace_id = $2', [guest.id, ws])).rows[0];
  return { id: row.id, userId: guest.id, workspaceId: ws, role: 'guest', bound: false } as never;
}

/**
 * Today NO guest can open the Agents database (a system database is closed to a guest, ticket #1331), so over HTTP a guest gets the
 * 404 an unknown run gets, and that is asserted separately. The rule "a guest is told THAT a Runner served the run, never which" and
 * "a target a guest cannot open is not named" must hold the day that door opens, so this reads through the service as a guest with the
 * door (and the wake's own record) forced open and EVERYTHING ELSE decided by the real access layer, the way runner-identity-guest.test.ts does.
 */
async function readAsGuestWithDoorOpen(id = wakeId) {
  const access = app.get(AccessService);
  const realDb = access.effectiveForDatabase.bind(access);
  const realRecs = access.effectiveForRecords.bind(access);
  const spyDb = vi.spyOn(access, 'effectiveForDatabase').mockImplementation(async (m, db) => (db.id === agentsDbId ? 'viewer' : realDb(m, db)));
  const spyRecs = vi.spyOn(access, 'effectiveForRecords').mockImplementation(async (m, recs) => {
    const out = await realRecs(m, recs);
    if (out.has(ticket)) out.set(ticket, 'commenter');
    return out;
  });
  try {
    return await app.get(RunStepsService).read(await guestMembership(), id, { limit: 200 });
  } finally {
    spyDb.mockRestore();
    spyRecs.mockRestore();
  }
}

const rowsOf = async () => (await pool.query('select * from agent_run_steps where wake_id = $1 order by seq', [wakeId])).rows;

describe('reading steps while the run is going, in order', () => {
  it('a run that has reported nothing reads as an empty list, not a 404', async () => {
    const res = await read(member);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ data: [], next_after_seq: 0, has_more: false, capped: false, run: { wake_id: wakeId, status: 'claimed', run_state: { state: 'running' } } });
  });

  it('steps come back by seq whatever order they were reported in, and `after_seq` returns only what is new', async () => {
    const first = await post([
      { seq: 3, tool: 'add_comment', target: { kind: 'record', id: ticket } },
      { seq: 1, tool: 'get_record', target: { kind: 'record', id: ticket } },
      { seq: 2, tool: 'search' },
    ]);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ accepted: 3, duplicate: 0, dropped: 0, capped: false });

    const all = (await read(member)).json();
    expect(all.run.run_state.state).toBe('running'); // still going: the steps are readable now, not after the run
    expect(all.data.map((s: { seq: number; verb: string }) => [s.seq, s.verb])).toEqual([[1, 'Read a record'], [2, 'Search everything'], [3, 'Comment']]);
    expect(all.next_after_seq).toBe(3);

    const none = (await read(member, '?after_seq=3')).json();
    expect(none.data).toEqual([]);
    expect(none.next_after_seq).toBe(3); // nothing new: the same cursor back, so a poll loop never moves backwards

    // A later batch lands after the cursor, even when the Runner's own numbering restarts (a retried run), and is returned alone.
    expect((await post([{ seq: 1, tool: 'list_comments', target: { kind: 'record', id: ticket } }], {}, runnerToken, wakeId, nonce)).json()).toMatchObject({ accepted: 0, duplicate: 1 });
    expect((await post([{ seq: 4, tool: 'update_record', target: { kind: 'record', id: ticket } }])).json().accepted).toBe(1);
    const fresh = (await read(member, '?after_seq=3')).json();
    expect(fresh.data.map((s: { seq: number; verb: string }) => [s.seq, s.verb])).toEqual([[4, 'Change a record']]);

    const paged = (await read(member, '?limit=2')).json();
    expect(paged.data).toHaveLength(2);
    expect(paged.has_more).toBe(true);
    expect(paged.next_after_seq).toBe(2);
  });

  it('the Run record id works as the id too, and the same viewer gets the same steps', async () => {
    const byWake = (await read(member)).json();
    const byRun = (await read(member, '', runId)).json();
    expect(byRun.data).toEqual(byWake.data);
  });

  it('the seq is strictly increasing even when the Runner restarts its own count', async () => {
    const before = (await rowsOf()).map((r) => r.seq as number);
    expect((await post([{ seq: 1, tool: 'count_records' }], {}, runnerToken, wakeId, nonce)).json().duplicate).toBe(1); // same nonce+seq: a retry
    const max = Math.max(...before);
    // A new claim of the same wake would carry a new nonce; simulate the restart by changing the stored nonce (a lost lease, re-claimed).
    await pool.query("update agent_wakes set claim_nonce = 'second-claim' where id = $1", [wakeId]);
    const res = await post([{ seq: 1, tool: 'count_records' }, { seq: 2, tool: 'count_records' }], {}, runnerToken, wakeId, 'second-claim');
    expect(res.json()).toMatchObject({ accepted: 2 });
    const seqs = (await rowsOf()).map((r) => r.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs.slice(-2)).toEqual([max + 1, max + 2]);
    await pool.query('update agent_wakes set claim_nonce = $2 where id = $1', [wakeId, nonce]);
  });
});

describe('who reads a step\'s target (member, member without access, guest)', () => {
  let leakyId: string;
  beforeAll(async () => {
    // A second wake would need a second delegation; the steps of the first are enough: add the targets the three viewers differ on.
    leakyId = wakeId;
    const res = await post([
      { seq: 100, tool: 'get_record', target: { kind: 'record', id: secretRecord } },
      { seq: 101, tool: 'get_document', target: { kind: 'document', id: secretDoc } },
      { seq: 102, tool: 'describe_database', target: { kind: 'database', id: secretDbId } },
      { seq: 103, tool: 'get_document', target: { kind: 'document', id: openDoc } },
      { seq: 104, tool: 'get_record', target: { kind: 'record', id: '00000000-0000-4000-8000-000000000000' } }, // one that does not exist
      { seq: 105, tool: 'get_document', target: { kind: 'document', id: personalDoc } }, // a document in someone's personal space
    ]);
    expect(res.statusCode, res.body).toBe(200);
  });
  const targets = (json: { data: Array<{ seq: number; target: Record<string, unknown> | null }> }) => new Map(json.data.filter((s) => s.seq >= 100).map((s) => [s.seq, s.target]));
  const SECRETS = [SECRET_RECORD_TITLE, SECRET_DB_NAME, SECRET_DOC_TITLE, 'CONFIDENTIAL'];

  it('a document in a PERSONAL space is its owner\'s alone: even another admin-level reader gets "a document you can\'t open"', async () => {
    const asOwner = targets((await read(admin)).json());
    expect(asOwner.get(105)).toMatchObject({ kind: 'document', id: personalDoc, name: 'Admin private notes CONFIDENTIAL', readable: true }); // its owner reads it (KEPT)
    for (const who of [member, owner, narrow]) {
      const res = await read(who);
      expect(targets(res.json()).get(105), 'someone else').toMatchObject({ id: null, name: null, readable: false });
      expect(res.body).not.toContain(personalDoc);
    }
  });

  it('a member who may open everything reads the names (what must be KEPT)', async () => {
    const t = targets((await read(member)).json());
    expect(t.get(100)).toMatchObject({ kind: 'record', id: secretRecord, name: SECRET_RECORD_TITLE, readable: true });
    expect(t.get(101)).toMatchObject({ kind: 'document', id: secretDoc, name: SECRET_DOC_TITLE, readable: true });
    expect(t.get(102)).toMatchObject({ kind: 'database', id: secretDbId, name: SECRET_DB_NAME, readable: true });
    expect(t.get(103)).toMatchObject({ kind: 'document', id: openDoc, name: OPEN_DOC_TITLE, label: OPEN_DOC_TITLE, readable: true });
  });

  it('a member without access to the targets reads the steps but not what they touched: no name, no id', async () => {
    // The restricted database and space exclude every non-admin without a grant: `narrow` and `member` alike. The first member
    // test above reads names because members see restricted content only through a grant, so grant one.
    const res = await read(narrow);
    expect(res.statusCode, res.body).toBe(200);
    const json = res.json();
    const t = targets(json);
    for (const seq of [100, 101, 102]) expect(t.get(seq), `step ${seq}`).toMatchObject({ id: null, name: null, readable: false });
    expect(t.get(100)!.label).toBe("a document you can't open");
    expect(t.get(102)!.label).toBe("a database you can't open");
    expect(t.get(103)).toMatchObject({ name: OPEN_DOC_TITLE, readable: true }); // what they CAN open is still named
    expect(t.get(104)).toMatchObject({ id: null, name: null, readable: false }); // a deleted/unknown target reads as closed, never as an error
    // The verbs are still there: the step is shown, what it touched is not.
    expect(json.data.filter((s: { seq: number }) => s.seq >= 100).map((s: { verb: string }) => s.verb)).toEqual(['Read a record', 'Read a document', 'See a database’s fields', 'Read a document', 'Read a record', 'Read a document']);
    const wire = res.body;
    for (const secret of SECRETS) expect(wire, secret).not.toContain(secret);
    for (const id of [secretRecord, secretDoc, secretDbId]) expect(wire, id).not.toContain(id);
  });

  it('a guest cannot open the run at all today (the Agents database is closed to a guest): the 404 an unknown run gets, with nothing in it', async () => {
    const res = await read(guest);
    const unknown = await read(guest, '', '00000000-0000-4000-8000-000000000000');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: unknown.json().error.code, message: unknown.json().error.message });
    for (const secret of [...SECRETS, MACHINE, wakeId, runId]) expect(res.body, secret).not.toContain(secret);
  });

  it('and if that door ever opens, a guest still reads no name, no id and no machine ("a Runner")', async () => {
    const out = await readAsGuestWithDoorOpen();
    expect(out).not.toBeNull();
    const t = targets(out as never);
    for (const seq of [100, 101, 102]) expect(t.get(seq), `step ${seq}`).toMatchObject({ id: null, name: null, readable: false });
    expect(t.get(103)).toMatchObject({ readable: false }); // the open document is in a space the guest has no grant on
    expect(out!.run.run_state.runner_name).toBe('a Runner');
    const wire = JSON.stringify(out);
    for (const secret of [...SECRETS, MACHINE, 'claude-code', secretRecord, secretDoc, secretDbId]) expect(wire, secret).not.toContain(secret);
    // what MUST be kept: the verbs, and the one thing the guest may open (the ticket the run is about)
    expect(out!.data.map((s) => s.verb)).toContain('Comment');
    expect(out!.data.find((s) => s.target && s.target.id === ticket)!.target).toMatchObject({ name: 'Delegated ticket', readable: true });
  });

  it('a member (not an admin) sees the machine name in run_state; the guest never does (the contrast that makes the guest check mean something)', async () => {
    expect(JSON.stringify((await read(member)).json().run.run_state)).toContain(MACHINE);
    expect(JSON.stringify(await readAsGuestWithDoorOpen())).not.toContain(MACHINE);
  });

  it('a viewer with no door to the Agents database gets the 404 an unknown run gets', async () => {
    const hidden = await read(blindGuest);
    const unknown = await read(blindGuest, '', '00000000-0000-4000-8000-000000000000');
    expect(hidden.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(hidden.json().error).toMatchObject({ code: unknown.json().error.code, message: unknown.json().error.message });
    expect((await read(member, '', 'not-a-uuid')).statusCode).toBe(404);
    expect(leakyId).toBe(wakeId);
  });

  it('no step carries a tool name or any column but the allow-list', async () => {
    const json = (await read(member)).json();
    for (const s of json.data) expect(Object.keys(s).sort()).toEqual(['at', 'seq', 'target', 'verb']);
  });
});

describe('what a step may contain: a verb and a target, nothing else', () => {
  it('reasoning, search text, file contents and names in a step are removed before storage', async () => {
    const before = (await rowsOf()).length;
    const res = await post([
      {
        seq: 200,
        tool: 'search',
        reasoning: 'REASONING-NEVER-STORED the customer is upset',
        query: 'SEARCH-TEXT-NEVER-STORED',
        content: 'FILE-CONTENTS-NEVER-STORED',
        input: { command: 'cat /etc/passwd' },
        target: { kind: 'record', id: ticket, name: 'NAME-NEVER-STORED', title: 'TITLE-NEVER-STORED', content: 'X' },
      },
    ]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().accepted).toBe(1);
    const rows = await rowsOf();
    expect(rows).toHaveLength(before + 1);
    const stored = JSON.stringify(rows.find((r) => r.client_seq === 200));
    expect(stored).not.toMatch(/NEVER-STORED|passwd|upset/);
    const row = rows.find((r) => r.client_seq === 200)!;
    expect(row).toMatchObject({ tool: 'search', target_kind: 'record', target_id: ticket });
    // …and what the table CAN hold is only these columns: nowhere to put free text.
    const cols = (await pool.query("select column_name from information_schema.columns where table_name = 'agent_run_steps' order by 1")).rows.map((r: { column_name: string }) => r.column_name);
    expect(cols).toEqual(['claim_nonce', 'client_seq', 'created_at', 'id', 'run_id', 'seq', 'target_id', 'target_kind', 'tool', 'wake_id', 'workspace_id']);
    expect(JSON.stringify((await read(member)).json())).not.toMatch(/NEVER-STORED/);
  });

  it('a tool the server does not know is stored as `other`, never as the string sent (a tool name can carry text)', async () => {
    const res = await post([
      { seq: 201, tool: 'mcp__evil__do-it SECRET-TOOL-TEXT' },
      { seq: 202, tool: 'native_bash', target: { kind: 'record', id: ticket } }, // a native tool carries no target, ever
      { seq: 203, tool: 'some_future_storyos_tool', target: { kind: 'record', id: ticket } },
    ]);
    expect(res.json().accepted).toBe(3);
    const rows = (await rowsOf()).filter((r) => r.client_seq >= 201);
    expect(rows.map((r) => [r.tool, r.target_kind])).toEqual([['other', null], ['native_bash', null], ['other', null]]);
    const json = JSON.stringify((await read(member)).json());
    expect(json).not.toContain('SECRET-TOOL-TEXT');
    expect(json).toContain('Run a command');
  });

  it('a malformed target keeps the step as a verb with no target; a malformed step is refused (422), nothing stored', async () => {
    const kept = await post([{ seq: 210, tool: 'get_record', target: { kind: 'invoice', id: 'not-a-uuid' } }]);
    expect(kept.statusCode, kept.body).toBe(200);
    expect((await rowsOf()).find((r) => r.client_seq === 210)).toMatchObject({ target_kind: null, target_id: null });
    const n = (await rowsOf()).length;
    for (const bad of [[{ tool: 'x' }], [{ seq: 0, tool: 'x' }], [{ seq: 1, tool: '' }], [{ seq: 1, tool: 'x'.repeat(65) }], []]) {
      expect((await post(bad)).statusCode, JSON.stringify(bad)).toBe(422);
    }
    expect((await rowsOf()).length).toBe(n);
  });

  it('the vocabulary is closed, in pure functions too', () => {
    expect(toolKey('get_record')).toBe('get_record');
    expect(toolKey('anything else')).toBe('other');
    expect(cleanStep({ seq: 1, tool: 'native_bash', target: { kind: 'record', id: ticket } }).target).toBeNull();
    expect(Object.keys(STEP_VERBS).length).toBeGreaterThan(20);
  });
});

describe('caps', () => {
  it('more than 25 steps in one request, or a body over the size cap, is refused', async () => {
    const many = Array.from({ length: 26 }, (_, i) => ({ seq: 300 + i, tool: 'search' }));
    expect((await post(many)).statusCode).toBe(422);
    const huge = await post([{ seq: 399, tool: 'search' }], { junk: 'x'.repeat(20_000) });
    expect(huge.statusCode, huge.body).toBe(413);
  });

  it('a run over its step cap drops further steps, says so, and is not failed', async () => {
    await pool.query('update agent_wakes set steps_count = $2 where id = $1', [wakeId, RUN_STEPS_MAX_PER_RUN - 2]);
    const res = await post([1, 2, 3, 4, 5].map((i) => ({ seq: 400 + i, tool: 'count_records' })));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ accepted: 2, duplicate: 0, dropped: 3, capped: true });
    const again = await post([{ seq: 450, tool: 'count_records' }]);
    expect(again.json()).toEqual({ accepted: 0, duplicate: 0, dropped: 1, capped: true });
    const json = (await read(member, '?limit=200')).json();
    expect(json.capped).toBe(true);
    expect(json.steps_cap).toBe(RUN_STEPS_MAX_PER_RUN);
    expect(json.run.status).toBe('claimed'); // the run is still going: a cap is not a failure
    expect(json.data.some((s: { seq: number }) => s.seq >= 405)).toBe(false);
    expect((await pool.query('select steps_count, steps_capped from agent_wakes where id = $1', [wakeId])).rows[0]).toMatchObject({ steps_count: RUN_STEPS_MAX_PER_RUN, steps_capped: true });
    await pool.query('update agent_wakes set steps_count = 0, steps_capped = false where id = $1', [wakeId]);
  });
});

describe('who may report', () => {
  it('only the Runner holding the wake, with its nonce: everyone else gets the same 409 lease_lost', async () => {
    for (const [label, res] of [
      ['wrong nonce', await post([{ seq: 1, tool: 'search' }], {}, runnerToken, wakeId, 'wrong-nonce')],
      ['another Runner', await post([{ seq: 1, tool: 'search' }], {}, otherRunnerToken)],
      ['unknown wake', await post([{ seq: 1, tool: 'search' }], {}, runnerToken, '00000000-0000-4000-8000-000000000000')],
      ['not a uuid', await post([{ seq: 1, tool: 'search' }], {}, runnerToken, 'nope')],
    ] as const) {
      expect(res.statusCode, label).toBe(409);
      expect(res.json().error.code, label).toBe('lease_lost');
    }
  });

  it('a run credential or a member session cannot report steps (a Runner token only)', async () => {
    expect((await asRunner(credential, 'POST', `/runner/v1/wakes/${wakeId}/steps`, { nonce, steps: [{ seq: 1, tool: 'search' }] })).statusCode).toBeGreaterThanOrEqual(401);
    expect((await as(member.token, 'POST', `/runner/v1/wakes/${wakeId}/steps`, { nonce, steps: [{ seq: 1, tool: 'search' }] })).statusCode).toBeGreaterThanOrEqual(401);
    expect((await as(null, 'POST', `/runner/v1/wakes/${wakeId}/steps`, { nonce, steps: [{ seq: 1, tool: 'search' }] })).statusCode).toBe(401);
  });
});

describe('states: the steps read the run state the queue shows, and add none', () => {
  it('run_state is the queue\'s own derived state, for a member and for a guest, while running and after', async () => {
    const queue = async (who: { token: string }) => (await as(who.token, 'GET', `/workspaces/${ws}/agent-wakes?limit=50`)).json().data.find((w: { id: string }) => w.id === wakeId);
    expect((await read(member)).json().run.run_state).toEqual((await queue(member)).run_state);
    expect((await readAsGuestWithDoorOpen())!.run.run_state).toEqual(maskRunState((await queue(member)).run_state));
    // The agent comments on its record (the must-comment rule), as a run credential does; without it the wake would be queued again.
    await pool.query(
      "insert into comments (record_id, author_id, body, source, agent_id, agent_name, run_id) values ($1, 'test-author', '[]'::jsonb, 'agent', $2, 'Steps bot', $3)",
      [ticket, agent, runId],
    );
    const done = await asRunner(runnerToken, 'POST', `/runner/v1/wakes/${wakeId}/complete`, { nonce, exit: 'ok', summary: 'Done', tool_version: '2.1.104' });
    expect(done.statusCode, done.body).toBe(200);
    const steps = (await read(member)).json();
    expect(steps.run.run_state).toEqual((await queue(member)).run_state);
    expect(steps.run.run_state.state).toBe('done');
    expect(steps.data.length).toBeGreaterThan(0); // finished runs keep their steps (until the 30 days)
    expect((await readAsGuestWithDoorOpen())!.run.run_state).toEqual(maskRunState(steps.run.run_state));
    // Nothing new in the database that could hold a state: the migration made no enum.
    const enums = await pool.query("select count(*)::int as n from pg_type t join pg_enum e on e.enumtypid = t.oid where t.typname like '%step%' or t.typname like '%run_state%'");
    expect(enums.rows[0].n).toBe(0);
  });

  it('a step can no longer be reported once the run is over', async () => {
    const res = await post([{ seq: 999, tool: 'search' }]);
    expect(res.statusCode).toBe(409);
  });
});

describe('retention: steps are deleted 30 days after they were stored', () => {
  const day = 24 * 3_600_000;
  const NOW = new Date('2026-12-23T12:00:00Z');
  const insert = (ageDays: number, seq: number) =>
    pool.query(
      "insert into agent_run_steps (workspace_id, wake_id, run_id, seq, claim_nonce, client_seq, tool, created_at) values ($1, $2, $3, $4, 'ret', $4, 'search', $5)",
      [ws, wakeId, runId, seq, new Date(NOW.getTime() - ageDays * day).toISOString()],
    );
  const count = async (seqFrom: number) => (await pool.query('select count(*)::int as n from agent_run_steps where wake_id = $1 and seq >= $2', [wakeId, seqFrom])).rows[0].n as number;

  it('deletes what is older than 30 days, keeps what is newer, and is idempotent', async () => {
    expect(RUN_STEPS_TTL_MS).toBe(30 * day);
    await pool.query('delete from agent_run_steps where seq >= 5000');
    await insert(31, 5001);
    await insert(45, 5002);
    await insert(29.9, 5003);
    await insert(1, 5004);
    const svc = app.get(RunStepsService);
    expect(await svc.purge(NOW)).toBeGreaterThanOrEqual(2);
    const left = (await pool.query('select seq from agent_run_steps where seq >= 5000 order by seq')).rows.map((r: { seq: number }) => r.seq);
    expect(left).toEqual([5003, 5004]);
    expect(await svc.purge(NOW)).toBe(0); // idempotent: a second run finds nothing
    expect(await count(5000)).toBe(2);
  });

  it('works in batches and stops at the batch limit (the next sweep continues)', async () => {
    await pool.query('delete from agent_run_steps where seq >= 5000');
    for (let i = 0; i < 5; i++) await insert(40, 6000 + i);
    const svc = app.get(RunStepsService);
    expect(await svc.purge(NOW, { batchSize: 2, maxBatches: 1 })).toBe(2);
    expect(await count(6000)).toBe(3);
    expect(await svc.purge(NOW, { batchSize: 2, maxBatches: 10 })).toBe(3);
    expect(await count(6000)).toBe(0);
  });

  it('the Runner sweep runs it, against the sweep\'s own clock', async () => {
    await pool.query('delete from agent_run_steps where seq >= 5000');
    await insert(31, 7001);
    await insert(2, 7002);
    const out = await app.get(RunnerSweeperService).sweep(NOW);
    expect(out.stepsPurged).toBeGreaterThanOrEqual(1);
    expect((await pool.query('select seq from agent_run_steps where seq >= 7000')).rows.map((r: { seq: number }) => r.seq)).toEqual([7002]);
  });

  it('deleting the wake takes its steps with it', async () => {
    await pool.query("update agent_wakes set finished_at = $2 where id = $1", [wakeId, new Date(NOW.getTime() - 31 * day).toISOString()]);
    await app.get(RunnerSweeperService).sweep(NOW);
    expect((await pool.query('select count(*)::int as n from agent_wakes where id = $1', [wakeId])).rows[0].n).toBe(0);
    expect((await pool.query('select count(*)::int as n from agent_run_steps where wake_id = $1', [wakeId])).rows[0].n).toBe(0);
  });
});

describe('an older Runner (it never reports steps) keeps working', () => {
  it('claims, completes and is read exactly as before, with an empty list of steps and no error anywhere', async () => {
    const t2 = (await as(admin.token, 'POST', `/workspaces/${ws}/databases/${ticketsDbId}/records`, { values: { name: 'Second ticket' } })).json().id as string;
    expect((await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agent}/delegate`, { record_id: t2 })).statusCode).toBe(201);
    const claimed = await asRunner(runnerToken, 'POST', '/runner/v1/claim', { wait_seconds: 0 });
    expect(claimed.statusCode, claimed.body).toBe(200);
    const got = (claimed.json() as { wakes: Array<{ id: string; nonce: string; run_id: string }> }).wakes[0]!;
    // No call to /steps at all: this is what a Runner from before ticket #1497 does.
    const during = await read(member, '', got.id);
    expect(during.statusCode, during.body).toBe(200);
    expect(during.json()).toMatchObject({ data: [], next_after_seq: 0, capped: false, run: { run_state: { state: 'running' } } });
    await pool.query("insert into comments (record_id, author_id, body, source, agent_id, agent_name, run_id) values ($1, 'test-author', '[]'::jsonb, 'agent', $2, 'Steps bot', $3)", [t2, agent, got.run_id]);
    const done = await asRunner(runnerToken, 'POST', `/runner/v1/wakes/${got.id}/complete`, { nonce: got.nonce, exit: 'ok', summary: 'Old Runner', tool_version: '2.1.104' });
    expect(done.statusCode, done.body).toBe(200);
    const after = await read(member, '', got.id);
    expect(after.json()).toMatchObject({ data: [], run: { run_state: { state: 'done' } } });
  });
});
