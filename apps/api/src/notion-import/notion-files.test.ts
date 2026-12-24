import { describe, expect, it } from 'vitest';
import { isNotionFileHost, notionFilePolicy } from './notion-files';

/** Ticket #258: which addresses the importer may request when it copies a page's files. Nothing else may be requested. No database needed. */
describe('notionFilePolicy.allowFirst', () => {
  const ok = (u: string) => notionFilePolicy.allowFirst(u);

  it('allows Notion\'s own file hosts over https', () => {
    expect(ok('https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/abc/photo.png?X-Amz-Signature=x')).toBe(true);
    expect(ok('https://file.notion.so/f/photo.png')).toBe(true);
    expect(ok('https://notion-static.com/photo.png')).toBe(true);
    expect(ok('https://img.notion-static.com/photo.png')).toBe(true);
    expect(ok('https://prod-files-secure.s3.us-west-2.amazonaws.com:443/ws/photo.png')).toBe(true);
  });

  it('refuses any other host', () => {
    for (const u of [
      'https://evil.example.org/photo.png',
      'https://example.com/prod-files-secure.s3.us-west-2.amazonaws.com/photo.png',
      'https://prod-files-secure.s3.us-west-2.amazonaws.com.evil.example.org/photo.png',
      'https://notion.so/photo.png',
      'https://evilnotion-static.com/photo.png',
      'https://other-bucket.s3.us-west-2.amazonaws.com/photo.png',
      'https://api.notion.com/v1/users/me',
      'not a url',
      '',
    ]) expect(ok(u), u).toBe(false);
  });

  it('the shared S3 host is Notion\'s only under the notion bucket path', () => {
    expect(ok('https://s3.us-west-2.amazonaws.com/secure.notion-static.com/ws/photo.png')).toBe(true);
    expect(ok('https://s3.us-west-2.amazonaws.com/some-other-bucket/photo.png')).toBe(false);
    expect(ok('https://s3.us-west-2.amazonaws.com/')).toBe(false);
    expect(ok('https://s3.us-west-2.amazonaws.com/secure.notion-static.com.evil/photo.png')).toBe(false);
  });

  it('refuses http, a port and credentials in the address, even on a Notion host', () => {
    expect(ok('http://prod-files-secure.s3.us-west-2.amazonaws.com/photo.png')).toBe(false);
    expect(ok('https://prod-files-secure.s3.us-west-2.amazonaws.com:8443/photo.png')).toBe(false);
    expect(ok('https://prod-files-secure.s3.us-west-2.amazonaws.com:80/photo.png')).toBe(false);
    expect(ok('https://user@prod-files-secure.s3.us-west-2.amazonaws.com/photo.png')).toBe(false);
    expect(ok('https://user:pass@file.notion.so/photo.png')).toBe(false);
    expect(ok('https://file.notion.so@evil.example.org/photo.png')).toBe(false);
  });

  it('never adds a credential to a request', () => {
    expect(Object.keys(notionFilePolicy.headersFor('https://file.notion.so/x')).map((k) => k.toLowerCase())).not.toContain('authorization');
    expect(isNotionFileHost('FILE.NOTION.SO')).toBe(true);
  });
});
