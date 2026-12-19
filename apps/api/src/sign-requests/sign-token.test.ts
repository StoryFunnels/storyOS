import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { codeMatches, hashSignCode, mintSignerSession, mintSignerToken, newSignCode, parseSignerSession, parseSignerToken } from './sign-token';

describe('signer credentials (ticket #1439)', () => {
  const id = randomUUID();

  it('a link round-trips, is short enough for a path parameter, and carries no secret in the clear', () => {
    const t = mintSignerToken(id, 3);
    expect(t.length).toBeLessThanOrEqual(100); // Fastify refuses a path parameter longer than this: a longer link would 404 for everyone
    expect(parseSignerToken(t)).toEqual({ signerId: id, tokenVersion: 3 });
  });

  it('a link with any part changed, or for another signer or version, does not verify', () => {
    const t = mintSignerToken(id, 1);
    const [payload, sig] = t.split('.') as [string, string];
    expect(parseSignerToken(`${payload}.${sig.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))}`)).toBeNull();
    expect(parseSignerToken(`${mintSignerToken(randomUUID(), 1).split('.')[0]}.${sig}`)).toBeNull();
    expect(parseSignerToken(`${mintSignerToken(id, 2).split('.')[0]}.${sig}`)).toBeNull();
    for (const junk of ['', '.', 'a.b', 'a.b.c', `${t}.x`, `${payload}`, '😀.😀']) expect(parseSignerToken(junk)).toBeNull();
  });

  it('a code is six digits, and is stored as a hash bound to the signer', () => {
    for (let i = 0; i < 50; i++) expect(newSignCode()).toMatch(/^\d{6}$/);
    const h = hashSignCode(id, '123456');
    expect(h).not.toContain('123456');
    expect(codeMatches(id, '123456', h)).toBe(true);
    expect(codeMatches(id, '123457', h)).toBe(false);
    expect(codeMatches(randomUUID(), '123456', h)).toBe(false); // one signer's stored hash is no use on another's row
    expect(codeMatches(id, '123456', 'not-hex')).toBe(false);
  });

  it('a session works for its signer, version and time only', () => {
    const now = Date.now();
    const s = mintSignerSession(id, 1, now + 60_000);
    expect(parseSignerSession(s, now)).toEqual({ signerId: id, tokenVersion: 1 });
    expect(parseSignerSession(s, now + 60_001)).toBeNull();
    const parts = s.split('.');
    expect(parseSignerSession([parts[0], '2', parts[2], parts[3]].join('.'), now)).toBeNull();
    expect(parseSignerSession([parts[0], parts[1], String(now + 9_999_999), parts[3]].join('.'), now)).toBeNull();
    expect(parseSignerSession([randomUUID(), parts[1], parts[2], parts[3]].join('.'), now)).toBeNull();
    // A link is not a session and a session is not a link.
    expect(parseSignerSession(mintSignerToken(id, 1), now)).toBeNull();
    expect(parseSignerToken(s)).toBeNull();
  });
});
