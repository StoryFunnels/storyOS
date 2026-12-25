import { TRELLO_API_HOST, trelloAuthorization } from '../connections/providers/trello';
import type { TrelloAuth } from '../connections/providers/trello';
import type { RemoteFileFailure, RemoteFilePolicy } from '../files/remote-file-fetch';

/**
 * Ticket #1490 - Trello's rule for the shared file fetch (files/remote-file-fetch.ts).
 *
 * THE CREDENTIAL RULE: the Trello key and token go ONLY to Trello's own hosts, `trello.com` and `api.trello.com`, which is where an uploaded
 * attachment's address points (`https://trello.com/1/cards/<card>/attachments/<id>/download/<name>`). `headersFor` is asked once per request
 * with that request's own address, so a redirect hop to anything else (Trello answers a download with a hop to its object storage) is requested
 * WITHOUT the credential. Which addresses may be requested at all is `allowFirst`: https, no user or password, the default port, and one of the
 * three hosts below. Trello's documentation does not say how a download from trello.com is authorised; the header form is what the importer
 * sends, and test/fixtures/trello/README.md lists this as unverified against the live service.
 */
const CREDENTIAL_HOSTS = new Set(['trello.com', TRELLO_API_HOST]);
/** The object storage Trello has served uploaded files from. Allowed as a first address (an old attachment can still point at it) but NEVER given a credential. */
const FILE_ONLY_HOSTS = new Set(['trello-attachments.s3.amazonaws.com']);

export const isTrelloCredentialHost = (hostname: string): boolean => CREDENTIAL_HOSTS.has(hostname.toLowerCase());
export const isTrelloFileHost = (hostname: string): boolean => isTrelloCredentialHost(hostname) || FILE_ONLY_HOSTS.has(hostname.toLowerCase());

const parse = (raw: string): URL | null => {
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
};

export function trelloFilePolicy(auth: TrelloAuth): RemoteFilePolicy {
  return {
    allowFirst(rawUrl: string): boolean {
      const u = parse(rawUrl);
      return u !== null && u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443') && isTrelloFileHost(u.hostname);
    },
    headersFor(url: string): Record<string, string> {
      const u = parse(url);
      const base = { accept: '*/*', 'user-agent': 'StoryOS-TrelloFileCopy/1' };
      return u !== null && u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443') && isTrelloCredentialHost(u.hostname)
        ? { ...base, authorization: trelloAuthorization(auth) }
        : base;
    },
  };
}

/** The words the report uses for a file that did not come across (fixed set: nothing the other side answered is quoted). */
export const FILE_FAILURE_WORDS: Record<RemoteFileFailure, string> = {
  unauthorized: 'Trello refused the key and token for this file (HTTP 401)',
  forbidden: 'Trello does not allow this key and token to download this file (HTTP 403)',
  not_found: 'the file is no longer at its Trello address',
  too_large: 'the file is larger than StoryOS accepts for an attachment',
  rate_limited: 'Trello asked to slow down and did not recover',
  redirect_refused: 'the file address redirected somewhere that is not allowed',
  blocked_address: 'the file address is not one of Trello\'s file hosts',
  network: 'the file host did not answer',
  http_error: 'the file host answered with an error',
};
