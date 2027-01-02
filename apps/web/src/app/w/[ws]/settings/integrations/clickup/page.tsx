'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ProviderConnectionCard, ProviderPageHeader } from '@/components/settings/provider-card';
import { SetupDisclosure } from '@/components/settings/setup-disclosure';
import { IntegrationSetupGuide } from '@/components/integration-setup-guide';
import { ClickUpImport } from '@/components/settings/clickup-import';

interface Connection {
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/**
 * Ticket #1504 (web half) — ClickUp: the connection card, then the whole import (choose, preview, import, report) on the same page,
 * the same shape as Airtable's. The API key is entered on the card's own dialog and nowhere else: the import never holds it.
 * The key steps wait under the shared setup disclosure (ticket #1221): open until it is connected, closed after.
 */
export default function ClickUpIntegrationPage() {
  const { ws } = useParams<{ ws: string }>();
  const connections = useQuery({
    queryKey: ['connections', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { data: Connection[] }).data;
    },
  });
  const connected = Boolean(connections.data?.some((c) => c.provider === 'clickup' && c.status === 'active'));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-[18px] p-4 sm:p-8">
      <ProviderPageHeader ws={ws} id="clickup" />
      <ProviderConnectionCard ws={ws} id="clickup" />
      <SetupDisclosure label="ClickUp" connected={connected}>
        <IntegrationSetupGuide
          steps={[
            {
              label: 'Make a personal API token in ClickUp',
              description: 'In ClickUp, open your avatar, Settings, then Apps, and generate a personal API token. It starts with pk_ and can read whatever you can read. It is only read, never written.',
              complete: connected,
            },
            {
              label: 'Connect ClickUp',
              description: 'Paste the token into Connect ClickUp above. It is entered only there and never leaves StoryOS; it is not shown again.',
              complete: connected,
            },
            {
              label: 'Preview, then import',
              description: 'Choose the spaces, folders and lists below and preview them. Nothing is written until you press Import.',
              complete: false,
            },
          ]}
        />
      </SetupDisclosure>
      <ClickUpImport ws={ws} />
    </div>
  );
}
