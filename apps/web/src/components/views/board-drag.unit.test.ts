import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTouchActivator, nearestByPointer, TOUCH_SCROLL_STEPS, touchAutoScroll } from './board-drag';

describe('a card held at the edge with a finger (ticket #1559)', () => {
  it('starts slow and speeds up the longer it is held, never faster than the old pace', () => {
    const speeds = TOUCH_SCROLL_STEPS.map((s) => s.acceleration);
    expect(speeds).toEqual([...speeds].sort((a, b) => a - b));
    expect(new Set(speeds).size).toBe(speeds.length);
    const first = touchAutoScroll(0);
    // The library's default is 10px every 5ms (2000px a second at the very edge) across 20% of the width.
    const perSecond = (step: number) => ((touchAutoScroll(step).acceleration ?? 0) * 1000) / (touchAutoScroll(step).interval ?? 5);
    expect(perSecond(0)).toBeLessThanOrEqual(300);
    expect(perSecond(2)).toBeLessThanOrEqual(1000);
    expect(first.threshold?.x).toBeLessThan(0.2);
    expect(touchAutoScroll(99)).toEqual(touchAutoScroll(TOUCH_SCROLL_STEPS.length - 1));
    expect(touchAutoScroll(-1)).toEqual(touchAutoScroll(0));
  });
  it('the edge zone on a 390px phone is narrower than the old 78px', () => {
    expect(390 * (touchAutoScroll(0).threshold?.x ?? 1)).toBeLessThan(60);
  });
  it('tells a finger from a mouse or key', () => {
    expect(isTouchActivator({ touches: [] })).toBe(true);
    expect(isTouchActivator({ pointerType: 'touch' })).toBe(true);
    expect(isTouchActivator({ pointerType: 'mouse' })).toBe(false);
    expect(isTouchActivator({ button: 0 })).toBe(false);
    expect(isTouchActivator(null)).toBe(false);
    expect(isTouchActivator(undefined)).toBe(false);
  });
  it('in the 11px gap between two columns the nearer column is chosen; inside a column, that column', () => {
    const cols = [
      { id: 'col:a', rect: { left: 16, right: 274 } },
      { id: 'col:b', rect: { left: 285, right: 543 } },
    ];
    expect(nearestByPointer({ x: 276, y: 100 }, cols)).toBe('col:a');
    expect(nearestByPointer({ x: 283, y: 100 }, cols)).toBe('col:b');
    expect(nearestByPointer({ x: 100, y: 100 }, cols)).toBe('col:a');
    expect(nearestByPointer({ x: 5, y: 100 }, cols)).toBe('col:a');
    expect(nearestByPointer({ x: 900, y: 100 }, cols)).toBe('col:b');
    expect(nearestByPointer({ x: 1, y: 1 }, [])).toBeNull();
  });
  it('the board uses them: a mouse keeps the default scroll, a finger the slow one, and the library rule decides first', () => {
    const src = readFileSync(join(__dirname, 'board-view.tsx'), 'utf8');
    expect(src).toMatch(/autoScroll=\{touchStep === null \? true : touchAutoScroll\(touchStep\)\}/);
    expect(src).toMatch(/collisionDetection=\{boardCollision\}/);
    expect(readFileSync(join(__dirname, 'board-drag.ts'), 'utf8')).toMatch(/const hits = rectIntersection\(args\);\s*if \(hits\.length > 0/);
  });
});
