import { describe, expect, it } from 'vitest';
import { errorForLog, itemRef, plainLine, reportLine, reportTitle, REPORT_LINE_MAX, REPORT_TITLE_MAX, titleOrId } from '../src/imports/report-label';

/** Ticket #1564 - how an import report names an item, and what an error may say in a log. */
describe('the title of an item in a report line', () => {
  it('is cut at a pinned length, the ellipsis counted in', () => {
    expect(REPORT_TITLE_MAX).toBe(80); // a change of this number is a decision for the report's readers: say so on the ticket
    const exactly = 'a'.repeat(80);
    expect(reportTitle(exactly)).toBe(exactly);
    const over = reportTitle('a'.repeat(81));
    expect(Array.from(over)).toHaveLength(80);
    expect(over.endsWith('\u2026')).toBe(true);
    expect(over).toBe(`${'a'.repeat(79)}\u2026`);
  });

  it('never splits a character made of two code units', () => {
    const cut = reportTitle('\u{1F600}'.repeat(100));
    expect(Array.from(cut)).toHaveLength(80);
    expect(cut).toBe(`${'\u{1F600}'.repeat(79)}\u2026`);
  });

  it('is one plain line: control, zero-width and bidirectional characters go, whitespace collapses', () => {
    expect(reportTitle('  Plan \n\t of   the\u00A0year  ')).toBe('Plan of the year');
    expect(reportTitle('Pl\u200Ban\u0000\u0007 \u202Eevil\u202C \u2066x\u2069 \uFEFFend')).toBe('Plan evil x end');
    expect(reportTitle('line one\u2028line two')).toBe('line one line two');
  });

  it('keeps markup as the characters it is: not escaped, not stripped, never turned into HTML', () => {
    expect(reportTitle('<script>alert(1)</script>')).toBe('<script>alert(1)</script>');
    expect(reportTitle('<b>x</b>')).toBe('<b>x</b>');
    expect(reportTitle('[x](javascript:alert(1))')).toBe('[x](javascript:alert(1))');
    expect(reportTitle('a & b "quoted"')).toBe('a & b "quoted"');
  });

  it('is empty for nothing, spaces only, or a value that is not text', () => {
    for (const v of ['', '   ', '\n\t', '\u200B\u200B', null, undefined, {}, false]) expect(reportTitle(v)).toBe('');
    expect(plainLine(42)).toBe('42');
  });
});

describe('naming an item', () => {
  it('uses the title, and the id only when there is no title', () => {
    expect(titleOrId('Quarterly plan', 'row-7')).toBe('Quarterly plan');
    expect(titleOrId('', 'row-7')).toBe('row-7');
    expect(titleOrId('  \u200B ', 'row-7')).toBe('row-7');
    expect(titleOrId(undefined, 'row-7')).toBe('row-7');
  });

  it('reads as a phrase a sentence can use', () => {
    expect(itemRef('row', 'Quarterly plan', 'row-7')).toBe('row "Quarterly plan"');
    expect(itemRef('row', '', 'row-7')).toBe('row with id row-7');
    expect(itemRef('card', '  ', '5f2c9d')).toBe('card with id 5f2c9d');
    expect(itemRef('task', 'x'.repeat(200), '1')).toBe(`task "${'x'.repeat(79)}\u2026"`);
  });

  it('bounds a whole line whatever it holds', () => {
    expect(reportLine('short line')).toBe('short line');
    const line = reportLine(`${'word '.repeat(200)}\u0000`);
    expect(Array.from(line)).toHaveLength(REPORT_LINE_MAX);
    expect(line.endsWith('\u2026')).toBe(true);
  });
});

describe('an error as a server log may carry it', () => {
  it('keeps the class, the code and the frames, and drops the message that may quote a title', () => {
    const e = Object.assign(new TypeError('duplicate key value violates unique constraint (Quarterly plan ZQ1564)'), { code: '23505' });
    const text = errorForLog(e);
    expect(text).toContain('TypeError');
    expect(text).toContain('23505');
    expect(text).toContain('    at ');
    expect(text).not.toContain('ZQ1564');
    expect(text).not.toContain('duplicate key');
  });

  it('does not fail on something that is not an Error', () => {
    expect(errorForLog('a title ZQ1564')).not.toContain('ZQ1564');
    expect(errorForLog(undefined)).toBeTruthy();
  });
});
