import { UnprocessableEntityException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { airtableProvider, AIRTABLE_API_HOST } from './airtable';
import type { ConnectionFetcher } from './types';

function fetcherReturning(status: number) {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fetcher: ConnectionFetcher = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, json: async () => ({}), text: async () => '' };
  };
  return { fetcher, calls };
}

describe('airtableProvider (ticket #548)', () => {
  it('is a bring-your-own-key provider: it works on hosted and self-managed alike, with nothing for an operator to set', () => {
    expect(airtableProvider).toMatchObject({ id: 'airtable', authKind: 'api_key', tier: 'api_key', keyFields: ['api_key'] });
  });

  it('checks the token against whoami (needs no scope), on api.airtable.com only', async () => {
    const { fetcher, calls } = fetcherReturning(200);
    await expect(airtableProvider.healthCheck({ api_key: ' patFakeFakeFake1.abcdef ' }, fetcher)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://${AIRTABLE_API_HOST}/v0/meta/whoami`);
    expect(calls[0]!.headers?.authorization).toBe('Bearer patFakeFakeFake1.abcdef');
  });

  it('rejects a token Airtable refuses with a 422, and a missing one without any network call', async () => {
    const refused = fetcherReturning(401);
    await expect(airtableProvider.healthCheck({ api_key: 'bad' }, refused.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    const none = fetcherReturning(200);
    await expect(airtableProvider.healthCheck({}, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(airtableProvider.healthCheck({ api_key: '   ' }, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(none.calls).toHaveLength(0);
  });
});
