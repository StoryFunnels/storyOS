# ClickUp fixtures (ticket #1504)

The importer's tests run against a **fake ClickUp** (`apps/api/test/helpers/clickup-fake.ts`) that serves these files.

## What is in `pinewood/`, and what it is NOT

`pinewood/` is a fake workspace ("Pinewood Builders"): two spaces, one folder, four lists, **160 tasks** in all.

| Space | Folder | List | Tasks |
|---|---|---|---|
| Pinewood Projects (1001) | Active Jobs (2001) | Kitchen & Bath Jobs (3001) | 112 (two pages of tasks; 12 subtasks; closed tasks; a status the list never declared; **a custom field of every type the importer has a rule for**, plus a button, voting, a task type and a type nobody has heard of) |
| | Active Jobs (2001) | Site Visits (3002) | 20 |
| | none | Backlog (3003) | 12 (a link into 3001; a subtask whose parent is not imported; an empty title) |
| Pinewood Office (1002) | none | Office Admin (3004) | 16 (dependencies; a subtask; one task with 30 comments, more than one page of 25) |

Also: two people (one is matched to a member in the tests, one is not), checklists, tags, comments, and attachments (`files/`: a PDF, a PNG and
a Markdown note).

**It is hand-written from ClickUp's published API documentation (https://developer.clickup.com/reference). It is not a recording of a live
workspace, and no real token was ever used.** `generate_fixtures.mjs` regenerates it, deterministically. The tests therefore prove the importer's
behaviour on the *documented* shapes; they do not prove the live API answers with those shapes. Places where a real answer may differ and the
importer should be re-checked first:

- the exact value of each custom field type in a task (a dropdown as its position or its id, labels, location, progress, a relationship's
  entries, a rating);
- whether `GET /list/{id}/task?subtasks=true` returns subtasks as separate entries in the same list (the importer assumes it does);
- the `task_count` of a list in the hierarchy answers (the importer treats a missing one as "not counted", never as 0);
- how a date with and without a time of day is flagged (the importer reads the day only);
- the hosts task attachments are served from (the importer admits ClickUp's own attachment hosts only);
- the colour of statuses, tags and options (hex strings are assumed).

## How to record the real API answers once

The script is `record_real_answers.mjs`: ClickUp's config (the allowlist and the calls) over the shared recording core in
`../_recorder/` (ticket #1557; how a new source plugs in is in `../_recorder/README.md`).

1. In ClickUp, make a **personal API token** (Settings, Apps). Use a space with **invented data** (see "What the scrubber cannot know" below).
2. Run, with the token in the environment (never as an argument; a token found in the arguments is refused):

   ```sh
   cd apps/api/test/fixtures/clickup
   CLICKUP_TOKEN=<the token> node record_real_answers.mjs <spaceId> ./real [--comments]
   ```

   Add `--comments` to record comments too (one call per task, the newest 25 of each). The script is **read-only** (GET only), goes to
   `api.clickup.com` only (a redirect is an error), is throttled to about 85 calls a minute (ClickUp allows 100), prints the number of calls
   it spent, never prints or stores the token, and downloads no attachment file. **Nobody has run it against ClickUp yet.**
3. **What it reads and what it writes.** It writes nothing until every answer has been **scrubbed in memory**:
   - an **allowlist** per kind of file: only the fields `clickup-client.ts`, `clickup-mapping.ts` and `clickup-import.service.ts` read are
     kept (a task's title, status, priority, assignees, tags, description and checklists, dates, time, points, link, parent / linked tasks /
     dependencies, attachments' id, title, extension and size, and each custom field's id and value; the lists, statuses and field
     definitions; a comment's id, text, date and author). **Everything else is dropped**, including the workspace member list, creators,
     watchers, profile pictures, initials and colours, and any field ClickUp adds later;
   - every person (assignees, comment authors, people in a users field) is replaced by an **invented** one, the same everywhere, and the real
     names, usernames and emails found in titles, descriptions and comment text (an `@mention` included) are replaced by the same invented ones;
   - emails and token-shaped strings are removed; a signed attachment link becomes `https://attachments.clickup.com/<task>/<file name>`
     (the host and path shape the fake serves), keeping the file name and extension.
   If a check on the scrubbed text finds anything it should have removed, **nothing is written**.
4. **What the scrubber cannot know.** A customer name, an address or a project name typed into a task **title**, a description or a custom
   text field is not a person field and is kept as typed; so is a secret in a shape it does not recognise (a short password in a text field).
   Phone numbers are replaced by shape (a `+` or separators, 9 to 15 digits); a name typed without its accents, or a secret under 20 characters,
   is not caught. The full list is in `../_recorder/README.md` ("What it cannot know").
   **Use a space with invented data anyway**, and read every file in `real/` before committing: the scrubber is a net under that, not a
   replacement for it. The comments recorder reads one page of 25 per task (the importer pages further; a task with more is recorded
   incompletely).
5. The output folder (`real/`, `real-recording/`) is **ignored by git**. After reading the files, add them with `git add -f`.
6. The fake reads the Pinewood file names (`team.json`, `spaces-9001.json`, `list-3001.json`, ...), so a recording of other ids needs the ids in
   `apps/api/test/helpers/clickup-fake.ts` (`CLICKUP_TEAM_ID`, `CL`, `LIST_IDS`) changed to match, and the expectations in
   `clickup-import.test.ts` (counts, names) adapted: a recording proves the SHAPES, so check the mapping tests first.
7. Put the files the attachments name in `real/files/`, then run `clickup-import.test.ts`. A difference between the documented shapes and the
   real ones shows up as a failing mapping test: fix `clickup-mapping.ts` (the mapping is a table), not the fixtures.
