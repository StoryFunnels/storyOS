import type { RemoteFileFailure, RemoteFilePolicy } from '../files/remote-file-fetch';

/**
 * Ticket #1505 - Asana's rule for the shared file fetch (files/remote-file-fetch.ts). An attachment's `download_url` "may only be valid for
 * two minutes from the time of retrieval" (developers.asana.com/docs/attachments), so the importer asks for an attachment's address and
 * fetches the file in the same breath, and NEVER stores the address (not in the run state, not in the report).
 *
 * THE CREDENTIAL RULE: NO REQUEST FOR A FILE EVER CARRIES THE ASANA TOKEN. `headersFor` has no Authorization branch at all, so there is no
 * address (a redirect hop included) for which a credential could be added. Which addresses may be requested is `allowFirst`: https, no
 * credentials in the address, and Asana's own file hosts. THE HOST NAMES ARE NOT DOCUMENTED by Asana; the two families below (asana.com and
 * the object storage Asana serves attachments from) are what the importer allows until a recording says otherwise (test/fixtures/asana/README.md).
 */
/**
 * DELIBERATE, and pinned by asana-files.test.ts: Asana's documentation names NO bucket for attachments, so the object-storage family cannot be
 * narrowed to "Asana's bucket" without guessing (a wrong guess would refuse every real file, loudly but uselessly). What IS narrowed: only a
 * virtual-hosted bucket address (`<bucket>.s3[.region].amazonaws.com`) is admitted, never the shared path-style `s3.<region>.amazonaws.com`
 * host that serves anyone's bucket by path. This is safe to leave this wide because the address is only ever one Asana's own API handed back for an
 * attachment whose `resource_subtype` is `asana` (an author-chosen external link is never fetched), and it carries no credential. A recording
 * (ticket #1557) should replace this family with the exact bucket.
 */
const S3_BUCKET_HOST = /^[a-z0-9][a-z0-9.-]{1,61}\.s3([.-][a-z0-9-]+)?\.amazonaws\.com$/;

export function isAsanaFileHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'asana.com' || h.endsWith('.asana.com') || h.endsWith('.asanausercontent.com') || S3_BUCKET_HOST.test(h);
}

export const asanaFilePolicy: RemoteFilePolicy = {
  allowFirst(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl.trim());
      return u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443') && isAsanaFileHost(u.hostname);
    } catch {
      return false;
    }
  },
  headersFor: () => ({ accept: '*/*', 'user-agent': 'StoryOS-AsanaFileCopy/1' }),
};

/** The words the report uses for a file that did not come across (fixed set: nothing the other side answered is quoted). */
export const FILE_FAILURE_WORDS: Record<RemoteFileFailure, string> = {
  unauthorized: 'the file address was refused (Asana\'s addresses last about two minutes)',
  forbidden: 'the file address was refused (Asana\'s addresses last about two minutes)',
  not_found: 'the file is no longer at its Asana address',
  too_large: 'the file is larger than StoryOS accepts for an attachment',
  rate_limited: 'Asana\'s file host asked to slow down and did not recover',
  redirect_refused: 'the file address redirected somewhere that is not allowed',
  blocked_address: 'the file address is not one of Asana\'s file hosts',
  network: 'the file host did not answer',
  http_error: 'the file host answered with an error',
};
