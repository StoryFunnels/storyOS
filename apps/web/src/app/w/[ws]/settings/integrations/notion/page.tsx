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
              label: 'Make an internal integration in Notion',
              description: 'In Notion, open Settings, then Connections, then Develop or manage integrations, and make a new internal integration for your workspace. Under its capabilities allow reading content and reading user information including email addresses (so people can be matched to members). Copy its token.',
              complete: connected,
            },
            {
              label: 'Connect Notion',
              description: 'Paste the token into Connect Notion above. It is entered only there and never leaves StoryOS; it is not shown again.',
              complete: connected,
            },
            {
              label: 'Share pages with the integration',
              description: 'The integration only sees what is shared with it. In Notion, open a page or database, open the ••• menu, choose Connections and add the integration. Then choose what to bring below.',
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
