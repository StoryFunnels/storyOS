# monday.com fixtures (ticket #1506)

The importer's tests run against a **fake monday.com** (`apps/api/test/helpers/monday-fake.ts`), generated in code. There are no recorded
answers in this folder yet, and **no `record_real_answers.mjs`**: the shared recording core (`../_recorder/`, ticket #1557) is where a
recorder for this source plugs in, and this ticket did not add one.

## What the fake is, and what it is NOT

The fake is a workspace ("Pinewood Studio") plus two boards in the main workspace:

| Workspace | Board | Items | What is in it |
|---|---|---|---|
| Pinewood Studio (7001) | Projects (5001) | 4 (+ 3 subitems) | a column of every type the importer maps, plus an unknown type (`mystery_widget`), a button, an archived column, a file column naming a file the item did not return, updates with replies and files, a formula and a mirror, a connect-boards column paired with Visits and a dependency column |
| | Visits (5002) | 3 | the other half of the paired connect-boards columns |
| Main workspace | Office (5003) | 3 | a people column holding a team |
| | Big backlog (5004) | 230 | three pages of items (100, 100, 30) |
| (hidden) | Projects subitems (6001) | | a `sub_items_board`, listed by the API and filtered out by the importer |

**It is written from monday.com's published developer documentation (https://developer.monday.com/api-reference). It is not a recording of a
live account, and no real token was ever requested or used.** The tests prove the importer's behaviour on the *documented* shapes; they do
not prove the live API answers with those shapes. "Tested against a real sample workspace" (ticket #1506's acceptance line) is **NOT met**.

What the fake does enforce, so a wrong query fails here rather than silently: every word of every query must be a field, argument or type
monday.com documents (otherwise `GRAPHQL_VALIDATION_FAILED`); the token must arrive bare in `Authorization`; `API-Version` is required; a
complexity budget per minute and a per-query ceiling, on a clock the test owns; a daily call allowance; `COMPLEXITY_BUDGET_EXHAUSTED`
as HTTP 429 or as HTTP 200 with `errors`; cursors that stop being accepted; and asset addresses that expire after one hour and are refused
by the file host once they have.

## Answers most likely to differ from the docs (check these first against a real account)

1. **The JSON `value` of each column type.** Assumed: status `{index}` with the labels in `settings_str.labels` (and `done_colors`); people
   `{personsAndTeams:[{id,kind}]}`; date `{date,time}`; timeline `{from,to}`; connect-boards `linked_item_ids` (on a typed fragment);
   file `{files:[{assetId,name}]}`; dropdown `{ids:[]}` with `settings_str.labels[{id,name}]`; checkbox `{checked:"true"}`; link `{url,text}`.
2. **The subitems column.** The importer reads the subitem board's id from the `subtasks` column's `settings_str.boardIds`, and treats a
   board that does not name one as "subitems unreachable" (reported, not guessed).
3. **`board.type`** (`board`, `sub_items_board`, ...) and `workspace { id name }` (assumed `null` for the main workspace). Also whether
   `items_count` is reliable and counts only active items.
4. **Where `retry_in_seconds` sits** in a rate-limit answer (the client looks in `extensions`, on the error and at the top level, and honours
   `Retry-After`), and the exact `extensions.code` of each limit (`REQUEST_MAX_COMPLEXITY_EXCEEDED`, `COMPLEXITY_BUDGET_EXHAUSTED`,
   `DAILY_LIMIT_EXCEEDED`, `IP_RATE_LIMIT_EXCEEDED`).
5. **How long an `items_page` cursor lives**, and what the error for an expired one says (the importer matches the word "cursor").
6. **Which hosts serve an asset's `public_url`** (the importer admits only `https`, port 443, monday.com's own and its storage hosts; any other
   address is reported as not copied, never requested). If a real file is refused for its host, this list is the first place to look
   (`apps/api/src/monday-import/monday-files.ts`).
7. **`users(ids)` returning an email** for a user the token can see, and `creator` on updates and replies. Without an email a person is
   reported as unmatched, never guessed from a name.
8. **Formula and mirror `display_value`.** Historic documentation says formula values were not returned; the importer reads `display_value`
   where it exists and reports a column with no value as copied empty.

## The allowlist: the exact fields the importer reads

Anything else a real answer carries is ignored (and is what a recorder's scrubber must drop). From `monday-client.ts`:

- **boards:** `id name type items_count workspace { id name }`; per board `groups { id title color }` and
  `columns { id title type settings_str archived }`.
- **items** (and subitems, the same): `id name created_at updated_at group { id title }`, `column_values { id type text value ... }`
  (plus `display_value` on formula and mirror values, `linked_item_ids` on connect-boards and dependency values), and
  `assets { id name public_url file_extension file_size }`.
- **updates:** per item `updates { id text_body created_at creator { id name email } replies { same } assets { ... } }`.
- **users:** `id name email`. **assets:** `id public_url`. **me:** `id name`.
- Every query also asks `complexity { query before after }`, the only way the importer learns what a query cost.

An answer's `public_url` is used within the run and **never stored**; a token is never read back from any answer.

## Recording real answers, once

Not done in this ticket. When it is, it belongs in `../_recorder/` as a monday.com config: **GraphQL queries only** (never a mutation), to
`api.monday.com` only, throttled well under the complexity budget, with the allowlist above and the people scrubbed as the shared core does.
Use a workspace of **invented data**, and a token made for the purpose.
