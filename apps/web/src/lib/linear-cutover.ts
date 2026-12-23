/**
 * The Linear cutover panel's view-model (ticket #1424), as pure functions so what the page tells an admin can be tested.
 * Field names are the API's: `GET /workspaces/:ws/linear/ownership` (`LinearService.readOwnership`).
 *
 * The final read of a team is a background job on the server; the page starts it (202), then READS it. Two rules:
 *  - The server decides the state (`cutover.state`). A job whose process died is already reported `failed` by the API, so this never
 *    guesses from timestamps.
 *  - A failed cutover shows its reason on the page, in words. The owner did not change, and the page says that too.
 */

export interface CutoverProgress {
  stage: 'reading' | 'writing' | 'finishing';
  issues_total: number | null;
  issues_written: number;
  updated_at: string;
}

export interface CutoverJob {
  state: 'running' | 'done' | 'failed';
  started_at: string;
  finished_at: string | null;
  progress: CutoverProgress | null;
  /** Admins only: why it failed. */
  error?: string;
  /** Admins only: the Linear issues the read could not place because another record holds their number. */
  skipped_issues?: Array<{ identifier: string; holder_title: string }>;
  /** Everyone: how many (a member gets the count, not the titles). */
  skipped_count?: number;
}

export interface OwnershipTeam {
  team_key: string;
  owner: 'linear' | 'storyos';
  cut_over_at: string | null;
  cutover: CutoverJob | null;
  /** Admins only (ticket #1478): images the mirror still points at on Linear's own servers. Absent for a member. */
  linear_hosted_images?: { descriptions: number; comments: number };
}

/** Keep asking while any team's job is going; a quiet page costs nothing. */
export function cutoverShouldPoll(teams: OwnershipTeam[] | undefined): boolean {
  return Boolean(teams?.some((t) => t.cutover?.state === 'running'));
}

const count = (n: number) => n.toLocaleString('en-US');

/** What a running job is doing, in words: reading Linear, then how far the writing has got. */
export function cutoverProgressLine(job: CutoverJob): string {
  const p = job.progress;
  if (!p || p.stage === 'reading') return 'Reading the team from Linear. A large team takes several minutes.';
  if (p.stage === 'finishing') return 'Almost done: moving the issue counter and switching the team over.';
  const total = p.issues_total;
  return total === null ? `Writing issues: ${count(p.issues_written)} so far.` : `Writing issues: ${count(p.issues_written)} of ${count(total)}.`;
}

/** The share of the writing that is done, 0 to 100, or null while there is nothing to measure it against (still reading). */
export function cutoverPercent(job: CutoverJob): number | null {
  const p = job.progress;
  if (!p || p.stage === 'reading' || p.issues_total === null || p.issues_total <= 0) return null;
  return Math.min(100, Math.floor((p.issues_written / p.issues_total) * 100));
}

export type CutoverOutcome =
  | { kind: 'none' }
  | { kind: 'running'; line: string; percent: number | null }
  | { kind: 'failed'; message: string }
  | { kind: 'done'; skipped: string[]; skippedCount: number };

/** What the panel shows for one team. A team that is `storyos`-owned and has no job (cut over before jobs existed) has nothing to report. */
export function cutoverOutcome(team: OwnershipTeam): CutoverOutcome {
  const job = team.cutover;
  if (!job) return { kind: 'none' };
  if (job.state === 'running') return { kind: 'running', line: cutoverProgressLine(job), percent: cutoverPercent(job) };
  if (job.state === 'failed') {
    const why = job.error ? ` ${job.error}` : '';
    return { kind: 'failed', message: `The switch did not happen: ${team.team_key} is still owned by Linear.${why}` };
  }
  const skipped = (job.skipped_issues ?? []).map((s) => s.identifier);
  return { kind: 'done', skipped, skippedCount: job.skipped_count ?? skipped.length };
}

/** The sentence under the Hand to StoryOS button: what pressing it does, said before it is pressed. */
export const CUTOVER_DISCLOSURE =
  'StoryOS reads the whole team from Linear one last time, then it owns the records: nothing Linear says is written into them again. This runs on the server and takes several minutes for a large team; you can leave this page. If the read fails, nothing changes and this page says why.';

/** The issues the final read could not place, as one sentence, or null when there were none. */
export function skippedNote(skipped: string[], skippedCount: number): string | null {
  if (skippedCount === 0) return null;
  if (skipped.length === 0) return `${skippedCount} Linear ${skippedCount === 1 ? 'issue was' : 'issues were'} left out because a record in StoryOS already holds that number.`;
  const shown = skipped.slice(0, 20).join(', ');
  const more = skipped.length > 20 ? ` and ${skipped.length - 20} more` : '';
  return `Left out because a record in StoryOS already holds the number: ${shown}${more}. Their StoryOS records were not touched.`;
}

/**
 * Ticket #1478: the line that says images still live in Linear (it counts descriptions and comments, not images). Shown while descriptions + comments > 0, hidden at 0, and never for a
 * member (the API sends the count to admins only; an absent count is NOT zero, so it says nothing rather than "0 images").
 * The count includes an image that can never be copied (a failed or non-image file), so it can stay above 0 after a repair: this says
 * what is true ("still live in Linear"), and never promises that a repair will clear it.
 */
export function hostedImagesNote(team: OwnershipTeam): string | null {
  const c = team.linear_hosted_images;
  if (!c) return null;
  const total = c.descriptions + c.comments;
  if (total <= 0) return null;
  // The API counts the descriptions and comments that hold at least one Linear image, NOT the images: so say what is counted.
  const places = [
    c.descriptions > 0 ? `${count(c.descriptions)} ${c.descriptions === 1 ? 'description' : 'descriptions'}` : null,
    c.comments > 0 ? `${count(c.comments)} ${c.comments === 1 ? 'comment' : 'comments'}` : null,
  ]
    .filter(Boolean)
    .join(' and ');
  const holds = total === 1 ? 'still holds an image that lives' : 'still hold images that live';
  return `${places} ${holds} in Linear. Until they are copied into StoryOS they depend on your Linear workspace: if it is closed, they stop loading.`;
}
