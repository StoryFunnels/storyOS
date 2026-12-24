import type { RemoteFileFailure, RemoteFilePolicy } from '../files/remote-file-fetch';

/**
 * Ticket #1504 - ClickUp's rule for the shared file fetch (files/remote-file-fetch.ts). ClickUp serves a task's attachments from its own
 * attachment hosts on addresses that carry their own access; how long such an address works is not documented, so the importer copies each
 * file into StoryOS the moment it reads the task, and never keeps the link.
 *
 * THE CREDENTIAL RULE, the plainest one there is: NO REQUEST FOR A FILE EVER CARRIES THE CLICKUP TOKEN. `headersFor` has no Authorization
 * branch at all, so there is no address (a redirect hop included) for which a credential could be added. Which addresses may be requested
 * is `allowFirst`: https, no credentials in the address, and ClickUp's own attachment hosts.
 */
export function isClickUpFileHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'attachments.clickup.com' || h === 'clickup-attachments.com' || h.endsWith('.clickup-attachments.com') || h === 't.clickup-attachments.com';
}

export const clickupFilePolicy: RemoteFilePolicy = {
  allowFirst(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl.trim());
      return u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443') && isClickUpFileHost(u.hostname);
    } catch {
      return false;
    }
  },
  headersFor: () => ({ accept: '*/*', 'user-agent': 'StoryOS-ClickUpFileCopy/1' }),
};

/** The words the report uses for a file that did not come across (fixed set: nothing the other side answered is quoted). */
export const FILE_FAILURE_WORDS: Record<RemoteFileFailure, string> = {
  unauthorized: 'the file address was refused (it may have expired)',
  forbidden: 'the file address was refused (it may have expired)',
  not_found: 'the file is no longer at its ClickUp address',
  too_large: 'the file is larger than StoryOS accepts for an attachment',
  rate_limited: 'ClickUp\'s file host asked to slow down and did not recover',
  redirect_refused: 'the file address redirected somewhere that is not allowed',
  blocked_address: 'the file address is not one of ClickUp\'s attachment hosts',
  network: 'the file host did not answer',
  http_error: 'the file host answered with an error',
};
