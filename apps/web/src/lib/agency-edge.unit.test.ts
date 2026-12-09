import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENCY_EDGE_CLASS, agencyEdgeApplies, agencyEdgeFor, agencyEdgeTitle } from './agency-edge';

const SINCE = '2026-12-01T12:00:00.000Z';

describe('which records carry the edge (ticket #1205)', () => {
  it('marks a record an agent changed after the person last looked', () => {
    expect(agencyEdgeApplies('2026-12-02T09:00:00.000Z', SINCE)).toBe(true);
    expect(agencyEdgeFor('2026-12-02T09:00:00.000Z', SINCE)?.className).toBe(AGENCY_EDGE_CLASS);
  });
  it('a human-only or automation-only row has no last_ai_change_at, so it shows no mark', () => {
    for (const none of [null, undefined, '']) expect(agencyEdgeFor(none, SINCE)).toBeNull();
  });
  it('an agent change from BEFORE the last look is already seen: no mark, and equal times are not "after"', () => {
    expect(agencyEdgeApplies('2026-11-30T09:00:00.000Z', SINCE)).toBe(false);
    expect(agencyEdgeApplies(SINCE, SINCE)).toBe(false);
  });
  it('a view never looked at before has no earlier time, so nothing is "since" yet', () => {
    expect(agencyEdgeApplies('2026-12-02T09:00:00.000Z', null)).toBe(false);
    expect(agencyEdgeApplies('2026-12-02T09:00:00.000Z', undefined)).toBe(false);
  });
  it('an unreadable time marks nothing rather than everything', () => {
    expect(agencyEdgeApplies('not a date', SINCE)).toBe(false);
    expect(agencyEdgeApplies('2026-12-02T09:00:00.000Z', 'not a date')).toBe(false);
  });
  it('words the hover as the design does', () => {
    expect(agencyEdgeTitle('2026-12-02T09:00:00.000Z')).toMatch(/^Changed by an agent on .+, after you last looked$/);
  });
});

describe('one edge, no new colour (ticket #1205 AC3)', () => {
  const src = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
  it('is the existing accent token, in one place', () => {
    expect(AGENCY_EDGE_CLASS).toContain('var(--accent)');
  });
  it('the table row and the board card use the shared edge, not their own gold', () => {
    for (const f of ['components/table-view/table-view.tsx', 'components/views/board-view.tsx']) {
      expect(src(f)).toMatch(/agency-edge/);
      expect(src(f)).not.toMatch(/var\(--accent/);
    }
  });
  it('adds no column: the record row type only gains the timestamp the API already sends', () => {
    expect(src('components/table-view/use-table-data.ts')).toMatch(/last_ai_change_at\?: string \| null/);
  });
});
