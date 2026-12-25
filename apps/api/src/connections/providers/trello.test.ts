import { describe, expect, it } from 'vitest';
import { UnprocessableEntityException } from '@nestjs/common';
import { trelloAuthorization, trelloProvider } from './trello';
import type { ConnectionFetcher } from './types';

const res = (status: number) => ({ status, json: async () => ({}), text: async () => '' });

describe('trelloProvider (ticket #1490)', () => {
  it('is a tier-A key provider whose credential is a key and a token', () => {
    expect(trelloProvider).toMatchObject({ id: 'trello', authKind: 'api_key', tier: 'api_key', keyFields: ['api_key', 'token'] });
  });

  it('refuses a connection missing either value, without calling Trello', async () => {
    let calls = 0;
    const fetcher: ConnectionFetcher = async () => { calls++; return res(200); };
    await expect(trelloProvider.healthCheck({ api_key: 'k' }, fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(trelloProvider.healthCheck({ token: 't' }, fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(trelloProvider.healthCheck({ api_key: ' ', token: ' ' }, fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(calls).toBe(0);
  });

  it('checks the pair with one call to api.trello.com, the credential in the header and never in the address', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetcher: ConnectionFetcher = async (url, init) => { seen.push({ url, headers: init.headers ?? {} }); return res(200); };
    await trelloProvider.healthCheck({ api_key: ' key1 ', token: ' tok1 ' }, fetcher);
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]!.url).host).toBe('api.trello.com');
    expect(seen[0]!.url).not.toMatch(/key1|tok1/);
    expect(seen[0]!.headers['authorization']).toBe(trelloAuthorization({ api_key: 'key1', token: 'tok1' }));
  });

  it('says the check failed with the status only, never the credential', async () => {
    const fetcher: ConnectionFetcher = async () => res(401);
    const err = await trelloProvider.healthCheck({ api_key: 'secretkey', token: 'secrettoken' }, fetcher).catch((e: Error) => e);
    expect((err as Error).message).toContain('HTTP 401');
    expect((err as Error).message).not.toMatch(/secretkey|secrettoken/);
  });
});
