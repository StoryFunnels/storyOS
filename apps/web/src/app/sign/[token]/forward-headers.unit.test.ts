import { describe, expect, it } from 'vitest';
import { signerForwardHeaders } from './forward-headers';

const h = (o: Record<string, string>) => ({ get: (n: string) => o[n] ?? null });

describe('the signer page forwards the browser, not itself (ticket #1467)', () => {
  it('takes the first hop of x-forwarded-for and the user agent', () => {
    expect(signerForwardHeaders(h({ 'x-forwarded-for': '203.0.113.9, 10.0.0.2', 'user-agent': 'Mobile Safari' }))).toEqual({ 'x-signer-ip': '203.0.113.9', 'x-signer-user-agent': 'Mobile Safari' });
  });
  it('falls back to x-real-ip', () => {
    expect(signerForwardHeaders(h({ 'x-real-ip': '198.51.100.4' }))).toEqual({ 'x-signer-ip': '198.51.100.4' });
  });
  it('sends nothing it does not have, and caps a hostile user agent', () => {
    expect(signerForwardHeaders(h({}))).toEqual({});
    expect(signerForwardHeaders(h({ 'user-agent': 'x'.repeat(5000) }))['x-signer-user-agent']).toHaveLength(400);
  });
});
