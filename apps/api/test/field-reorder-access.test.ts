import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';

/**
 * Ticket #1528 — dragging a field into order on a record writes the Display menu's own order: each field's `position`.
 * The screen shows the grip only to someone who may change the database, so the same rule is asserted on the server:
 * an editor of the records (who may not change the schema) is refused, and a refusal changes nothing.
 */
let app: NestFastifyApplication;
let admin: { token: string };
let wsId: string;
let dbId: string;

async function as(token: string, method: string, url: string, payload?: unknown) {
  return app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
}
const fieldsUrl = () => `/workspaces/${wsId}/databases/${dbId}/fields`;
/** The three fields this suite made, in the order the database (and so every reader, the Display menu included) lists them. */
async function order(token = admin.token): Promise<string[]> {
  const db = await as(token, 'GET', `/workspaces/${wsId}/databases/${dbId}`);
  expect(db.statusCode, db.body).toBe(200);
  const mine = new Set(Object.values(ids));
  return (db.json().fields as Array<{ id: string }>).map((f) => f.id).filter((id) => mine.has(id));
}

async function makeGuest(name: string, role: 'viewer' | 'editor') {
  const guest = await signUpUser(app, name);
  const invite = await as(admin.token, 'POST', `/workspaces/${wsId}/invites`, {
    email: guest.email,
    role: 'guest',
    grants: [{ database_id: dbId, role }],
  });
  const token = new URL(invite.json().accept_url).searchParams.get('token')!;
  await as(guest.token, 'POST', '/invites/accept', { token });
  return guest;
}

let ids: Record<string, string>;

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'FieldReorderAdmin');
  wsId = (await as(admin.token, 'POST', '/workspaces', { name: '1528 WS' })).json().id;
  const spaceId = (await as(admin.token, 'GET', `/workspaces/${wsId}/spaces`)).json()[0].id;
  dbId = (await as(admin.token, 'POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: '1528 DB' })).json().id;
  ids = {};
  for (const name of ['Owner', 'Budget', 'Due']) {
    const res = await as(admin.token, 'POST', fieldsUrl(), { display_name: name, type: 'text' });
    expect(res.statusCode, res.body).toBe(201);
    ids[name] = res.json().id;
  }
});

afterAll(async () => {
  await app.close();
});

describe('ticket #1528 — the order a drag on a record writes', () => {
  it('someone who may change the database moves a field, and the database order everyone reads follows', async () => {
    expect(await order()).toEqual([ids['Owner'], ids['Budget'], ids['Due']]);
    const all = (await as(admin.token, 'GET', `/workspaces/${wsId}/databases/${dbId}`)).json().fields as Array<{ id: string }>;
    // What the screen sends for "drag Due to Owner's place": Due takes Owner's index, the two between shift by one.
    const at = all.findIndex((f) => f.id === ids['Owner']);
    for (const [name, position] of [['Due', at], ['Owner', at + 1], ['Budget', at + 2]] as const) {
      const res = await as(admin.token, 'PATCH', `${fieldsUrl()}/${ids[name]}`, { position });
      expect(res.statusCode, res.body).toBe(200);
    }
    expect(await order()).toEqual([ids['Due'], ids['Owner'], ids['Budget']]);
  });

  it('an editor of the records, or a viewer, cannot reorder fields, and a refusal changes nothing', async () => {
    const before = await order();
    for (const role of ['editor', 'viewer'] as const) {
      const guest = await makeGuest(`Reorder${role}`, role);
      const res = await as(guest.token, 'PATCH', `${fieldsUrl()}/${ids['Owner']}`, { position: 99 });
      expect([403, 404], `${role}: ${res.body}`).toContain(res.statusCode);
      expect(await order(guest.token)).toEqual(before);
    }
    expect(await order()).toEqual(before);
  });
});
