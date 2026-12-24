#!/usr/bin/env node
/**
 * Ticket #548 - records what the REAL Airtable Web API answers for ONE base, into JSON files the test fake serves, so the importer's tests can
 * run on real shapes. READ-ONLY (only GET). Run it ONCE, by a person, with a token of their own.
 *
 *   AIRTABLE_TOKEN=<personal access token with schema.bases:read and data.records:read> \
 *   node record_real_answers.mjs appXXXXXXXXXXXXXX ./real-recording
 *
 * RULES (the same as the importer's):
 *  - The token comes from the environment variable AIRTABLE_TOKEN ONLY. It is never a command-line argument (it would land in shell history
 *    and the process list), never printed, never written to a file, never part of an error message.
 *  - It sends the token to api.airtable.com and nowhere else. Attachment files are NOT downloaded (no request is made to the file host); only
 *    their metadata is recorded, so the recorded answers carry expired signed addresses that grant nothing.
 *  - It is rate limited (at most one request every 300 ms, and a 30 s wait after a 429) and it COUNTS its calls and prints the count: the free
 *    plan allows 1,000 a month. A base of N records costs about 2 + N/100 + (number of tables) calls.
 *  - It writes what the API answered. THAT IS REAL DATA. Record it from a base with invented data (the fake "Pinewood" kind), never a customer's:
 *    this repository is public, and the recorded files are meant to be committed.
 *
 * Output (the names the fake in test/helpers/airtable-fake.ts reads):  bases.json, schema.json, records/<tableId>.json.
 * Records are asked for with returnFieldsByFieldId=true, as the importer asks. Drop the folder in test/fixtures/airtable/<name>/ and pass
 * `set: '<name>'` to makeAirtableFake.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOST = 'https://api.airtable.com';
const token = process.env.AIRTABLE_TOKEN;
const [baseId, outDir] = process.argv.slice(2);
if (!token) { console.error('Set AIRTABLE_TOKEN in the environment (not on the command line).'); process.exit(2); }
if (!/^app[A-Za-z0-9]{8,24}$/.test(baseId ?? '') || !outDir) { console.error('Usage: AIRTABLE_TOKEN=... node record_real_answers.mjs <baseId> <outputFolder>'); process.exit(2); }

let calls = 0;
let last = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(path, query = {}) {
  const url = new URL(HOST + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  if (url.origin !== HOST) throw new Error('refusing a request to another host');
  for (let attempt = 0; attempt < 7; attempt++) {
    const wait = last + 300 - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    calls++;
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error' });
    if (res.status === 429) { await sleep(30_000); continue; }
    if (!res.ok) throw new Error(`Airtable answered HTTP ${res.status} for ${path}`); // the body is not printed
    return res.json();
  }
  throw new Error('Airtable kept answering 429');
}

const out = (name, value) => writeFileSync(join(outDir, name), JSON.stringify(value, null, 1) + '\n');
mkdirSync(join(outDir, 'records'), { recursive: true });

const bases = await get('/v0/meta/bases');
out('bases.json', { bases: bases.bases.filter((b) => b.id === baseId) });
const schema = await get(`/v0/meta/bases/${baseId}/tables`);
out('schema.json', schema);
for (const table of schema.tables) {
  const records = [];
  let offset;
  do {
    const page = await get(`/v0/${baseId}/${table.id}`, { pageSize: '100', returnFieldsByFieldId: 'true', ...(offset ? { offset } : {}) });
    records.push(...page.records);
    offset = page.offset;
  } while (offset);
  out(`records/${table.id}.json`, records);
  console.log(`${table.name}: ${records.length} records`);
}
console.log(`Done. ${calls} Airtable API calls. Review the files for anything private before committing them.`);
