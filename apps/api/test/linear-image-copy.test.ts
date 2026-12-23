import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { authed, signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import { makeLinearFetcher, manyIssues } from './helpers/linear-fake';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { LinearService } from '../src/integrations/linear.service';
import { LinearImageCopyService } from '../src/integrations/linear-image-copy.service';

/**
 * Ticket #1478 part 1 - copy the images a cut-over team still holds as uploads.linear.app addresses into StoryOS.
 *
 * THE TEXT UNDER TEST IS WHAT THE REAL IMPORTER WROTE: the issues, comments and project documents below go through the importer (a
 * hand-written fake of Linear's GraphQL, helpers/linear-fake.ts and linear-attachments-fake.ts), not into a hand-built fixture, so the
 * shapes the repair has to read are the shapes the importer really produces. THE LINEAR UPLOAD HOST IS A FAKE TRANSPORT: nothing here
 * proves what the live uploads host answers. The Linear key is built at runtime and is fake; every record is fake Pinewood data.
 *
 * Every attack runs as the attacker and the check is what each host RECEIVED and what the text and the database ended up holding.
 */
const KEY = ['lin', 'api', randomUUID().replaceAll('-', '')].join('_');
const TEAM = { id: 'team-img', key: 'IM', name: 'Pinewood Images' };
const OLD = '2020-01-01T00:00:00.000Z';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const up = (name: string) => `https://uploads.linear.app/pinewood/${name}/img`;
const U = { mock: up('mockup'), plain: up('plain'), bare: up('bare'), second: up('second'), cmt: up('comment'), doc: up('project-doc'), gone: up('gone'), big: up('big'), rar: up('report'), denied: up('denied'), shared: up('shared') };

const issue = (n: number, description: string | null) => ({ ...manyIssues(1)[0]!, id: `i${n}`, identifier: `IM-${n}`, title: `Pinewood issue ${n}`, description, updatedAt: OLD });
const comment = (n: number, issueId: string, body: string) => ({
  id: `c${n}`, body, createdAt: new Date(Date.UTC(2026, 8, 14, 10, 0, n)).toISOString(), url: `https://linear.app/pinewood/issue/IM-1#comment-c${n}`,
  user: { name: 'Pat Pinewood' }, botActor: null, externalUser: null, issue: { id: issueId },
});
const DESCRIPTIONS = {
  i1: `Intro line\n\n![UAT mockup](${U.mock})\n\n![](${U.plain})\n\nplain https://uploads.linear.app/pinewood/bare/img end\n\n[an archive](${U.rar})\n\nLookalikes: https://uploads.linear.app.evil.test/x and [link](https://example.com/pic.png) and [dup](${U.shared})`,
  i2: `Second issue\n\n![shared](${U.shared})\n\n![gone](${U.gone})\n\n![big](${U.big})\n\n![nope](${U.denied})`,
  i3: 'No pictures here at all',
};
const COMMENTS = [comment(1, 'i1', `Looks right ![from a comment](${U.cmt}) thanks`), comment(2, 'i3', 'plain comment')];
const PROJECT_DOC = { id: 'd1', title: 'Pinewood design doc', url: 'https://linear.app/pinewood/document/d1', content: `# Heading\n\nBody\n\n![diagram](${U.doc})\n\n![shared](${U.shared})`, createdAt: '2026-01-05T09:00:00Z', updatedAt: '2026-01-06T09:00:00Z', creator: { name: 'Pat Pinewood' }, project: { id: 'prj-1' } };

let app: NestFastifyApplication;
let db: Db;
let svc: LinearImageCopyService;
let admin: { token: string };
let member: { token: string };
let ws: string;
const asAdmin = (method: string, url: string, payload?: unknown) => call(app, admin.token, method, url, payload);
const rows = async (q: ReturnType<typeof sql>) => ((await db.execute(q)) as unknown as { rows: Array<Record<string, unknown>> }).rows;

/** What the fake upload host was asked, and what it answers. */
interface Request { url: string; authorization: string | undefined; method?: string }
let requests: Request[];
let hosts: Record<string, () => Response>;
let during: Record<string, () => Promise<void>>;
const png = () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
const defaultHosts = (): Record<string, () => Response> => ({
  [U.mock]: png, [U.plain]: png, [U.bare]: png, [U.second]: png, [U.cmt]: png, [U.doc]: png, [U.shared]: png,
  [U.gone]: () => new Response('not found', { status: 404 }),
  [U.denied]: () => new Response('no', { status: 403 }),
  [U.rar]: () => new Response(Buffer.from('Rar!\x1a\x07\x00 fake'), { status: 200, headers: { 'content-type': 'application/vnd.rar' } }),
  [U.big]: () => new Response(new Uint8Array(11 * 1024 * 1024), { status: 200, headers: { 'content-type': 'image/png' } }),
});
const transport = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, authorization: new Headers(init?.headers).get('authorization') ?? undefined, method: init?.method });
  await during[url]?.();
  const handler = hosts[url];
  return handler ? handler() : new Response('unexpected', { status: 500 });
}) as typeof fetch;

const idsOf = async () => {
  const issues = (await asAdmin('GET', `/workspaces/${ws}/databases`)).json().find((d: { name: string }) => d.name === 'Issues') as { id: string };
  const recs = (await asAdmin('GET', `/workspaces/${ws}/databases/${issues.id}/records?limit=20`)).json().data as Array<{ id: string; title: string }>;
  return { dbId: issues.id, byTitle: (t: string) => recs.find((r) => r.title === t)!.id };
};
const docOf = async (dbId: string, rec: string) => (await asAdmin('GET', `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`)).json() as { content: unknown[]; version: number };
const commentRows = async () => rows(sql`select c.id, c.body, c.edited_at, c.updated_at from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = ${ws} order by c.created_at`);
const files = async () => rows(sql`select id, filename, size, mime from workspace_files where workspace_id = ${ws} order by created_at`);
const documentRows = async () => rows(sql`select d.record_id, d.version, d.content from documents d join records r on r.id = d.record_id join databases db on db.id = r.database_id where db.workspace_id = ${ws} order by d.record_id`);
const dryRun = () => asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`);
const copy = (payload?: unknown) => asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/copy`, payload);
const urlsIn = (v: unknown) => [...JSON.stringify(v).matchAll(/https:\/\/uploads\.linear\.app\/[^"\s)\\]+/g)].map((m) => m[0]);

async function importFresh() {
  const linear = app.get(LinearService);
  // Part 2 copies images DURING the import; this suite starts from what an import leaves when it could not (cap 0: every image is not_attempted, so the text keeps its Linear links).
  linear.imageCopyCap = 0;
  linear.fetcher = makeLinearFetcher([{
    ...TEAM,
    data: {
      labels: { nodes: [] }, cycles: { nodes: [] },
      projects: { nodes: [{ id: 'prj-1', name: 'Pinewood project', description: null, state: 'started', targetDate: null, url: 'https://linear.app/pinewood/project/p1' }] },
      issues: { nodes: [issue(1, DESCRIPTIONS.i1), issue(2, DESCRIPTIONS.i2), issue(3, DESCRIPTIONS.i3)] },
      comments: COMMENTS, attachments: [], documents: [PROJECT_DOC],
    } as never,
  }]).fetcher;
  const res = await asAdmin('POST', `/workspaces/${ws}/integrations/linear/sync`);
  expect(res.statusCode, res.body).toBe(201);
}

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  svc = app.get(LinearImageCopyService);
  svc.transport = transport;
  svc.maxFileBytes = 10 * 1024 * 1024; // this suite is about pictures: it keeps the image-era 10 MB so its 11 MB fixture is still 'too large' (the file limit is tested in linear-file-copy.test.ts)
  svc.sleep = async () => undefined;
  admin = await signUpUser(app, 'Linear Images Admin');
  ws = (await asAdmin('POST', '/workspaces', { name: 'Linear Images WS' })).json().id;
  member = await joinAs(app, admin.token, ws, 'Linear Images Member', 'member');
  expect((await asAdmin('POST', `/workspaces/${ws}/integrations/linear`, { api_key: KEY, import_options: { scope: 'all', include_history: true }, team_keys: ['IM'] })).statusCode).toBe(201);
  await importFresh();
}, 180_000);
afterAll(async () => { await app.close(); });
beforeEach(() => {
  requests = [];
  hosts = defaultHosts();
  during = {};
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('what the importer left behind (the premise)', () => {
  it('descriptions, a comment and a project document all hold uploads.linear.app addresses', async () => {
    const all = JSON.stringify([...(await documentRows()).map((r) => r['content']), ...(await commentRows()).map((r) => r['body'])]);
    for (const u of [U.mock, U.plain, U.bare, U.cmt, U.doc, U.gone]) expect(all, u).toContain(u);
  });
});

describe('the dry run writes nothing and downloads nothing', () => {
  it('counts the images and where they are, and changes no document, comment or file', async () => {
    const before = { docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()), files: (await files()).length };
    const res = await dryRun();
    expect(res.statusCode, res.body).toBe(200);
    const r = res.json();
    expect(r.dry_run).toBe(true);
    // Distinct addresses: mock plain bare pdf shared (in three places, counted once) gone big denied cmt doc = 10. The lookalike host is not one.
    expect(r.counts).toMatchObject({ found: 10, copied: 10, already_done: 0, failed: 0, descriptions_rewritten: 0, comments_rewritten: 0 });
    expect(r.counts.places).toBe(4); // i1 + i2 descriptions, the project document, and the one comment
    // Ticket #1514: a dry run now asks the upload host for each file's headers (HEAD, no body): it downloads and stores nothing.
    expect(new Set(requests.map((x) => x.url)).size).toBe(10);
    expect(requests.every((x) => x.method === 'HEAD' || x.method === 'GET'), 'headers only (a refused HEAD falls back to a one-byte GET)').toBe(true);
    expect({ docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()), files: (await files()).length }).toEqual(before);
    expect((await rows(sql`select 1 from activity_events where workspace_id = ${ws} and type = 'linear_images.copied'`)).length, 'a dry run is not audited as a copy').toBe(0);
  });

  it('is an admin route: a member is refused both, and so is nobody', async () => {
    for (const path of ['dry-run', 'copy']) {
      expect((await call(app, member.token, 'POST', `/workspaces/${ws}/integrations/linear/images/${path}`)).statusCode, path).toBe(403);
      expect((await call(app, null, 'POST', `/workspaces/${ws}/integrations/linear/images/${path}`)).statusCode, path).toBe(401);
    }
    expect(requests).toEqual([]);
  });

  it('refuses a body it does not know', async () => {
    expect((await copy({ limit: 0 })).statusCode).toBe(400);
    expect((await copy({ limit: 5, dry_run: false })).statusCode).toBe(400);
    expect(requests).toEqual([]);
  });
});

describe('the cut-over screen can tell there is something to copy', () => {
  it('shows an admin how many descriptions and comments in the team space still hold Linear-hosted images; a member sees no such field', async () => {
    const asA = (await asAdmin('GET', `/workspaces/${ws}/linear/ownership`)).json().data[0];
    expect(asA.team_key).toBe('IM');
    expect(asA.linear_hosted_images).toEqual({ descriptions: 3, comments: 1 });
    const asM = (await call(app, member.token, 'GET', `/workspaces/${ws}/linear/ownership`)).json().data[0];
    expect(asM).not.toHaveProperty('linear_hosted_images');
  });
});

describe('the real run', () => {
  let runRequests: Request[];
  let before: { docs: Array<Record<string, unknown>>; coms: Array<Record<string, unknown>>; notifications: number };
  let report: { counts: Record<string, number>; failures: Array<{ url: string; reason: string; http_status?: number; places: Array<{ kind: string; record_id: string }> }>; complete: boolean };

  beforeAll(async () => {
    before = { docs: await documentRows(), coms: await commentRows(), notifications: Number((await rows(sql`select count(*)::int n from notifications where workspace_id = ${ws}`))[0]!['n']) };
    requests = []; hosts = defaultHosts(); during = {};
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const res = await copy();
    expect(res.statusCode, res.body).toBe(200);
    report = res.json();
    runRequests = [...requests];
  });

  it('copies every image it can, in descriptions, a comment and a project document, and reports the rest', () => {
    // 10 found. Copied: mock plain bare shared cmt doc = 6. Failed: gone (404), big (too large), denied (403), pdf (a type not on the allow-list) = 4.
    expect(report.counts.found).toBe(10);
    expect(report.counts.copied! + report.counts.already_done! + report.counts.failed!).toBe(report.counts.found);
    expect(report.counts.copied).toBe(6);
    expect(report.counts.failed).toBe(4);
    expect(report.counts.not_attempted).toBe(0);
    expect(report.complete).toBe(true);
  });

  it('lists each image it could not copy, with the reason, the place and no query token', () => {
    const byReason = Object.fromEntries(report.failures.map((f) => [f.url, f.reason]));
    expect(byReason).toEqual({ [U.gone]: 'not_found', [U.big]: 'too_large', [U.denied]: 'forbidden', [U.rar]: 'type_not_allowed' });
    expect(report.failures.find((f) => f.url === U.gone)).toMatchObject({ http_status: 404, places: [{ kind: 'description' }] });
    expect(JSON.stringify(report)).not.toContain('?');
  });

  it('stored each image once, as an editor image of this workspace, under the editor image limits', async () => {
    const stored = await files();
    expect(stored).toHaveLength(6);
    expect(stored.every((f) => f['mime'] === 'image/png' && Number(f['size']) === PNG.length)).toBe(true);
    // the same image shown in three places is one file
    expect(runRequests.filter((r) => r.url === U.shared)).toHaveLength(1);
  });

  it('rewrote ONLY the address: every other byte of every document and comment is as it was', async () => {
    const stored = await files();
    const copyOf = new Map<string, string>();
    for (const f of stored) copyOf.set(String(f['filename']).split('-')[1]!, `/api/v1/files/${f['id']}`);
    const { linearUploadKey } = await import('../src/integrations/linear-image-urls');
    const swap = (json: string) => {
      let out = json;
      for (const u of [U.mock, U.plain, U.bare, U.shared, U.cmt, U.doc, U.second]) { const c = copyOf.get(linearUploadKey(u)); if (c) out = out.replaceAll(u, c); }
      return out;
    };
    const after = { docs: await documentRows(), coms: await commentRows() };
    // A document: the content, as the importer wrote it, with the six addresses swapped by hand IS the content now. Same keys, same order.
    for (const b of before.docs) {
      const a = after.docs.find((d) => d['record_id'] === b['record_id'])!;
      expect(JSON.stringify(a['content']), String(b['record_id'])).toBe(swap(JSON.stringify(b['content'])));
    }
    for (const b of before.coms) {
      const a = after.coms.find((c) => c['id'] === b['id'])!;
      expect(JSON.stringify(a['body'])).toBe(swap(JSON.stringify(b['body'])));
    }
  });

  it('left alone the addresses it could not copy, the lookalike host, the other host, and the archive', async () => {
    const left = urlsIn([(await documentRows()).map((r) => r['content']), (await commentRows()).map((r) => r['body'])]);
    expect(new Set(left)).toEqual(new Set([U.gone, U.big, U.denied, U.rar]));
    expect(JSON.stringify((await documentRows()).map((r) => r['content']))).toContain('https://uploads.linear.app.evil.test/x');
    expect(JSON.stringify((await documentRows()).map((r) => r['content']))).toContain('https://example.com/pic.png');
    expect(runRequests.map((r) => r.url)).not.toContain('https://uploads.linear.app.evil.test/x');
    expect(runRequests.map((r) => r.url)).not.toContain('https://example.com/pic.png');
  });

  it('sent the Linear key to uploads.linear.app, on every request, and to nobody else', () => {
    expect(runRequests.length).toBeGreaterThan(0);
    for (const r of runRequests) {
      expect(new URL(r.url).hostname).toBe('uploads.linear.app');
      expect(r.authorization).toBe(KEY);
    }
  });

  it('is not an edit by a person: nobody is notified, a comment is not marked edited and keeps its time, a document keeps its history', async () => {
    expect(Number((await rows(sql`select count(*)::int n from notifications where workspace_id = ${ws}`))[0]!['n'])).toBe(before.notifications);
    const cmt = (await commentRows()).find((c) => JSON.stringify(c['body']).includes('from a comment'))!;
    const was = before.coms.find((c) => c['id'] === cmt['id'])!;
    expect(cmt['edited_at']).toBeNull();
    expect(new Date(String(cmt['updated_at'])).getTime()).toBe(new Date(String(was['updated_at'])).getTime());
    const rewritten = (await documentRows()).filter((d) => Number(d['version']) === Number(before.docs.find((b) => b['record_id'] === d['record_id'])!['version']) + 1);
    expect(rewritten).toHaveLength(3);
    expect(Number((await rows(sql`select count(*)::int n from document_versions where workspace_id = ${ws}`))[0]!['n'])).toBeGreaterThanOrEqual(3);
    expect((await rows(sql`select 1 from activity_events where workspace_id = ${ws} and type = 'document.edited' and source = 'import'`)).length).toBeGreaterThanOrEqual(3);
  });

  it('the copies load without a Linear sign-in (the editor image address)', async () => {
    const stored = await files();
    const res = await app.inject({ method: 'GET', url: `/api/v1/files/${stored[0]!['id']}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
  });

  it('is audited with counts only: no address, no title, no key', async () => {
    const [ev] = await rows(sql`select actor_id, payload from activity_events where workspace_id = ${ws} and type = 'linear_images.copied'`);
    expect(ev).toBeTruthy();
    expect(ev!['payload']).toMatchObject({ images_found: 10, images_copied: 6, images_failed: 4, complete: true, failures_by_reason: { not_found: 1, too_large: 1, forbidden: 1, type_not_allowed: 1 } });
    expect(JSON.stringify(ev!['payload'])).not.toMatch(/uploads\.linear|Pinewood|\/api\/v1\/files/);
    const log = JSON.stringify((await asAdmin('GET', `/workspaces/${ws}/audit-log?limit=50`)).json());
    expect(log).toContain('linear_images.copied');
    expect(log).not.toContain(KEY);
  });

  it('never put the key in the report, a file name, a document or a comment', async () => {
    expect(JSON.stringify(report)).not.toContain(KEY);
    expect(JSON.stringify([await files(), await documentRows(), await commentRows()])).not.toContain(KEY);
  });

  it('the cut-over count is down to what could not be copied', async () => {
    expect((await asAdmin('GET', `/workspaces/${ws}/linear/ownership`)).json().data[0].linear_hosted_images).toEqual({ descriptions: 2, comments: 0 });
  });
});

describe('running it again', () => {
  it('is a no-op for what is done: nothing new is stored, no document or comment is written again, and the failures are listed again', async () => {
    const before = { files: (await files()).length, docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()) };
    requests = [];
    const res = await copy();
    expect(res.statusCode, res.body).toBe(200);
    const r = res.json();
    expect(r.counts).toMatchObject({ found: 4, copied: 0, failed: 4, descriptions_rewritten: 0, comments_rewritten: 0 });
    expect(r.failures.map((f: { url: string }) => f.url).sort()).toEqual([U.big, U.denied, U.gone, U.rar].sort());
    expect(requests.map((x) => x.url).sort(), 'only the four unfinished images are asked for again').toEqual([U.big, U.denied, U.gone, U.rar].sort());
    expect({ files: (await files()).length, docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()) }).toEqual(before);
  });

  it('after a partial failure, completes the rest: the image that failed before is copied now, and nothing else is stored again', async () => {
    const filesBefore = (await files()).length;
    hosts[U.gone] = png; // Linear can serve it now
    requests = [];
    const r = (await copy()).json();
    expect(r.counts).toMatchObject({ found: 4, copied: 1, failed: 3 });
    expect((await files()).length).toBe(filesBefore + 1);
    expect(JSON.stringify((await documentRows()).map((d) => d['content']))).not.toContain(U.gone);
  });

  it('reuses a copy that was stored but never written into the text (a crash between the two), instead of storing it twice', async () => {
    // Put one rewritten address back, as a person restoring an older version of the description would.
    const { dbId, byTitle } = await idsOf();
    const rec = byTitle('Pinewood issue 2');
    const current = await docOf(dbId, rec);
    const restored = JSON.parse(JSON.stringify(current.content).replaceAll(/\/api\/v1\/files\/[0-9a-f-]{36}/g, U.shared));
    expect(JSON.stringify(restored)).toContain(U.shared);
    const put = await asAdmin('PUT', `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`, { content: restored, expected_version: current.version });
    expect(put.statusCode, put.body).toBe(200);
    const filesBefore = (await files()).length;
    requests = [];
    const r = (await copy()).json();
    expect(r.counts.already_done).toBeGreaterThanOrEqual(1);
    expect(r.counts.copied).toBe(0);
    expect(requests.map((x) => x.url)).not.toContain(U.shared);
    expect((await files()).length).toBe(filesBefore);
    expect(JSON.stringify((await docOf(dbId, rec)).content)).not.toContain(U.shared);
  });
});

describe('a person editing while the copy runs is never overwritten', () => {
  it('leaves that place as the person left it, says so, and finishes it on the next run', async () => {
    // New project document with one image; a person edits it WHILE its image is being fetched.
    const { dbId, byTitle } = await idsOf();
    const rec = byTitle('Pinewood issue 3');
    const base = await docOf(dbId, rec);
    const withImage = [...(base.content ?? []), { type: 'paragraph', content: [{ type: 'link', href: U.second, content: [{ type: 'text', text: 'late image', styles: {} }] }] }];
    expect((await asAdmin('PUT', `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`, { content: withImage, expected_version: base.version })).statusCode).toBe(200);
    let personsEdit: unknown;
    during[U.second] = async () => {
      const cur = await docOf(dbId, rec);
      personsEdit = [...cur.content, { type: 'paragraph', content: [{ type: 'text', text: 'a person typed this', styles: {} }] }];
      const res = await asAdmin('PUT', `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`, { content: personsEdit, expected_version: cur.version });
      expect(res.statusCode, res.body).toBe(200);
    };
    const r = (await copy()).json();
    expect(r.counts.places_not_updated).toBe(1);
    expect(r.complete).toBe(false);
    const now = await docOf(dbId, rec);
    expect(JSON.stringify(now.content)).toContain('a person typed this');
    expect(JSON.stringify(now.content), "the person's text still points at Linear; the copy was kept").toContain(U.second);
    during = {};
    const again = (await copy()).json();
    expect(again.counts.already_done).toBeGreaterThanOrEqual(1);
    const final = await docOf(dbId, rec);
    expect(JSON.stringify(final.content)).not.toContain(U.second);
    expect(JSON.stringify(final.content)).toContain('a person typed this');
  });
});

describe('a redirect never carries the key to another host', () => {
  it('follows a redirect from the upload host to a CDN without the key, and keeps the image', async () => {
    const { dbId, byTitle } = await idsOf();
    const rec = byTitle('Pinewood issue 3');
    const cur = await docOf(dbId, rec);
    const redirecting = up('redirecting');
    const cdn = 'https://cdn.pinewood-fake.test/signed/xyz?token=SIGNED';
    hosts[redirecting] = () => new Response(null, { status: 302, headers: { location: cdn } });
    hosts[cdn] = png;
    expect((await asAdmin('PUT', `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`, { content: [...cur.content, { type: 'paragraph', content: [{ type: 'link', href: redirecting, content: [] }] }], expected_version: cur.version })).statusCode).toBe(200);
    requests = [];
    const report = (await copy({ limit: 500 })).json();
    expect(requests.find((r) => r.url === redirecting)!.authorization).toBe(KEY);
    const toCdn = requests.find((r) => r.url === cdn)!;
    expect(toCdn, 'the CDN was asked').toBeTruthy();
    expect(toCdn.authorization, 'the CDN never receives the Linear key').toBeUndefined();
    expect(JSON.stringify(requests.filter((r) => r.url !== redirecting && new URL(r.url).hostname !== 'uploads.linear.app'))).not.toContain(KEY);
    expect(JSON.stringify(report)).not.toContain('SIGNED');
  });
});

describe('a comment edited while the copy runs is never overwritten', () => {
  it('leaves the comment as its author left it, says so, and finishes it on the next run', async () => {
    const late = up('comment-late');
    hosts[late] = png;
    const [row] = await rows(sql`select c.id, c.body from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = ${ws} order by c.created_at limit 1`);
    const body = row!['body'] as { format: string; doc: unknown[] };
    const withLate = { ...body, doc: [...body.doc, { type: 'paragraph', content: [{ type: 'link', href: late, content: [{ type: 'text', text: 'late', styles: {} }] }] }] };
    await db.execute(sql`update comments set body = ${JSON.stringify(withLate)}::jsonb where id = ${row!['id'] as string}`);
    const edited = { ...withLate, doc: [...withLate.doc, { type: 'paragraph', content: [{ type: 'text', text: 'the author typed this meanwhile', styles: {} }] }] };
    during[late] = async () => { await db.execute(sql`update comments set body = ${JSON.stringify(edited)}::jsonb where id = ${row!['id'] as string}`); };
    const r = (await copy()).json();
    expect(r.counts.places_not_updated).toBe(1);
    expect(r.complete).toBe(false);
    const now = JSON.stringify((await commentRows()).find((c) => c['id'] === row!['id'])!['body']);
    expect(now).toContain('the author typed this meanwhile');
    expect(now, 'their text was not replaced by ours').toContain(late);
    during = {};
    const again = (await copy()).json();
    expect(again.counts.comments_rewritten).toBe(1);
    const final = JSON.stringify((await commentRows()).find((c) => c['id'] === row!['id'])!['body']);
    expect(final).toContain('the author typed this meanwhile');
    expect(final).not.toContain(late);
  });
});

describe('limits and the key', () => {
  it('does at most `limit` images a call and says it is not complete', async () => {
    const { dbId, byTitle } = await idsOf();
    const rec = byTitle('Pinewood issue 3');
    const cur = await docOf(dbId, rec);
    const extra = ['a', 'b', 'c'].map((n) => ({ type: 'paragraph', content: [{ type: 'link', href: up(`limit-${n}`), content: [] }] }));
    hosts[up('limit-a')] = hosts[up('limit-b')] = hosts[up('limit-c')] = png;
    expect((await asAdmin('PUT', `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`, { content: [...cur.content, ...extra], expected_version: cur.version })).statusCode).toBe(200);
    requests = [];
    const first = (await copy({ limit: 2 })).json();
    expect(first.counts.not_attempted).toBeGreaterThanOrEqual(1);
    expect(first.complete).toBe(false);
    expect(first.stopped_because).toBe('limit');
    // The four images Linear will never serve stay in the list and would use every call's `limit`: `next_offset` is what steps past them.
    expect(first.next_offset).toBeGreaterThanOrEqual(0);
    let guard = 0;
    for (let r = first; !r.complete && guard++ < 10; ) r = (await copy({ limit: 2, offset: r.next_offset })).json();
    expect(guard, 'it finished in a few calls').toBeLessThan(10);
    expect(JSON.stringify((await docOf(dbId, rec)).content)).not.toContain('limit-');
  });

  it('a real run with no Linear key stored is refused; a dry run still answers', async () => {
    const other = await signUpUser(app, 'No Key Admin');
    const ws2 = (await call(app, other.token, 'POST', '/workspaces', { name: 'No Key WS' })).json().id;
    const res = await call(app, other.token, 'POST', `/workspaces/${ws2}/integrations/linear/images/copy`);
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('Linear API key');
    const dry = await call(app, other.token, 'POST', `/workspaces/${ws2}/integrations/linear/images/dry-run`);
    expect(dry.statusCode).toBe(200);
    expect(dry.json()).toMatchObject({ dry_run: true, linear_connected: false, counts: { found: 0 } });
  });
});

describe('a rejected key', () => {
  it('stops after three rejections of the key instead of asking for every image', async () => {
    const { dbId, byTitle } = await idsOf();
    const rec = byTitle('Pinewood issue 3');
    const cur = await docOf(dbId, rec);
    const many = Array.from({ length: 8 }, (_, i) => up(`denied-key-${i}`));
    for (const u of many) hosts[u] = () => new Response('no', { status: 401 });
    const content = [...cur.content, ...many.map((u) => ({ type: 'paragraph', content: [{ type: 'link', href: u, content: [] }] }))];
    expect((await asAdmin('PUT', `/workspaces/${ws}/databases/${dbId}/records/${rec}/document`, { content, expected_version: cur.version })).statusCode).toBe(200);
    svc.concurrency = 1;
    requests = [];
    const r = (await copy()).json();
    svc.concurrency = 3;
    expect(r.stopped_because).toBe('linear_key_rejected');
    expect(r.complete).toBe(false);
    expect(requests.filter((x) => many.includes(x.url)).length).toBeLessThanOrEqual(3);
  });
});
