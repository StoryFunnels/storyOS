#!/usr/bin/env node
/**
 * Ticket #1504 - records what the REAL ClickUp API answers for ONE space (or one list), into JSON files the test fake serves, so the importer's
 * tests can run on real shapes. READ-ONLY (only GET). Run it ONCE, by a person, with a token of their own. NOBODY HAS RUN IT YET.
 *
 *   CLICKUP_TOKEN=<personal API token, pk_...> node record_real_answers.mjs <spaceId> ./real-recording [--comments]
 *
 * RULES (the same as the importer's):
 *  - The token comes from the environment variable CLICKUP_TOKEN ONLY. It is never a command-line argument (it would land in shell history and
 *    the process list), never printed, never written to a file, never part of an error message.
 *  - It sends the token, bare in the Authorization header (ClickUp wants no "Bearer"), to api.clickup.com and nowhere else. Attachment files are
 *    NOT downloaded (no request is made to a file host); only their metadata is recorded. Put the files the attachments name in
 *    <output>/files/ by hand (the fake answers /<task>/<title>.<ext> from there).
 *  - It is rate limited (one request every 700 ms, about 85 a minute against ClickUp's 100, and a wait until X-RateLimit-Reset after a 429) and
 *    it COUNTS its calls and prints the count. Comments are NOT recorded unless you pass --comments (it costs one call per task).
 *  - It writes what the API answered. THAT IS REAL DATA. Record it from a space with invented data (the fake "Pinewood" kind), never a
 *    customer's: this repository is public, and the recorded files are meant to be committed.
 *
 * Output (the names the fake in test/helpers/clickup-fake.ts reads). The fake expects the same four ids the Pinewood set uses for its shape
 * (team 9001, spaces 1001 / 1002, lists 3001-3004): for a recording, read the notes in README.md on adapting the ids first.
 *   team.json, spaces-<team>.json, space-<id>.json, folders-<space>.json, folderless-<space>.json, folder-<id>.json, list-<id>.json,
 *   fields-<list>.json, tasks-<list>.json (an array of every page, in order), comments.json (by task id)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOST = 'https://api.clickup.com';
const token = process.env.CLICKUP_TOKEN;
const [spaceId, outDir, ...flags] = process.argv.slice(2);
const withComments = flags.includes('--comments');
if (!token) { console.error('Set CLICKUP_TOKEN in the environment (not on the command line).'); process.exit(2); }
if (!/^\d{1,20}$/.test(spaceId ?? '') || !outDir) { console.error('Usage: CLICKUP_TOKEN=... node record_real_answers.mjs <spaceId> <outputFolder> [--comments]'); process.exit(2); }

let calls = 0;
let last = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(path, query = {}) {
  const url = new URL(HOST + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  if (url.origin !== HOST) throw new Error('refusing a request to another host');
  for (let attempt = 0; attempt < 7; attempt++) {
    const wait = last + 700 - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    calls++;
    const res = await fetch(url, { headers: { authorization: token, accept: 'application/json' }, redirect: 'error' });
    if (res.status === 429) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      await sleep(Math.min(120_000, Math.max(1_000, Number.isFinite(reset) && reset > 0 ? reset * 1000 - Date.now() : 60_000)));
      continue;
    }
    if (!res.ok) throw new Error(`ClickUp answered HTTP ${res.status} for ${path}`); // the body is not printed
    return res.json();
  }
  throw new Error('ClickUp kept answering 429');
}

const out = (name, value) => writeFileSync(join(outDir, name), JSON.stringify(value) + '\n');
mkdirSync(outDir, { recursive: true });

const teams = await get('/api/v2/team');
out('team.json', teams);
for (const t of teams.teams) out(`spaces-${t.id}.json`, await get(`/api/v2/team/${t.id}/space`, { archived: 'false' }));
out(`space-${spaceId}.json`, await get(`/api/v2/space/${spaceId}`));
const folders = await get(`/api/v2/space/${spaceId}/folder`, { archived: 'false' });
const loose = await get(`/api/v2/space/${spaceId}/list`, { archived: 'false' });
out(`folders-${spaceId}.json`, folders);
out(`folderless-${spaceId}.json`, loose);
const lists = [...folders.folders.flatMap((f) => f.lists), ...loose.lists];
for (const f of folders.folders) out(`folder-${f.id}.json`, { ...(await get(`/api/v2/folder/${f.id}`)) });
const commentsByTask = {};
for (const l of lists) {
  out(`list-${l.id}.json`, await get(`/api/v2/list/${l.id}`));
  out(`fields-${l.id}.json`, await get(`/api/v2/list/${l.id}/field`));
  const tasks = [];
  for (let page = 0; ; page++) {
    const body = await get(`/api/v2/list/${l.id}/task`, { page: String(page), include_closed: 'true', subtasks: 'true', include_markdown_description: 'true', order_by: 'created', reverse: 'true' });
    tasks.push(...body.tasks);
    if (body.last_page === true || body.tasks.length === 0 || (body.last_page === undefined && body.tasks.length < 100)) break;
  }
  out(`tasks-${l.id}.json`, tasks);
  console.log(`${l.name}: ${tasks.length} tasks (ClickUp's own count: ${l.task_count ?? 'not given'})`);
  if (withComments) for (const t of tasks) {
    const body = await get(`/api/v2/task/${t.id}/comment`);
    if (body.comments?.length) commentsByTask[t.id] = body.comments;
  }
}
out('comments.json', commentsByTask);
console.log(`Done. ${calls} ClickUp API calls. Review the files for anything private before committing them.`);
