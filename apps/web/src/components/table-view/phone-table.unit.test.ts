import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clampWidth,
  columnWidthPhoneKey,
  gutterWidth,
  idFreezesOnPhone,
  isStickyColumn,
  numberSlot,
  phoneIdWidth,
  phoneNameWidth,
  readPhoneWidths,
  rowNumberDigits,
  stickyLeftFor,
} from './phone-table';

describe('the row gutter (Dara: a fixed grid, number right-aligned in a slot sized from the total)', () => {
  it('the slot is as wide as the largest row number, at least two digits, and 0 while the ID is the number', () => {
    expect(rowNumberDigits(7)).toBe(2);
    expect(rowNumberDigits(1000)).toBe(4);
    expect(numberSlot(1000, true)).toBe(0);
    expect(numberSlot(1000, false)).toBeGreaterThan(numberSlot(99, false));
  });

  it('1, 10, 100 and 1000 rows: the phone gutter grows with the digits, so the checkbox never moves and the number never clips', () => {
    const g = (total: number) => gutterWidth({ isPhone: true, total, idShown: false });
    expect(g(1000)).toBeGreaterThan(g(100));
    expect(g(100)).toBeGreaterThan(g(9));
    // room for 8 + checkbox 16 + 6 + a 4-digit slot + 6 + trash 16 + 8
    expect(g(1000)).toBeGreaterThanOrEqual(8 + 16 + 6 + 30 + 6 + 16 + 8);
  });

  it('with the ID column showing the number slot is empty, so the phone gutter is its smallest; desktop is never under 56', () => {
    const idShown = gutterWidth({ isPhone: true, total: 1000, idShown: true });
    expect(idShown).toBeLessThan(gutterWidth({ isPhone: true, total: 1000, idShown: false }));
    expect(gutterWidth({ isPhone: false, total: 3, idShown: true })).toBe(56);
    expect(gutterWidth({ isPhone: false, total: 1000, idShown: false })).toBeGreaterThanOrEqual(56);
  });
});

describe('phone: the frozen block takes at most about half the screen', () => {
  it('gutter + ID + Name stay within 52% of 390 (203px) when Name is at its default, and Name is never under 96', () => {
    const gutterW = gutterWidth({ isPhone: true, total: 1000, idShown: true });
    const idW = phoneIdWidth(1000);
    const name = phoneNameWidth({ viewportWidth: 390, gutterW, idW });
    expect(name).toBeGreaterThanOrEqual(96);
    expect(gutterW + idW + name).toBeLessThanOrEqual(Math.max(203, gutterW + idW + 96));
  });

  it('ID fits its digits (min 44; "1000" is 52)', () => {
    expect(phoneIdWidth(5)).toBe(44);
    expect(phoneIdWidth(1000)).toBe(52);
  });

  it('every leading column sticks on a phone too (gutter, ID and Name); freezing off sticks none', () => {
    const frozenCount = 2;
    expect([0, 1, 2].map((colIndex) => isStickyColumn({ pinned: true, colIndex, frozenCount }))).toEqual([true, true, false]);
    expect(isStickyColumn({ pinned: false, colIndex: 1, frozenCount })).toBe(false);
    expect(stickyLeftFor({ gutterW: 56, offset: 52 })).toBe(108);
  });
});

describe('widths kept on the device', () => {
  it('reads what was stored and keeps only sane widths; broken storage is none', () => {
    expect(readPhoneWidths('{"a":270,"b":10,"c":"x","d":5000,"e":null}')).toEqual({ a: 270 });
    for (const raw of [null, '', 'not json', '[1,2]', '3', 'null']) expect(readPhoneWidths(raw)).toEqual({});
  });
  it('is keyed by view, so one view\'s widths never leak into another', () => {
    expect(columnWidthPhoneKey('v1')).not.toBe(columnWidthPhoneKey('v2'));
  });
  it('a width is at least 48 and at most 1200', () => {
    expect(clampWidth(10)).toBe(48);
    expect(clampWidth(5000)).toBe(1200);
    expect(clampWidth(150.4)).toBe(150);
  });
});

describe('wiring (source guards)', () => {
  const view = readFileSync(join(__dirname, 'table-view.tsx'), 'utf8');
  const header = readFileSync(join(__dirname, 'header-cell.tsx'), 'utf8');

  it('the gutter is sticky unconditionally, in the header and in every row', () => {
    expect(view).not.toMatch(/pinned && 'sticky left-0/);
    expect(view.match(/sticky left-0 z-(30|10)/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('a phone resize goes to the device, not the shared view config, and a phone ignores the desktop widths', () => {
    const at = view.indexOf('const resizeColumn');
    const body = view.slice(at, view.indexOf('\n  };', at));
    expect(body.indexOf('isPhone')).toBeLessThan(body.indexOf('onColumnResize'));
    expect(body.slice(0, body.indexOf('return;'))).not.toContain('onColumnResize');
    const w = view.slice(view.indexOf('const widthOf'), view.indexOf('const resizeColumn'));
    expect(w.slice(w.indexOf('if (isPhone)'), w.indexOf('return widths[')).includes('columnWidths')).toBe(false);
  });

  it('the grip is visible on touch, a 24px touch-none target, and pointer cancel ends the drag; a width label shows while dragging', () => {
    expect(header).toContain('touch-none');
    expect(header).toContain('[@media(hover:none)]:w-6');
    expect(header).toContain('onPointerCancel');
    expect(header).toContain('column-width-label');
  });

  it('the column menu has Column width… between Freeze and Hide, opening inside the menu (not a dialog)', () => {
    const freeze = header.indexOf("'Unfreeze column' : 'Freeze column'");
    const width = header.indexOf('column-width-item');
    const hide = header.indexOf('Hide field');
    expect(freeze).toBeLessThan(width);
    expect(width).toBeLessThan(hide);
    expect(header).toContain('e.preventDefault()');
    expect(header).toContain('Fit to content');
    expect(header).toContain('Reset');
  });
});

describe('the ID freezes on a phone only while Name keeps about 140px (Otto, 24 Dec, ticket #1546/#1552)', () => {
  it('390 wide, 60px gutter, 44px ID: Name would get 99px, so the ID scrolls with the rest', () => {
    expect(idFreezesOnPhone({ viewportWidth: 390, gutterW: 60, idW: 44 })).toBe(false);
  });
  it('a wider phone with room freezes it; the line is exactly 140', () => {
    expect(idFreezesOnPhone({ viewportWidth: 500, gutterW: 60, idW: 44 })).toBe(true);
    expect(idFreezesOnPhone({ viewportWidth: 500, gutterW: 60, idW: 60 })).toBe(true); // 260 - 60 - 60 = 140
    expect(idFreezesOnPhone({ viewportWidth: 500, gutterW: 60, idW: 61 })).toBe(false); // 139
  });
  it('Name then takes the whole budget after the gutter', () => {
    expect(phoneNameWidth({ viewportWidth: 390, gutterW: 60, idW: 0 })).toBe(Math.floor(390 * 0.52) - 60);
  });
  it('the timeline reads the same rule and cap, and hides its splitter on a phone', () => {
    const src = readFileSync(join(__dirname, '../views/timeline-view.tsx'), 'utf8');
    expect(src).toMatch(/idFreezesOnPhone\(/);
    expect(src).toMatch(/PHONE_PINNED_SHARE/);
    expect(src).toMatch(/max-md:hidden/);
  });
});
