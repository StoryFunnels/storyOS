import { z } from 'zod';

/**
 * Ticket #1506 - the options a monday.com import takes. Plain values only; credential-shaped keys never get here (the shared shell refuses
 * them first), and `.strict()` makes a key nobody declared a 422 instead of a silent no-op.
 *
 *  - `updates` (default true): bring each item's updates (monday's word for comments), with their replies. monday has no "updates of a whole
 *    board" call that is cheap to page, so they are read in batches of items (25 items a call); set it to false to skip them (the report says so).
 *  - `subitems` (default true): bring each item's subitems as records of a second database, linked to their parent.
 *  - `max_api_calls` (default 5000): the run stops BEFORE the call that would pass this, says so, and carries on from where it stopped the
 *    next time it is started. The spent calls add up across the runs. monday also has a DAILY call limit that depends on the plan
 *    (as low as 200 on a free account), which the run meets as a stop it can resume from.
 */
export const mondayImportOptionsSchema = z
  .object({
    updates: z.boolean().optional(),
    subitems: z.boolean().optional(),
    max_api_calls: z.number().int().min(5).max(200_000).optional(),
  })
  .strict();
export type MondayImportOptions = z.infer<typeof mondayImportOptionsSchema>;

export const DEFAULT_MAX_API_CALLS = 5000;
