# Notion fixtures (ticket #258)

`pinewood/` is the fake workspace the importer's tests run against (`test/helpers/notion-fake.ts`). **It is not a recording.** It is written by
hand, by `generate_fixtures.mjs`, from Notion's published developer documentation (API version `2022-06-28`): the shape of a database, a page,
a property, a block and a rich-text run. No integration token existed when it was written, so **nothing here proves the live Notion answers with
these shapes.** Every name, address and number in it is invented ("Pinewood").

Run `node generate_fixtures.mjs` to rewrite `pinewood/` after changing the generator. What it holds:

- two databases (Clients, 3 rows with every property type; Projects, 34 rows with a two-way relation and a one-sided one),
- a relation longer than 25 (Notion sends 25 inline and marks `has_more`; the rest comes from the property-item endpoint),
- a page tree (Handbook > Onboarding, Policies > Holidays),
- one page body (Riverside Lodge) holding every block type the importer maps, the ones it changes, and **five it cannot import** (a table of
  contents, an embedded database, a link to a page, a breadcrumb and a block type from the future), so the drop-and-report rule is tested,
- two files "uploaded to Notion" (served by the fake file host, with a signed-looking address) and two linked from other sites.

## Recording real answers (deferred)

There is **no recording script in this change.** Ticket #1557 builds ONE shared recorder core that scrubs people, emails, URLs and tokens in
memory before anything is written. The Notion recording step will use that shared recorder with a Notion allowlist, **to be added after it merges**.
Until then the claim "verified against a real connected Notion workspace" is **not** made for this importer.

### Which answer shapes most likely differ from the docs (check these first)

- `POST /v1/search`: the `filter` for databases vs pages, and what `parent` a top-level page carries (`workspace: true`).
- `GET /v1/databases/{id}`: `properties.<name>.{id,type}` and the per-type config (`select.options`, `status.options`, `relation.type` /
  `dual_property.synced_property_id`, `number.format`); under newer API versions a database holds data sources instead.
- Page `properties.<name>`: the value object per type, especially `date` (`start`/`end`/`time_zone`), `formula` (nested result type), `rollup`,
  `people` (`person.email` only when the capability is granted), `files` (`file.url`/`external.url`), `unique_id`.
- A relation longer than 25: `has_more` and the property-item endpoint `GET /v1/pages/{id}/properties/{prop}` (`results[].relation.id`).
- Blocks: `has_children`, `rich_text` runs (`plain_text`, `href`, `annotations`), `to_do.checked`, `code.language`, `table.has_column_header`,
  `table_row.cells`, `synced_block.synced_from`, `child_page.title`, and `image`/`file` with `type: file` vs `external`.
- The file host's address shape and what it answers (403 vs 410) once expired.

### The exact fields the importer reads (this becomes the allowlist)

- Every object: `id`, `object`, `type`, `created_time`, `last_edited_time`, `archived`, `in_trash`, `url`, `parent`.
- List envelopes: `results`, `has_more`, `next_cursor`.
- Database: `title[].plain_text`, `properties.<name>.{id,name,type,<type config>}`.
- Page: `properties.<name>.{id,type,<type value>}`; `properties` of a standalone page: its `title`.
- Block: `has_children`, `type`, and `<type>` data: `rich_text`, `checked`, `language`, `icon`, `url`, `caption`, `file|external.url`, `name`, `expression`,
  `cells`, `has_column_header`, `synced_from`, `title`.
- Rich text run: `plain_text`, `href`, `annotations.{bold,italic,strikethrough,underline,code,color}`.
- `GET /v1/users/me`: status only.
