import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  columnWidthPhoneKey,
  COLUMN_WIDTH_PRESETS,
  GUTTER_WIDTH,
  GUTTER_WIDTH_TOUCH,
  gutterWidth,
  isStickyColumn,
  phoneFrozenTitleCap,
  readPhoneWidths,
  stickyLeftFor,
} from './phone-table';

describe('phone table: the pinned block', () => {
  it('the pinned title plus the gutter never take more than about half a 390px screen, with a floor for a tiny one', () => {
    const cap = phoneFrozenTitleCap(390, GUTTER_WIDTH_TOUCH);
    expect(cap + GUTTER_WIDTH_TOUCH).toBeLessThanOrEqual(195);
    expect(cap).toBeGreaterThanOrEqual(96);
    expect(phoneFrozenTitleCap(200, GUTTER_WIDTH_TOUCH)).toBe(96);
  });

  it('on a phone only the title sticks (the ID scrolls away); on desktop every leading column does', () => {
    const frozenCount = 2;
    expect([0, 1].map((colIndex) => isStickyColumn({ pinned: true, isPhone: true, colIndex, frozenCount }))).toEqual([false, true]);
    expect([0, 1].map((colIndex) => isStickyColumn({ pinned: true, isPhone: false, colIndex, frozenCount }))).toEqual([true, true]);
    // beyond the leading block, and with freezing off, nothing sticks
    expect(isStickyColumn({ pinned: true, isPhone: false, colIndex: 2, frozenCount })).toBe(false);
    expect(isStickyColumn({ pinned: false, isPhone: true, colIndex: 1, frozenCount })).toBe(false);
  });

  it('a sticky column sticks right after the gutter on a phone, after the earlier pinned columns on desktop', () => {
    expect(stickyLeftFor({ isPhone: true, gutterW: 72, colIndex: 1, offset: 76 })).toBe(72);
    expect(stickyLeftFor({ isPhone: false, gutterW: 56, colIndex: 1, offset: 76 })).toBe(132);
  });
});

describe('phone table: the row gutter', () => {
  it('is wider on touch, enough for a checkbox, a four-digit row number and the always-visible trash', () => {
    expect(gutterWidth(false)).toBe(GUTTER_WIDTH);
    expect(gutterWidth(true)).toBe(GUTTER_WIDTH_TOUCH);
    // 12 checkbox + 6 gap + 4 digits (~28) + 4 gap + 22 trash = 72
    expect(GUTTER_WIDTH_TOUCH).toBeGreaterThanOrEqual(12 + 6 + 28 + 4 + 22);
  });
});

describe('phone table: widths kept on the device', () => {
  it('reads what was stored and keeps only sane widths', () => {
    expect(readPhoneWidths('{"a":270,"b":10,"c":"x","d":5000,"e":null}')).toEqual({ a: 270 });
  });
  it('treats missing, broken or non-object storage as none', () => {
    for (const raw of [null, '', 'not json', '[1,2]', '3', 'null']) expect(readPhoneWidths(raw)).toEqual({});
  });
  it('is keyed by view, so one view\'s widths never leak into another', () => {
    expect(columnWidthPhoneKey('v1')).not.toBe(columnWidthPhoneKey('v2'));
  });
  it('offers a menu choice for narrow, standard and wide', () => {
    expect(COLUMN_WIDTH_PRESETS.map((p) => p.width)).toEqual([120, 180, 300]);
  });
});

describe('phone table: wiring (source guards)', () => {
  const view = readFileSync(join(__dirname, 'table-view.tsx'), 'utf8');
  const header = readFileSync(join(__dirname, 'header-cell.tsx'), 'utf8');

  it('the gutter is sticky unconditionally, in the header and in every row', () => {
    expect(view).not.toMatch(/pinned && 'sticky left-0/);
    expect(view.match(/sticky left-0 z-(30|10)/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('a phone resize goes to the device, not the shared view config', () => {
    const at = view.indexOf('const resizeColumn');
    expect(at).toBeGreaterThan(-1);
    const body = view.slice(at, view.indexOf('\n  };', at));
    // the phone branch returns before onColumnResize is reached
    expect(body.indexOf('isPhone')).toBeLessThan(body.indexOf('onColumnResize'));
    expect(body.slice(0, body.indexOf('return;'))).not.toContain('onColumnResize');
  });

  it('the resize handle is finger-sized, stops page scrolling and ends on cancel', () => {
    expect(header).toContain('touch-none');
    expect(header).toContain('[@media(hover:none)]:w-5');
    expect(header).toContain('onPointerCancel');
  });
});
