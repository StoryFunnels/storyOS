import { describe, expect, it } from 'vitest';
import { cleanIp, cleanUserAgent, signerOrigin, UA_MAX } from './signer-origin';

const SECRET = 'a-shared-secret-of-16plus';
const req = (headers: Record<string, string | string[]>, ip = '10.0.0.9') => ({ ip, headers }) as never;

describe('signerOrigin (ticket #1467)', () => {
  const fwd = { 'x-signer-ip': '198.51.100.7', 'x-signer-user-agent': 'Real/1.0', 'user-agent': 'node-fetch' };

  it('honours the forwarded values only with the secret', () => {
    expect(signerOrigin(req({ ...fwd, 'x-web-forward-secret': SECRET }), SECRET)).toEqual({ ip: '198.51.100.7', userAgent: 'Real/1.0' });
  });
  it.each([
    ['no secret header', fwd, SECRET],
    ['a wrong secret', { ...fwd, 'x-web-forward-secret': SECRET + 'x' }, SECRET],
    ['a secret of another length', { ...fwd, 'x-web-forward-secret': 'short' }, SECRET],
    ['the server has no secret configured, even when the header is empty', { ...fwd, 'x-web-forward-secret': '' }, undefined],
    ['the server has no secret configured and a header is sent', { ...fwd, 'x-web-forward-secret': SECRET }, undefined],
  ])('ignores them with %s', (_n, headers, secret) => {
    expect(signerOrigin(req(headers), secret)).toEqual({ ip: '10.0.0.9', userAgent: 'node-fetch' });
  });
  it('falls back per value, and never throws on garbage', () => {
    const h = { 'x-web-forward-secret': SECRET, 'user-agent': 'node' };
    expect(signerOrigin(req({ ...h, 'x-signer-ip': '1.2.3.4, 5.6.7.8', 'x-signer-user-agent': 'ok' }), SECRET)).toEqual({ ip: '10.0.0.9', userAgent: 'ok' });
    expect(signerOrigin(req({ ...h, 'x-signer-ip': '2001:db8::1', 'x-signer-user-agent': '\u0000' }), SECRET)).toEqual({ ip: '2001:db8::1', userAgent: 'node' });
  });
  it('validates', () => {
    expect(cleanIp('203.0.113.9')).toBe('203.0.113.9');
    expect(cleanIp('2001:db8::1')).toBe('2001:db8::1');
    for (const bad of ['', 'x', '1.2.3.4:80', '1.2.3', '1.2.3.4/24', 'a'.repeat(100), undefined]) expect(cleanIp(bad as string)).toBeNull();
    expect(cleanUserAgent('x'.repeat(1000))).toHaveLength(UA_MAX);
    expect(cleanUserAgent('line\nbreak')).toBeNull();
  });
});
