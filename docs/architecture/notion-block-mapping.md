# Notion block mapping (ticket #258)

The reference for what the Notion importer (`apps/api/src/notion-import/`) does with each kind of block in a page body. The importer's own table
(`BLOCK_TABLE` in `notion-blocks.ts`) is the source of truth, and a test checks this page lists exactly the same block types, so the two cannot drift.

The editor's blocks are BlockNote's: paragraph, heading (levels 1 to 3, optionally a toggle), bullet, numbered, checklist and toggle list items, quote,
code block, divider, image, file, video, audio and table. Inline text keeps bold, italic, underline, strikethrough, code, colours and links.

## The three outcomes, and the rule

Every block the importer reads lands in exactly ONE of three buckets, and the report states the three numbers:

- **mapped**: it became the editor block of the same meaning.
- **changed**: its content came across but not its form. The report lists each kind once, with how many and where the first one was.
- **dropped**: nothing of it came across. **A block with no equivalent is never dropped silently**: the report names each one with its page, its
  position in the page (`block 3.2` is the second child of the third block) and its Notion block id. The children of a dropped block are not read.

A block type this table does not list (Notion adds types over time) is dropped and named the same way, with the reason "not in the mapping table".

## Mapped

| Notion block | Becomes | Not kept |
|---|---|---|
| `paragraph` | paragraph | nothing |
| `heading_1` | heading level 1 (toggle headings stay toggles) | nothing |
| `heading_2` | heading level 2 (toggle headings stay toggles) | nothing |
| `heading_3` | heading level 3 (toggle headings stay toggles) | nothing |
| `bulleted_list_item` | bullet list item, with its nested items | nothing |
| `numbered_list_item` | numbered list item, with its nested items | nothing |
| `to_do` | checklist item (checked or not), with its nested items | nothing |
| `toggle` | toggle list item, with its body | nothing |
| `quote` | quote | nothing |
| `code` | code block, with its language | a code block's caption |
| `divider` | divider | nothing |
| `image` | image, copied into StoryOS (an image linked from elsewhere becomes a link, and is reported) | nothing |
| `file` | file block, copied into StoryOS | nothing |
| `pdf` | file block, copied into StoryOS | nothing |
| `video` | video block, copied into StoryOS (a video hosted elsewhere, such as an embedded player, becomes a link) | nothing |
| `audio` | audio block, copied into StoryOS | nothing |
| `table` | table (the header row is kept) | column widths and a header COLUMN |
| `table_row` | a row of the table | nothing |
| `child_page` | its own page in the sidebar, under this page (a page inside a database row is dropped and reported) | nothing |

## Changed (the content comes across, the form does not)

| Notion block | Becomes | Not kept |
|---|---|---|
| `callout` | quote, with the callout's icon at the start of the text | the box colour and background |
| `column_list` | the columns one under another | the side-by-side layout |
| `column` | its blocks, in order, in the place of the column list | the side-by-side layout |
| `bookmark` | a paragraph with the link | the preview card |
| `embed` | a paragraph with the link | the embedded view |
| `link_preview` | a paragraph with the link | the preview card |
| `equation` | code block marked latex (the formula source, not a rendered formula) | the rendering |
| `synced_block` | its content, as ordinary blocks | the live sync: an edit in one place no longer shows in the other |

## Dropped (reported by page, position and block id)

| Notion block | What happens | Why |
|---|---|---|
| `child_database` | not imported inside the page | an embedded database is not content of the page: select that database itself to import its rows |
| `link_to_page` | not imported | a link to another page by id has no address to keep |
| `table_of_contents` | not imported | it is generated from the headings, which come across |
| `breadcrumb` | not imported | it is generated from the page tree |
| `template` | not imported | a template button has no equivalent |
| `ai_block` | not imported | an AI block has no equivalent |
| `unsupported` | not imported | Notion's API does not describe it |

## Files and images

An image, file, PDF, video or audio uploaded to Notion has an address that expires within about an hour, so the importer **copies the bytes into
StoryOS during the import** (within the same file-type and size rules as every other file) and the body points at the StoryOS copy. The Notion token
is never sent to the file host. A file that cannot be copied (expired, too large, a type StoryOS does not accept) is removed from the body and named in
the report; **a Notion address is never left in a body**. A file the author linked from another site (Notion calls it external) is not Notion's, does not
expire with Notion and is not downloaded: it becomes a link in the text and is reported by host.

## Properties (database rows)

| Notion property | Becomes |
|---|---|
| title | the record's title |
| rich_text | text (multi-line); formatting inside it is not kept |
| number | number (the display format is not kept) |
| select, status | select, option names and colours kept (a status's grouping into To-do / In progress / Complete is not) |
| multi_select | multi-select |
| date | date (with a time when the values carry one); the END of a range and the time zone name are not kept, and the report says so |
| checkbox | checkbox |
| url, email, phone_number | text |
| people | user, matched to an EXISTING member by email; anyone else is left empty and listed; nobody is invited |
| files | attachments, copied into StoryOS (a file linked from another site is reported and not copied) |
| relation | a real relation; both sides of a two-way relation become ONE relation, a one-way relation gets a made reverse field. A relation to a database that is not part of the import is dropped and named |
| formula, rollup | a plain value copied once, as the type of its result, flagged "not recalculated" in the preview and the report |
| created_time, last_edited_time, unique_id | the value copied once as a plain field, flagged |
| created_by, last_edited_by, verification, button | not imported, named in the report |
| any other (a type Notion adds later) | not imported, named in the report |

## When the same import runs again

Fields are written from Notion every time (Notion wins; a value cleared in Notion is cleared here). **A page body is not**: a body that was edited in
StoryOS since the import is left alone and listed as "kept your edit"; a body nobody touched is refreshed from Notion. The importer remembers a
fingerprint of the body it wrote, and a body that no longer matches it was changed here. The check happens before any block is read, so a kept body
costs no Notion API calls.
