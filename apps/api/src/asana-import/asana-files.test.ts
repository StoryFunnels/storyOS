import { describe, expect, it } from 'vitest';
import { asanaFilePolicy, isAsanaFileHost } from './asana-files';

/** Ticket #1505: which addresses the importer may request when it copies a task's files. Nothing else may be requested. No database needed. */
describe('asanaFilePolicy.allowFirst', () => {
  const ok = (u: string) => asanaFilePolicy.allowFirst(u);

  it('allows Asana\'s own hosts over https (port 443 or none)', () => {
    expect(ok('https://attachments.asana.com/files/1/sample.png?sig=x')).toBe(true);
    expect(ok('https://asana.com/x.png')).toBe(true);
    expect(ok('https://x.asanausercontent.com/a.png')).toBe(true);
    expect(ok('https://attachments.asana.com:443/a.png')).toBe(true);
  });

  it('DELIBERATE: any virtual-hosted S3 bucket address is allowed (Asana documents no bucket), and it is pinned here', () => {
    expect(ok('https://some-bucket.s3.amazonaws.com/a.png')).toBe(true);
    expect(ok('https://some-bucket.s3.us-east-1.amazonaws.com/a.png')).toBe(true);
    expect(ok('https://some-bucket.s3-us-west-2.amazonaws.com/a.png')).toBe(true);
  });

  it('refuses the shared path-style S3 host, which serves anyone\'s bucket by path', () => {
    expect(ok('https://s3.amazonaws.com/some-bucket/a.png')).toBe(false);
    expect(ok('https://s3.us-east-1.amazonaws.com/some-bucket/a.png')).toBe(false);
  });

  it('refuses any other host, a look-alike, and anything not https', () => {
    for (const u of [
      'https://evil.example.org/a.png',
      'https://attachments.asana.com.evil.example.org/a.png',
      'https://evilasana.com/a.png',
      'https://notasana.com/a.png',
      'https://example.com/attachments.asana.com/a.png',
      'https://some-bucket.s3.amazonaws.com.evil.example.org/a.png',
      'https://amazonaws.com/a.png',
      'https://ec2.us-east-1.amazonaws.com/a.png',
      'https://app.asana.org/a.png',
      'http://attachments.asana.com/a.png',
      'ftp://attachments.asana.com/a.png',
      'not a url',
      '',
    ]) expect(ok(u), u).toBe(false);
  });

  it('refuses a port other than 443, and an address with a user or password in it', () => {
    expect(ok('https://attachments.asana.com:8443/a.png')).toBe(false);
    expect(ok('https://attachments.asana.com:80/a.png')).toBe(false);
    expect(ok('https://user@attachments.asana.com/a.png')).toBe(false);
    expect(ok('https://user:pw@attachments.asana.com/a.png')).toBe(false);
  });

  it('isAsanaFileHost is case-insensitive', () => {
    expect(isAsanaFileHost('Attachments.ASANA.com')).toBe(true);
    expect(isAsanaFileHost('evil.example.org')).toBe(false);
  });

  it('never adds a credential to a file request', () => {
    expect(Object.keys(asanaFilePolicy.headersFor('https://attachments.asana.com/a.png')).map((k) => k.toLowerCase())).not.toContain('authorization');
  });
});
