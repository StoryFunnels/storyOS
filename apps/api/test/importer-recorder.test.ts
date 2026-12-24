import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeClickUpFake } from './helpers/clickup-fake';
import { builtInFields, descriptionBlocks, planCustomFields, titleOf } from '../src/clickup-import/clickup-mapping';
import type { CuFieldDef, CuStatus, CuTask } from '../src/clickup-import/clickup-types';

/**
 * Ticket #1557 - the shared recording script scrubs people and secrets IN MEMORY before it writes anything. These tests drive the real
 * ClickUp recording script (a config over the shared core in test/fixtures/_recorder/) against a FAKE vendor server on localhost whose answers
 * are deliberately leaky. They never touch the real ClickUp API and never use a real token: the "token" below is a made-up string.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- recorded answers are free-form JSON; the assertions walk them */
const ROOT = resolve(__dirname, 'fixtures');
const importModule = async <T>(rel: string) => (await import(/* @vite-ignore */ pathToFileURL(resolve(ROOT, rel)).href)) as T;

interface Core {
  runRecorder(source: unknown, opts: Record<string, unknown>): Promise<number>;
  createHttp(opts: Record<string, unknown>): { get(path: string, q?: Record<string, string>): Promise<unknown>; calls(): number };
  createScrubber(opts?: Record<string, unknown>): { harvest(v: unknown): void; scrubString(s: string): string; assertClean(text: string, label?: string): void };
  allowedKeys(node: unknown): Set<string>;
}
interface ClickUpScript { clickUpSource: Record<string, any>; SCHEMAS: Record<string, unknown> }

// A made-up token with the shape of a ClickUp one, built at run time so no secret-looking literal sits in the repository.
const TOKEN = ['pk', '90210', 'FAKEFAKEFAKEFAKEFAKEFAKEFAKE0123'].join('_');
const LONG_BEARER = 'Zk3pQ9xLm2Vb7Nc4Td8Hf1Jg6Ws0Ra5Ye3Uo9Pi2'; // a long mixed string a field might hold
const NOTION_SECRET = ['ntn', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');

// ───── the people the fake leaks ─────
const RILEY = { id: 4871, username: 'Riley Kestrel', email: 'riley.kestrel@brightloom-real.com', color: '#7b68ee', initials: 'RK', profilePicture: 'https://attachments.clickup.com/profilePictures/4871_AbCd.jpg?token=SIGNEDAVATARTOKEN123' };
const MORGAN = { id: 4872, username: 'Morgan Vale', email: 'morgan.vale@brightloom-real.com', color: '#ff7800', initials: 'MV', profilePicture: null };
const SAM = { id: 4800, username: 'Sam Operator', email: 'sam.operator@brightloom-real.com', color: '#04a9f4', initials: 'SO', profilePicture: null }; // the runner: only in the member list and as a creator
const REAL_WORDS = ['Riley', 'Kestrel', 'Morgan', 'Vale', 'Sam', 'Operator', 'brightloom-real'];

const LIST = { id: '3001', name: 'Kitchen Jobs', task_count: 2, content: 'LEAK-LIST-DESCRIPTION', permission_level: 'create', assignee: SAM, statuses: [{ id: 'sc1', status: 'to do', type: 'open', orderindex: 0, color: '#d3d3d3' }, { id: 'sc2', status: 'complete', type: 'done', orderindex: 1, color: '#6bc950' }] };
const FIELDS = [
  { id: 'cf_text', name: 'Notes', type: 'text', type_config: {}, date_created: '1', hide_from_guests: false, required: false },
  { id: 'cf_lead', name: 'Lead', type: 'users', type_config: { include_guests: true, LEAK_CONFIG: 'LEAK-TYPE-CONFIG' }, date_created: '1' },
  { id: 'cf_dd', name: 'Trade', type: 'drop_down', type_config: { options: [{ id: '0b5e1c2a-1111-4222-8333-444455556666', name: 'Joinery', color: '#e50000', orderindex: 0 }] }, date_created: '1' },
];
const TASK_1 = {
  id: '861abc1', custom_id: 'LEAK-CUSTOM-ID', name: 'Quote for Riley Kestrel kitchen', url: 'https://app.clickup.com/t/861abc1',
  secret_internal_notes: 'LEAK-ME-INTERNAL', creator: SAM, watchers: [MORGAN], team_id: '9001', permission_level: 'create',
  list: { id: '3001', name: 'Kitchen Jobs', access: true }, folder: { id: '2001', name: 'Jobs', hidden: false }, space: { id: '1001' },
  status: { id: 'sc1', status: 'to do', type: 'open', color: '#d3d3d3', orderindex: 0 }, priority: { id: '2', priority: 'high', color: '#ffcc00' },
  assignees: [RILEY], tags: [{ name: 'rush', tag_bg: '#e50000', tag_fg: '#fff', creator: 4800 }],
  markdown_description: `Call morgan.vale@brightloom-real.com or Morgan Vale. Key ${LONG_BEARER} and ${NOTION_SECRET}. Spec: https://docs.example.com/files/spec.pdf?X-Amz-Signature=abcdef0123456789&X-Amz-Expires=300`,
  date_created: '1767603600000', date_updated: '1767690000000', due_date: '1768035600000', due_date_time: true,
  attachments: [{ id: 'att1', title: 'Quote for Riley Kestrel', extension: 'pdf', size: 642, user: RILEY, thumbnail_small: 'https://t1.p.clickup-attachments.com/thumb.png?sig=LEAKSIG', url: 'https://t9001.p.clickup-attachments.com/t9001/0b5e1c2a/Quote for Riley Kestrel.pdf?view=open&token=SIGNEDQUERYTOKEN9988' }],
  custom_fields: [
    { id: 'cf_text', name: 'Notes', type: 'text', value: `key ${NOTION_SECRET}` },
    { id: 'cf_lead', name: 'Lead', type: 'users', value: [MORGAN] },
    { id: 'cf_dd', name: 'Trade', type: 'drop_down', value: 0 },
    { id: 'cf_widget', name: 'Widget', type: 'quantum', value: { text: 'kept', hidden: 'LEAK-IN-VALUE' } },
  ],
};
const TASK_2 = { id: '861abc2', name: 'Second job', url: 'https://app.clickup.com/t/861abc2', status: { status: 'complete', type: 'done', color: '#6bc950' }, assignees: [], tags: [], attachments: [], custom_fields: [], leak_flag: 'LEAK-TOP-LEVEL' };
const COMMENT = {
  id: 'c1', comment_text: `Thanks @Riley Kestrel, cc morgan.vale@brightloom-real.com and Morgan. Sam Operator signed it off. Token ${TOKEN} must not be pasted here.`,
  user: RILEY, date: '1767603600000', resolved: false, assignee: MORGAN, reactions: [{ reaction: 'x', user: SAM }], comment: [{ text: 'rich', type: 'tag', user: SAM }],
};

interface Hit { url: string; headers: IncomingHttpHeaders }
interface Fake { url: string; hits: Hit[]; server: Server }
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'recorder-')); dirs.push(d); return d; };
const listen = (handler: (req: IncomingMessage, res: ServerResponse, hits: Hit[]) => void): Promise<Fake> => new Promise((ok) => {
  const hits: Hit[] = [];
  const server = createServer((req, res) => { hits.push({ url: req.url ?? '', headers: req.headers }); handler(req, res, hits); });
  servers.push(server);
  server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits, server }));
});
const send = (res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };

/** A leaky fake ClickUp: answers with everything the real API would, plus people, secrets and signed links in places a remove-list would miss. */
const leakyClickUp = () => listen((req, res) => {
  if (req.headers.authorization !== TOKEN) return send(res, { err: 'Token invalid' }, 401);
  const p = (req.url ?? '').split('?')[0]!;
  if (p === '/api/v2/team') return send(res, { teams: [{ id: '9001', name: 'Brightloom Test', color: '#536cfe', avatar: 'https://x.test/a.png?sig=LEAKAVATAR', members: [{ user: SAM }, { user: RILEY }, { user: MORGAN }] }] });
  if (p === '/api/v2/team/9001/space') return send(res, { spaces: [{ id: '1001', name: 'Projects', private: false, members: [{ user: SAM }] }] });
  if (p === '/api/v2/space/1001') return send(res, { id: '1001', name: 'Projects', features: { LEAK_FEATURE: true } });
  if (p === '/api/v2/space/1001/folder') return send(res, { folders: [{ id: '2001', name: 'Jobs', hidden: false, lists: [LIST] }] });
  if (p === '/api/v2/space/1001/list') return send(res, { lists: [] });
  if (p === '/api/v2/folder/2001') return send(res, { id: '2001', name: 'Jobs', space: { id: '1001', name: 'Projects' }, lists: [LIST], override_statuses: false });
  if (p === '/api/v2/list/3001') return send(res, { ...LIST, space: { id: '1001', name: 'Projects', access: true }, folder: { id: '2001', name: 'Jobs', hidden: false, access: true } });
  if (p === '/api/v2/list/3001/field') return send(res, { fields: FIELDS });
  if (p === '/api/v2/list/3001/task') return send(res, { tasks: [TASK_1, TASK_2], last_page: true });
  if (p === '/api/v2/task/861abc1/comment') return send(res, { comments: [COMMENT] });
  if (/^\/api\/v2\/task\/[^/]+\/comment$/.test(p)) return send(res, { comments: [] });
  return send(res, { err: 'no such route' }, 404);
});

interface Run { code: number; stdout: string; stderr: string; out: string; files: Record<string, any>; text: string }
async function record(base: string, opts: { argv?: string[]; env?: Record<string, string>; flags?: string[]; sleep?: (ms: number) => Promise<void> } = {}): Promise<Run> {
  const { runRecorder } = await importModule<Core>('_recorder/recorder-core.mjs');
  const { clickUpSource } = await importModule<ClickUpScript>('clickup/record_real_answers.mjs');
  const out = tmp();
  let stdout = '';
  let stderr = '';
  const code = await runRecorder(clickUpSource, {
    argv: opts.argv ?? ['1001', join(out, 'real'), ...(opts.flags ?? ['--comments'])], env: opts.env ?? { CLICKUP_TOKEN: TOKEN },
    io: { out: (s: string) => { stdout += s; }, err: (s: string) => { stderr += s; } }, baseUrl: base, minIntervalMs: 0, sleep: opts.sleep ?? (async () => undefined),
  });
  const dir = join(out, 'real');
  const files: Record<string, any> = {};
  let text = '';
  try { for (const f of readdirSync(dir)) { const raw = readFileSync(join(dir, f), 'utf8'); text += raw; files[f] = JSON.parse(raw); } } catch { /* nothing was written */ }
  return { code, stdout, stderr, out: stdout + stderr, files, text };
}
const keysDeep = (v: unknown, into = new Set<string>()): Set<string> => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, into));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { into.add(k); keysDeep(x, into); }
  return into;
};

describe('the recording is scrubbed before it is written (ticket #1557)', () => {
  it('writes the files the importer reads, from a leaky answer, with nothing private in them', async () => {
    const fake = await leakyClickUp();
    const run = await record(fake.url);
    expect(run.code).toBe(0);
    expect(Object.keys(run.files).sort()).toEqual(['comments.json', 'fields-3001.json', 'folder-2001.json', 'folderless-1001.json', 'folders-1001.json', 'list-3001.json', 'space-1001.json', 'spaces-9001.json', 'tasks-3001.json', 'team.json']);

    // NO email address (the invented ones live on a reserved .test domain), NO token-shaped string, NO real name.
    expect(run.text.match(/[A-Za-z0-9._%+-]+@(?!example\.test)[A-Za-z0-9.-]+/g)).toBeNull();
    for (const secret of [TOKEN, LONG_BEARER, NOTION_SECRET, 'pk_', 'secret_', 'ntn_']) expect(run.text).not.toContain(secret);
    expect(run.text.match(/[A-Za-z0-9_-]{32,}/g)?.filter((s) => !/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(s)) ?? []).toEqual([]);
    for (const word of REAL_WORDS) expect(run.text, word).not.toMatch(new RegExp(`(?<![A-Za-z0-9])${word}(?![A-Za-z0-9])`, 'i'));
    expect(run.text).not.toMatch(/"id":(4871|4872|4800)\b/);
    // The marker values planted in fields nobody reads.
    for (const leak of ['LEAK-', 'SIGNED', 'X-Amz', 'sig=']) expect(run.text, leak).not.toContain(leak);
    // Signed links are gone, replaced by a stable invented one on the fake host that keeps the file name and the extension.
    const att = run.files['tasks-3001.json'][0].attachments[0];
    expect(att.url).toMatch(/^https:\/\/attachments\.clickup\.com\/861abc1\/[A-Za-z0-9._-]+\.pdf$/);
    expect(att.url).not.toContain('?');
    expect(run.files['tasks-3001.json'][0].markdown_description).toMatch(/https:\/\/attachments\.clickup\.com\/signed\/[0-9a-f]{10}\/spec\.pdf/);
  });

  it('keeps only what the importer reads: unknown fields are absent (an allowlist, not a remove-list)', async () => {
    const run = await record((await leakyClickUp()).url);
    const { SCHEMAS } = await importModule<ClickUpScript>('clickup/record_real_answers.mjs');
    const { allowedKeys } = await importModule<Core>('_recorder/recorder-core.mjs');
    const tasks = run.files['tasks-3001.json'];
    expect([...keysDeep(tasks)].filter((k) => !allowedKeys(SCHEMAS['tasks']).has(k))).toEqual([]);
    expect([...keysDeep(run.files['comments.json'])].filter((k) => !allowedKeys(SCHEMAS['comments']).has(k) && k !== '861abc1')).toEqual([]);
    for (const dropped of ['secret_internal_notes', 'creator', 'watchers', 'custom_id', 'list', 'permission_level', 'profilePicture', 'initials', 'thumbnail_small', 'reactions', 'comment', 'members', 'content', 'features', 'override_statuses', 'LEAK_CONFIG', 'include_guests', 'hidden', 'leak_flag']) {
      // `hidden` is a folder key the importer reads (the hidden folder of a folderless list); it must survive in list answers only.
      if (dropped === 'hidden') continue;
      expect(keysDeep(run.files), dropped).not.toContain(dropped);
    }
    expect(Object.keys(tasks[0].assignees[0]).sort()).toEqual(['email', 'id', 'username']); // a person keeps only what the importer reads (no picture, initials or colour)
    expect(tasks[0].custom_fields.find((c: any) => c.id === 'cf_widget').value).toEqual({ text: 'kept' });
    expect(run.files['list-3001.json'].folder).toEqual({ id: '2001', name: 'Jobs', hidden: false });
    expect(tasks[0].status).toEqual({ status: 'to do', type: 'open', color: '#d3d3d3' });
    expect(run.files['team.json']).toEqual({ teams: [{ id: '9001', name: 'Brightloom Test' }] });
  });

  it('is the same invented person in every file and inside comment text and @mentions', async () => {
    const run = await record((await leakyClickUp()).url);
    const task = run.files['tasks-3001.json'][0];
    const riley = task.assignees[0];
    const comment = run.files['comments.json']['861abc1'][0];
    const morgan = task.custom_fields.find((c: any) => c.id === 'cf_lead').value[0];
    expect(riley.username).not.toBe('Riley Kestrel');
    expect(riley.email).toMatch(/@example\.test$/);
    expect(comment.user).toEqual(riley); // the commenter is the assignee: one person
    expect(morgan.username).not.toBe(riley.username);
    // Inside the free text: the @mention and the title carry Riley's invented name, the email and the first name carry Morgan's.
    expect(comment.comment_text).toContain(`@${riley.username}`);
    expect(task.name).toBe(`Quote for ${riley.username} kitchen`);
    expect(comment.comment_text).toContain(morgan.email);
    expect(comment.comment_text).toContain(`and ${morgan.username.split(' ')[0]}.`);
    expect(task.markdown_description).toContain(`${morgan.email} or ${morgan.username}.`);
    // The runner (named only in the member list and a creator, both of them dropped fields) is scrubbed out of the text too.
    expect(comment.comment_text).not.toContain('Sam Operator');
    expect(comment.comment_text).toMatch(/\w+ \w+ signed it off/);
  });

  it('records the same thing twice (the invented people are deterministic)', async () => {
    const fake = await leakyClickUp();
    const a = await record(fake.url);
    const b = await record(fake.url);
    expect(a.text).toBe(b.text);
  });

  it('never prints or writes the token, whatever the vendor answers', async () => {
    const leakyBody = await listen((req, res) => send(res, { err: `BODY-ECHOES-${TOKEN}` }, 500));
    const failed = await record(leakyBody.url);
    expect(failed.code).toBe(1);
    expect(failed.out).not.toContain(TOKEN);
    expect(failed.out).not.toContain('BODY-ECHOES'); // the answer's body is never printed
    expect(failed.out).toMatch(/HTTP 500/);

    const fake = await leakyClickUp();
    const ok = await record(fake.url);
    expect(ok.out + ok.text).not.toContain(TOKEN);
    expect(ok.out).not.toContain('90210');
    expect(fake.hits[0]!.headers.authorization).toBe(TOKEN); // it still sends the token, bare, to the declared host
    expect(fake.hits.every((h) => h.headers.host === new URL(fake.url).host)).toBe(true);
  });

  it('refuses a token on the command line, and a missing one, without calling anything', async () => {
    const fake = await leakyClickUp();
    const onArgv = await record(fake.url, { argv: ['1001', join(tmp(), 'real'), TOKEN] });
    expect(onArgv.code).toBe(2);
    expect(onArgv.out).not.toContain(TOKEN);
    expect(onArgv.out).toMatch(/command line/);
    const none = await record(fake.url, { env: {} });
    expect(none.code).toBe(2);
    expect(none.out).toMatch(/CLICKUP_TOKEN/);
    const badArgs = await record(fake.url, { argv: ['not-a-number', join(tmp(), 'real')] });
    expect(badArgs.code).toBe(2);
    expect(fake.hits).toHaveLength(0);
  });

  it('the command-line script itself exits 2 with no token and makes no request (no network is used)', async () => {
    const r = spawnSync(process.execPath, [resolve(ROOT, 'clickup/record_real_answers.mjs'), '1001', join(tmp(), 'real')], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/CLICKUP_TOKEN/);
  });

  it('refuses a second host: a redirect is never followed, and a path that would change the host is refused before any request', async () => {
    const other = await listen((req, res) => send(res, { teams: [] }));
    const redirecting = await listen((req, res) => { res.writeHead(302, { location: `${other.url}/api/v2/team` }); res.end(); });
    const run = await record(redirecting.url);
    expect(run.code).toBe(1);
    expect(other.hits).toHaveLength(0); // the token never reached it
    expect(run.out).not.toContain(TOKEN);
    expect(run.files).toEqual({});

    const { createHttp } = await importModule<Core>('_recorder/recorder-core.mjs');
    const http = createHttp({ base: redirecting.url, token: TOKEN, authHeaders: (t: string) => ({ authorization: t }), minIntervalMs: 0, sleep: async () => undefined });
    for (const bad of [`//${new URL(other.url).host}/x`, `${other.url}/x`, '/a\\b', 'api/v2/team', '/ x']) await expect(http.get(bad), bad).rejects.toThrow(/refusing/);
    expect(other.hits).toHaveLength(0);
    expect(redirecting.hits).toHaveLength(1); // only the one real request above
    // And a plain-http origin is accepted for a loopback test server only.
    expect(() => createHttp({ base: 'http://example.org', token: TOKEN, authHeaders: (t: string) => ({ authorization: t }) })).toThrow(/https/);
  });

  it('waits out a 429 until the vendor\'s reset and counts every call', async () => {
    let first = true;
    const fake = await listen((req, res) => {
      if (first) { first = false; return send(res, { err: 'Rate limit reached' }, 429, { 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 5) }); }
      return send(res, { teams: [] });
    });
    const sleeps: number[] = [];
    const run = await record(fake.url, { argv: ['1001', join(tmp(), 'real')], sleep: async (ms) => { sleeps.push(ms); } });
    expect(sleeps.some((ms) => ms >= 1000 && ms <= 120_000)).toBe(true);
    expect(run.out).toMatch(/(\d+) ClickUp API calls \(1 answered 429\)/);
    expect(fake.hits.length).toBeGreaterThanOrEqual(2);
  });

  it('writes nothing when the scrubber\'s own check fails, and the check catches an email, a token and a signed link', async () => {
    const { createScrubber } = await importModule<Core>('_recorder/recorder-core.mjs');
    const s = createScrubber({ secrets: [TOKEN] });
    s.harvest({ id: 1, username: 'Alex Fenwick', email: 'alex.fenwick@real.example' });
    for (const bad of ['write to a.b@real.example', `key ${NOTION_SECRET}`, `has ${TOKEN}`, 'see https://x.example/f.pdf?sig=abc', 'Alex Fenwick was here']) expect(() => s.assertClean(bad), bad).toThrow(/scrubber left/);
    expect(() => s.assertClean('ids 0b5e1c2a-1111-4222-8333-444455556666 and casey.alder@example.test are fine')).not.toThrow();
    // A UUID is an id, not a secret: it survives scrubbing unchanged (option and field ids must still match across files).
    expect(s.scrubString('0b5e1c2a-1111-4222-8333-444455556666')).toBe('0b5e1c2a-1111-4222-8333-444455556666');
    // Something the scrubber would NOT have scrubbed is refused, not written: a source with no allowlist for a kind cannot record it.
    const { runRecorder } = await importModule<Core>('_recorder/recorder-core.mjs');
    const out = join(tmp(), 'real');
    const code = await runRecorder({ name: 'Nobody', host: 'https://api.nobody.test', tokenEnv: 'N_TOKEN', authHeaders: (t: string) => ({ authorization: t }), schemas: {}, usage: 'x', parseArgs: () => ({ outDir: out }), crawl: async ({ record: r }: any) => r('x.json', 'unlisted', {}) }, { argv: [], env: { N_TOKEN: 'fake-token-value-123' }, io: { out: () => undefined, err: () => undefined }, baseUrl: 'http://127.0.0.1:1', minIntervalMs: 0 });
    expect(code).toBe(1);
    expect(() => readdirSync(out)).toThrow();
  });
});

// ───── the allowlist keeps everything the importer READS ─────
describe('the allowlist loses nothing the importer reads (the Pinewood fixtures, recorded through the scrubber)', () => {
  const PERSON = 'PERSON';
  /** What the importer would see, with the invented parts normalised: a person becomes a marker, a file link its file name. */
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o['email'] === 'string' || typeof o['username'] === 'string') return PERSON;
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, k === 'url' && typeof x === 'string' && /attachments\.clickup\.com\//.test(x) ? x.split('/').pop() : norm(x)]));
    }
    // A phone number becomes an invented one (+1 555 01xx) on purpose: compared as "a phone number".
    if (typeof v === 'string' && /^\+?\(?\d[\d\s().-]{7,}\d$/.test(v)) return 'PHONE';
    return v;
  };

  it('every task value the importer\'s own mapping reads is the same before and after scrubbing, apart from who the people are', async () => {
    const fake = makeClickUpFake({ token: TOKEN });
    // Pinewood's second person is "Sam Example". The scrubber is right to replace the word "example" in text, which would also turn a spec link
    // (specs.example.com) into something else; this test is about the allowlist, so he is renamed in memory.
    const rename = <T,>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll('Sam Example', 'Sam Eagleton').replaceAll('sam.example@', 'sam.eagleton@')) as T;
    for (const k of Object.keys(fake.tasks)) fake.tasks[k] = rename(fake.tasks[k]!);
    for (const k of Object.keys(fake.comments)) fake.comments[k] = rename(fake.comments[k]!);
    for (const k of Object.keys(fake.fields)) fake.fields[k] = rename(fake.fields[k]!);
    const { runRecorder } = await importModule<Core>('_recorder/recorder-core.mjs');
    const { clickUpSource } = await importModule<ClickUpScript>('clickup/record_real_answers.mjs');
    const dirs2: Record<string, string> = {};
    for (const space of ['1001', '1002']) {
      const dir = join(tmp(), 'real');
      dirs2[space] = dir;
      let out = '';
      const code = await runRecorder(clickUpSource, { argv: [space, dir, '--comments'], env: { CLICKUP_TOKEN: TOKEN }, io: { out: (s: string) => { out += s; }, err: (s: string) => { out += s; } }, fetchImpl: fake.transport, minIntervalMs: 0, sleep: async () => undefined });
      expect(code, out).toBe(0);
    }
    const read = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as any;
    let compared = 0;
    for (const [space, listId] of [['1001', '3001'], ['1001', '3002'], ['1001', '3003'], ['1002', '3004']] as const) {
      const dir = dirs2[space]!;
      const statuses = (read(dir, `list-${listId}.json`).statuses ?? []) as CuStatus[];
      const defs = read(dir, `fields-${listId}.json`).fields as CuFieldDef[];
      const originalDefs = fake.fields[listId] as unknown as CuFieldDef[];
      const plan = (d: CuFieldDef[]) => [...builtInFields(statuses), ...planCustomFields(d, new Set(['3001', '3002', '3003', '3004']))];
      const after = read(dir, `tasks-${listId}.json`) as CuTask[];
      const before = fake.tasks[listId] as unknown as CuTask[];
      expect(after.length).toBe(before.length);
      const plansAfter = plan(defs);
      const plansBefore = plan(originalDefs);
      // What the importer DECIDES from the field definitions (type, options, how it maps, what is lost) is unchanged.
      const decided = (ps: ReturnType<typeof plan>) => ps.map(({ key, label, source, how, type, config, options, mappedTo, lost, relation }) => ({ key, label, source, how, type, config, options, mappedTo, lost, relation }));
      expect(decided(plansAfter)).toEqual(decided(plansBefore));
      before.forEach((task, i) => {
        const scrubbed = after[i]!;
        expect(titleOf(scrubbed)).toBe(titleOf(task));
        expect(norm(descriptionBlocks(scrubbed))).toEqual(norm(descriptionBlocks(task)));
        // What the importer WRITES for each field: the converter's answer, before and after. A field with no converter (files, relations) is compared raw.
        // (An email address is replaced by an invented one on purpose: it is compared as "an email".)
        const written = (fp: (typeof plansBefore)[number], t: CuTask) => JSON.parse(JSON.stringify(fp.convert
          ? fp.convert(fp.read(t), { optionIds: new Map((fp.options ?? []).map((o) => [o.label, `opt:${o.label}`])), member: () => 'a-member' })
          : { raw: norm(fp.read(t)) }).replace(/[\w.+-]+@[\w.-]+\.\w+/g, 'EMAIL').replace(/\+1 555 01\d+/g, 'PHONE')) as unknown;
        plansBefore.forEach((fp, j) => {
          expect(written(plansAfter[j]!, scrubbed), `${listId} ${task.id} ${fp.key}`).toEqual(written(fp, task));
        });
        // The links the import follows (edgesOf: parent, linked_tasks[task_id, link_id], dependencies[task_id, depends_on]) and the flags it reads on the dates.
        const links = (t: CuTask) => ({
          parent: t['parent'], linked: ((t['linked_tasks'] ?? []) as any[]).map((l) => [l.task_id, l.link_id]), deps: ((t['dependencies'] ?? []) as any[]).map((d) => [d.task_id, d.depends_on]),
          flags: [t['due_date_time'], t['start_date_time'], t['date_created'], t['date_updated']],
        });
        expect(links(scrubbed), `${task.id} links`).toEqual(links(task));
        compared++;
      });
      // What the comment reader reads: id, text, date, and that there is an author.
      const comments = read(dirs2[space]!, 'comments.json') as Record<string, any[]>;
      for (const [taskId, list] of Object.entries(comments)) {
        const original = fake.comments[taskId] ?? [];
        expect(list.map((c) => [c.id, c.comment_text, c.date, c.user ? PERSON : null])).toEqual(original.slice(0, 25).sort((a, b) => Number(b['date']) - Number(a['date'])).map((c) => [c['id'], c['comment_text'], c['date'], c['user'] ? PERSON : null]));
      }
    }
    expect(compared).toBe(160); // every Pinewood task was compared, none skipped
  });
});

// ───── review of PR #1871 (ticket #1557): every case below leaked, crashed or was unclassifiable before it was fixed ─────
describe('the scrubber against a hostile reviewer (invented names and keys, nothing real)', () => {
  interface Sc { harvest(v: unknown): void; scrubString(s: string): string; assertClean(t: string, l?: string): void; assertCleanValue(v: unknown, l?: string): void; scrub(schema: unknown, v: unknown): any }
  const make = async (opts: Record<string, unknown> = {}) => (await importModule<{ createScrubber(o?: Record<string, unknown>): Sc }>('_recorder/recorder-core.mjs')).createScrubber(opts);
  // Secret-looking test values are assembled at run time so no key-shaped literal sits in the repository.
  const SLACK_HOOK = ['https://hooks', 'slack', 'com/services/T01ABCDEF/B02GHIJKL/abcdEFGH1234ijklMNOP5678'].join('.').replace('.slack.', '.slack.');
  const BASE64_40 = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEYab'].join('/');
  const HEX_31 = 'a3f9c2d17b4e8a65f0d3c9b1e7a2d48'; // 31 characters
  const LETTERS_42 = 'qWeRtYuIoPaSdFgHjKlZxCvBnMqWeRtYuIoPaSdFgH';
  const BASIC = 'Basic ' + Buffer.from('svc-account:hunter2-not-real').toString('base64');
  const USERINFO = 'https://svc:p4ssw0rdNotReal@db.internal.example/path';

  it('normalises names before matching: a decomposed accent and a zero-width character do not hide a real person', async () => {
    const s = await make();
    s.harvest({ id: 1, username: 'Zoë Ström', email: 'zoe.strom@real.example' });
    s.harvest({ id: 2, username: 'Priya Raman', email: 'priya.raman@real.example' });
    for (const text of ['Zoe\u0308 Stro\u0308m called', 'Pri\u200bya Ra\u200bman called', 'PRIYA RAMAN called', 'Ｚoë Ström called', 'Zoe Strom called']) {
      const out = s.scrubString(text);
      expect(out, text).not.toMatch(/Zo[eë]|Str[oö]m|Pri\u200bya|Priya|Raman/i);
      expect(() => s.assertClean(text), `assertClean must see ${JSON.stringify(text)}`).toThrow(/real person/);
    }
    expect(s.scrubString('zoe.strom@real.example')).toMatch(/@example\.test$/);
    expect(s.scrubString('Zoe\u0308 Stro\u0308m')).toBe(s.scrubString('Zoë Ström')); // the same invented person either way
  });

  it('removes secrets whose shape a length rule missed: webhook URL, base64 with slashes, 31-char hex, letters-only key, Basic auth, URL userinfo', async () => {
    const s = await make();
    const cases: Array<[string, string]> = [['slack webhook', SLACK_HOOK], ['base64 with /', BASE64_40], ['31-char hex', HEX_31], ['42 letters', LETTERS_42], ['Basic auth', BASIC], ['url userinfo', USERINFO], ['short Basic auth', 'Basic dTpwYXNzd29yZA=='], ['userinfo, dotless host', 'http://u:pw1234xyz@intranet/x']];
    for (const [what, secret] of cases) {
      const raw = `value is ${secret} done`;
      const out = s.scrubString(raw);
      expect(out, what).not.toContain(secret.replace(/^Basic /, ''));
      expect(out, what).not.toMatch(/hunter2|p4ssw0rd|pw1234xyz|dTpwYXNz|T01ABCDEF|abcdEFGH1234|wJalrX|bPxRfi|a3f9c2d17b|qWeRtYuIoP/);
      expect(() => s.assertClean(raw), `assertClean must refuse ${what}`).toThrow(/scrubber left/);
      expect(() => s.assertClean(out), `the scrubbed ${what} must pass`).not.toThrow();
    }
    // Ordinary text survives: ids, short slugs, a file name, a date with a time.
    for (const keep of ['task 861abc1 in list-3001', 'see https://specs.example.com/jobs/1 now', 'quarterly-report-final-draft.pdf', 'due 2025-01-15 10:30:00', 'ts 1767603600000', 'a-hyphenated-planning-slug']) {
      expect(s.scrubString(keep), keep).toBe(keep);
      expect(() => s.assertClean(keep), keep).not.toThrow();
    }
  });

  it('replaces phone numbers in free text with an invented one, and leaves dates, ids and timestamps alone', async () => {
    const s = await make();
    for (const phone of ['+44 7700 900123', '(415) 555-0142', '+1-415-555-0199', '020 7946 0958']) {
      const out = s.scrubString(`ring ${phone} today`);
      expect(out, phone).toMatch(/ring \+1 555 01\d\d today/);
      expect(() => s.assertClean(`ring ${phone} today`), phone).toThrow(/phone/);
      expect(() => s.assertClean(out), phone).not.toThrow();
    }
    expect(s.scrubString('+44 7700 900123')).toBe(s.scrubString('+44 7700 900123')); // stable
    for (const keep of ['2025-01-15', 'id 910000', '1767603600000', 'v1.2.3', '0b5e1c2a-1111-4222-8333-444455556666']) expect(s.scrubString(keep), keep).toBe(keep);
  });

  it('does not crash when one string names two people the scrubber has not met yet', async () => {
    const s = await make();
    s.harvest({ id: 1, username: 'Ana Lopez', email: 'ana.lopez@real.example' });
    s.harvest({ id: 2, username: 'Ben Ward', email: 'ben.ward@real.example' });
    let out = '';
    expect(() => { out = s.scrubString('Ana asked Ben to check, then Ana Lopez thanked Ben Ward'); }).not.toThrow();
    expect(out).not.toMatch(/Ana|Ben|Lopez|Ward/);
    expect(out.match(/\b(\w+) asked (\w+)/)?.[1]).not.toBe(out.match(/\b(\w+) asked (\w+)/)?.[2]);
  });

  it('a person with an accented email address is replaced whole, not half', async () => {
    const s = await make();
    const out = s.scrubString('write to jörg.müller@firma-kunde.de please');
    expect(out).not.toMatch(/mü|ller|jörg|firma/i);
    expect(out).toMatch(/@example\.test/);
    expect(() => s.assertClean('write to jörg.müller@firma-kunde.de')).toThrow(/email/);
  });

  it('learns name-only people (no email, no username) when the source says what a person looks like', async () => {
    const core = await importModule<{ createScrubber(o?: Record<string, unknown>): Sc; people: { tagged(k: string, v: string, keys?: Record<string, string>): unknown } }>('_recorder/recorder-core.mjs');
    const answer = { page: { id: 'p1', title: 'Invoice question', created_by: { object: 'user', id: 'u-7', name: 'Marguerite Dubois' } } };
    // Without a declaration, a name that sits only in a dropped field is not known: the documented limit.
    const plain = core.createScrubber();
    plain.harvest(answer);
    expect(plain.scrubString('Marguerite Dubois asked about the invoice')).toContain('Marguerite');
    // With the source's predicate it is learned from the dropped field and removed from text.
    const notion = core.createScrubber({ isPerson: core.people.tagged('object', 'user') });
    notion.harvest(answer);
    const out = notion.scrubString('Marguerite Dubois asked about the invoice; ask Marguerite or dubois');
    expect(out).not.toMatch(/Marguerite|Dubois/i);
    expect(() => notion.assertClean('Marguerite Dubois asked')).toThrow(/real person/);
    // And a kept name-only person is replaced through S.person.
    const { S } = await importModule<{ S: any }>('_recorder/recorder-core.mjs');
    const kept = notion.scrub(S.obj({ by: S.person({ id: 'id', name: 'name' }) }), { by: { object: 'user', id: 'u-7', name: 'Marguerite Dubois' } });
    expect(JSON.stringify(kept)).not.toMatch(/Marguerite|Dubois|u-7/);
    expect(notion.scrub(S.obj({ by: S.person({ id: 'id', name: 'name' }) }), { by: { object: 'user', id: 'u-7', name: 'Marguerite Dubois' } })).toEqual(kept); // the same invented person
  });

  it('fails closed: a value under a person-shaped key that the scrubber did not invent stops the write, and a broken predicate stops the run', async () => {
    const s = await make();
    expect(() => s.assertCleanValue({ owner: { full_name: 'Marguerite Dubois' } }, 'x.json')).toThrow(/cannot classify/);
    expect(() => s.assertCleanValue({ owner: { phone: '' } })).not.toThrow();
    // Through the whole run: an allowlist that keeps a real name under such a key writes NOTHING.
    const { runRecorder, S } = await importModule<{ runRecorder: Core['runRecorder']; S: any }>('_recorder/recorder-core.mjs');
    const out = join(tmp(), 'real');
    const source = (isPerson?: unknown) => ({ name: 'Nameless', host: 'https://api.nameless.test', tokenEnv: 'N_TOKEN', authHeaders: (t: string) => ({ authorization: t }), isPerson, schemas: { page: S.obj({ owner: S.obj({ full_name: S.leaf }) }) }, usage: 'x', parseArgs: () => ({ outDir: out }), crawl: async ({ record: r }: any) => r('p.json', 'page', { owner: { full_name: 'Marguerite Dubois' } }) });
    const run = (src: unknown) => runRecorder(src, { argv: [], env: { N_TOKEN: 'fake-token-value-123' }, io: { out: () => undefined, err: () => undefined }, baseUrl: 'http://127.0.0.1:1', minIntervalMs: 0 });
    expect(await run(source())).toBe(1);
    expect(() => readdirSync(out)).toThrow();
    expect(await run(source(() => 'yes'))).toBe(1); // a predicate that does not return a person descriptor is an error, not "no"
    expect(() => readdirSync(out)).toThrow();
  });
});
