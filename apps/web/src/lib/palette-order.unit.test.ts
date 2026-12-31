import { describe, expect, it } from 'vitest';
import { matchesTimeOff, timeOffSearchResult } from './time-off-findable';
import { orderPaletteRows, type PaletteGroup } from './palette-order';

interface R { key: string; group: PaletteGroup }

/** The rows the palette builds for a query, the way command-palette.tsx does: Create rows from the typed text, then the actions. */
function rowsFor(query: string, viewer: { on: boolean; role: string }): R[] {
  const rows: R[] = [{ key: 'create:members', group: 'Create' }, { key: 'create:other', group: 'Create' }, { key: 'act:home', group: 'Actions' }];
  const result = timeOffSearchResult(viewer);
  if (result && matchesTimeOff(query)) rows.push({ key: 'act:time-off', group: 'Best match' });
  return rows;
}

describe('ticket #1576: Enter on a Time off word opens Time off, not "Create"', () => {
  it('"vacation" + Enter runs the first row, and it is Time off, for a member and an admin', () => {
    for (const role of ['member', 'admin']) {
      expect(orderPaletteRows(rowsFor('vacation', { on: true, role }))[0]!.key, role).toBe('act:time-off');
    }
  });

  it('every word the ticket names puts it first, and an admin with it off gets it first too', () => {
    for (const q of ['time off', 'holiday', 'leave', 'sick', 'day off', "who's out"]) {
      expect(orderPaletteRows(rowsFor(q, { on: true, role: 'member' }))[0]!.key, q).toBe('act:time-off');
    }
    expect(orderPaletteRows(rowsFor('vacation', { on: false, role: 'admin' }))[0]!.key).toBe('act:time-off');
  });

  it('what must NOT change: other searches keep Create first, and no result means no Best match row', () => {
    expect(orderPaletteRows(rowsFor('invoice', { on: true, role: 'member' })).map((r) => r.key)).toEqual(['create:members', 'create:other', 'act:home']);
    expect(orderPaletteRows(rowsFor('vacation', { on: false, role: 'member' }))[0]!.key).toBe('create:members');
    expect(orderPaletteRows(rowsFor('vacation', { on: true, role: 'guest' }))[0]!.key).toBe('create:members');
  });

  it('rows inside a group keep the order they arrived in', () => {
    const rows: R[] = [{ key: 'a2', group: 'Actions' }, { key: 'r1', group: 'Records' }, { key: 'a1', group: 'Actions' }];
    expect(orderPaletteRows(rows).map((r) => r.key)).toEqual(['r1', 'a2', 'a1']);
  });
});
