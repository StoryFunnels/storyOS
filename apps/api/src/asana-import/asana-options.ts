import { z } from 'zod';

/**
 * Ticket #1505 - the options an Asana import takes. Plain values only; credential-shaped keys never get here (the shared shell refuses them
 * first), and `.strict()` makes a key nobody declared a 422 instead of a silent no-op.
 *
 *  - `comments` (default true): bring each task's comments. Asana has no "comments of a whole project" call, so this costs ONE API call per
 *    task. Set it to false to skip comments (the report says so).
 *  - `files` (default true): copy each task's attachments. Also one call per task (Asana gives no attachment count to skip it by).
 *  - `max_api_calls` (default 5000): the run stops BEFORE the call that would pass this, says so, and carries on from where it stopped the
 *    next time it is started. The spent calls add up across the runs.
 */
export const asanaImportOptionsSchema = z
  .object({
    comments: z.boolean().optional(),
    files: z.boolean().optional(),
    max_api_calls: z.number().int().min(5).max(200_000).optional(),
  })
  .strict();
export type AsanaImportOptions = z.infer<typeof asanaImportOptionsSchema>;

export const DEFAULT_MAX_API_CALLS = 5000;
