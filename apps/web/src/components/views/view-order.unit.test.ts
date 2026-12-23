import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { computeReorder } from '@/lib/reorder';
import { applyViewMoves, sharedOrderMoves } from './view-order';
import { reorderPinned } from './pinned-tabs';

const v = (id: string, position?: number, ownerUserId?: string) => ({ id, position, ownerUserId });
const five = [v('a', 0), v('b', 1), v('c', 2), v('d', 3), v('e', 4)];
const orderAfter = (list: ReturnType<typeof v>[], moves: Array<{ id: string; position: number }>) =>
  applyViewMoves(list as never, moves).map((x) => x.id);

describe('ticket #1527 — the shared order a drag in "All views" writes', () => {
  it('puts the dragged view where the one it was dropped on stood, and writes only the views that moved', () => {
    const moves = sharedOrderMoves(five, 'd', 'b');
    expect(orderAfter(five, moves)).toEqual(['a', 'd', 'b', 'c', 'e']);
    expect(moves.map((m) => m.id).sort()).toEqual(['b', 'c', 'd']); // a and e keep their positions: not written
  });

  it('orders the DEFAULT view like any other: the sidebar leaves it out, so this is the only place it can be moved', () => {
    // `a` is the default view. Dragged to the bottom, it takes the last position; nothing special-cases it.
    const moves = sharedOrderMoves(five, 'a', 'e');
    expect(orderAfter(five, moves)).toEqual(['b', 'c', 'd', 'e', 'a']);
    expect(moves.find((m) => m.id === 'a')).toEqual({ id: 'a', position: 4 });
  });

  it('leaves personal views out of the order: they are not in the switcher, and their positions are not the shared run', () => {
    const list = [v('a', 0), v('mine', 1, 'user-1'), v('b', 2), v('c', 3)];
    const moves = sharedOrderMoves(list, 'c', 'a');
    expect(moves.some((m) => m.id === 'mine')).toBe(false);
    expect(orderAfter(list.filter((x) => !x.ownerUserId), moves)).toEqual(['c', 'a', 'b']);
  });

  it('while searching, a drop is still placed in the WHOLE list: hidden views are not reshuffled around it', () => {
    // The search shows a, c, e (b and d are hidden). Dragging a onto e, on the screen: [c, e, a].
    const shown = five.filter((x) => ['a', 'c', 'e'].includes(x.id));
    const right = orderAfter(five, sharedOrderMoves(five, 'a', 'e'));
    expect(right).toEqual(['b', 'c', 'd', 'e', 'a']); // a lands where e stood; b, c, d, e each close the gap
    // Computed over what the search left showing, the same drop re-indexes only the shown rows (to the shown run's
    // positions) and leaves b and d where they were: a different order, which nobody chose.
    const wrong = orderAfter(five, computeReorder(shown, 'a', 'e'));
    expect(wrong).not.toEqual(right);
  });

  it('cannot be asked to move a view that is not in the list, or onto itself', () => {
    expect(sharedOrderMoves(five, 'zzz', 'a')).toEqual([]);
    expect(sharedOrderMoves(five, 'a', 'zzz')).toEqual([]);
    expect(sharedOrderMoves(five, 'a', 'a')).toEqual([]);
  });

  it('honours the stored positions when they have gaps (a view deleted earlier), not the array index', () => {
    const gappy = [v('a', 0), v('b', 5), v('c', 9)];
    const moves = sharedOrderMoves(gappy, 'c', 'a');
    expect(orderAfter(gappy, moves)).toEqual(['c', 'a', 'b']);
  });
});

describe('ticket #1527 — the order shown while the writes are on their way', () => {
  it('re-sorts by the new positions and keeps unmoved views in their relative order', () => {
    expect(orderAfter(five, [{ id: 'e', position: 0 }, { id: 'a', position: 1 }, { id: 'b', position: 2 }, { id: 'c', position: 3 }, { id: 'd', position: 4 }])).toEqual([
      'e', 'a', 'b', 'c', 'd',
    ]);
    expect(orderAfter(five, [])).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('ticket #1527 — "Pinned" is the person\'s own list', () => {
  it('a drop among the pinned rows the search left showing moves them and keeps the pinned ones it hid', () => {
    // stored: a, b, c. The search shows a and c. Dragging c onto a: c, a, and b (hidden) is still pinned.
    expect(reorderPinned(['a', 'b', 'c'], ['a', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
  });
});

describe('ticket #1527 — what the switcher offers, and to whom', () => {
  const src = readFileSync(fileURLToPath(new URL('./view-switcher.tsx', import.meta.url)), 'utf8');
  it('shows the line only to someone who can reorder the shared list, and gives "All views" its grip only to them', () => {
    expect(src).toMatch(/\{canReorder && \(\s*<p [^>]*>\s*Drag to reorder for everyone\. The star adds a view to your tabs\./);
    expect(src).toContain("grip={group === 'pinned' || canReorder}");
    // The shared drop is refused on the client too, not only left to the API's 403.
    expect(src).toContain('if (!canReorder || !e.over');
  });
  it('uses the one shared grip (the sidebar\'s icon, size and colour), shown on hover; the global touch rule keeps it on a phone', () => {
    expect(src).toContain("import { DragGrip } from '@/components/ui/drag-grip'");
    expect(src).toContain('hoverClass="group-hover:opacity-100"');
    expect(src).not.toContain('data-hint-only'); // that opt-out is what would HIDE it on a phone
    const grip = readFileSync(fileURLToPath(new URL('../ui/drag-grip.tsx', import.meta.url)), 'utf8');
    expect(grip).toContain('<GripVertical className={iconClass} />');
    expect(grip).toContain("iconClass = 'h-3 w-3'");
    expect(grip).toContain('text-faint opacity-0');
  });
  it('is the grip that lifts a row, not the whole row, so scrolling the list with a finger never moves a view', () => {
    expect(src).toMatch(/ref=\{setActivatorNodeRef\}\s*\{\.\.\.attributes\}\s*\{\.\.\.listeners\}/);
    const grip = readFileSync(fileURLToPath(new URL('../ui/drag-grip.tsx', import.meta.url)), 'utf8');
    expect(grip).toContain('touch-none');
  });
});
