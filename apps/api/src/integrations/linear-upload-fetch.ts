import { guardedFetch, SsrfBlockedError } from '../common/net-guard';
import { parseLinearUploadUrl } from './linear-image-urls';
import { rateLimitResetAtMs } from './linear-resilience';

/**
 * Ticket #1478 - download ONE Linear-hosted upload with the workspace's Linear credential.
 *
 * THE CREDENTIAL RULE. The Linear key is sent only on a request whose address is, at that moment, an https address on exactly
 * `uploads.linear.app` (`parseLinearUploadUrl`: exact host, no userinfo, default port). Redirects are NEVER followed by the transport
 * (`followRedirects: false`): each hop is read here, and a hop whose address is not that host is requested WITHOUT the credential (and
 * only over https, through the same address-pinned guard as every other server-side fetch). So a redirect to another host cannot carry
 * the key there, and a redirect back to Linear's own host is the only way it travels on.
 *
 * The body is capped WHILE it streams (`maxBodyBytes`), not by a header the other side chooses. A request that does not answer in
 * `timeoutMs` is abandoned. A 429 waits for `Retry-After` / the rate-limit reset the way the Linear client does, a bounded number of
 * times, and then says so.
 *
 * Nothing the other side answered is put into the result's reason: the reason is one of a fixed set of words.
 */
export type LinearUploadFailure = 'unauthorized' | 'forbidden' | 'not_found' | 'too_large' | 'rate_limited' | 'redirect_refused' | 'blocked_address' | 'network' | 'http_error';

export type LinearUploadResult =
  | { ok: true; bytes: Buffer; contentType: string | null }
  | { ok: false; reason: LinearUploadFailure; status?: number };

export interface LinearUploadFetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  /** Redirect hops followed (each re-checked). */
  maxRedirects?: number;
  /** Times a 429 is waited out before giving up. */
  maxRateLimitWaits?: number;
  /** The longest a single rate-limit wait may be. */
  maxWaitMs?: number;
  /** Swappable in tests: the transport (the guard's checks still run), the clock and the sleep. */
  transport?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function fetchLinearUpload(rawUrl: string, apiKey: string, options: LinearUploadFetchOptions): Promise<LinearUploadResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRedirects = options.maxRedirects ?? 3;
  const maxRateLimitWaits = options.maxRateLimitWaits ?? 3;
  const maxWaitMs = options.maxWaitMs ?? 30_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // The first address must be Linear's own upload host: anything else is not ours to send a credential to, nor to fetch at all.
  if (!parseLinearUploadUrl(rawUrl)) return { ok: false, reason: 'blocked_address' };

  let url = rawUrl.trim();
  let waits = 0;
  for (let hop = 0; hop <= maxRedirects; ) {
    // Decided per request, from the address of THIS request.
    const headers: Record<string, string> = { accept: 'image/*,*/*;q=0.5', 'user-agent': 'StoryOS-LinearImageCopy/1' };
    if (parseLinearUploadUrl(url)) headers['authorization'] = apiKey;

    let res: Awaited<ReturnType<typeof guardedFetch>>;
    try {
      res = await guardedFetch(options.transport, url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) }, { binary: true, maxBodyBytes: options.maxBytes, followRedirects: false });
    } catch (error) {
      return { ok: false, reason: error instanceof SsrfBlockedError ? 'blocked_address' : 'network' };
    }

    if (REDIRECTS.has(res.status)) {
      const location = res.headers.get('location');
      if (!location || hop === maxRedirects) return { ok: false, reason: 'redirect_refused', status: res.status };
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        return { ok: false, reason: 'redirect_refused', status: res.status };
      }
      if (next.protocol !== 'https:') return { ok: false, reason: 'redirect_refused', status: res.status }; // never downgrade
      url = next.toString();
      hop++;
      continue;
    }

    if (res.status === 429) {
      if (waits >= maxRateLimitWaits) return { ok: false, reason: 'rate_limited', status: 429 };
      const resetAt = rateLimitResetAtMs(res.headers, now());
      const wait = Math.min(maxWaitMs, Math.max(1_000, resetAt === null ? 5_000 : resetAt - now()));
      waits++;
      await sleep(wait);
      continue; // the same address again (a wait is not a hop)
    }

    if (res.status === 401) return { ok: false, reason: 'unauthorized', status: 401 };
    if (res.status === 403) return { ok: false, reason: 'forbidden', status: 403 };
    if (res.status === 404 || res.status === 410) return { ok: false, reason: 'not_found', status: res.status };
    if (res.status < 200 || res.status >= 300) return { ok: false, reason: 'http_error', status: res.status };
    if (res.truncated) return { ok: false, reason: 'too_large', status: res.status };
    return { ok: true, bytes: res.bytes ?? Buffer.alloc(0), contentType: res.headers.get('content-type')?.split(';')[0]?.trim() ?? null };
  }
  return { ok: false, reason: 'redirect_refused' };
}
