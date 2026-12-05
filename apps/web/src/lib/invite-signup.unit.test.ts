import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { inviteSignUpBody, INVITE_SIGNUP_TOKEN_FIELD } from '@storyos/schemas';
import { resendInviteVerification, signUpThroughInvite } from './invite-api';
import { inviteVerificationCallback } from './invite-join';

/**
 * Ticket #1402 — every invite sign-up reached production UNVERIFIED because the Join screen's sign-up call did not carry the invite
 * token, so the API's born-verified vouch (auth.ts) never fired and Join was refused with invite_email_unverified. The API suite
 * proved the vouch works when the token is sent; nothing proved the web sends it.
 */
const TOKEN = 'pinewoodInviteTokenAbCdEf-_0123456';
const ORIGIN = 'https://app.pinewood.example';
const input = { email: 'new.hire@pinewood.example', password: 'a-long-password', name: 'New Hire', origin: ORIGIN, token: TOKEN };

describe('signUpThroughInvite: the Join screen sign-up', () => {
  it('hands better-auth a body that carries the invite token under the name the API reads', async () => {
    const signUp = vi.fn(async (_body: unknown) => ({ error: null }));
    await signUpThroughInvite(signUp, input);
    expect(signUp).toHaveBeenCalledTimes(1);
    const body = signUp.mock.calls[0]![0] as Record<string, unknown>;
    expect(body[INVITE_SIGNUP_TOKEN_FIELD]).toBe(TOKEN);
    expect(body).toMatchObject({ email: input.email, password: input.password, name: input.name, invite_token: TOKEN });
  });

  it('still asks for the verification email link to land back on the Join screen holding the invite', async () => {
    const signUp = vi.fn(async (_body: unknown) => ({ error: null }));
    await signUpThroughInvite(signUp, input);
    expect((signUp.mock.calls[0]![0] as { callbackURL: string }).callbackURL).toBe(inviteVerificationCallback(ORIGIN, TOKEN));
  });

  it('returns what better-auth answered, so the page can read the error', async () => {
    const error = { code: 'USER_ALREADY_EXISTS', status: 422, message: 'User already exists' };
    expect(await signUpThroughInvite(async () => ({ error }), input)).toEqual({ error });
  });

  it('the shared builder is the one the API test uses: token added, nothing renamed', () => {
    expect(inviteSignUpBody({ email: 'a@b.example', password: 'p', name: 'n', callbackURL: 'u' }, TOKEN)).toEqual({
      email: 'a@b.example',
      password: 'p',
      name: 'n',
      callbackURL: 'u',
      invite_token: TOKEN,
    });
  });

  // A source-text guard, NOT a behaviour test: the page is a client component this suite does not mount. It stops the page going
  // back to calling better-auth's sign-up directly, which is exactly how the token was dropped. The live-browser check covers the rest.
  it('the Join page signs up only through signUpThroughInvite, never straight through authClient.signUp.email', () => {
    const page = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '../app/invite/page.tsx'), 'utf8');
    expect(page).toContain('signUpThroughInvite(');
    expect(page).not.toMatch(/signUp\.email\(/);
  });
});

describe('resendInviteVerification', () => {
  const args = { email: input.email, origin: ORIGIN, token: TOKEN };
  it('asks better-auth for a new verification email whose link lands back on the Join screen holding the invite', async () => {
    const send = vi.fn(async (_body: unknown) => ({ error: null }));
    expect(await resendInviteVerification(send, args)).toBe(true);
    expect(send).toHaveBeenCalledWith({ email: input.email, callbackURL: inviteVerificationCallback(ORIGIN, TOKEN) });
  });
  it('false when better-auth refuses, and when the request throws (API down): never an uncaught error', async () => {
    expect(await resendInviteVerification(async () => ({ error: { message: 'no' } }), args)).toBe(false);
    expect(
      await resendInviteVerification(async () => {
        throw new TypeError('Failed to fetch');
      }, args),
    ).toBe(false);
  });
});
