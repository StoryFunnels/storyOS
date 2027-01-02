---
title: Migrate from Airtable
description: Import an Airtable base — tables, fields, linked records, select options, attachments and data — with a dry run first that lists everything that will not come across, and a re-run that updates instead of duplicating.
sidebar:
  order: 5
---

StoryOS reads an Airtable base through Airtable's own web API and builds it as a space: each table
becomes a database, each field a field, each linked-record pair **one real relation**, and each record a
record. Nothing is written to Airtable. You always see a **dry run first**, and running the import again
updates what it made instead of making a second copy.

You can run it from the screen (**Settings → Integrations → Airtable**, for admins), over the API, or from a
connected AI (the `import_from_tool` tool, `source: airtable`).

**From the screen.** Connect Airtable on that page (below), then:

1. **Choose the bases to import.** Your bases are listed; tick one or more. **Count the rows in the preview**
   is ticked by default; reading every table once uses about one Airtable call per 100 rows, and without it
   the preview needs two calls and shows no row counts.
2. **Preview what will happen.** **Preview import** writes nothing and lists every field that will not come
   across. A preview is good until the time it names; if you change the choice after it, or it runs out,
   preview again.
3. **Import.** Each base becomes its own space, and the page follows the run and ends with a report: the records per table, a link to each space
   it made (by name; only spaces you can open, and one deleted since is left out), **What went wrong**, and **What did not come across**. If a run fails, what was
   already copied stays; **Preview again to resume** carries on from where it stopped and never duplicates a row.

Only an admin can import; anyone else sees a line saying so.

## Connect Airtable

1. In Airtable, open the **personal access token** page and create a token with two scopes only:
   **`schema.bases:read`** and **`data.records:read`**. Add the bases you want to import to the token.
2. In StoryOS an admin connects it once: the Airtable page under **Settings → Integrations**, or `POST /api/v1/workspaces/{ws}/connections` with `provider: "airtable"` and
   `auth: { "api_key": "<the token>" }`. StoryOS checks the token and stores it encrypted.

The token is only ever entered on that connection. It is never accepted by the API route or the AI tool that runs the
import (they refuse anything shaped like a key), never returned, and only ever sent to `api.airtable.com`.
The server that holds your files is never sent it.

## The dry run

Ask for a preview of a base. It writes nothing and shows:

- how every table and field will map, and how many records each table has;
- **every field that will not come across**, by name, with the reason;
- how many Airtable API calls the preview used and the import will use.

Airtable's free plan allows 1,000 API calls a month for the whole workspace. A page of up to 100 records is
one call, so a base with 207 records in three tables costs six calls to import, and six more for a preview
that counts the rows. Set the option `count_rows` to `false` to preview the schema alone: one call.

## What each field becomes

| In Airtable | In StoryOS |
|---|---|
| Single line text, phone | Text |
| Long text | Text, several lines |
| Rich text | Rich text |
| Email, URL | Email, URL |
| Number, rating | Number |
| Currency | Number shown as money, when StoryOS knows the currency |
| Percent | Number shown as a percentage |
| Duration | Number of seconds |
| Checkbox | Checkbox |
| Date, date and time | Date |
| Single select, multiple select | Select, multi-select. The choices are made with the same names and a matching colour |
| Collaborator | User, **only when that person is already a member of the workspace** (matched by email). Anyone else is listed in the report and the cell is left empty. **Nobody is ever invited.** |
| Attachments | Attachment. The files are **copied into StoryOS** while Airtable's links are still valid (they expire in about two hours) |
| Linked records | **One relation** per pair, with a field on each side. A link that allows one record becomes one-to-many, the rest many-to-many. A link into another base is dropped and listed |
| Formula, lookup, rollup, count | A plain value, copied once. **It does not recalculate in StoryOS**, and the report says which fields are like this |
| Auto number, created time, last modified | A plain value, copied once |
| Barcode, AI text | The text only (the barcode type and the AI prompt are lost) |
| Button, created by, last modified by | Not imported |

Views, filters, interfaces, automations, comments and record history are not imported.

## Running it again

Every table gets a hidden **Airtable ID** field that holds the record's Airtable id. Running the import
again finds each record by it and updates it: nothing is duplicated, an edit made in Airtable arrives, and
a cell emptied in Airtable is emptied here. A link removed in Airtable is removed here. Files already copied
are not copied twice.

A long import stops cleanly at a limit you set (`max_api_calls`, 500 by default), when Airtable keeps
refusing requests for being too fast, or if the server restarts. Start it again and it carries on from where
it stopped.

## The report

When it finishes, the report names the space each base made, and over the API and MCP its `detail.spaces` lists them as `id` and `name`
(the spaces made so far, if the run is still going or stopped part-way). It lists what was created and updated, the Airtable API calls it used, every field
that did not come across, each file that could not be copied (too large, a type StoryOS does not accept, or
a link that had expired), the people who are not members, and any link that pointed at a record that was not
in the import.
