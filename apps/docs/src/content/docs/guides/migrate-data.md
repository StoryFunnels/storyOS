---
title: Migrating your data
description: Import CSV with relation matching, a dry run, and update-instead-of-duplicate re-imports — the whole migration path in one page.
sidebar:
  order: 3
---

StoryOS imports CSV — and the reference tool exports every database to CSV, including relation
columns as **target names**. That pair is the whole migration path.

## Moving from another tool, without a CSV

For **Linear, Airtable, ClickUp, Notion, Asana, monday.com and Trello** StoryOS can read the other tool
directly, so there is no export step and the relations come across as real relations. Each has its own page:
[Linear](/guides/migrate-from-linear/), [Airtable](/guides/migrate-from-airtable/),
[ClickUp](/guides/migrate-from-clickup/), [Notion](/guides/migrate-from-notion/),
[Asana](/guides/migrate-from-asana/), [monday.com](/guides/migrate-from-monday/) and
[Trello](/guides/migrate-from-trello/).

They all work the same way, and the same steps run from a connected AI (the `import_from_tool` tool):

1. **Connect.** An admin connects the other tool once, under **Settings → Integrations**. The key or token is
   typed only there; no import route or AI tool ever accepts or returns it. If you ask your AI to import from
   a tool that is not connected, it gives you the link to that page and stops.
2. **Choose and preview.** The AI lists what can be imported (boards, lists, bases or teams, with the other
   tool's own counts), then runs a **preview**. A preview writes nothing: it shows how everything maps, **what
   will not come across**, and how many calls to the other tool the import needs. A preview is good for 30
   minutes.
3. **Say yes, then start.** The import starts only from a preview you have seen, made by you in the same
   workspace. It never invites anyone: a person is matched to an existing member by email, and anyone else is
   listed in the report. If you did want people invited, name them.
4. **Follow it and read the report.** The AI can check progress while it runs and read the report at the end:
   what was created, what did not come across and why, and any problems.

Running an import again **updates** what it made instead of duplicating it. A long import stops cleanly at a
limit and carries on when started again. Only an admin can import, and an agent run cannot.

The screen for each tool is built one at a time, so the page for the tool you want says whether the screen is
there yet. The steps above work for every one of them over the API and from your AI today.

## Export from your current tool

For each database: open its grid view → `⋯` → **Export** → CSV. You get one file per database
with entity fields as columns; relation fields export as comma-separated target names; selects
export as labels; dates export ISO.

## Import order matters

A relation column matches records in the target database, so **the target has to be populated
first** — that constraint has not gone anywhere.

1. Import "leaf" databases first (the ones others point AT): Clients before Projects,
   Projects before Tasks, Topics before Articles.
2. Import the source-side databases and map each relation column. You can either point it at an
   **existing relation field**, or name a **target database** and let the import create the
   relation for you — so importing into a brand-new table works without wiring the schema up first.
3. Choose **which field on the target to match on**. The title is the default, but if your CSV
   carries a stable `company_id` alongside a display `company_name`, match on the id: it is the
   one that does not break when somebody renames a record.

Misses and ambiguous titles become warnings — the row still imports and the cell stays empty.

## The wizard

Database `⋯` menu → **Import CSV…**

1. **Upload** — delimiter (`,` `;` tab) and encoding are detected.
2. **Map columns** — each CSV column goes to: the record **title** (exactly one), a **new field**,
   an **existing field**, a **relation**, or *Don't import*.
3. **Check import** — a dry run: how many rows will import, which fields get created, how many
   links will be made, and every warning with its row number. Nothing is written yet.
4. **Import** — records are created in chunks of 500.

### Columns that already match a field are pre-selected

A `website` column pre-selects your existing **Website** field rather than proposing a second one.
The wizard shows you which columns it matched for you, so a pre-selection is never silent — check
them, because a wrong guess is harder to spot than no guess.

### What a new field can be

Every field type StoryOS can create, except the five a CSV cell cannot become: **lookup**,
**rollup**, **formula**, **button** and **attachment**. A file is not a cell, so an import that
"created" an attachment field would produce a column empty for every row.

So rich text, workflow, multi-select and person **do** import — they are new fields like any other.

### One bad cell does not fail the import

A malformed URL or email is dropped with a warning naming its row and column. The row still
imports, and everything else in it survives.

### If the import fails anyway

**Anything the run created is undone** — records first, then the fields it added — so a failed
create-only import leaves the database as it was.

**Updates are different: they are not rolled back.** A create can be undone because the record
did not exist before; an update overwrites a row that did, and nothing keeps the value it
overwrote. If your import is set to update existing records and it fails partway through, the
rows it already updated stay updated — only the newly created rows disappear. The wizard tells
you this at the point you choose to update.

This still matters for the create half. Schema changes and record writes are not one transaction,
by design, so that a large file does not hold a transaction open from beginning to end. Without
the undo, a failed run would leave its new fields behind and your retry would collide with them,
with no way out from inside the product.

### The failure message names the cell

Row, column and reason — not just "validation failed". If several cells are bad you get all of
them, not the first.

### Re-importing: update instead of duplicate

In the mapping step, choose a **key column** and what to do when it matches an existing record:

- **Update** the matching record (the default — it is why you set a key at all)
- **Skip** it
- **Create** anyway

and, separately, what to do when a row matches **nothing**: create it, or skip it.

Without a key every import creates, so re-importing a corrected file doubles everything. With one,
a weekly refresh of the same spreadsheet does what you expect.

The key can be the record title or any text, number, email, URL or id field. It cannot be a select,
a date or a checkbox — the wizard says so rather than matching badly. **A duplicate key in the
existing data is reported per row** rather than picking one of the matches silently.

## Field-type mapping

| Source type | StoryOS type | Notes |
|---|---|---|
| Text (one-line) | Text | |
| Rich Text | Rich text | the export is plain text, so formatting does not survive the round trip |
| Number | Number | thousands spaces and `,` decimals normalized |
| Date / Date range | Date | ranges lose the end date in v1 |
| Single-select / Workflow state | Select | options created from distinct values, labels preserved |
| Multi-select | Multi-select | |
| Checkbox | Checkbox | true/yes/1 |
| URL / Email | URL / Email | |
| Relation | Relation (match by title) | relation must exist in StoryOS first |
| People | Person | invite the people first — a cell only matches a member who already exists |

## Known non-migrations

Comments, files and automation rules do not come across. Rich-text formatting is lost in the
export rather than the import — a CSV cell is plain text by the time StoryOS sees it.

## Worked example

1. Install a starter pack with the databases you need, relations already wired. (Optional now —
   an import can create the relations itself — but starting from a pack still saves choosing every
   field type by hand.)
2. Export your source databases to CSV.
3. Import `clients.csv` into Clients (Name → title, Status → existing select…).
4. Import `projects.csv` into Projects; map the `Client` column to the Client relation.
5. Import `tasks.csv` into Tasks; map `Project` to the Project relation, `State` to the
   existing State select (labels must match — rename options first if they differ).
6. Spot-check counts against the source, then invite the team.
