import { UnprocessableEntityException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { notionProvider, NOTION_API_HOST, NOTION_VERSION } from './notion';
import type { ConnectionFetcher } from './types';

function fetcherReturning(status: number) {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fetcher: ConnectionFetcher = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, json: async () => ({}), text: async () => '' };
  };
  return { fetcher, calls };
}

describe('notionProvider (ticket #258)', () => {
  it('is a bring-your-own-key provider: it works on hosted and self-managed alike, with nothing for an operator to set', () => {
    expect(notionProvider).toMatchObject({ id: 'notion', authKind: 'api_key', tier: 'api_key', keyFields: ['api_key'] });
  });

  it('checks the token against /v1/users/me on api.notion.com only, as a Bearer token with the pinned Notion-Version', async () => {
    const { fetcher, calls } = fetcherReturning(200);
    await expect(notionProvider.healthCheck({ api_key: ' secret_FAKEFAKEFAKEFAKEFAKE ' }, fetcher)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://${NOTION_API_HOST}/v1/users/me`);
    expect(calls[0]!.headers?.authorization).toBe('Bearer secret_FAKEFAKEFAKEFAKEFAKE');
    expect(calls[0]!.headers?.['notion-version']).toBe(NOTION_VERSION);
  });

  it('rejects a token Notion refuses with a 422, and a missing one without any network call', async () => {
    const refused = fetcherReturning(401);
    await expect(notionProvider.healthCheck({ api_key: 'bad' }, refused.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    const none = fetcherReturning(200);
    await expect(notionProvider.healthCheck({}, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(notionProvider.healthCheck({ api_key: '   ' }, none.fetcher)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(none.calls).toHaveLength(0);
  });
});
