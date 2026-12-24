/**
 * Phone table (ticket #1546): the pure rules the table view reads, so they can be tested without a browser.
 *
 * - The row gutter is always sticky. It was 56px, which a checkbox plus a two-digit row number plus the always-visible
 *   trash overflowed from row 10, so the centred content lost its left edge; a touch screen gets a wider gutter.
 * - On a phone only the title (the row's identity) stays pinned beside the gutter, and it is capped so the gutter and the
 *   pinned title together take about half the screen. The ID column scrolls away with the rest.
 * - A width set with a finger on a phone is stored on that device, never in the view's shared config.
 */

export const GUTTER_WIDTH = 56;
export const GUTTER_WIDTH_TOUCH = 72;
/** The pinned block (gutter + title) may take this share of the viewport on a phone. */
export const PHONE_PINNED_SHARE = 0.5;
const PHONE_TITLE_FLOOR = 96;

export function gutterWidth(isTouch: boolean): number {
  return isTouch ? GUTTER_WIDTH_TOUCH : GUTTER_WIDTH;
}

export function phoneFrozenTitleCap(viewportWidth: number, gutterW: number): number {
  return Math.max(PHONE_TITLE_FLOOR, Math.floor(viewportWidth * PHONE_PINNED_SHARE) - gutterW);
}

/** Is this leading column held in place while the rest scrolls? Everything leading on desktop; only the title (last leading column) on a phone. */
export function isStickyColumn(o: { pinned: boolean; isPhone: boolean; colIndex: number; frozenCount: number }): boolean {
  if (!o.pinned) return false;
  return o.isPhone ? o.colIndex === o.frozenCount - 1 : o.colIndex < o.frozenCount;
}

/** The `left` a sticky column sticks at: after the gutter and the pinned columns before it; on a phone straight after the gutter. */
export function stickyLeftFor(o: { isPhone: boolean; gutterW: number; colIndex: number; offset: number }): number {
  return o.isPhone ? o.gutterW : o.gutterW + o.offset;
}

export function columnWidthPhoneKey(viewKey: string): string {
  return `storyos:col-widths-phone:${viewKey}`;
}

/** Stored phone widths, dropping anything that is not a sane positive number (the file is the user's, not ours to trust). */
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

/** The column menu's width choices: a second way to set a width when dragging a 6px edge is not an option. */
export const COLUMN_WIDTH_PRESETS = [
  { label: 'Narrow', width: 120 },
  { label: 'Standard', width: 180 },
  { label: 'Wide', width: 300 },
] as const;
