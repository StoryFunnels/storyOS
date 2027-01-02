import { UnprocessableEntityException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { mondayProvider, MONDAY_API_HOST, MONDAY_API_VERSION } from './monday';
import type { ConnectionFetcher } from './types';

function fetcherReturning(status: number, body: unknown) {
  const calls: Array<{ url: string; headers?: Record<string, string>; body?: string }> = [];
  const fetcher: ConnectionFetcher = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetcher, calls };
}

describe('mondayProvider (ticket #1506)', () => {
  it('is a bring-your-own-key provider: it works on hosted and self-managed alike, with nothing for an operator to set', () => {
    expect(mondayProvider).toMatchObject({ id: 'monday', authKind: 'api_key', tier: 'api_key', keyFields: ['api_key'] });
  });

  it('checks the token with one `me` query on api.monday.com only, the token bare and the API version named', async () => {
    const { fetcher, calls } = fetcherReturning(200, { data: { me: { id: '1' } } });
    await expect(mondayProvider.healthCheck({ api_key: ' tok_FAKE ' }, fetcher)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://${MONDAY_API_HOST}/v2`);
    expect(calls[0]!.headers?.authorization).toBe('tok_FAKE');
    expect(calls[0]!.headers?.['api-version']).toBe(MONDAY_API_VERSION);
  });

  it('rejects a token monday refuses (HTTP 401, or HTTP 200 with errors and no `me`), and a missing one without any network call', async () => {
    await expect(mondayProvider.healthCheck({ api_key: 'bad' }, fetcherReturning(401, {}).fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(mondayProvider.healthCheck({ api_key: 'bad' }, fetcherReturning(200, { errors: [{ message: 'nope' }] }).fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    const none = fetcherReturning(200, { data: { me: { id: '1' } } });
    await expect(mondayProvider.healthCheck({}, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(mondayProvider.healthCheck({ api_key: '   ' }, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(none.calls).toHaveLength(0);
  });
});
