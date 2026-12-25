import { describe, expect, it } from 'vitest';
import { isMondayFileHost, mondayFilePolicy } from './monday-files';

/**
 * Ticket #1506: which addresses the importer may request when it copies a file. Nothing else may be requested. No database needed.
 * `*.monday.app` and `*.monday.com` are DELIBERATELY wide: monday.com's public docs say only "a public URL" for an asset and name no
 * narrower file host, so the policy admits monday's own domains and the S3 bucket monday has used, and pins that here.
 */
describe('mondayFilePolicy.allowFirst', () => {
  const ok = (u: string) => mondayFilePolicy.allowFirst(u);

  it('allows monday.com\'s own hosts over https (port 443 or none)', () => {
    expect(ok('https://files-monday-com.s3.amazonaws.com/8101/sample.png?X-Amz-Expires=3600')).toBe(true);
    expect(ok('https://files-monday-com.s3.eu-west-1.amazonaws.com/a.png')).toBe(true);
    expect(ok('https://files-monday-com.s3-us-west-2.amazonaws.com/a.png')).toBe(true);
    expect(ok('https://monday.com/a.png')).toBe(true);
    expect(ok('https://cdn.monday.com/a.png')).toBe(true);
    expect(ok('https://files.monday.app/a.png')).toBe(true);
    expect(ok('https://files.monday.com:443/a.png')).toBe(true);
    expect(ok('https://FILES.Monday.COM/a.png')).toBe(true);
  });

  it('DELIBERATE: any subdomain of monday.app and monday.com is allowed (the docs name no narrower host), pinned here', () => {
    expect(ok('https://anything.monday.app/a.png')).toBe(true);
    expect(ok('https://a.b.monday.app/a.png')).toBe(true);
    expect(ok('https://a.b.monday.com/a.png')).toBe(true);
  });

  it('refuses look-alike hosts: suffix, prefix, embedded-dot and path tricks', () => {
    for (const u of [
      'https://evilmonday.app/a.png',
      'https://evilmonday.com/a.png',
      'https://notmonday.com/a.png',
      'https://monday.app/a.png', // the bare .app apex is not a monday file host
      'https://monday.app.evil.com/a.png',
      'https://monday.com.evil.com/a.png',
      'https://files.monday.com.evil.example.org/a.png',
      'https://monday-com.evil.example.org/a.png',
      'https://example.com/files.monday.com/a.png',
      'https://example.com/?h=files.monday.com',
      'https://files-monday-com.s3.amazonaws.com.evil.example.org/a.png',
      'https://files-monday-com.evil.amazonaws.com/a.png',
      'https://s3.amazonaws.com/files-monday-com/a.png',
      'https://other-bucket.s3.amazonaws.com/a.png',
      'https://amazonaws.com/a.png',
      'https://evil.example.org/a.png',
      'not a url',
      '',
    ]) expect(ok(u), u).toBe(false);
  });

  it('refuses anything that is not https', () => {
    for (const u of ['http://files.monday.com/a.png', 'ftp://files.monday.com/a.png', 'file:///etc/passwd', 'data:text/plain,x', '//files.monday.com/a.png']) {
      expect(ok(u), u).toBe(false);
    }
  });

  it('refuses a port other than 443', () => {
    for (const p of [80, 8443, 8080, 444]) expect(ok(`https://files.monday.com:${p}/a.png`), String(p)).toBe(false);
  });

  it('refuses an address with a user or a password in it, including the host-confusion form', () => {
    expect(ok('https://user@files.monday.com/a.png')).toBe(false);
    expect(ok('https://user:pw@files.monday.com/a.png')).toBe(false);
    expect(ok('https://:pw@files.monday.com/a.png')).toBe(false);
    expect(ok('https://files.monday.com@evil.example.org/a.png')).toBe(false); // the real host is evil.example.org
    expect(ok('https://files.monday.com:pw@evil.example.org/a.png')).toBe(false);
  });

  it('isMondayFileHost is case-insensitive', () => {
    expect(isMondayFileHost('Files.MONDAY.com')).toBe(true);
    expect(isMondayFileHost('evilmonday.app')).toBe(false);
  });
});

describe('mondayFilePolicy.headersFor', () => {
  it('never returns an Authorization (or cookie) header, for a monday host or for any other', () => {
    for (const u of ['https://files.monday.com/a.png', 'https://files-monday-com.s3.amazonaws.com/a.png', 'https://evil.example.org/a.png', 'https://monday.app.evil.com/a.png', 'http://files.monday.com/a.png']) {
      const names = Object.keys(mondayFilePolicy.headersFor(u)).map((k) => k.toLowerCase());
      expect(names, u).not.toContain('authorization');
      expect(names, u).not.toContain('cookie');
      expect(names, u).not.toContain('api-version');
    }
  });
});
