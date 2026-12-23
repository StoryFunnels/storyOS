import { guardedFetch, SsrfBlockedError } from '../common/net-guard';
import { rateLimitResetAtMs } from '../integrations/linear-resilience';

/**
 * Ticket #1514 - the fetch half of the shared "copy a file from another service into StoryOS" path. Every importer that has to bring files
 * across (the Linear import and its repair today; the other importers, tickets #1490, #548, #258 and #1504 to #1506, when they get to
 * files) calls THIS, with a policy that says which address may be requested at all and which request may carry the source's credential.
 * Nothing about a source lives here: Linear's rule is `linearUploadPolicy` (integrations/linear-upload-fetch.ts), the next importer
 * writes its own and gets the redirect, rate-limit, address-guard and streaming behaviour below for free. The store half is
 * `FilesService.storeImportedFile` (the bytes are checked and written there, never held in memory).
 *
 * THE CREDENTIAL RULE (inherited from ticket #1478, now a property of the policy rather than of one importer). `headersFor(url)` is asked
 * once PER REQUEST, with that request's own address, so a credential is only ever attached by a policy that recognises the address. A
 * redirect is never followed by the transport (`followRedirects: false`): each hop is read here, and a hop the policy does not recognise is
 * requested WITHOUT the credential (https only, through the same address-pinned guard as every other server-side fetch).
 *
 * THE BODY IS NOT READ HERE. A successful answer carries the body as a stream, untouched; the size limit is enforced by whoever reads it,
 * WHILE reading (a header is the other side's claim, so it only gives an early, cheap refusal: `contentLength`).
 *
 * Nothing the other side answered is put into a failure: the reason is one of a fixed set of words.
 */
export type RemoteFileFailure = 'unauthorized' | 'forbidden' | 'not_found' | 'too_large' | 'rate_limited' | 'redirect_refused' | 'blocked_address' | 'network' | 'http_error';

export type RemoteFileResult =
  | { ok: true; body: ReadableStream<Uint8Array> | null; contentType: string | null; contentLength: number | null; contentDisposition: string | null; /** A ranged answer (206): the whole file's size, from `Content-Range`. */ rangeTotal: number | null; status: number }
  | { ok: false; reason: RemoteFileFailure; status?: number };

export interface RemoteFilePolicy {
  /** Whether this address may be requested at all (the first address of a copy; a source's own host, https). */
  allowFirst(url: string): boolean;
  /** The headers for ONE request, decided from that request's address: the credential only where the source owns the address. */
  headersFor(url: string): Record<string, string>;
}

export interface RemoteFileFetchOptions {
  /** A body announced as larger than this is refused before it is read (the reader still enforces the limit on what really arrives). */
  maxBytes: number;
  /** Time to the first byte of the answer, per request. The body is not under it: a large file takes as long as it takes (the reader's own limits apply). */
  timeoutMs?: number;
  /** Redirect hops followed (each re-checked). */
  maxRedirects?: number;
  /**
   * PROBE (ticket #1514, the dry run): ask only for the headers. `HEAD`, or a GET for the first byte (`range`), whose body is cancelled unread.
   * A probe never refuses a file for its announced size (the size is what it is looking for), and the same credential rules apply to every hop.
   */
  probe?: { method: 'HEAD' | 'GET'; range?: string };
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

const discard = (body: ReadableStream<Uint8Array> | null | undefined) => {
  if (body) void body.cancel().catch(() => undefined);
};

export async function fetchRemoteFile(rawUrl: string, policy: RemoteFilePolicy, options: RemoteFileFetchOptions): Promise<RemoteFileResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRedirects = options.maxRedirects ?? 3;
  const maxRateLimitWaits = options.maxRateLimitWaits ?? 3;
  const maxWaitMs = options.maxWaitMs ?? 30_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  if (!policy.allowFirst(rawUrl)) return { ok: false, reason: 'blocked_address' };

  let url = rawUrl.trim();
  let waits = 0;
  for (let hop = 0; hop <= maxRedirects; ) {
    // `timeoutMs` covers the wait for the answer only: the signal is dropped the moment the headers arrive, because a 250 MB video must not be
    // cut off by a timer meant for "the server did not answer".
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Awaited<ReturnType<typeof guardedFetch>>;
    try {
      res = await guardedFetch(options.transport, url, { method: options.probe?.method ?? 'GET', headers: { ...policy.headersFor(url), ...(options.probe?.range ? { range: options.probe.range } : {}) }, signal: controller.signal }, { stream: true, followRedirects: false, maxBodyBytes: 4096 });
    } catch (error) {
      return { ok: false, reason: error instanceof SsrfBlockedError ? 'blocked_address' : 'network' };
    } finally {
      clearTimeout(timer);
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
      discard(res.body);
      if (waits >= maxRateLimitWaits) return { ok: false, reason: 'rate_limited', status: 429 };
      const resetAt = rateLimitResetAtMs(res.headers, now());
      const wait = Math.min(maxWaitMs, Math.max(1_000, resetAt === null ? 5_000 : resetAt - now()));
      waits++;
      await sleep(wait);
      continue; // the same address again (a wait is not a hop)
    }

    if (res.status < 200 || res.status >= 300) {
      discard(res.body);
      if (res.status === 401) return { ok: false, reason: 'unauthorized', status: 401 };
      if (res.status === 403) return { ok: false, reason: 'forbidden', status: 403 };
      if (res.status === 404 || res.status === 410) return { ok: false, reason: 'not_found', status: res.status };
      return { ok: false, reason: 'http_error', status: res.status };
    }

    const announced = Number(res.headers.get('content-length'));
    const contentLength = res.headers.get('content-length') !== null && Number.isFinite(announced) && announced >= 0 ? announced : null;
    const total = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1];
    const rangeTotal = total !== undefined ? Number(total) : null;
    if (options.probe) discard(res.body); // a probe reads no body, whatever the other side sent
    if (!options.probe && contentLength !== null && contentLength > options.maxBytes) {
      discard(res.body);
      return { ok: false, reason: 'too_large', status: res.status };
    }
    return {
      ok: true,
      body: options.probe ? null : (res.body ?? null),
      contentType: res.headers.get('content-type')?.split(';')[0]?.trim() ?? null,
      contentLength,
      contentDisposition: res.headers.get('content-disposition'),
      rangeTotal,
      status: res.status,
    };
  }
  return { ok: false, reason: 'redirect_refused' };
}

/** The file name a `Content-Disposition` header offers, or null (RFC 6266: `filename*=UTF-8''...` first, then `filename=`). A name is data: callers clean it. */
export function dispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim()) || null;
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  const value = (plain?.[1] ?? plain?.[2] ?? '').replace(/\\(.)/g, '$1').trim();
  return value || null;
}
