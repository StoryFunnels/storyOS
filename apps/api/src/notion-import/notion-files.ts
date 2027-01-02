import type { RemoteFileFailure, RemoteFilePolicy } from '../files/remote-file-fetch';

/**
 * Ticket #258 - Notion's rule for the shared file fetch (files/remote-file-fetch.ts). A file or image UPLOADED to Notion (block `type: "file"`)
 * is served from Notion's own file storage on a signed address that stops working after about an hour (the API answers it with an
 * `expiry_time`), so the importer copies each file into StoryOS while it reads the page, and never keeps the link.
 *
 * THE CREDENTIAL RULE, the plainest one there is: NO REQUEST FOR A FILE EVER CARRIES THE NOTION TOKEN. The address is signed; the token is not
 * needed and must not travel to a file host. `headersFor` has no Authorization branch at all, so there is no address (a redirect hop
 * included) for which a credential could be added. Which addresses may be requested is `allowFirst`: https, and Notion's own file hosts. A
 * file the author linked from elsewhere (`type: "external"`) is never requested at all: it is not Notion's, it does not expire with Notion,
 * and fetching an address a page author chose is exactly what this list exists to stop.
 */
export function isNotionFileHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'prod-files-secure.s3.us-west-2.amazonaws.com' || // Notion's current file storage
    h === 's3.us-west-2.amazonaws.com' || // the older path-style address (`/secure.notion-static.com/...`), checked by `allowFirst` for its path
    h === 'file.notion.so' ||
    h === 'notion-static.com' ||
    h.endsWith('.notion-static.com')
  );
}

export const notionFilePolicy: RemoteFilePolicy = {
  allowFirst(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || !(u.port === '' || u.port === '443')) return false;
      if (!isNotionFileHost(u.hostname)) return false;
      // The shared S3 host serves anything for anyone: only Notion's bucket path is Notion's.
      return u.hostname.toLowerCase() !== 's3.us-west-2.amazonaws.com' || u.pathname.startsWith('/secure.notion-static.com/');
    } catch {
      return false;
    }
  },
  headersFor: () => ({ accept: '*/*', 'user-agent': 'StoryOS-NotionFileCopy/1' }),
};

/** The words the report uses for a file that did not come across (fixed set: nothing the other side answered is quoted). */
export const FILE_FAILURE_WORDS: Record<RemoteFileFailure, string> = {
  unauthorized: 'the file address was refused (it may have expired: the links Notion gives last about an hour)',
  forbidden: 'the file address was refused (it may have expired: the links Notion gives last about an hour)',
  not_found: 'the file is no longer at its Notion address',
  too_large: 'the file is larger than StoryOS accepts for an imported file',
  rate_limited: 'Notion\'s file host asked to slow down and did not recover',
  redirect_refused: 'the file address redirected somewhere that is not allowed',
  blocked_address: 'the file address is not one of Notion\'s file hosts',
  network: 'the file host did not answer',
  http_error: 'the file host answered with an error',
};
