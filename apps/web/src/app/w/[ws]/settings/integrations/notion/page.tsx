'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ProviderConnectionCard, ProviderPageHeader } from '@/components/settings/provider-card';
import { SetupDisclosure } from '@/components/settings/setup-disclosure';
import { IntegrationSetupGuide } from '@/components/integration-setup-guide';
import { NotionImport } from '@/components/settings/notion-import';

interface Connection {
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/**
 * Ticket #258 (web half) — Notion: the connection card, then the whole import (choose, preview, import, report) on the same page,
 * the same shape as ClickUp's. The integration token is entered on the card's own dialog and nowhere else: the import never holds it.
 * The key steps wait under the shared setup disclosure (ticket #1221): open until it is connected, closed after.
 */
export default function NotionIntegrationPage() {
  const { ws } = useParams<{ ws: string }>();
  const connections = useQuery({
    queryKey: ['connections', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { data: Connection[] }).data;
    },
  });
  const connected = Boolean(connections.data?.some((c) => c.provider === 'notion' && c.status === 'active'));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-[18px] p-4 sm:p-8">
      <ProviderPageHeader ws={ws} id="notion" />
      <ProviderConnectionCard ws={ws} id="notion" />
      <SetupDisclosure label="Notion" connected={connected}>
        <IntegrationSetupGuide
          steps={[
            {
              label: 'Make a connection in Notion',
              description: 'Make a new internal connection for your workspace (Notion\'s help shows where). Allow it "Read content" and "Read user info (including email)", so people can be matched to members. Copy its token.',
              complete: connected,
            },
            {
              label: 'Connect Notion',
              description: 'Paste the token into Connect Notion above. It is entered only there and never leaves StoryOS; it is not shown again.',
              complete: connected,
            },
            {
              label: 'Share pages with the connection',
              description: 'The steps are under "Choose what to import" below.',
              complete: false,
            },
            {
              label: 'Preview, then import',
              description: 'Choose the databases and pages below and preview them. Nothing is written until you press Import.',
              complete: false,
            },
          ]}
        />
      </SetupDisclosure>
      <NotionImport ws={ws} />
    </div>
  );
}
