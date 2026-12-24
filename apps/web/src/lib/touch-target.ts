/**
 * Ticket #1555: a finger needs about 44px; the visible control can stay small. On a touch screen (a coarse pointer that cannot hover) an
 * invisible pseudo-element extends the area that reacts, without moving or growing anything on screen (the way ticket #1532 did for the
 * drag grip). A mouse sees nothing change.
 *
 * Every class is written out in full, never built from a shared prefix: Tailwind only generates what it can read in the source.
 *  - `TOUCH_Y`: up and down only (22 -> 44 tall). For controls side by side in a row (a segmented control's items, chips), where reaching
 *    sideways would make neighbours overlap.
 *  - `TOUCH_Y_26`: the same for a 26px chip (to 44 tall).
 *  - `TOUCH_SMALL`: for a small icon button: 44 tall and 2px wider each side, so a 22px button is at least 24 wide too.
 *  - `TOUCH_REACH_ABSOLUTE`: for an element that is already positioned (absolute): no `relative`.
 */
export const TOUCH_Y = "[@media(hover:none)_and_(pointer:coarse)]:relative [@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:inset-x-0 [@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-[11px] [@media(hover:none)_and_(pointer:coarse)]:after:content-['']";
export const TOUCH_Y_26 = "[@media(hover:none)_and_(pointer:coarse)]:relative [@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:inset-x-0 [@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-[9px] [@media(hover:none)_and_(pointer:coarse)]:after:content-['']";
/** The 27px toolbar buttons (Display, View options, New): 9.5px each side (inside the 1px border) makes the reach 44. */
export const TOUCH_Y_27 = "[@media(hover:none)_and_(pointer:coarse)]:relative [@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:inset-x-0 [@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-[9.5px] [@media(hover:none)_and_(pointer:coarse)]:after:content-['']";
export const TOUCH_SMALL = "[@media(hover:none)_and_(pointer:coarse)]:relative [@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:-inset-x-0.5 [@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-[11px] [@media(hover:none)_and_(pointer:coarse)]:after:content-['']";
export const TOUCH_REACH_ABSOLUTE = "[@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:-inset-x-1 [@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-3 [@media(hover:none)_and_(pointer:coarse)]:after:content-['']";
