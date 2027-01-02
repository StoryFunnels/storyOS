import { z } from 'zod';

/**
 * Ticket #258 - the options a Notion import takes. Plain values only; credential-shaped keys never get here (the shared shell refuses them
 * first), and `.strict()` makes a key nobody declared a 422 instead of a silent no-op.
 *
 *  - `count_rows` (default true): the preview counts each database's rows (one Notion call per 100) and walks each selected page tree to
 *    count its pages and name the blocks that will not come across. Set it to false to preview the schemas alone (about one call per database).
 *  - `page_bodies` (default true): bring each page's body (its text, lists, images, files) as well as its properties. A body costs at least
 *    one Notion call per page, so a person who only wants the properties of a large database can switch it off and run it again later.
 *  - `max_api_calls` (default 10000): the run stops BEFORE the call that would pass this, says so, and carries on from where it stopped the next
 *    time it is started. Notion has no monthly allowance, only a rate (about three calls a second), so this is the person's own ceiling.
 *  - `max_pages` (default 500): the most pages the run takes from the page trees it was given (a tree is walked page by page, so this is
 *    also a bound on the work). A tree larger than this stops there and the report says how many pages were left out.
 */
export const notionImportOptionsSchema = z
  .object({
    count_rows: z.boolean().optional(),
    page_bodies: z.boolean().optional(),
    max_api_calls: z.number().int().min(5).max(1_000_000).optional(),
    max_pages: z.number().int().min(1).max(5000).optional(),
  })
  .strict();
export type NotionImportOptions = z.infer<typeof notionImportOptionsSchema>;

export const DEFAULT_MAX_API_CALLS = 10_000;
export const DEFAULT_MAX_PAGES = 500;
