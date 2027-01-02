'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ProviderConnectionCard, ProviderPageHeader } from '@/components/settings/provider-card';
import { SetupDisclosure } from '@/components/settings/setup-disclosure';
import { IntegrationSetupGuide } from '@/components/integration-setup-guide';
import { TrelloImport } from '@/components/settings/trello-import';

interface Connection {
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/**
 * Ticket #1491 — Trello: the connection card, then the whole import (choose, preview, import, report) on the same page, because
 * the connection is only ever for the import and an admin who has just pasted a key and token should see the next step under it.
 * The key and token steps wait under the shared setup disclosure (ticket #1221): open until it is connected, closed after.
 */
export default function TrelloIntegrationPage() {
  const { ws } = useParams<{ ws: string }>();
  const connections = useQuery({
    queryKey: ['connections', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { data: Connection[] }).data;
    },
  });
  const connected = Boolean(connections.data?.some((c) => c.provider === 'trello' && c.status === 'active'));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-[18px] p-4 sm:p-8">
      <ProviderPageHeader ws={ws} id="trello" />
      <ProviderConnectionCard ws={ws} id="trello" />
      <SetupDisclosure label="Trello" connected={connected}>
        <IntegrationSetupGuide
          steps={[
            {
              label: 'Make an API key and a token in Trello',
              description: 'On trello.com/power-ups/admin create a Power-Up to get an API key, then authorize it to get a token with read access. Use the Trello account that owns the boards. Both are read-only.',
              complete: connected,
            },
            {
              label: 'Connect Trello',
              description: 'Paste the key and the token into Connect Trello above. They are entered only here. StoryOS deletes them when the import ends.',
              complete: connected,
            },
            {
              label: 'Preview, then import',
              description: 'Choose the boards below and preview them. Nothing is written until you press Import.',
              complete: false,
            },
          ]}
        />
      </SetupDisclosure>
      <TrelloImport ws={ws} />
    </div>
  );
}
