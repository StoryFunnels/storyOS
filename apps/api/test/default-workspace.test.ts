import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { connectTestDb } from './helpers/db';
import { call, joinAs, type Person } from './helpers/members';

/**
 * Ticket #1400 - the workspace that opens at the app root, per PERSON. `GET /me` reads it as `default_workspace_id`,
 * `PATCH /me { default_workspace_id }` writes it (null clears). It is only ever answered for a workspace the
 * person is an ACTIVE member of, and it is cleared when that membership ends.
 */
const { db } = connectTestDb();
let app: NestFastifyApplication;
let owner: { token: string; email: string };
let ws: string;
let other: string;
let member: Person;
let guest: Person;
let space: string;
const asGuest = (name: string) => joinAs(app, owner.token, ws, name, 'guest', [{ space_id: space, role: 'viewer' }]);

const fx = async (token: string, method: string, url: string, payload?: unknown) => {
  const r = await call(app, token, method, url, payload);
  if (r.statusCode >= 300) throw new Error(`fixture ${method} ${url}: ${r.statusCode} ${r.body}`);
  return r.json();
};
const setDefault = (token: string, workspace_id: string | null) => call(app, token, 'PATCH', '/me', { default_workspace_id: workspace_id });
const readDefault = async (token: string) => (await call(app, token, 'GET', '/me')).json().default_workspace_id as string | null | undefined;
const stored = async (userId: string) =>
  ((await db.execute(sql`SELECT default_workspace_id AS d FROM user_preferences WHERE user_id = ${userId}`)) as unknown as { rows: Array<{ d: string | null }> }).rows[0]?.d ?? null;
const membershipOf = async (workspace: string, userId: string): Promise<string> => {
  const body = await fx(owner.token, 'GET', `/workspaces/${workspace}/members`);
  const list = (Array.isArray(body) ? body : body.data) as Array<{ id: string; user_id?: string; userId?: string }>;
  return list.find((m) => (m.user_id ?? m.userId) === userId)!.id;
};

beforeAll(async () => {
  app = await createTestApp();
  owner = await signUpUser(app, 'Default Owner');
  ws = (await fx(owner.token, 'POST', '/workspaces', { name: 'Default WS' })).id;
  other = (await fx(owner.token, 'POST', '/workspaces', { name: 'Default Other WS' })).id;
  space = (await fx(owner.token, 'GET', `/workspaces/${ws}/spaces`))[0].id;
  member = await joinAs(app, owner.token, ws, 'Default Member', 'member');
  guest = await asGuest('Default Guest');
}, 120_000);
afterAll(async () => { await app.close(); });

describe('#1400 default workspace', () => {
  it('a person with no default reads null (the field is present, so "no default" is not an old API)', async () => {
    const me = (await call(app, member.token, 'GET', '/me')).json();
    expect('default_workspace_id' in me).toBe(true);
    expect(me.default_workspace_id).toBeNull();
  });

  it('sets, reads back on GET /me, switches, and clears with null', async () => {
    const set = await setDefault(owner.token, ws);
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toEqual({ default_workspace_id: ws });
    expect(await readDefault(owner.token)).toBe(ws);
    expect((await setDefault(owner.token, other)).statusCode).toBe(200);
    expect(await readDefault(owner.token)).toBe(other);
    const cleared = await setDefault(owner.token, null);
    expect(cleared.json()).toEqual({ default_workspace_id: null });
    expect(await readDefault(owner.token)).toBeNull();
  });

  it('is per person: one person\'s default is never another\'s', async () => {
    await setDefault(member.token, ws);
    expect(await readDefault(member.token)).toBe(ws);
    expect(await readDefault(owner.token)).toBeNull();
    expect(await readDefault(guest.token)).toBeNull();
  });

  it('a GUEST can have a default in the workspace they were invited to', async () => {
    const res = await setDefault(guest.token, ws);
    expect(res.statusCode, res.body).toBe(200);
    expect(await readDefault(guest.token)).toBe(ws);
  });

  it('a workspace you are not a member of is 404, and the answer is the same whether it exists or not; nothing is stored', async () => {
    const outsider = await signUpUser(app, 'Default Outsider');
    const outsiderId = (await call(app, outsider.token, 'GET', '/me')).json().id;
    const real = await setDefault(outsider.token, ws);
    const missing = await setDefault(outsider.token, '00000000-0000-4000-8000-000000000000');
    expect(real.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    const words = (r: typeof real) => { const { request_id: _r, ...rest } = r.json().error; return rest; };
    expect(words(real), 'must not reveal which workspace ids exist').toEqual(words(missing));
    expect(await stored(outsiderId)).toBeNull();
    expect(await readDefault(outsider.token)).toBeNull();
  });

  it('a PENDING invite is not membership', async () => {
    const invitee = await signUpUser(app, 'Default Invitee');
    await fx(owner.token, 'POST', `/workspaces/${ws}/invites`, { email: invitee.email, role: 'member' });
    expect((await setDefault(invitee.token, ws)).statusCode).toBe(404);
  });

  it('a malformed body is a 422 validation error, not a 500', async () => {
    expect((await call(app, owner.token, 'PATCH', '/me', { default_workspace_id: 'not-a-uuid' })).statusCode).toBe(422);
    expect((await call(app, owner.token, 'PATCH', '/me', {})).statusCode).toBe(422);
    expect((await call(app, owner.token, 'PATCH', '/me', { default_workspace_id: ws, extra: 1 })).statusCode).toBe(422);
  });

  it('is a person\'s own choice: a token cannot set it and /me does not tell a token about it', async () => {
    await setDefault(owner.token, ws);
    const pat = (await fx(owner.token, 'POST', '/me/tokens', { name: 'dw', workspace_id: ws, scope: 'write' })).token as string;
    expect((await setDefault(pat, other)).statusCode).toBe(403);
    expect(await readDefault(owner.token), 'the refused write changed nothing').toBe(ws);
    expect((await call(app, pat, 'GET', '/me')).json().default_workspace_id).toBeNull();
    await setDefault(owner.token, null);
  });

  it('removing the member from that workspace clears it (and a re-invite does not bring it back); a default elsewhere is untouched', async () => {
    const p = await joinAs(app, owner.token, ws, 'Default Leaver', 'member');
    await fx(p.token, 'POST', '/workspaces', { name: 'Leaver Own WS' }).then(async (own) => {
      await fx(owner.token, 'POST', `/workspaces/${other}/invites`, { email: p.email, role: 'member' }).then(async (inv) => {
        await fx(p.token, 'POST', '/invites/accept', { token: new URL(inv.accept_url).searchParams.get('token')! });
      });
      // default in `other`; removed from `ws`: nothing changes
      await setDefault(p.token, other);
      await fx(owner.token, 'DELETE', `/workspaces/${ws}/members/${await membershipOf(ws, p.id)}`);
      expect(await readDefault(p.token), 'a default in ANOTHER workspace survives this removal').toBe(other);
      void own;
    });

    await setDefault(p.token, other);
    await fx(owner.token, 'DELETE', `/workspaces/${other}/members/${await membershipOf(other, p.id)}`);
    expect(await readDefault(p.token)).toBeNull();
    expect(await stored(p.id), 'the row itself is cleared, not just hidden on read').toBeNull();
    const inv = await fx(owner.token, 'POST', `/workspaces/${other}/invites`, { email: p.email, role: 'member' });
    await fx(p.token, 'POST', '/invites/accept', { token: new URL(inv.accept_url).searchParams.get('token')! });
    expect(await readDefault(p.token), 'a re-invite does not resurrect the old choice').toBeNull();
  });

  it('a GUEST removed from the workspace loses it too', async () => {
    const g = await asGuest('Default Guest Leaver');
    await setDefault(g.token, ws);
    await fx(owner.token, 'DELETE', `/workspaces/${ws}/members/${await membershipOf(ws, g.id)}`);
    expect(await readDefault(g.token)).toBeNull();
    expect(await stored(g.id)).toBeNull();
  });

  it('an administrator-erased member (GDPR anonymize) loses it', async () => {
    const p = await joinAs(app, owner.token, ws, 'Default Erased', 'member');
    await setDefault(p.token, ws);
    const res = await call(app, owner.token, 'POST', `/workspaces/${ws}/members/${await membershipOf(ws, p.id)}/gdpr/anonymize`);
    expect(res.statusCode, res.body).toBe(200);
    expect(await stored(p.id)).toBeNull();
  });

  it('a stale stored id (membership gone by some other route) is READ as null and is not rewritten by the read', async () => {
    const p = await joinAs(app, owner.token, ws, 'Default Stale', 'member');
    await setDefault(p.token, ws);
    await db.execute(sql`DELETE FROM memberships WHERE workspace_id = ${ws} AND user_id = ${p.id}`);
    expect(await readDefault(p.token), 'never surface a workspace the person is not in').toBeNull();
    expect(await stored(p.id), 'a read does not write').toBe(ws);
  });

  it('deleting the workspace itself clears it (FK), so nothing dangles', async () => {
    const o = await signUpUser(app, 'Default Doomed Owner');
    const doomed = (await fx(o.token, 'POST', '/workspaces', { name: 'Doomed' })).id as string;
    const id = (await call(app, o.token, 'GET', '/me')).json().id as string;
    await setDefault(o.token, doomed);
    await db.execute(sql`DELETE FROM workspaces WHERE id = ${doomed}`);
    expect(await stored(id)).toBeNull();
    expect(await readDefault(o.token)).toBeNull();
  });

  it('setting a default leaves the other preferences alone, and a preferences patch leaves the default alone', async () => {
    await call(app, owner.token, 'PATCH', '/users/me/preferences', { notifications: { assigned: false } });
    await setDefault(owner.token, ws);
    const prefs = (await call(app, owner.token, 'GET', '/users/me/preferences')).json();
    expect(prefs.notifications.assigned).toBe(false);
    await call(app, owner.token, 'PATCH', '/users/me/preferences', { notifications: { assigned: true } });
    expect(await readDefault(owner.token)).toBe(ws);
  });
});
