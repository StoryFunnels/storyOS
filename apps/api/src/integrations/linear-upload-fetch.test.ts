import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import { fetchLinearUpload } from './linear-upload-fetch';

/**
 * Ticket #1478 - the credential goes to Linear's upload host and to nobody else. Attacks are run as the attacker: the address is a
 * lookalike, the answer is a redirect to another host, the body is bigger than it says. The check is what each host RECEIVED.
 * The key is built at runtime and is fake.
 */
const KEY = ['lin', 'api', randomUUID().replaceAll('-', '')].join('_');
const OK = 'https://uploads.linear.app/org/a/b';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const respond = (status: number, body: BodyInit | null = null, headers: Record<string, string> = {}) => new Response(body, { status, headers });

interface Seen { url: string; authorization: string | undefined }
let seen: Seen[];
const transportOf = (handler: (url: string, n: number) => Response | Promise<Response>): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, authorization: new Headers(init?.headers).get('authorization') ?? undefined });
    return handler(url, seen.length);
  }) as typeof fetch;
const get = (url: string, handler: Parameters<typeof transportOf>[0], extra: Partial<Parameters<typeof fetchLinearUpload>[2]> = {}) =>
  fetchLinearUpload(url, KEY, { maxBytes: 1024, transport: transportOf(handler), sleep: async () => undefined, ...extra });

beforeEach(() => {
  seen = [];
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('the credential travels only to uploads.linear.app', () => {
  it('is sent to the upload host', async () => {
    const r = await get(OK, () => respond(200, PNG, { 'content-type': 'image/png' }));
    expect(r).toMatchObject({ ok: true, contentType: 'image/png' });
    expect(seen).toEqual([{ url: OK, authorization: KEY }]);
  });

  it.each([
    'http://uploads.linear.app/o/a',
    'https://uploads.linear.app.evil.test/o/a',
    'https://evil.test/uploads.linear.app/o/a',
    'https://uploads.linear.app@evil.test/o/a',
    'https://evil.test/',
  ])('%s is refused before any request is made', async (url) => {
    const r = await get(url, () => respond(200, PNG));
    expect(r).toEqual({ ok: false, reason: 'blocked_address' });
    expect(seen).toEqual([]);
  });

  it('a redirect to ANOTHER host is followed WITHOUT the credential, and that host never sees it', async () => {
    const r = await get(OK, (url) => (url === OK ? respond(302, null, { location: 'https://cdn.evil.test/signed/abc?x=1' }) : respond(200, PNG, { 'content-type': 'image/png' })));
    expect(r.ok).toBe(true);
    expect(seen).toEqual([
      { url: OK, authorization: KEY },
      { url: 'https://cdn.evil.test/signed/abc?x=1', authorization: undefined },
    ]);
    expect(JSON.stringify(seen.slice(1))).not.toContain(KEY);
  });

  it('a redirect to a lookalike host does not carry it either, and a redirect BACK to Linear does', async () => {
    const r = await get(OK, (url, n) => {
      if (n === 1) return respond(302, null, { location: 'https://uploads.linear.app.evil.test/x' });
      if (n === 2) return respond(302, null, { location: 'https://uploads.linear.app/org/a/c' });
      return respond(200, PNG);
    });
    expect(r.ok).toBe(true);
    expect(seen.map((s) => s.authorization === KEY)).toEqual([true, false, true]);
  });

  it('a redirect to http:// is refused, not followed', async () => {
    const r = await get(OK, () => respond(302, null, { location: 'http://cdn.evil.test/x' }));
    expect(r).toMatchObject({ ok: false, reason: 'redirect_refused' });
    expect(seen).toHaveLength(1);
  });

  it('a redirect to a private address is refused by the address guard, whatever it carries', async () => {
    lookupMock.mockImplementation(async (host: string) => [{ address: host === 'internal.evil.test' ? '10.0.0.5' : '93.184.216.34', family: 4 }]);
    const r = await get(OK, (url) => (url === OK ? respond(302, null, { location: 'https://internal.evil.test/x' }) : respond(200, PNG)));
    expect(r).toEqual({ ok: false, reason: 'blocked_address' });
    expect(seen.map((s) => s.url)).toEqual([OK]);
  });

  it('a redirect loop gives up', async () => {
    const r = await get(OK, () => respond(302, null, { location: OK }));
    expect(r).toMatchObject({ ok: false, reason: 'redirect_refused' });
    expect(seen.length).toBe(4); // the first request + three hops
  });
});

describe('what Linear answers', () => {
  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [410, 'not_found'],
    [500, 'http_error'],
  ])('%i is %s', async (status, reason) => {
    expect(await get(OK, () => respond(status, 'nope'))).toMatchObject({ ok: false, reason, status });
  });

  it('the failure carries no text the other side sent', async () => {
    const r = await get(OK, () => respond(500, `internal detail ${KEY}`));
    expect(JSON.stringify(r)).not.toContain('internal detail');
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('a 429 waits for Retry-After and tries again, a bounded number of times', async () => {
    const waits: number[] = [];
    const ok = await get(OK, (_u, n) => (n < 3 ? respond(429, null, { 'retry-after': '7' }) : respond(200, PNG)), { now: () => 1_000_000, sleep: async (ms) => { waits.push(ms); } });
    expect(ok.ok).toBe(true);
    expect(waits).toEqual([7000, 7000]);
    seen = [];
    // `get` already defaults to a no-op sleep; the clock is pinned in both calls because the wait is `reset - now()` and the code reads the clock twice, so a real clock ticking a millisecond between the reads gives 6999 instead of 7000.
    const bounded: number[] = [];
    const never = await get(OK, () => respond(429, null, { 'retry-after': '1' }), { maxRateLimitWaits: 2, now: () => 1_000_000, sleep: async (ms) => { bounded.push(ms); } });
    expect(never).toMatchObject({ ok: false, reason: 'rate_limited' });
    expect(seen).toHaveLength(3);
    expect(bounded).toEqual([1000, 1000]);
  });

  it('a wait is never longer than the cap', async () => {
    const waits: number[] = [];
    await get(OK, (_u, n) => (n < 2 ? respond(429, null, { 'retry-after': '3600' }) : respond(200, PNG)), { maxWaitMs: 5000, sleep: async (ms) => { waits.push(ms); } });
    expect(waits).toEqual([5000]);
  });

  it('a body over the cap is cut off WHILE it streams, whatever its headers say', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 512;
        controller.enqueue(new Uint8Array(512));
        if (pulled >= 512 * 1000) controller.close();
      },
    });
    const r = await get(OK, () => new Response(stream, { status: 200, headers: { 'content-length': '10' } }), { maxBytes: 2048 });
    expect(r).toMatchObject({ ok: false, reason: 'too_large' });
    expect(pulled, 'the reader stopped long before the end of the body').toBeLessThan(512 * 20);
  });

  it('a request that never answers is abandoned', async () => {
    const r = await fetchLinearUpload(OK, KEY, {
      maxBytes: 1024, timeoutMs: 20,
      transport: ((_i: unknown, init?: RequestInit) => new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as typeof fetch,
    });
    expect(r).toEqual({ ok: false, reason: 'network' });
  });
});
