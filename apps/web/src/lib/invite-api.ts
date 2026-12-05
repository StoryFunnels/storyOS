import { inviteSignUpBody } from '@storyos/schemas';
import { API_URL, api } from '@/lib/api';
import { inviteVerificationCallback } from '@/lib/invite-join';

/**
 * Ticket #1302 — the three calls the Join screen makes. The first two are NOT in the generated SDK yet (they arrive with PR 1540's
 * regenerated `schema.ts`), so they are typed here, the way the agent-scope read is. When that PR merges, `InviteDetails` and
 * `joinWithToken` should move onto the generated types and this comment goes.
 *
 *   GET  /api/v1/public/invites/details?token=…   no sign-in; an unknown, malformed or replaced token is one `not_found` body; a revoked one is `revoked` (ticket #1304) and names the inviter
 *   POST /api/v1/workspaces { invite_token }      joins and creates NO workspace; the answer is the workspace joined
 *   POST /api/v1/invites/accept { token }         the same accept(), for someone already signed in
 */
export type InviteDetailsStatus = 'valid' | 'expired' | 'used' | 'revoked' | 'not_found';

export interface InviteDetails {
  status: InviteDetailsStatus;
  inviter_name: string | null;
  workspace_name: string | null;
  workspace_logo_url: string | null;
  invited_email: string | null;
}

const STATUSES: readonly string[] = ['valid', 'expired', 'used', 'revoked', 'not_found'];
const nullableString = (v: unknown): v is string | null => v === null || typeof v === 'string';

/** Narrows an unknown body to `InviteDetails`; anything else is null, so a proxy's HTML page or a half answer never draws a screen. */
export function parseInviteDetails(body: unknown): InviteDetails | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.status !== 'string' || !STATUSES.includes(b.status)) return null;
  if (![b.inviter_name, b.workspace_name, b.workspace_logo_url, b.invited_email].every(nullableString)) return null;
  return {
    status: b.status as InviteDetailsStatus,
    inviter_name: b.inviter_name as string | null,
    workspace_name: b.workspace_name as string | null,
    workspace_logo_url: b.workspace_logo_url as string | null,
    invited_email: b.invited_email as string | null,
  };
}

export function inviteDetailsUrl(token: string, base: string = API_URL): string {
  return `${base}/api/v1/public/invites/details?token=${encodeURIComponent(token)}`;
}

/** null means "could not find out" (network, rate limit, an answer that is not the contract), which is NOT "not found". */
export async function fetchInviteDetails(token: string, fetchImpl: typeof fetch = (i, init) => globalThis.fetch(i, init)): Promise<InviteDetails | null> {
  try {
    const res = await fetchImpl(inviteDetailsUrl(token), { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) return null;
    return parseInviteDetails(await res.json());
  } catch {
    return null;
  }
}

/** What went wrong with an accept, from the API's stable error codes (PR 1540). */
export type JoinFailure = 'not_found' | 'expired' | 'revoked' | 'mismatch' | 'already_member' | 'unverified' | 'other';

export type JoinResult = { ok: true; workspaceId: string } | { ok: false; failure: JoinFailure };

/**
 * Every coded refusal of `InvitesService.accept` (POST /invites/accept and POST /workspaces with `invite_token`), one entry each.
 * `invite-codes.unit.test.ts` reads the API source and fails when the API raises a code this table lacks (ticket #1402: the unverified
 * one was missing, so the sentence that says what to do showed as a generic failure).
 */
export const INVITE_ERROR_CODES: Record<string, JoinFailure> = {
  invite_not_found: 'not_found',
  invite_expired: 'expired',
  invite_revoked: 'revoked',
  invite_email_mismatch: 'mismatch',
  invite_email_unverified: 'unverified',
  already_a_member: 'already_member',
};
const CODES = INVITE_ERROR_CODES;

export function joinFailureFrom(error: unknown): JoinFailure {
  const code = (error as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' ? (CODES[code] ?? 'other') : 'other';
}

/** The request body of the post-sign-in join: the token and NOTHING that could create a workspace. */
export const joinWorkspaceBody = (token: string) => ({ invite_token: token });

/** The slice of the API client the two accepts use; injectable so a thrown request can be tested. */
export type JoinClient = { POST: (path: never, init: never) => Promise<{ data?: unknown; error?: unknown }> };
const defaultClient = api as unknown as JoinClient;

/**
 * A request that THROWS (`TypeError: Failed to fetch`: offline, API down) is a failed accept like any other, never an uncaught error:
 * the screen's `busy` is reset by the failure path, so the button comes back for a retry. Only the failure kind is kept; the error
 * itself (which can carry the request URL) is neither logged nor echoed.
 */
async function attempt(send: () => Promise<{ data?: unknown; error?: unknown }>, idKey: string): Promise<JoinResult> {
  try {
    const { data, error } = await send();
    if (error) return { ok: false, failure: joinFailureFrom(error) };
    const id = (data as Record<string, unknown> | undefined)?.[idKey];
    return typeof id === 'string' ? { ok: true, workspaceId: id } : { ok: false, failure: 'other' };
  } catch {
    return { ok: false, failure: 'other' };
  }
}

/** After a sign-up or sign-in on the Join screen: the onboarding call, with the token, so it can only join. */
export function joinWithToken(token: string, client: JoinClient = defaultClient): Promise<JoinResult> {
  return attempt(() => client.POST('/api/v1/workspaces' as never, { body: joinWorkspaceBody(token) } as never), 'id');
}

/** Signed in as the invited address: the one click. */
export function acceptInvite(token: string, client: JoinClient = defaultClient): Promise<JoinResult> {
  return attempt(() => client.POST('/api/v1/invites/accept' as never, { body: { token } } as never), 'workspace_id');
}

/**
 * Ticket #1402 — the Join screen's sign-up. The invite token rides on the sign-up body (`inviteSignUpBody`), so the API creates the
 * account already verified: the link was mailed to this address. `signUp` is `authClient.signUp.email`, injected so a test can see
 * exactly what better-auth is handed. The page never calls better-auth's sign-up directly (a guard in `invite-signup.unit.test.ts`).
 */
export function signUpThroughInvite<R>(
  signUp: (body: ReturnType<typeof inviteSignUpBody>) => Promise<R>,
  input: { email: string; password: string; name: string; origin: string; token: string },
): Promise<R> {
  return signUp(
    inviteSignUpBody(
      {
        email: input.email,
        password: input.password,
        name: input.name,
        // the verification email's link lands back here, signed in, still holding the invite
        callbackURL: inviteVerificationCallback(input.origin, input.token),
      },
      input.token,
    ),
  );
}

/**
 * A new verification email for an account that was never verified, whose link lands back on the Join screen holding the invite.
 * `send` is `authClient.sendVerificationEmail`. True when it was sent; a refusal or a request that throws (API down) is false, never
 * an uncaught error, and the error itself (which can carry the request URL) is neither logged nor echoed.
 */
export async function resendInviteVerification(
  send: (body: { email: string; callbackURL: string }) => Promise<{ error?: unknown }>,
  input: { email: string; origin: string; token: string },
): Promise<boolean> {
  try {
    const { error } = await send({ email: input.email, callbackURL: inviteVerificationCallback(input.origin, input.token) });
    return !error;
  } catch {
    return false;
  }
}
