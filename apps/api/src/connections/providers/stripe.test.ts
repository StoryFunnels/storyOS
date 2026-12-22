import { UnprocessableEntityException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STRIPE_API_VERSION, StripeApiError, parseStripeKey, stripeGet, stripeProvider, stripeQueryString, stripeRuntime } from './stripe';
import type { ConnectionFetcher } from './types';

const KEY = 'rk_test_51NfakeFAKEfake1234567890';

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetcher(responder: (url: string, n: number) => Reply) {
  const calls: Array<{ url: string; headers?: Record<string, string>; method?: string }> = [];
  const fetcher: ConnectionFetcher = async (url, init) => {
    calls.push({ url, headers: init.headers, method: init.method });
    const r = responder(url, calls.length);
    return {
      status: r.status ?? 200,
      json: async () => r.json ?? {},
      text: async () => r.text ?? JSON.stringify(r.json ?? {}),
      headers: { get: (name: string) => r.headers?.[name.toLowerCase()] ?? null },
    };
  };
  return { fetcher, calls };
}

const sleeps: number[] = [];
const realSleep = stripeRuntime.sleep;
beforeEach(() => {
  sleeps.length = 0;
  stripeRuntime.sleep = async (ms) => {
    sleeps.push(ms);
  };
});
afterEach(() => {
  stripeRuntime.sleep = realSleep;
});

describe('parseStripeKey — the key policy (ticket #1470)', () => {
  it('accepts a restricted key, test or live, and reads the mode off the prefix', () => {
    expect(parseStripeKey('rk_test_51Nabcdefgh123')).toEqual({ key: 'rk_test_51Nabcdefgh123', mode: 'test' });
    expect(parseStripeKey('  rk_li' + 've_51Nabcdefgh123\n').mode).toBe('live');
  });

  it('refuses a SECRET key and says how to make a restricted one — without echoing the key', () => {
    const secret = 'sk_li' + 've_51NSECRETSECRET1234';
    try {
      parseStripeKey(secret);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(UnprocessableEntityException);
      expect((e as Error).message).toContain('restricted key');
      expect((e as Error).message).toContain('Create restricted key');
      expect((e as Error).message).not.toContain(secret);
    }
  });

  it.each([['pk_test_51Nabcdefgh123'], ['whsec_abcdef123456'], ['not a key'], [''], [undefined], [42]])('refuses %s', (bad) => {
    expect(() => parseStripeKey(bad)).toThrow(UnprocessableEntityException);
  });
});

describe('stripeQueryString', () => {
  it('encodes Stripe\'s bracket forms', () => {
    expect(stripeQueryString({ limit: 100, created: { gte: 5 }, expand: ['data.customer'], status: 'all', skip: undefined })).toBe(
      'limit=100&created%5Bgte%5D=5&expand%5B%5D=data.customer&status=all',
    );
  });
});

describe('stripeProvider.healthCheck / resolveScopes', () => {
  it('validates with ONE read of /v1/account, pins the API version, sends the key only as a Bearer header, and names the account + mode', async () => {
    const { fetcher, calls } = fakeFetcher(() => ({ json: { id: 'acct_1', business_profile: { name: 'Pinewood Coffee Roasters' } } }));
    const auth = { api_key: KEY };
    await stripeProvider.healthCheck(auth, fetcher);
    const scopes = await stripeProvider.resolveScopes!(auth, fetcher);
    expect(calls).toHaveLength(1); // healthCheck + resolveScopes together are ONE call
    expect(calls[0]!.url).toBe('https://api.stripe.com/v1/account');
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.headers?.['authorization']).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.headers?.['stripe-version']).toBe(STRIPE_API_VERSION);
    expect(calls[0]!.url).not.toContain(KEY);
    // Ticket #1472: the account id is recorded too (a non-secret scope), so a replacement key can be checked against it.
    expect(scopes).toEqual(['mode:test', 'account:Pinewood Coffee Roasters', 'account_id:acct_1']);
  });

  it('a live key is labelled live; the dashboard display name is the fallback for the account name', async () => {
    const { fetcher } = fakeFetcher(() => ({ json: { id: 'acct_9', settings: { dashboard: { display_name: 'Pinewood Live' } } } }));
    const auth = { api_key: 'rk_li' + 've_51Nabcdefgh123456' };
    await stripeProvider.healthCheck(auth, fetcher);
    expect(await stripeProvider.resolveScopes!(auth, fetcher)).toEqual(['mode:live', 'account:Pinewood Live', 'account_id:acct_9']);
  });

  it('a key that may not read the account object is REFUSED with the plain sentence, with no fallback read (ticket #1475)', async () => {
    const { fetcher, calls } = fakeFetcher((url) => (url.includes('/account') ? { status: 403, json: { error: { message: `no ${KEY}` } } } : { json: { data: [], has_more: false } }));
    const auth = { api_key: KEY };
    for (const check of [() => stripeProvider.healthCheck(auth, fetcher), () => stripeProvider.resolveScopes!(auth, fetcher)]) {
      const e = await check().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(UnprocessableEntityException);
      expect((e as Error).message).toBe('Give this key Read access to Account in Stripe, so StoryOS can confirm which account it belongs to.');
    }
    // the account was asked for and nothing else: a key that works for customers is not enough any more
    expect(calls.map((c) => c.url)).toEqual(['https://api.stripe.com/v1/account', 'https://api.stripe.com/v1/account']);
  });

  it('an account answer with no usable id is refused too: "could not tell" is never accepted', async () => {
    const { fetcher } = fakeFetcher(() => ({ json: { business_profile: { name: 'No Id Ltd' } } }));
    await expect(stripeProvider.healthCheck({ api_key: KEY }, fetcher)).rejects.toThrow(/cannot confirm it/);
  });

  it('a rejected key is a 422 that says what to do — and the key Stripe echoed back is not in it', async () => {
    const { fetcher } = fakeFetcher(() => ({ status: 401, json: { error: { message: `Invalid API Key provided: ${KEY}` } } }));
    try {
      await stripeProvider.healthCheck({ api_key: KEY }, fetcher);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(UnprocessableEntityException);
      expect((e as Error).message).toContain('rejected');
      expect((e as Error).message).not.toContain(KEY);
      expect((e as Error).message).not.toContain('51NfakeFAKEfake');
    }
  });

  it('a secret key never reaches the network', async () => {
    const { fetcher, calls } = fakeFetcher(() => ({ json: {} }));
    await expect(stripeProvider.healthCheck({ api_key: 'sk_li' + 've_51Nabcdefgh123456' }, fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(calls).toHaveLength(0);
  });
});

describe('stripeGet — pagination transport, backoff and errors', () => {
  it('retries a 429, honouring Retry-After, then succeeds', async () => {
    const { fetcher, calls } = fakeFetcher((_u, n) => (n < 3 ? { status: 429, headers: { 'retry-after': '2' }, json: { error: { message: 'slow down' } } } : { json: { ok: true } }));
    const out = await stripeGet<{ ok: boolean }>(fetcher, KEY, '/customers', { limit: 100 });
    expect(out.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([2000, 2000]);
  });

  it('backs off exponentially without a Retry-After, and gives up with a clear rate-limit error', async () => {
    const { fetcher, calls } = fakeFetcher(() => ({ status: 429, json: {} }));
    const err = await stripeGet(fetcher, KEY, '/customers').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StripeApiError);
    expect((err as StripeApiError).kind).toBe('rate_limited');
    expect((err as Error).message).toContain('rate limiting');
    expect(calls).toHaveLength(stripeRuntime.maxAttempts);
    expect(sleeps).toEqual([500, 1000, 2000, 4000]);
  });

  it('retries a 5xx and a thrown network error', async () => {
    let n = 0;
    const fetcher: ConnectionFetcher = async () => {
      n += 1;
      if (n === 1) throw new Error(`socket hang up while sending ${KEY}`);
      if (n === 2) return { status: 503, json: async () => ({}), text: async () => '' };
      return { status: 200, json: async () => ({ ok: 1 }), text: async () => '' };
    };
    expect(await stripeGet(fetcher, KEY, '/x')).toEqual({ ok: 1 });
    expect(n).toBe(3);
  });

  it('a network error message never carries the key', async () => {
    const fetcher: ConnectionFetcher = async () => {
      throw new Error(`connect ECONNREFUSED (Authorization: Bearer ${KEY})`);
    };
    const err = (await stripeGet(fetcher, KEY, '/x').catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('Could not reach Stripe');
    expect(err.message).not.toContain(KEY);
  });

  it('401 is final (no retry) and says the key is invalid/revoked; 403 names the resource to grant Read on', async () => {
    const a = fakeFetcher(() => ({ status: 401, json: { error: { message: `Invalid API Key: ${KEY}` } } }));
    const authErr = (await stripeGet(a.fetcher, KEY, '/invoices').catch((e: unknown) => e)) as StripeApiError;
    expect(authErr.kind).toBe('auth');
    expect(authErr.message).toContain('revoked');
    expect(authErr.message).not.toContain('51NfakeFAKEfake');
    expect(a.calls).toHaveLength(1);

    const b = fakeFetcher(() => ({ status: 403, json: { error: { message: `The provided key '${KEY}' does not have the required permissions` } } }));
    const permErr = (await stripeGet(b.fetcher, KEY, '/invoices').catch((e: unknown) => e)) as StripeApiError;
    expect(permErr.kind).toBe('permission');
    expect(permErr.message).toContain('Invoices to Read');
    expect(permErr.message).not.toContain(KEY);
    expect(b.calls).toHaveLength(1);
  });

  it('404 is a not_found error with Stripe\'s own code', async () => {
    const { fetcher } = fakeFetcher(() => ({ status: 404, json: { error: { code: 'resource_missing', message: 'No such customer' } } }));
    const err = (await stripeGet(fetcher, KEY, '/customers/cus_gone').catch((e: unknown) => e)) as StripeApiError;
    expect(err.kind).toBe('not_found');
    expect(err.code).toBe('resource_missing');
  });
});
