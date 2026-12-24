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

1. In ClickUp, make a **personal API token** (Settings, Apps). Use a space with **invented data**: the recorded files are meant to be committed to
   a public repository.
2. Run, with the token in the environment (never as an argument):

   ```sh
   cd apps/api/test/fixtures/clickup
   CLICKUP_TOKEN=<the token> node record_real_answers.mjs <spaceId> ./real
   ```

   Add `--comments` to record comments too (one call per task). The script is **read-only**, throttled to about 85 calls a minute (ClickUp allows
   100), prints the number of calls it spent, never prints or stores the token, and downloads no attachment file. **Nobody has run it yet.**
3. Review `real/` for anything private. The fake reads the Pinewood file names (`team.json`, `spaces-9001.json`, `list-3001.json`, ...), so a
   recording of other ids needs the ids in `apps/api/test/helpers/clickup-fake.ts` (`CLICKUP_TEAM_ID`, `CL`, `LIST_IDS`) changed to match, and the
   expectations in `clickup-import.test.ts` (counts, names) adapted: a recording proves the SHAPES, so check the mapping tests first.
4. Put the files the attachments name in `real/files/`, then run `clickup-import.test.ts`. A difference between the documented shapes and the
   real ones shows up as a failing mapping test: fix `clickup-mapping.ts` (the mapping is a table), not the fixtures.
