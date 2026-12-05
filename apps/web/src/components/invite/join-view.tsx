'use client';

import Link from 'next/link';
import type { FormEvent, ReactNode } from 'react';
import { AuthCard, AuthMethods } from '@/app/(auth)/auth-card';
import { Avatar } from '@/components/ui/avatar';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Quill } from '@/components/quill/quill';
import { cn } from '@/lib/utils';
import type { JoinModel } from '@/lib/invite-screen';

/**
 * Ticket #1302 — the Join screen, drawn from a `JoinModel`. Pure of data fetching and auth so every state renders in a test; the page
 * owns the state and hands this the callbacks. Everything on it comes from the shared kit: AuthCard, Avatar, Button (the one size),
 * Input, Label, and the Quill notice shape the 404 uses. The token is never an input here, so it cannot be drawn.
 */
export function WorkspaceMark({
  name,
  logoUrl,
  showName = true,
}: {
  name: string;
  logoUrl: string | null;
  showName?: boolean;
}) {
  return (
    <div className="mb-5 flex items-center gap-3" data-testid="invite-workspace">
      {/* Ticket #1302 (Otto, Dara's prototype): the name is not repeated beside the logo. Where the headline carries it ("<Inviter>
          invited you to <Workspace>") the 64px logo stands alone, labelled "<Workspace> logo" for a screen reader; where the headline
          does not (expired, used, mismatch) the name sits here. */}
      <span role="img" aria-label={`${name} logo`} className="inline-flex">
        <Avatar userId={name} name={name} image={logoUrl} size={64} />
      </span>
      {showName && <span className="text-prose font-semibold text-ink">{name}</span>}
    </div>
  );
}

export function LockedEmail({ email }: { email: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="invited-email">Email</Label>
      <Input
        id="invited-email"
        type="email"
        readOnly
        value={email}
        aria-describedby="invited-email-hint"
        className="h-11 bg-hover"
      />
      <p id="invited-email-hint" className="m-0 text-label text-muted">
        The invite was sent to this address, so it cannot be changed.
      </p>
    </div>
  );
}

export interface SignedOutFormProps {
  action: string;
  invitedEmail: string;
  /** `new` asks for a name and a new password; `existing` asks only for the password of the account that already exists. */
  mode: 'new' | 'existing';
  name: string;
  password: string;
  onName: (v: string) => void;
  onPassword: (v: string) => void;
  onSubmit: (e: FormEvent) => void;
  busy: boolean;
  error: string | null;
  /**
   * Ticket #1302 (Otto): an error is drawn only AFTER a submit attempt in the current mode. The page resets this when the mode
   * switches, so "the password does not match" never greets someone who has not typed anything yet.
   */
  submitted: boolean;
  forgotHref: string;
  /** Starts Google sign-in; `null` when Google is not configured (no button, no divider). */
  onGoogle: (() => void) | null;
}

export function SignedOutForm(p: SignedOutFormProps) {
  return (
    <AuthMethods onGoogle={p.onGoogle}>
      <form onSubmit={p.onSubmit} className="flex flex-col gap-4">
        <LockedEmail email={p.invitedEmail} />
        {p.mode === 'existing' ? (
          <p className="m-0 text-body text-ink-secondary" role="status">
            You already have a StoryOS account with this email. Enter its password to continue.
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="join-name">Your name</Label>
            <Input
              id="join-name"
              required
              autoComplete="name"
              className="h-11"
              value={p.name}
              onChange={(e) => p.onName(e.target.value)}
            />
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="join-password">
            {p.mode === 'existing' ? 'Password' : 'Choose a password'}
          </Label>
          <Input
            id="join-password"
            type="password"
            required
            minLength={p.mode === 'existing' ? undefined : 8}
            autoComplete={p.mode === 'existing' ? 'current-password' : 'new-password'}
            className="h-11"
            value={p.password}
            onChange={(e) => p.onPassword(e.target.value)}
          />
        </div>
        {p.error && p.submitted && (
          <p className="m-0 text-body text-error" role="alert">
            {p.error}
          </p>
        )}
        <Button type="submit" size="auth" disabled={p.busy}>
          {p.busy ? 'Joining…' : p.action}
        </Button>
        {p.mode === 'existing' && (
          <p className="m-0 text-body text-muted">
            <Link className="inline-block px-1 py-3 text-ink underline" href={p.forgotHref}>
              Forgot password
            </Link>
          </p>
        )}
      </form>
    </AuthMethods>
  );
}

export interface JoinViewProps {
  model: JoinModel;
  signedIn: boolean;
  /** Drawn for `join_signed_out`. */
  signedOutForm?: ReactNode;
  onJoin?: () => void;
  onSwitchAccount?: () => void;
  busy?: boolean;
  /** A sentence under the one-click button after a failed accept. */
  error?: string | null;
  /** Ticket #1402: set when the accept was refused because the address is unverified; draws the resend control under the sentence. */
  verification?: { state: 'idle' | 'sending' | 'sent' | 'failed'; onResend: () => void };
}

export const RESEND_COPY = {
  idle: 'Send a new verification email',
  sending: 'Sending…',
  sent: 'Verification email sent. Open the link in it, then you will be brought back here.',
  failed: 'Could not send the email. Try again.',
} as const;

export function JoinView({
  model,
  signedIn,
  signedOutForm,
  onJoin,
  onSwitchAccount,
  busy = false,
  error = null,
  verification,
}: JoinViewProps) {
  switch (model.kind) {
    case 'loading':
      return (
        <AuthCard title="Workspace invitation">
          <p className="m-0 text-body text-muted" role="status">
            Checking your invite…
          </p>
        </AuthCard>
      );
    case 'joining':
      return (
        <AuthCard title={model.title}>
          <p className="m-0 text-body text-ink-secondary" role="status" aria-live="polite" data-testid="invite-joining">
            {model.body}
          </p>
          <Button type="button" size="auth" disabled aria-disabled="true" className="mt-5">
            Joining…
          </Button>
        </AuthCard>
      );
    case 'unavailable':
      return (
        <AuthCard title={model.title}>
          <p className="m-0 text-body text-ink-secondary" role="alert">
            {model.body}
          </p>
        </AuthCard>
      );
    case 'not_found':
      // The 404's shape (Quill lost, what is true in plain words, the one way on; no shell around it), composed here rather than by
      // editing the shared 404 view, which another open change restructures. A signed-in person has a better way on than the site.
      return (
        <main className="min-h-screen bg-app" data-testid="invite-not-found">
          <div
            className="mx-auto flex max-w-[440px] flex-col items-center gap-2.5 px-4 pb-10 pt-[12vh] text-center"
            data-testid="not-found"
          >
            <Quill
              pose="lost"
              size={120}
              caption="This was an invite once."
              captionClassName="max-w-[160px] text-[16px]"
            />
            <h1 className="m-0 mt-1.5 text-title font-bold leading-[1.25] text-ink">
              {model.title}
            </h1>
            <p className="m-0 text-body text-muted">{model.body}</p>
            <div className="mt-2 flex flex-wrap items-center justify-center gap-3.5">
              <Link
                href={signedIn ? '/' : 'https://storyos.dev'}
                className={cn(buttonVariants({ variant: 'primary', size: 'auth' }))}
              >
                {signedIn ? 'Go to my workspaces' : 'Go to storyos.dev'}
              </Link>
            </div>
          </div>
        </main>
      );
    case 'expired':
    case 'used':
    case 'revoked':
      return (
        <AuthCard title={model.title}>
          <WorkspaceMark name={model.workspaceName} logoUrl={model.logoUrl} />
          <p className="m-0 mb-5 text-body text-ink-secondary">{model.body}</p>
          <Link
            href={signedIn ? '/' : '/login'}
            className={cn(buttonVariants({ variant: 'secondary', size: 'auth' }), 'w-full')}
          >
            {signedIn ? 'Go to my workspaces' : 'Sign in'}
          </Link>
        </AuthCard>
      );
    case 'join_signed_out':
      return (
        <AuthCard title={model.title}>
          <WorkspaceMark name={model.workspaceName} logoUrl={model.logoUrl} showName={false} />
          {signedOutForm}
        </AuthCard>
      );
    case 'join_one_click':
      return (
        <AuthCard title={model.title}>
          <WorkspaceMark name={model.workspaceName} logoUrl={model.logoUrl} showName={false} />
          <div className="flex flex-col gap-4">
            <LockedEmail email={model.invitedEmail} />
            {error && (
              <p className="m-0 text-body text-error" role="alert">
                {error}
              </p>
            )}
            {verification && (
              <div className="flex flex-col gap-2" data-testid="invite-verify">
                {verification.state === 'sent' && (
                  <p className="m-0 text-body text-ink-secondary" role="status">
                    {RESEND_COPY.sent}
                  </p>
                )}
                {verification.state === 'failed' && (
                  <p className="m-0 text-body text-error" role="alert">
                    {RESEND_COPY.failed}
                  </p>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  size="auth"
                  disabled={verification.state === 'sending'}
                  onClick={verification.onResend}
                >
                  {verification.state === 'sending' ? RESEND_COPY.sending : RESEND_COPY.idle}
                </Button>
              </div>
            )}
            <Button type="button" size="auth" disabled={busy} onClick={onJoin}>
              {busy ? 'Joining…' : model.action}
            </Button>
          </div>
        </AuthCard>
      );
    case 'mismatch':
      return (
        <AuthCard title={model.title}>
          <WorkspaceMark name={model.workspaceName} logoUrl={model.logoUrl} />
          <p className="m-0 mb-5 text-body text-ink-secondary" role="alert">
            {model.body}
          </p>
          {error && (
            <p className="m-0 mb-4 text-body text-error" role="alert" data-testid="invite-switch-error">
              {error}
            </p>
          )}
          <Button type="button" size="auth" onClick={onSwitchAccount} disabled={busy}>
            {model.switchLabel}
          </Button>
        </AuthCard>
      );
  }
}
