---
title: Personal space
description: A private area inside every workspace — documents and views only, invisible to everyone else, including admins.
sidebar:
  order: 11
---

Every member gets a **Personal** section in the sidebar, above the shared Spaces tree. It works
differently from an ordinary space on purpose:

> Only you can see this. If your account is removed, this content is deleted with it.

That's the actual copy — not paraphrased, since a wording drift here would be a support incident.
The section looks the same **empty or not**: one row (a person icon, "Personal · only you", and the
**+** menu described below), with a caret that collapses your documents and views nested beneath
it. The sentence is no longer a standing paragraph in the sidebar; it sits where you would need it:
as the tooltip on that row, at the top of the **Personal page** (click the name "Personal"), and in
the dialog for a new personal view. Nobody else can see into your Personal space, **including admins**, and
there is no restore path once your account is gone.

Removal is per workspace. If an admin removes you from one workspace, your Personal space and
personal views **in that workspace** are deleted; your personal content in any other workspace you
belong to is untouched.

## What it can hold

**Documents and views only.** There is no private database — a personal view is always a lens on a
**shared** database, never a place to keep data nobody else has. Deleting a record through a
personal view deletes it for everyone; deleting the view itself only removes your lens and touches
nothing else.

**StoryOS refuses to put a database there, whichever way you try.** Creating a database in your
Personal space, moving one into it (including through the API or MCP), applying a database
template, installing a pack into it, or having the Architect plan one there all fail with a `422`
and the message *"A personal space holds documents and views only, so a database cannot live
there."* Nothing is created and nothing moves; a rename sent alongside a refused move is refused
with it. Naming **someone else's** personal space answers `404`, exactly as a space that does not
exist would, so the refusal never confirms that the space is there. Moves between ordinary spaces
and documents and views in Personal are unaffected. The check looks at the space's personal flag,
not its name. It stops new placements only: a database that was moved into a personal space
before this check existed is left where it is, and duplicating one is refused.

## Creating one

The **+** on the Personal row opens a **New…** dropdown:

- **New document** — a document only you can see, the same editor as anywhere else in StoryOS.
- **New view…** — opens a dialog: pick a **database** (grouped by space), give it a **name**
  (defaults to the type's own name if you leave it blank), and pick a **type** from a grid of
  seven: **Table, Board, Calendar, Gallery, List, Feed, Timeline**.

**Form and Dashboard are deliberately not offered here.** A form exists to collect *external*
submissions, which has nothing to do with a private lens; a dashboard is a space-level surface
that can span several databases, while a personal view — like every other view — always belongs to
exactly one. Neither fits the "quick private lens on shared data" the other seven cover.

Board, Calendar and Timeline carry the same requirements they do everywhere else, and the picker
disables what the target database can't support: **Board** needs a select, user, or one-to-many
relation field to group by; **Calendar** and **Timeline** both need a date field.

Once created, a view lists in the Personal section next to your documents, each with its own icon,
linking straight to `/w/{workspace}/d/{database}?view={id}`. A personal view appears **only** under
Personal. It is not repeated under the database it reads from, and it never carries a lock there: a
lock in the sidebar means a space or database is restricted. The Personal page names the database
each view is a lens on.

## Sending a link to a personal document

A personal document's link opens **only for you**. Anyone else who follows it is told the page doesn't
exist, on purpose, so the page never reveals that a private document is there.

So the sidebar's **Copy link** on a personal document does not just copy. It opens **Only you can open
this link** and offers three choices:

- **Move and copy link** moves the document to a shared space you pick, then copies its link. This is
  visible to the whole workspace; you can copy it back to Personal later, but the two won't stay in sync.
- **Copy link anyway** copies the link as it is, for yourself.
- **Cancel**.

If there is no shared space yet, only **Copy link anyway** and **Cancel** are offered. On a document in a
shared space, **Copy link** copies straight away.

A person who opens a document link they can't see gets the same "This page doesn't exist" page, with one
extra line: ask the sender to check that it's shared with you.

## Deleting your own personal view needs only viewer access

Creating a personal view needs only **viewer** access on its database, and deleting your own
matches that — you don't need editor access just to remove a lens nobody else can even see.
Deleting anyone else's view, or a shared one, still needs editor, unchanged.

**A database's "keep at least one view" rule only ever counts shared views.** That guarantee is
about the database staying browsable for everyone — a personal view is invisible to everyone but
its owner, so it was never part of that promise, and deleting your last personal view never blocks
on it or gets treated as a candidate to replace the database's default.
