import { describe, expect, it } from 'vitest';
import { currencyExponent, formatMoney, fromMinorUnits } from './stripe-money';

describe('Stripe minor units → real money (ticket #1470)', () => {
  it('two-decimal currencies divide by 100 without float noise', () => {
    expect(fromMinorUnits(1250, 'usd')).toBe(12.5);
    expect(fromMinorUnits(1999, 'EUR')).toBe(19.99);
    expect(fromMinorUnits(1, 'gbp')).toBe(0.01);
    expect(fromMinorUnits(0, 'usd')).toBe(0);
    expect(fromMinorUnits(-500, 'usd')).toBe(-5);
  });

  it('a zero-decimal currency (JPY, KRW, VND) is NOT divided', () => {
    expect(fromMinorUnits(1250, 'jpy')).toBe(1250);
    expect(fromMinorUnits(50000, 'KRW')).toBe(50000);
    expect(currencyExponent('vnd')).toBe(0);
  });

  it('a three-decimal currency (BHD, KWD) divides by 1000', () => {
    expect(fromMinorUnits(12500, 'bhd')).toBe(12.5);
    expect(fromMinorUnits(1, 'kwd')).toBe(0.001);
    expect(currencyExponent('JOD')).toBe(3);
  });

  it('ISK, UGX, HUF and TWD are two-decimal in the Stripe API, whatever the currency does at a till', () => {
    for (const c of ['isk', 'ugx', 'huf', 'twd']) expect(currencyExponent(c)).toBe(2);
    expect(fromMinorUnits(10000, 'isk')).toBe(100);
  });

  it('an unknown currency is two-decimal; a missing amount is null, never 0', () => {
    expect(currencyExponent('xyz')).toBe(2);
    expect(currencyExponent(null)).toBe(2);
    expect(fromMinorUnits(undefined, 'usd')).toBeNull();
    expect(fromMinorUnits(null, 'usd')).toBeNull();
    expect(fromMinorUnits('1250', 'usd')).toBeNull();
    expect(fromMinorUnits(Number.NaN, 'usd')).toBeNull();
  });

  it('formatMoney renders its own number of places', () => {
    expect(formatMoney(12.5, 'usd')).toBe('12.50 USD');
    expect(formatMoney(1250, 'jpy')).toBe('1250 JPY');
    expect(formatMoney(12.5, 'bhd')).toBe('12.500 BHD');
    expect(formatMoney(null, 'usd')).toBe('');
  });
});
