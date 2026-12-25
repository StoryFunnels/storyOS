import { z } from 'zod';

/**
 * Ticket #1490 - the options a Trello import takes. Plain values only; credential-shaped keys never get here (the shared shell refuses them
 * first), and `.strict()` makes a key nobody declared a 422 instead of a silent no-op.
 *
 *  - `archived` (default false): bring archived cards and archived lists too. Off, they are not read at all and the report says so.
 *  - `comments` (default true): bring each card's comments. Trello gives a board's comments in pages of up to 1,000, so this costs one API
 *    call per 1,000 comments, not one per card.
 *  - `files` (default true): copy each card's uploaded files into StoryOS. Every file download counts as one call against `max_api_calls`.
 *  - `max_api_calls` (default 5000): the run stops BEFORE the call that would pass this, says so, and the progress is kept; starting it
 *    again (after connecting Trello again, because the credential is deleted when a run ends) carries on. The spent calls add up.
 */
export const trelloImportOptionsSchema = z
  .object({
    archived: z.boolean().optional(),
    comments: z.boolean().optional(),
    files: z.boolean().optional(),
    max_api_calls: z.number().int().min(5).max(200_000).optional(),
  })
  .strict();
export type TrelloImportOptions = z.infer<typeof trelloImportOptionsSchema>;

export const DEFAULT_MAX_API_CALLS = 5000;
