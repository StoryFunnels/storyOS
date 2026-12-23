import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';

/**
 * Ticket #1527 — dragging views into order in the view switcher.
 *
 * The screen writes the SAME two things the sidebar and the tab strip already write: a view's `position` (the shared order, for
 * everyone, which the sidebar reads) and the person's own pinned list (theirs alone). So the rules the screen promises are
 * server rules, and are asserted here rather than trusted to the UI:
 *   - the shared order needs edit rights, and a refusal changes nothing;
 *   - the default view is part of that order (the sidebar hides it, so it is the one a person cannot put in order from there);
 *   - ordering your own pinned tabs changes nothing for anyone else.
 */
let app: NestFastifyApplication;
let admin: { token: string };
let wsId: string;
let dbId: string;

async function as(token: string, method: string, url: string, payload?: unknown) {
  return app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });
}

const viewsUrl = () => `/workspaces/${wsId}/databases/${dbId}/views`;
const pinUrl = () => `/workspaces/${wsId}/databases/${dbId}/pinned-tabs`;
const config = { sorts: [], hidden_field_ids: [], card_field_ids: [], column_widths: {} };

/** The shared views of the database, in the order every reader (the sidebar included) sees them. */
async function order(token = admin.token): Promise<string[]> {
  const db = await as(token, 'GET', `/workspaces/${wsId}/databases/${dbId}`);
  expect(db.statusCode, db.body).toBe(200);
  return (db.json().views as Array<{ id: string; owner_user_id?: string | null }>)
    .filter((v) => !v.owner_user_id)
    .map((v) => v.id);
}

async function makeViewerGuest(name: string) {
  const guest = await signUpUser(app, name);
  const invite = await as(admin.token, 'POST', `/workspaces/${wsId}/invites`, {
    email: guest.email,
    role: 'guest',
    grants: [{ database_id: dbId, role: 'viewer' }],
  });
  const token = new URL(invite.json().accept_url).searchParams.get('token')!;
  await as(guest.token, 'POST', '/invites/accept', { token });
  return guest;
}

let ids: string[]; // [default, second, third], in creation order

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'ReorderAdmin');
  wsId = (await as(admin.token, 'POST', '/workspaces', { name: '1527 WS' })).json().id;
  const spaceId = (await as(admin.token, 'GET', `/workspaces/${wsId}/spaces`)).json()[0].id;
  dbId = (await as(admin.token, 'POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: '1527 DB' })).json().id;
  for (const name of ['Second', 'Third']) {
    const res = await as(admin.token, 'POST', viewsUrl(), { name, type: 'table', config });
    expect(res.statusCode, res.body).toBe(201);
  }
  ids = await order();
  expect(ids).toHaveLength(3);
});

afterAll(async () => {
  await app.close();
});

describe('ticket #1527 — the shared order a drag in "All views" writes', () => {
  it('an editor moves the DEFAULT view too, and the new order is what every reader sees', async () => {
    const [def, second, third] = ids;
    // What the screen sends for "drag the default view to the bottom": one contiguous 0..n-1 run over the whole shared list.
    for (const [id, position] of [[second, 0], [third, 1], [def, 2]] as const) {
      const res = await as(admin.token, 'PATCH', `${viewsUrl()}/${id}`, { position });
      expect(res.statusCode, res.body).toBe(200);
    }
    expect(await order()).toEqual([second, third, def]);
  });

  it('a viewer cannot reorder, and a refused attempt changes nothing', async () => {
    const before = await order();
    const guest = await makeViewerGuest('ReorderViewer');
    const res = await as(guest.token, 'PATCH', `${viewsUrl()}/${before[0]}`, { position: 99 });
    expect([403, 404], res.body).toContain(res.statusCode);
    expect(await order()).toEqual(before);
    expect(await order(guest.token)).toEqual(before);
  });
});

describe('ticket #1527 — dragging in "Pinned" is the person\'s own list', () => {
  it('ordering my pinned tabs changes nothing for anyone else, nor the shared order', async () => {
    const guest = await makeViewerGuest('ReorderPinnedGuest');
    const shared = await order();
    const [a, b] = shared;

    // The viewer pins in one order, the admin in the other. Pinned tabs need no edit right: the list is per person.
    expect((await as(guest.token, 'PUT', pinUrl(), { view_ids: [a, b] })).statusCode).toBe(200);
    expect((await as(admin.token, 'PUT', pinUrl(), { view_ids: [b, a] })).statusCode).toBe(200);

    expect((await as(guest.token, 'GET', pinUrl())).json().view_ids).toEqual([a, b]);
    expect((await as(admin.token, 'GET', pinUrl())).json().view_ids).toEqual([b, a]);
    expect(await order()).toEqual(shared);
  });
});
