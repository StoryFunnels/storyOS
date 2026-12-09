import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { authSwitchHref, isOauthRequest, oauthResumeUrl } from './oauth-resume';

const REQ = 'client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A8765%2Fcb&response_type=code&scope=openid+storyos.mcp&state=s1&code_challenge=X&code_challenge_method=S256&prompt=consent';
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('resuming a connector\'s authorize request after sign-in or sign-up (ticket #1407)', () => {
  it('recognises an authorize request, and only that', () => {
    expect(isOauthRequest(REQ)).toBe(true);
    expect(isOauthRequest('?' + REQ)).toBe(true);
    expect(isOauthRequest('next=%2Fw%2F1')).toBe(false);
    expect(isOauthRequest('client_id=abc')).toBe(false);
    expect(isOauthRequest('client_id=abc&redirect_uri=x&response_type=token')).toBe(false);
    expect(isOauthRequest('')).toBe(false);
  });

  it('resumes at the authorize endpoint with the whole request, minus the page\'s copy of prompt', () => {
    const url = oauthResumeUrl(REQ, '')!;
    expect(url.startsWith('/api/v1/auth/mcp/authorize?')).toBe(true);
    const q = new URL(url, 'http://x').searchParams;
    expect(q.get('client_id')).toBe('abc');
    expect(q.get('redirect_uri')).toBe('http://localhost:8765/cb');
    expect(q.get('code_challenge')).toBe('X');
    expect(q.get('state')).toBe('s1');
    expect(q.has('prompt')).toBe(false);
    expect(oauthResumeUrl(REQ, 'https://api.example')!.startsWith('https://api.example/api/v1/auth/mcp/authorize?')).toBe(true);
  });

  it('is null for anything that is not a connector request, so ordinary next handling stays', () => {
    expect(oauthResumeUrl('next=%2Fw%2F1', '')).toBeNull();
    expect(oauthResumeUrl('', '')).toBeNull();
  });

  it('the Sign up / Sign in link keeps the connector request whole; otherwise it keeps next as before', () => {
    expect(authSwitchHref('/signup', REQ, '/signup?next=%2Fw%2F1')).toBe('/signup?' + REQ);
    expect(authSwitchHref('/login', '?' + REQ, '/login')).toBe('/login?' + REQ);
    expect(authSwitchHref('/signup', 'next=%2Fw%2F1', '/signup?next=%2Fw%2F1')).toBe('/signup?next=%2Fw%2F1');
  });

  it('both pages use it: the link, and the jump after a successful sign-in or sign-up', () => {
    for (const f of ['../app/(auth)/login/page.tsx', '../app/(auth)/signup/page.tsx']) {
      const src = read(f);
      expect(src).toContain('oauthResumeUrl(');
      expect(src).toContain('authSwitchHref(');
      expect(src).toContain('window.location.assign(resume)');
    }
  });
});
