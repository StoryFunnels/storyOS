import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOUCH_REACH_ABSOLUTE, TOUCH_SMALL, TOUCH_Y, TOUCH_Y_26, TOUCH_Y_27 } from './touch-target';

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');

describe('finger-sized targets (ticket #1555)', () => {
  it('every extension is touch-only: a mouse sees nothing change', () => {
    for (const c of [TOUCH_Y, TOUCH_Y_26, TOUCH_Y_27, TOUCH_SMALL, TOUCH_REACH_ABSOLUTE]) {
      for (const cls of c.split(' ')) expect(cls.startsWith('[@media(hover:none)_and_(pointer:coarse)]:')).toBe(true);
    }
  });
  it('items that sit side by side reach up and down only, so neighbours never overlap', () => {
    expect(TOUCH_Y).toContain('after:inset-x-0');
    expect(TOUCH_Y_26).toContain('after:inset-x-0');
    expect(TOUCH_SMALL).toContain('after:-inset-x-0.5'); // 22 -> 26: at least 24 wide, still clear of a neighbour 4px away
  });
  it('the named controls use it: Day/Week/Month, chips, pin/star, view options, Open and Change in the feed, the record drag handle', () => {
    expect(read('components/ui/segmented.tsx')).toContain('TOUCH_Y');
    expect(read('components/views/toolbar-chip.ts')).toContain('TOUCH_Y_26');
    const tab = read('components/views/view-tab.tsx');
    expect((tab.match(/TOUCH_SMALL/g) ?? []).length).toBeGreaterThanOrEqual(3); // import + pin + options
    const feed = read('components/views/feed-view.tsx');
    expect((feed.match(/TOUCH_Y\b/g) ?? []).length).toBeGreaterThanOrEqual(3); // import + Open + Change
    expect(read('components/entity/scalar-fields.tsx')).toContain('TOUCH_REACH_ABSOLUTE');
  });
});
