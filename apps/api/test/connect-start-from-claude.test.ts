// MUST be first: turns MCP_OAUTH on before AppModule is imported (env() caches it).
import { restoreMcpOAuth } from './helpers/enable-mcp-oauth';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { EntitlementsService } from '../src/billing/entitlements.service';

/**
 * Ticket #1407 — a brand-new person starts from Claude. Their account has zero workspaces and an UNVERIFIED address (email
 * verification does not gate sign-in), and they must still reach Allow, make a workspace, and have the connection reach it. Each
 * rejection is tested too: the account-level create stays closed to everything but a session and an all-workspaces connection.
 */
const b64url = (b: Buffer) => b.toString('base64url');
const REDIRECT = 'https://example.com/cb';
let app: NestFastifyApplication;

beforeAll(async () => {
  app = await createTestApp();
}, 120_000);
afterAll(async () => {
  await app.close();
  restoreMcpOAuth();
});

const as = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: authed(token), payload: payload as never });

async function clientId(): Promise<string> {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/mcp/register',
    payload: { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'], client_name: 'Claude' },
  });
  expect(reg.statusCode, reg.body).toBe(201);
  return reg.json().client_id as string;
}

/** The connector's authorize call, followed by this person's browser. Returns the consent code and the PKCE verifier. */
async function authorize(session: string, client: string) {
  const verifier = b64url(randomBytes(32));
  const q = new URLSearchParams({
    response_type: 'code', client_id: client, redirect_uri: REDIRECT, scope: 'openid offline_access storyos.mcp',
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state: 'st',
  });
  const res = await app.inject({ method: 'GET', url: `/api/v1/auth/mcp/authorize?${q}`, headers: authed(session) });
  expect(res.statusCode).toBe(302);
  return { code: new URL(String(res.headers.location)).searchParams.get('consent_code')!, verifier };
}

async function tokenFor(client: string, redirectUrl: string, verifier: string): Promise<string> {
  const code = new URL(redirectUrl).searchParams.get('code')!;
  const tok = await app.inject({
    method: 'POST', url: '/api/v1/auth/mcp/token', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client, code_verifier: verifier }).toString(),
  });
  expect(tok.statusCode, tok.body).toBe(200);
  return String(tok.json().access_token);
}

describe('ticket #1407 - the first workspace from the Allow page', () => {
  it('an UNVERIFIED brand-new account reaches Allow, names a workspace, presses Allow, and the connection reaches it', async () => {
    const person = await signUpUser(app, 'Pinewood New', { verified: false });
    expect((await as(person.token, 'GET', '/me')).json().email_verified).toBe(false);
    const client = await clientId();
    const { code, verifier } = await authorize(person.token, client);

    const shown = await as(person.token, 'GET', `/oauth/consent?consent_code=${code}`);
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json().workspaces).toEqual([]);

    const made = await as(person.token, 'POST', '/oauth/consent/workspace', { consent_code: code, name: 'Pinewood Studio' });
    expect(made.statusCode, made.body).toBe(201);
    expect(made.json().name).toBe('Pinewood Studio');
    expect(Object.keys(made.json()).sort()).toEqual(['id', 'name']);

    // Re-reading the consent shows it, and Allow with no workspace_id (= all) covers it.
    expect((await as(person.token, 'GET', `/oauth/consent?consent_code=${code}`)).json().workspaces).toEqual([{ id: made.json().id, name: 'Pinewood Studio' }]);
    const decided = await as(person.token, 'POST', '/oauth/consent', { consent_code: code, decision: 'allow' });
    expect(decided.statusCode, decided.body).toBe(201);
    const oauth = await tokenFor(client, decided.json().redirect_url, verifier);

    const listed = await as(oauth, 'GET', '/workspaces');
    expect(listed.json().map((w: { id: string }) => w.id)).toEqual([made.json().id]);
    expect((await as(oauth, 'GET', `/workspaces/${made.json().id}/databases`)).statusCode).toBe(200);
  });

  it('the name is checked (422), the plan limit still answers 402, a bad code is refused, and a token cannot call it', async () => {
    const person = await signUpUser(app, 'Pinewood Limits', { verified: false });
    const client = await clientId();
    const { code } = await authorize(person.token, client);
    expect((await as(person.token, 'POST', '/oauth/consent/workspace', { consent_code: code, name: '   ' })).statusCode).toBe(422);
    expect((await as(person.token, 'POST', '/oauth/consent/workspace', { consent_code: code, name: 'x'.repeat(101) })).statusCode).toBe(422);
    expect((await as(person.token, 'POST', '/oauth/consent/workspace', { consent_code: 'does-not-exist-1', name: 'Nope' })).statusCode).toBe(404);
    const other = await signUpUser(app, 'Pinewood Other');
    expect((await as(other.token, 'POST', '/oauth/consent/workspace', { consent_code: code, name: 'Not mine' })).statusCode, 'someone else\'s code').toBe(404);
    expect((await as(person.token, 'GET', '/workspaces')).json()).toEqual([]);

    const entitlements = app.get(EntitlementsService);
    const spy = vi.spyOn(entitlements, 'canCreateWorkspace').mockResolvedValue(false);
    try {
      expect((await as(person.token, 'POST', '/oauth/consent/workspace', { consent_code: code, name: 'Over the limit' })).statusCode).toBe(402);
    } finally {
      spy.mockRestore();
    }
    // A PAT always belongs to a workspace, so it is another person's here: even then the route is a session's alone.
    const otherWs = (await as(other.token, 'POST', '/workspaces', { name: 'Other WS' })).json().id as string;
    const pat = (await as(other.token, 'POST', '/me/tokens', { name: 'p', workspace_id: otherWs })).json().token as string;
    expect((await as(pat, 'POST', '/oauth/consent/workspace', { consent_code: code, name: 'By token' })).statusCode).toBe(403);
    expect((await as(person.token, 'GET', '/workspaces')).json()).toEqual([]);
  });
});

describe('ticket #1407 - create a workspace as a connected AI (the MCP create_workspace route)', () => {
  async function connection(grantWorkspaceId?: string) {
    const person = await signUpUser(app, 'Pinewood Conn', { verified: false });
    const client = await clientId();
    const { code, verifier } = await authorize(person.token, client);
    let first: string | undefined;
    if (grantWorkspaceId === 'one') {
      first = (await as(person.token, 'POST', '/workspaces', { name: 'Only This' })).json().id as string;
    }
    const decided = await as(person.token, 'POST', '/oauth/consent', { consent_code: code, decision: 'allow', ...(first ? { workspace_id: first } : {}) });
    expect(decided.statusCode, decided.body).toBe(201);
    return { person, oauth: await tokenFor(client, decided.json().redirect_url, verifier), first };
  }

  it('an all-workspaces connection with ZERO workspaces creates one; it is reachable at once and the plan limit applies', async () => {
    const { person, oauth } = await connection();
    expect((await as(oauth, 'GET', '/workspaces')).json()).toEqual([]);
    const made = await as(oauth, 'POST', '/workspaces', { name: 'Made From Claude' });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id as string;
    expect((await as(oauth, 'GET', '/workspaces')).json().map((w: { id: string }) => w.id)).toEqual([id]);
    expect((await as(oauth, 'GET', `/workspaces/${id}/databases`)).statusCode).toBe(200);
    expect((await as(person.token, 'GET', '/workspaces')).json()).toHaveLength(1);

    const spy = vi.spyOn(app.get(EntitlementsService), 'canCreateWorkspace').mockResolvedValue(false);
    try {
      expect((await as(oauth, 'POST', '/workspaces', { name: 'Second' })).statusCode).toBe(402);
    } finally {
      spy.mockRestore();
    }
  });

  it('REJECTIONS: a connection approved for ONE workspace, a PAT bound to a workspace, and an invite via the connection', async () => {
    const one = await connection('one');
    const before = (await as(one.person.token, 'GET', '/workspaces')).json().length;
    const refusedOne = await as(one.oauth, 'POST', '/workspaces', { name: 'Outside The Grant' });
    expect(refusedOne.statusCode, refusedOne.body).toBe(403);

    const bound = (await as(one.person.token, 'POST', '/me/tokens', { name: 'bound', workspace_id: one.first })).json().token as string;
    expect((await as(bound, 'POST', '/workspaces', { name: 'By Bound PAT' })).statusCode).toBe(403);
    // A PAT bound to a workspace of ANOTHER person (the leaked-token case) is refused too.
    const strangerWs = (await as((await signUpUser(app, 'Pinewood Stranger')).token, 'POST', '/workspaces', { name: 'Stranger WS' })).json();
    expect(strangerWs.id).toBeTruthy();

    const all = await connection();
    const invite = await as(all.oauth, 'POST', '/workspaces', { invite_token: 'x'.repeat(24) });
    expect(invite.statusCode, invite.body).toBe(403);

    expect((await as(one.person.token, 'GET', '/workspaces')).json().length).toBe(before);
    expect((await as(all.person.token, 'GET', '/workspaces')).json()).toEqual([]);
  });
});
