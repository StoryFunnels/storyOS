import { describe, expect, it } from 'vitest';
import { layoutKey, rememberHeight, reservedHeight, TYPICAL_HEIGHT, type HeightStore } from './home-reserve';

const memory = (): HeightStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

describe('Home holds a block\'s place while it loads (ticket #1551)', () => {
  it('holds the typical height the first time', () => {
    expect(reservedHeight(layoutKey('due', false), TYPICAL_HEIGHT.due, memory())).toBe(TYPICAL_HEIGHT.due);
  });
  it('holds what the block measured last time, per layout (a phone column is not the two-column page)', () => {
    const s = memory();
    rememberHeight(layoutKey('due', false), 488, s);
    rememberHeight(layoutKey('due', true), 301.4, s);
    expect(reservedHeight(layoutKey('due', false), 330, s)).toBe(488);
    expect(reservedHeight(layoutKey('due', true), 330, s)).toBe(301);
  });
  it('a block that was empty last time holds nothing: 0 is remembered, not mistaken for "unknown"', () => {
    const s = memory();
    rememberHeight(layoutKey('needs', false), 0, s);
    expect(reservedHeight(layoutKey('needs', false), 150, s)).toBe(0);
  });
  it('blocked or garbled storage falls back to the typical height and never throws', () => {
    expect(reservedHeight('x', 77, null)).toBe(77);
    expect(() => rememberHeight('x', 10, null)).not.toThrow();
    const bad: HeightStore = { getItem: () => '{not json', setItem: () => { throw new Error('full'); } };
    expect(reservedHeight('x', 77, bad)).toBe(77);
    expect(() => rememberHeight('x', 10, bad)).not.toThrow();
    const odd: HeightStore = { getItem: () => JSON.stringify({ x: 'tall', y: -5, z: 999999, w: 40 }), setItem: () => undefined };
    expect(reservedHeight('x', 77, odd)).toBe(77);
    expect(reservedHeight('y', 77, odd)).toBe(77);
    expect(reservedHeight('z', 77, odd)).toBe(77);
    expect(reservedHeight('w', 77, odd)).toBe(40);
  });
});
