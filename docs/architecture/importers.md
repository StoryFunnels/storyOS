# Importer designs: Airtable, Notion, Monday, Fibery

## Adding a source to the import tool (ticket #1503)

One set of routes (`/api/v1/workspaces/{ws}/imports/...`) and ONE MCP tool (`import_from_tool`) serve every source, so **a new source
needs no new route and no new tool**. It registers an `ImportSource` (`apps/api/src/imports/import-source.ts`) and nothing else.

What exists, so a new source builds on it rather than around it:

| Layer | Where | What it is |
|---|---|---|
| Framework | `migration-framework/` (ADR-0013) | `SourceAdapter` (read schema, records, relations), the field-type mapping, the dry-run shape, `ChunkedApplyService`, external-id upsert. A source's *importer* is built on this. |
| Shell | `imports/` | `ImportSource`: the contract that makes an importer drivable from a person's AI: is it connected, what can be imported, a preview, a start, progress, a report. Plus the routes and the rules below. |
| Linear | `integrations/linear-import-source.ts` | The first `ImportSource`, a thin wrapper over `LinearService` (`dryRun`, `startSync`, `getConfig`): admin only, imports the teams its settings choose (`selection: 'all_configured'`). |

Also on the shell: **Airtable** (ticket #548, `airtable-import/`, designed in the Airtable section below), **ClickUp** (ticket #1504, `clickup-import/`, designed in the ClickUp section below) and **monday.com** (ticket #1506, `monday-import/`, designed in the Monday.com section below).

Not yet on the shell (follow-ups): **CSV** (it is a file upload, which an AI cannot attach; it keeps its own route), **Trello** (ticket #1490),
Notion, Asana.

### The interface

```ts
interface ImportSource {
  key: string;            // 'airtable': lowercase, stable, used in routes and preview ids
  label: string;
  minRole: 'member' | 'admin';   // the role the SCREEN needs; the shell refuses a lower one with the screen's own message
  connectPath: string;    // page under /w/<ws>/settings/integrations/ where a person connects it
  selection: 'items' | 'all_configured';
  canInvite?: boolean;    // default false: the source cannot invite anybody
  isConnected(ctx): Promise<boolean>;                         // does a stored credential exist; never return it
  list(ctx): Promise<ImportListItem[]>;                       // bases, boards, lists: { id, name, kind, counts? }
  preview(ctx, { items, options }): Promise<ImportPreviewResult>;  // total, counts, mapping, will_not_come_across, people?; WRITES NOTHING
  recheck?(ctx, { items, options }): Promise<{ total: number | null }>; // what the source holds now (optional)
  start(ctx, { items, options, invitePeople, previewTotal }): Promise<{ run_id, started_at }>; // returns at once; the work goes on
  status(ctx, runId): Promise<{ state: 'running'|'done'|'failed'|'unknown', progress?, error? }>;
  report(ctx, runId): Promise<{ state, counts, did_not_come_across: [{what, why}], problems }>;
}
```

Register it once: inject `ImportSourceRegistry` (export of `ImportsModule`) and call `register(this)` in `onModuleInit`, as
`LinearImportSource` does. A source for Airtable or Trello implements `preview` over its `SourceAdapter` and X
(`DryRunBuilder`), and `start` over `ChunkedApplyService`; `status` and `report` read where the run stored its progress and outcome.

### What the shell does for every source (so an adapter cannot forget it)

- **Same permission as the screen.** `minRole` is checked before the adapter is touched; a lower role gets `Requires admin role`, the
  message the screen's own route gives. A role that may not use a source is not even told whether it is connected.
- **Nothing is written without a preview.** `preview` returns a `preview_id`: a signed token (no table, no migration) that names the
  workspace, the person, the source, the selection and the total shown, and expires in 30 minutes. `start` takes only that id, refuses
  one that is missing, forged, expired, another person's, another workspace's or for another source, and (if the source offers
  `recheck`) refuses when the source now holds more than the preview showed (growth beyond max(10, 10%); fewer is fine). A signed id is
  not single-use: a second start inside its life is allowed, so `start` must be idempotent by the source's own ids and take the
  workspace's run lock (a second concurrent start is a 409), as Linear's does.
- **No credential in or out.** A request carrying a credential-shaped field name or value is refused (400, or 422 for a field the body does not declare; never echoed); everything an
  adapter returns is scrubbed of credential-shaped fields and values. A source is connected by a person on its own settings page; when it
  is not, the answer is the sentence and the link to that page, nothing else.
- **Nobody is invited unless asked, by name.** The adapter is handed `invitePeople: []` unless the caller listed people, each one a name
  the preview's `people` returned, and only if `canInvite` is true. Anything else is a 422 and nothing starts.
- **An agent run cannot use it.** `list`, `preview` and `start` are `@NoRunCredential()` (they read the person's tool with the stored key
  or write records in bulk); sources, status and report read StoryOS's own state only.

### The MCP tool

`import_from_tool` takes `workspace`, `action` (`sources | list | preview | start | status | report`) and, by action, `source`, `items`,
`options` (plain scalar values), `preview_id`, `run_id`, `invite_people`. Its listed description is one short lead; the long help is the
get_started section `TOOL NOTES import_from_tool` (ticket #1262's description budget). No argument can carry a key.

## Per-source designs: Airtable, Notion, Monday, Fibery

Migration designs for importing **into** StoryOS from four competitors (#169–#172).
All four share the pipeline in [ADR-0013](../decisions/ADR-0013-migration-framework.md);
this doc is the per-source detail. Endpoint/format details reflect early-2026
knowledge — items marked **⚠ verify** need a live probe before the importer ships.

## Common shape

Every importer is *source API → IR → framework apply*. It contributes only: an
auth + fetch client (schema then data), a `sourceType → StoryOS field type`
mapping table, and a container→space heuristic. Idempotency is by the source's
stable id (ADR-0013's `source_id`). Attachments with expiring URLs are downloaded
and rehosted by the framework.

## Airtable

- **API:** REST `api.airtable.com/v0`. Auth: **Personal Access Token** (legacy
  keys removed 2024) or OAuth2; scopes `schema.bases:read`, `data.records:read`.
  Schema: `GET /meta/bases` → `GET /meta/bases/{baseId}/tables`. Data:
  `GET /{baseId}/{tableId}` (`pageSize`≤100, `offset` cursor). **Rate limit 5 req/s
  per base** (429 → 30s lockout) — the binding constraint.
- **Map:** base → space; table → database. text/number/currency/percent/duration,
  singleSelect→select, multipleSelects→multi-select, date, checkbox,
  single/multipleCollaborators→user, multipleRecordLinks→relation,
  lookup/rollup/count→lookup/rollup, formula→formula. No clean map: barcode,
  button, aiText → text; autoNumber/createdTime → system/read-only.
- **Relations:** `multipleRecordLinks` auto-maintains a reverse field → collapse
  the two field ids into one paired relation; `prefersSingleRecordLink` sets
  cardinality. Cross-base links rare/unsupported — flag.
- **Gotchas:** **attachment URLs expire ~2h ⚠** (download during apply);
  formula/rollup/lookup are read-only computed values (import static v1). Stable
  `app/tbl/fld/rec…` ids → excellent idempotency keys.

### What ticket #548 built (the Airtable importer)

`apps/api/src/airtable-import/`. An `ImportSource` (`airtable`, admin only, `selection: 'items'` where an item is a base id, nobody invitable)
on the shared routes and the one MCP tool. **No migration**: run state lives in `workspaces.settings.airtable_imports` like the Linear importer's.

**The credential.** A personal access token, entered ONLY on the StoryOS connection page (provider `airtable`, tier `api_key`, Tier A). It is
read from the sealed connection by `airtable-token.ts` and held only by `airtable-client.ts`, which builds every URL on `api.airtable.com`
(ids are shape-checked, a redirect is never followed) and puts none of an answer into an error. The attachment host gets NO credential:
`airtable-files.ts`' `headersFor` has no authorization branch at all, and `allowFirst` admits only https on `dl.airtable.com` and
`*.airtableusercontent.com`.

**The run.** Per base: ONE schema call, then one call per 100 records, a table at a time (pageSize 100, the cursor Airtable gives). Every call is
counted, a 429 included, because Airtable's free plan allows 1,000 calls a month. A 429 waits 30 seconds and asks again (up to six times);
requests to one base are at least 250 ms apart (4 a second, under the 5). `max_api_calls` (default 500) stops the run BEFORE the call that would
pass it; starting again carries on from the checkpoint, and the spent calls add up. A clean import of a base with N records costs
`2 + ceil(rows per table / 100)` summed per table calls; the preview that counts rows costs the same again (`count_rows: false` previews the schema
alone, one call a base).

**Safe to run again.** Every table gets a hidden unique text field "Airtable ID" holding the `rec...` id; a record is an upsert on it
(`ExternalIdUpsertService`), so a second run updates and never duplicates. What was made (space, databases, fields, option ids, relations) is
remembered by Airtable id in the run state, so a second run finds it. A person deleting a made database, field or relation between runs gets it
put back, and the report says so. A run is chunked and checkpointed after every page; a run whose process died (no failure written, the lock's
heartbeat gone stale) is taken over by the next start for the same bases and finished. The lock is per workspace and a second start while
the heartbeat is fresh is a 409. The resumed run ends where a clean one ends (compared record for record and link for link in the tests).

**Where it landed (ticket #1533).** Each base becomes its own space, and the report's `detail.spaces` names them: `[{ id, name }]`, one per base
that has made its space, in the run's base order (a partial run lists the spaces made so far). The ids come from the run state's `bases[...].space_id`,
and the list goes through `SpacesService.list`, the sidebar's own door (`visibleSpaceIds`, another member's personal space excluded, deleted spaces
excluded), never `assertSpace`: a space the caller's sidebar would not show is not named, and a space deleted since the import is left out rather than
an error. The name is the space's current name. It is additive: `detail` gains a last key and nothing else in the report moves
(`test/fixtures/airtable/report-before-ticket-1533.json` is the report as it was before, compared byte for byte). A second source that makes
spaces should do the same through this path, not through its own check.

**How each type maps** (the table is data in `airtable-mapping.ts`, so a recorded real answer needs no code change):

| Airtable | StoryOS | Note |
|---|---|---|
| singleLineText, phoneNumber | text | |
| multilineText | text (multiline) | |
| richText | rich_text | markdown to blocks |
| email, url | email, url | a bare domain gets `https://` |
| number, rating | number | precision kept |
| currency | number, currency format | when the symbol is a known code, else plain with a reported loss |
| percent | number, percent | Airtable stores 0.12 for 12%; StoryOS stores 12 |
| duration | number (seconds) | |
| checkbox | checkbox | absent is false |
| date, dateTime | date (with time for dateTime) | |
| singleSelect, multipleSelects | select, multi_select | options made with their OWN ids; values are NAMES in Airtable's records and resolve by name; the colour is kept when the palette has an equivalent (hue; yellow becomes gold) |
| single/multipleCollaborators | user | matched to an EXISTING member by email; anyone else is reported and left empty; **nobody is ever invited** |
| multipleAttachments | attachment | FETCHED (signed URLs expire in about two hours), never linked; a file that is too large or of a type StoryOS does not accept is reported |
| multipleRecordLinks | relation | both Airtable directions collapse into ONE relation; `prefersSingleRecordLink` on exactly one side makes it one-to-many with that side the "many"; both or neither is many-to-many; a link with no reverse field gets one made; a link into ANOTHER base is dropped and reported. **A relation is never offered as a plain column destination** (ticket #477) |
| formula, lookup, rollup, count | the result type, as a plain value | copied once, does NOT recalculate; reported per field. A real formula needs a hand-built StoryOS formula |
| autoNumber, createdTime, lastModifiedTime | the result type, as a plain value | copied once, reported; the record's own created-at is stamped from Airtable's `createdTime` |
| barcode | text (the code) | the symbology is lost, reported |
| aiText | text (the generated text) | the prompt is lost, reported; a cell still generating or failed is empty |
| button, createdBy, lastModifiedBy | not imported | reported per field |
| anything unknown | not imported | reported per field |

Views, filters, sorts, grouping, interfaces, automations, extensions, comments, record history and permissions are not imported, and the preview
says so every time.

**What the tests prove, and what they cannot.** The suite drives the real routes and the real MCP tool against a FAKE Airtable
(`apps/api/test/helpers/airtable-fake.ts`) served from hand-written fixtures (`apps/api/test/fixtures/airtable/pinewood/`), written from
Airtable's published Web API documentation. They are not recordings: nothing in them proves the live API answers with those shapes. The fixtures
README says how to record real answers once, read-only, with the token from an environment variable only.

## ClickUp

### What ticket #1504 built (the ClickUp importer)

`apps/api/src/clickup-import/`. An `ImportSource` (`clickup`, admin only, `selection: 'items'`, nobody invitable) on the shared routes and the
one MCP tool: **no new route, no new MCP tool, no migration**. Run state lives in `workspaces.settings.clickup_imports`, like the Airtable
importer's. The contract the screen is built against is the generic one (`/imports/sources`, `/imports/sources/clickup/items`, `/imports/previews`,
`/imports`, `/imports/runs/clickup/{run}`, `.../report`); the only ClickUp-specific facts are the item ids and the options below.

**Sign-in.** A personal API token (`pk_...`), entered ONLY on the StoryOS connection page (provider `clickup`, tier `api_key`, Tier A: it works
on every deployment and there is nothing for an operator to configure). ClickUp wants it bare in `Authorization`, with no `Bearer`. It is read from
the sealed connection by `clickup-token.ts` and held only by `clickup-client.ts`, which builds every URL on `api.clickup.com` (ids are
shape-checked, a redirect is never followed) and puts nothing ClickUp answered into an error. The attachment host gets NO credential:
`clickup-files.ts`' `headersFor` has no authorization branch at all, and `allowFirst` admits only https on ClickUp's attachment hosts. A
`pk_<digits>_<32 characters>` value is now one of the credential shapes the shared guard refuses in any request body and scrubs from any answer.

**What can be chosen.** `items` are `space:<id>`, `folder:<id>` or `list:<id>` (from the list action, which walks Workspaces > Spaces > Folders >
Lists with ClickUp's own task counts). A space or folder stands for every list under it. At most 100 lists in one import. Options:
`comments` (default true; false skips the one-call-per-task comment reads) and `max_api_calls` (default 5,000).

**The hierarchy.** A ClickUp space becomes a StoryOS space; a folder becomes a sidebar folder in that space; a list becomes a database (a list
in no folder sits at the top of its space). A task is a record; a subtask is a record too, linked to its parent.

**The run, and what it costs.** Per list: one call for its custom fields, one call per 100 tasks (`include_closed`, `subtasks`, markdown
descriptions; read to ClickUp's own `last_page`), and, unless `comments` is off, one call per task for its comments (more when a task has over
25). Plus the hierarchy: 3 calls for a space, 1 for a folder or a list. The preview costs the hierarchy and one call per list for its fields,
**and reads no task**: its task counts are ClickUp's own `task_count` of each list. The shell's start-time check (is the source bigger than the
preview showed?) spends 2 calls a space and 1 a folder or list, and is not counted in the run's own total. The fake Pinewood workspace (4 lists,
160 tasks, one task with 30 comments) costs 10 calls to preview, 4 for the start check and 176 to import. ClickUp allows 100 calls a minute per
token: requests are at least 650 ms apart, and a 429 waits until the `X-RateLimit-Reset` the answer names (1 to 120 seconds; 60 when it names
none) and asks again, up to six times. Every call is counted, a refused one included; `max_api_calls` stops the run BEFORE the call that would
pass it, and starting again carries on from the checkpoint.

**The count check.** After a list is read to its last page, the number of tasks read is compared with the `task_count` ClickUp gave for the
list, and a difference is a line in the report's problems ("ClickUp says it holds N tasks and the import read M"). Archived tasks are not read
and are a known cause of a difference.

**Safe to run again.** Every list's database gets a hidden unique text field "ClickUp ID" holding the task id; a task is an upsert on it, so a
second run updates and never duplicates (and a field cleared in ClickUp is cleared here). What was made (spaces, folders, databases, fields,
option ids, relations) is remembered by ClickUp id in the run state, so a second run finds it, and a made thing a person deleted is put back, with a
line in the report. The description is written only into a record that has none, so an edit made in StoryOS is never overwritten. A run is
checkpointed after every page; a run whose process died is taken over by the next start for the same items and finished, and ends where a clean
run ends (compared record for record and link for link in the tests).

**Where it landed (ticket #1558).** The report's `detail.spaces` names the StoryOS spaces the run's lists were written into: `[{ id, name }]`, once
each, in the run's list order (a partial run lists the spaces reached so far). The ids come from the run state's `lists[...].space_id` for the run's
`list_ids` (a list is only reused while that equals its space map's `space_id`), and the list goes through `SpacesService.list`, the sidebar's own
door, exactly as for Airtable (ticket #1533, above): a space the caller's sidebar would not show is not named, a space deleted since is left out, and
`[]` when none remain. It is additive: `detail` gains a last key and nothing else in the report moves.

**How each type maps** (the tables are data in `clickup-mapping.ts`, so a recorded real answer needs no code change):

| ClickUp | StoryOS | Note |
|---|---|---|
| Space | space | |
| Folder | folder in that space | |
| List | database | named after the list |
| Task, subtask | record | the name is the title; an empty name becomes "Untitled" |
| Status | workflow field "Status" | the list's OWN statuses, in ClickUp's order; ClickUp's status TYPE decides the meaning (open = not started, custom = in progress, done and closed = finished), never the name. A status a task has that the list never declared is added when it is met |
| Priority | select | Urgent, High, Normal, Low |
| Assignees | user (several) | matched to an EXISTING member by email; anyone else is reported and left empty. **Nobody is ever invited** |
| Tags | multi-select | options made as they are met; the colour hue is kept |
| Start date, due date | date | the DAY only (UTC): a time of day is dropped and counted in the report |
| Date closed | date with time | |
| Time estimate, time tracked | number (hours) | the total only, not the time entries |
| Points, ClickUp link | number, url | |
| Description | the record's description | markdown to blocks; written only when the record has none |
| Checklists | checkbox items under a heading in the description | nested items kept |
| Comments | comments on the record | the original author when they are a member (else named in a header), the original date, no notification, a closing link "Original comment in ClickUp" that is also the idempotency key |
| Attachments, "files" custom fields | attachment | FETCHED while the address is fresh, never linked; a file that is too large, of a type StoryOS does not accept, or whose address has gone is reported |
| Subtasks | one-to-many relation "Parent task" / "Subtasks" in the same database | made only for a list that has subtasks; a parent that is not in the import is counted and left out |
| Task links | many-to-many relation "Linked tasks" | between two lists when the link crosses lists |
| Dependencies | many-to-many relation "Blocked by" / "Blocking" | only the task's own "depends on" side is read, so the echo is not a second link |
| "Relationship" and "tasks" custom fields | many-to-many relation named after the field | into a list that is not part of the import: dropped and reported. **A relation is never offered as a plain column destination** (ticket #477) |
| short text, long text, phone, email, url, checkbox | text, text (multiline), text, email, url, checkbox | |
| number, currency | number, number shown as money | the currency code and precision are kept when ClickUp gives them |
| dropdown, labels | select, multi-select | options made with their OWN ids; ClickUp's answer is the option's position or id, resolved to the NAME, then to StoryOS's id |
| date | date | the day only |
| rating (emoji) | number | the emoji and the scale are lost, reported |
| users | user (several) | as Assignees |
| location | text (the address) | the map position is lost, reported |
| formula, rollup, progress | the value as a plain copy | **does not recalculate**; reported per field |
| button, voting, custom task type, any type nobody listed | not imported | reported per field |

Not imported, and said in every preview and report: Docs, whiteboards, views, automations, goals, dashboards, chat and forms, individual time
entries, watchers, the creator and the history, archived tasks and lists, task types, custom task ids, templates, permissions, and comment
reactions, attachments and threaded replies.

**What the tests prove, and what they cannot.** The suite drives the real routes and the real MCP tool against a FAKE ClickUp
(`apps/api/test/helpers/clickup-fake.ts`) served from hand-written fixtures (`apps/api/test/fixtures/clickup/pinewood/`), written from ClickUp's
published API documentation. They are not recordings: no real token was ever used, so **nothing proves the live API answers with those shapes**.
Places where a real answer most likely differs and the importer should be re-checked first: the exact value shape of each custom field type
(dropdown as position or id, labels, location, progress), whether the list of tasks nests subtasks as separate entries when asked for them, the
`task_count` ClickUp gives for a list (it may omit it), how date-only versus date-and-time is flagged, and the hosts attachments are served from.
The fixtures README says how to record real answers once, read-only, with the token from an environment variable only.

## Notion

- **API:** REST `api.notion.com/v1`; Bearer (internal or OAuth2 integration) +
  `Notion-Version` header. **⚠ Version split:** `2025-09-03` splits a database into
  database + one-or-more **data_source(s)**; query moved to
  `POST /data_sources/{id}/query`. Pin a version. Discover via `POST /search`
  (object=database); page bodies via `GET /blocks/{id}/children` (recursive).
  **Rate ~3 req/s** (429 + `Retry-After`). No webhooks in the core API — incremental
  by `last_edited_time`.
- **Map:** no true space (group by parent/teamspace, or one space). title/rich_text→text,
  number, select, multi_select, **status→workflow-state (ADR-0011)**, date,
  people→user, checkbox, url/email/phone→text, formula, relation, rollup,
  created/last_edited→system. No clean map: files→files, unique_id, verification,
  button→skip.
- **Relations:** `dual_property` (synced, exposes `synced_property_id`) → collapse
  to one paired relation; `single_property` → one-way. Inherently many-to-many
  (no native cardinality cap) — default to-many.
- **Gotchas:** **page content is blocks, not a field** — flatten to markdown into a
  body field (toggles/tables/columns/synced/child-pages are lossy). **Notion-hosted
  file URLs expire ~1h ⚠**; external files permanent. UUIDs stable → good keys.

## Monday.com

**On the shell since ticket #1506** (`apps/api/src/monday-import/`; provider `monday`, tier `api_key`). What follows was checked
against monday.com's developer documentation on 2026-12-24, and says where it could not be. **It was NOT run against a real
monday.com account: the importer is tested against a fake generated from the public documentation
(`apps/api/test/helpers/monday-fake.ts`), so every shape marked "unverified" below is a documented-but-unproven assumption.**
`apps/api/test/fixtures/monday/README.md` lists the answers most likely to differ, and the exact fields the importer reads.

### The API (verified against the docs)

- **GraphQL only**, `POST https://api.monday.com/v2`. The personal API token goes bare in the `Authorization` header (no `Bearer`).
  The **`API-Version` header is required**; the importer pins `2026-10` (current at the time; `2026-07` is in maintenance, `2027-01` a
  release candidate). The token is sent to `api.monday.com` and nowhere else.
- **Errors come as HTTP 200 with an `errors` array**, not as an HTTP status. The importer reads both.
- **Limits.** Complexity: **5,000,000 points for one query**, and **10,000,000 points a minute per personal token** (1,000,000 on free,
  trial and non-profit accounts), a sliding window that resets 60 seconds after its first call. Daily calls by plan: **Free 200,
  Standard/Basic 1,000, Pro/Trial 10,000, Enterprise 25,000**, resetting at midnight UTC. A query can ask what it costs
  (`complexity { query before after }`), which is how the importer paces itself and how the preview estimates.
- **Error codes the importer acts on:** `COMPLEXITY_BUDGET_EXHAUSTED` (also HTTP 429) and the concurrency and per-minute messages
  (wait, then ask again), `REQUEST_MAX_COMPLEXITY_EXCEEDED` (called `maxComplexityExceeded` up to API version 2025-07: a smaller page),
  `DAILY_LIMIT_EXCEEDED` (stop, say when it resets), `IP_RATE_LIMIT_EXCEEDED` (wait), `UserUnauthorizedException`,
  `ResourceNotFoundException`. **Unverified:** where the retry delay (`retry_in_seconds`) sits in the answer. The client looks in the
  error's `extensions`, on the error and at the body's top level, honours a `Retry-After` header, and otherwise waits 60 seconds.
- **Paging.** Items: `items_page(limit, cursor)` under `boards`, then `next_items_page(cursor, limit)`. Updates are page-numbered
  (`limit` up to 100, `page` from 1) with `replies` nested. Subitems are nested under their item. **Unverified:** how long a cursor
  lives (the importer restarts a board from its first page when monday.com says a cursor is no longer good, twice at most; writes are
  idempotent, so nothing is written twice), and whether a board's item count (`items_count`) is reliable: it is checked, and a
  difference is reported, never hidden.
- **Files.** An asset's `public_url` is **valid for one hour**. The importer fetches each file in the same run it reads the address,
  never stores an address, and asks monday.com for a fresh one once when a file's address was refused. The file host never receives
  the token. **Unverified:** the file host names; the importer allows only `https` on port 443 to a short list of monday.com and
  its storage hosts, and reports any other address as not copied rather than requesting it.

### The mapping (what the importer does)

- workspace → **space** (the main workspace, which monday.com lists as no workspace, becomes "Main workspace"); board → **database**;
  a hidden unique **"monday ID"** field on every database makes a second run update, never duplicate.
- **Groups** have no equivalent: a **select "Group"** field carries each item's group (collapsed state and order are reported as not carried).
- Columns: text, long text, numbers, checkbox, link, email, phone, rating → their own field types. The **first status column becomes the
  workflow field** (a label with monday.com's "done" colour is finished, every other label in progress); other status columns become
  selects. Dropdown and tags → multi-select (one-choice dropdown → select). Date → date (a time of day is cut and counted). Timeline →
  **two date fields** (start, end). People → user, **by email, to an existing member; nobody is invited**. Formula and mirror →
  plain text copied once from `display_value`, flagged in the report as not recalculating. Files → attachments, **copied, not linked**.
- **Subitems** → a second database per board ("<board> subitems") linked by a one-to-many relation. **Connect-boards** columns →
  relations (two columns that point at each other become ONE paired relation; a column into a board that is not part of the import is
  reported and left out). **Dependency** → a relation to the same board.
- **Updates** → comments with author and date; a reply is its own comment; files on an update go in a "Files from updates" field.
- **No description is written**, so a re-run cannot overwrite one a person wrote in StoryOS.
- **Not imported, and said so in every preview and report (a standing list):** automations, dashboards and widgets, docs (WorkDocs) and
  doc columns, forms, views and their filters, board and workspace permissions, the activity log, creation-log, last-updated,
  auto-number, progress, button, vote, integration and team columns, archived and deleted things, subitems below the first level,
  teams and people who are not members, and any column type the importer does not know (named, with its type).

### Running it

Run state lives in `workspaces.settings.monday_imports` (one key, merged atomically; admin only). A run takes a lock with a heartbeat
(stale after 5 minutes), checkpoints after every page of items, and a 60-second timer resumes a run whose process died. The preview
shows the API calls and query complexity the import needs, measured by reading ten items of the biggest board, against the daily limits
by plan; `max_api_calls` stops a run before it passes a number and it carries on when started again.

## Fibery

- **API:** token (Bearer). Command API `POST /api/commands` (`fibery.schema/query`
  for schema; `fibery.entity/query` DSL for data, `q/limit`+`q/offset` paging) **or**
  a per-workspace GraphQL API. Rich-text bodies + files are separate
  **documents/files referenced by secret id** (extra fetch per field). **Rate
  limits undocumented ⚠** — conservative backoff.
- **Map (closest cousin, highest fidelity):** Fibery space → StoryOS space; type
  (`Space/Type`) → database. text/int/decimal/date/date-time/bool, single-enum→select,
  multi→multi-select, **workflow state → workflow-state (near-direct, ADR-0011)**,
  Document(rich text)→body/text, files→files, user→user, relations→relation,
  formula→formula, lookups→lookup; rank/created/public-id→system.
- **Relations:** first-class with **explicit cardinality** and a named reverse field
  → maps almost 1:1 to StoryOS paired relations; read cardinality from schema,
  collapse both sides. Cross-database + self-relations supported.
- **Gotchas:** rich-text indirected through document secrets (convert Fibery
  markdown); files indirected. `fibery/id` + public-id → stable keys. **Build this
  importer first** as the framework's reference implementation.
