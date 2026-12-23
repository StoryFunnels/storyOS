import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { recordFieldDragPlan } from './record-field-drag';

const f = (id: string, extra: { isSystem?: boolean; type?: string; config?: Record<string, unknown> } = {}) => ({
  id,
  isSystem: false,
  type: 'text',
  ...extra,
});
// title, two system fields, then the user's fields in database order.
const db = [f('title', { type: 'title' }), f('created', { isSystem: true }), f('a'), f('b'), f('c'), f('d')];

describe('ticket #1528 — what dragging a field on a record writes', () => {
  it('writes the Display menu\'s order: positions over the whole list, the dragged field in the dropped one\'s place', () => {
    const { moves } = recordFieldDragPlan(db, ['a', 'b', 'c', 'd'], 'd', 'b');
    // a stays at 2; d takes 3; b and c shift to 4 and 5. The title and system fields are never written.
    expect(moves).toEqual([{ fieldId: 'a', position: 2 }, { fieldId: 'd', position: 3 }, { fieldId: 'b', position: 4 }, { fieldId: 'c', position: 5 }]);
    expect(moves.some((m) => m.fieldId === 'title' || m.fieldId === 'created')).toBe(false);
  });

  it('does nothing for a drop on itself or on something that is not in the list', () => {
    expect(recordFieldDragPlan(db, ['a', 'b'], 'a', 'a').moves).toEqual([]);
    expect(recordFieldDragPlan(db, ['a', 'b'], 'a', 'zzz').moves).toEqual([]);
  });

  it('leaves fields without an order of their own alone', () => {
    expect(recordFieldDragPlan(db, ['a', 'b', 'c', 'd'], 'd', 'b').entityOrder).toEqual([]);
  });

  it('brings a field that kept its own record order (#414) into step, so the drop keeps its place after a reload', () => {
    const forked = [f('title', { type: 'title' }), f('a', { config: { entity_order: 0 } }), f('b', { config: { entity_order: 1 } }), f('c')];
    const { entityOrder } = recordFieldDragPlan(forked, ['a', 'b', 'c'], 'c', 'a');
    // new list: title, c, a, b -> a is 2, b is 3; c has none and follows its position
    expect(entityOrder).toEqual([{ fieldId: 'a', order: 2 }, { fieldId: 'b', order: 3 }]);
  });

  it('only touches the group that was dragged', () => {
    const forked = [f('title', { type: 'title' }), f('a', { config: { entity_order: 5 } }), f('b'), f('x', { config: { entity_order: 9 } })];
    const { entityOrder } = recordFieldDragPlan(forked, ['a', 'b'], 'b', 'a');
    expect(entityOrder.map((o) => o.fieldId)).toEqual(['a']);
  });
});

describe('ticket #1528 — where the grip is, and for whom', () => {
  const src = readFileSync(fileURLToPath(new URL('./record-detail.tsx', import.meta.url)), 'utf8');
  it('a property group is draggable only by someone who may change the database, and never the System group', () => {
    expect(src).toContain("draggable={schemaEditable && group !== 'System'}");
  });
  it('has a drag context per group, so a drop cannot land in another group', () => {
    const body = src.slice(src.indexOf('function PropertyGroupRows'), src.indexOf('function PropertyRow'));
    expect(body).toContain('<DndContext');
    expect(body.match(/<DndContext/g)).toHaveLength(1);
    expect(src).toMatch(/<PropertyGroupRows[\s\S]{0,400}onDrop=/);
  });
  it('the body rows and the property rows use the one shared grip, which a phone keeps showing', () => {
    expect(src).toContain('<DragGrip');
    expect(src.match(/<DragGrip/g)!.length).toBe(2);
    expect(src).not.toContain('GripVertical');
    const grip = readFileSync(fileURLToPath(new URL('../ui/drag-grip.tsx', import.meta.url)), 'utf8');
    expect(grip).toContain('opacity-0');
    expect(grip).not.toContain('data-hint-only');
  });
});
