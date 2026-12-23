# Status history (`record_status_changes`)

Ticket #1511. Feeds "Progress at a glance" (ticket #1492); the read API is ticket #1512.

A small, permanent table of every change of a record's **status**. It exists because the two places that
used to hold the answer are deleted on a schedule (activity events and version history, from 2026-12-27,
`PURGE_NOT_BEFORE`) and the second one is plan-gated, so on Free it was never captured at all.
[version-history.md](version-history.md) describes those two; this table is deliberately **not** part of
them.

## What it is

| | |
|---|---|
| One row | one change of one status field of one record: from option, to option, when, what made it |
| Kept | for the life of the record. **Never** purged by retention. Deleted with the record (and with its database / workspace) by `ON DELETE CASCADE` |
| Written | on **every plan**, outside the `historyRetentionDays` gate, in the same transaction as the write that caused it |
| Read | by nothing a person can reach. This ticket adds **no route**; `StatusHistoryService` is an internal service for ticket #1512 |

Columns: `record_id`, `field_id`, `from_option_id`, `to_option_id` (null = no status), `from_label` /
`to_label` / `from_category` / `to_category` (a **snapshot**, so a renamed or deleted option still reads as
it did), `at`, `source` (human / agent / automation / mcp / import), `origin` (`write` = live capture,
`replay` = an importer's replayed history at the source's real times, `backfill`). No actor and no agent
name on purpose: the progress widgets do not need them and a per-person trail is exactly what GDPR erasure
would then have to chase.

### What a "status field" is

`isStateField` (`status-history/state-field.ts`) = `firstStateOptionId(...) !== undefined`, the same
definition the board's "New" default uses: a `workflow` field with options, or a `select` whose **every**
option carries a state category (what the Dev Tracker pack and the Linear import's State are). The
backfill's SQL (`STATE_FIELDS_SQL`) is the same predicate and a test runs both over the same fields.

## The natural key and the indexes

`UNIQUE NULLS NOT DISTINCT (record_id, field_id, at, from_option_id, to_option_id)`.

- `at` defaults to `now()`, which is the **transaction start**, so the status row, the activity event and
  the field-change row of one edit carry the identical instant. That is what lets the backfill meet a row
  the live writer already wrote and not double it.
- Every live insert is `ON CONFLICT DO NOTHING`: a status row can never abort a person's edit.
- It is also the per-record read index: "when did this record enter its current status" is the newest row
  of `(record_id, field_id)`.
- `record_status_changes_db_field_at_idx (database_id, field_id, at)`: "the transitions of database X in a
  window".

## Every write path

All value writes of a record funnel into three methods of `RecordsService` plus two schema operations and
one importer. Each is a test in `apps/api/test/status-history-capture.test.ts`.

| Path | Where it lands |
|---|---|
| UI / REST `PATCH /records/:rec`, MCP `update_record`, agents, `move_record` with values, `PATCH /records/batch`, `update_records`, bulk jobs, `undo_batch_update`, automation `set_values` / `update_linked`, button presses, sources / write-back, GitHub / Linear webhooks, forms (edit), time off, members | `RecordsService.update` (`records.service.ts`, the `insertStatusChanges` after the `record_field_changes` block). Outside the `historyDays` guard |
| `POST /records`, `POST /records/batch`, MCP `create_record(s)`, `upsert` (create branch), `duplicate_record`, `copy_records`, record templates, forms (submit), packs and sample data, automation `create_record(s)`, CSV import (chunked apply), Linear / external-id upsert | `RecordsService.createBatch` (`insertStatusChanges` after the `record.created` activity insert): **from none** to the first status, a field default included |
| `POST /records/:rec/versions/:v/restore`, `undo_batch_update` | `RecordsService.restoreVersion` |
| Remove an option with `reassign_to` / without (the option's records are cleared) | `FieldsService.removeOption` via `insertBulkStatusMove`: one `INSERT ... SELECT` before the records rewrite |
| Convert a text field to a workflow / state select | `FieldsService.changeType`: from none to the value each record already held |
| A Linear import's replayed status history | `ImportHistoryService.replaceImportedFieldHistory`: at the source's real times, `origin = replay`, replaced as a set so a re-run is identical |

Not a write path (said plainly): `move` without `values` is a reorder; AI fields write `computedValues`,
never a status; there is no cross-database move.

### What is NOT captured, and why

- **`restoreVersion` writes no `record_field_changes` row** (it never has). The status table is written
  regardless. Fixing the other gap is a separate decision.
- **A field that *becomes* a status field** (a select whose options are all categorised later, or a
  workflow created on existing data) has no earlier history: a record's start there is **unknown**, which
  is a missing row, never a zero. Converting a *text* field is the one case that writes entering rows.
- The CSV import's **update** branch (matching an existing record) calls `update()` with the default
  source, so its rows say `human`. Its **create** branch says `import`.

## The backfill

`apps/api/src/status-history/backfill.ts`, run by an operator, **not** a migration: a migration runs on
every boot and this reads every `activity_events` row once.

```
pnpm --filter @storyos/api status-history:backfill -- --dry-run   # the same walk in one rolled-back transaction: exact counts
pnpm --filter @storyos/api status-history:backfill                # for real
pnpm --filter @storyos/api status-history:backfill -- --resume activity,<created_at>,<id>
```

- Phase 1 walks `activity_events` (`record.updated` whose diff names a status field) by `(created_at, id)`
  in batches of 5,000; phase 2 walks `record_field_changes` on status fields (what an importer replayed
  has no activity event). Both: one `INSERT ... SELECT ... ON CONFLICT DO NOTHING` per batch, `origin =
  backfill`.
- **Idempotent**: re-run, or stop and resume, and the table is identical (a second run reports `written 0`).
- **Never invents**: a record that never changed status inside the retained history gets **no row**.
  `record.created` events carry no status, so a record's *initial* status is not reconstructed; the live
  writer records it from the first deploy on. A change whose `from` / `to` is not an option id is skipped
  and counted, never guessed.
- Logs counts and the resume cursor only, never a row.
- It takes no lock the product writes through: every batch is one statement; the only table it writes to is
  new.

## Purges

`ActivityRetentionService` and `VersionHistoryRetentionService` name their tables explicitly and never
touch this one. `test/status-history-purge-safety.test.ts` runs both with a clock after 27 December 2026
over rows older than every plan window and shows the old activity / version / field-change rows go while
the old status row stays, on all four plans. A source scan fails if any other file references the table.
Retention behaviour itself is unchanged (its own tests still pass untouched).

## Privacy

Workspace-private. No route in this ticket; the audit log, the activity feeds and the record history do not
read it (a test seeds status rows older and newer than the plan window and asks each of them). Whoever
builds ticket #1512 inherits the rule: a person reads what their **plan sold** of history; progress
widgets read *this* table for aggregates only, and the access check is the database's, not the table's.
