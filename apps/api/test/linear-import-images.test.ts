import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call } from './helpers/members';
import { makeLinearFetcher, manyIssues } from './helpers/linear-fake';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { LinearService } from '../src/integrations/linear.service';
import { LinearImageCopyService } from '../src/integrations/linear-image-copy.service';
import { markdownToBlocks } from '../src/integrations/markdown-to-blocks';

/**
 * Ticket #1478 part 2 - the Linear IMPORT copies the Linear-hosted images of descriptions, comments and project documents into StoryOS.
 *
 * Everything goes through the real importer, fed by the hand-written fake of Linear's GraphQL (helpers/linear-fake.ts). THE LINEAR UPLOAD
 * HOST IS A FAKE TRANSPORT (as in linear-image-copy.test.ts): nothing here proves what the live host answers. The Linear key is built at
 * runtime and is fake; all records are fake Pinewood data.
 */
const KEY = ['lin', 'api', randomUUID().replaceAll('-', '')].join('_');
const OLD = '2020-01-01T00:00:00.000Z';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const up = (name: string) => `https://uploads.linear.app/pinewood/${name}/img`;
const U = { mock: up('mockup'), plain: up('plain'), bare: up('bare'), cmt: up('comment'), cmtGone: up('comment-gone'), doc: up('project-doc'), gone: up('gone'), rar: up('report'), redirecting: up('redirecting'), item: up('in-a-list') };
const CDN = 'https://cdn.pinewood-fake.test/signed/xyz?token=SIGNED';

const issue = (n: number, description: string | null, team = 'IM') => ({ ...manyIssues(1)[0]!, id: `${team}-i${n}`, identifier: `${team}-${n}`, title: `Pinewood issue ${n}`, description, updatedAt: OLD });
const comment = (n: number, issueId: string, body: string) => ({
  id: `c${n}`, body, createdAt: new Date(Date.UTC(2026, 8, 14, 10, 0, n)).toISOString(), url: `https://linear.app/pinewood/issue/IM-1#comment-c${n}`,
  user: { name: 'Pat Pinewood' }, botActor: null, externalUser: null, issue: { id: issueId },
});
const DESC1 = `Intro line\n\n![UAT mockup](${U.mock})\n\n![](${U.plain})\n\nplain ${U.bare} end\n\n[an archive](${U.rar})\n\n![gone](${U.gone})\n\n- first ![in a list](${U.item}) item\n\nLookalike https://uploads.linear.app.evil.test/x`;
const PROJECT_DOC = (team: string) => ({ id: `d-${team}`, title: 'Pinewood design doc', url: `https://linear.app/pinewood/document/d-${team}`, content: `# Heading\n\nBody\n\n![diagram](${U.doc})`, createdAt: '2026-01-05T09:00:00Z', updatedAt: '2026-01-06T09:00:00Z', creator: { name: 'Pat Pinewood' }, project: { id: `prj-${team}` } });
const project = (team: string) => ({ id: `prj-${team}`, name: 'Pinewood project', description: null, state: 'started', targetDate: null, url: `https://linear.app/pinewood/project/${team}` });

let app: NestFastifyApplication;
let db: Db;
let linear: LinearService;
let copier: LinearImageCopyService;
let admin: { token: string };
const rows = async (q: ReturnType<typeof sql>) => ((await db.execute(q)) as unknown as { rows: Array<Record<string, unknown>> }).rows;

interface Request { url: string; authorization: string | undefined }
let requests: Request[];
let hosts: Record<string, () => Response>;
const png = () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
const defaultHosts = (): Record<string, () => Response> => ({
  [U.mock]: png, [U.plain]: png, [U.bare]: png, [U.cmt]: png, [U.doc]: png, [U.item]: png,
  [U.gone]: () => new Response('not found', { status: 404 }),
  [U.cmtGone]: () => new Response('not found', { status: 404 }),
  [U.rar]: () => new Response(Buffer.from('Rar!\x1a\x07\x00 fake'), { status: 200, headers: { 'content-type': 'application/vnd.rar' } }),
  [U.redirecting]: () => new Response(null, { status: 302, headers: { location: CDN } }),
  [CDN]: png,
});
const transport = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, authorization: new Headers(init?.headers).get('authorization') ?? undefined });
  const handler = hosts[url];
  return handler ? handler() : new Response('unexpected', { status: 500 });
}) as typeof fetch;

interface Fixture { team: string; issues: Array<Record<string, unknown>>; comments: Array<Record<string, unknown>>; documents: Array<Record<string, unknown>> }
async function newWorkspace(team: string): Promise<string> {
  const ws = (await call(app, admin.token, 'POST', '/workspaces', { name: `Linear Import Images ${team}` })).json().id as string;
  const saved = await call(app, admin.token, 'POST', `/workspaces/${ws}/integrations/linear`, { api_key: KEY, import_options: { scope: 'all', include_history: false }, team_keys: [team] });
  expect(saved.statusCode, saved.body).toBe(201);
  return ws;
}
async function runImport(ws: string, f: Fixture): Promise<Record<string, any>> {
  linear.fetcher = makeLinearFetcher([{
    id: `team-${f.team}`, key: f.team, name: `Pinewood ${f.team}`,
    data: { labels: { nodes: [] }, cycles: { nodes: [] }, projects: { nodes: [project(f.team)] }, issues: { nodes: f.issues }, comments: f.comments, attachments: [], documents: f.documents } as never,
  }]).fetcher;
  const res = await call(app, admin.token, 'POST', `/workspaces/${ws}/integrations/linear/sync`);
  expect([201, 202], res.body.slice(0, 300)).toContain(res.statusCode);
  // The run's own summary: the response when the route waits for the run, else the run it started.
  const body = res.json() as Record<string, any>;
  return body['images'] ? body : ((await linear.settled(ws)) as Record<string, any>);
}
const documentRows = (ws: string) => rows(sql`select d.record_id, d.version, d.content from documents d join records r on r.id = d.record_id join databases db on db.id = r.database_id where db.workspace_id = ${ws} order by d.record_id`);
const commentRows = (ws: string) => rows(sql`select c.id, c.body from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = ${ws} order by c.created_at`);
const files = (ws: string) => rows(sql`select id, filename, size, mime from workspace_files where workspace_id = ${ws} order by created_at`);
const urlsIn = (v: unknown) => [...JSON.stringify(v).matchAll(/https:\/\/uploads\.linear\.app\/[^"\s)\\]+/g)].map((m) => m[0]);
const imageBlocks = (v: unknown): Array<{ url: string; caption?: string }> => {
  const out: Array<{ url: string; caption?: string }> = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n && typeof n === 'object') {
      const o = n as { type?: string; props?: { url: string; caption?: string }; children?: unknown };
      if (o.type === 'image' && o.props) out.push(o.props);
      for (const c of Object.values(o)) walk(c);
    }
  };
  walk(v);
  return out;
};

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  linear = app.get(LinearService);
  copier = app.get(LinearImageCopyService);
  copier.transport = transport;
  copier.sleep = async () => undefined;
  admin = await signUpUser(app, 'Linear Import Images Admin');
}, 180_000);
afterAll(async () => { await app.close(); });
beforeEach(() => {
  requests = [];
  hosts = defaultHosts();
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  linear.imageCopyCap = 300;
  copier.concurrency = 3;
});

describe('markdownToBlocks with copied images', () => {
  const copies = new Map([['https://uploads.linear.app/a/b', '/api/v1/files/f1']]);
  it('is exactly what it was with no copies', () => {
    const md = '# H\n\ntext ![x](https://uploads.linear.app/a/b) more\n\n- item';
    expect(markdownToBlocks(md, { images: new Map() })).toEqual(markdownToBlocks(md));
  });
  it('turns a copied image into an image block, keeps the text around it, and leaves an uncopied image as a link', () => {
    const b = markdownToBlocks('before ![alt text](https://uploads.linear.app/a/b) after ![other](https://uploads.linear.app/c/d)', { images: copies });
    expect(b.map((x) => x.type)).toEqual(['paragraph', 'image', 'paragraph']);
    expect(b[1]).toEqual({ type: 'image', props: { url: '/api/v1/files/f1', caption: 'alt text' } });
    expect(JSON.stringify(b[2])).toContain('https://uploads.linear.app/c/d');
  });
  it('puts a list item\'s image under the item, and an empty alt gives no caption', () => {
    const b = markdownToBlocks('- see ![](https://uploads.linear.app/a/b)', { images: copies });
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ type: 'bulletListItem', children: [{ type: 'image', props: { url: '/api/v1/files/f1' } }] });
    expect(b[0]!.children![0]!.props).not.toHaveProperty('caption');
  });
});

describe('the import copies the images it meets', () => {
  let ws: string;
  let summary: Record<string, any>;
  let stdout: string[];
  let reqs: Request[];
  const fixture = (): Fixture => ({
    team: 'IM',
    issues: [issue(1, DESC1), issue(2, 'No pictures here at all')],
    comments: [comment(1, 'IM-i1', `Looks right ![from a comment](${U.cmt}) thanks`), comment(2, 'IM-i1', `Gone ![nothing](${U.cmtGone})`), comment(3, 'IM-i2', 'plain comment')],
    documents: [PROJECT_DOC('IM')],
  });

  beforeAll(async () => {
    requests = []; hosts = defaultHosts();
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    ws = await newWorkspace('IM');
    const write = process.stdout.write.bind(process.stdout);
    stdout = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => { stdout.push(String(chunk)); return (write as (...a: unknown[]) => boolean)(chunk, ...rest); }) as never);
    summary = await runImport(ws, fixture());
    spy.mockRestore();
    reqs = [...requests];
  }, 120_000);

  it('writes image blocks that point at the copies, in a description, a list, a comment and a project document', async () => {
    const stored = await files(ws);
    const copyUrls = new Set(stored.map((f) => `/api/v1/files/${f['id']}`));
    const docs = await documentRows(ws);
    const all = imageBlocks(docs.map((d) => d['content']));
    // mock + plain + bare is not an image block (a bare address is rewritten in place) + item + doc
    expect(all.map((i) => i.url).every((u) => copyUrls.has(u))).toBe(true);
    expect(all.find((i) => i.caption === 'UAT mockup')).toBeTruthy();
    expect(all.find((i) => i.caption === 'in a list')).toBeTruthy();
    expect(all.find((i) => i.caption === 'diagram')).toBeTruthy();
    expect(all.length).toBe(4); // UAT mockup, the empty-alt one, in a list, diagram
    const coms = imageBlocks((await commentRows(ws)).map((c) => c['body']));
    expect(coms).toHaveLength(1);
    expect(coms[0]!.caption).toBe('from a comment');
    expect(copyUrls.has(coms[0]!.url)).toBe(true);
    // The bare address is now the copy, in place.
    expect(JSON.stringify(docs.map((d) => d['content']))).toContain('end');
  });

  it('leaves nothing but what could not be copied pointing at Linear', async () => {
    const left = urlsIn([(await documentRows(ws)).map((r) => r['content']), (await commentRows(ws)).map((r) => r['body'])]);
    expect(new Set(left)).toEqual(new Set([U.gone, U.rar, U.cmtGone]));
    expect(JSON.stringify((await documentRows(ws)).map((r) => r['content']))).toContain('https://uploads.linear.app.evil.test/x');
  });

  it('does not touch linear_description: the raw source text still holds Linear\'s own markdown', async () => {
    const dbs = (await call(app, admin.token, 'GET', `/workspaces/${ws}/databases`)).json() as Array<{ id: string; name: string }>;
    const issues = dbs.find((d) => d.name === 'Issues')!;
    const recs = (await call(app, admin.token, 'GET', `/workspaces/${ws}/databases/${issues.id}/records?limit=20`)).json().data as Array<{ title: string; values: Record<string, unknown> }>;
    const first = recs.find((r) => r.title === 'Pinewood issue 1')!;
    expect(first.values['linear_description']).toBe(DESC1);
  });

  it('keeps the original link of an image it could not copy and lists it, with why and where, in the report', () => {
    const img = summary['images'];
    expect(img).toMatchObject({ cap: 300, found: 9, copied: 6, already_done: 0, failed: 3, not_attempted: 0 });
    expect(img.stopped_because).toBeUndefined();
    const byUrl = Object.fromEntries(img.failures.map((f: { url: string; reason: string }) => [f.url, f.reason]));
    expect(byUrl).toEqual({ [U.gone]: 'not_found', [U.rar]: 'type_not_allowed', [U.cmtGone]: 'not_found' });
    const gone = img.failures.find((f: { url: string }) => f.url === U.gone);
    expect(gone).toMatchObject({ http_status: 404, places: [{ kind: 'description', database: 'Issues', record_number: expect.any(Number), record_title: 'Pinewood issue 1' }] });
    expect(img.failures.find((f: { url: string }) => f.url === U.cmtGone).places[0]).toMatchObject({ kind: 'comment', record_title: 'Pinewood issue 1' });
    expect(JSON.stringify(img)).not.toContain('?');
  });

  it('still completes the import, and the same report is what the integration page reads', async () => {
    expect(summary).toMatchObject({ issues: 2, comments: { fetched: 3, created: 3 } });
    const cfg = (await call(app, admin.token, 'GET', `/workspaces/${ws}/integrations/linear`)).json();
    expect(cfg.sync.last_error).toBeNull();
    expect(cfg.sync.images).toMatchObject({ found: 9, copied: 6, failed: 3, not_attempted: 0 });
    expect(cfg.sync.images.failures).toHaveLength(3);
  });

  it('asked Linear for each distinct image once, with the key, only at the upload host', () => {
    const asked = reqs.map((r) => r.url).sort();
    expect(asked).toEqual([U.mock, U.plain, U.bare, U.rar, U.gone, U.item, U.cmt, U.cmtGone, U.doc].sort());
    for (const r of reqs) { expect(new URL(r.url).hostname).toBe('uploads.linear.app'); expect(r.authorization).toBe(KEY); }
  });

  it('stored one file per copied image, under the editor image limits', async () => {
    const stored = await files(ws);
    expect(stored).toHaveLength(6);
    expect(stored.every((f) => f['mime'] === 'image/png' && Number(f['size']) === PNG.length)).toBe(true);
  });

  it('notified nobody and fired no automation', async () => {
    expect(Number((await rows(sql`select count(*)::int n from notifications where workspace_id = ${ws}`))[0]!['n'])).toBe(0);
    expect(Number((await rows(sql`select count(*)::int n from automation_runs ar where ar.workspace_id = ${ws}`))[0]!['n'])).toBe(0);
    const comments = await rows(sql`select mentions, source from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = ${ws}`);
    expect(comments.every((c) => c['source'] === 'automation' && JSON.stringify(c['mentions']) === '[]')).toBe(true);
  });

  it('is audited with counts only', async () => {
    const [ev] = await rows(sql`select payload from activity_events where workspace_id = ${ws} and type = 'linear_images.copied'`);
    expect(ev!['payload']).toMatchObject({ images_found: 9, images_copied: 6, images_failed: 3 });
    expect(JSON.stringify(ev!['payload'])).not.toMatch(/uploads\.linear|Pinewood|\/api\/v1\/files/);
  });

  it('never put the key in a log line, the report, the status, a file name, a document or a comment', async () => {
    expect(stdout.join('')).not.toContain(KEY);
    expect(JSON.stringify(summary)).not.toContain(KEY);
    expect(JSON.stringify((await call(app, admin.token, 'GET', `/workspaces/${ws}/integrations/linear`)).json())).not.toContain(KEY);
    expect(JSON.stringify([await files(ws), await documentRows(ws), await commentRows(ws), await rows(sql`select payload from activity_events where workspace_id = ${ws}`)])).not.toContain(KEY);
  });

  describe('importing the same team again', () => {
    it('changes nothing, stores nothing and asks Linear for nothing (not even for the image that failed)', async () => {
      const before = { files: JSON.stringify(await files(ws)), docs: JSON.stringify(await documentRows(ws)), coms: JSON.stringify(await commentRows(ws)) };
      requests = [];
      const again = await runImport(ws, fixture());
      expect(requests).toEqual([]);
      expect(again['images']).toMatchObject({ found: 0, copied: 0, failed: 0, not_attempted: 0 });
      expect({ files: JSON.stringify(await files(ws)), docs: JSON.stringify(await documentRows(ws)), coms: JSON.stringify(await commentRows(ws)) }).toEqual(before);
      // the page keeps the list of what is still on Linear through a run that met no images
      const cfg = (await call(app, admin.token, 'GET', `/workspaces/${ws}/integrations/linear`)).json();
      expect(cfg.sync.images).toMatchObject({ found: 9, failed: 3 });
    });

    it('reuses an existing copy of an address for a NEW issue (no fetch, no second file), and a redirect never carries the key to another host', async () => {
      const filesBefore = (await files(ws)).length;
      requests = [];
      const f = fixture();
      f.issues.push(issue(4, `Shared ![mock](${U.mock})\n\n![moves](${U.redirecting})`));
      const r = await runImport(ws, f);
      expect(r['images']).toMatchObject({ found: 2, copied: 1, already_done: 1, failed: 0 });
      expect(requests.map((x) => x.url)).not.toContain(U.mock);
      expect((await files(ws)).length).toBe(filesBefore + 1);
      expect(requests.find((x) => x.url === U.redirecting)!.authorization).toBe(KEY);
      const toCdn = requests.find((x) => x.url === CDN)!;
      expect(toCdn, 'the CDN was asked').toBeTruthy();
      expect(toCdn.authorization, 'the CDN never receives the Linear key').toBeUndefined();
      expect(JSON.stringify(r)).not.toContain('SIGNED');
    });
  });
});

describe('the cap on one import', () => {
  it('fetches at most the cap, leaves the rest as Linear links, and reports each as not_attempted with where', async () => {
    const team = 'CP';
    const ws = await newWorkspace(team);
    const addr = [1, 2, 3, 4].map((n) => up(`cap-${n}`));
    for (const a of addr) hosts[a] = png;
    linear.imageCopyCap = 2;
    const r = await runImport(ws, { team, issues: addr.map((a, i) => issue(i + 1, `![n](${a})`, team)), comments: [], documents: [] });
    expect(r['images']).toMatchObject({ cap: 2, found: 4, copied: 2, not_attempted: 2, failed: 0, stopped_because: 'cap' });
    expect(requests).toHaveLength(2);
    const left = urlsIn((await documentRows(ws)).map((d) => d['content']));
    expect(left.sort()).toEqual(addr.slice(2).sort());
    expect(r['images'].failures.map((f: { reason: string }) => f.reason)).toEqual(['not_attempted', 'not_attempted']);
    expect(r['images'].failures[0].places[0]).toMatchObject({ kind: 'description', database: 'Issues' });
    expect(r['warnings'].join(' ')).toContain('not tried');
    // the repair finishes what the cap left
    const repaired = await call(app, admin.token, 'POST', `/workspaces/${ws}/integrations/linear/images/copy`);
    expect(repaired.json().counts).toMatchObject({ found: 2, copied: 2, failed: 0 });
    expect(urlsIn((await documentRows(ws)).map((d) => d['content']))).toEqual([]);
  });

  it('an image that already has a copy does not use the cap', async () => {
    const team = 'CQ';
    const ws = await newWorkspace(team);
    const a = up('cq-1'); const b = up('cq-2');
    hosts[a] = png; hosts[b] = png;
    linear.imageCopyCap = 1;
    const r1 = await runImport(ws, { team, issues: [issue(1, `![a](${a})`, team)], comments: [], documents: [] });
    expect(r1['images']).toMatchObject({ copied: 1, not_attempted: 0 });
    const r2 = await runImport(ws, { team, issues: [issue(1, `![a](${a})`, team), issue(2, `![a again](${a})\n\n![b](${b})`, team)], comments: [], documents: [] });
    expect(r2['images']).toMatchObject({ already_done: 1, copied: 1, not_attempted: 0 });
  });
});

describe('a rejected key', () => {
  it('stops asking after three rejections and reports the rest as not_attempted', async () => {
    const team = 'KR';
    const ws = await newWorkspace(team);
    const many = Array.from({ length: 8 }, (_, i) => up(`rejected-${i}`));
    for (const u of many) hosts[u] = () => new Response('no', { status: 401 });
    copier.concurrency = 1;
    const r = await runImport(ws, { team, issues: many.map((u, i) => issue(i + 1, `![x](${u})`, team)), comments: [], documents: [] });
    expect(requests.length).toBeLessThanOrEqual(3);
    expect(r['images']).toMatchObject({ found: 8, failed: 3, not_attempted: 5, stopped_because: 'linear_key_rejected' });
    expect(r['issues']).toBe(8); // the import itself finished
    expect(urlsIn((await documentRows(ws)).map((d) => d['content'])).sort()).toEqual([...many].sort());
  });
});
