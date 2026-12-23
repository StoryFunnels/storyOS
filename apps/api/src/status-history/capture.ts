import { inArray, sql } from 'drizzle-orm';
import type { FieldDef } from '@storyos/schemas';
import type { Db } from '../db/client';
import { recordStatusChanges, selectOptions, type ChangeSource } from '../db/schema';
import { isStateField } from './state-field';

/**
 * Ticket #1511 — the WRITE side of the status table. Plain functions over a db/transaction handle (not an injectable), so the three
 * writers that need it (`RecordsService.update/createBatch/restoreVersion`, `FieldsService`, `ImportHistoryService`) take no new
 * constructor argument.
 *
 * The rules every writer here follows:
 *   - NOT gated by the plan's version-history window. `historyRetentionDays` decides whether `record_field_changes` is written; this is
 *     the point of the table, so on every plan and on self-hosted it is written. (Nothing here reads entitlements.)
 *   - Written in the CALLER's transaction, so a captured change always corresponds to a write that landed, never the other way round.
 *   - `at` is left to its column default, now(): the same instant the activity event and the field-change row of that transaction get.
 *   - `ON CONFLICT DO NOTHING` on the natural key: capturing is idempotent, and a duplicate must never abort the user's write.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A stored status value as an option id, or null for "no status" AND for a value that is not an option id (never invented into one). */
export function optionIdOrNull(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}

export type StatusChange = {
  recordId: string;
  fieldId: string;
  /** The option the record was in, or null when it had no status before (a new record's first status). */
  from: string | null;
  /** The option it is in now, or null when its status was cleared. */
  to: string | null;
  /** The change's own time. Omitted: now(), which is what every live write wants. Only an importer's replay passes one. */
  at?: Date;
};

export type StatusChangeContext = {
  workspaceId: string;
  databaseId: string;
  source: ChangeSource;
  /** `write` unless an importer replays the source system's own history at its real time. */
  origin?: 'write' | 'replay';
};

/** What the option said when the change was written: kept on the row so a renamed or deleted option still reads as what it was. */
async function snapshots(db: Pick<Db, 'select'>, ids: string[]): Promise<Map<string, { label: string; category: string | null }>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: selectOptions.id, label: selectOptions.label, category: selectOptions.category })
    .from(selectOptions)
    .where(inArray(selectOptions.id, unique));
  return new Map(rows.map((r) => [r.id, { label: r.label, category: r.category }]));
}

/** Insert these changes. Returns the number of rows actually written (a duplicate of an existing row is not one). */
export async function insertStatusChanges(db: Pick<Db, 'select' | 'insert'>, ctx: StatusChangeContext, changes: StatusChange[]): Promise<number> {
  if (changes.length === 0) return 0;
  const snap = await snapshots(
    db,
    changes.flatMap((c) => [c.from, c.to].filter((x): x is string => x !== null)),
  );
  let written = 0;
  for (let i = 0; i < changes.length; i += 500) {
    const part = changes.slice(i, i + 500);
    const rows = await db
      .insert(recordStatusChanges)
      .values(
        part.map((c) => ({
          workspaceId: ctx.workspaceId,
          databaseId: ctx.databaseId,
          recordId: c.recordId,
          fieldId: c.fieldId,
          fromOptionId: c.from,
          toOptionId: c.to,
          fromLabel: c.from ? (snap.get(c.from)?.label ?? null) : null,
          toLabel: c.to ? (snap.get(c.to)?.label ?? null) : null,
          fromCategory: c.from ? (snap.get(c.from)?.category ?? null) : null,
          toCategory: c.to ? (snap.get(c.to)?.category ?? null) : null,
          source: ctx.source,
          origin: ctx.origin ?? 'write',
          ...(c.at ? { at: c.at } : {}),
        })),
      )
      .onConflictDoNothing()
      .returning({ id: recordStatusChanges.id });
    written += rows.length;
  }
  return written;
}

/**
 * The status changes inside one record-update diff (`{ [fieldId]: { from, to } }`, what `update()` and `restoreVersion()` both
 * compute): one per STATE field present in it. A diff that names no state field gives none.
 */
export function statusChangesFromDiff(
  recordId: string,
  defs: ReadonlyArray<Pick<FieldDef, 'id' | 'type' | 'option_order' | 'option_categories'>>,
  diff: Record<string, { from: unknown; to: unknown }>,
): StatusChange[] {
  const out: StatusChange[] = [];
  for (const def of defs) {
    const change = diff[def.id];
    if (!change || !isStateField(def)) continue;
    out.push({ recordId, fieldId: def.id, from: optionIdOrNull(change.from), to: optionIdOrNull(change.to) });
  }
  return out;
}

/** A new record's first statuses: one row from "no status" per state field the record is created holding (a field default included). */
export function initialStatusChanges(
  recordId: string,
  defs: ReadonlyArray<Pick<FieldDef, 'id' | 'type' | 'option_order' | 'option_categories'>>,
  values: Record<string, unknown>,
): StatusChange[] {
  const out: StatusChange[] = [];
  for (const def of defs) {
    if (!isStateField(def)) continue;
    const to = optionIdOrNull(values[def.id]);
    if (to !== null) out.push({ recordId, fieldId: def.id, from: null, to });
  }
  return out;
}

/**
 * Every record of `databaseId` that holds option `fromOptionId` in state field `fieldId` moves to `toOptionId` (null = cleared). One
 * statement, for an admin action that rewrites many records at once (removing an option). Trashed records are included: the
 * statement that rewrites their value does not skip them either. Run BEFORE the rewrite, in the same transaction.
 */
export async function insertBulkStatusMove(
  tx: Pick<Db, 'select' | 'execute'>,
  ctx: { workspaceId: string; databaseId: string; fieldId: string; source: ChangeSource },
  fromOptionId: string,
  toOptionId: string | null,
): Promise<void> {
  const snap = await snapshots(tx, [fromOptionId, ...(toOptionId ? [toOptionId] : [])]);
  const from = snap.get(fromOptionId);
  const to = toOptionId ? snap.get(toOptionId) : undefined;
  await tx.execute(sql`
    INSERT INTO record_status_changes
      (workspace_id, database_id, record_id, field_id, from_option_id, to_option_id, from_label, to_label, from_category, to_category, source, origin)
    SELECT ${ctx.workspaceId}::uuid, r.database_id, r.id, ${ctx.fieldId}::uuid, ${fromOptionId}::uuid, ${toOptionId}::uuid,
           ${from?.label ?? null}, ${to?.label ?? null}, ${from?.category ?? null}, ${to?.category ?? null}, ${ctx.source}::change_source, 'write'
    FROM records r
    WHERE r.database_id = ${ctx.databaseId}::uuid AND r.values ->> ${ctx.fieldId} = ${fromOptionId}
    ON CONFLICT ON CONSTRAINT record_status_changes_key_uq DO NOTHING
  `);
}
