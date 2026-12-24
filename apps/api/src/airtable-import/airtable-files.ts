import type { RemoteFileFailure, RemoteFilePolicy } from '../files/remote-file-fetch';

/**
 * Ticket #548 - Airtable's rule for the shared file fetch (files/remote-file-fetch.ts). Airtable serves an attachment from its own file hosts
 * on a signed address that stops working after about two hours, so the importer copies each file into StoryOS as it reads the record, and
 * never keeps the link.
 *
 * THE CREDENTIAL RULE, the plainest one there is: NO REQUEST FOR A FILE EVER CARRIES THE AIRTABLE TOKEN. The address is signed; the token
 * is not needed and must not travel to a file host. `headersFor` has no Authorization branch at all, so there is no address (a redirect hop
 * included) for which a credential could be added. Which addresses may be requested is `allowFirst`: https, and Airtable's own file hosts.
 */
export function isAirtableFileHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'dl.airtable.com' || h === 'airtableusercontent.com' || h.endsWith('.airtableusercontent.com');
}

export const airtableFilePolicy: RemoteFilePolicy = {
  allowFirst(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl.trim());
      return u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443') && isAirtableFileHost(u.hostname);
    } catch {
      return false;
    }
  },
  headersFor: () => ({ accept: '*/*', 'user-agent': 'StoryOS-AirtableFileCopy/1' }),
};

/** The words the report uses for a file that did not come across (fixed set: nothing the other side answered is quoted). */
export const FILE_FAILURE_WORDS: Record<RemoteFileFailure, string> = {
  unauthorized: 'the file address was refused (it may have expired: the links Airtable gives last about two hours)',
  forbidden: 'the file address was refused (it may have expired: the links Airtable gives last about two hours)',
  not_found: 'the file is no longer at its Airtable address',
  too_large: 'the file is larger than StoryOS accepts for an attachment',
  rate_limited: 'Airtable\'s file host asked to slow down and did not recover',
  redirect_refused: 'the file address redirected somewhere that is not allowed',
  blocked_address: 'the file address is not one of Airtable\'s file hosts',
  network: 'the file host did not answer',
  http_error: 'the file host answered with an error',
};
