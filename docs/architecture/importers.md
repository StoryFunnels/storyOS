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

Not yet on the shell (follow-ups): **CSV** (it is a file upload, which an AI cannot attach; it keeps its own route), **Airtable** (ticket
#548, the first source written against the shell), **Trello** (ticket #1490), Notion, ClickUp, Asana, monday.com.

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

- **API:** **GraphQL only** (`api.monday.com/v2`); token or OAuth. **Rate limiting is
  a complexity-point budget**, not req/s — read `complexity` in responses and back
  off. Query `boards → groups, columns, items_page(limit:500, cursor)` (cursor
  pagination; legacy `items(page:)` deprecated). Column schema from
  `columns{id title type settings_str}`; values from `column_values` (typed
  fragments e.g. `... on StatusValue`).
- **Map:** Monday workspace → space; board → database; **groups** have no equivalent →
  materialize as a select/workflow "Group" field. text/long_text→text, numbers→number,
  status→**workflow-state**, dropdown/tags→multi-select, date/timeline→date (timeline
  is a range → two dates, lossy), people→user, checkbox, link/email/phone/location→text,
  connect_boards→relation, mirror→lookup/rollup. Subitems = a hidden sub-board →
  import as a separate database + relation.
- **Relations:** `connect_boards` + its separate reverse column → one paired relation
  (`settings_str` names the target board); `dependency` → relation.
- **Gotchas:** **formula column values are historically NOT returned by the API ⚠** —
  import the definition or recompute; **mirror values also unreliable via API ⚠**;
  assets `public_url` → download+rehost. Stable numeric item/board ids + string
  column ids.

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
