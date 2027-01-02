import { UnprocessableEntityException } from '@nestjs/common';
import { defaultConnectionFetcher } from './types';
import type { ConnectionFetcher, ProviderDescriptor } from './types';

/** The auth JSON shape stored (sealed) for an Asana connection: a personal access token, nothing else. */
export interface AsanaAuth {
  api_key: string;
}

/** The ONE host the token is ever sent to. The importer's client enforces the same rule on every request (asana-import/asana-client.ts). */
export const ASANA_API_HOST = 'app.asana.com';

const WHOAMI_URL = `https://${ASANA_API_HOST}/api/1.0/users/me?opt_fields=name`;

/**
 * Asana (ticket #1505): a personal access token the person makes in their own Asana developer console, checked against `GET /users/me` (one
 * API call). Asana wants it as `Authorization: Bearer <token>`. Tier A (`api_key`): the person owns the credential, so it works on hosted and
 * self-managed alike with no operator setup. Asana documents the token as opaque, so its format is NOT validated here. The token is entered
 * ONLY on the StoryOS connection screen; the importer reads it from the sealed connection and never returns it.
 */
export const asanaProvider: ProviderDescriptor = {
  id: 'asana',
  label: 'Asana',
  authKind: 'api_key',
  tier: 'api_key',
  keyFields: ['api_key'],
  async healthCheck(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<void> {
    const { api_key } = (auth ?? {}) as Partial<AsanaAuth>;
    if (!api_key || !api_key.trim()) {
      throw new UnprocessableEntityException('Asana connection needs a personal access token');
    }
    const res = await fetcher(WHOAMI_URL, { headers: { authorization: `Bearer ${api_key.trim()}` } });
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`Asana token check failed (HTTP ${res.status})`);
    }
  },
};
