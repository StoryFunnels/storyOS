import { and, asc, inArray, isNull } from 'drizzle-orm';
import { firstStateOptionId, type FieldDef } from '@storyos/schemas';
import type { Db } from '../db/client';
import { fields, selectOptions } from '../db/schema';

/**
 * Ticket #1511 — which fields have a STATUS history.
 *
 * ONE definition, the one `firstStateOptionId` (packages/schemas) already is for every create path (#1088 / #1325): a `workflow` field
 * is a state by type, and a `select` is a state exactly when EVERY one of its options carries a state category (what every built-in
 * pack and the Linear import declare their state as). Priority, Type or a select with only some categorised options is NOT a state and
 * gets no status history. Not a second opinion on "what is a status": a second copy is how these drift.
 *
 * The backfill decides the same thing in SQL (backfill.ts `STATE_FIELDS_SQL`); a test runs both over the same fields and compares.
 */
export function isStateField(def: Pick<FieldDef, 'type' | 'option_order' | 'option_categories'>): boolean {
  return firstStateOptionId(def.type, def.option_order, def.option_categories) !== undefined;
}

/**
 * The ids, among `fieldIds`, of the LIVE fields that are states right now. Reads the fields and their options, so it is the answer
 * for a field the caller only has an id for (an option removal, a type conversion, an import replay). `reader` may be a transaction.
 */
export async function liveStateFieldIds(reader: Pick<Db, 'select'>, fieldIds: string[]): Promise<Set<string>> {
  if (fieldIds.length === 0) return new Set();
  const rows = await reader
    .select({ id: fields.id, type: fields.type })
    .from(fields)
    .where(and(inArray(fields.id, fieldIds), isNull(fields.deletedAt)));
  const candidates = rows.filter((f) => f.type === 'workflow' || f.type === 'select');
  if (candidates.length === 0) return new Set();
  const options = await reader
    .select({ id: selectOptions.id, fieldId: selectOptions.fieldId, category: selectOptions.category })
    .from(selectOptions)
    .where(inArray(selectOptions.fieldId, candidates.map((f) => f.id)))
    .orderBy(asc(selectOptions.position), asc(selectOptions.id));
  const out = new Set<string>();
  for (const f of candidates) {
    const own = options.filter((o) => o.fieldId === f.id);
    const categories: Record<string, string | null> = {};
    for (const o of own) categories[o.id] = o.category ?? null;
    if (isStateField({ type: f.type, option_order: own.map((o) => o.id), option_categories: categories })) out.add(f.id);
  }
  return out;
}

