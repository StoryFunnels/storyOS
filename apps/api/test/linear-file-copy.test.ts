import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import { makeLinearFetcher, manyIssues } from './helpers/linear-fake';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { env } from '../src/config/env';
import { LinearService } from '../src/integrations/linear.service';
import { LinearImageCopyService } from '../src/integrations/linear-image-copy.service';
import { clampImportedFileLimit, FilesService, IMPORTED_FILE_HARD_CEILING_BYTES } from '../src/files/files.service';
import { getStorage } from '../src/attachments/storage';

/**
 * Ticket #1514 - the Linear copy takes FILES too: screen recordings, PDFs, documents, and pictures over 10 MB. Same rules as ticket #1478
 * (the key goes only to uploads.linear.app, safe to run again, a report of what failed), plus: the type is decided by the BYTES against an
 * allow-list, a file is read as a STREAM and never held in memory, and nothing that a browser could run as a page is ever served as one.
 *
 * THE TEXT UNDER TEST IS WHAT THE REAL IMPORTER WROTE (the same fake of Linear's GraphQL as the image suite). THE LINEAR UPLOAD HOST IS A FAKE
 * TRANSPORT: nothing here proves what the live uploads host answers. The Linear key is built at runtime and is fake; every record is fake Pinewood
 * data. SIZES USED: the mp4 is 12 MiB (over the editor image's 10 MiB, under any file limit); the file limit in the main suite is 40 MiB and the
 * over-limit file is 60 MiB; the streaming suite runs at the DEFAULT limit (250 MiB) with a 200 MiB file that copies and a 300 MiB one that does not.
 */
const KEY = ['lin', 'api', randomUUID().replaceAll('-', '')].join('_');
const TEAM = { id: 'team-files', key: 'FL', name: 'Pinewood Files' };
const OLD = '2020-01-01T00:00:00.000Z';
const MIB = 1024 * 1024;
const LIMIT = 40 * MIB;
const up = (name: string) => `https://uploads.linear.app/pinewood/${name}/file`;
const U = {
  mp4: up('recording'), pdf: up('spec'), webm: up('clip'), mov: up('walkthrough'), zip: up('export'), docx: up('brief'), txt: up('notes'), csv: up('table'),
  bigpng: up('big-picture'), cmtmp4: up('comment-recording'),
  htmlAsMp4: up('login-page'), svgAsMp4: up('evil-svg'), svg: up('logo'), js: up('app'), rar: up('archive'), mkv: up('matroska'), m4a: up('audio'), htmlAsTxt: up('page-txt'), xml: up('feed'),
  huge: up('huge'), lying: up('lying'), announced: up('announced'), gone: up('gone'), denied: up('denied'),
};
const NAMES: Record<string, string> = {
  mp4: 'Screen recording 2026-11-02.mp4', pdf: 'Pinewood spec.pdf', webm: 'Demo clip.webm', mov: 'Walkthrough.mov', zip: 'Export.zip', docx: 'Brief.docx', txt: 'notes.txt', csv: 'table.csv',
  bigpng: 'Big picture', cmtmp4: 'Comment recording.mp4',
  htmlAsMp4: 'login.mp4', svgAsMp4: 'evil.mp4', svg: 'logo.svg', js: 'app.js', rar: 'archive.rar', mkv: 'matroska.mkv', m4a: 'audio.m4a', htmlAsTxt: 'page.txt', xml: 'feed.xml',
  huge: 'huge.mp4', lying: 'lying.mp4', announced: 'announced.mp4', gone: 'gone.mp4', denied: 'denied.pdf',
};
const link = (k: keyof typeof U) => `[${NAMES[k]}](${U[k]})`;

// ───── real bytes of each type (a few header bytes are all a sniffer sees; the rest is filler) ─────
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const ftyp = (brand: string) => Buffer.concat([u32(24), Buffer.from('ftyp'), Buffer.from(brand), u32(0), Buffer.from(brand), Buffer.from('mp41')]);
const MP4_HEAD = ftyp('isom');
const MOV_HEAD = ftyp('qt  ');
const M4A_HEAD = ftyp('M4A ');
const WEBM_HEAD = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81, 0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84]), Buffer.from('webm')]);
const MKV_HEAD = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x88]), Buffer.from('matroska')]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)]);
const PNG_HEAD = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const HTML = Buffer.from('<!DOCTYPE html><html><body><script>fetch("/api/v1/me/tokens",{method:"POST",credentials:"include"})</script></body></html>');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>');
const JS = Buffer.from('fetch("/api/v1/me/tokens",{method:"POST",credentials:"include"});');
const XML = Buffer.from('<?xml version="1.0"?><feed><title>x</title></feed>');
const RAR = Buffer.from('Rar!\x1a\x07\x00 fake');
const filled = (head: Buffer, total: number) => Buffer.concat([head, Buffer.alloc(Math.max(0, total - head.length), 7)]);

/** A body that is generated as it is read, never held: `size` bytes in 1 MiB chunks, after `head`. `peak` records the memory the process held while it was read. */
function generated(head: Buffer, size: number, peak?: { max: number }): ReadableStream<Uint8Array> {
  let sent = 0;
  let first = true;
  const chunk = Buffer.alloc(MIB, 9);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (peak) { const m = process.memoryUsage(); peak.max = Math.max(peak.max, m.heapUsed + m.arrayBuffers); }
      if (sent >= size) return controller.close();
      if (first) { first = false; sent += head.length; return controller.enqueue(new Uint8Array(head)); }
      const n = Math.min(MIB, size - sent);
      sent += n;
      controller.enqueue(new Uint8Array(chunk.subarray(0, n)));
    },
  });
}

const issue = (n: number, description: string | null) => ({ ...manyIssues(1)[0]!, id: `i${n}`, identifier: `FL-${n}`, title: `Pinewood file issue ${n}`, description, updatedAt: OLD });
const comment = (n: number, issueId: string, body: string) => ({
  id: `c${n}`, body, createdAt: new Date(Date.UTC(2026, 8, 14, 10, 0, n)).toISOString(), url: `https://linear.app/pinewood/issue/FL-1#comment-c${n}`,
  user: { name: 'Pat Pinewood' }, botActor: null, externalUser: null, issue: { id: issueId },
});
const DESCRIPTIONS = {
  i1: `Recording:\n\n${link('mp4')}\n\nSpec:\n\n${link('pdf')}\n\n![Demo clip](${U.webm})\n\n${link('mov')}\n\n${link('zip')} and ${link('docx')} and ${link('txt')} and ${link('csv')}\n\n![${NAMES['bigpng']}](${U.bigpng})`,
  i2: `Things that are not files we take:\n\n${link('htmlAsMp4')}\n\n${link('svgAsMp4')}\n\n${link('svg')}\n\n${link('js')}\n\n${link('rar')}\n\n${link('mkv')}\n\n${link('m4a')}\n\n${link('htmlAsTxt')}\n\n${link('xml')}\n\nToo big:\n\n${link('huge')}\n\n${link('lying')}\n\n${link('announced')}\n\n${link('gone')}\n\n${link('denied')}`,
};
const COMMENTS = [comment(1, 'i1', `Here is the clip ${link('cmtmp4')} thanks`)];

let app: NestFastifyApplication;
let db: Db;
let svc: LinearImageCopyService;
let admin: { token: string };
let member: { token: string };
let ws: string;
const asAdmin = (method: string, url: string, payload?: unknown) => call(app, admin.token, method, url, payload);
const rows = async (q: ReturnType<typeof sql>) => ((await db.execute(q)) as unknown as { rows: Array<Record<string, unknown>> }).rows;

interface Request { url: string; authorization: string | undefined }
let requests: Request[];
let hosts: Record<string, () => Response>;
const respondWith = (body: Buffer | ReadableStream<Uint8Array>, type: string, extra: Record<string, string> = {}) => () => new Response(body as never, { status: 200, headers: { 'content-type': type, ...extra } });
const defaultHosts = (): Record<string, () => Response> => ({
  [U.mp4]: respondWith(generated(MP4_HEAD, 12 * MIB), 'video/mp4'),
  [U.pdf]: respondWith(PDF, 'application/pdf'),
  [U.webm]: respondWith(filled(WEBM_HEAD, 3000), 'video/webm'),
  [U.mov]: respondWith(filled(MOV_HEAD, 3000), 'video/quicktime'),
  [U.zip]: respondWith(ZIP, 'application/zip'),
  [U.docx]: respondWith(ZIP, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
  [U.txt]: respondWith(Buffer.from('plain notes\nsecond line\n'), 'text/plain'),
  [U.csv]: respondWith(Buffer.from('a,b\n1,2\n'), 'text/csv'),
  [U.bigpng]: respondWith(generated(PNG_HEAD, 11 * MIB), 'image/png'),
  [U.cmtmp4]: respondWith(filled(MP4_HEAD, 4000), 'video/mp4'),
  // The attacks: a type that is declared one thing and is another.
  [U.htmlAsMp4]: respondWith(HTML, 'video/mp4'),
  [U.svgAsMp4]: respondWith(SVG, 'video/mp4'),
  [U.svg]: respondWith(SVG, 'image/svg+xml'),
  [U.js]: respondWith(JS, 'application/javascript'),
  [U.rar]: respondWith(RAR, 'application/vnd.rar'),
  [U.mkv]: respondWith(filled(MKV_HEAD, 3000), 'video/x-matroska'),
  [U.m4a]: respondWith(filled(M4A_HEAD, 3000), 'audio/mp4'),
  [U.htmlAsTxt]: respondWith(HTML, 'text/plain'),
  [U.xml]: respondWith(XML, 'text/xml'),
  // Size attacks.
  [U.huge]: respondWith(generated(MP4_HEAD, 60 * MIB), 'video/mp4'),
  [U.lying]: respondWith(generated(MP4_HEAD, 60 * MIB), 'video/mp4', { 'content-length': '1000' }),
  [U.announced]: respondWith(filled(MP4_HEAD, 100), 'video/mp4', { 'content-length': String(900 * MIB) }),
  [U.gone]: () => new Response('not found', { status: 404 }),
  [U.denied]: () => new Response('no', { status: 403 }),
});
const transport = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, authorization: new Headers(init?.headers).get('authorization') ?? undefined });
  const handler = hosts[url];
  return handler ? handler() : new Response('unexpected', { status: 500 });
}) as typeof fetch;

const idsOf = async () => {
  const issues = (await asAdmin('GET', `/workspaces/${ws}/databases`)).json().find((d: { name: string }) => d.name === 'Issues') as { id: string };
  return issues.id;
};
const files = async () => rows(sql`select id, filename, size, mime from workspace_files where workspace_id = ${ws} order by filename`);
const documentRows = async () => rows(sql`select d.record_id, d.version, d.content from documents d join records r on r.id = d.record_id join databases db on db.id = r.database_id where db.workspace_id = ${ws} order by d.record_id`);
const commentRows = async () => rows(sql`select c.id, c.body, c.edited_at, c.updated_at from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = ${ws} order by c.created_at`);
const copy = (payload?: unknown) => asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/copy`, payload);
const urlsIn = (v: unknown) => [...JSON.stringify(v).matchAll(/https:\/\/uploads\.linear\.app\/[^"\s)\\]+/g)].map((m) => m[0]);
const storedDir = () => join(env().ATTACHMENTS_DIR, 'editor', ws);
const filesOnDisk = async () => (await readdir(storedDir()).catch(() => [])).length;
const byKey = async () => {
  const { linearUploadKey } = await import('../src/integrations/linear-image-urls');
  const all = await files();
  return (k: keyof typeof U) => all.find((f) => String(f['filename']).startsWith(`linear-${linearUploadKey(U[k])}-`));
};

async function importFresh() {
  const linear = app.get(LinearService);
  linear.imageCopyCap = 0; // an import that copied nothing: the text keeps its Linear links, which is what the repair works on
  linear.fetcher = makeLinearFetcher([{
    ...TEAM,
    data: {
      labels: { nodes: [] }, cycles: { nodes: [] }, projects: { nodes: [] },
      issues: { nodes: [issue(1, DESCRIPTIONS.i1), issue(2, DESCRIPTIONS.i2)] },
      comments: COMMENTS, attachments: [], documents: [],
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
  svc.sleep = async () => undefined;
  svc.maxFileBytes = LIMIT;
  admin = await signUpUser(app, 'Linear Files Admin');
  ws = (await asAdmin('POST', '/workspaces', { name: 'Linear Files WS' })).json().id;
  member = await joinAs(app, admin.token, ws, 'Linear Files Member', 'member');
  expect((await asAdmin('POST', `/workspaces/${ws}/integrations/linear`, { api_key: KEY, import_options: { scope: 'all', include_history: true }, team_keys: ['FL'] })).statusCode).toBe(201);
  await importFresh();
}, 180_000);
afterAll(async () => { await app.close(); });
beforeEach(() => {
  requests = [];
  hosts = defaultHosts();
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('the premise: what the importer left', () => {
  it('descriptions and a comment hold the files as Linear addresses, with their names as the link text', async () => {
    const all = JSON.stringify([...(await documentRows()).map((r) => r['content']), ...(await commentRows()).map((r) => r['body'])]);
    for (const k of ['mp4', 'pdf', 'webm', 'zip', 'cmtmp4', 'htmlAsMp4', 'huge'] as const) expect(all, k).toContain(U[k]);
    expect(all).toContain(NAMES['mp4']);
  });
});

describe('the real run', () => {
  let report: { counts: Record<string, number>; complete: boolean; failures: Array<{ url: string; reason: string; detected_type?: string; limit_bytes?: number; name?: string; http_status?: number }> };
  let runRequests: Request[];
  let docsBefore: Array<Record<string, unknown>>;
  let comsBefore: Array<Record<string, unknown>>;
  let notificationsBefore: number;

  beforeAll(async () => {
    docsBefore = await documentRows();
    comsBefore = await commentRows();
    notificationsBefore = Number((await rows(sql`select count(*)::int n from notifications where workspace_id = ${ws}`))[0]!['n']);
    requests = [];
    hosts = defaultHosts();
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const res = await copy();
    expect(res.statusCode, res.body).toBe(200);
    report = res.json();
    runRequests = [...requests];
  }, 120_000);

  it('copies the videos, the PDF, the documents and the 11 MB picture, and reports every other file with its reason', () => {
    // Found 24. Copied: mp4 pdf webm mov zip docx txt csv bigpng cmtmp4 = 10 (9 of them files, not pictures: the 11 MiB picture is the one picture).
    expect(report.counts).toMatchObject({ found: 24, copied: 10, copied_files: 9, already_done: 0, failed: 14, not_attempted: 0 });
    expect(report.complete).toBe(true);
  });

  it('names each refusal: the type for type_not_allowed, the limit for too_large, the name the file had', () => {
    const f = Object.fromEntries(report.failures.map((x) => [x.url, x]));
    expect(f[U.htmlAsMp4]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'html', name: 'login.mp4' });
    expect(f[U.svgAsMp4]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'svg' });
    expect(f[U.svg]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'svg' });
    expect(f[U.js]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'unknown' });
    expect(f[U.xml]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'xml' });
    expect(f[U.htmlAsTxt]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'html' });
    expect(f[U.rar]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'rar' });
    expect(f[U.mkv]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'matroska' });
    expect(f[U.m4a]).toMatchObject({ reason: 'type_not_allowed', detected_type: 'iso-media-other' });
    expect(f[U.huge]).toMatchObject({ reason: 'too_large', limit_bytes: LIMIT, name: 'huge.mp4' });
    expect(f[U.lying]).toMatchObject({ reason: 'too_large', limit_bytes: LIMIT });
    expect(f[U.announced]).toMatchObject({ reason: 'too_large', limit_bytes: LIMIT });
    expect(f[U.gone]).toMatchObject({ reason: 'not_found', http_status: 404 });
    expect(f[U.denied]).toMatchObject({ reason: 'forbidden', http_status: 403 });
    expect(Object.keys(f)).toHaveLength(14);
  });

  it('stored each allowed file once, by what its BYTES are, under the name it had in the text', async () => {
    const at = await byKey();
    const want: Array<[keyof typeof U, string, string]> = [
      ['mp4', 'video/mp4', NAMES['mp4']!], ['pdf', 'application/pdf', NAMES['pdf']!], ['webm', 'video/webm', 'Demo clip.webm'], ['mov', 'video/quicktime', NAMES['mov']!],
      ['zip', 'application/zip', NAMES['zip']!], ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', NAMES['docx']!],
      ['txt', 'text/plain', NAMES['txt']!], ['csv', 'text/csv', NAMES['csv']!], ['cmtmp4', 'video/mp4', NAMES['cmtmp4']!], ['bigpng', 'image/png', 'Big picture.png'],
    ];
    for (const [k, mime, name] of want) {
      const f = at(k);
      expect(f, k).toBeTruthy();
      expect(f!['mime'], k).toBe(mime);
      expect(String(f!['filename']).replace(/^linear-[0-9a-f]{24}-/, ''), k).toBe(name);
    }
    expect(Number(at('mp4')!['size'])).toBe(12 * MIB); // over the editor image's 10 MiB, copied whole
    expect(Number(at('bigpng')!['size'])).toBe(11 * MIB);
    expect(await files()).toHaveLength(10);
    for (const k of ['htmlAsMp4', 'svgAsMp4', 'svg', 'js', 'huge', 'lying', 'announced']) expect(at(k as keyof typeof U), `${k} is not stored`).toBeUndefined();
  });

  it('left NO partial file behind for the three files that went over the limit while streaming or were refused by their bytes', async () => {
    expect(await filesOnDisk()).toBe(10); // one object per stored row
  });

  it('points the text at each copy: the link keeps its name, only the address changed; what failed still points at Linear', async () => {
    const at = await byKey();
    const dump = JSON.stringify([(await documentRows()).map((r) => r['content']), (await commentRows()).map((r) => r['body'])]);
    for (const k of ['mp4', 'pdf', 'webm', 'mov', 'zip', 'docx', 'txt', 'csv', 'cmtmp4', 'bigpng'] as const) {
      expect(dump, k).toContain(`/api/v1/files/${at(k)!['id']}`);
      expect(dump, `${k} no longer points at Linear`).not.toContain(U[k]);
    }
    expect(dump).toContain(NAMES['mp4']); // the link text, i.e. the NAME, is still there
    expect(dump).toContain(NAMES['pdf']);
    expect(new Set(urlsIn(dump))).toEqual(new Set([U.htmlAsMp4, U.svgAsMp4, U.svg, U.js, U.rar, U.mkv, U.m4a, U.htmlAsTxt, U.xml, U.huge, U.lying, U.announced, U.gone, U.denied]));
    // Only the addresses changed: with the ten addresses swapped back by hand the stored JSON is what the importer wrote.
    let restored = dump;
    for (const k of ['mp4', 'pdf', 'webm', 'mov', 'zip', 'docx', 'txt', 'csv', 'cmtmp4', 'bigpng'] as const) restored = restored.replaceAll(`/api/v1/files/${at(k)!['id']}`, U[k]);
    expect(restored).toBe(JSON.stringify([docsBefore.map((r) => r['content']), comsBefore.map((r) => r['body'])]));
  });

  it('asked Linear only on uploads.linear.app, with the key every time, once per address', () => {
    expect(runRequests).toHaveLength(24);
    for (const r of runRequests) {
      expect(new URL(r.url).hostname).toBe('uploads.linear.app');
      expect(r.authorization).toBe(KEY);
    }
  });

  it('is no edit by a person: nobody is notified, a comment is not marked edited and keeps its time', async () => {
    expect(Number((await rows(sql`select count(*)::int n from notifications where workspace_id = ${ws}`))[0]!['n'])).toBe(notificationsBefore);
    const c = (await commentRows())[0]!;
    expect(c['edited_at']).toBeNull();
    expect(new Date(String(c['updated_at'])).getTime()).toBe(new Date(String(comsBefore[0]!['updated_at'])).getTime());
    expect((await rows(sql`select 1 from activity_events where workspace_id = ${ws} and type = 'document.edited' and source = 'import'`)).length).toBeGreaterThanOrEqual(1);
  });

  it('never put the key in the report, a file name, a document, a comment or the audit log', async () => {
    expect(JSON.stringify(report)).not.toContain(KEY);
    expect(JSON.stringify([await files(), await documentRows(), await commentRows()])).not.toContain(KEY);
    const [ev] = await rows(sql`select payload from activity_events where workspace_id = ${ws} and type = 'linear_images.copied'`);
    expect(JSON.stringify(ev!['payload'])).not.toMatch(/uploads\.linear|Pinewood|\/api\/v1\/files/);
    expect(JSON.stringify((await asAdmin('GET', `/workspaces/${ws}/audit-log?limit=50`)).json())).not.toContain(KEY);
  });

  it('is an admin route: a member is refused', async () => {
    const before = requests.length;
    expect((await call(app, member.token, 'POST', `/workspaces/${ws}/integrations/linear/images/copy`)).statusCode).toBe(403);
    expect((await call(app, null, 'POST', `/workspaces/${ws}/integrations/linear/images/copy`)).statusCode).toBe(401);
    expect(requests.length).toBe(before);
  });

  describe('after access to Linear is removed, the copies open from StoryOS alone', () => {
    beforeAll(async () => {
      // Linear is gone: the key is cleared, and the fake host fails the test if anything asks it for anything.
      expect((await asAdmin('POST', `/workspaces/${ws}/integrations/linear/disconnect`)).statusCode).toBeLessThan(300);
      requests = [];
      hosts = new Proxy({}, { get: () => () => { throw new Error('Linear was called'); } }) as never;
    });

    it('a video plays: its own type, inline, nosniff, ranges honoured (206) so a recording can be seeked', async () => {
      const f = (await byKey())('mp4')!;
      const whole = await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}` });
      expect(whole.statusCode).toBe(200);
      expect(whole.headers['content-type']).toBe('video/mp4');
      expect(whole.headers['x-content-type-options']).toBe('nosniff');
      expect(String(whole.headers['content-disposition'])).toMatch(/^inline; filename="Screen recording 2026-11-02\.mp4"/); // the NAME, not linear-<key>-
      expect(whole.headers['accept-ranges']).toBe('bytes');
      expect(whole.rawPayload.length).toBe(12 * MIB);
      expect(whole.rawPayload.subarray(0, 12).equals(MP4_HEAD.subarray(0, 12))).toBe(true);
      const part = await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}`, headers: { range: 'bytes=100-199' } });
      expect(part.statusCode).toBe(206);
      expect(part.headers['content-range']).toBe(`bytes 100-199/${12 * MIB}`);
      expect(part.rawPayload).toHaveLength(100);
      expect(part.rawPayload.equals(whole.rawPayload.subarray(100, 200))).toBe(true);
      const tail = await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}`, headers: { range: 'bytes=-50' } });
      expect(tail.statusCode).toBe(206);
      expect(tail.rawPayload).toHaveLength(50);
      expect((await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}`, headers: { range: `bytes=${12 * MIB + 5}-` } })).statusCode).toBe(416);
    }, 60_000);

    it('a PDF opens: application/pdf, inline, nosniff, with its name', async () => {
      const f = (await byKey())('pdf')!;
      const res = await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/pdf');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(String(res.headers['content-disposition'])).toMatch(/^inline; filename="Pinewood spec\.pdf"/);
      expect(res.rawPayload.equals(PDF)).toBe(true);
    });

    it('webm, mov and the picture are served as what they are; zip, docx, txt and csv are always a DOWNLOAD of opaque bytes', async () => {
      const at = await byKey();
      for (const [k, mime] of [['webm', 'video/webm'], ['mov', 'video/quicktime'], ['bigpng', 'image/png']] as const) {
        const res = await app.inject({ method: 'GET', url: `/api/v1/files/${at(k)!['id']}` });
        expect(res.headers['content-type'], k).toBe(mime);
        expect(res.headers['x-content-type-options'], k).toBe('nosniff');
      }
      for (const k of ['zip', 'docx', 'txt', 'csv'] as const) {
        const res = await app.inject({ method: 'GET', url: `/api/v1/files/${at(k)!['id']}` });
        expect(res.statusCode, k).toBe(200);
        expect(res.headers['content-type'], k).toBe('application/octet-stream');
        expect(String(res.headers['content-disposition']), k).toMatch(/^attachment; filename="/);
        expect(res.headers['x-content-type-options'], k).toBe('nosniff');
        expect(res.headers['content-security-policy'], k).toContain('sandbox');
      }
    });

    it('the signed download keeps the real name, as an attachment', async () => {
      const f = (await byKey())('pdf')!;
      const minted = (await asAdmin('POST', `/workspaces/${ws}/files/${f['id']}/download-url`)).json();
      const res = await app.inject({ method: 'GET', url: minted.url });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['content-disposition'])).toMatch(/^attachment; filename="Pinewood spec\.pdf"/);
    });

    it('Linear was not asked for anything while the copies were served', () => {
      expect(requests).toEqual([]);
    });
  });
});

describe('running it again', () => {
  it('copies nothing twice: the ten that are done are not fetched, nothing is stored or rewritten, and the fourteen unfinished are listed again', async () => {
    // The key was cleared by the disconnect above; put it back, as an admin whose Linear is still open does.
    expect((await asAdmin('POST', `/workspaces/${ws}/integrations/linear`, { api_key: KEY, import_options: { scope: 'all', include_history: true }, team_keys: ['FL'] })).statusCode).toBeLessThan(300);
    hosts = defaultHosts();
    requests = [];
    const before = { files: await files(), disk: await filesOnDisk(), docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()) };
    const res = await copy();
    expect(res.statusCode, res.body).toBe(200);
    const r = res.json();
    expect(r.counts).toMatchObject({ found: 14, copied: 0, already_done: 0, failed: 14, descriptions_rewritten: 0, comments_rewritten: 0 });
    expect(requests).toHaveLength(14);
    expect({ files: await files(), disk: await filesOnDisk(), docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()) }).toEqual(before);
  });

  it('a copy made but not yet written into the text is reused, not stored again (the key in its name)', async () => {
    const at = await byKey();
    const filesBefore = (await files()).length;
    // Put one finished address back into the text, as a crash between "stored" and "rewritten" would leave it.
    const dbId = await idsOf();
    const recs = (await asAdmin('GET', `/workspaces/${ws}/databases/${dbId}/records?limit=20`)).json().data as Array<{ id: string; title: string }>;
    const rec = recs.find((x) => x.title === 'Pinewood file issue 1')!;
    const doc = (await asAdmin('GET', `/workspaces/${ws}/databases/${dbId}/records/${rec.id}/document`)).json() as { content: unknown[]; version: number };
    const mp4Id = at('mp4')!['id'];
    const reverted = JSON.parse(JSON.stringify(doc.content).replaceAll(`/api/v1/files/${mp4Id}`, U.mp4));
    expect((await asAdmin('PUT', `/workspaces/${ws}/databases/${dbId}/records/${rec.id}/document`, { content: reverted, expected_version: doc.version })).statusCode).toBeLessThan(300);
    requests = [];
    const r = (await copy()).json();
    expect(r.counts).toMatchObject({ already_done: 1, copied: 0, descriptions_rewritten: 1 });
    expect(requests.map((x) => x.url)).not.toContain(U.mp4);
    expect((await files()).length).toBe(filesBefore);
    expect(JSON.stringify((await documentRows()).map((d) => d['content']))).toContain(`/api/v1/files/${mp4Id}`);
  });

  it('a file over the limit stays in the text and is named in the report with the limit; raising the limit copies it on the next run', async () => {
    expect(JSON.stringify((await documentRows()).map((d) => d['content']))).toContain(U.huge);
    svc.maxFileBytes = 100 * MIB;
    requests = [];
    const r = (await copy()).json();
    expect(r.failures.map((f: { url: string }) => f.url)).not.toContain(U.huge);
    expect(r.counts.copied).toBe(2); // huge (60 MiB, under the new 100 MiB) and lying (60 MiB, whatever its header said)
    expect(JSON.stringify((await documentRows()).map((d) => d['content']))).not.toContain(U.huge);
    svc.maxFileBytes = LIMIT;
  }, 120_000);
});

describe('the dry run reports each file\'s type and size from HEADERS ONLY (ticket #1514)', () => {
  interface Seen { url: string; method: string; range: string | null; authorization: string | null }
  let seen: Seen[];
  let pulls: number;
  let active: number;
  let maxActive: number;
  let handlers: Record<string, (method: string, range: string | null) => Response>;
  const noBody = (status: number, headers: Record<string, string>) => new Response(null, { status, headers });
  /** A body that counts if anybody asks it for a single byte (highWaterMark 0: nothing pulls it unless it is read). */
  const watched = (status: number, headers: Record<string, string>) =>
    new Response(new ReadableStream<Uint8Array>({ pull(c) { pulls++; c.enqueue(new Uint8Array(1)); } }, { highWaterMark: 0 }), { status, headers });
  const CDN = 'https://cdn.example.test/feed';

  beforeAll(() => {
    svc.transport = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const h = new Headers(init?.headers);
      seen.push({ url, method: String(init?.method ?? 'GET'), range: h.get('range'), authorization: h.get('authorization') });
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      const handler = handlers[url];
      return handler ? handler(String(init?.method ?? 'GET'), h.get('range')) : new Response('unexpected', { status: 500 });
    }) as typeof fetch;
  });
  afterAll(() => { svc.transport = transport; });
  beforeEach(() => {
    seen = []; pulls = 0; active = 0; maxActive = 0;
    handlers = {
      [U.announced]: () => noBody(200, { 'content-type': 'video/mp4', 'content-length': String(900 * MIB) }),
      [U.gone]: () => noBody(404, {}),
      [U.denied]: () => noBody(403, {}),
      // HEAD refused (405): the fallback is a GET for ONE byte, answered 206 with the whole size in Content-Range; its body is never read.
      [U.htmlAsMp4]: (m, r) => (m === 'HEAD' ? noBody(405, {}) : r === 'bytes=0-0' ? watched(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-0/2048', 'content-length': '1' }) : noBody(500, {})),
      [U.svgAsMp4]: () => noBody(200, { 'content-type': 'image/svg+xml', 'content-length': '80' }),
      [U.svg]: () => noBody(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'content-length': '81' }),
      [U.js]: () => noBody(200, { 'content-type': 'application/javascript', 'content-length': '66' }),
      [U.rar]: () => noBody(200, { 'content-type': 'application/vnd.rar' }), // no Content-Length at all
      [U.mkv]: () => noBody(200, { 'content-type': 'video/x-matroska', 'content-length': '3000' }),
      [U.m4a]: () => noBody(200, { 'content-type': 'audio/mp4', 'content-length': '3000' }),
      [U.htmlAsTxt]: () => noBody(200, { 'content-type': 'text/plain' }), // allowed type, size not announced: null, never guessed
      [U.xml]: (_m, _r) => new Response(null, { status: 302, headers: { location: CDN } }),
      [CDN]: () => noBody(200, { 'content-type': 'text/xml', 'content-length': '50' }),
    };
    for (const k of Object.keys(U) as Array<keyof typeof U>) if (!handlers[U[k]] && !['huge', 'lying'].includes(k)) handlers[U[k]] = () => noBody(200, { 'content-type': 'video/mp4', 'content-length': '10' });
  });

  it('lists each file not yet copied with its place, name, declared type, size and a verdict against the current limit, and a summary to set the limit from', async () => {
    const before = { files: (await files()).length, disk: await filesOnDisk(), docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()) };
    const res = await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`);
    expect(res.statusCode, res.body).toBe(200);
    const r = res.json();
    expect(r.dry_run).toBe(true);
    expect(r.counts).toMatchObject({ found: 12, already_done: 0, copied: 12 }); // the 12 that were copied are no longer in the text; these 12 would be tried
    expect(r.complete).toBe(true);
    const f = Object.fromEntries((r.files as Array<{ url: string }>).map((x) => [x.url, x])) as unknown as Record<string, { name: string; places: Array<{ kind: string; record_number: number | null }>; declared_type: string | null; size_bytes: number | null; verdict: string; probe_error?: string; http_status?: number }>;
    const at = (k: keyof typeof U) => f[Object.keys(f).find((u) => u.startsWith(U[k]))!]!;
    expect(r.files).toHaveLength(12);
    expect(at('announced')).toMatchObject({ name: 'announced.mp4', declared_type: 'video/mp4', size_bytes: 900 * MIB, verdict: 'over_limit' });
    expect(at('htmlAsMp4')).toMatchObject({ name: 'login.mp4', declared_type: 'video/mp4', size_bytes: 2048, verdict: 'would_copy' }); // from Content-Range after HEAD was refused; a real copy sniffs the bytes and refuses it
    expect(at('svgAsMp4')).toMatchObject({ declared_type: 'image/svg+xml', size_bytes: 80, verdict: 'type_not_allowed' });
    expect(at('svg')).toMatchObject({ size_bytes: 81, verdict: 'type_not_allowed' });
    expect(at('js')).toMatchObject({ verdict: 'type_not_allowed' });
    expect(at('rar')).toMatchObject({ declared_type: 'application/vnd.rar', size_bytes: null, verdict: 'type_not_allowed' });
    expect(at('mkv')).toMatchObject({ verdict: 'type_not_allowed' });
    expect(at('m4a')).toMatchObject({ verdict: 'type_not_allowed' });
    expect(at('htmlAsTxt')).toMatchObject({ declared_type: 'text/plain', size_bytes: null, verdict: 'unknown' });
    expect(at('xml')).toMatchObject({ declared_type: 'text/xml', size_bytes: 50, verdict: 'type_not_allowed' }); // after a redirect to another host
    expect(at('gone')).toMatchObject({ verdict: 'not_checked', probe_error: 'not_found', http_status: 404, size_bytes: null });
    expect(at('denied')).toMatchObject({ verdict: 'not_checked', probe_error: 'forbidden', http_status: 403 });
    expect(at('announced').places.length).toBeGreaterThan(0); // where it sits, as the failure list names it
    expect(r.summary).toEqual({ probed: 12, largest_bytes: 900 * MIB, over_limit: 1, type_not_allowed: 7, unknown_size: 2, not_checked: 2, limit_bytes: LIMIT });
    // Nothing was stored, rewritten or audited as a copy.
    expect({ files: (await files()).length, disk: await filesOnDisk(), docs: JSON.stringify(await documentRows()), coms: JSON.stringify(await commentRows()) }).toEqual(before);
  });

  it('reads no body bytes: HEAD where the host allows it, otherwise a one-byte ranged GET that is never read; one request at a time', async () => {
    await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`);
    expect(pulls, 'nobody asked a response body for a byte').toBe(0);
    for (const s of seen) expect(s.method === 'HEAD' || (s.method === 'GET' && s.range === 'bytes=0-0'), `${s.method} ${s.range}`).toBe(true);
    // The refused HEAD was followed by exactly one ranged GET for that file; the 403 file was tried both ways.
    expect(seen.filter((s) => s.url === U.htmlAsMp4).map((s) => `${s.method}${s.range ?? ''}`)).toEqual(['HEAD', 'GETbytes=0-0']);
    expect(seen.filter((s) => s.url === U.denied).map((s) => s.method)).toEqual(['HEAD', 'GET']);
    expect(seen.filter((s) => s.url === U.gone)).toHaveLength(1); // a 404 is not retried
    expect(maxActive, 'serial').toBe(1);
  });

  it('sends the key only to uploads.linear.app: the redirect to another host carries none, and the key is never in the report', async () => {
    const res = await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`);
    for (const s of seen) {
      if (new URL(s.url).hostname === 'uploads.linear.app') expect(s.authorization, s.url).toBe(KEY);
      else expect(s.authorization, `${s.url} must not see the key`).toBeNull();
    }
    expect(seen.some((s) => s.url === CDN)).toBe(true);
    expect(res.body).not.toContain(KEY);
    expect(res.body).not.toMatch(/uploads\.linear\.app\/[^"]*\?/); // no query strings
  });

  it('a missing size is null (never 0 or a guess), and a 206 that does not say the total is null, not 1', async () => {
    handlers[U.announced] = (m) => (m === 'HEAD' ? noBody(405, {}) : watched(206, { 'content-type': 'video/mp4', 'content-length': '1' }));
    const r = (await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`)).json();
    const a = (r.files as Array<{ url: string; size_bytes: number | null; verdict: string }>).find((x) => x.url.startsWith(U.announced))!;
    expect(a).toMatchObject({ size_bytes: null, verdict: 'unknown' });
    expect(pulls).toBe(0);
  });

  it('uses the limit in force: a smaller limit turns would-copy files into over-limit ones', async () => {
    svc.maxFileBytes = 1000;
    try {
      const r = (await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`)).json();
      const login = (r.files as Array<{ url: string; verdict: string }>).find((x) => x.url.startsWith(U.htmlAsMp4))!;
      expect(login.verdict).toBe('over_limit'); // 2048 > 1000
      expect(r.summary.limit_bytes).toBe(1000);
    } finally { svc.maxFileBytes = LIMIT; }
  });

  it('pages with limit/offset and says where to go on', async () => {
    const r1 = (await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`, { limit: 5 })).json();
    expect(r1.files).toHaveLength(5);
    expect(r1).toMatchObject({ complete: false, next_offset: 5, stopped_because: 'limit' });
    const r2 = (await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`, { limit: 5, offset: 5 })).json();
    expect(r2.files).toHaveLength(5);
    expect(r2.next_offset).toBe(10);
    const r3 = (await asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`, { limit: 5, offset: 10 })).json();
    expect(r3.files).toHaveLength(2);
    expect(r3.complete).toBe(true);
  });

  it('is still admin only', async () => {
    expect((await call(app, member.token, 'POST', `/workspaces/${ws}/integrations/linear/images/dry-run`)).statusCode).toBe(403);
  });
});

describe('nothing that runs in a browser is served as a page (HTTP level, our own file route)', () => {
  const storeRow = async (mime: string, bytes: Buffer, filename = 'attack') => {
    const key = `editor/${ws}/${randomUUID()}`;
    await getStorage().put(key, bytes, mime);
    const [row] = await rows(sql`insert into workspace_files (workspace_id, filename, mime, size, storage_key) values (${ws}, ${filename}, ${mime}, ${bytes.length}, ${key}) returning id`);
    return String(row!['id']);
  };
  const get = (id: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: `/api/v1/files/${id}`, headers });
  const opaque = (res: Awaited<ReturnType<typeof get>>) => {
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(String(res.headers['content-disposition'])).toMatch(/^attachment/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(String(res.headers['content-type'])).not.toMatch(/html|svg|xml|javascript/);
  };

  it.each([
    ['a stored HTML page', 'text/html', HTML],
    ['a stored SVG', 'image/svg+xml', SVG],
    ['stored XML', 'application/xml', XML],
    ['stored XHTML', 'application/xhtml+xml', HTML],
    ['stored JavaScript', 'text/javascript', JS],
    ['stored MHTML', 'multipart/related', Buffer.from('MIME-Version: 1.0\r\nContent-Type: multipart/related\r\n\r\n<html></html>')],
  ])('%s is a download, never a page', async (_n, mime, bytes) => {
    opaque(await get(await storeRow(mime, bytes)));
  });

  it('a file whose stored type is video/mp4 but whose BYTES are HTML (or an SVG) is NOT replayed as a video: it is an opaque download', async () => {
    opaque(await get(await storeRow('video/mp4', HTML, 'login.mp4')));
    opaque(await get(await storeRow('video/mp4', SVG, 'evil.mp4')));
    opaque(await get(await storeRow('video/webm', HTML)));
    opaque(await get(await storeRow('video/quicktime', HTML)));
    opaque(await get(await storeRow('application/pdf', HTML, 'invoice.pdf')));
  });

  it('a range request cannot be used to slip past that check', async () => {
    opaque(await get(await storeRow('video/mp4', HTML), { range: 'bytes=0-10' }));
  });

  it('and a real one, by the same route, still plays', async () => {
    const res = await get(await storeRow('video/mp4', filled(MP4_HEAD, 5000), 'ok.mp4'));
    expect(res.headers['content-type']).toBe('video/mp4');
  });

  it('the copy itself refuses to store them, whatever the other side declared and whatever the name says', async () => {
    const files = app.get(FilesService);
    const before = (await rows(sql`select count(*)::int n from workspace_files where workspace_id = ${ws}`))[0]!['n'];
    const bodyOf = (b: Buffer) => new Response(b as never).body;
    for (const [name, bytes, detected] of [['x.mp4', HTML, 'html'], ['x.mp4', SVG, 'svg'], ['x.pdf', HTML, 'html'], ['x.txt', HTML, 'html'], ['x.csv', SVG, 'svg'], ['x.js', JS, 'unknown'], ['x.txt', Buffer.from('<script>alert(1)</script>'), 'html']] as const) {
      const r = await files.storeImportedFile(ws, { filename: name, body: bodyOf(bytes) }, 'tester');
      expect(r, name).toEqual({ ok: false, reason: 'type_not_allowed', detected });
    }
    expect((await rows(sql`select count(*)::int n from workspace_files where workspace_id = ${ws}`))[0]!['n']).toBe(before);
  });
});

describe('the body is a stream: never held in memory, the limit is enforced while it is read', () => {
  const store = (name: string, body: ReadableStream<Uint8Array>, extra: { maxBytes?: number; idleTimeoutMs?: number } = {}) => app.get(FilesService).storeImportedFile(ws, { filename: name, body, ...extra }, 'tester');

  it('a 200 MiB file at the default limit is stored with the process holding well under 100 MiB more than it did before', async () => {
    expect(env().IMPORTED_FILE_MAX_BYTES).toBe(250 * MIB);
    global.gc?.();
    const base = process.memoryUsage();
    const peak = { max: 0 };
    const r = await store('big.mp4', generated(MP4_HEAD, 200 * MIB, peak));
    expect(r).toMatchObject({ ok: true, size: 200 * MIB, mime: 'video/mp4' });
    const grown = (peak.max - (base.heapUsed + base.arrayBuffers)) / MIB;
    // Holding the file would be +200 MiB; a stream is a few chunks.
    expect(grown, `grew by ${grown.toFixed(1)} MiB`).toBeLessThan(100);
  }, 120_000);

  it('a 300 MiB file (larger than the 250 MiB limit) is stopped while it streams: too_large, nothing stored, and it was NOT read to the end', async () => {
    const before = { rows: (await files()).length, disk: await filesOnDisk() };
    const peak = { max: 0 };
    let pulled = 0;
    const source = generatedCounting(MP4_HEAD, 300 * MIB, (n) => { pulled = n; }, peak);
    global.gc?.();
    const base = process.memoryUsage();
    const r = await store('too-big.mp4', source);
    expect(r).toEqual({ ok: false, reason: 'too_large', limit: 250 * MIB });
    expect(pulled, 'the reader stopped at the limit instead of draining the source').toBeLessThan(260 * MIB);
    expect((peak.max - (base.heapUsed + base.arrayBuffers)) / MIB).toBeLessThan(100);
    expect({ rows: (await files()).length, disk: await filesOnDisk() }).toEqual(before);
  }, 120_000);

  it('the hard ceiling holds whatever the setting says, and a typo cannot make the limit tiny either', () => {
    expect(IMPORTED_FILE_HARD_CEILING_BYTES).toBe(1024 * MIB);
    expect(clampImportedFileLimit(10 ** 13)).toBe(1024 * MIB);
    expect(clampImportedFileLimit(250 * MIB)).toBe(250 * MIB);
    expect(clampImportedFileLimit(5)).toBe(MIB);
  });

  it('a source that stalls is abandoned, and a connection that drops half way leaves nothing behind', async () => {
    const before = { rows: (await files()).length, disk: await filesOnDisk() };
    const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(filled(MP4_HEAD, 5000))); }, pull: () => new Promise(() => undefined) });
    expect(await store('stalled.mp4', stalled, { idleTimeoutMs: 100 })).toEqual({ ok: false, reason: 'store_failed' });
    let n = 0;
    const dropped = new ReadableStream<Uint8Array>({
      pull(c) { n++; if (n === 1) c.enqueue(new Uint8Array(filled(MP4_HEAD, 2 * MIB))); else if (n === 2) c.enqueue(new Uint8Array(MIB)); else c.error(new Error('connection reset')); },
    });
    expect(await store('dropped.mp4', dropped)).toEqual({ ok: false, reason: 'store_failed' });
    expect({ rows: (await files()).length, disk: await filesOnDisk() }).toEqual(before);
  }, 60_000);
});

/** `generated`, which also says how many bytes were pulled from it. */
function generatedCounting(head: Buffer, size: number, onPull: (sent: number) => void, peak: { max: number }): ReadableStream<Uint8Array> {
  let sent = 0;
  let first = true;
  const chunk = Buffer.alloc(MIB, 9);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const m = process.memoryUsage();
      peak.max = Math.max(peak.max, m.heapUsed + m.arrayBuffers);
      if (sent >= size) return controller.close();
      if (first) { first = false; sent += head.length; onPull(sent); return controller.enqueue(new Uint8Array(head)); }
      const n = Math.min(MIB, size - sent);
      sent += n;
      onPull(sent);
      controller.enqueue(new Uint8Array(chunk.subarray(0, n)));
    },
  });
}
