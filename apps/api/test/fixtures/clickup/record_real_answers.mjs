#!/usr/bin/env node
/**
 * Ticket #1504 / #1557 - records what the REAL ClickUp API answers for ONE space, into JSON files the test fake serves, so the importer's
 * tests can run on real shapes. READ-ONLY (only GET). Run it ONCE, by a person, with a token of their own. NOBODY HAS RUN IT YET.
 *
 *   CLICKUP_TOKEN=<personal API token, pk_...> node record_real_answers.mjs <spaceId> ./real [--comments]
 *
 * This file is only ClickUp's CONFIG over the shared recorder (../_recorder/): the host, how ClickUp wants the token, the ALLOWLIST (below: per
 * kind of file, exactly the fields the importer reads) and which calls to make. The rules that must hold are in the shared core, once:
 *  - the token comes from CLICKUP_TOKEN only, is never printed or written, and goes to api.clickup.com and nowhere else (redirects refused);
 *  - it is throttled (one request every 700 ms), counts its calls and waits out a 429;
 *  - NOTHING is written until every answer has been SCRUBBED in memory: fields the importer does not read are dropped, people are replaced by
 *    invented ones (the same one everywhere, comment text and @mentions included), emails and token-shaped strings are removed, and a signed
 *    file link becomes an invented one that keeps the file name. Attachment files are NOT downloaded.
 * The output is therefore safe-ish, not safe: read test/fixtures/clickup/README.md for what the scrubber cannot know, and read the files before
 * committing them. The output folder is ignored by git.
 */
import { pathToFileURL } from 'node:url';
import { S, UsageError, runRecorder } from '../_recorder/recorder-core.mjs';

const { leaf, obj, arr, map, leafOr, person, fileUrl, value, lazy } = S;

// ───── THE ALLOWLIST: the fields clickup-client.ts / clickup-mapping.ts / clickup-import.service.ts read, and nothing else ─────
const STATUS = obj({ status: leaf, type: leaf, orderindex: leaf, color: leaf });
const LIST = obj({
  id: leaf, name: leaf, task_count: leaf, statuses: arr(STATUS),
  space: obj({ id: leaf, name: leaf }), folder: obj({ id: leaf, name: leaf, hidden: leaf }),
});
// clickup-client.ts getComments: id, comment_text, date, user { id, username, email }. A person: replaced by an invented one.
const PERSON = person({ id: 'id', username: 'username', email: 'email' });
const CHECK_ITEM = lazy(() => obj({ name: leaf, resolved: leaf, children: arr(CHECK_ITEM) }));
// clickup-import.service.ts attachmentName / writeOneTask: id, title, extension, size, url. The url is ALWAYS replaced: the fake serves /<task>/<title>.<ext>.
const ATTACHMENT = obj({
  id: leaf, title: leaf, extension: leaf, size: leaf,
  url: fileUrl((att, ancestors) => `/${ancestors[ancestors.length - 1]?.id ?? 'task'}/${att.title ?? att.id ?? 'file'}${att.extension && !String(att.title ?? '').toLowerCase().endsWith(`.${String(att.extension).toLowerCase()}`) ? `.${att.extension}` : ''}`),
});
const TASK = obj({
  id: leaf, name: leaf, url: leaf, parent: leaf, points: leaf,
  status: obj({ status: leaf, type: leaf, color: leaf }), // clickup-mapping.ts statusOption
  priority: leafOr(obj({ priority: leaf })), // priorityName: a string or { priority }
  assignees: arr(PERSON),
  tags: arr(obj({ name: leaf, tag_bg: leaf })),
  markdown_description: leaf, description: leaf, text_content: leaf, // descriptionBlocks
  start_date: leaf, due_date: leaf, date_closed: leaf, start_date_time: leaf, due_date_time: leaf, date_created: leaf, date_updated: leaf,
  time_estimate: leaf, time_spent: leaf,
  linked_tasks: arr(obj({ task_id: leaf, link_id: leaf })), // edgesOf
  dependencies: arr(obj({ task_id: leaf, depends_on: leaf })),
  checklists: arr(obj({ name: leaf, items: arr(CHECK_ITEM) })),
  attachments: arr(ATTACHMENT),
  custom_fields: arr(obj({ id: leaf, value })), // cfRead: id and value only
});
const FIELD = obj({
  id: leaf, name: leaf, type: leaf,
  type_config: obj({ options: arr(obj({ id: leaf, name: leaf, label: leaf, color: leaf, orderindex: leaf })), precision: leaf, currency_type: leaf, subcategory_id: leaf }),
});

/** One schema per kind of file. A kind with no schema cannot be recorded. */
export const SCHEMAS = {
  teams: obj({ teams: arr(obj({ id: leaf, name: leaf })) }), // getTeams reads id and name; the members list is NOT read (the scrubber still learns the people in it)
  spaces: obj({ spaces: arr(obj({ id: leaf, name: leaf })) }),
  space: obj({ id: leaf, name: leaf }),
  folders: obj({ folders: arr(obj({ id: leaf, name: leaf, lists: arr(LIST) })) }),
  folderless: obj({ lists: arr(LIST) }),
  folder: obj({ id: leaf, name: leaf, space: obj({ id: leaf }), lists: arr(LIST) }),
  list: LIST,
  fields: obj({ fields: arr(FIELD) }),
  tasks: arr(TASK),
  comments: map(arr(obj({ id: leaf, comment_text: leaf, date: leaf, user: PERSON }))),
};

export const USAGE = 'CLICKUP_TOKEN=... node record_real_answers.mjs <spaceId> <outputFolder> [--comments]';

/** The ClickUp source, in the shared recorder's plug-in shape (see ../_recorder/README.md). */
export const clickUpSource = {
  name: 'ClickUp',
  host: 'https://api.clickup.com',
  tokenEnv: 'CLICKUP_TOKEN',
  authHeaders: (token) => ({ authorization: token }), // ClickUp wants the token bare: no "Bearer"
  minIntervalMs: 700, // about 85 a minute against ClickUp's 100
  rateLimitWaitMs: (res, nowMs) => { const reset = Number(res.headers.get('x-ratelimit-reset')); return Number.isFinite(reset) && reset > 0 ? reset * 1000 - nowMs : undefined; },
  fakeFileHost: 'attachments.clickup.com', // the host the importer admits and the fake in test/helpers/clickup-fake.ts serves
  schemas: SCHEMAS,
  usage: USAGE,
  parseArgs(argv) {
    const flags = argv.filter((a) => a.startsWith('--'));
    const [spaceId, outDir, ...rest] = argv.filter((a) => !a.startsWith('--'));
    if (rest.length || flags.some((f) => f !== '--comments')) throw new UsageError('Unknown argument.');
    if (!/^\d{1,20}$/.test(spaceId ?? '') || !outDir) throw new UsageError('Give a numeric space id and an output folder.');
    return { spaceId, outDir, withComments: flags.includes('--comments') };
  },
  async crawl({ get, record, args, log }) {
    const { spaceId, withComments } = args;
    const teams = await get('/api/v2/team');
    record('team.json', 'teams', teams);
    for (const t of teams.teams) record(`spaces-${t.id}.json`, 'spaces', await get(`/api/v2/team/${t.id}/space`, { archived: 'false' }));
    record(`space-${spaceId}.json`, 'space', await get(`/api/v2/space/${spaceId}`));
    const folders = await get(`/api/v2/space/${spaceId}/folder`, { archived: 'false' });
    const loose = await get(`/api/v2/space/${spaceId}/list`, { archived: 'false' });
    record(`folders-${spaceId}.json`, 'folders', folders);
    record(`folderless-${spaceId}.json`, 'folderless', loose);
    const lists = [...folders.folders.flatMap((f) => f.lists), ...loose.lists];
    for (const f of folders.folders) record(`folder-${f.id}.json`, 'folder', await get(`/api/v2/folder/${f.id}`));
    const commentsByTask = {};
    for (const l of lists) {
      record(`list-${l.id}.json`, 'list', await get(`/api/v2/list/${l.id}`));
      record(`fields-${l.id}.json`, 'fields', await get(`/api/v2/list/${l.id}/field`));
      const tasks = [];
      for (let page = 0; ; page++) {
        const body = await get(`/api/v2/list/${l.id}/task`, { page: String(page), include_closed: 'true', subtasks: 'true', include_markdown_description: 'true', order_by: 'created', reverse: 'true' });
        tasks.push(...body.tasks);
        if (body.last_page === true || body.tasks.length === 0 || (body.last_page === undefined && body.tasks.length < 100)) break;
      }
      record(`tasks-${l.id}.json`, 'tasks', tasks);
      log(`${l.name}: ${tasks.length} tasks (ClickUp's own count: ${l.task_count ?? 'not given'})`);
      if (withComments) for (const t of tasks) {
        const body = await get(`/api/v2/task/${t.id}/comment`);
        if (body.comments?.length) commentsByTask[t.id] = body.comments;
      }
    }
    record('comments.json', 'comments', commentsByTask);
  },
};

// Run only when started as a script (a test imports this file for the source and the allowlist).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runRecorder(clickUpSource, { argv: process.argv.slice(2), env: process.env, io: { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) } });
}
