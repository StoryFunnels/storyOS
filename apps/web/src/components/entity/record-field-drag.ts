import { arrayMove } from '@dnd-kit/sortable';
import { fieldReorderMoves } from '@/lib/reorder';

/**
 * Ticket #1528 — what dragging a field on a record writes.
 *
 * It writes the SAME order the Display menu writes: each field's `position`, through `fieldReorderMoves` over the database's
 * full field list (so the dragged field takes the place of the one it was dropped on, and the title and system fields keep
 * theirs). A record falls back to that order for any field that has no order of its own.
 *
 * A field that DOES have its own (`entity_order`, from the days a record's order could be forked, #414) would ignore the
 * new position and the drop would appear to do nothing. So those fields, among the ones in the dragged group, get
 * `entity_order` set to their new index in the same list: the two orders then agree, and the drop keeps its place after a
 * reload. Fields without an `entity_order` are left alone.
 */
export function recordFieldDragPlan<
  T extends { id: string; isSystem: boolean; type: string; config?: Record<string, unknown> | null },
>(
  databaseFields: T[],
  groupIds: readonly string[],
  activeId: string,
  overId: string,
): { moves: Array<{ fieldId: string; position: number }>; entityOrder: Array<{ fieldId: string; order: number }> } {
  const moves = fieldReorderMoves(databaseFields, activeId, overId);
  if (moves.length === 0) return { moves, entityOrder: [] };
  const from = databaseFields.findIndex((f) => f.id === activeId);
  const to = databaseFields.findIndex((f) => f.id === overId);
  const index = new Map(arrayMove(databaseFields, from, to).map((f, i) => [f.id, i]));
  const inGroup = new Set(groupIds);
  const entityOrder = databaseFields
    .filter((f) => inGroup.has(f.id) && typeof f.config?.['entity_order'] === 'number')
    .map((f) => ({ fieldId: f.id, order: index.get(f.id)! }))
    .filter((o) => o.order !== databaseFields.find((f) => f.id === o.fieldId)!.config!['entity_order']);
  return { moves, entityOrder };
}
