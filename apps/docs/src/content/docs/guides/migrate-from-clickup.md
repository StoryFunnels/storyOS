---
title: Migrate from ClickUp
description: Import a ClickUp space, folder or list — tasks and subtasks, statuses, assignees, dates, tags, custom fields, checklists, comments, files and task links — with a preview first that lists everything that will not come across, and a re-run that updates instead of duplicating.
sidebar:
  order: 6
---

:::caution
Not available on app.storyos.dev yet.
:::

StoryOS reads ClickUp through ClickUp's own API and builds what you choose: each **space** becomes a space,
each **folder** a folder in it, each **list** a database, each **task** (and subtask) a record, and every
task link, dependency and subtask **one real relation**. Nothing is written to ClickUp. You always see a
**preview first**, and running the import again updates what it made instead of making a second copy.

You can run it from the screen (**Settings → Integrations → ClickUp**, for admins), over the API, or from a
connected AI (the `import_from_tool` tool, `source: clickup`).

**From the screen.** Connect ClickUp on that page (below), then:

1. **Choose what to import.** Your spaces, folders and lists are listed with ClickUp's own task counts.
   Choosing a space or a folder takes every list in it.
2. **Preview what will happen.** **Preview import** writes nothing. It shows how many tasks each list has,
   how every field maps, **everything that will not come across**, and how many ClickUp calls the import
   will use. A preview is good until the time it names; if you change the choice after it, preview again.
3. **Import.** The page follows the run and ends with a report. If a run fails, what was already copied
   stays; start it again and it carries on from where it stopped and never duplicates a task.

Only an admin can import; anyone else sees a line saying so.

## Connect ClickUp

1. In ClickUp, open **Settings → Apps** and generate a **personal API token** (it starts with `pk_`).
2. In StoryOS an admin connects it once: the ClickUp page under **Settings → Integrations**, or
   `POST /api/v1/workspaces/{ws}/connections` with `provider: "clickup"` and `auth: { "api_key": "<the token>" }`.
   StoryOS checks the token and stores it encrypted.

The token reads what the person who made it can read. It is only ever entered on that connection. It is
never accepted by the API route or the AI tool that runs the import (they refuse anything shaped like a
key), never returned, and only ever sent to `api.clickup.com`. The server that holds your files is never
sent it. There is nothing to configure on a self-managed install: the token is yours.

## The preview

It writes nothing and shows:

- the task count of every list (ClickUp's own count);
- how every list, status and field will map;
- **every field and thing that will not come across**, by name, with the reason;
- how many ClickUp API calls the preview used and the import will use.

ClickUp allows 100 calls a minute per token, so the import is paced and a long one takes a while: reading
tasks costs one call per 100, but a task's **comments cost one call each**. Set the option `comments` to
`false` to skip them and make a big import several times shorter.

## What each thing becomes

| In ClickUp | In StoryOS |
|---|---|
| Space, folder, list | Space, folder in that space, database |
| Task, subtask | Record. A subtask is a record of the same database, linked to its parent by a **Parent task / Subtasks** relation |
| Status | A **workflow** field with the list's **own statuses, in ClickUp's order**. ClickUp's status *type* decides what each one means (open = not started, custom = in progress, done and closed = finished), never its name |
| Priority | Select: Urgent, High, Normal, Low |
| Assignees | People, **only when the person is already a member of the workspace** (matched by email). Anyone else is listed in the report and left empty. **Nobody is ever invited.** |
| Tags | Multi-select, made as the tags are met |
| Start date, due date | Date. The **day** only: a time of day is not carried over, and the report counts how many were cut |
| Time estimate, time tracked | Number of hours (the total, not the individual time entries) |
| Description | The record's description. It is written only into a record that has none, so a later edit in StoryOS is never overwritten |
| Checklists | Checkbox items under a heading in the description |
| Comments | Comments on the record with their **original author** (when a member) and **date**, and a link back. They notify nobody |
| Files on tasks, "Files" custom fields | Attachment. The files are **copied into StoryOS** while ClickUp's address is fresh, so they keep opening after you remove StoryOS's access to ClickUp |
| Task links | One relation **Linked tasks** |
| Dependencies | One relation **Blocked by / Blocking** |
| "Relationship" and "Tasks" custom fields | One relation named after the field. A relationship into a list that is not part of the import is left out and listed |
| Short text, long text, phone, email, URL, checkbox | Text, long text, text, email, URL, checkbox |
| Number, currency | Number, number shown as money |
| Dropdown, labels | Select, multi-select, with the same names and a matching colour |
| Date | Date (the day only) |
| Rating | Number (the emoji and scale are lost) |
| People field | People (members only, as above) |
| Location | Text, the address (the map position is lost) |
| Formula, rollup, progress | A plain value, copied once. **It does not recalculate in StoryOS**, and the report says which fields are like this |
| Button, voting, task type, a field type StoryOS does not know | Not imported, listed by name |

**Not imported:** Docs, whiteboards, views and their filters, automations, goals, dashboards, chat, forms,
individual time entries, watchers and history, archived tasks and lists, task types, templates, and
permissions. The preview says so every time.

## Running it again

Every list gets a hidden **ClickUp ID** field that holds the task's id. Running the import again finds each
task by it and updates it: nothing is duplicated, an edit made in ClickUp arrives, and a value cleared in
ClickUp is cleared here. Comments and files already copied are not copied twice. A link removed in ClickUp
is removed here.

A long import stops cleanly at a limit you set (`max_api_calls`, 5,000 by default), when ClickUp keeps asking
it to slow down, or if the server restarts. Start it again and it carries on from where it stopped.

## Large lists, and the count check

Tasks are read 100 at a time to the last page. When a list is done, the number read is checked against
ClickUp's own count for it, and a difference is reported ("ClickUp says it holds 120 tasks and the import
read 118"). Archived tasks are not read and are a common cause.

## The report

When it finishes, the report lists what was created and updated, the ClickUp calls it used, **everything that
did not come across** (fields, people who are not members, files that could not be copied because they were
too large, of a type StoryOS does not accept, or no longer there), each list's count against ClickUp's, and
any link that pointed at a task that was not in the import.

:::note
This importer has not yet been tried against a real ClickUp workspace. It was written from ClickUp's public
API documentation. If something in your workspace comes across differently from what is
described here, the report and a short note to support will tell us which field type to check first.
:::
