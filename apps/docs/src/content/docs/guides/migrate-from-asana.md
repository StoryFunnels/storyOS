---
title: Migrate from Asana
description: Import an Asana workspace, team or project — tasks and subtasks, sections, assignees, dates, tags, custom fields, dependencies, comments and files — with a preview first that lists everything that will not come across, and a re-run that updates instead of duplicating.
sidebar:
  order: 7
---

StoryOS reads Asana through Asana's own API and builds what you choose: each **workspace** (or organization)
becomes a space, each **team** a folder in it, each **project** a database, each **task** (and subtask) a record,
and every subtask, dependency and project membership **one real relation**. Nothing is written to Asana. You
always see a **preview first**, and running the import again updates what it made instead of making a second copy.

You can run it over the API or from a connected AI (the `import_from_tool` tool, `source: asana`). The screen
for it is still being built; until it lands, connect Asana on its page under **Settings → Integrations** and run
the steps below through the API or your AI.

**The steps.** Connect Asana (below), then:

1. **Choose what to import.** Your workspaces, teams and projects are listed. Choosing a workspace or a team
   takes every active project in it.
2. **Preview what will happen.** **Preview import** writes nothing. It shows how many tasks each project has,
   how every field maps, **everything that will not come across**, and how many Asana calls the import will use.
3. **Import.** The page follows the run and ends with a report. If a run fails, what was already copied
   stays; start it again and it carries on from where it stopped and never duplicates a task.

Only an admin can import; anyone else sees a line saying so.

## Connect Asana

1. In Asana, open the developer console (**My apps**) and create a **personal access token**.
2. In StoryOS an admin connects it once: the Asana page under **Settings → Integrations**, or
   `POST /api/v1/workspaces/{ws}/connections` with `provider: "asana"` and `auth: { "api_key": "<the token>" }`.
   StoryOS checks the token and stores it encrypted.

The token reads what the person who made it can read. It is only ever entered on that connection. It is never
accepted by the API route or the AI tool that runs the import (they refuse a field named like a key and anything
sent as a bearer value), never returned, and only ever sent to `app.asana.com`. The server that holds your
files is never sent it. There is nothing to configure on a self-managed install: the token is yours.

## A task in several projects

Asana lets one task live in several projects. StoryOS does not copy it. The task is imported **once**, into the
database of the first of your chosen projects it belongs to (and once it is there, a later import that adds another
project never moves it or copies it: it only gains the link), and a **Projects** relation links it to the record
of **every** project it is in. Its **Status** is its section in the project it lives in; its sections in the other projects are kept as text in
**Sections in other projects**, and the report counts them and gives examples. The preview says how many tasks this applies to.

## The preview

It writes nothing and shows:

- the task count of every project (Asana's own count);
- how every project, section and field will map;
- **every field and thing that will not come across**, by name, with the reason;
- how many Asana API calls the preview used and the import will use (about).

Asana allows 150 calls a minute on a free domain and 1,500 on a paid one, so the import is paced and a long one
takes a while: tasks are read 100 to a call, but each task's **comments and files cost one call each**. Set the
options `comments` and `files` to `false` to skip them and make a big import several times shorter.

## What each thing becomes

| In Asana | In StoryOS |
|---|---|
| Workspace, team, project | Space, folder in that space, database (plus a record per project in **Asana projects**) |
| Task, subtask | Record. A subtask is a record of the same database, linked to its parent by a **Parent task / Subtasks** relation |
| Section | An option of a **workflow** field **Status**, in Asana's order. Asana gives a section no meaning, so every option counts as in progress |
| Completed | A **Completed** checkbox and a **Completed at** date |
| Assignee | A person, **only when they are already a member of the workspace** (matched by email). Anyone else is listed in the report and left empty. **Nobody is ever invited.** |
| Tags | Multi-select, made as the tags are met |
| Start date, due date | Date (the day) |
| Notes | The record's description. It is written only into a record that has none, so a later edit in StoryOS is never overwritten |
| Comments | Comments on the record with their **original author** (when a member) and **date**, and a link back. They notify nobody. Activity (assigned, moved, due date changed) is not a comment and is not copied |
| Attachments | Attachment. Files held by Asana are **copied into StoryOS** while Asana's short-lived address is fresh, so they keep opening after you remove StoryOS's access to Asana. A file kept at another service (Drive, Dropbox, a link) is listed in the report |
| Dependencies | One relation **Blocked by / Blocking** |
| Text, custom ID | Text |
| Number | Number (precision and currency kept) |
| Number with a formula | A plain value, copied once. **It does not recalculate in StoryOS**, and the report says which fields are like this |
| Single and multiple choice | Select, multi-select, with the same names and a matching colour |
| Date | Date (the day only) |
| People | People (members only, as above) |
| Reference, a field type StoryOS does not know | Not imported, listed by name |

**Not imported:** portfolios, goals, forms, rules and automations, timeline, Gantt, calendar and board views,
saved filters, milestone and approval task types, time tracking, followers, likes and activity history,
templates, project status updates, briefs and messages, archived projects and tasks, and permissions. The
preview says so every time.

## Running it again

Every project gets a hidden **Asana ID** field that holds the task's id. Running the import again finds each
task by it and updates it: nothing is duplicated, an edit made in Asana arrives, and a value cleared in Asana is
cleared here. Comments and files already copied are not copied twice.

A long import stops cleanly at a limit you set (`max_api_calls`, 5,000 by default), when Asana keeps asking it to
slow down, or if the server restarts. Start it again and it carries on from where it stopped.

## The report

When it finishes, the report lists what was created and updated, the Asana calls it used, **everything that did
not come across** (fields, people who are not members, files that could not be copied), each project's count
against Asana's, and any dependency that pointed at a task that was not in the import.

:::note
This importer has not yet been tried against a real Asana workspace. It was written from Asana's public API
documentation. If something in your workspace comes across differently from what is described here, the report
and a short note to support will tell us which field type to check first.
:::
