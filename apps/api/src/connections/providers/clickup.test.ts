import { UnprocessableEntityException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { clickupProvider, CLICKUP_API_HOST } from './clickup';
import type { ConnectionFetcher } from './types';

function fetcherReturning(status: number) {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fetcher: ConnectionFetcher = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, json: async () => ({}), text: async () => '' };
  };
  return { fetcher, calls };
}

describe('clickupProvider (ticket #1504)', () => {
  it('is a bring-your-own-key provider: it works on hosted and self-managed alike, with nothing for an operator to set', () => {
    expect(clickupProvider).toMatchObject({ id: 'clickup', authKind: 'api_key', tier: 'api_key', keyFields: ['api_key'] });
  });

  it('checks the token against /user on api.clickup.com only, with the token bare (ClickUp wants no "Bearer")', async () => {
    const { fetcher, calls } = fetcherReturning(200);
    await expect(clickupProvider.healthCheck({ api_key: ' pk_000_FAKEFAKEFAKE ' }, fetcher)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://${CLICKUP_API_HOST}/api/v2/user`);
    expect(calls[0]!.headers?.authorization).toBe('pk_000_FAKEFAKEFAKE');
  });

  it('rejects a token ClickUp refuses with a 422, and a missing one without any network call', async () => {
    const refused = fetcherReturning(401);
    await expect(clickupProvider.healthCheck({ api_key: 'bad' }, refused.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    const none = fetcherReturning(200);
    await expect(clickupProvider.healthCheck({}, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(clickupProvider.healthCheck({ api_key: '   ' }, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(none.calls).toHaveLength(0);
  });
});
