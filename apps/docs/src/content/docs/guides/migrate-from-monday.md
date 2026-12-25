---
title: Migrate from monday.com
description: Import monday.com workspaces and boards — items and subitems, columns with their types, status labels, people, dates, connected boards, updates and files — with a preview first that lists everything that will not come across, an estimate of the API calls it needs, and a re-run that updates instead of duplicating.
sidebar:
  order: 7
---

StoryOS reads monday.com through its own API and builds what you choose: each **workspace** becomes a space,
each **board** a database, each **item** a record, each board's **subitems** a second database linked to it,
and every connected-boards column and dependency **one real relation**. Updates become comments and files are
copied into StoryOS. Nothing is written to monday.com. You always see a **preview first**, and running the
import again updates what it made instead of making a second copy.

You can run it over the API or from a connected AI (the `import_from_tool` tool, `source: monday`). The screen
for it is still being built; until it lands, connect monday.com on its page under **Settings → Integrations**
and run the steps through the API or your AI.

:::caution
This importer was written from monday.com's public developer documentation. It has **not** yet been tried
against a real monday.com workspace. The report tells you exactly what
came across and what did not; if a column comes across differently from what is described here, that report and a
short note to support will tell us which column type to check first.
:::

## Connect monday.com

1. In monday.com, open your avatar, then **Developers → My access tokens**, and copy your **personal API token**.
2. In StoryOS an admin connects it once: the monday.com page under **Settings → Integrations**, or
   `POST /api/v1/workspaces/{ws}/connections` with `provider: "monday"` and `auth: { "api_key": "<the token>" }`.
   StoryOS checks the token and stores it encrypted.

The token reads what the person who made it can read. It is only ever entered on that connection. It is never
accepted by the API route or the AI tool that runs the import (they refuse an `api_key`, `token` or similar
field), never returned, and only ever sent to `api.monday.com`. The host that serves your files is never sent
it. There is nothing to configure on a self-managed install: the token is yours.

## The preview

It writes nothing and shows:

- the item count of every board (monday.com's own count);
- how every board, group and column will map;
- **every column and thing that will not come across**, by name, with the reason, plus a standing list of what
  monday.com holds that is never imported (below);
- an estimate of the **API calls** and the **query complexity** the import needs, measured by reading ten items of
  your biggest board, next to monday.com's limits.

monday.com limits an account's API calls **per day by plan** (Free 200, Standard and Basic 1,000, Pro 10,000,
Enterprise 25,000, resetting at midnight UTC) and the **cost of queries per minute**. The import paces itself under
the per-minute budget, waits when monday.com asks it to, and **stops with a clear message at the daily limit**.
Start it again and it carries on from where it stopped. A small plan may need several days for a big workspace.
Set the option `max_api_calls` to make a run stop sooner, `updates` to `false` to skip reading updates (the
biggest cost on a busy board), or `subitems` to `false` to leave subitems out.

## What each thing becomes

| In monday.com | In StoryOS |
|---|---|
| Workspace | Space (boards in no workspace go to **Main workspace**) |
| Board | Database |
| Group | A **Group** select field on the database (collapsed state and order are lost) |
| Item | Record, with a hidden **monday ID** field |
| Subitems | A second database, "*board* subitems", linked to the items by a **Parent item / Subitems** relation |
| Text, long text, phone, email, link, checkbox, rating | Text, long text, text, email, URL, checkbox, number |
| Numbers | Number (the unit and decimals shown are lost) |
| Status | The first status column is a **workflow** field with monday.com's own labels (a label with the "done" mark is finished, every other is in progress); other status columns are selects |
| Dropdown, tags | Multi-select |
| Date | Date. The **day** only: a time of day is not carried over, and the report counts how many were cut |
| Timeline | **Two date fields**, start and end |
| People | People, **only when the person is already a member of the workspace** (matched by email). Anyone else, and any team, is listed in the report and left empty. **Nobody is ever invited.** |
| Connect boards | One real relation. Two columns that point at each other become one paired relation. A column into a board that is not part of the import is left out and listed |
| Dependency | A relation from an item to the items it depends on |
| Files | Attachment. The files are **copied into StoryOS** while monday.com's address is fresh (it lasts one hour), so they keep opening after you remove StoryOS's access to monday.com |
| Updates and their replies | Comments with their **original author** (when a member) and **date**. They notify nobody. Files on an update go in a **Files from updates** field |
| Formula, mirror | A plain value, copied once. **It does not recalculate in StoryOS**, and the report says which fields are like this |
| Anything else (button, vote, doc, auto number, progress, creation log, last updated, integration, team, a type StoryOS does not know) | Not imported, listed by name |

**Not imported, and listed in every preview and report:** automations and integration recipes, dashboards and
widgets, monday docs and doc columns, forms, views with their filters and sorts, board and workspace
permissions, the activity log, archived and deleted items, boards and columns, subitems below the first level,
teams, and people who are not members.

The item's description is never written, so one a person writes in StoryOS is never overwritten.

## Running it again

Every database gets a hidden **monday ID** field that holds the item's id. Running the import again finds each item
by it and updates it: nothing is duplicated, an edit made in monday.com arrives, and a value cleared in
monday.com is cleared here. Updates and files already copied are not copied twice. Items deleted in monday.com
are not deleted in StoryOS.

A long import stops cleanly at the limit you set, at monday.com's daily limit, when monday.com keeps asking it
to slow down, or if the server restarts. It saves where it was after every page of items, so starting it again
carries on from there.

## The report

When it finishes, the report lists what was created and updated, the monday.com calls and query cost it used,
**everything that did not come across**, each board's count against monday.com's own, the spaces it made, and
any problems. A difference between monday.com's count and what was read is reported, not hidden (archived items are
not read and are a common cause).
