import { z } from 'zod';

/**
 * Ticket #1504 - the options a ClickUp import takes. Plain values only; credential-shaped keys never get here (the shared shell refuses
 * them first), and `.strict()` makes a key nobody declared a 422 instead of a silent no-op.
 *
 *  - `comments` (default true): bring each task's comments. ClickUp has no "comments of a whole list" call, so this costs ONE API call per
 *    task. ClickUp allows 100 calls a minute per token, so a big list takes a while; set it to false to skip comments (the report says so).
 *  - `max_api_calls` (default 5000): the run stops BEFORE the call that would pass this, says so, and carries on from where it stopped the
 *    next time it is started. The spent calls add up across the runs.
 */
export const clickupImportOptionsSchema = z
  .object({
    comments: z.boolean().optional(),
    max_api_calls: z.number().int().min(5).max(200_000).optional(),
  })
  .strict();
export type ClickUpImportOptions = z.infer<typeof clickupImportOptionsSchema>;

export const DEFAULT_MAX_API_CALLS = 5000;
