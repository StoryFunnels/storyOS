import { readBytesCapped } from '../common/net-guard';
import { fetchRemoteFile, type RemoteFileFailure, type RemoteFileFetchOptions, type RemoteFilePolicy, type RemoteFileResult } from '../files/remote-file-fetch';
import { parseLinearUploadUrl } from './linear-image-urls';

/**
 * Ticket #1478 / #1514 - download ONE Linear-hosted upload with the workspace's Linear credential.
 *
 * THE CREDENTIAL RULE. The Linear key is sent only on a request whose address is, at that moment, an https address on exactly
 * `uploads.linear.app` (`parseLinearUploadUrl`: exact host, no userinfo, default port). Redirects are NEVER followed by the transport:
 * each hop is read in `fetchRemoteFile` (the shared fetch, files/remote-file-fetch.ts), and a hop whose address is not that host is requested
 * WITHOUT the credential. This file is only Linear's POLICY for that shared fetch: which address is Linear's, and what a request to it carries.
 *
 * Two shapes: `fetchLinearUploadStream` hands the body over unread (files of any size, ticket #1514: the caller counts and limits while it
 * reads), and `fetchLinearUpload` reads a body into memory up to `maxBytes` (the small cases and the unit tests).
 */
export type LinearUploadFailure = RemoteFileFailure;

export type LinearUploadResult =
  | { ok: true; bytes: Buffer; contentType: string | null }
  | { ok: false; reason: LinearUploadFailure; status?: number };

export type LinearUploadOptions = RemoteFileFetchOptions;
export type LinearUploadFetchOptions = RemoteFileFetchOptions;

/** What may be requested, and what carries the key: only an address `parseLinearUploadUrl` accepts is ever sent it. */
export const linearUploadPolicy = (apiKey: string): RemoteFilePolicy => ({
  allowFirst: (url) => parseLinearUploadUrl(url) !== null,
  headersFor: (url) => {
    const headers: Record<string, string> = { accept: '*/*', 'user-agent': 'StoryOS-LinearFileCopy/1' };
    if (parseLinearUploadUrl(url)) headers['authorization'] = apiKey;
    return headers;
  },
});

export const fetchLinearUploadStream = (rawUrl: string, apiKey: string, options: RemoteFileFetchOptions): Promise<RemoteFileResult> =>
  fetchRemoteFile(rawUrl, linearUploadPolicy(apiKey), options);

export async function fetchLinearUpload(rawUrl: string, apiKey: string, options: RemoteFileFetchOptions): Promise<LinearUploadResult> {
  const got = await fetchLinearUploadStream(rawUrl, apiKey, options);
  if (!got.ok) return got;
  const { bytes, truncated } = got.body ? await readBytesCapped({ body: got.body, arrayBuffer: async () => new ArrayBuffer(0) }, options.maxBytes) : { bytes: Buffer.alloc(0), truncated: false };
  if (truncated) return { ok: false, reason: 'too_large', status: 200 };
  return { ok: true, bytes, contentType: got.contentType };
}
