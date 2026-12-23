import { describe, expect, it } from 'vitest';
import { CUTOVER_DISCLOSURE, cutoverOutcome, cutoverPercent, cutoverProgressLine, cutoverShouldPoll, hostedImagesNote, skippedNote, type CutoverJob, type OwnershipTeam } from './linear-cutover';

const job = (over: Partial<CutoverJob> = {}): CutoverJob => ({ state: 'running', started_at: '2026-12-10T10:00:00Z', finished_at: null, progress: null, ...over });
const team = (cutover: CutoverJob | null, owner: 'linear' | 'storyos' = 'linear'): OwnershipTeam => ({ team_key: 'ISSUE', owner, cut_over_at: null, cutover });

describe('cutoverOutcome (ticket #1424)', () => {
  it('a failed cutover says the owner did not change AND why', () => {
    const o = cutoverOutcome(team(job({ state: 'failed', error: 'Linear team ISSUE has 5400 issues but 5396 were fetched' })));
    expect(o).toMatchObject({ kind: 'failed' });
    expect((o as { message: string }).message).toMatch(/still owned by Linear/);
    expect((o as { message: string }).message).toMatch(/5400 issues but 5396/);
  });

  it('a member who is not shown the error still gets the fact that it failed', () => {
    expect((cutoverOutcome(team(job({ state: 'failed' }))) as { message: string }).message).toMatch(/did not happen/);
  });

  it('a running job shows reading first, then how far the writing has got', () => {
    expect(cutoverProgressLine(job())).toMatch(/Reading the team from Linear/);
    const writing = job({ progress: { stage: 'writing', issues_total: 5400, issues_written: 1200, updated_at: 'x' } });
    expect(cutoverProgressLine(writing)).toBe('Writing issues: 1,200 of 5,400.');
    expect(cutoverPercent(writing)).toBe(22);
  });

  it('has no percentage while it cannot measure one, and never goes over 100', () => {
    expect(cutoverPercent(job())).toBeNull();
    expect(cutoverPercent(job({ progress: { stage: 'writing', issues_total: 0, issues_written: 0, updated_at: 'x' } }))).toBeNull();
    expect(cutoverPercent(job({ progress: { stage: 'writing', issues_total: 10, issues_written: 12, updated_at: 'x' } }))).toBe(100);
  });

  it('a team that never had a job has nothing to report', () => {
    expect(cutoverOutcome(team(null))).toEqual({ kind: 'none' });
  });

  it('polls only while a job is going', () => {
    expect(cutoverShouldPoll(undefined)).toBe(false);
    expect(cutoverShouldPoll([team(job({ state: 'done' }), 'storyos'), team(job({ state: 'failed' }))])).toBe(false);
    expect(cutoverShouldPoll([team(job())])).toBe(true);
  });

  it('names the numbers a cutover could not place, and a member gets the count', () => {
    expect(skippedNote(['ISSUE-5630', 'ISSUE-5631'], 2)).toMatch(/ISSUE-5630, ISSUE-5631/);
    expect(skippedNote([], 3)).toMatch(/3 Linear issues were left out/);
    expect(skippedNote([], 0)).toBeNull();
    expect(skippedNote(Array.from({ length: 25 }, (_, i) => `ISSUE-${i}`), 25)).toMatch(/and 5 more/);
  });

  it('the disclosure tells the admin it runs on the server and that a failure changes nothing', () => {
    expect(CUTOVER_DISCLOSURE).toMatch(/server/);
    expect(CUTOVER_DISCLOSURE).toMatch(/nothing changes/);
  });
});

describe('hostedImagesNote (ticket #1478)', () => {
  const withImages = (c?: { descriptions: number; comments: number }): OwnershipTeam => ({ team_key: 'ENG', owner: 'linear', cut_over_at: null, cutover: null, linear_hosted_images: c });
  it('says nothing for a member (no count) and at 0 — an absent count is not zero', () => {
    expect(hostedImagesNote(withImages(undefined))).toBeNull();
    expect(hostedImagesNote(withImages({ descriptions: 0, comments: 0 }))).toBeNull();
  });
  it('says what is counted (descriptions and comments that hold images), and never promises a repair clears it', () => {
    const n = hostedImagesNote(withImages({ descriptions: 2, comments: 1 }))!;
    expect(n).toContain('2 descriptions and 1 comment still hold images that live in Linear.');
    expect(n).not.toMatch(/repair/i);
    expect(n).not.toMatch(/\d+ images/);
  });
  it('is singular for one, and omits an empty part', () => {
    expect(hostedImagesNote(withImages({ descriptions: 0, comments: 1 }))).toContain('1 comment still holds an image that lives in Linear.');
    expect(hostedImagesNote(withImages({ descriptions: 3, comments: 0 }))).toContain('3 descriptions still hold images that live in Linear.');
  });
});
