# Airtable fixtures (ticket #548)

The importer's tests run against a **fake Airtable** (`apps/api/test/helpers/airtable-fake.ts`) that serves these files.

## What is in `pinewood/`, and what it is NOT

`pinewood/` is a fake base ("Pinewood Import Test": Clients 12 rows, Projects 155, Tasks 40) with every field type the importer has a rule for:
linked records both ways, a self-link, a single-record link, selects with colours, a formula, a lookup, a rollup, a count, an auto number, a
created time, collaborators, a barcode, a button, an AI text, and attachments (a PDF, a PNG, an MP4 in `files/`).

**It is hand-written from Airtable's published Web API documentation (https://airtable.com/developers/web/api). It is not a recording of a
live base.** `generate_fixtures.py` regenerates it from the three sample CSVs. The tests therefore prove the importer's behaviour on the
*documented* shapes; they do not prove the live API answers with those shapes. Known places where a real answer may differ and the importer
should be re-checked: the exact `options` of each field type, the colour names of select choices, how an empty cell and an `aiText` in an
error state look, and whether `returnFieldsByFieldId` keys every cell as assumed.

## How to record the real API answers once

1. In Airtable, make a **personal access token** with the scopes `schema.bases:read` and `data.records:read`, and add ONE base to it. Use a
   base with invented data: the recorded files are meant to be committed to a public repository.
2. Run, with the token in the environment (never as an argument):

   ```sh
   cd apps/api/test/fixtures/airtable
   AIRTABLE_TOKEN=<the token> node record_real_answers.mjs appXXXXXXXXXXXXXX ./real
   ```

   It is read-only, throttled, prints the number of API calls it spent (the free plan allows 1,000 a month; a base costs about
   `2 + records/100 + tables`), never prints or stores the token, and downloads no attachment file.
3. Review `real/` for anything private. Then use it: `makeAirtableFake({ set: 'real', token })`. The fake serves `bases.json`, `schema.json`
   and `records/<tableId>.json` as they are. For the attachment host, put the files the attachments name in `real/files/` (the fake answers a
   request to `dl.airtable.com/.../<filename>` from there).
4. Run `airtable-import.test.ts`. A difference between the documented shapes and the real ones shows up as a failing mapping test: fix
   `airtable-mapping.ts` (the mapping is a table), not the fixtures.
