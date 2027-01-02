'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ProviderConnectionCard, ProviderPageHeader } from '@/components/settings/provider-card';
import { SetupDisclosure } from '@/components/settings/setup-disclosure';
import { IntegrationSetupGuide } from '@/components/integration-setup-guide';
import { AsanaImport } from '@/components/settings/asana-import';

interface Connection {
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/**
 * Ticket #1505 (web half) — Asana: the connection card, then the whole import (choose, preview, import, report) on the same page,
 * the same shape as ClickUp's. The personal access token is entered on the card's own dialog and nowhere else: the import never holds it.
 * The key steps wait under the shared setup disclosure (ticket #1221): open until it is connected, closed after.
 */
export default function AsanaIntegrationPage() {
  const { ws } = useParams<{ ws: string }>();
  const connections = useQuery({
    queryKey: ['connections', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { data: Connection[] }).data;
    },
  });
  const connected = Boolean(connections.data?.some((c) => c.provider === 'asana' && c.status === 'active'));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-[18px] p-4 sm:p-8">
      <ProviderPageHeader ws={ws} id="asana" />
      <ProviderConnectionCard ws={ws} id="asana" />
      <SetupDisclosure label="Asana" connected={connected}>
        <IntegrationSetupGuide
          steps={[
            {
              label: 'Make a personal access token in Asana',
              description: 'Make a personal access token in Asana (the link under these steps shows how). It can read whatever you can read. It is only read, never written.',
              complete: connected,
            },
            {
              label: 'Connect Asana',
              description: 'Paste the token into Connect Asana above. It is entered only there and never leaves StoryOS; it is not shown again.',
              complete: connected,
            },
            {
              label: 'Preview, then import',
              description: 'Choose the workspaces, teams and projects below and preview them. Nothing is written until you press Import.',
              complete: false,
            },
          ]}
        />
        <p className="mt-2 text-label text-muted">
          <a href="https://developers.asana.com/docs/personal-access-token" target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">Asana&apos;s help</a> shows how to make a token.
        </p>
      </SetupDisclosure>
      <AsanaImport ws={ws} />
    </div>
  );
}
