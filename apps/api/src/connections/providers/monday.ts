import { UnprocessableEntityException } from '@nestjs/common';
import { defaultConnectionFetcher } from './types';
import type { ConnectionFetcher, ProviderDescriptor } from './types';

/** The auth JSON shape stored (sealed) for a monday.com connection: a personal API token, nothing else. */
export interface MondayAuth {
  api_key: string;
}

/** The ONE host the token is ever sent to. The importer's client enforces the same rule on every request (monday-import/monday-client.ts). */
export const MONDAY_API_HOST = 'api.monday.com';

/**
 * The API version the importer asks for, in the `API-Version` header (required on every request, developer.monday.com, API versioning).
 * Checked 2026-12-24: 2026-10 is the CURRENT version, 2026-07 is in maintenance, 2027-01 is a release candidate; each version stays stable
 * at least six months and a deprecation is announced six months ahead. Move this when 2026-10 leaves "current" and re-read the answers the
 * importer depends on (test/fixtures/monday/README.md).
 */
export const MONDAY_API_VERSION = '2026-10';

const WHOAMI_URL = `https://${MONDAY_API_HOST}/v2`;

/**
 * monday.com (ticket #1506): a personal API token the person copies from their own monday.com account (profile picture, Developers, My
 * access tokens), checked with one `me` query. monday wants the token bare in the Authorization header. Tier A (`api_key`): the person owns
 * the credential, so it works on hosted and self-managed alike with no operator setup. The token is entered ONLY on the StoryOS connection
 * screen; the importer reads it from the sealed connection and never returns it.
 */
export const mondayProvider: ProviderDescriptor = {
  id: 'monday',
  label: 'monday.com',
  authKind: 'api_key',
  tier: 'api_key',
  // Only the credential is replaceable; everything else the connection holds is kept.
  keyFields: ['api_key'],
  async healthCheck(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<void> {
    const { api_key } = (auth ?? {}) as Partial<MondayAuth>;
    if (!api_key || !api_key.trim()) {
      throw new UnprocessableEntityException('monday.com connection needs a personal API token');
    }
    const res = await fetcher(WHOAMI_URL, {
      method: 'POST',
      headers: { authorization: api_key.trim(), 'api-version': MONDAY_API_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ me { id } }' }),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`monday.com token check failed (HTTP ${res.status})`);
    }
    // monday answers GraphQL errors with HTTP 200 as well: a body with `errors` and no `me` is a token that does not work.
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const me = (body as { data?: { me?: { id?: unknown } | null } } | null)?.data?.me;
    if (!me || me.id === undefined || me.id === null) {
      throw new UnprocessableEntityException('monday.com did not accept the token');
    }
  },
};
