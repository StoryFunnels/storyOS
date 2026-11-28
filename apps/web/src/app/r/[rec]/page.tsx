'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useSession } from '@/lib/auth-client';
import { sessionVerdict } from '@/lib/session-state';
import { entityQueryOptions, entityState } from '@/lib/entity-state';
import { loginPathFor } from '@/lib/return-to';
import { isRecordIdSegment, locatedRecordHref } from '@/lib/record-link';
import type { LocatedRecord } from '@/lib/record-link';
import { buttonVariants } from '@/components/ui/button';
import { ViewQueryError } from '@/components/views/query-error';
import { SessionUnavailable } from '@/components/session-unavailable';
import { cn } from '@/lib/utils';

/**
 * Ticket #1394 — `/r/<recordId>`, the link comment emails, record-changed emails and Slack messages carry. It names no workspace and no
 * database, and had no page, so every one of those links opened a 404.
 *
 * The page is a door: signed out, it goes through sign-in and comes back (the `next=` path from the workspace layout); signed in, the API
 * says where the record lives and this replaces itself with the record's own page, `?comment=` and all.
 *
 * It answers "this is not open to you" in one voice. A record that was deleted, one in a space the person cannot see, one that never
 * existed and a link with a mangled id all show the same message, because telling them apart tells a stranger which records exist. A
 * request that FAILED (the API unreachable) says so and offers a retry instead: that is not a statement about the record.
 */
export default function OpenRecordByIdPage() {
  const { rec } = useParams<{ rec: string }>();
  const router = useRouter();
  const { data: session, isPending, error: sessionError, refetch: refetchSession } = useSession();
  const verdict = sessionVerdict({ data: session, isPending, error: sessionError });
  const wellFormed = isRecordIdSegment(rec);

  const query = useQuery({
    queryKey: ['record-locate', rec],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/records/{recordId}/locate', { params: { path: { recordId: rec } } } as never);
      if (error) throw error;
      return data as unknown as LocatedRecord;
    },
    enabled: verdict === 'authed' && wellFormed,
    ...entityQueryOptions,
  });

  useEffect(() => {
    if (verdict === 'signed_out') {
      router.replace(loginPathFor(`${window.location.pathname}${window.location.search}${window.location.hash}`));
    }
  }, [verdict, router]);

  const located = query.data;
  const href = located ? locatedRecordHref(located, typeof window === 'undefined' ? '' : window.location.search, typeof window === 'undefined' ? '' : window.location.hash) : null;
  useEffect(() => {
    if (href) router.replace(href);
  }, [href, router]);

  if (verdict === 'unavailable') {
    return (
      <main className="flex min-h-screen">
        <SessionUnavailable retry={() => void refetchSession()} />
      </main>
    );
  }

  const state = entityState(query);
  if (verdict === 'authed' && !wellFormed) return <RecordUnavailable />;
  if (verdict === 'authed' && (state.kind === 'gone' || (located && !href))) return <RecordUnavailable />;
  if (verdict === 'authed' && state.kind === 'failed') return <ViewQueryError error={state.error} onRetry={() => void query.refetch()} />;
  return <main className="flex min-h-screen items-center justify-center text-muted">Opening record…</main>;
}

function RecordUnavailable() {
  return (
    <main className="mx-auto flex min-h-screen max-w-[440px] flex-col items-center justify-center gap-2.5 px-4 text-center" data-testid="record-unavailable">
      <h1 className="m-0 text-title font-bold leading-[1.25] text-ink">We couldn’t open this record</h1>
      <p className="m-0 text-body text-muted">It may have been deleted, or you may not have access to it. Ask the person who shared the link.</p>
      <Link href="/" className={cn(buttonVariants({ variant: 'primary' }), 'mt-2')}>
        Go home
      </Link>
    </main>
  );
}
