# Home API: what I opened, and what is due (ticket #1550)

The new Home screen (ticket #1551) needs two things the API did not have. This page is the decisions behind both, so the next person
does not have to rediscover them from the code. Tests: `apps/api/test/recent-opens.test.ts`, `home-due.test.ts`, `home-api-perf.test.ts`.

| Need | Route | Answers |
|---|---|---|
| Recently used places | `GET /workspaces/:ws/recent/opened?limit=` and `POST /workspaces/:ws/recent/opened` | the databases, views, documents and records the signed-in person **opened**, newest first |
| Due and overdue | `GET /workspaces/:ws/my-work/home?tz=&limit=` | my open assigned records that are overdue, due today or due later this week, across every database, with exact counts |

`GET /recent` is a different question and stays: it returns what a person **changed** (it reads the activity trail), so a place that was
only looked at never appears in it.

## 1. Recently opened

### The one-line rule

**Only the person can read their own list. Nobody else, an admin included.** It is a private browsing history.

### Where that is enforced

- **The routes are `@SessionOnly()`.** A personal access token, a connected AI, an MCP session and a Runner run credential are all
  refused before the handler runs, so no agent can read or write it. There is deliberately **no MCP tool** (`packages/mcp/src/coverage.ts`
  carries the reason) and no admin route.
- **Every query is keyed on the caller's own `user_id`.** There is no parameter that names another person. `?user_id=` and friends are
  ignored, and the test pins that an admin asking for a member's id still gets the admin's own list.
- **Nothing is emitted.** Opening a place writes no activity event, no audit-log row and no notification, so a digest or a Slack delivery
  has nothing to leak. (The same rule personal space follows: suppress at emit time, never by filtering on read.)
- **It is not in an export.** The workspace export does not read the table. The person's own GDPR export includes it as `recently_opened`
  (ids and times, never names).
- **It goes with the person.** Removing a member deletes their rows in that workspace, a GDPR anonymise deletes them (and reports
  `removed.recent_opens`), and deleting the workspace cascades.

### What is stored

One row per `(workspace, person, kind, target id)`: `kind` is `database | view | document | record`, plus `opened_at`. **No name, no title**: a
name is read live, so a rename shows at once, and a place the person has since lost access to cannot leak its name from a stored copy.

### The throttle: not a write per page view

A page that reports an opening on every load or focus would be a write for no visible change. So `POST` skips the write when the place is
**already the person's newest entry and was opened less than `RECENT_OPENS_THROTTLE_MINUTES` (5) ago**; it answers `{recorded: false}`.

- 5 minutes because a person working inside one place re-reports it again and again, and the list shows names, not times, so a newest
  entry a few minutes old reads exactly the same.
- It is **not** a plain "skip if under 5 minutes". Opening A, then B, then A again within 5 minutes must put A back on top, so a place that
  is not currently the newest is always written. The decision is one `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement, so two
  concurrent opens cannot both think they are first.

### The cap

At most `RECENT_OPENS_KEEP` (50) entries per person and workspace. After a write that actually happened, the rows beyond the newest 50 are
deleted (only the caller's own).

### A place that has gone

Every entry is resolved against the **viewer's current access at read time**, per kind, in a fixed number of queries (never one per entry):

| Kind | Readable when |
|---|---|
| database | not trashed, its space is not trashed or someone else's personal space, and the viewer has a role on it (`effectiveForDatabases`) |
| view | a personal view only to its owner; a database's view needs that database; a dashboard needs the space's *door* (`canSeePersonal` and `visibleSpaceIds`, **never** `assertSpace`, per [views-and-the-sidebar.md](views-and-the-sidebar.md)) |
| document | not trashed, and the viewer has a role on its space (`effectiveForSpace`) |
| record | not trashed, its database not trashed, and the viewer has a role on it (`effectiveForRecords`, which honours a guest's record-scoped grant) |

An entry that fails any of those is **omitted, never an error**: one stale entry must not cost the whole list. A trashed or unshared place is
only hidden (restoring it or sharing it again brings it back, and the cap ages it out otherwise); a row whose place no longer exists **at
all** is deleted on the next read. `POST` for a place the caller cannot read answers 404, the same as for one that does not exist, and
stores nothing.

### Response

`GET` returns `{ items: [...] }`, newest first. Each item:

```json
{ "kind": "record", "id": "…", "name": "Fix login", "icon": null, "color": null, "view_type": null, "number": 42,
  "database": { "id": "…", "name": "Tasks" }, "space": { "id": "…", "name": "Engineering" }, "opened_at": "2026-12-24T10:00:00.000Z" }
```

`database` is null for a database, a document and a dashboard. `view_type` is set for a view only, `number` for a record only. Link with
`kind` + `id` (a record also needs `database.id`, a view its `database.id` when it has one).

## 2. Due and overdue

### One set of rules with My Work

`dueSection` lives in `MyWorkService` beside `recordSection` and shares its helpers (`assignedToPredicate`, `openClause`,
`stateAndDueMany`, `reachableDatabaseIds`, `visibleRecordIds`, the due-field detection). "Assigned to me", "still open", which databases
and records a person may see, and which field is the due date are therefore the same answer on both, and a test computes the buckets
independently from My Work's own rows to pin that the counts agree.

A database contributes only if it has a due-date field **and** a person field. A guest sees what a guest sees in My Work, no more.

### The three buckets

| Bucket | Meaning (in the person's calendar) |
|---|---|
| `overdue` | due day is before today |
| `today` | due day is today |
| `this_week` | tomorrow through today + 6 (My Work's "due within a week", 7 days counting today) |

### The time zone rule

**"Today" is the person's calendar day, and a due date is the calendar day it falls on in that zone.**

- A date with no time (`2026-03-10`) *is* that calendar day, in every zone. It is never shifted.
- A date with a time (`2026-03-11T06:45:00Z`) is converted into the zone first: that instant is the 10th in Vancouver and the 11th in Kyiv.
- The zone comes from, in order: **(1)** the `tz` query parameter (the browser knows where the person is *now*); **(2)** the zone saved for
  their "Email me my work" digest (`preferences.myWorkEmail.timezone`); **(3)** the workspace's zone (`workspaces.settings.time_off_timezone`,
  set when who's-out is enabled); **(4)** UTC. The response says which in `tz` and `tz_source` (`query | preference | workspace | utc`),
  so a client can tell "your time zone" from a default and can offer to save one.
- A `tz` that is not a real zone is a **422** that names what is accepted. It never silently falls back. A *stored* zone that cannot be read
  is skipped (the chain moves on), because a read must not fail for something the person cannot see.
- **One engine does all the day arithmetic: Postgres.** Both "today" and the timestamped-due conversion are computed there
  (`AT TIME ZONE`). Node's and Postgres's time-zone databases are not always the same release (a government changes a zone's rules and
  one side learns first; building this, a local Postgres and Node disagreed about `America/Vancouver` after 1 November 2026), and a due time in the last hour of a day would be a
  day off in that window if "today" came from one and the due day from the other.
- Validation is a shape check, then Intl, then Postgres. It deliberately does **not** use `Intl.supportedValuesOf('timeZone')`: that list
  names `Europe/Kiev` and omits `Europe/Kyiv`, which both engines accept.

`GET /workspaces/:ws/my-work` takes the same optional `tz`. **Without it the output is exactly what it was** (the UTC day); that is tested.

### Counts and the page

`counts` (`overdue`, `today`, `this_week`, `total`) are SQL counts over the same predicate that selects the rows, so they are exact however
many rows the page holds. `items` is the first `limit` (default 20, 1 to 100) ordered most overdue first, then most recently changed;
`truncated` is true when `counts.total > items.length`. A page is a window, never a count.

### What a tick sets, and undo

Each item carries `state`:

- `state.finished` is the option a tick sets: **the first state of the `completed` category** (`null` if the database has none). Canceled is
  *not* a tick target, because a tick completes; a database with only a canceled state offers no tick.
- `state.current` is the state the row was in when read (`null` if it had none), which is the earlier state undo restores.
- `tick` and `undo` are the exact bodies to `PATCH /workspaces/:ws/databases/:database.id/records/:id`, or `null` when there is nothing to
  tick onto, or the person cannot edit the row (`can_tick` is false). A client keeps the item it ticked and PATCHes `undo` to put it back;
  the server holds no undo state.

### Cost

A fixed number of SQL statements however many databases there are: the state and due-field metadata for **all** databases is two queries, and
the rows and counts are one statement each over an OR of per-database predicates, with the due day chosen per database by a `CASE`. A guest
adds one record-scope query per database they hold only record grants in. Timings on a 36-database workspace are on ticket #1550 and
in `home-api-perf.test.ts`, which asserts the statement count does not grow with the number of databases.
