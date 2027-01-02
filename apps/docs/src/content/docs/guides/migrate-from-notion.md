---
title: Migrate from Notion
description: Import Notion databases and pages, page text included — properties, relations, headings, lists, links, images and files — with a preview first that lists every property and block that will not come across, and a re-run that updates instead of duplicating and never overwrites a page you edited here.
sidebar:
  order: 7
---

StoryOS reads Notion through Notion's own API and builds what you choose: each **database** becomes a database
whose rows are records, **the text of each row's page becomes that record's document**, and a **page with its
sub-pages** becomes documents in sidebar folders. Everything lands in one space called **Notion**. Nothing is
written to Notion. You always see a **preview first**, and running the import again updates what it made instead
of making a second copy.

You can run it from the screen (**Settings → Integrations → Notion**, for admins), over the API, or from a
connected AI (the `import_from_tool` tool, `source: notion`). The screen shows the sharing note below, then
the preview and the report.

## Connect Notion

1. In Notion, open **Settings → Connections → Develop or manage integrations** and make an **internal
   integration**. Give it **Read content**, and **Read user information including email addresses** if you want
   people matched to your members.
2. Copy its token (it starts with `secret_` or `ntn_`).
3. **Share what you want imported with the integration.** In Notion, open each database or top-level page, then
   **⋯ → Connections** and add the integration. A page inherits the share of the page above it. The import can
   only see what is shared.
4. In StoryOS an admin connects it once: the Notion page under **Settings → Integrations**, or
   `POST /api/v1/workspaces/{ws}/connections` with `provider: "notion"` and `auth: { "api_key": "<the token>" }`.
   StoryOS checks the token and stores it encrypted.

The token is only ever entered on that connection. It is never accepted by the API route or the AI tool that
runs the import (they refuse anything shaped like a token), never returned, and only ever sent to
`api.notion.com`. The host that serves your uploaded files is never sent it. There is nothing to configure on a
self-managed install.

## Choose, preview, import

`items` are `database:<id>` and `page:<id>`, taken from the list: every database the integration can see, and
every top-level page (its sub-pages come with it). The options are:

| Option | Meaning |
|---|---|
| `count_rows` | `false` previews the schema alone, without counting rows or reading pages |
| `page_bodies` | `false` brings the properties without the page text |
| `max_api_calls` | The run stops before passing this many Notion calls and carries on when started again (10,000 by default) |
| `max_pages` | The most pages read in a page tree (500 by default) |

The **preview** writes nothing. It shows the rows per database and the pages per tree, how every property maps,
**every property and block that will not come across**, and how many Notion calls the import needs. Notion allows
about three requests a second, so a big import is paced and takes a while. The call count is a minimum: a row's
text is not read in a preview, so its blocks are not counted. Only an admin can import.

## What each property becomes

| In Notion | In StoryOS |
|---|---|
| Title | The record's title |
| Text | Text. Bold, links and mentions inside it are lost |
| Number | Number. The display format (dollar, percent) is not kept |
| Select, status | Select, with the same names and colours. A status's grouping into To-do / In progress / Complete is lost |
| Multi-select | Multi-select |
| Date | Date. The **end** of a range and the time zone name are lost, and the report counts them |
| Checkbox | Checkbox |
| URL, email, phone | Text |
| People | People, **only when the person is already a member** (matched by email). Anyone else is listed and left empty. **Nobody is ever invited.** |
| Files | Attachments, **copied into StoryOS** (see below) |
| Relation | One real relation. A two-way relation in Notion becomes one relation; a one-way relation gets a reverse field made for it. A relation to a database you did not select is left out and listed |
| Formula, rollup, created time, last edited time, unique ID | A plain value, copied once. **It does not recalculate**, and the report says which fields are like this |
| Created by, last edited by, verification, button, anything Notion adds later | Not imported, listed by name |

## What each block becomes

The full table, block by block, is the reference page `docs/architecture/notion-block-mapping.md` in the
repository. In short:

- **Come across as they are:** paragraphs, headings (toggle headings stay toggles), bullet, numbered and to-do
  lists with their nested items, toggles, quotes, code (with its language), dividers, tables, images, files,
  PDFs, video and audio, and links, bold, italic, underline, strikethrough, code and colours inside text.
- **Come across in another form:** a callout becomes a quote with its icon, columns are laid one under another,
  a bookmark or embed becomes a link, an equation becomes a code block of its source, and a synced block's
  content is kept as ordinary text (it no longer syncs).
- **Do not come across, and are named:** an embedded database, a link to a page, a table of contents, a
  breadcrumb, a template button, an AI block, and any block type this importer has not been taught. **Nothing is
  dropped silently:** the report gives each one's page, its position in the page and its block id.

## Images and files

An image or file uploaded to Notion has an address that **stops working within about an hour**, so StoryOS
**copies it in during the import**, under the same size and type rules as any other file. The Notion token is
never sent to the file host. A file that cannot be copied (it expired, it is too large, a type StoryOS does not
accept) is removed from the page and named in the report; **a Notion link is never left in a page**. An image
you linked from another site is not Notion's: it becomes a link in the text and the report names the site.

## Running it again

Every row gets a hidden **Notion ID** field, and every page is remembered by its id, so a second run finds what
it made and updates it: nothing is duplicated.

- **Fields come from Notion every time.** An edit made in Notion arrives, and a value cleared in Notion is cleared.
- **A page's text is not overwritten if you edited it in StoryOS.** The import remembers what it wrote; if the
  text no longer matches, someone changed it here, so it is left alone and listed as **"kept your edit"**. Text
  nobody touched is refreshed from Notion. If you want Notion's version back, clear the text and run it again.
  A kept page costs no Notion calls.

## The report

When it finishes, the report lists what was created and updated, the Notion calls used, how many blocks came
across as they were, in another form and not at all (with every dropped block named), the pages kept because you
edited them, the files copied and the ones that could not be, and the people who were not members.

**Not imported:** comments and discussions, page history, icons and covers, locks, permissions and sharing,
database views (filters, sorts, boards, calendars), templates, synced databases, Notion's own automations, and a
page nested inside a database row.

:::note
This importer has not yet been tried against a real Notion workspace. It was written from Notion's public API
documentation (API version 2022-06-28). If something in your workspace comes across differently from what
is described here, the report and a short note to support will tell us which block or property type to check
first.
:::
