/**
 * The order the command palette shows its rows in, and so the order Enter and the arrow keys walk. One function, so the screen and
 * the key that runs the first row cannot disagree (ticket #1576: Enter on "vacation" ran "Create vacation" because Create sorts
 * above Actions, while the Time off result sat further down).
 *
 * "Best match" is a group only a row that is the answer to the typed words is put in (today: Time off, for its own words). It leads;
 * every other search keeps the order it always had.
 */
export type PaletteGroup = 'Best match' | 'Records' | 'Create' | 'Places' | 'Actions';

export const PALETTE_GROUP_ORDER: ReadonlyArray<PaletteGroup> = ['Best match', 'Records', 'Create', 'Places', 'Actions'];

/** The rows in display order: group by group, each group keeping the order its rows arrived in. */
export function orderPaletteRows<T extends { group: PaletteGroup }>(rows: ReadonlyArray<T>): T[] {
  return PALETTE_GROUP_ORDER.flatMap((g) => rows.filter((r) => r.group === g));
}
