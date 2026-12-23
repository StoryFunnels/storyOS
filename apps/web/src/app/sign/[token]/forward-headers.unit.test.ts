import { describe, expect, it } from 'vitest';
import { signerForwardHeaders } from './forward-headers';

const SECRET = 'a-long-enough-secret-1234';
const h = (o: Record<string, string>) => ({ get: (n: string) => o[n] ?? null });

describe('the signer page forwards the browser, not itself (ticket #1467)', () => {
  it('takes the LAST hop of x-forwarded-for (the proxy-seen one) and the user agent', () => {
    expect(signerForwardHeaders(h({ 'x-forwarded-for': '10.0.0.2, 203.0.113.9', 'user-agent': 'Mobile Safari' }), SECRET)).toEqual({ 'x-web-forward-secret': SECRET, 'x-signer-ip': '203.0.113.9', 'x-signer-user-agent': 'Mobile Safari' });
  });
  it('falls back to x-real-ip', () => {
    expect(signerForwardHeaders(h({ 'x-real-ip': '198.51.100.4' }), SECRET)).toEqual({ 'x-web-forward-secret': SECRET, 'x-signer-ip': '198.51.100.4' });
  });
  it('sends nothing it does not have, and caps a hostile user agent', () => {
    expect(signerForwardHeaders(h({}), SECRET)).toEqual({ 'x-web-forward-secret': SECRET });
    expect(signerForwardHeaders(h({ 'user-agent': 'x'.repeat(5000) }), SECRET)['x-signer-user-agent']).toHaveLength(400);
  });
  it('without a secret (unset or under 16 characters) it forwards nothing, so the API records the connection itself', () => {
    const inc = h({ 'x-forwarded-for': '203.0.113.9', 'user-agent': 'UA' });
    expect(signerForwardHeaders(inc, undefined)).toEqual({});
    expect(signerForwardHeaders(inc, 'short')).toEqual({});
  });
  it('an EMPTY secret forwards nothing (ticket #1500: docker compose passes WEB_FORWARD_SECRET= as an empty string when it is unset)', () => {
    const inc = h({ 'x-forwarded-for': '203.0.113.9', 'user-agent': 'UA' });
    expect(signerForwardHeaders(inc, '')).toEqual({});
    // the default argument reads process.env at call time, the path the running server takes
    const before = process.env['WEB_FORWARD_SECRET'];
    try {
      process.env['WEB_FORWARD_SECRET'] = '';
      expect(signerForwardHeaders(inc)).toEqual({});
    } finally {
      if (before === undefined) delete process.env['WEB_FORWARD_SECRET'];
      else process.env['WEB_FORWARD_SECRET'] = before;
    }
  });
  it('never forwards a client-supplied X-Signer-* or secret header: only x-forwarded-for / x-real-ip / user-agent are read', () => {
    const out = signerForwardHeaders(h({ 'x-signer-ip': '6.6.6.6', 'x-signer-user-agent': 'forged', 'x-web-forward-secret': 'forged-secret-123456' }), SECRET);
    expect(out).toEqual({ 'x-web-forward-secret': SECRET });
  });
  it('a fake leading x-forwarded-for entry typed by the client never wins: the forwarded IP is the proxy-seen one', () => {
    // The client sends `X-Forwarded-For: 6.6.6.6`; our edge proxy appends the address it saw, 203.0.113.9.
    const out = signerForwardHeaders(h({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.9' }), SECRET);
    expect(out['x-signer-ip']).toBe('203.0.113.9');
    expect(Object.values(out)).not.toContain('6.6.6.6');
  });
});
