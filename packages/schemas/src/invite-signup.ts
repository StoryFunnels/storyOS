/**
 * Ticket #1402 — the one place the invite token's name on the email sign-up body is spelled.
 *
 * The Join screen registers the invited address THROUGH the invite link, and the API (auth.ts, `inviteTokenVouchesFor`) then creates
 * that account already verified, because the link was mailed to exactly that address. The web writes the token under this name and
 * the API reads it under the same constant; before this they were two string literals in two apps, the web's was missing for weeks,
 * and every invite sign-up went out unverified and was refused at Join with `invite_email_unverified`.
 */
export const INVITE_SIGNUP_TOKEN_FIELD = 'invite_token';

/** What better-auth's email sign-up is given from the Join screen: the ordinary body plus the invite token. */
export interface InviteSignUpBody {
  email: string;
  password: string;
  name: string;
  callbackURL: string;
  [INVITE_SIGNUP_TOKEN_FIELD]: string;
}

export function inviteSignUpBody(
  body: { email: string; password: string; name: string; callbackURL: string },
  token: string,
): InviteSignUpBody {
  return { ...body, [INVITE_SIGNUP_TOKEN_FIELD]: token };
}
