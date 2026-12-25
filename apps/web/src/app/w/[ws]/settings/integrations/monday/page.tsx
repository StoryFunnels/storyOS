'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ProviderConnectionCard, ProviderPageHeader } from '@/components/settings/provider-card';
import { SetupDisclosure } from '@/components/settings/setup-disclosure';
import { IntegrationSetupGuide } from '@/components/integration-setup-guide';
import { MondayImport } from '@/components/settings/monday-import';

interface Connection {
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/**
 * Ticket #1506 (web half) — monday.com: the connection card, then the whole import (choose, preview, import, report) on the same page,
 * the same shape as ClickUp's. The personal API token is entered on the card's own dialog and nowhere else: the import never holds it.
 * The key steps wait under the shared setup disclosure (ticket #1221): open until it is connected, closed after.
 */
export default function MondayIntegrationPage() {
  const { ws } = useParams<{ ws: string }>();
  const connections = useQuery({
    queryKey: ['connections', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { data: Connection[] }).data;
    },
  });
  const connected = Boolean(connections.data?.some((c) => c.provider === 'monday' && c.status === 'active'));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-[18px] p-4 sm:p-8">
      <ProviderPageHeader ws={ws} id="monday" />
      <ProviderConnectionCard ws={ws} id="monday" />
      <SetupDisclosure label="monday.com" connected={connected}>
        <IntegrationSetupGuide
          steps={[
            {
              label: 'Get your personal API token in monday.com',
              description: 'Copy your personal API token from monday.com (the link under these steps shows where). It can read whatever you can read. It is only read, never written.',
              complete: connected,
            },
            {
              label: 'Connect monday.com',
              description: 'Paste the token into Connect monday.com above. It is entered only there and never leaves StoryOS; it is not shown again.',
              complete: connected,
            },
            {
              label: 'Preview, then import',
              description: 'Choose the workspaces and boards below and preview them. Nothing is written until you press Import.',
              complete: false,
            },
          ]}
        />
        <p className="mt-2 text-label text-muted">
          <a href="https://developer.monday.com/api-reference/docs/authentication" target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">monday.com&apos;s help</a> shows where to find your token.
        </p>
      </SetupDisclosure>
      <MondayImport ws={ws} />
    </div>
  );
}
