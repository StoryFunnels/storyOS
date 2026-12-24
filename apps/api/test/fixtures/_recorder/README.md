# The shared recording core (ticket #1557)

Every importer is tested against a **fake** of the vendor's API, served from JSON files. Hand-written fixtures prove the importer on the
*documented* shapes; a one-time **recording** of the real API proves the live shapes. A recording is real data, and this repository is public,
so the script that makes one must not be able to write a person, a token or a signed link to disk. This folder is that script's shared core,
written once. A new source (Notion, Asana, monday.com, Trello, ...) is a small config over it.

| File | What it is |
|---|---|
| `recorder-core.mjs` | `runRecorder(source, { argv, env, io })`: the token from one environment variable, the one declared host, redirects refused, throttled and counted GETs, a 429 waited out, `record()` + `finish()`. |
| `scrub.mjs` | `createScrubber()` and the schema language `S` (the allowlist). Nothing else may write a recorded file. |

## What the core guarantees (and the test that pins each: `apps/api/test/importer-recorder.test.ts`)

- **The token** comes from the environment variable the source names, never from an argument (a token found in the arguments is refused),
  and is never printed, written or put in an error. Everything the core prints goes through the scrubber, which removes it.
- **One host.** A request goes to the declared origin only; a path that could change the host is refused before any request; a redirect is
  an error, never followed, so the token cannot be carried elsewhere. Only GET exists. Plain `http` is accepted for a loopback address only.
- **Nothing is written until everything is scrubbed.** `record(name, kind, value)` queues the answer in memory and registers the people in
  it. `finish()` scrubs every answer, re-reads the scrubbed text, **refuses to write anything** if an email, a token, the run's own token,
  a link with a query string or the name of a real person survived, and only then writes. A crawl that stops early still scrubs and writes
  what it had.
- **An allowlist, not a remove-list.** The source declares, per kind of file, the exact fields its importer reads. Everything else is dropped,
  so a field the vendor adds next month cannot leak.
- **People are invented, consistently.** A declared person (`S.person`) becomes an invented one from a pool; one registry, keyed by the real
  id, email, username and name, makes the same human the same invented human in every file. Real names, usernames and emails found in
  free text (a comment, a description, a title, an option label) are replaced by the same invented ones, so an `@mention` still points at
  the invented person. The registry also learns every person-shaped object in a **dropped** field (a creator, a watcher, the member
  list), so a name that only appears there is still recognised in text. The registry lives in memory and is never written.
- **Secrets and links.** Vendor tokens (`pk_`, `secret_`, `ntn_`, Slack, GitHub, JWTs, `Bearer ...`), any other long mixed letters-and-digits
  string, and the run's own token become `redacted-<hash>` (a UUID is an id and is kept: option and field ids must still match across
  files). A link with a query string or a fragment (signed, expiring) becomes `https://<fake host>/signed/<hash>/<file name>`; a declared file
  link (`S.fileUrl`) always becomes `https://<fake host>/<path you give>`. Invented emails are on `example.test`.

## What it cannot know (read the output before committing it)

Said plainly, because a recording is real data going into a public repository:

- **A customer name, an address, a company, a project name typed into a task title, a description or a custom text value.** It is not a person
  field, so it is kept as typed. The scrubber only knows the people the answers LIST as people. **Record from a space with invented data.**
- **A person nobody's answer lists as a person but who is named in text** (a name in a title, a client mentioned in a comment, someone who left).
- **A source whose people carry a name only is not learned until the source declares it** (`isPerson`, below). With the default (an object that
  has an `email` or a `username`) a name that sits only in a dropped field is never learned. The core fails closed on a value under a person-shaped
  key (`email`, `phone`, `username`, `full_name`, `avatar` ...) that it did not invent, but it cannot see a name under any other key.
- **A name of two letters or fewer, or one glued into a longer word** (`RileyKestrel`), or a nickname that appears nowhere in the person's record.
- **A secret in a shape it does not know**: a short password in a text field, a 12-character PIN, an API key under 20 characters. Over-scrubbing
  is the safe direction, so a long opaque string is replaced even when it was harmless (an id-like slug can turn into `redacted-<hash>`).
- **Phone numbers are recognised by shape** (a leading `+` or separators, 9 to 15 digits): a number written as one bare run of digits, or with an
  unusual separator, looks like an id or a timestamp and stays. An IP address or a long separated number is replaced too (safe direction).
- **Accents**: a registered name is matched in its composed, decomposed and accent-folded forms, with zero-width characters removed, but a
  transliteration (`Jörg` written `Joerg`) or a misspelling is a different string and is not matched.
- **Images and files**: the recording downloads no attachment, and a link is replaced, but text inside a screenshot or a PDF is not a thing this
  script ever sees.

The output folder (`./real`, `./real-recording`) is ignored by git. A person reads the files, then adds them with `git add -f`.

## How a new source plugs in

1. Create `apps/api/test/fixtures/<source>/record_real_answers.mjs` and export a `source` object (see `clickup/record_real_answers.mjs`):

   ```js
   import { S, UsageError, runRecorder } from '../_recorder/recorder-core.mjs';
   export const source = {
     name: 'Notion',
     host: 'https://api.notion.com',            // the ONE origin
     tokenEnv: 'NOTION_TOKEN',                  // the only place the token may come from
     authHeaders: (token) => ({ authorization: `Bearer ${token}` }),
     minIntervalMs: 350,                        // least time between two requests
     rateLimitWaitMs: (res, nowMs) => undefined, // optional: the vendor's own reset; else Retry-After, else a minute
     fakeFileHost: 'files.example.test',        // the host invented file links point at (use the one the importer admits)
     schemas: { page: S.obj({ id: S.leaf, ... }) }, // THE ALLOWLIST, one schema per kind of file
     usage: 'NOTION_TOKEN=... node record_real_answers.mjs <rootId> <outputFolder>',
     parseArgs(argv) { /* return { outDir, ...whatCrawlNeeds } or throw new UsageError('...') */ },
     async crawl({ get, record, args, log }) { /* get(path, query) -> JSON; record(fileName, kind, answer) */ },
     // OPTIONAL: what counts as a person in this vendor's answers. Default: an object with a string `email` or `username`.
     // Notion, Asana, monday.com and Trello declare theirs (see "People" below).
   };
   if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await runRecorder(source, { argv: process.argv.slice(2), env: process.env, io: { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) } });
   ```

2. **Derive the allowlist from the importer, not from the vendor's documentation.** For each kind of file, grep the importer for every key it
   reads (`['key']`, `.key`, a mapping table's `read`) and list exactly those. The scrubber's vocabulary:
   `S.leaf` (a scalar), `S.obj({...})` (only these keys), `S.arr(item)`, `S.map(item)` (keyed by ids), `S.leafOr(obj)`, `S.person({ vendorKey: 'id' | 'username' | 'name' | 'email' | 'picture' | 'initials' | 'color' })`, `S.fileUrl((obj, ancestors) => '/<task>/<name>')`, `S.value` (a custom value whose shape depends on the field), `S.lazy(() => schema)`.
3. In `apps/api/test/importer-recorder.test.ts` add a describe for the new source: a fake vendor server whose answers carry extra fields, real-looking people, a mention in a comment, a signed link and a token-shaped string, and the same assertions as the ClickUp ones. Then record a fixture set through the scrubber and compare what the importer's own mapping reads before and after (the ClickUp "allowlist loses nothing" test is the pattern): that is what catches an importer that starts reading a field the allowlist does not name.
4. The output folder must be one of the git-ignored names (`real`, `real-recording`), or add it to `.gitignore`.

### People: what a person looks like in a source

The scrubber learns a real person from EVERY object in an answer that the source's `isPerson` calls a person, including objects in fields the
allowlist drops (a creator, a watcher, the member list), so a name that appears only there is still removed from text. `isPerson(object)`
returns `{ id, name, username, email }` (any of them) or `null`:

```js
import { people } from '../_recorder/recorder-core.mjs';
isPerson: people.tagged('object', 'user'),                       // Notion: { object: 'user', id, name }
isPerson: people.tagged('resource_type', 'user'),                // Asana
isPerson: people.having(['fullName', 'username'], { id: 'id', name: 'fullName', username: 'username' }), // Trello member
isPerson: people.any(people.tagged('object', 'user'), people.having(['email'], { email: 'email', name: 'name' })),
```

A predicate that returns anything but an object or `null` stops the run (it is never read as "no"). A person a schema keeps through `S.person`
is registered from the schema's key map as well, so a source can declare people in both ways.

### Fail-closed checks (both run before anything is written)

`assertClean(text)` re-reads the scrubbed text (normalised the same way the scrubber normalises) and refuses an email, a token or secret shape,
a webhook URL, a link with a query string, an opaque path segment, a phone number, or the name of a registered person. `assertCleanValue(value)`
walks the scrubbed JSON and refuses any string under a person-shaped key that the scrubber did not invent: an object it cannot classify stops the
run instead of being written.

Never run a recording script against a real API from a test, and never give a test a real token.
