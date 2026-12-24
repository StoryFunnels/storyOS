import type { AutoScrollOptions, ClientRect, CollisionDetection } from '@dnd-kit/core';
import { rectIntersection } from '@dnd-kit/core';

/**
 * Ticket #1559: a card held at the edge of a phone-width board scrolled it at about 850px a second across a wide edge zone, so columns
 * flew past. With a finger the edge zone is narrower and the scroll starts slow, then speeds up the longer the card is held, so you can
 * stop at any column. A mouse keeps the library's own behaviour.
 */
export const TOUCH_SCROLL_STEPS: ReadonlyArray<{ afterMs: number; acceleration: number }> = [
  { afterMs: 0, acceleration: 3 }, // at most ~300px a second, right at the edge
  { afterMs: 700, acceleration: 6 },
  { afterMs: 1500, acceleration: 10 },
];

/** The auto-scroll settings for a touch drag that has been held for step `step` (0 is the start). */
export function touchAutoScroll(step: number): AutoScrollOptions {
  const s = TOUCH_SCROLL_STEPS[Math.min(Math.max(step, 0), TOUCH_SCROLL_STEPS.length - 1)]!;
  // The zone is 12% of the board's width each side (47px on a 390px phone, was 20%); the speed rises towards the very edge.
  return { threshold: { x: 0.12, y: 0.2 }, acceleration: s.acceleration, interval: 10 };
}

/** Whether a drag was picked up by a finger (the touch sensor starts it from a touch event) rather than a mouse or key. */
export function isTouchActivator(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  if ('touches' in e) return true;
  return 'pointerType' in e && (e as { pointerType?: string }).pointerType === 'touch';
}

/**
 * Which column a card is over. The library's own rule (the card's box against each column's) wins whenever it finds one, so a mouse
 * drag is unchanged; only when it finds none, as in the gap between two columns, the nearest column by the pointer's horizontal distance is
 * used, so a column is always highlighted and the card lands in it.
 */
export function nearestByPointer(point: { x: number; y: number }, rects: ReadonlyArray<{ id: string; rect: Pick<ClientRect, 'left' | 'right'> }>): string | null {
  let best: { id: string; d: number } | null = null;
  for (const { id, rect } of rects) {
    const d = point.x < rect.left ? rect.left - point.x : point.x > rect.right ? point.x - rect.right : 0;
    if (!best || d < best.d) best = { id, d };
  }
  return best?.id ?? null;
}

export const boardCollision: CollisionDetection = (args) => {
  const hits = rectIntersection(args);
  if (hits.length > 0 || !args.pointerCoordinates) return hits;
  const rects: Array<{ id: string; rect: ClientRect }> = [];
  for (const c of args.droppableContainers) {
    const rect = args.droppableRects.get(c.id);
    if (rect) rects.push({ id: String(c.id), rect });
  }
  const id = nearestByPointer(args.pointerCoordinates, rects);
  const container = id === null ? undefined : args.droppableContainers.find((c) => String(c.id) === id);
  return container ? [{ id: container.id, data: { droppableContainer: container, value: 0 } }] : [];
};
