import { computeReorder } from '@/lib/reorder';

/**
 * Ticket #1527 — the shared order a drag in the view switcher's "All views" writes.
 *
 * The moves are computed over the WHOLE shared list, never over what the search box left showing. A filtered list is a
 * subset: reindexing it would hand the visible rows positions 0..k and leave the hidden ones where they were, so a drag
 * made while searching would put views in an order nobody chose. With the whole list, the dragged view takes the place
 * of the one it was dropped on, whatever is hidden in between.
 *
 * Personal views are not part of this order (they live in the sidebar's Personal section), and the default view IS: the
 * sidebar leaves it out of the list, so the switcher is the only place a person can put it in order.
 */
export function sharedOrderMoves<T extends { id: string; position?: unknown; ownerUserId?: string | null }>(
  views: T[],
  activeId: string,
  overId: string,
): Array<{ id: string; position: number }> {
  return computeReorder(
    views.filter((v) => !v.ownerUserId),
    activeId,
    overId,
  );
}

/** The same moves applied to a list in place, re-sorted by position: what the screen shows while the writes are on their way. */
export function applyViewMoves<T extends { id: string; position?: number }>(
  views: T[],
  moves: Array<{ id: string; position: number }>,
): T[] {
  const to = new Map(moves.map((m) => [m.id, m.position]));
  const moved = views.map((v) => (to.has(v.id) ? { ...v, position: to.get(v.id) } : v));
  // A stable sort: views that did not move keep their relative order, and a view with no position reads as where it stands.
  const index = new Map(moved.map((v, i) => [v.id, i]));
  return moved.slice().sort((a, b) => {
    const pa = a.position ?? index.get(a.id)!;
    const pb = b.position ?? index.get(b.id)!;
    return pa - pb || index.get(a.id)! - index.get(b.id)!;
  });
}
