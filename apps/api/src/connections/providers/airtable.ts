import { UnprocessableEntityException } from '@nestjs/common';
import { defaultConnectionFetcher } from './types';
import type { ConnectionFetcher, ProviderDescriptor } from './types';

/** The auth JSON shape stored (sealed) for an Airtable connection: a Personal Access Token, nothing else. */
export interface AirtableAuth {
  api_key: string;
}

/** The ONE host the token is ever sent to. The importer's client enforces the same rule on every request (airtable-import/airtable-client.ts). */
export const AIRTABLE_API_HOST = 'api.airtable.com';

const WHOAMI_URL = `https://${AIRTABLE_API_HOST}/v0/meta/whoami`;

/**
 * Airtable (ticket #548): a Personal Access Token the person makes on Airtable's own token page with two scopes only (`schema.bases:read`
 * and `data.records:read`), checked against `GET /v0/meta/whoami`, which needs no scope and costs one API call. Tier A (`api_key`): the
 * person owns the credential, so it works on hosted and self-managed alike with no operator setup. The token is entered ONLY on the
 * StoryOS connection screen; the importer reads it from the sealed connection and never returns it.
 */
export const airtableProvider: ProviderDescriptor = {
  id: 'airtable',
  label: 'Airtable',
  authKind: 'api_key',
  tier: 'api_key',
  // Only the credential is replaceable; everything else the connection holds is kept.
  keyFields: ['api_key'],
  async healthCheck(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<void> {
    const { api_key } = (auth ?? {}) as Partial<AirtableAuth>;
    if (!api_key || !api_key.trim()) {
      throw new UnprocessableEntityException('Airtable connection needs a personal access token');
    }
    const res = await fetcher(WHOAMI_URL, { headers: { authorization: `Bearer ${api_key.trim()}` } });
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`Airtable token check failed (HTTP ${res.status})`);
    }
  },
};
