import { UnprocessableEntityException } from '@nestjs/common';
import { defaultConnectionFetcher } from './types';
import type { ConnectionFetcher, ProviderDescriptor } from './types';

/** The auth JSON shape stored (sealed) for a Trello connection: the person's own API key and token, nothing else. */
export interface TrelloAuth {
  api_key: string;
  token: string;
}

/** The ONE host the API key and token are sent to for API calls. A file download may also go to `trello.com` (trello-import/trello-files.ts); no other host ever sees them. */
export const TRELLO_API_HOST = 'api.trello.com';

const WHOAMI_URL = `https://${TRELLO_API_HOST}/1/members/me?fields=username`;

/** Trello's header form of the credential (developer.atlassian.com/cloud/trello, Authorization): used instead of the query form so the credential is never part of a URL. */
export const trelloAuthorization = (auth: TrelloAuth): string => `OAuth oauth_consumer_key="${auth.api_key.trim()}", oauth_token="${auth.token.trim()}"`;

/**
 * Trello (ticket #1490): the person's own API key and token, made in their own Trello account, checked against `GET /1/members/me` (one API
 * call). Tier A (`api_key`): the person owns the credential, so it works on hosted and self-managed alike with no operator setup and no Trello
 * app registered by StoryOS. Both values are entered ONLY on the StoryOS connection screen; the importer reads them from the sealed connection,
 * never returns them, and deletes the connection when the import ends.
 */
export const trelloProvider: ProviderDescriptor = {
  id: 'trello',
  label: 'Trello',
  authKind: 'api_key',
  tier: 'api_key',
  keyFields: ['api_key', 'token'],
  async healthCheck(auth: unknown, fetcher: ConnectionFetcher = defaultConnectionFetcher): Promise<void> {
    const { api_key, token } = (auth ?? {}) as Partial<TrelloAuth>;
    if (!api_key || !api_key.trim() || !token || !token.trim()) {
      throw new UnprocessableEntityException('Trello connection needs an API key and a token');
    }
    const res = await fetcher(WHOAMI_URL, { headers: { authorization: trelloAuthorization({ api_key, token }) } });
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`Trello key and token check failed (HTTP ${res.status})`);
    }
  },
};
