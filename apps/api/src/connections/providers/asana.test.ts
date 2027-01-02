import { UnprocessableEntityException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { asanaProvider, ASANA_API_HOST } from './asana';
import type { ConnectionFetcher } from './types';

function fetcherReturning(status: number) {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fetcher: ConnectionFetcher = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, json: async () => ({}), text: async () => '' };
  };
  return { fetcher, calls };
}

describe('asanaProvider (ticket #1505)', () => {
  it('is a bring-your-own-key provider: it works on hosted and self-managed alike, with nothing for an operator to set', () => {
    expect(asanaProvider).toMatchObject({ id: 'asana', authKind: 'api_key', tier: 'api_key', keyFields: ['api_key'] });
  });

  it('checks the token against /users/me on app.asana.com only, as a Bearer token', async () => {
    const { fetcher, calls } = fetcherReturning(200);
    await expect(asanaProvider.healthCheck({ api_key: ' FAKE-asana-token ' }, fetcher)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).host).toBe(ASANA_API_HOST);
    expect(calls[0]!.headers?.authorization).toBe('Bearer FAKE-asana-token');
  });

  it('rejects a token Asana refuses with a 422, and a missing one without any network call', async () => {
    const refused = fetcherReturning(401);
    await expect(asanaProvider.healthCheck({ api_key: 'bad' }, refused.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    const none = fetcherReturning(200);
    await expect(asanaProvider.healthCheck({}, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(none.calls).toHaveLength(0);
  });
});
