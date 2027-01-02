---
title: Home
description: What the workspace Home shows, from your favourites, what needs you, what is due, the places you used last, who is out, and every place by space.
sidebar:
  order: 3
---

**Home** is the first page of a workspace. It is yours: what it shows about due work and recent places is about you,
not about the workspace.

## What is on it

From the top:

- **Favourites.** A row of what you starred, a database or a record, one click each. It scrolls sideways on a phone. With
  nothing starred it is left out, except in a new workspace, where one line says to star a database or a record.
- **Needs you.** Only when something waits: the approvals waiting for you across the workspace, up to five, each with
  the date it has been waiting since, and **See all**. When nothing waits the card is not drawn. If the list could not be
  read, it is not drawn either, rather than saying nothing waits.
- **Due.** Your open records that are overdue or due today, across every database, under **Overdue** and **Today**, three of
  each, with the exact count in the heading. Each row has a checkbox: it marks the record **done** (it sets the
  database's first finished state), and the message that follows has **Undo**. A row you cannot change here shows the
  checkbox greyed out, with the reason; open the record to change it. With nothing due it says **All clear for today**
  and how many are due later this week. **My work** opens the full list.
- **Recently used.** The last six places you opened: databases, views, documents and records, newest first, each with
  its kind, its space and how long ago. It is yours alone: nobody else sees it, an admin included, and a connected AI
  cannot read it. A place you can no longer open is left out. A person who has opened nothing yet sees no card.
- **Who is out.** Who is off today and the day they are back (a booking that ends on a Friday says back Monday, never Saturday), or **Everyone is in** and who is off next. Names and days
  only: no kind of leave, no balance. It shows only where [Time off](/guides/time-off/) is switched on, and not to a guest.
- **All places.** Every database you can open, grouped by space. A name two databases share also says which space it is in. On
  a phone each space folds to one row with its count.
- Below them, **Start something new**, and links to **Automation runs** and **Agents** (not shown to a guest).

**Getting started** stays above these until you hide it, and is not shown to a guest.

On a wide screen **Needs you** and **Due** are one column and **Recently used** and **Who is out** the other; on a phone
they are one column in the order above.

## Due uses your day

"Today" is your calendar day, in the time zone your browser reports. A date with no time is that day wherever you are; a
date with a time is converted into your zone first. Over the API and MCP, `get_my_work` with `kind: due` returns the same
lists with exact counts, and the `tz` you give.

## Over the API

`GET /api/v1/workspaces/{ws}/my-work/home` is the Due list. Recently used is `GET` and `POST`
`/api/v1/workspaces/{ws}/recent/opened`, which only a signed-in person can use: a token, an AI connection or a Runner
cannot read or write it, and there is no tool for it on purpose. Removing a member deletes their list in that workspace.
