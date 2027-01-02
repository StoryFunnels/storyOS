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

Also on the shell: **Airtable** (ticket #548, `airtable-import/`, designed in the Airtable section below) **ClickUp** (ticket #1504, `clickup-import/`, designed in the ClickUp section below) **monday.com** (ticket #1506, `monday-import/`, designed in the Monday.com section below), **Notion** (ticket #258, `notion-import/`, designed in the Notion section below), **Asana** (ticket #1505, `asana-import/`, designed in the Asana section below) and **Trello** (ticket #1490, `trello-import/`, designed in the Trello section below).

Not yet on the shell (follow-ups): **CSV** (it is a file upload, which an AI cannot attach; it keeps its own route).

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

### How a report names things, and what a log may hold (ticket #1564)

Five sources (ClickUp, Asana, Trello, Notion, monday.com) share one helper, `apps/api/src/imports/report-label.ts`. The rules, so the next
source needs no new decision:

- **An item is named by its title; its id appears only when the source sent no title** (or only spaces). "The row \"Quarterly plan\" of \"Tasks\"
  was not imported completely" can be found in the source's own screen; "A row of \"Tasks\" (row-7)" cannot. With no title the line reads "The
  row with id row-7 of \"Tasks\" ...". Notion sends `Untitled` for an empty title in the UI, but the importer treats an empty title as empty
  (`NtPage.untitled`) so that case falls back to the id too. `kept_your_edit` entries use the same rule (`page` / `card` hold the title, or the id).
- **A title is one plain line, cut at 80 characters** (`REPORT_TITLE_MAX`, the ellipsis counted in, never splitting a character). Control
  characters, zero-width characters and bidirectional overrides are removed and runs of whitespace (line breaks too) become one space. A whole
  problem line is bounded as well (`REPORT_LINE_MAX`, 400), whatever the names in it were.
- **Markup is data, so it is left as typed.** The API never HTML-escapes a title and never strips `<b>x</b>`, a `<script>` tag or a
  markdown link whose address starts with `javascript:`: a person must be able to find the item whose title really reads like that. The report is JSON text; **whoever shows it must
  show it as plain text** (a React text node, `{line}`), never through `innerHTML`, `dangerouslySetInnerHTML` or a markdown renderer. The importer
  screens do (`{p}` and `{l.what}`).
- **Who may see the titles has not changed.** They are in the report, which is read through the routes the shell already guards (and the report's
  `detail.spaces` through the sidebar's own door); no log carries them.
- **Titles do not reach the server log.** A log line is read by more people than a report and under none of its access rule, and an error's
  message can quote a title (or a value the database refused). So an importer logs a failed run through `errorForLog(error)`: the error's class,
  its code, and its stack frames; **never its message**. The person-facing message stays in the report (`safeMessage`, 200 characters). The
  importers' own tests capture every Logger level and the console while items with distinctive titles fail, and assert none appears.
- **Every source's report lists the spaces it made** as `detail.spaces: [{ id, name }]`, once each, in the run's order, through
  `SpacesService.list` (ticket #1558's shape; Airtable's is ticket #1533). A resumed or repeated run lists a space once.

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

## Asana

### What ticket #1505 built (the Asana importer)

`apps/api/src/asana-import/`. An `ImportSource` (`asana`, admin only, `selection: 'items'`, nobody invitable) on the shared routes and the one MCP
tool: **no new route, no new MCP tool, no migration**. Run state lives in `workspaces.settings.asana_imports`, like the ClickUp importer's. It is a
fork of the ClickUp importer's shape (client, run store, plan, mapping, service, source); the contract the screen is built against is the generic
one (`/imports/sources`, `/imports/sources/asana/items`, `/imports/previews`, `/imports`, `/imports/runs/asana/{run}`, `.../report`).

**Checked against Asana's current documentation on 24 Dec 2026** (developers.asana.com: rate limits, pagination, attachments, custom fields,
personal access tokens). What the documentation settles, what it does not, and what the importer therefore assumes is listed in
`apps/api/test/fixtures/asana/README.md`. **Nothing here has been run against a real Asana workspace**: the ticket's "tested against a real sample
workspace" line is open (the recorder is ticket #1557).

**Sign-in.** A personal access token, entered ONLY on the StoryOS connection page (provider `asana`, tier `api_key`, Tier A: it works on every
deployment and there is nothing for an operator to configure), sent as `Authorization: Bearer`. It is read from the sealed connection by
`asana-token.ts` and held only by `asana-client.ts`, which builds every URL on `app.asana.com/api/1.0` (ids are shape-checked, a redirect is never
followed) and puts nothing Asana answered into an error. The file host gets NO credential: `asana-files.ts`' `headersFor` has no authorization branch,
and `allowFirst` admits only https, no user or password in the address, and Asana's file hosts. **No token-shape pattern was added to the shared
credential guard**: Asana documents the token as opaque and tells clients not to validate it, and a made-up pattern would either miss real tokens or
refuse ordinary text. A token is still refused by its field NAME (`api_key`, `token`, `authorization`...) and as a `Bearer ...` value.

**What can be chosen.** `items` are `workspace:<gid>`, `team:<gid>` or `project:<gid>` (from the list action). A workspace or team stands for every
active (not archived) project under it. At most 100 projects in one import. Options: `comments` (default true), `files` (default true; each costs
one call per task, so switch them off to import fast) and `max_api_calls` (default 5,000).

**The hierarchy, and a task in several projects.** An Asana workspace or organization becomes a StoryOS space, a team a sidebar folder in it, and a
**project a database**. Each space also gets one database "Asana projects" with one record per project (notes, owner, team, dates). A task is a
record; a subtask is a record in the same database linked to its parent. **A task that is in several of the projects you chose is ONE record**: it is
written into the project it was FIRST imported into (so a later run that adds a project with a lower id never moves it or copies it; it only gains the link; on a first import that is the project with the lowest id of those chosen), and a many-to-many "Projects" relation links it to the record
of EVERY project it is in. Only its section in the project it lives in drives its Status; its sections in the others are kept as text in "Sections in other projects" and COUNTED in the report (`detail.sections_not_used_as_status {count, examples[{task, project, section}]}`, plus a line in the did-not-come-across list). A task that lives in a project a later run does not include is left alone (one line in the problems). This is a decision, not the only
possible mapping (the alternative is one copy per project, which would duplicate the task); it is stated in every preview.

**The run, and what it costs.** Per project: three calls to plan it (the project with its custom field settings, its sections, its task count), one call
per 100 top-level tasks, one call per task with subtasks, and, per task or subtask, one call for its comments and one for its files (each switched
off by its option). The preview costs the three calls per project and **reads no task**; its estimate counts a task in several projects once per
project and cannot know how many tasks have subtasks. The shell's start-time check spends one call a project. The fake workspace (3 projects, 6 tasks and
3 subtasks) costs 9 calls to preview, 3 for the start check and 32 to import. Asana allows 150 calls a minute on a free domain and 1,500 on a paid one,
per token, and counts a refused call: requests are at least 450 ms apart, a 429 waits exactly the `Retry-After` seconds Asana names (1 to 120; 60 when
none) and asks again, up to six times, every call is counted, and `max_api_calls` stops the run BEFORE the call that would pass it. Lists are read
`limit=100` at a time by the `next_page.offset` Asana returns, to the page that says there is none; every request names its `opt_fields`, because Asana
returns only `gid` and `name` otherwise. A run is checkpointed after every page of tasks, with that page's offset; if Asana no longer accepts the offset
of a stopped run (they expire) that project's tasks are read again from the top (the writes are updates), once.

**The count check.** After a project is read to its last page, the number of top-level tasks listed is compared with the `num_tasks` Asana gave. Asana
does not say whether that number includes subtasks, so either reading is accepted; a number that fits neither is a line in the report's problems.

**Files.** An attachment's `download_url` "may only be valid for two minutes", so the importer asks for a task's attachments and fetches each Asana-hosted
file in the same breath, with no credential, and never keeps an address (not in the run state, the report or a log). A file kept at another service
(Drive, Dropbox, OneDrive, Box, Vimeo, a link) is listed in the report, not fetched. Stored files are opened from StoryOS after access to Asana is gone.

**Safe to run again.** Every project database gets a hidden unique text field "Asana ID" holding the task gid; a task is an upsert on it, so a second run
updates and never duplicates (and a value removed in Asana is cleared here). What was made is remembered by Asana id in the run state; a made thing a
person deleted is put back, with a line in the report. The description is written only into a record that has none. A run whose process died is taken over
by the next start for the same items and finished (compared record for record and link for link in the tests). A subtask that Asana also lists directly in
a project is written once, through its parent.

**Where it landed (ticket #1564).** The report's `detail.spaces` names the StoryOS spaces the run's projects were written into: `[{ id, name }]`, once
each (one per Asana workspace chosen), in the run's project order, in the same shape as ClickUp's (ticket #1558, above). The ids come from the run
state's `lists[...].space_id` for the run's `list_ids`, so a repeated, resumed or partial run lists a space once; the list goes through
`SpacesService.list`, the sidebar's own door. Additive: `detail` gains a last key. Problem lines name a task by its title (the report conventions
above); its gid is used only for a task with no title.

**How each type maps** (the tables are data in `asana-mapping.ts`, so a recorded real answer needs no code change):

| Asana | StoryOS | Note |
|---|---|---|
| Workspace / organization | space | |
| Team | folder in that space | |
| Project | database, and a record in "Asana projects" | |
| Section | option of the workflow field "Status" | in Asana's order, each "in progress": Asana gives a section no meaning, so nothing is guessed from its name. A task in no section has no status |
| Task, subtask | record | the name is the title; an empty name becomes "Untitled" |
| Completed, completed at | checkbox "Completed", date with time "Completed at" | |
| Assignee | user | matched to an EXISTING member by email; anyone else (or anyone whose email Asana did not share) is reported and left empty. **Nobody is ever invited** |
| Tags | multi-select | options made as they are met; the colour hue is kept |
| Start date, due date | date | the DAY only |
| Notes | the record's description | markdown to blocks; written only when the record has none |
| Comments | comments on the record | only real comments (activity stories are skipped); the original author when they are a member (else named in a header), the original date, no notification, a closing link that is also the idempotency key |
| Attachments | attachment | FETCHED while the address is fresh, never linked; reported when too large, not accepted, expired or kept elsewhere |
| Subtasks | one-to-many relation "Parent task" / "Subtasks" | |
| Dependencies | many-to-many relation "Blocked by" / "Blocking" | only the task's own "depends on" side is read; across two databases when the projects differ |
| Project membership | many-to-many relation "Projects" to "Asana projects" | every task is linked to every chosen project it is in |
| text, custom ID | text | a custom ID is copied as the text Asana shows; new tasks do not get one |
| number | number (precision and currency kept) | |
| number with a formula | number, **static copy** | does not recalculate; reported per field |
| enum, multi_enum | select, multi-select | options made with their own ids, resolved by NAME; a disabled option is not offered; colours keep their hue |
| date | date | the day only |
| people | user (several) | as Assignee |
| reference, any type nobody listed | not imported | reported per field |

A custom field is made in each project that uses it. A value on a task for a custom field its home project does not use is counted in the report.

Not imported, and said in every preview and report: portfolios, goals and OKRs, forms, rules and automations, timeline, Gantt, calendar and board
views, saved filters, milestone and approval task types, time tracking and estimates, followers, likes and the activity history, templates, project
status updates, briefs and messages, archived projects and tasks, files kept at another service, comment attachments and reactions, project colour and
icon, sharing and permissions.

**What the tests prove, and what they cannot.** The suite drives the real routes and the real MCP tool against a FAKE Asana
(`apps/api/test/helpers/asana-fake.ts`, generated in code from Asana's published API documentation; there are no fixture files). They are not recordings:
no real token was ever used, so **nothing proves the live API answers with those shapes**. The fake honours `opt_fields` (a field the importer did not ask
for is absent), offset paging, `Retry-After`, and makes a download address expire. The places where a real answer most likely differs, and the exact
endpoints and fields the importer reads, are in `apps/api/test/fixtures/asana/README.md`.

## Trello

### What ticket #1490 built (the Trello importer, API half)

`apps/api/src/trello-import/`. An `ImportSource` (`trello`, admin only, `selection: 'items'`, nobody invitable) on the shared routes and the one MCP tool:
**no new route, no new MCP tool, no migration**. Run state lives in `workspaces.settings.trello_imports`. It is a fork of the Asana importer's shape (client, run
store, plan, mapping, service, source). Items are `workspace:<24 hex>` (every open board in it) and `board:<24 hex>`, named "Workspace / Board" or "Personal / Board".
The web half (the connect form and the import screen, ticket for Iris) builds against the generic contract; the one thing it must know is that Trello connects with
**two** fields, `api_key` and `token`, where the generic connect dialog sends only `api_key`.

**Checked against Trello's published documentation on 25 Dec 2026** (developer.atlassian.com/cloud/trello). **Nothing here has been run against a real Trello
account**: the ticket's "tested against a real sample board" line is not met, and `apps/api/test/fixtures/trello/README.md` lists the exact calls, the fields
asked for and the eleven answers most likely to differ (the `before` marker on cards, the `visible` filter, whether a download accepts the header, Retry-After).

**Why the person's own API key and token, not a JSON export.** An export is a file upload, which an AI cannot attach, and holds no file bytes; the API gives the files, the comment authors and
paging, and runs from a connected AI. Trello has no personal access token, so the connection is a key and a token the person made (the key from a Power-Up, the token
from its Token link). Nobody is asked for a Trello OAuth app, and none is built.

**The credential is deleted when the run ends.** `endRun` removes the connection on `done` AND on `failed` (the call limit, repeated 429s, a refused token), and
records it in the report (`detail.connection_deleted`; the key is not named "credential", because the shell scrubs credential-shaped keys from every answer). It is
NOT deleted when the process dies (`SimulatedKill`): the resume timer needs the sealed credential to finish. The cost is a deliberate one: after a stopped run the person
connects Trello again before starting again; progress and cursors persist so nothing duplicates. The connection is sealed in the connections store like any other, and
the key and token are never written to run state, the report, a log line or an error (tests check both values, because the 32-hex key is not covered by the shared
credential guard's value rules).

**Where the credential goes.** `TrelloClient` is pinned to `api.trello.com` and sends `Authorization: OAuth oauth_consumer_key="…", oauth_token="…"`; it is never put
in an address. A file download goes to `trello.com` (header) and follows its redirect with the shared `fetchRemoteFile`, which asks the policy for the headers of EACH
hop: `trello-files.ts` gives the header to `trello.com` and `api.trello.com` only (https, port 443, no userinfo) and none to the object storage the redirect lands on or to
any other host. `allowFirst` admits only those hosts and `trello-attachments.s3.amazonaws.com`.

**Pacing.** Trello allows 300 requests per 10 seconds per key and 100 per token (`/members/` 100 per 900 s); the client keeps 150 ms between calls. A 429 waits for
`Retry-After` when it is there, otherwise 10 s (Trello's own window), up to six times in a row, then the run stops with a message that carries nothing Trello said.
`max_api_calls` (default 5,000, 5 to 200,000) stops BEFORE the call that would pass it; a file download counts as a call. Calls are counted across resumes.

**Reading a board.** The preview reads a board, its lists (archived included), labels, members, custom fields and a card INDEX (`fields=id,closed,idList,badges`, 1000 a
page, by the `before` marker): that gives the counts, the archived counts and the file and comment estimate without reading a card. The run then reads cards 200 a page
(`/cards/visible`, or `/cards/all` with `archived`), each with attachments, checklists and custom field items nested, and the board's comments
(`actions?filter=commentCard`) 1000 a page. The cursor (stage, `before`) is saved after every page, so a killed run resumes at the same page.

| Trello | StoryOS | Note |
|---|---|---|
| Workspace | space | boards with none go to a space "Trello" |
| Board | database | description trimmed to 200 characters |
| List | option of the workflow field "Status" | Trello's `pos` order, each "in progress"; archived lists only with `archived` |
| Card | record | "Trello link"; created time from the id, updated time from `dateLastActivity` |
| Label | multi-select "Labels" | colour kept as a hue; an unnamed label is named by its colour |
| Member | people "Members" | matched to an EXISTING member by email; anyone else (or with no email shown) is reported. **Nobody is invited** |
| Start / due / dueComplete | date, date with time, checkbox | |
| Checklist | task list in the description | one heading per checklist |
| Custom field | text, number, date, checkbox, select | any other type is dropped and named; its values are counted |
| Comment | comment with original author (a member) or a name line, original date | idempotent by a link key `…/c/<shortLink>#comment-<id>` |
| Uploaded file | attachment | copied (bytes), deduplicated by name |
| Link attachment | text "Link attachments" | kept as links, counted per board |

A description is written when the record has none or when it is the last text the import wrote (a hidden field "Trello body hash" holds `<source hash>:<stored hash>`); a
description a person edited is left as it is and reported (`kept_your_edit`), as in the Notion importer. Every board database has a hidden unique "Trello ID".

The standing list of what does not come across (covers, Power-Ups, votes, Butler, views, history, watchers, permissions, locations, other-service links, unknown field
types, archived things) is `NOT_IMPORTED` in `trello-mapping.ts`.

**What the tests prove.** `apps/api/test/trello-import.test.ts` drives the real routes and the real MCP tool against a FAKE Trello
(`apps/api/test/helpers/trello-fake.ts`, generated in code from the documentation). They prove the importer's behaviour on the documented shapes, not that the live
Trello answers with them.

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

### What ticket #258 built (the Notion importer, page bodies included)

`apps/api/src/notion-import/`. An `ImportSource` (`notion`, admin only, `selection: 'items'`, nobody invitable) on the shared routes and the one MCP
tool: **no new route, no new MCP tool, no migration**. Run state lives in `workspaces.settings.notion_imports`, built like the Airtable importer's
(a lock with a heartbeat, a 60-second resume timer, the last ten runs). The screen is built against the generic contract; the Notion-specific facts are
the item ids and the options below.

**Sign-in: an internal integration token, not OAuth.** The ticket asked for OAuth; this ships the integration token (provider `notion`, tier `api_key`,
Tier A: nothing for an operator to configure, it works the same on hosted and self-managed). Notion's OAuth needs a registered public integration with
its own review, which is an operator/vendor step the ticket did not scope; it is a follow-up and does not change the importer, only where the token
comes from. The token is entered ONLY on the StoryOS connection page, read from the sealed connection by `notion-token.ts` and held only by
`notion-client.ts`, which builds every URL on `api.notion.com` (ids are shape-checked, a redirect is never followed) and puts nothing Notion answered into
an error. The file host gets NO credential (`notion-files.ts`: https only, Notion's file hosts only, no authorization branch at all). `secret_...` and
`ntn_...` values are credential shapes the shared guard refuses in any request body and scrubs from any answer.
The pinned API version is `2022-06-28`; Notion's newer split of a database into data sources is NOT covered (see "What is not verified").

**What can be chosen.** `items` are `database:<uuid>` and `page:<uuid>` (from the list action: every database the integration can see, and the ROOT
pages only, that is pages whose parent is the workspace or something the integration cannot see; sub-pages come with their root). Options:
`count_rows` (false previews the schema alone), `page_bodies` (false brings the properties without the bodies), `max_api_calls` (default 10,000; the run
stops BEFORE passing it, says so, and carries on when started again) and `max_pages` (default 500, bounds a page tree).

**Where it lands.** ONE space, "Notion". A database becomes a database with its rows; **each row's page body is the record's document**. A page tree
becomes space documents with one sidebar folder per page that has sub-pages (folders are flat, named "Root / Child"); a leaf page sits in its parent's
folder. Hidden unique text fields hold the Notion id ("Notion ID") and a fingerprint of the body written ("Notion body hash").

**Preview first.** The preview writes nothing: counts per database and tree, the Notion API calls the import needs as a MINIMUM (a row's body is not
read in a preview, so its blocks are not counted: the number says "at least") and the minutes that is at Notion's average of 3 requests a second, every
property that will not come across, every block in a page tree that will not come across (page, position, block id), and the standing list (comments,
history, icons, covers, permissions, views, templates, automations, a page inside a row). Reading a page tree to preview it costs what importing it costs.

**The re-import rule (decided on the ticket before building).** A run again never duplicates (a row is an upsert on its Notion id; a page is found by
its id in the run state). **Fields are rewritten from Notion every time** (source wins; an empty value in Notion clears it). **A body edited in StoryOS is
never overwritten**: the importer stores the hash of the body it wrote, and before reading any block compares it with the body as stored now; equal means
nobody touched it, so it is refreshed; different means "kept your edit", reported and listed in the report's problems. A kept body costs no Notion
calls. The cost is that a body changed in Notion AND here is not merged; the person's edit wins and Notion's change is not imported until they restore
it. The block-by-block mapping is in [notion-block-mapping.md](notion-block-mapping.md); a test keeps that page and the code's table equal.

**What the tests prove, and what they cannot.** The suite drives the real routes and the real MCP tool against a FAKE Notion
(`apps/api/test/helpers/notion-fake.ts`) served from hand-written fixtures (`apps/api/test/fixtures/notion/pinewood/`), written from Notion's published
developer documentation. **They are not recordings: nothing in them proves the live API answers with those shapes.** There is no recording script yet: it is deferred to a
follow-up on top of the shared scrubbing recorder (ticket #1557); the fixtures README lists the answer shapes most likely to differ and the exact fields the importer reads. The acceptance criterion
"verified against a real connected Notion workspace" is NOT met by this work.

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
