/**
 * Phone table (ticket #1546, Dara's spec https://share.storyos.dev/tables-on-a-phone/): the pure rules the table view reads, so they can be
 * tested without a browser.
 *
 * - The row gutter is always sticky, on desktop too. It is a fixed grid (checkbox, number, trash). The number sits in a slot as wide as the
 *   largest row number in the view (from the TOTAL count, so page 2 loading does not move it) and is right-aligned, so 1, 10, 100 and 1000
 *   end on one line and the checkbox never moves.
 * - On a phone the gutter and the frozen columns take at most 52% of the width: ID fits its digits, Name takes the rest (min 96) and ends
 *   in an ellipsis. A width the person set wins.
 * - A width set with a finger on a phone is that phone's own (localStorage, per view; Otto's ruling 24 Dec): it never reaches the view's
 *   shared config, and the desktop's widths are not the phone's defaults either.
 */

/** ~7.5px per tabular digit at the table's text size. */
const DIGIT_PX = 7.5;
export const PHONE_PINNED_SHARE = 0.52;
export const PHONE_NAME_MIN = 96;
export const PHONE_ID_MIN = 44;
export const DESKTOP_GUTTER_MIN = 56;

export function rowNumberDigits(total: number): number {
  return Math.max(2, String(Math.max(0, Math.floor(total))).length);
}

/** The number's slot: 0 while the ID column is the row's number (#1004: one number per row). */
export function numberSlot(total: number, idShown: boolean): number {
  return idShown ? 0 : Math.ceil(rowNumberDigits(total) * DIGIT_PX);
}

/** 8 + 16 checkbox + 6 + slot + 6 + 16 trash + 8 on a phone; 8 + 12 + 6 + max(slot, 16) + 8, at least 56, on desktop. */
export function gutterWidth(o: { isPhone: boolean; total: number; idShown: boolean }): number {
  const slot = numberSlot(o.total, o.idShown);
  return o.isPhone ? 8 + 16 + 6 + slot + 6 + 16 + 8 : Math.max(DESKTOP_GUTTER_MIN, 8 + 12 + 6 + Math.max(slot, 16) + 8);
}

/** The ID column on a phone: as wide as its digits ("1000" is 52). */
export function phoneIdWidth(total: number): number {
  return Math.max(PHONE_ID_MIN, 12 + 10 * String(Math.max(0, Math.floor(total))).length);
}

/** Below this, freezing the ID next to Name leaves Name too short to read (Otto's ruling, 24 Dec: about 140px). */
export const PHONE_NAME_FLOOR = 140;

/** Does the ID stay frozen on a phone? Only while Name still gets at least PHONE_NAME_FLOOR after it. The saved pinning never changes: ID just scrolls with the rest. */
export function idFreezesOnPhone(o: { viewportWidth: number; gutterW: number; idW: number }): boolean {
  return Math.floor(o.viewportWidth * PHONE_PINNED_SHARE) - o.gutterW - o.idW >= PHONE_NAME_FLOOR;
}

/** Name takes what the frozen budget leaves (idW is 0 when the ID is not frozen). */
export function phoneNameWidth(o: { viewportWidth: number; gutterW: number; idW: number }): number {
  return Math.max(PHONE_NAME_MIN, Math.floor(o.viewportWidth * PHONE_PINNED_SHARE) - o.gutterW - o.idW);
}

/** Is this leading column held in place while the rest scrolls? Every leading column, when freezing is on. */
export function isStickyColumn(o: { pinned: boolean; colIndex: number; frozenCount: number }): boolean {
  return o.pinned && o.colIndex < o.frozenCount;
}

/** The `left` a sticky column sticks at: after the gutter and the pinned columns before it. */
export function stickyLeftFor(o: { gutterW: number; offset: number }): number {
  return o.gutterW + o.offset;
}

export function columnWidthPhoneKey(viewKey: string): string {
  return `storyos:col-widths-phone:${viewKey}`;
}

/** Stored phone widths, dropping anything that is not a sane positive number (storage is the user's, not ours to trust). */
export function readPhoneWidths(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 40 && v <= 1200) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export const MIN_COLUMN_WIDTH = 48;
export const WIDTH_STEP = 20;
export function clampWidth(w: number): number {
  return Math.min(1200, Math.max(MIN_COLUMN_WIDTH, Math.round(w)));
}
