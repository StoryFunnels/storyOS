import { UnprocessableEntityException } from '@nestjs/common';
import { defaultConnectionFetcher } from './types';
import type { ConnectionFetcher, ProviderDescriptor } from './types';

/** The auth JSON shape stored (sealed) for a ClickUp connection: a personal API token (`pk_...`), nothing else. */
export interface ClickUpAuth {
  api_key: string;
}

/** The ONE host the token is ever sent to. The importer's client enforces the same rule on every request (clickup-import/clickup-client.ts). */
export const CLICKUP_API_HOST = 'api.clickup.com';

const WHOAMI_URL = `https://${CLICKUP_API_HOST}/api/v2/user`;

/**
 * ClickUp (ticket #1504): a personal API token the person copies from their own ClickUp settings, checked against `GET /api/v2/user` (one
 * API call). ClickUp wants the token in the Authorization header with NO "Bearer" prefix. Tier A (`api_key`): the person owns the credential,
 * so it works on hosted and self-managed alike with no operator setup. The token is entered ONLY on the StoryOS connection screen; the
 * importer reads it from the sealed connection and never returns it.
 */
export const clickupProvider: ProviderDescriptor = {
  id: 'clickup',
  label: 'ClickUp',
  authKind: 'api_key',
  tier: 'api_key',
  // Only the credential is replaceable; everything else the connection holds is kept.
  keyFields: ['api_key'],
  async healthCheck(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<void> {
    const { api_key } = (auth ?? {}) as Partial<ClickUpAuth>;
    if (!api_key || !api_key.trim()) {
      throw new UnprocessableEntityException('ClickUp connection needs a personal API token');
    }
    const res = await fetcher(WHOAMI_URL, { headers: { authorization: api_key.trim() } });
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`ClickUp token check failed (HTTP ${res.status})`);
    }
  },
};
