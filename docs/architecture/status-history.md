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

`apps/api/src/status-history/backfill.ts` is the walk; `backfill-runner.ts` (ticket #1521) runs it **by itself, once per
installation**, and the purges wait for it. It is not a migration: a migration runs on every boot and this reads every
`activity_events` row once.

- Phase 1 walks `activity_events` (`record.updated` whose diff names a status field) by `(created_at, id)`
  in batches of 5,000; phase 2 walks `record_field_changes` on status fields (what an importer replayed
  has no activity event). Both: one `INSERT ... SELECT ... ON CONFLICT DO NOTHING` per batch, `origin =
  backfill`, a 100 ms pause between batches.
- **Idempotent**: re-run, or stop and resume, and the table is identical (a second run reports `written 0`).
- **Never invents**: a record that never changed status inside the retained history gets **no row**.
  `record.created` events carry no status, so a record's *initial* status is not reconstructed; the live
  writer records it from the first deploy on. A change whose `from` / `to` is not an option id is skipped
  and counted, never guessed.
- Logs counts and the resume cursor only, never a row.
- It takes no lock the product writes through: every batch is one statement; the only table it writes to is
  new.

### Running by itself (ticket #1521)

`main.ts` calls `StatusHistoryBackfillService.start()` **after** `app.listen`. `start()` returns at once and schedules the run
on a timer, so neither start-up nor the health check ever waits for it; every failure is caught and logged.

| Question | Answer |
|---|---|
| Where is the position kept? | One row of `installation_state` (migration 0151), key `status_history_backfill`: the `(phase, created_at, id)` cursor, the counts so far, `startedAt`, `finishedAt`, the failed-attempt tally and the last error **code**. Saved after **every batch**, so a restart continues |
| What is "finished"? | `finishedAt` is set, nothing else. It is written last, after the walk reached `done`. `isFinished()` reads it; a read that fails throws (no answer is not "finished") |
| One copy at a time? | A session-level Postgres advisory lock (`pg_try_advisory_lock`) on a dedicated connection for the whole walk. A second server finds it taken, writes nothing and looks again every 60 s; if the first dies, the lock goes with its connection and the second continues from the saved position. The lock is the courtesy: the idempotent insert is what keeps the data right if two ever overlapped |
| On failure? | Retried with a pause of 30 s, doubling, at most 30 min. The log line carries the error **code** and counts, never the message (a database error can quote a value). The tally and code are saved and shown to an admin. The purges stay on hold meanwhile |
| A fresh install, or nothing to backfill? | The walk finds nothing, ends after two empty batches and marks itself finished at once. |
| Where can an admin read it? | `GET /api/v1/admin/overview` (platform admin only, the existing operator overview) carries `statusHistoryBackfill`: `state` (`not_started` / `in_progress` / `finished`), `startedAt`, `finishedAt`, `batches`, `matched`, `written`, `unusable`, `alreadyPresent`, `notPlaced`, `extraFields`, `phases` (ticket #1537, below), `failedAttempts`, `lastFailureAt`, `lastFailureCode`, `purgesHeld`. Counts and timestamps only. It is **not** on `/healthz` (public, and a long backfill must not fail a health check) and not on any workspace route. No new route: the existing `/api/v1/admin/` coverage entry applies, and the Runner run-credential sweep is unaffected |
| Logs? | `status-history backfill: starting` / `continuing` / `finished (N batches, matched, written, unusable, already present, not placed, extra fields)`; `... failed (error code X); trying again in N s`; and each held purge: `activity_events purge held: the status-history backfill has not finished (...)` |

`installation_state` is a key plus one jsonb, not tenant data (no workspace id, never exported). A later installation-wide job that
must run once can add a key.

### Reading `matched` against `written` (ticket #1537)

`matched` is not "rows that will be written", and the gap is not a mystery: every matched change ends in exactly one place, and each
place has its own count. For each phase (and in total):

`matched + extraFields = written + alreadyPresent + unusable + notPlaced`

| Count | Meaning |
|---|---|
| `written` | A new row in `record_status_changes`. |
| `alreadyPresent` | A usable change whose row **already existed** (same record, field, instant, from and to: `ON CONFLICT DO NOTHING`). The live writer wrote it, or the other phase did, or an earlier run did. |
| `unusable` | `from` / `to` is not an option id. In phase 2 it also holds a row whose field is not one of its record's database's (it always did). |
| `notPlaced` | A matched event or row that produced **no change at all**: its record row is gone, or the record lives in another database than any state field the event names. Normally 0: an event goes with its record (`ON DELETE CASCADE`) and nothing in the product moves a record to another database. A record in the trash is **not** "not placed": it exists and is written. |
| `extraFields` | `matched` counts events in phase 1 and rows in phase 2, but one edit can change several status fields and each is its own change. Every field after the first is counted here, so the two sides are in the same unit. 0 in phase 2 (a row names one field). |

**The production gap is `alreadyPresent`.** In the first production run `matched` was 40,296 and `written` 32,928; the 7,368 between
them is changes that were already in the table. Phase 2 re-reads from `record_field_changes` the same edits phase 1 took from their
activity events, the live writer had already recorded the recent ones, and a replayed Linear row meets the same key. None of that is
lost data: it is the dedupe working. Read the per-phase numbers to see which source the repeats come from.

The counts come from the same statements as `matched` (no second scan), are numbers only (no title, value or record id appears in the
result, the progress, the stored row, the log line or the overview), and are kept per phase (`phases.activity`,
`phases.field_changes`, each with all six numbers) and in total.

- **`null` is "not counted", never 0.** A run that began before these numbers existed has walked batches nobody counted them in, so
  it keeps `null` (`alreadyPresent`, `notPlaced`, `extraFields`, `phases` in the overview) rather than report a total that is short. For
  such an installation, `backfill-cli --dry-run` walks the whole table once, writes nothing and prints the exact figures, one line per
  phase in the form `matched M (+ E extra fields) = written W + already present A + unusable U + not placed N`. Because a dry run
  rolls back, a table the real run already filled reports `written 0` and everything `alreadyPresent`; compare with the stored
  `matched` and `unusable`.
- Stored with the rest of the state in the one `installation_state` row (no migration), saved in the same save as the position, so
  stop-and-resume and a repeated batch never count a change twice.

### The purges wait for it

`ActivityRetentionService.purge()` and `VersionHistoryRetentionService.purge()` delete **nothing** until `isFinished()` is true, on
every installation and on any date: after the `PURGE_NOT_BEFORE` check (27 December 2026) and only when they would delete at all
(a self-hosted install that keeps everything is `disabled` and unchanged: it never deletes, and keeps all its history by design).
A held purge returns `held: true, heldFor: 'backfill'` (`'date'` for the date gate) and logs why. Both purges run daily, so after the
backfill finishes the next daily run proceeds; nothing needs a restart. The read-side history window (`historyWindowOpen`, which
**hides** old versions from 27 December) is not changed by this: hiding is not deleting.

### The operator command

For a dry run or a manual re-run; the automatic run does not need it:

```
node dist/status-history/backfill-cli.js --dry-run           # inside the image: docker compose exec api node dist/status-history/backfill-cli.js --dry-run
node dist/status-history/backfill-cli.js                      # for real
node dist/status-history/backfill-cli.js --resume activity,<created_at>,<id>
pnpm --filter @storyos/api status-history:backfill:dev -- --dry-run   # in a checkout: builds first, then the same
```

`status-history:backfill` is `node dist/status-history/backfill-cli.js`, with no `nest build`: the runtime image is installed with
`--prod` and carries `dist` only, so a script that starts with `nest build` cannot run there (ticket #1521; the original script
failed with `nest: not found`). In a checkout use `status-history:backfill:dev`, or `pnpm build` first. The command does not touch
the saved position or `finishedAt`: it is the same idempotent walk, so running it by hand and the automatic run never disagree.

## Purges

`ActivityRetentionService` and `VersionHistoryRetentionService` name their tables explicitly and never
touch this one. `test/status-history-purge-safety.test.ts` runs both with a clock after 27 December 2026
over rows older than every plan window and shows the old activity / version / field-change rows go while
the old status row stays, on all four plans. A source scan fails if any other file references the table.
Retention behaviour itself is unchanged once the backfill has finished (ticket #1521 adds only the wait described above; the test installation is one where it has finished, `test/global-setup.ts`).

## Privacy

Workspace-private. No route in this ticket; the audit log, the activity feeds and the record history do not
read it (a test seeds status rows older and newer than the plan window and asks each of them). Whoever
builds ticket #1512 inherits the rule: a person reads what their **plan sold** of history; progress
widgets read *this* table for aggregates only, and the access check is the database's, not the table's.
