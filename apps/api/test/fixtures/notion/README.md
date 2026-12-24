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

## Recording real answers (once, by a person)

`record_real_answers.mjs` reads ONE database or page tree from the real API and writes the same file layout the fake serves. **Nobody has run it.**

1. In Notion, make an internal integration for a workspace that holds only invented data, and share one database or page with it.
2. `NOTION_TOKEN=<the token> node record_real_answers.mjs database <id> ./real-recording` (or `page <id>`).
3. Read what it wrote, remove anything private, and point the fake at the folder (`makeNotionFake({ set })`).

It is read-only, sends the token to `api.notion.com` only, takes it from the environment variable only (never an argument, never printed, never
written), makes no request to a file host, waits 400 ms between calls (under Notion's average of three a second), and stops at 400 calls.
Put the files the pages name in `<output>/files/` by hand.

Until that is done, the claim "verified against a real connected Notion workspace" is **not** made for this importer.
