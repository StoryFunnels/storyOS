import type { RemoteFileFailure, RemoteFilePolicy } from '../files/remote-file-fetch';

/**
 * Ticket #1506 - monday.com's rule for the shared file fetch (files/remote-file-fetch.ts). monday gives a file a `public_url` that is valid
 * for ONE HOUR (developer.monday.com, Assets), so the importer copies each file into StoryOS the moment it reads the item, asks monday for a
 * fresh address if one has expired, and never stores the address.
 *
 * THE CREDENTIAL RULE, the plainest one there is: NO REQUEST FOR A FILE EVER CARRIES THE MONDAY TOKEN. `headersFor` has no Authorization
 * branch at all, so there is no address (a redirect hop included) for which a credential could be added. Which addresses may be requested
 * is `allowFirst`: https, no credentials in the address, and monday's own file hosts. THE HOST NAMES BELOW ARE NOT IN THE PUBLISHED DOCS (they
 * say only "a public URL"); they are the ones monday has used. A real address on another host is refused and reported, never fetched
 * (test/fixtures/monday/README.md lists this as the first thing to check against a real account).
 */
export function isMondayFileHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'files-monday-com.s3.amazonaws.com' ||
    /^files-monday-com\.s3[.-][a-z0-9-]+\.amazonaws\.com$/.test(h) ||
    h === 'monday.com' ||
    h.endsWith('.monday.com') ||
    h.endsWith('.monday.app')
  );
}

export const mondayFilePolicy: RemoteFilePolicy = {
  allowFirst(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl.trim());
      return u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443') && isMondayFileHost(u.hostname);
    } catch {
      return false;
    }
  },
  headersFor: () => ({ accept: '*/*', 'user-agent': 'StoryOS-MondayFileCopy/1' }),
};

/** The words the report uses for a file that did not come across (fixed set: nothing the other side answered is quoted). */
export const FILE_FAILURE_WORDS: Record<RemoteFileFailure, string> = {
  unauthorized: 'the file address was refused (it may have expired)',
  forbidden: 'the file address was refused (it may have expired)',
  not_found: 'the file is no longer at its monday.com address',
  too_large: 'the file is larger than StoryOS accepts for an attachment',
  rate_limited: 'monday.com\'s file host asked to slow down and did not recover',
  redirect_refused: 'the file address redirected somewhere that is not allowed',
  blocked_address: 'the file address is not one of monday.com\'s file hosts',
  network: 'the file host did not answer',
  http_error: 'the file host answered with an error',
};
