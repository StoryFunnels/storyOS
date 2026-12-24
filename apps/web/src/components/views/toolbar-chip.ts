import { cn } from '@/lib/utils';
import { TOUCH_Y_26, TOUCH_Y_27 } from '@/lib/touch-target';

/**
 * #992 / #994 — the toolbar's controls, as one set of classes so Filter, Sort, Group, Find and the pinned chips cannot
 * drift apart (the same defect the field surfaces had: each re-drew "a toolbar chip" and the copies diverged).
 * Values are the prototype's `.chip`, `.chip.active`, `.cnum`, `.pmark`, `.findbox` and `.btn`.
 */

/**
 * `.chip` — a 26px chip with a hairline (4px radius: `--r-pill` is 4px in the prototype's TIGHT theme, the one the app matches).
 *
 * An APPLIED chip (a filter, a sort, a group in force) — ticket #1275 item 6, Otto 2026-11-13, ticket #1163 wins: NOT gold (gold
 * marks agents only; the prototype's gold tint is the part of the prototype that lost) and NOT the beige selection fill
 * (`bg-active`, which says "selected"). It keeps the default button background and takes a darker ink border; the count badge
 * beside the label ("Filter 1") is the other half of the signal. Both themes clear 4.5:1 (see toolbar-chip.unit.test.ts).
 */
export function chipClass(active = false): string {
  return cn(
    'inline-flex h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-chip)] border px-2.5 text-label',
    TOUCH_Y_26,
    active
      ? 'border-ink-secondary bg-card text-ink'
      : 'border-border-default bg-card text-ink-secondary hover:border-border-strong hover:text-ink',
  );
}

/** `.cnum` — the count badge inside a chip. */
export const CHIP_COUNT =
  'ml-px inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-border-default px-1 text-[10px] font-bold tabular-nums text-ink';

/** `.pmark` — the person glyph that says "your personal filter is on", folded into the Filter chip. */
export const CHIP_PERSON =
  'inline-flex h-[15px] w-[15px] items-center justify-center rounded-full bg-border-default text-ink';

/** `.findbox` — Find once it is open: a pill with an accent border. */
export const FIND_BOX =
  'relative inline-flex h-[26px] items-center gap-1.5 rounded-[var(--radius-chip)] border border-primary-text bg-card px-[9px]';

/** `.btn` — the right-hand controls (Display, ⋯): 27px, a stronger hairline, a bold 12px label. */
export const TOOLBAR_BTN =
  `inline-flex h-[27px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] border border-border-strong bg-card px-[11px] text-label font-semibold text-ink hover:bg-hover aria-expanded:bg-hover ${TOUCH_Y_27}`;
