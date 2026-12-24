import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = readFileSync(join(__dirname, 'board-view.tsx'), 'utf8');

describe('the board with a finger (ticket #1554)', () => {
  it('a mouse drags after 6px and a finger after a short steady press, not on a pointer sensor that loses touch to scrolling', () => {
    expect(src).toMatch(/useSensor\(MouseSensor, \{ activationConstraint: \{ distance: 6 \} \}\)/);
    expect(src).toMatch(/useSensor\(TouchSensor, \{ activationConstraint: \{ delay: 250, tolerance: 8 \} \}\)/);
    expect(src).not.toMatch(/useSensor\(PointerSensor/);
  });
  it('on a phone the board snaps to the start of a column, except while a card is being dragged', () => {
    expect(src).toMatch(/max-md:snap-x/);
    expect(src).toMatch(/!dragging && 'max-md:snap-mandatory'/);
    expect(src).toMatch(/max-md:snap-start/);
  });
  it('a cancelled drag clears the lifted card', () => {
    expect(src).toMatch(/onDragCancel=\{\(\) => \{\s*setDragging\(null\);\s*setTouchStep\(null\);/);
  });
});
