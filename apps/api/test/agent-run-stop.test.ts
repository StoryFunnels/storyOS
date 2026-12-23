import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call, grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { buildRunCredentialWorld } from './helpers/run-credential-fixture';
import { AgentWakesService } from '../src/runners/agent-wakes.service';
import { mayStopRun } from '../src/runners/run-stop';
import { DB } from '../src/db/db.module';

/**
 * ticket #1498 - stopping an agent run. Real fixtures for every kind of person the rule names: an admin, the agent's MANAGER (a member
 * with only a VIEWER grant on the restricted database, so "manager" is proven independent of "can edit"), an EDITOR, a VIEWER, a member
 * with no grant at all, and guests (one who can edit the record, one who sees only the Runs). The runs are real: delegated over HTTP, claimed
 * by a real paired Runner, and the Runner's side (heartbeat, complete) is the real route.
 */
let app: NestFastifyApplication;
let wakes: AgentWakesService;
let ws: string;
let agentsDbId: string;
let runsDbId: string;
let openDbId: string; // everyone in the workspace can edit here
let lockedDbId: string; // restricted: only the grants below reach it
let admin: { token: string; email: string };
let manager: Person; // owns the agent and the Runner; viewer grant on the locked database
let editor: Person; // editor grant on the locked database
let viewer: Person; // viewer grant
let outsider: Person; // a member with NO grant on the locked database
let guestEditor: Person; // guest holding a CONTRIBUTOR grant on the locked database (can edit the record, is a guest)
let guestRuns: Person; // guest who can read the Runs database only
let agentId: string;
let runner: { token: string; id: string };
let runStatusIds: Record<string, string> = {};
const { pool } = connectTestDb();

const TOOLS = [{ id: 'claude-code', name: 'Claude Code', installed: true, version: '2.1.104', logged_in: true }];
const as = (token: string | null, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const asRunner = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
const stop = (who: { token: string }, run: string) => as(who.token, 'POST', `/workspaces/${ws}/agent-runs/${run}/stop`);
const runRecord = async (id: string) => (await as(admin.token, 'GET', `/workspaces/${ws}/databases/${runsDbId}/records/${id}`)).json() as { number: number; values: Record<string, unknown> };
const runStatus = async (id: string) => {
  const status = (await runRecord(id)).values.status;
  return Object.entries(runStatusIds).find(([, v]) => v === status)?.[0];
};
const wakeOf = async (runId: string) => (await pool.query('select * from agent_wakes where run_id = $1', [runId])).rows[0] as { id: string; status: string };
const claim = () => asRunner(runner.token, 'POST', '/runner/v1/claim', { wait_seconds: 0 });
const eventsOf = async (type: string, runId: string) => (await pool.query("select * from activity_events where type = $1 and payload->'run'->>'id' = $2", [type, runId])).rows;

async function mkRecord(db: string, name: string): Promise<string> {
  const res = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${db}/records`, { values: { name } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}
/** A real, queued run about a fresh record (a fresh record each time: a repeat delegation would coalesce into the same wake). */
async function mkRun(db: string, name = 'Ticket'): Promise<{ runId: string; recordId: string }> {
  const recordId = await mkRecord(db, `${name} ${Math.random().toString(36).slice(2, 8)}`);
  const res = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agentId}/delegate`, { record_id: recordId });
  expect(res.statusCode, res.body).toBe(201);
  return { runId: res.json().id as string, recordId };
}
async function mkRecordlessRun(): Promise<string> {
  await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where agent_id = $1 and record_id is null and status in ('queued','claimed')", [agentId]);
  const res = await as(admin.token, 'POST', `/workspaces/${ws}/agents/${agentId}/run`);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}
/** Settle whatever the Runner holds so a test starts from a clean queue. */
async function drain() {
  await pool.query("update agent_wakes set status = 'canceled', finished_at = now() where agent_id = $1 and status in ('queued','claimed')", [agentId]);
}

beforeAll(async () => {
  app = await createTestApp();
  wakes = app.get(AgentWakesService);
  admin = await signUpUser(app, 'StopAdmin');
  ws = (await as(admin.token, 'POST', '/workspaces', { name: 'Stop WS' })).json().id;
  const ensured = (await as(admin.token, 'POST', `/workspaces/${ws}/agents/ensure`)).json();
  agentsDbId = ensured.agentsDb.id;
  runsDbId = ensured.runsDb.id;
  const opts = async (db: string, field: string) =>
    Object.fromEntries((await pool.query('select o.label, o.id from select_options o join fields f on f.id = o.field_id where f.database_id = $1 and f.api_name = $2', [db, field])).rows.map((r: { label: string; id: string }) => [r.label, r.id])) as Record<string, string>;
  runStatusIds = await opts(runsDbId, 'status');
  const aiMode = await opts(agentsDbId, 'ai_mode');
  const spaceId = (await as(admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  openDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name: 'Open tickets' })).json().id;
  lockedDbId = (await as(admin.token, 'POST', `/workspaces/${ws}/databases`, { space_id: spaceId, name: 'Locked tickets' })).json().id;
  await setRestricted(app, admin.token, ws, 'database', lockedDbId);

  manager = await joinAs(app, admin.token, ws, 'StopManager', 'member');
  editor = await joinAs(app, admin.token, ws, 'StopEditor', 'member');
  viewer = await joinAs(app, admin.token, ws, 'StopViewer', 'member');
  outsider = await joinAs(app, admin.token, ws, 'StopOutsider', 'member');
  guestEditor = await joinAs(app, admin.token, ws, 'StopGuestEditor', 'guest', [{ database_id: lockedDbId, role: 'contributor' }]);
  guestRuns = await joinAs(app, admin.token, ws, 'StopGuestRuns', 'guest', [{ database_id: runsDbId, role: 'viewer' }, { database_id: agentsDbId, role: 'viewer' }]);
  await grant(app, admin.token, ws, manager.id, { database_id: lockedDbId }, 'viewer');
  await grant(app, admin.token, ws, editor.id, { database_id: lockedDbId }, 'editor');
  await grant(app, admin.token, ws, viewer.id, { database_id: lockedDbId }, 'viewer');

  const agent = await as(manager.token, 'POST', `/workspaces/${ws}/databases/${agentsDbId}/records`, { values: { name: 'Stop bot', enabled: true, ai_mode: aiMode['Your own AI'] } });
  expect(agent.statusCode, agent.body).toBe(201);
  agentId = agent.json().id;
  const code = (await as(manager.token, 'POST', `/workspaces/${ws}/runners/pairing-codes`)).json() as { code: string };
  const paired = await asRunner('x', 'POST', '/runner/v1/pair', { code: code.code, machine_name: "Manager's MacBook", tools: TOOLS, runner_version: '0.1.0', protocol_version: 1 });
  expect(paired.statusCode, paired.body).toBe(201);
  const { token, runner: r } = paired.json() as { token: string; runner: { id: string } };
  expect((await as(manager.token, 'POST', `/workspaces/${ws}/runners/${r.id}/activate`, { tool: 'claude-code' })).statusCode).toBe(200);
  expect((await as(manager.token, 'PUT', `/workspaces/${ws}/runner-assignments/${agentId}`, { runner_id: r.id })).statusCode).toBe(200);
  runner = { token, id: r.id };
}, 240_000);

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('who may stop: record editors, the manager, admins; never a guest', () => {
  it('a run on a record in a LOCKED database: admin, editor and the manager stop it; a viewer is told no; a guest, or someone who cannot see the record, is told it does not exist', async () => {
    const expected: Array<[string, { token: string }, number]> = [
      ['admin', admin, 200],
      ['editor', editor, 200],
      ['manager (viewer grant: manager is not "can edit")', manager, 200],
      ['viewer', viewer, 403],
      // A system database (Agents, Runs) is closed to a guest (ticket #1331): a guest never sees a run, so for them it does not exist.
      ['guest who can edit the record', guestEditor, 404],
      ['member with no grant', outsider, 404],
      ['guest holding a grant on the Runs database', guestRuns, 404],
    ];
    for (const [label, who, status] of expected) {
      await drain();
      const { runId } = await mkRun(lockedDbId);
      const res = await stop(who, runId);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(status);
      // A refusal changes nothing: the run is still Queued and its wake is still waiting.
      if (status !== 200) {
        expect(await runStatus(runId), label).toBe('Queued');
        expect((await wakeOf(runId)).status, label).toBe('queued');
      } else {
        expect(await runStatus(runId), label).toBe('Canceled');
      }
    }
  });

  it('a run on a record in an OPEN database: any member who can edit it may stop it, a guest may not', async () => {
    await drain();
    const a = await mkRun(openDbId);
    expect((await stop(outsider, a.runId)).statusCode).toBe(200);
    await drain();
    const b = await mkRun(openDbId);
    expect((await stop(viewer, b.runId)).statusCode).toBe(200); // on an open database a member holds creator rights
    // A guest with no grant on the open database does not see the record: 404, the same as an unknown run.
    await drain();
    const c = await mkRun(openDbId);
    expect((await stop(guestEditor, c.runId)).statusCode).toBe(404);
  });

  it('a run on NO record: the manager and admins only; another member is told no, a guest is told it does not exist', async () => {
    const asks: Array<[string, { token: string }, number]> = [
      ['editor', editor, 403],
      ['outsider', outsider, 403],
      ['guest holding a grant on the Runs database', guestRuns, 404],
      ['guest who cannot', guestEditor, 404],
      ['manager', manager, 200],
    ];
    for (const [label, who, status] of asks) {
      const runId = await mkRecordlessRun();
      const res = await stop(who, runId);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(status);
    }
    const runId = await mkRecordlessRun();
    expect((await stop(admin, runId)).statusCode).toBe(200);
  });

  it('the rule itself, as a table: a guest never, an admin always, the manager always, else only a contributor or above on the record', () => {
    const base = { userId: 'u', agentManagerId: 'm' };
    expect(mayStopRun({ ...base, role: 'guest', recordRole: 'admin' })).toBe(false);
    expect(mayStopRun({ ...base, role: 'guest', agentManagerId: 'u', recordRole: 'editor' })).toBe(false);
    expect(mayStopRun({ ...base, role: 'admin', recordRole: null })).toBe(true);
    expect(mayStopRun({ ...base, role: 'member', agentManagerId: 'u', recordRole: null })).toBe(true);
    expect(mayStopRun({ ...base, role: 'member', recordRole: 'viewer' })).toBe(false);
    expect(mayStopRun({ ...base, role: 'member', recordRole: 'commenter' })).toBe(false);
    expect(mayStopRun({ ...base, role: 'member', recordRole: 'contributor' })).toBe(true);
    expect(mayStopRun({ ...base, role: 'member', recordRole: 'editor' })).toBe(true);
    expect(mayStopRun({ ...base, role: 'member', recordRole: undefined })).toBe(false); // no record: not the manager, not an admin
    expect(mayStopRun({ ...base, role: 'member', agentManagerId: null, recordRole: undefined })).toBe(false);
  });
});

describe('a person who cannot see the run is told exactly what an unknown run is told', () => {
  it('same status, same body, byte for byte (the request id is the only thing allowed to differ)', async () => {
    await drain();
    const { runId } = await mkRun(lockedDbId);
    const norm = (body: string) => body.replace(/"request_id":"[^"]*"/g, '"request_id":"REQ"');
    const unknownUuid = await stop(outsider, '00000000-0000-4000-8000-000000000000');
    const unknownNumber = await stop(outsider, '987654');
    const garbage = await stop(outsider, 'not-a-run');
    const hidden = await stop(outsider, runId);
    const hiddenByNumber = await stop(outsider, String((await runRecord(runId)).number));
    const hiddenToGuest = await stop(guestEditor, '00000000-0000-4000-8000-000000000000');
    for (const res of [unknownUuid, unknownNumber, garbage, hidden, hiddenByNumber, hiddenToGuest]) expect(res.statusCode, res.body).toBe(404);
    const bodies = [unknownUuid, unknownNumber, garbage, hidden, hiddenByNumber].map((r) => norm(r.body));
    expect(new Set(bodies).size, bodies.join('\n')).toBe(1);
    expect(JSON.parse(bodies[0]!).error.message).toBe('Run not found');
    // And it really was hidden, not stopped: the run is untouched.
    expect(await runStatus(runId)).toBe('Queued');
  });
});

describe('what stopping does', () => {
  it('a run no Runner has started is CANCELLED: its wake cannot be claimed, the Run names who stopped it and when, and the record\'s Activity says so', async () => {
    await drain();
    const { runId, recordId } = await mkRun(openDbId, 'Queued one');
    const res = await stop(editor, runId);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ changed: true, action: 'canceled', state: 'canceled', run_id: runId, stopped_by: { id: editor.id, name: expect.any(String) } });
    expect(new Date(body.stopped_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(body.message).toContain('before it started');
    expect(await runStatus(runId)).toBe('Canceled');
    expect((await wakeOf(runId)).status).toBe('canceled');
    expect((await claim()).statusCode).toBe(204); // nothing left for a Runner to pick up
    const run = await runRecord(runId);
    expect(run.values.stopped_by).toBe(editor.id);
    expect(new Date(run.values.stopped_at as string).getTime()).toBeCloseTo(new Date(body.stopped_at).getTime(), -3);
    expect(run.values.finished_at).toBeTruthy();
    expect(JSON.stringify(run.values.steps)).toContain('stopped this run before a Runner picked it up');
    // Who and when, in the record's Activity: the actor is the person, not an agent.
    const feed = (await as(admin.token, 'GET', `/workspaces/${ws}/databases/${openDbId}/records/${recordId}/activity`)).json().data as Array<{ type: string; actor: { id: string } | null; source: string | null; created_at: string; payload: { run: { id: string } } }>;
    const ev = feed.find((e) => e.type === 'agent_run.stopped');
    expect(ev, JSON.stringify(feed.map((e) => e.type))).toBeTruthy();
    expect(ev!.actor?.id).toBe(editor.id);
    expect(ev!.source).toBe('human');
    expect(ev!.payload.run.id).toBe(runId);
    expect(new Date(ev!.created_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('a run a Runner is working on is STOPPING: the Runner\'s next heartbeat is 409 lease_lost, its completion is told the wake is canceled, and the run ends Canceled', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'Running one');
    const got = (await claim()).json().wakes[0] as { id: string; nonce: string };
    expect((await asRunner(runner.token, 'POST', `/runner/v1/wakes/${got.id}/heartbeat`, { nonce: got.nonce })).statusCode).toBe(200);
    const res = await stop(editor, runId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ changed: true, action: 'stopping', state: 'canceled' });
    expect(res.json().message).toContain('about 30 seconds');
    const beat = await asRunner(runner.token, 'POST', `/runner/v1/wakes/${got.id}/heartbeat`, { nonce: got.nonce });
    expect(beat.statusCode).toBe(409);
    expect(beat.json().error.code).toBe('lease_lost');
    // The Runner's own completion of a wake that was stopped is the idempotent "repeated" answer (the same one a kill-switch cancel
    // gives): it is told the wake is canceled, and it writes NOTHING to the Run.
    const done = await asRunner(runner.token, 'POST', `/runner/v1/wakes/${got.id}/complete`, { nonce: got.nonce, exit: 'ok' });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ status: 'canceled', repeated: true });
    expect(await runStatus(runId)).toBe('Canceled'); // the late completion did not overwrite it
    expect(JSON.stringify((await runRecord(runId)).values.steps)).toContain('stopped this run while it was running');
  });

  it('a run that has already FINISHED is left alone and the answer says so: 200, changed false, the state it is in', async () => {
    await drain();
    const { runId, recordId } = await mkRun(openDbId, 'Finished one');
    const got = (await claim()).json().wakes[0] as { id: string; nonce: string };
    await pool.query("insert into comments (record_id, author_id, body, source, agent_id, run_id) values ($1, 'test-author', '[]'::jsonb, 'agent', $2, $3)", [recordId, agentId, runId]);
    const done = await asRunner(runner.token, 'POST', `/runner/v1/wakes/${got.id}/complete`, { nonce: got.nonce, exit: 'ok' });
    expect(done.statusCode, done.body).toBe(200);
    expect(await runStatus(runId)).toBe('Succeeded');
    const res = await stop(editor, runId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ changed: false, action: null, state: 'done', stopped_by: null, stopped_at: null });
    expect(res.json().message).toContain('already finished');
    expect(await runStatus(runId)).toBe('Succeeded'); // untouched
    expect(await eventsOf('agent_run.stopped', runId)).toHaveLength(0); // and nothing is written to Activity
    expect((await runRecord(runId)).values.stopped_by ?? null).toBeNull();
  });

  it('a run with NO wake (one that ran inside StoryOS) can be stopped while it is open, and is left alone once it is over', async () => {
    const mk = async (status: string) => {
      const res = await as(admin.token, 'POST', `/workspaces/${ws}/databases/${runsDbId}/records`, { values: { name: `Wake-less ${status}`, status: runStatusIds[status], agent: [agentId] } });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().id as string;
    };
    const open = await mk('Running');
    const stopped = await stop(manager, open);
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(stopped.json()).toMatchObject({ changed: true, action: 'stopping', state: 'canceled', stopped_by: { id: manager.id } });
    expect(await runStatus(open)).toBe('Canceled');
    for (const over of ['Succeeded', 'Failed']) {
      const id = await mk(over);
      const res = await stop(manager, id);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ changed: false, action: null, state: over === 'Succeeded' ? 'done' : 'failed' });
      expect(await runStatus(id)).toBe(over); // not rewritten to Canceled
      expect(await eventsOf('agent_run.stopped', id)).toHaveLength(0);
    }
  });

  it('stopping twice is safe: the second answer is 200 changed false, names the FIRST person, and Activity holds one stop', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'Twice');
    const first = await stop(editor, runId);
    expect(first.json().changed).toBe(true);
    const second = await stop(admin, runId);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toMatchObject({ changed: false, action: null, state: 'canceled', stopped_by: { id: editor.id } });
    expect(second.json().message).toContain('already stopped');
    expect(second.json().stopped_at).toBe(first.json().stopped_at);
    expect(await eventsOf('agent_run.stopped', runId)).toHaveLength(1);
    // Two presses at the same moment: exactly one of them acts.
    await drain();
    const race = await mkRun(openDbId, 'Simultaneous');
    const both = await Promise.all([stop(editor, race.runId), stop(admin, race.runId), stop(manager, race.runId)]);
    expect(both.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(both.filter((r) => r.json().changed === true)).toHaveLength(1);
    expect(await eventsOf('agent_run.stopped', race.runId)).toHaveLength(1);
  });

  it('a Run record that predates the Stopped by / Stopped at fields gets them back-filled by the stop', async () => {
    await pool.query("delete from fields where database_id = $1 and api_name in ('stopped_by','stopped_at')", [runsDbId]);
    await drain();
    const { runId } = await mkRun(openDbId, 'Old workspace');
    const res = await stop(editor, runId);
    expect(res.statusCode, res.body).toBe(200);
    expect((await runRecord(runId)).values.stopped_by).toBe(editor.id);
    const rows = (await pool.query("select api_name, type from fields where database_id = $1 and api_name in ('stopped_by','stopped_at') order by api_name", [runsDbId])).rows;
    expect(rows).toEqual([{ api_name: 'stopped_at', type: 'date' }, { api_name: 'stopped_by', type: 'user' }]);
  });

  it('nobody can WRITE the stop fields onto a run: a person\'s name cannot be typed onto a run they did not stop', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'Forged');
    for (const values of [{ stopped_by: editor.id }, { stopped_at: new Date().toISOString() }]) {
      const res = await as(admin.token, 'PATCH', `/workspaces/${ws}/databases/${runsDbId}/records/${runId}`, { values });
      expect([403, 422], res.body).toContain(res.statusCode);
    }
    expect((await runRecord(runId)).values.stopped_by ?? null).toBeNull();
  });
});

describe('the race with the Runner\'s own completion: exactly one wins', () => {
  it('the wake was finished a moment before (its Run record not yet written): the stop says done, changes nothing, and does not overwrite the Run', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'Lost the race');
    const got = (await claim()).json().wakes[0] as { id: string };
    // The completion's compare-and-set has landed (wake `done`) but the hook that writes the Run has not run yet.
    await pool.query("update agent_wakes set status = 'done', finished_at = now() where id = $1", [got.id]);
    expect(await runStatus(runId)).toBe('Running');
    const res = await stop(editor, runId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ changed: false, action: null, state: 'done' });
    expect(await runStatus(runId)).toBe('Running'); // the stop did not write Canceled over a run that finished
    expect(await eventsOf('agent_run.stopped', runId)).toHaveLength(0);
  });

  it('the compare-and-set itself: only a queued or claimed wake can be stopped, and only once', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'CAS');
    expect(await wakes.stopForRun(ws, runId)).toMatchObject({ was: 'queued' });
    expect(await wakes.stopForRun(ws, runId)).toBeNull();
    const second = await mkRun(openDbId, 'CAS claimed');
    await claim();
    expect(await wakes.stopForRun(ws, second.runId)).toMatchObject({ was: 'claimed' });
    const third = await mkRun(openDbId, 'CAS done');
    await claim();
    await pool.query("update agent_wakes set status = 'done' where run_id = $1", [third.runId]);
    expect(await wakes.stopForRun(ws, third.runId)).toBeNull();
    expect((await wakeOf(third.runId)).status).toBe('done'); // not flipped back to canceled
  });

  it('a stop and a completion at the same instant: whichever lands first wins, never both', async () => {
    for (let i = 0; i < 12; i++) {
      await drain();
      const { runId, recordId } = await mkRun(openDbId, `Photo finish ${i}`);
      const got = (await claim()).json().wakes[0] as { id: string; nonce: string };
      await pool.query("insert into comments (record_id, author_id, body, source, agent_id, run_id) values ($1, 'test-author', '[]'::jsonb, 'agent', $2, $3)", [recordId, agentId, runId]);
      const [stopped, completed] = await Promise.all([stop(editor, runId), asRunner(runner.token, 'POST', `/runner/v1/wakes/${got.id}/complete`, { nonce: got.nonce, exit: 'ok' })]);
      expect(stopped.statusCode, stopped.body).toBe(200);
      const status = await runStatus(runId);
      if (stopped.json().changed) {
        // The stop won: the Runner's completion changed nothing and is told the wake is canceled.
        expect(completed.statusCode, completed.body).toBe(200);
        expect(completed.json()).toMatchObject({ status: 'canceled', repeated: true });
        expect(status).toBe('Canceled');
        expect((await wakeOf(runId)).status).toBe('canceled');
      } else {
        expect(completed.statusCode, `the Runner won, the stop must change nothing: ${completed.body}`).toBe(200);
        expect(stopped.json().state).toBe('done');
        expect(status).toBe('Succeeded');
        expect(await eventsOf('agent_run.stopped', runId)).toHaveLength(0);
      }
    }
  });
});

describe('what the run had already changed: only what the person may open', () => {
  async function seedChanges(runId: string, rows: Array<{ recordId: string; type: string; n?: number }>) {
    for (const r of rows) {
      for (let i = 0; i < (r.n ?? 1); i++) {
        await pool.query("insert into activity_events (workspace_id, record_id, actor_id, type, payload, source, run_id) values ($1, $2, null, $3, '{}'::jsonb, 'agent', $4)", [ws, r.recordId, r.type, runId]);
      }
    }
  }

  it('counts and names what the stopper can open, and says "limited" (never a count or a title) when the run also touched something they cannot', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'Subject');
    const mine = await mkRecord(openDbId, 'Visible customer');
    const secret = await mkRecord(lockedDbId, 'SECRET-PROJECT-TITLE');
    await seedChanges(runId, [
      { recordId: mine, type: 'record.updated', n: 3 },
      { recordId: mine, type: 'comment.created' },
      { recordId: secret, type: 'record.updated', n: 2 },
      { recordId: secret, type: 'record.created' },
    ]);
    const res = await stop(outsider, runId); // a member with no grant on the locked database
    expect(res.statusCode, res.body).toBe(200);
    const ac = res.json().already_changed;
    expect(ac).toMatchObject({ total: 4, by_kind: { created: 0, updated: 3, deleted: 0, commented: 1, linked: 0 }, visibility: 'limited', items_omitted: 0, truncated: false });
    expect(ac.items).toEqual([
      { kind: 'updated', count: 3, first_at: expect.any(String), record: expect.objectContaining({ id: mine, title: 'Visible customer', number: expect.any(Number) }) },
      { kind: 'commented', count: 1, first_at: expect.any(String), record: expect.objectContaining({ id: mine }) },
    ]);
    expect(res.body).not.toContain('SECRET-PROJECT-TITLE');
    expect(res.body).not.toContain(secret);
  });

  it('an admin sees all of it (visibility full), the Run record itself is never counted, and a long list is cut with the rest counted', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'Big');
    const secret = await mkRecord(lockedDbId, 'Locked but admin may open');
    const many: string[] = [];
    for (let i = 0; i < 11; i++) many.push(await mkRecord(openDbId, `Changed ${i}`));
    await seedChanges(runId, [...many.map((recordId) => ({ recordId, type: 'record.created' })), { recordId: secret, type: 'record.deleted' }, { recordId: runId, type: 'record.updated', n: 5 }]);
    const ac = (await stop(admin, runId)).json().already_changed;
    expect(ac).toMatchObject({ total: 12, by_kind: { created: 11, deleted: 1, updated: 0 }, visibility: 'full' });
    expect(ac.items).toHaveLength(10);
    expect(ac.items_omitted).toBe(2);
  });

  it('a run that changed nothing says so with zeros, not an absent field', async () => {
    await drain();
    const { runId } = await mkRun(openDbId, 'Nothing');
    expect((await stop(editor, runId)).json().already_changed).toEqual({ total: 0, by_kind: { created: 0, updated: 0, deleted: 0, commented: 0, linked: 0 }, items: [], items_omitted: 0, visibility: 'full', truncated: false });
  });
});

describe('can_stop on the wake list is the same rule the endpoint enforces', () => {
  it('true for whoever the endpoint would let stop it, false for everyone else, and false once the run is over', async () => {
    await drain();
    const { runId, recordId } = await mkRun(lockedDbId, 'Listed');
    const canStop = async (who: { token: string }) => {
      const res = await as(who.token, 'GET', `/workspaces/${ws}/agent-wakes?record=${recordId}`);
      expect(res.statusCode, res.body).toBe(200);
      return (res.json().data as Array<{ run_id: string; can_stop: boolean }>).find((w) => w.run_id === runId)?.can_stop;
    };
    expect(await canStop(admin)).toBe(true);
    expect(await canStop(editor)).toBe(true);
    expect(await canStop(manager)).toBe(true);
    expect(await canStop(viewer)).toBe(false);
    expect(await canStop(guestEditor)).toBeUndefined(); // a guest cannot read the Agents database: the wake is not listed at all
    // every verdict above agrees with the endpoint itself
    expect((await stop(viewer, runId)).statusCode).toBe(403);
    expect((await stop(editor, runId)).statusCode).toBe(200);
    expect(await canStop(editor)).toBe(false); // over
  });

  it('a guest is never offered Stop, even one holding a grant on the Agents database: the queue is closed to them (ticket #1331) and so is the endpoint', async () => {
    const guestAgents = await joinAs(app, admin.token, ws, 'StopGuestAgents', 'guest', [{ database_id: agentsDbId, role: 'viewer' }, { database_id: openDbId, role: 'contributor' }]);
    await drain();
    const { runId, recordId } = await mkRun(openDbId, 'For a guest');
    const res = await as(guestAgents.token, 'GET', `/workspaces/${ws}/agent-wakes?record=${recordId}`);
    expect(res.json().data).toEqual([]);
    expect((await stop(guestAgents, runId)).statusCode).toBe(404);
    expect(await runStatus(runId)).toBe('Queued');
  });
});

describe('who stopped it, on each row of the wake list', () => {
  type Row = { run_id: string; stopped_by: { id: string; name: string } | null; stopped_at: string | null };
  const rowsFor = async (who: { token: string }, recordIds: string[]) => {
    const out = new Map<string, Row>();
    for (const rec of recordIds) {
      const res = await as(who.token, 'GET', `/workspaces/${ws}/agent-wakes?record=${rec}`);
      expect(res.statusCode, res.body).toBe(200);
      for (const w of res.json().data as Row[]) out.set(w.run_id, w);
    }
    return out;
  };

  it('a row stopped by another person names them and says when; a row nobody stopped has nulls', async () => {
    await drain();
    const stopped = await mkRun(openDbId, 'Stopped row');
    const live = await mkRun(openDbId, 'Live row');
    const res = await stop(admin, stopped.runId);
    const rows = await rowsFor(editor, [stopped.recordId, live.recordId]);
    expect(rows.get(stopped.runId)).toMatchObject({ stopped_by: { id: (await as(admin.token, 'GET', '/me')).json().id, name: 'StopAdmin' }, stopped_at: res.json().stopped_at });
    expect(rows.get(live.runId)).toMatchObject({ stopped_by: null, stopped_at: null });
  });

  it('a person who has since left the workspace reads as (deactivated), never as a bare id or a missing key', async () => {
    await drain();
    const r = await mkRun(openDbId, 'Ghost');
    await stop(editor, r.runId);
    const field = (await pool.query("select id from fields where database_id = $1 and api_name = 'stopped_by'", [runsDbId])).rows[0].id;
    await pool.query('update records set values = jsonb_set(values, ARRAY[$1], to_jsonb($2::text)) where id = $3', [field, 'user-that-does-not-exist', r.runId]);
    const row = (await rowsFor(viewer, [r.recordId])).get(r.runId)!;
    expect(row.stopped_by).toEqual({ id: 'user-that-does-not-exist', name: '(deactivated)' });
  });

  it('guests never reach the queue, so they are never shown who stopped anything', async () => {
    await drain();
    const r = await mkRun(openDbId, 'Hidden from guests');
    await stop(editor, r.runId);
    const guest = await joinAs(app, admin.token, ws, 'StopGuestList', 'guest', [{ database_id: openDbId, role: 'contributor' }, { database_id: agentsDbId, role: 'viewer' }]);
    const res = await as(guest.token, 'GET', `/workspaces/${ws}/agent-wakes?record=${r.recordId}`);
    expect(res.json().data).toEqual([]);
    expect(res.body).not.toContain(editor.id);
  });

  it('the stoppers of a whole page are named in one batch: the number of queries does not grow with the rows', async () => {
    const client = (app.get(DB) as unknown as { $client: { query: (...a: unknown[]) => unknown } }).$client;
    const original = client.query.bind(client);
    let count = 0;
    client.query = ((...args: unknown[]) => { count++; return original(...args); }) as never;
    const measure = async (agentFilter: string) => {
      count = 0;
      const res = await as(admin.token, 'GET', `/workspaces/${ws}/agent-wakes?agent=${agentFilter}&limit=50`);
      expect(res.statusCode, res.body).toBe(200);
      return { n: (res.json().data as unknown[]).length, queries: count };
    };
    try {
      await drain();
      await pool.query("delete from agent_wakes where agent_id = $1", [agentId]);
      const first = await mkRun(openDbId, 'Page 1');
      await stop(editor, first.runId);
      const one = await measure(agentId);
      for (let i = 0; i < 6; i++) await stop(editor, (await mkRun(openDbId, `Page ${i + 2}`)).runId);
      const many = await measure(agentId);
      expect(one.n).toBe(1);
      expect(many.n).toBe(7);
      // 6 more rows: a per-row query would add 6 or more; allow 3 for unrelated background queries (the strict form flaked 23 vs 22 in a full run)
      expect(many.queries).toBeLessThanOrEqual(one.queries + 3);
    } finally {
      client.query = original as never;
    }
  });
});

describe('a Runner\'s per-run credential cannot stop a run', () => {
  it('refused with the run-credential refusal, and the run is untouched', async () => {
    const w = await buildRunCredentialWorld(app, pool, 'StopCred');
    const wake = (await pool.query('select run_id from agent_wakes where id = $1', [w.wakeId])).rows[0] as { run_id: string };
    const res = await app.inject({ method: 'POST', url: `/api/v1/workspaces/${w.ws}/agent-runs/${wake.run_id}/stop`, headers: { authorization: `Bearer ${w.credential}` } });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.body).toMatch(/Runner run credential cannot do this/);
    expect((await pool.query('select status from agent_wakes where id = $1', [w.wakeId])).rows[0].status).toBe('claimed');
  });
});
