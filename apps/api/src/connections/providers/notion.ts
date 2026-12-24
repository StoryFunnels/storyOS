import { UnprocessableEntityException } from '@nestjs/common';
import { defaultConnectionFetcher } from './types';
import type { ConnectionFetcher, ProviderDescriptor } from './types';

/** The auth JSON shape stored (sealed) for a Notion connection: an internal integration token (`secret_...` or `ntn_...`), nothing else. */
export interface NotionAuth {
  api_key: string;
}

/** The ONE host the token is ever sent to. The importer's client enforces the same rule on every request (notion-import/notion-client.ts). */
export const NOTION_API_HOST = 'api.notion.com';

/** The API version the importer was written against (Notion's published `2022-06-28`). Sent on every request, the health check included. */
export const NOTION_VERSION = '2022-06-28';

const ME_URL = `https://${NOTION_API_HOST}/v1/users/me`;

/**
 * Notion (ticket #258): an INTERNAL INTEGRATION token the person makes on Notion's own integrations page (read content, read user
 * information including email addresses) and shares the pages and databases with, checked against `GET /v1/users/me` (one API call, needs no
 * capability). Tier A (`api_key`): the person owns the credential, so it works on hosted and self-managed alike with no operator setup. The
 * token is entered ONLY on the StoryOS connection screen; the importer reads it from the sealed connection and never returns it.
 */
export const notionProvider: ProviderDescriptor = {
  id: 'notion',
  label: 'Notion',
  authKind: 'api_key',
  tier: 'api_key',
  // Only the credential is replaceable; everything else the connection holds is kept.
  keyFields: ['api_key'],
  async healthCheck(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<void> {
    const { api_key } = (auth ?? {}) as Partial<NotionAuth>;
    if (!api_key || !api_key.trim()) {
      throw new UnprocessableEntityException('Notion connection needs an internal integration token');
    }
    const res = await fetcher(ME_URL, { headers: { authorization: `Bearer ${api_key.trim()}`, 'notion-version': NOTION_VERSION } });
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`Notion token check failed (HTTP ${res.status})`);
    }
  },
};
