---
title: Migrate from Trello
description: Import Trello boards — lists, cards, labels, members, dates, checklists, custom fields, comments and attached files — with a preview first that lists everything that will not come across, and a re-run that updates instead of duplicating.
sidebar:
  order: 8
---

:::caution
Not available on app.storyos.dev yet.
:::

StoryOS reads Trello through Trello's own API and builds what you choose: each **Trello Workspace** becomes a
space, each **board** a database, each **card** a record, and each **list** an option of the card's **Status**.
Nothing is written to Trello. You always see a **preview first**, and running the import again updates what it
made instead of making a second copy.

You can run it over the API or from a connected AI (the `import_from_tool` tool, `source: trello`). The
Settings screen for it is being built.

1. **Choose what to import.** Your Workspaces and boards are listed. Choosing a Workspace takes every open board in it.
   Boards that belong to no Workspace go into a space called **Trello**.
2. **Preview what will happen.** It writes nothing. It shows how many cards each board has, how every list, label and
   field maps, **everything that will not come across**, and how many Trello calls the import will use.
3. **Import.** The run ends with a report. If it stops, what was already copied stays; connect Trello again, start it
   again and it carries on from where it stopped and never duplicates a card.

Only an admin can import.

## Connect Trello

Trello has no personal access token screen, so you bring **an API key and a token**:

1. In Trello, open the Power-Ups admin page, create a Power-Up (a name is enough) and copy its **API key**.
2. Use the **Token** link next to the key to authorise it and copy the **token**. It reads what you can read.
3. In StoryOS an admin connects both on the Trello page under **Settings → Integrations**, or with
   `POST /api/v1/workspaces/{ws}/connections` and `provider: "trello"`, `auth: { "api_key": "<key>", "token": "<token>" }`.

The key and token are only ever entered on that connection. They are never accepted by the API route or the AI tool
that runs the import (they refuse a field named like a key and anything shaped like one), never returned, only ever
sent in a header to Trello's own hosts, and never sent to the storage that serves your files.

**The connection that holds them is deleted when the import ends**, whether it finished or stopped. To import again,
connect Trello again. You can also revoke the token in Trello at any time.

## What each thing becomes

| In Trello | In StoryOS |
|---|---|
| Workspace | Space (boards with no Workspace go into a space called **Trello**) |
| Board | Database; the board's description (its first 200 characters) is the database's description |
| List | An option of a **workflow** field **Status**, in Trello's order. Trello gives a list no meaning, so every option counts as in progress |
| Card | Record, with its Trello link and (when Trello shows it) its creation time |
| Description | The record's description. It is written into a record that has none, or one this import wrote last time; a description you edited in StoryOS is **left as it is** and the report says "kept your edit" |
| Checklists | Task lists in the description, under a heading of the checklist's name, each item ticked or not |
| Labels | Multi-select **Labels** with the label's colour (an unnamed label is named by its colour) |
| Members | A **Members** people field, **only for people already members of the workspace** (matched by email). Anyone else is listed in the report and left empty. **Nobody is ever invited** |
| Start, due date, due complete | Date, date with a time, and a **Due complete** checkbox |
| Custom fields | Text, number, date, checkbox and list become the matching field. Any other type is named in the report and not imported |
| Comments | Comments on the record with their **original author** (when a member) and **date**. They notify nobody |
| Attachments | Files you uploaded are **copied into StoryOS** and keep opening after Trello access is gone. A link to another service is kept as a link in **Link attachments**, and the report counts them |
| Archived cards and lists | Left out unless you set the option `archived` to true |

**Not imported:** card covers and stickers, the board background, Power-Up data and votes, Butler automation, board
views and saved filters, templates, card history, watchers, permissions and roles, and card locations. The preview
says so every time.

## Options

- `archived` (default false): also bring archived cards and cards in archived lists.
- `comments` and `files` (default true): set to false to skip the one-call-per-board comment reads or the file
  downloads. Each uploaded file is one call.
- `max_api_calls` (default 5,000, from 5 to 200,000): the run stops **before** the call that would pass it. Because the
  connection is deleted when a run ends, connect Trello again and start it: it carries on from where it stopped.

## Rate limits

Trello allows 300 requests per 10 seconds per key and 100 per token, so a long import is paced. When Trello answers
"slow down" the import waits and carries on; if it keeps refusing, the run stops cleanly with a message and the
connection is deleted.

## Running it again

Every board gets a hidden **Trello ID** field with the card's id. Running the import again finds each card by it and
updates it: nothing is duplicated, an edit made in Trello arrives, and a value cleared in Trello is cleared here.
Comments and files already copied are not copied twice.

## The report

When it finishes, the report lists what was created and updated, the Trello calls it used, **everything that did
not come across**, and whether the connection was deleted.

:::note
This importer has not yet been tried against a real Trello account. It was written from Trello's public API
documentation. If something in your boards comes across differently from what is described here, the report and a
short note to support will tell us which answer to check first.
:::
