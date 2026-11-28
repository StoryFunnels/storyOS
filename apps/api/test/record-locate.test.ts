import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';

/**
 * Ticket #1394 — `GET /records/:recordId/locate`: the answer behind the `<web>/r/<recordId>` links that comment emails, watcher emails
 * and Slack messages carry. Pinewood-style fake data.
 *
 * What matters is what it REFUSES, and that every refusal is the same bytes: a malformed id, an unknown id, a trashed record, another
 * workspace's record, a record in a restricted space the member has no grant on, and a guest whose only grant is elsewhere. Callers: an
 * admin owner, a plain member, a member with no grant in a restricted space, a GUEST with a grant on one unrelated database (a test with
 * no guest or member-without-grant fixture proves nothing about access, CLAUDE.md "views-and-the-sidebar"), and an outsider.
 */
let app: NestFastifyApplication;
let owner: { token: string; email: string };
let ws: string;
let openRec: string, hiddenRec: string, otherRec: string, trashedRec: string;
let openDb: string, hiddenDb: string, otherDb: string;
let bob: Person, gina: Person, gus: Person, outsider: { token: string };
let foreignRec: string;

const adm = (m: string, u: string, p?: unknown) => call(app, owner.token, m, u, p);
const mk = async (m: string, u: string, p?: unknown) => {
  const r = await adm(m, u, p);
  if (r.statusCode >= 300) throw new Error(`fixture ${m} ${u}: ${r.statusCode} ${r.body}`);
  return r.json();
};
/** The body without the per-request id, the only thing that legitimately differs between two refusals. */
const bytes = (body: string) => body.replace(/"request_id":"[^"]*"/, '"request_id":"-"');
const locate = (token: string | null, id: string) => call(app, token, 'GET', `/records/${id}/locate`);

beforeAll(async () => {
  app = await createTestApp();
  owner = await signUpUser(app, 'Locate Owner');
  ws = (await mk('POST', '/workspaces', { name: 'Pinewood Locate' })).id;
  const space = (await adm('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  const hiddenSpace = (await mk('POST', `/workspaces/${ws}/spaces`, { name: 'Back office' })).id;
  openDb = (await mk('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Orders' })).id;
  otherDb = (await mk('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Roasts' })).id;
  hiddenDb = (await mk('POST', `/workspaces/${ws}/databases`, { space_id: hiddenSpace, name: 'Board notes' })).id;
  const rec = async (db: string, name: string) => (await mk('POST', `/workspaces/${ws}/databases/${db}/records`, { values: { name } })).id as string;
  openRec = await rec(openDb, 'Order one');
  otherRec = await rec(otherDb, 'Roast one');
  hiddenRec = await rec(hiddenDb, 'Board minutes');
  trashedRec = await rec(openDb, 'Order to trash');
  await mk('DELETE', `/workspaces/${ws}/databases/${openDb}/records/${trashedRec}`);
  await setRestricted(app, owner.token, ws, 'space', hiddenSpace);
  bob = await joinAs(app, owner.token, ws, 'Locate Bob', 'member');
  gina = await joinAs(app, owner.token, ws, 'Locate Gina', 'guest', [{ database_id: otherDb, role: 'viewer' }]);
  gus = await joinAs(app, owner.token, ws, 'Locate Gus', 'guest', [{ database_id: openDb, role: 'viewer' }]);
  outsider = await signUpUser(app, 'Locate Outsider');
  const ows = (await call(app, outsider.token, 'POST', '/workspaces', { name: 'Pinewood Elsewhere' })).json().id;
  const ospace = (await call(app, outsider.token, 'GET', `/workspaces/${ows}/spaces`)).json()[0].id;
  const odb = (await call(app, outsider.token, 'POST', `/workspaces/${ows}/databases`, { space_id: ospace, name: 'Elsewhere' })).json().id;
  foreignRec = (await call(app, outsider.token, 'POST', `/workspaces/${ows}/databases/${odb}/records`, { values: { name: 'Not yours' } })).json().id;
}, 120_000);
afterAll(async () => {
  await app.close();
});

describe('who gets the answer', () => {
  it('an admin and a plain member get the three ids', async () => {
    for (const token of [owner.token, bob.token]) {
      const res = await locate(token, openRec);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ workspace_id: ws, database_id: openDb, record_id: openRec });
    }
  });

  it('a guest gets it for a database they hold a grant on', async () => {
    const res = await locate(gus.token, openRec);
    expect(res.statusCode).toBe(200);
    expect(res.json().database_id).toBe(openDb);
  });

  it('the admin can locate a record in a restricted space', async () => {
    expect((await locate(owner.token, hiddenRec)).statusCode).toBe(200);
  });

  it('answers only the three ids, nothing about the record itself', async () => {
    expect(Object.keys((await locate(owner.token, openRec)).json()).sort()).toEqual(['database_id', 'record_id', 'workspace_id']);
  });
});

describe('what it refuses, and that every refusal is the same', () => {
  const missing = '00000000-0000-4000-8000-000000000000';

  it('refuses each case with 404 and identical bytes, so nothing tells a hidden record from an absent one', async () => {
    const cases: Array<[string, string | null, string]> = [
      ['signed in, record does not exist', bob.token, missing],
      ['malformed id', bob.token, 'not-a-uuid'],
      ['trashed record, even for its owner', owner.token, trashedRec],
      ['member with no grant in a restricted space', bob.token, hiddenRec],
      ['guest whose only grant is on another database', gina.token, openRec],
      ['guest with a grant, asking about a restricted-space record', gus.token, hiddenRec],
      ['someone who is not in the record\'s workspace', outsider.token, openRec],
      ['the owner asking about another workspace\'s record', owner.token, foreignRec],
    ];
    const bodies = new Set<string>();
    for (const [label, token, id] of cases) {
      const res = await locate(token, id);
      expect(res.statusCode, label).toBe(404);
      bodies.add(bytes(res.body));
    }
    expect(bodies.size).toBe(1);
  });

  it('a guest is refused a record on a database they have no grant on, but still gets the one they do', async () => {
    expect((await locate(gina.token, openRec)).statusCode).toBe(404);
    expect((await locate(gina.token, otherRec)).statusCode).toBe(200);
  });

  it('signed out is 401, not a hint about the record', async () => {
    expect((await locate(null, openRec)).statusCode).toBe(401);
  });

  it('a personal token is refused before any lookup, so its answer cannot depend on the record', async () => {
    const mint = await adm('POST', '/me/tokens', { name: 'locate', workspace_id: ws, scope: 'admin' });
    expect(mint.statusCode).toBe(201);
    const real = await locate(mint.json().token, openRec);
    const absent = await locate(mint.json().token, missing);
    expect(real.statusCode).toBe(403);
    expect(bytes(real.body)).toBe(bytes(absent.body));
  });
});
