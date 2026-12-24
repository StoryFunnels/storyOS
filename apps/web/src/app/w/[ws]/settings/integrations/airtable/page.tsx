'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ProviderConnectionCard, ProviderPageHeader } from '@/components/settings/provider-card';
import { SetupDisclosure } from '@/components/settings/setup-disclosure';
import { IntegrationSetupGuide } from '@/components/integration-setup-guide';
import { AirtableImport } from '@/components/settings/airtable-import';

interface Connection {
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/**
 * Ticket #548 — Airtable: the connection card, then the whole import (choose, preview, import, report) on the same page, because
 * the connection is only ever for the import and an admin who has just pasted a token should see the next step under it.
 * The token steps wait under the shared setup disclosure (ticket #1221): open until it is connected, closed after.
 */
export default function AirtableIntegrationPage() {
  const { ws } = useParams<{ ws: string }>();
  const connections = useQuery({
    queryKey: ['connections', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { data: Connection[] }).data;
    },
  });
  const connected = Boolean(connections.data?.some((c) => c.provider === 'airtable' && c.status === 'active'));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-[18px] p-4 sm:p-8">
      <ProviderPageHeader ws={ws} id="airtable" />
      <ProviderConnectionCard ws={ws} id="airtable" />
      <SetupDisclosure label="Airtable" connected={connected}>
        <IntegrationSetupGuide
          steps={[
            {
              label: 'Create a token in Airtable',
              description: 'A personal access token with the scopes schema.bases:read and data.records:read, with access to the bases you want to move. It is read-only.',
              complete: connected,
            },
            {
              label: 'Connect Airtable',
              description: 'Paste the token into Connect Airtable above. It is entered only here and never leaves StoryOS.',
              complete: connected,
            },
            {
              label: 'Preview, then import',
              description: 'Choose the bases below and preview them. Nothing is written until you press Import.',
              complete: false,
            },
          ]}
        />
      </SetupDisclosure>
      <AirtableImport ws={ws} />
    </div>
  );
}
