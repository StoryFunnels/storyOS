import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Phone: the table row's open button did nothing. `useOpenRecord` only opens the split panel at md and up; below that it calls the
 * `navigate` it is handed, and the button handed none. Every other view passed one. This pins the button's call, and that the title link
 * (which has no `navigate` on purpose: the `<Link>` navigates by itself) is the only table call site without one.
 */
const src = readFileSync(join(__dirname, 'table-view.tsx'), 'utf8');

describe('table view: opening a record below md', () => {
  it('the open button hands useOpenRecord a navigate', () => {
    const at = src.indexOf('<OpenRecordButton');
    expect(at).toBeGreaterThan(-1);
    const call = src.slice(at, src.indexOf('/>', at));
    expect(call).toContain('onOpen=');
    expect(call).toContain('router.push(recordHref(ws, db, row))');
  });

  it('only the title link calls openRecord without a navigate', () => {
    const calls = [...src.matchAll(/openRecord\(/g)].map((m) => m.index!);
    const withoutNavigate = calls.filter((i) => {
      const until = src.slice(i, i + 400);
      const end = until.search(/\);\s*\n|\)\)\}\n/);
      return !until.slice(0, end > 0 ? end : 400).includes('router.push');
    });
    expect(withoutNavigate).toHaveLength(1);
    // That one is the title <Link>: it carries its own href.
    expect(src.slice(withoutNavigate[0]! - 700, withoutNavigate[0]!)).toContain('href={recordHref(ws, db, row)}');
  });
});
