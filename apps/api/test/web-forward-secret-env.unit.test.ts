import { describe, expect, it } from 'vitest';
import { envSchema } from '../src/config/env';

/**
 * Ticket #1500 — docker-compose.yml passes `WEB_FORWARD_SECRET: ${WEB_FORWARD_SECRET:-}`, so an operator who never set the
 * variable hands the API container an EMPTY string, not an absent variable. The schema is `min(16)`: without the empty-means-unset
 * rule that single compose line would stop every default install from booting. A short NON-empty value must still be refused
 * loudly: the operator believes it protects the signer's audit trail.
 */
const parse = (extra: Record<string, string | undefined>) => envSchema.parse({ ...extra });

describe('WEB_FORWARD_SECRET in the API env schema (ticket #1500)', () => {
  it('unset parses, and stays unset', () => {
    expect(parse({}).WEB_FORWARD_SECRET).toBeUndefined();
  });

  it('an EMPTY string (what compose passes when .env does not set it) parses as unset', () => {
    expect(parse({ WEB_FORWARD_SECRET: '' }).WEB_FORWARD_SECRET).toBeUndefined();
  });

  it('a 16+ character value is kept verbatim', () => {
    const v = 'x'.repeat(16);
    expect(parse({ WEB_FORWARD_SECRET: v }).WEB_FORWARD_SECRET).toBe(v);
    expect(parse({ WEB_FORWARD_SECRET: 'fake-test-secret-0123456789abcdef' }).WEB_FORWARD_SECRET).toBe('fake-test-secret-0123456789abcdef');
  });

  it('a short non-empty value is REJECTED, not treated as unset', () => {
    expect(() => parse({ WEB_FORWARD_SECRET: 'short' })).toThrow(/WEB_FORWARD_SECRET|16/);
    expect(() => parse({ WEB_FORWARD_SECRET: 'x'.repeat(15) })).toThrow();
    // whitespace is a value, not "empty": it must not silently switch the feature off while looking configured
    expect(() => parse({ WEB_FORWARD_SECRET: ' ' })).toThrow();
  });
});
