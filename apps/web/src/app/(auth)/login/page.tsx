'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { safeNextPath } from '@/lib/safe-next';
import { authSwitchHref, oauthResumeUrl } from '@/lib/oauth-resume';
import { withNext, withReturnPath } from '@/lib/return-to';
import { inviteJoinPath, inviteTokenFromNext } from '@/lib/invite-join';
import { Suspense, useEffect, useRef, useState } from 'react';
import posthog from 'posthog-js';
import { useQuery } from '@tanstack/react-query';
import { authClient, useSession } from '@/lib/auth-client';
import { api, API_URL } from '@/lib/api';
import { AuthCard, AuthMethods } from '../auth-card';
import { Button } from '@/components/ui/button';
import { GOOGLE_NEW_USER_CALLBACK, GOOGLE_RETURNING_CALLBACK } from '@/lib/funnel';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawNext = searchParams.get('next');
  // Ticket #1407: a connector's authorize request has no `next`; the request itself is what resumes the flow once there is a session.
  const resume = oauthResumeUrl(searchParams.toString(), API_URL);
  const nextUrl = safeNextPath(rawNext); // #1052: same-site paths only
  // Ticket #1302 — an invite never sees this generic form: the Join screen signs in or creates the account and joins in one action.
  const inviteToken = inviteTokenFromNext(rawNext);
  useEffect(() => {
    if (inviteToken) router.replace(inviteJoinPath(inviteToken));
  }, [inviteToken, router]);
  const { data: session } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const providers = useQuery({
    queryKey: ['auth-providers'],
    queryFn: async () => (await api.GET('/api/v1/auth/providers')).data as { providers: string[] },
  });

  // #818 — NOT captured here: a click is not a login (the visitor can abandon the consent screen). The event fires on the
  // redirect back, in AuthEventBeacon, as user_logged_in for a returning account and user_signed_up for a new one.
  const onGoogle = () => {
    void authClient.signIn.social({
      provider: 'google',
      callbackURL: withReturnPath(GOOGLE_RETURNING_CALLBACK, nextUrl), // #1394
      newUserCallbackURL: withReturnPath(GOOGLE_NEW_USER_CALLBACK, nextUrl),
    });
  };

  // Ticket #1407: one jump, whichever of "the session appeared" and "the form finished" gets there first.
  const left = useRef(false);
  const leave = () => {
    if (left.current) return;
    left.current = true;
    if (resume) window.location.assign(resume);
    else router.replace(nextUrl);
  };
  useEffect(() => {
    if (session) leave();
  }, [session]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = await authClient.signIn.email({ email, password });
    setBusy(false);
    if (result.error) setError(result.error.message ?? 'Sign-in failed');
    else {
      posthog.capture('user_logged_in', { method: 'email' });
      leave();
    }
  }

  return (
    <AuthCard title="Sign in to StoryOS">
      <AuthMethods onGoogle={providers.data?.providers.includes('google') ? onGoogle : null}>
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              type="email"
              required
              className="h-11"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              required
              className="h-11"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          {error && <p className="text-body text-error">{error}</p>}
          <Button type="submit" size="auth" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
      </AuthMethods>
      {/* #707 — same tap-target fix as signup's "Sign in" link; py-3 pads each
          toward the 44px guideline without redesigning this line. */}
      <p className="mt-4 text-body text-muted">
        No account?{' '}
        <Link className="inline-block px-1 py-3 text-ink underline" href={authSwitchHref('/signup', searchParams.toString(), withNext('/signup', nextUrl))}>
          Sign up
        </Link>
        {' · '}
        <Link className="inline-block px-1 py-3 text-ink underline" href="/reset">
          Forgot password
        </Link>
      </p>
    </AuthCard>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
