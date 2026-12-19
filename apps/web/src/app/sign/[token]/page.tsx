import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import type { SignerPage } from '@storyos/schemas';
import { SERVER_API_URL } from '@/lib/api';
import { fetchPublicJson } from '@/lib/public-fetch';
import { SignerClient } from './sign-client';
import { signerForwardHeaders } from './forward-headers';

/**
 * Ticket #1440 — the signer's page, public and account-free. A SERVER component like the other public pages: the link is resolved
 * here, so a revoked, expired, rotated or forged one is a real HTTP 404 with the shared page (`./not-found.tsx`), identical for every
 * way a link can be dead (the API gives them all one 404 on purpose), and a failed load throws to `./error.tsx`, a retry.
 * The audit trail's "opened" event must carry the SIGNER's address and device, not this server's (ticket #1467), so the browser's
 * are forwarded on this one server-side call (`./forward-headers.ts`); every later call is made by the browser itself.
 * The first response carries nothing of the terms: who is asking, what it is called, and which step this signer is on.
 */
export const metadata: Metadata = { title: 'Sign', robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default async function SignPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const page = await fetchPublicJson<SignerPage>(`${SERVER_API_URL}/api/v1/public/sign/${encodeURIComponent(token)}`, signerForwardHeaders(await headers()));
  if (!page) notFound();
  return <SignerClient token={token} initial={page} />;
}
