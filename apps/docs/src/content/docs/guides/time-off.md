---
title: Time off
description: A team calendar of who is away. Each member marks their own vacation and days off, sees everyone's, and gets 24 days a year that carry over. It also shows up as a read-only database beside Members.
sidebar:
  order: 7
---

**Time off** is a team calendar of who is away. Each member marks their own vacation and days off,
and everyone sees everyone's. There are no requests and no approvals, and there is no manager: an
admin marks their own days the same way a member does. It is **off** until an admin of the workspace
turns it on.

Admins and members are on the calendar. **Guests are not**: they see no Time off link, no calendar
and no Time off database.

## Turn it on

Only an **admin** can turn Time off on or off. There are three ways to do it:

- **Settings → General**: the **Time off** switch.
- **The one-time offer.** An admin of a workspace with at least one other member sees a small
  **Time off** card in the bottom-right corner once: **Turn on** or **Not now**. Any answer, including
  closing the card, is final for that admin in that workspace. It does not come back after a reload or
  on another device. An admin who is alone in the workspace is not offered it.
- **From a connected AI**: ask it to turn Time off on. It calls `update_workspace` with
  `time_off: true` (see [API and MCP](#api-and-mcp)).

Once it is on, **Time off** appears in the rail on the left for every admin and member, and the
[Time off database](#the-time-off-database) appears beside **Members**.

Turning it off hides the calendar and removes the database. The days everyone marked are kept, and
they are all back when an admin turns Time off on again.

## Mark your days

Open **Time off** in the rail. The calendar is one long strip of weeks: scroll to go across months.

1. Click a day, then click another day to select the days in between.
2. The card beside the selection counts the **working days** in it (Monday to Friday).
3. Press **Mark as vacation**, or **Day off** to make a swap (below).

Your marks are listed beside the calendar. Open one to **Change dates** or **Remove** it. After a
save you can press **Undo**. You can mark days that are already past, so days you took before the calendar
existed can go in too.

You only ever write your **own** days. Your teammates' days are on the same calendar, and listed under
yours as "Name · Vacation".

### Swaps

A **swap** is a day off that you work back on another day, such as taking Friday off and working the
Saturday after. Select the days off, press **Day off**, then pick the day you work instead for each one.
A swap never takes from your vacation days.

## Your balance

- Everyone gets **24 vacation days a year**. Nobody sets this, and it is the same for everyone.
- A vacation takes only its **working days**: Saturday and Sunday are not counted.
- **What you don't use carries over**, and keeps adding up from year to year. Your count starts in the
  year you joined the workspace, and never before 2026.
- Days planned for later in the year count as soon as they are marked.
- Taking more than you have is allowed. The balance goes below zero, and the next year starts lower.

The panel beside the calendar shows the days you have left, and "+N carried over from" last year when
that is not zero.

## The Time off database

While Time off is on, the workspace also has a **Time off** database in the space that holds
**Members** (usually **General**). It is how the rest of StoryOS sees who is away, and you open and
read it like any other database.

- **One record per vacation**, titled "Name · Vacation", with **Start**, **End** and **Working days**.
- **One record per day off of a swap**, titled "Name · Day off", with **Start** and **End** on the day
  off and **Worked on** on the day worked instead.
- **Person** links each record to the person's row in **Members**. Open a **Person** to see their
  **Members** record: its **Time off** field lists their days.
- Three views: **All records** (a table, newest first), **Calendar**, which places each absence on its
  first day, and **Timeline**, which shows each one from Start to End.

**It is read-only, for admins too.** You can read it, filter it and comment on its records. The
calendar is the one place days are kept, and the database follows it: a change on the calendar shows
in the database within moments. Everything else is refused, with the answer "mark or change days on
the Time off page":

- creating, editing or deleting its records;
- changing its fields or its name;
- changing a person's **Time off** links on **Members**;
- relating another database to it, including by an import;
- writing into it through a public form;
- syncing it with Google Calendar.

This way the calendar and the database can never disagree.

The database holds the days of current admins and members only, the same people the calendar shows.
When someone leaves the workspace, their days leave the calendar and the database. Turning Time off
off removes the database and the **Time off** field on **Members**. Turning it on again rebuilds both
from the calendar.

## Personal data

A member's Time off is part of their data in the workspace: it is in their
[data export](/guides/removing-a-member/), and erasing them removes their days from the calendar and
their records from the Time off database, with those records' history.

## API and MCP

- **REST**: `GET /api/v1/workspaces/{ws}/time-off?year=&from=&to=` returns the people on the calendar
  (with `carried_over` and `days_left` as the server counts them) and the bookings in that window.
  `POST .../time-off/bookings`, `PUT .../time-off/bookings/{id}` and `DELETE .../time-off/bookings/{id}`
  mark, change and remove the caller's **own** days; anyone else's booking answers 404, for an admin
  too. While Time off is off, every route answers 404 `time_off_not_enabled`. The switch is
  `PATCH /api/v1/workspaces/{ws}` with `{ "time_off": true }` (admin).
- **MCP**: the `time_off` tool lists who is away (by default the next four weeks, with everyone's days
  left), and marks, changes or removes your own days. An admin turns Time off on or off with
  `update_workspace` and `time_off: true` or `false`. See [MCP tools](/mcp/tools/).
- The Time off database answers the ordinary database and record routes and MCP read tools
  (`list_databases`, `query_records`) like any database, and refuses every write.
