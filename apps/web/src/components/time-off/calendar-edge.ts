/**
 * Rolling the calendar's weeks by holding the pointer at its top or bottom edge, while an end is being picked.
 *
 * A press on a day is not a move toward an edge. Without this rule a day clicked in the first or last 36px of the strip (its top or
 * bottom row) was followed, a moment later, by the strip rolling a week under the still pointer, and the range stretched over the
 * week that came under it (ticket #1582). So holding the pointer at an edge rolls the weeks only once the pointer has travelled
 * away from where it pressed: a drag to the edge, or a glide there after a click, still rolls them; a click that stays put does not.
 */

/** How close to the top or bottom edge the pointer has to be, while picking, to roll the weeks on by itself. */
export const EDGE = 36;
/** How far the pointer has to travel from the press before the edge counts (px): more than a hand's own tremor. */
export const ARM_DISTANCE = 8;

type Point = { x: number; y: number };

export interface EdgeRoll {
  /** Which edge the pointer is in: -1 the top (weeks go back), 1 the bottom (weeks go on), 0 neither. */
  dir: -1 | 0 | 1;
  /** Where the pointer is. */
  x: number;
  y: number;
  /** Where the last mouse press on a day was, or null when none has been seen. */
  press: Point | null;
  /** The pointer has left the press by ARM_DISTANCE or more, so the edge may roll the weeks. */
  armed: boolean;
}

export const IDLE_EDGE: EdgeRoll = { dir: 0, x: 0, y: 0, press: null, armed: true };

/** A mouse press on a day, where the pointer last was: the edge does nothing until the pointer has moved away from here. */
export function pressEdge(s: EdgeRoll): EdgeRoll {
  return { ...s, press: { x: s.x, y: s.y }, armed: false };
}

/** The pointer moved to `p`, over a strip whose top and bottom are at `box` (viewport coordinates). */
export function moveEdge(s: EdgeRoll, p: Point, box: { top: number; bottom: number }): EdgeRoll {
  const dir = p.y > box.bottom - EDGE ? 1 : p.y < box.top + EDGE ? -1 : 0;
  const armed =
    s.armed || s.press === null || Math.hypot(p.x - s.press.x, p.y - s.press.y) >= ARM_DISTANCE;
  return { dir, x: p.x, y: p.y, press: s.press, armed };
}

/** The pointer left the strip. */
export const leaveEdge = (s: EdgeRoll): EdgeRoll => ({ ...s, dir: 0 });

/** What the timer does now: roll the weeks back (-1), on (1) or not at all (0). */
export const rollDirection = (s: EdgeRoll, picking: boolean): -1 | 0 | 1 =>
  picking && s.armed ? s.dir : 0;
