import { describe, expect, it } from 'vitest';
import { looksLikeStripeKey, scrubStripeKeys, scrubStripeKeysDeep } from './stripe-key-scrub';

describe('scrubStripeKeys (ticket #1470)', () => {
  it.each([
    'rk_test_51Nabcdefgh12345678',
    'rk_li' + 've_51Nabcdefgh12345678',
    'sk_li' + 've_51Nabcdefgh12345678',
    'pk_test_51Nabcdefgh12345678',
    'whsec_abcdef1234567890',
    'rk_li' + 've_********1234', // the masked form Stripe echoes back
  ])('removes %s wherever it sits in a sentence', (key) => {
    const out = scrubStripeKeys(`Invalid API Key provided: ${key}. Try again.`);
    expect(out).not.toContain(key);
    expect(out).toContain('Invalid API Key provided');
    expect(out).toContain('Try again.');
  });

  it('leaves ordinary text, ids and non-strings alone', () => {
    expect(scrubStripeKeys('cus_123 paid in_456 via price_789; ask_me_later_live')).toBe('cus_123 paid in_456 via price_789; ask_me_later_live');
    expect(scrubStripeKeys(42)).toBe(42);
    expect(scrubStripeKeys(null)).toBeNull();
  });

  it('scrubs a deep copy and never mutates the caller\'s object; an Error keeps its name', () => {
    const input = { a: ['x rk_test_ABCDEFGH1234'], err: new TypeError('bad rk_test_ABCDEFGH1234') };
    const out = scrubStripeKeysDeep(input) as typeof input;
    expect(JSON.stringify(out.a)).not.toContain('ABCDEFGH1234');
    expect(out.err.message).not.toContain('ABCDEFGH1234');
    expect(out.err.stack).not.toContain('ABCDEFGH1234');
    expect(out.err.name).toBe('TypeError');
    expect(input.a[0]).toContain('rk_test_ABCDEFGH1234');
    expect(input.err.message).toContain('rk_test_ABCDEFGH1234');
  });

  it('looksLikeStripeKey is strict about the whole value', () => {
    expect(looksLikeStripeKey('rk_test_abc123')).toBe(true);
    expect(looksLikeStripeKey('Bearer rk_test_abc123')).toBe(false);
  });
});
