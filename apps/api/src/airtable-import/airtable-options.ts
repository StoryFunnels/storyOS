import { z } from 'zod';

/**
 * Ticket #548 - the options an Airtable import takes. Plain values only; credential-shaped keys never get here (the shared shell refuses
 * them first), and `.strict()` makes a key nobody declared a 422 instead of a silent no-op.
 *
 *  - `count_rows` (default true): the preview counts each table's rows by reading it, which costs one Airtable API call per 100 rows. Set it
 *    to false to preview the schema alone (one call per base) when the plan's monthly call allowance is the worry.
 *  - `max_api_calls` (default 500): the run stops BEFORE the call that would pass this, says so, and carries on from where it stopped the
 *    next time it is started. Airtable's free plan allows 1,000 calls a month for the whole workspace.
 */
export const airtableImportOptionsSchema = z
  .object({
    count_rows: z.boolean().optional(),
    max_api_calls: z.number().int().min(5).max(100_000).optional(),
  })
  .strict();
export type AirtableImportOptions = z.infer<typeof airtableImportOptionsSchema>;

export const DEFAULT_MAX_API_CALLS = 500;
