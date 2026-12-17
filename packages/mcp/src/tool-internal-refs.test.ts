import { describe, expect, it } from 'vitest';
import { listedText } from './tool-wire.test-helper.js';

/**
 * ticket #1413 - tool descriptions are instructions shipped to every connected AI, and a public directory listing shows them to reviewers.
 * A ticket number ("#230"), an ADR ("ADR-0010") or an internal file ("personal-space.md", "coverage.ts") means nothing to either, costs
 * budget (the listed descriptions share a 60,000-character allowance) and reads as an unfinished product. Scanned over tools/list, the
 * same text a client reads, so a new description that carries one fails here instead of being found by hand.
 *
 * Not flagged on purpose: SKILL.md (the Agent Skills file format that import_skill and export_skill are about), and hex colours like
 * "#3366ff" (a digit run followed by hex letters is not a ticket).
 */

const INTERNAL_REF: Array<[string, RegExp]> = [
  ['ticket or issue number', /#\d+\b/],
  ['"ticket N"', /\bticket\s+\d+/i],
  ['ADR', /\bADR-\d+/],
  ['internal file', /\b(?!SKILL\.md\b)[\w-]+\.(?:md|ts|tsx|mjs)\b/],
  ['coverage list', /\bcoverage\b[^.]{0,20}\blist\b|\bEXCLUDED\b/],
];

describe('ticket #1413 - no listed text carries an internal reference', () => {
  it('the patterns match the shapes they exist for and leave the allowed ones alone', () => {
    for (const bad of ['#230: match-or-create', '(ticket #1218)', 'see ADR-0010', 'per personal-space.md', 'see coverage.ts', 'ticket 1195']) {
      expect(INTERNAL_REF.some(([, re]) => re.test(bad)), bad).toBe(true);
    }
    for (const fine of ['a SKILL.md with frontmatter', 'a hex like "#3366ff"', 'record 12', 'Markdown body']) {
      expect(INTERNAL_REF.some(([, re]) => re.test(fine)), fine).toBe(false);
    }
  });

  it('no title, description or parameter description of any tool matches', async () => {
    const found: string[] = [];
    for (const [where, text] of await listedText()) {
      for (const [label, re] of INTERNAL_REF) {
        const m = re.exec(text);
        if (m) found.push(`${where}: ${label} "${m[0]}"`);
      }
    }
    expect(found).toEqual([]);
  });
});
