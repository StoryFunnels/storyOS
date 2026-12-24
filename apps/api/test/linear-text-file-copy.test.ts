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
import { call } from './helpers/members';
import { makeLinearFetcher, manyIssues } from './helpers/linear-fake';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { env } from '../src/config/env';
import { LinearService } from '../src/integrations/linear.service';
import { LinearImageCopyService } from '../src/integrations/linear-image-copy.service';
import { FilesService } from '../src/files/files.service';

/**
 * Ticket #1536 - the Linear copy also takes Markdown (.md) and plain-text (.txt) files, which Linear serves as `application/octet-stream`.
 * The rule lives once, in the shared copy path (files/file-types.ts + FilesService.storeImportedFile); this suite goes through the Linear
 * repair and the real file route, and the unit suite (files/file-types.test.ts) covers the rule's pieces.
 *
 * THE LINEAR UPLOAD HOST IS A FAKE TRANSPORT: nothing here proves what the live uploads host answers. The key is built at runtime and is
 * fake; every record is fake Pinewood data.
 */
const KEY = ['lin', 'api', randomUUID().replaceAll('-', '')].join('_');
const TEAM = { id: 'team-text', key: 'TX', name: 'Pinewood Text' };
const OLD = '2020-01-01T00:00:00.000Z';
const MIB = 1024 * 1024;
const LIMIT = 40 * MIB;
const up = (name: string) => `https://uploads.linear.app/pinewood/${name}/file`;
const OCTET = 'application/octet-stream';
const NOTES = Buffer.from('# Meeting notes\n\n- agree the plan\n- ship Friday\n\nCafé, naïve, 日本語.\n');
const README = Buffer.from('# Pinewood\n\n<img src="logo.png" alt="logo">\n\n<details><summary>More</summary>text</details>\n');
const HTML = Buffer.from('<!DOCTYPE html><html><body><script>fetch("/api/v1/me/tokens",{method:"POST",credentials:"include"})</script></body></html>');
const SCRIPT_HTML_MD = Buffer.from('# not a page\n<script>fetch("/api/v1/me/tokens",{method:"POST",credentials:"include"})</script>\n');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n');
const BINARY = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x10, 0x80]);
const LATE_NUL = Buffer.concat([Buffer.from('# looks like text\n'), Buffer.alloc(6000, 0x61), Buffer.from([0x00, 0x01]), Buffer.from('tail')]);
const LATE_BAD = Buffer.concat([Buffer.from('# looks like text\n'), Buffer.alloc(6000, 0x61), Buffer.from([0xff, 0xfe, 0x41])]);
const U = {
  notes: up('notes'), readme: up('readme'), txt: up('plain'), htmlMd: up('html-md'), scriptMd: up('script-md'), binMd: up('bin-md'), pngMd: up('png-md'),
  pdfMd: up('pdf-md'), lateNul: up('late-nul'), lateBad: up('late-bad'), bin: up('blob'), htmlTxt: up('html-txt'), bigMd: up('big-md'), cmt: up('comment-notes'),
};
const NAMES: Record<keyof typeof U, string> = {
  notes: 'Meeting notes.md', readme: 'README.md', txt: 'plain notes.txt', htmlMd: 'page.md', scriptMd: 'embedded.md', binMd: 'data.md', pngMd: 'picture.md',
  pdfMd: 'spec.md', lateNul: 'late-nul.md', lateBad: 'late-bad.md', bin: 'blob.bin', htmlTxt: 'page.txt', bigMd: 'big.md', cmt: 'Comment notes.md',
};
const BODIES: Record<keyof typeof U, Buffer | null> = {
  notes: NOTES, readme: README, txt: Buffer.from('plain notes\nsecond line\n'), htmlMd: HTML, scriptMd: SCRIPT_HTML_MD, binMd: BINARY, pngMd: PNG, pdfMd: PDF,
  lateNul: LATE_NUL, lateBad: LATE_BAD, bin: Buffer.from('hello, this is text under a name that says nothing\n'), htmlTxt: HTML, bigMd: null, cmt: Buffer.from('# From a comment\n'),
};
const COPIED = ['notes', 'readme', 'txt', 'htmlMd', 'scriptMd', 'cmt'] as const;
const REFUSED = { binMd: 'binary', pngMd: 'binary', pdfMd: 'unknown', lateNul: 'not_text', lateBad: 'not_text', bin: 'unknown', htmlTxt: 'html' } as const;
const link = (k: keyof typeof U) => `[${NAMES[k]}](${U[k]})`;

const issue = (n: number, description: string | null) => ({ ...manyIssues(1)[0]!, id: `i${n}`, identifier: `TX-${n}`, title: `Pinewood text issue ${n}`, description, updatedAt: OLD });
const comment = (n: number, issueId: string, body: string) => ({
  id: `c${n}`, body, createdAt: new Date(Date.UTC(2026, 8, 14, 10, 0, n)).toISOString(), url: `https://linear.app/pinewood/issue/TX-1#comment-c${n}`,
  user: { name: 'Pat Pinewood' }, botActor: null, externalUser: null, issue: { id: issueId },
});
const DESCRIPTIONS = {
  i1: `Notes:\n\n${link('notes')}\n\n${link('readme')} and ${link('txt')}\n\nAs text but not Markdown to a browser:\n\n${link('htmlMd')}\n\n${link('scriptMd')}`,
  i2: `Not text under a text name:\n\n${link('binMd')}\n\n${link('pngMd')}\n\n${link('pdfMd')}\n\n${link('lateNul')}\n\n${link('lateBad')}\n\nOther octet-stream and a page:\n\n${link('bin')}\n\n${link('htmlTxt')}\n\nToo big:\n\n${link('bigMd')}`,
};
const COMMENTS = [comment(1, 'i1', `See ${link('cmt')} please`)];

let app: NestFastifyApplication;
let db: Db;
let svc: LinearImageCopyService;
let admin: { token: string };
let ws: string;
const asAdmin = (method: string, url: string, payload?: unknown) => call(app, admin.token, method, url, payload);
const rows = async (q: ReturnType<typeof sql>) => ((await db.execute(q)) as unknown as { rows: Array<Record<string, unknown>> }).rows;

interface Seen { method: string; url: string }
let seen: Seen[];
/** A text body of `size` bytes (a heading, then filler), generated as it is read. */
const bigText = (size: number): ReadableStream<Uint8Array> => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= size) return controller.close();
      const n = Math.min(MIB, size - sent);
      const chunk = Buffer.alloc(n, 0x61);
      if (sent === 0) chunk.write('# big\n');
      sent += n;
      controller.enqueue(new Uint8Array(chunk));
    },
  });
};
// Linear's upload host answers every one of these files as `application/octet-stream`; a HEAD gets the headers only.
const transport = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? 'GET';
  seen.push({ method, url });
  const key = (Object.keys(U) as Array<keyof typeof U>).find((k) => U[k] === url);
  if (!key) return new Response('unexpected', { status: 500 });
  const body = BODIES[key];
  const length = body ? body.length : 60 * MIB;
  const headers = { 'content-type': OCTET, 'content-length': String(length) };
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response((body ?? bigText(60 * MIB)) as never, { status: 200, headers });
}) as typeof fetch;

const files = async () => rows(sql`select id, filename, size, mime from workspace_files where workspace_id = ${ws} order by filename`);
const documentRows = async () => rows(sql`select d.record_id, d.content from documents d join records r on r.id = d.record_id join databases db on db.id = r.database_id where db.workspace_id = ${ws} order by d.record_id`);
const commentRows = async () => rows(sql`select c.id, c.body from comments c join records r on r.id = c.record_id join databases d on d.id = r.database_id where d.workspace_id = ${ws} order by c.created_at`);
const copy = (payload?: unknown) => asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/copy`, payload);
const dryRun = (payload?: unknown) => asAdmin('POST', `/workspaces/${ws}/integrations/linear/images/dry-run`, payload);
const storedDir = () => join(env().ATTACHMENTS_DIR, 'editor', ws);
const filesOnDisk = async () => (await readdir(storedDir()).catch(() => [])).length;
const at = async (k: keyof typeof U) => {
  const { linearUploadKey } = await import('../src/integrations/linear-image-urls');
  return (await files()).find((f) => String(f['filename']).startsWith(`linear-${linearUploadKey(U[k])}-`));
};

async function importFresh() {
  const linear = app.get(LinearService);
  linear.imageCopyCap = 0; // the text keeps its Linear links, which is what the repair works on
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
  admin = await signUpUser(app, 'Linear Text Admin');
  ws = (await asAdmin('POST', '/workspaces', { name: 'Linear Text WS' })).json().id;
  expect((await asAdmin('POST', `/workspaces/${ws}/integrations/linear`, { api_key: KEY, import_options: { scope: 'all', include_history: true }, team_keys: ['TX'] })).statusCode).toBe(201);
  await importFresh();
}, 180_000);
afterAll(async () => { await app.close(); });
beforeEach(() => {
  seen = [];
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('the dry run (headers only): a text name served as octet-stream is "will copy if the content is text"', () => {
  it('reports .md and .txt as would_copy with the content check named, and the other octet-stream file as type_not_allowed', async () => {
    const res = await dryRun();
    expect(res.statusCode, res.body).toBe(200);
    const byName = Object.fromEntries((res.json().files as Array<{ name: string; verdict: string; declared_type: string; content_check?: string }>).map((f) => [f.name, f]));
    for (const k of ['notes', 'readme', 'txt', 'htmlMd', 'binMd', 'pngMd', 'lateNul', 'htmlTxt', 'cmt'] as const) {
      expect(byName[NAMES[k]], k).toMatchObject({ verdict: 'would_copy', declared_type: OCTET, content_check: 'must_be_text' });
    }
    expect(byName[NAMES.bin]).toMatchObject({ verdict: 'type_not_allowed', declared_type: OCTET });
    expect(byName[NAMES.bin]!.content_check).toBeUndefined();
    expect(byName[NAMES.bigMd]).toMatchObject({ verdict: 'over_limit', content_check: 'must_be_text' });
    expect(seen.every((s) => s.method === 'HEAD'), 'headers only').toBe(true);
    expect(await files()).toHaveLength(0);
  });
});

describe('the real run', () => {
  let report: { counts: Record<string, number>; failures: Array<{ url: string; reason: string; detected_type?: string; limit_bytes?: number; name?: string }> };
  let runSeen: Seen[];
  let docsBefore: string;

  beforeAll(async () => {
    docsBefore = JSON.stringify([(await documentRows()).map((r) => r['content']), (await commentRows()).map((r) => r['body'])]);
    seen = [];
    const res = await copy();
    expect(res.statusCode, res.body).toBe(200);
    report = res.json();
    runSeen = [...seen];
  }, 120_000);

  it('copies the Markdown and text files (octet-stream, named .md/.txt, text inside), an HTML-looking .md included, and refuses the rest with a reason', () => {
    expect(report.counts).toMatchObject({ found: 14, copied: 6, copied_files: 6, already_done: 0, failed: 8 });
    const f = Object.fromEntries(report.failures.map((x) => [x.url, x]));
    for (const [k, detected] of Object.entries(REFUSED)) expect(f[U[k as keyof typeof U]], k).toMatchObject({ reason: 'type_not_allowed', detected_type: detected });
    expect(f[U.bigMd]).toMatchObject({ reason: 'too_large', limit_bytes: LIMIT });
    expect(Object.keys(f)).toHaveLength(8);
  });

  it('stores each copy as text under the name it had, and nothing for a refused one (no object left behind either)', async () => {
    for (const [k, mime] of [['notes', 'text/markdown'], ['readme', 'text/markdown'], ['txt', 'text/plain'], ['htmlMd', 'text/markdown'], ['scriptMd', 'text/markdown'], ['cmt', 'text/markdown']] as const) {
      const f = await at(k);
      expect(f, k).toBeTruthy();
      expect(f!['mime'], k).toBe(mime);
      expect(String(f!['filename']).replace(/^linear-[0-9a-f]{24}-/, ''), k).toBe(NAMES[k]);
      expect(Number(f!['size']), k).toBe(BODIES[k]!.length);
    }
    for (const k of Object.keys(REFUSED)) expect(await at(k as keyof typeof U), `${k} is not stored`).toBeUndefined();
    expect(await at('bigMd')).toBeUndefined();
    expect(await files()).toHaveLength(6);
    expect(await filesOnDisk()).toBe(6);
  });

  it('points each link at its copy (same name, new address) and the link opens the copy with the file\'s own bytes', async () => {
    const dump = JSON.stringify([(await documentRows()).map((r) => r['content']), (await commentRows()).map((r) => r['body'])]);
    for (const k of COPIED) {
      const f = (await at(k))!;
      expect(dump, k).toContain(`/api/v1/files/${f['id']}`);
      expect(dump, k).not.toContain(U[k]);
      const res = await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}` });
      expect(res.statusCode, k).toBe(200);
      expect(res.rawPayload.equals(BODIES[k]!), `${k}: the copy is the file`).toBe(true);
    }
    expect(dump).toContain(NAMES.notes);
    // What was refused still points at Linear, and only the six addresses changed.
    for (const k of Object.keys(REFUSED)) expect(dump, k).toContain(U[k as keyof typeof U]);
    let restored = dump;
    for (const k of COPIED) restored = restored.replaceAll(`/api/v1/files/${(await at(k))!['id']}`, U[k]);
    expect(restored).toBe(docsBefore);
  });

  it('asked Linear once per address, with the key, only on uploads.linear.app', () => {
    expect(runSeen).toHaveLength(14);
    for (const s of runSeen) expect(new URL(s.url).hostname).toBe('uploads.linear.app');
  });

  describe('served through the real route: a download, never a page (an HTML or script file renamed to .md cannot run)', () => {
    it.each(['notes', 'readme', 'txt', 'htmlMd', 'scriptMd', 'cmt'] as const)('%s: opaque type, attachment, nosniff, sandbox CSP', async (k) => {
      const f = (await at(k))!;
      const res = await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}` });
      expect(res.headers['content-type']).toBe(OCTET);
      expect(String(res.headers['content-type'])).not.toMatch(/html|svg|xml|javascript|markdown|text\//);
      expect(String(res.headers['content-disposition'])).toMatch(new RegExp(`^attachment; filename="${NAMES[k].replace('.', '\\.')}"`));
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toContain('sandbox');
    });

    it('the HTML renamed to .md really is HTML bytes (so the headers above are what keeps it from running), and a range request cannot change how it is served', async () => {
      const f = (await at('htmlMd'))!;
      const res = await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}`, headers: { range: 'bytes=0-10' } });
      expect(res.headers['content-type']).toBe(OCTET);
      expect(String(res.headers['content-disposition'])).toMatch(/^attachment/);
      expect((await app.inject({ method: 'GET', url: `/api/v1/files/${f['id']}` })).body).toContain('<script>');
    });

    it('the signed download is an attachment as well', async () => {
      const f = (await at('htmlMd'))!;
      const minted = (await asAdmin('POST', `/workspaces/${ws}/files/${f['id']}/download-url`)).json();
      const res = await app.inject({ method: 'GET', url: String(minted.url).replace(/^https?:\/\/[^/]+/, '') });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['content-disposition'])).toMatch(/^attachment/);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-type']).toBe(OCTET);
    });
  });

  describe('a repeated run is safe', () => {
    it('copies nothing twice, fetches none of the finished files again, and leaves the text alone', async () => {
      const before = { files: await files(), disk: await filesOnDisk(), docs: JSON.stringify([(await documentRows()).map((r) => r['content']), (await commentRows()).map((r) => r['body'])]) };
      seen = [];
      const res = await copy();
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().counts).toMatchObject({ copied: 0, copied_files: 0, failed: 8 }); // the six finished ones are not in the run at all, or are already_done
      for (const k of COPIED) expect(seen.filter((s) => s.url === U[k]), `${k} is not fetched again`).toHaveLength(0);
      expect({ files: await files(), disk: await filesOnDisk(), docs: JSON.stringify([(await documentRows()).map((r) => r['content']), (await commentRows()).map((r) => r['body'])]) }).toEqual(before);
    }, 60_000);
  });
});

describe('the one rule, at the shared store (what every importer that copies files gets)', () => {
  const bodyOf = (b: Buffer) => new Response(b as never).body;
  const store = (filename: string, b: Buffer) => app.get(FilesService).storeImportedFile(ws, { filename, body: bodyOf(b) }, 'tester');
  const count = async () => Number((await rows(sql`select count(*)::int n from workspace_files where workspace_id = ${ws}`))[0]!['n']);

  it('takes a .md and a .txt whose content is text, whatever the host called them', async () => {
    expect(await store('a.md', NOTES)).toMatchObject({ ok: true, mime: 'text/markdown', kind: 'text', size: NOTES.length });
    expect(await store('a.txt', NOTES)).toMatchObject({ ok: true, mime: 'text/plain' });
    expect(await store('Notes', NOTES)).toMatchObject({ ok: false, reason: 'type_not_allowed' }); // no name that says text: still refused
  });

  it('refuses a binary file, a picture, a PDF, and a file that is only text at its start, named .md', async () => {
    const before = await count();
    expect(await store('a.md', BINARY)).toEqual({ ok: false, reason: 'type_not_allowed', detected: 'binary' });
    expect(await store('a.md', PNG)).toMatchObject({ ok: false, reason: 'type_not_allowed' });
    expect(await store('a.md', PDF)).toMatchObject({ ok: false, reason: 'type_not_allowed' });
    expect(await store('a.md', LATE_NUL)).toEqual({ ok: false, reason: 'type_not_allowed', detected: 'not_text' });
    expect(await store('a.md', LATE_BAD)).toEqual({ ok: false, reason: 'type_not_allowed', detected: 'not_text' });
    expect(await store('a.txt', LATE_NUL)).toEqual({ ok: false, reason: 'type_not_allowed', detected: 'not_text' });
    expect(await store('a.csv', LATE_BAD)).toEqual({ ok: false, reason: 'type_not_allowed', detected: 'not_text' });
    expect(await count()).toBe(before);
  });

  it('a text file past the limit is still too_large (the size rules did not move)', async () => {
    expect(await app.get(FilesService).storeImportedFile(ws, { filename: 'big.md', body: bigText(3 * MIB), maxBytes: 2 * MIB }, 'tester')).toEqual({ ok: false, reason: 'too_large', limit: 2 * MIB });
  });
});
