#!/usr/bin/env node
/**
 * Ticket #258 - records what the REAL Notion API answers for ONE database (or one page tree), into JSON files the test fake serves, so the
 * importer's tests can run on real shapes. READ-ONLY (only GET, and POST for the two read-only endpoints search and database query).
 * Run it ONCE, by a person, with an integration token of their own. NOBODY HAS RUN IT YET: no real token existed when this was written.
 *
 *   NOTION_TOKEN=<internal integration token> node record_real_answers.mjs database <databaseId> ./real-recording
 *   NOTION_TOKEN=<internal integration token> node record_real_answers.mjs page <pageId> ./real-recording
 *
 * RULES (the same as the importer's):
 *  - The token comes from the environment variable NOTION_TOKEN ONLY. It is never a command-line argument (it would land in shell history and
 *    the process list), never printed, never written to a file, never part of an error message.
 *  - It sends the token, as a Bearer token with Notion-Version 2022-06-28, to api.notion.com and nowhere else. Files uploaded to Notion are NOT
 *    downloaded (no request is made to a file host); put the files the pages name in <output>/files/ by hand (the fake answers from there).
 *  - It is rate limited (one request every 400 ms, under Notion's average of three a second, and a wait of Retry-After after a 429), it caps
 *    itself at 400 calls, and it COUNTS its calls and prints the count.
 *  - It writes what the API answered. THAT IS REAL DATA. Record it from a workspace with invented data (the fake "Pinewood" kind), never a
 *    customer's: this repository is public, and the recorded files are meant to be committed.
 *
 * Output (the folders the fake in test/helpers/notion-fake.ts reads): databases/<id>.json, rows/<databaseId>.json (every page of the query, as
 * one array), pages/<id>.json, blocks/<id>.json (every child page of results, as one array, for every page and every block that has children),
 * relation-items.json ("<pageId>.<propertyId>" -> every related page id, for a relation Notion marked has_more) and users-me.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOST = 'https://api.notion.com';
const VERSION = '2022-06-28';
const MAX_CALLS = 400;
const token = process.env.NOTION_TOKEN;
const [kind, rootId, outDir] = process.argv.slice(2);
if (!token) { console.error('Set NOTION_TOKEN in the environment (not on the command line).'); process.exit(2); }
const ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
if (!['database', 'page'].includes(kind ?? '') || !ID.test(rootId ?? '') || !outDir) {
  console.error('Usage: NOTION_TOKEN=... node record_real_answers.mjs <database|page> <id> <outputFolder>');
  process.exit(2);
}

let calls = 0;
let last = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body) {
  const url = new URL(HOST + path);
  if (url.origin !== HOST) throw new Error('refusing a request to another host');
  for (let attempt = 0; attempt < 7; attempt++) {
    if (calls >= MAX_CALLS) throw new Error(`stopped at ${MAX_CALLS} calls`);
    const wait = last + 400 - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    calls++;
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'notion-version': VERSION, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
    });
    if (res.status === 429) { await sleep(Math.min(60_000, Math.max(1_000, Number(res.headers.get('retry-after')) * 1000 || 5_000))); continue; }
    if (!res.ok) throw new Error(`Notion answered HTTP ${res.status} for ${method} ${path}`); // the body is not printed
    return res.json();
  }
  throw new Error('Notion kept answering 429');
}

/** Every page of a list endpoint, as one array. */
async function all(method, path, body = {}) {
  const out = [];
  let cursor;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const res = method === 'GET'
      ? await call('GET', `${path}${sep}page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`)
      : await call(method, path, { ...body, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    out.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return out;
}

const out = (rel, value) => writeFileSync(join(outDir, rel), JSON.stringify(value, null, 2) + '\n');
for (const d of ['databases', 'rows', 'pages', 'blocks']) mkdirSync(join(outDir, d), { recursive: true });
const relationItems = {};

out('users-me.json', await call('GET', '/v1/users/me'));

async function recordBlocks(id) {
  const kids = await all('GET', `/v1/blocks/${id}/children`);
  out(`blocks/${id}.json`, kids);
  for (const k of kids) {
    if (k.type === 'child_page') await recordPage(k.id);
    else if (k.has_children && !['child_database', 'unsupported'].includes(k.type)) await recordBlocks(k.id);
  }
}
async function recordPage(id) {
  out(`pages/${id}.json`, await call('GET', `/v1/pages/${id}`));
  await recordBlocks(id);
}

if (kind === 'database') {
  const db = await call('GET', `/v1/databases/${rootId}`);
  out(`databases/${db.id}.json`, db);
  const rows = await all('POST', `/v1/databases/${rootId}/query`);
  out(`rows/${db.id}.json`, rows);
  for (const row of rows) {
    for (const [name, prop] of Object.entries(row.properties)) {
      if (prop.type === 'relation' && prop.has_more) {
        relationItems[`${row.id}.${prop.id}`] = (await all('GET', `/v1/pages/${row.id}/properties/${prop.id}`)).map((i) => i.relation.id);
        void name;
      }
    }
    await recordBlocks(row.id);
  }
} else {
  await recordPage(rootId);
}
out('relation-items.json', relationItems);
console.log(`Done. ${calls} Notion API calls. Review the files for anything private before committing them.`);
