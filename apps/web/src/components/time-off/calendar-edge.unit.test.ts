import { describe, expect, it } from 'vitest';
import {
  ARM_DISTANCE,
  EDGE,
  IDLE_EDGE,
  type EdgeRoll,
  leaveEdge,
  moveEdge,
  pressEdge,
  rollDirection,
} from './calendar-edge';

// The strip on screen: 552px tall, top at y=215. Its first row is 215-307, its last 675-767.
const BOX = { top: 215, bottom: 767 };
const at = (s: EdgeRoll, x: number, y: number) => moveEdge(s, { x, y }, BOX);
/** The hand reaches (x, y) and presses there: a click on the day under it. */
const clickAt = (x: number, y: number) => pressEdge(at(IDLE_EDGE, x, y));

describe('the edge rolls the weeks only once the pointer has travelled (ticket #1582)', () => {
  it('a click in the bottom row, with the pointer then held still, does not roll the weeks', () => {
    const s = clickAt(545, 767 - 18);
    expect(s.dir).toBe(1);
    expect(rollDirection(s, true)).toBe(0);
  });

  it('a click in the top row, with the pointer then held still, does not roll the weeks', () => {
    const s = clickAt(545, 215 + 18);
    expect(s.dir).toBe(-1);
    expect(rollDirection(s, true)).toBe(0);
  });

  it('a hand that trembles after the click does not arm it', () => {
    let s = clickAt(545, 767 - 18);
    s = at(s, 546, 767 - 19);
    s = at(s, 544, 767 - 17);
    s = at(s, 545 + ARM_DISTANCE / 2, 767 - 18);
    expect(rollDirection(s, true)).toBe(0);
  });

  it('holding at the bottom edge still rolls the weeks on after a glide there from a click in the middle', () => {
    let s = clickAt(545, 450);
    s = at(s, 545, 600);
    s = at(s, 545, 767 - 12);
    expect(rollDirection(s, true)).toBe(1);
  });

  it('holding at the top edge still rolls the weeks back after a glide there', () => {
    let s = clickAt(545, 450);
    s = at(s, 545, 300);
    s = at(s, 545, 215 + 10);
    expect(rollDirection(s, true)).toBe(-1);
  });

  it('a press in the bottom row dragged on down to the edge rolls the weeks', () => {
    let s = clickAt(545, 767 - 30);
    s = at(s, 545, 767 - 30 + ARM_DISTANCE + 1);
    expect(rollDirection(s, true)).toBe(1);
  });

  it('once armed it stays armed until the next press', () => {
    let s = clickAt(545, 450);
    s = at(s, 545, 767 - 10);
    expect(rollDirection(s, true)).toBe(1);
    s = at(s, 545, 767 - 10);
    expect(rollDirection(s, true)).toBe(1);
    s = pressEdge(s);
    expect(rollDirection(s, true)).toBe(0);
  });

  it('nothing rolls when no end is being picked, or when the pointer is in the middle or has left the strip', () => {
    const armed = at(clickAt(545, 450), 545, 767 - 10);
    expect(rollDirection(armed, false)).toBe(0);
    expect(rollDirection(at(armed, 545, 450), true)).toBe(0);
    expect(rollDirection(leaveEdge(armed), true)).toBe(0);
  });

  it('with no press seen (the end was chosen from the chips above the calendar) the edge works at once', () => {
    const s = at(IDLE_EDGE, 545, 767 - 10);
    expect(rollDirection(s, true)).toBe(1);
  });

  it('the edge is the first and last EDGE pixels of the strip', () => {
    expect(at(IDLE_EDGE, 0, BOX.bottom - EDGE - 1).dir).toBe(0);
    expect(at(IDLE_EDGE, 0, BOX.bottom - EDGE + 1).dir).toBe(1);
    expect(at(IDLE_EDGE, 0, BOX.top + EDGE + 1).dir).toBe(0);
    expect(at(IDLE_EDGE, 0, BOX.top + EDGE - 1).dir).toBe(-1);
  });
});
