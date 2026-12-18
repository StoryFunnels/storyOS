import { asc } from 'drizzle-orm';
import { fields } from '../db/schema';

/**
 * Ticket #1453 — THE order of a database's fields wherever that order reaches output (CSV columns, the introspection payload, My Work's
 * dense rows, which workflow field a status lookup finds first). The sibling of `OPTION_ORDER`.
 *
 * `fields.position` is not unique and defaults to 0, so `ORDER BY position` alone still ties, and a tie is answered in whatever order the
 * plan produces: the `(database_id, api_name)` index (alphabetical) or heap order (insertion). Which one Postgres picks flips with table
 * statistics, so the same database read twice could come back in two orders. `id` is only the tie-break: it makes the order total, so every
 * reader agrees. Ticket #1449 found the same defect in `RecordsService.fieldDefs()`, which spells the same two terms inline.
 */
export const FIELD_ORDER = [asc(fields.position), asc(fields.id)];
