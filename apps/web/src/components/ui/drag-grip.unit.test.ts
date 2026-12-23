import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = readFileSync(fileURLToPath(new URL('./drag-grip.tsx', import.meta.url)), 'utf8');

describe('ticket #1532 — the grip is finger-sized on a touch screen, and only there', () => {
  it('extends the target to 44x44 with an invisible pseudo-element on a coarse pointer', () => {
    // 20x24 visible button + 12px each side + 10px top/bottom = 44x44.
    expect(src).toContain('[@media(hover:none)_and_(pointer:coarse)]:after:-inset-x-3');
    expect(src).toContain('[@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-2.5');
  });
  it('never applies the extension to a mouse, and keeps the grip positioned so the extension has an anchor', () => {
    expect(src).not.toMatch(/(^|[\s'"])after:-inset/); // every after: utility sits behind the coarse-pointer media variant
    expect(src).toContain("'relative flex touch-none");
  });
});
