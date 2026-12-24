import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesMatchStoredMime, classifyFile, declaredTypeAllowed, describeRefused, isTextName, publicFilename, serveModeOf, textGuard, withExtensionOf } from './file-types';
import { dispositionFilename } from './remote-file-fetch';
import { parseRange } from './files.service';
import { LocalDiskStorage, S3Storage } from '../attachments/storage';
import { findLinearUploadNames } from '../integrations/linear-image-urls';

/** Ticket #1514 - what a copied file IS (from its bytes), how it is served, and the small pure pieces around it. */
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const ftyp = (brand: string) => Buffer.concat([u32(24), Buffer.from('ftyp'), Buffer.from(brand), u32(0), Buffer.from(brand), Buffer.from('mp41')]);
const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.from('webm')]);
const html = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe('classifyFile: the bytes decide, the name and the declared type do not', () => {
  it.each([
    ['mp4 (isom)', ftyp('isom'), 'a.mp4', 'video/mp4'],
    ['mp4 (mp42)', ftyp('mp42'), 'noext', 'video/mp4'],
    ['quicktime', ftyp('qt  '), 'a.mov', 'video/quicktime'],
    ['webm', webm, 'a.webm', 'video/webm'],
    ['pdf', Buffer.from('%PDF-1.4\n'), 'a.pdf', 'application/pdf'],
    ['zip', Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), 'a.zip', 'application/zip'],
    ['docx (a zip, labelled by the name)', Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), 'a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['text', Buffer.from('hello\nworld\n'), 'a.txt', 'text/plain'],
    ['csv', Buffer.from('a,b\n1,2\n'), 'a.csv', 'text/csv'],
    ['markdown', Buffer.from('# Notes\n\n- one\n- two\n'), 'notes.md', 'text/markdown'],
    ['markdown, upper-case name', Buffer.from('# Notes\n'), 'README.MD', 'text/markdown'],
    ['markdown that is HTML-looking (still text; it is served as a download)', html, 'page.md', 'text/markdown'],
    ['markdown with a byte-order mark and accents', Buffer.from('\uFEFF# Café notes\n'), 'a.md', 'text/markdown'],
    ['png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'), 'a', 'image/png'],
  ])('%s', (_n, bytes, name, mime) => {
    expect(classifyFile(bytes, name)?.mime).toBe(mime);
  });

  it.each([
    ['HTML named .mp4', html, 'a.mp4'], ['HTML named .pdf', html, 'a.pdf'], ['HTML named .txt', html, 'a.txt'], ['HTML named .csv', html, 'a.csv'],
    ['SVG named .png', svg, 'a.png'], ['SVG named .mp4', svg, 'a.mp4'], ['SVG named .txt', svg, 'a.txt'],
    ['XML', Buffer.from('<?xml version="1.0"?><a/>'), 'a.xml'], ['JavaScript', Buffer.from('alert(1)'), 'a.js'],
    ['text that starts with markup', Buffer.from('  <b>hi</b>'), 'a.txt'], ['text that hides a script', Buffer.from('hi there <script>x</script>'), 'a.txt'],
    ['text that is binary', Buffer.from([104, 105, 0, 1, 2]), 'a.txt'], ['text with no .txt name', Buffer.from('hello'), 'a'], ['text named .markdown (only .txt, .csv and .md)', Buffer.from('hello'), 'a.markdown'],
    ['binary named .md', Buffer.from([104, 105, 0, 1, 2]), 'a.md'], ['a PNG named .md', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'), 'a.md'],
    ['a PDF named .md', Buffer.from('%PDF-1.4\n'), 'a.md'], ['a zip named .md', Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), 'a.md'], ['an mp4 named .md', ftyp('isom'), 'a.md'], ['bytes that are not UTF-8 named .md', Buffer.from([0xff, 0xfe, 0xfd, 0x41]), 'a.md'],
    ['audio-only mp4 (M4A)', ftyp('M4A '), 'a.mp4'], ['an image in an ISO box (heic)', ftyp('heic'), 'a.mp4'],
    ['matroska (not webm)', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.from('matroska')]), 'a.webm'],
    ['a ftyp box too small to be a box', Buffer.concat([u32(4), Buffer.from('ftypisom')]), 'a.mp4'],
    ['empty', Buffer.alloc(0), 'a.mp4'], ['a PDF header that is not at the start (a polyglot)', Buffer.concat([Buffer.from('<html>'), Buffer.from('%PDF-1.4')]), 'a.pdf'],
  ])('refuses %s', (_n, bytes, name) => {
    expect(classifyFile(bytes, name)).toBeNull();
  });

  it('names a refusal with one fixed word, never the content', () => {
    expect(describeRefused(html)).toBe('html');
    expect(describeRefused(svg)).toBe('svg');
    expect(describeRefused(Buffer.from('<?xml version="1.0"?><a/>'))).toBe('xml');
    expect(describeRefused(Buffer.from('alert(1)'))).toBe('unknown');
    expect(describeRefused(Buffer.alloc(0))).toBe('empty');
    expect(describeRefused(Buffer.from('<?xml version="1.0"?><svg/>'))).toBe('svg');
  });
});

describe('how a stored type is served', () => {
  it('only pictures, three video types and PDF are ever replayed inline; everything else, and anything script-capable, is a download', () => {
    expect(['image/png', 'image/jpeg', 'image/gif', 'image/webp'].map(serveModeOf)).toEqual(['image', 'image', 'image', 'image']);
    expect(['video/mp4', 'video/webm', 'video/quicktime'].map(serveModeOf)).toEqual(['media', 'media', 'media']);
    expect(serveModeOf('application/pdf')).toBe('pdf');
    for (const t of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'application/xml', 'text/xml', 'text/javascript', 'application/javascript', 'multipart/related', 'text/plain', 'application/zip', '', 'VIDEO/MP4', 'video/mp4; charset=utf-8', 'video/x-matroska']) {
      expect(serveModeOf(t), t).toBe('attachment');
    }
  });

  it('a stored video type over other bytes does not match', () => {
    expect(bytesMatchStoredMime(ftyp('isom'), 'video/mp4')).toBe(true);
    expect(bytesMatchStoredMime(html, 'video/mp4')).toBe(false);
    expect(bytesMatchStoredMime(ftyp('isom'), 'video/webm')).toBe(false); // an mp4 stored as webm
    expect(bytesMatchStoredMime(Buffer.from('%PDF-1.4'), 'application/pdf')).toBe(true);
    expect(bytesMatchStoredMime(html, 'application/pdf')).toBe(false);
  });
});

describe('text files, ticket #1536: taken by name AND content, always a download', () => {
  it('every text type, stored under its own type, is served as an opaque download', () => {
    for (const t of ['text/plain', 'text/csv', 'text/markdown']) expect(serveModeOf(t), t).toBe('attachment');
  });

  it('the name decides which names are text: .txt, .csv and .md, in any case, and nothing else', () => {
    for (const n of ['a.txt', 'a.CSV', 'Notes v2.md', 'README.MD']) expect(isTextName(n), n).toBe(true);
    for (const n of ['a', 'a.markdown', 'a.html', 'a.md.exe', 'md', '.mdx', 'a.js']) expect(isTextName(n), n).toBe(false);
  });

  it('the guard holds the WHOLE content to the head\'s rule: a NUL byte or invalid UTF-8 anywhere is not text', () => {
    const feed = (parts: Buffer[]) => { const g = textGuard(); return parts.every((p) => g.chunk(p)) && g.finish(); };
    expect(feed([Buffer.from('# hello\n'), Buffer.from('more\n')])).toBe(true);
    expect(feed([Buffer.from('# hello\n'), Buffer.from([104, 0, 105])])).toBe(false); // a NUL in a later chunk
    expect(feed([Buffer.from('# hello\n'), Buffer.from([0xff, 0xfe])])).toBe(false); // not UTF-8, in a later chunk
    // A character split across two chunks is fine; one cut off at the end of the file is not.
    const euro = Buffer.from('€');
    expect(feed([euro.subarray(0, 1), euro.subarray(1)])).toBe(true);
    expect(feed([Buffer.from('a'), euro.subarray(0, 2)])).toBe(false);
  });

  it('the dry run predicts by NAME for a text file, whatever the host declares', () => {
    expect(declaredTypeAllowed('application/octet-stream', 'notes.md')).toBe(true);
    expect(declaredTypeAllowed('application/octet-stream', 'notes.txt')).toBe(true);
    expect(declaredTypeAllowed('binary/octet-stream', 'Notes.MD')).toBe(true);
    expect(declaredTypeAllowed(null, 'notes.md')).toBe(true);
    expect(declaredTypeAllowed('text/markdown', 'notes.md')).toBe(true);
    // Other octet-stream files stay refused, and so does a text type under a name the copy would refuse.
    expect(declaredTypeAllowed('application/octet-stream', 'data.bin')).toBe(false);
    expect(declaredTypeAllowed('application/octet-stream', 'noname')).toBe(false);
    expect(declaredTypeAllowed('application/octet-stream', 'page.html')).toBe(false);
    expect(declaredTypeAllowed('text/markdown', 'noname')).toBe(false);
    expect(declaredTypeAllowed('text/html', 'notes.md')).toBe(false);
  });

  it('a stored text type keeps its extension when the name has none', () => {
    expect(withExtensionOf('Notes', 'text/markdown')).toBe('Notes.md');
    expect(describeRefused(Buffer.from([104, 105, 0, 1]))).toBe('binary');
  });
});

describe('names', () => {
  it('a copy keeps its name; an extension is added only when it had none', () => {
    expect(withExtensionOf('Demo clip', 'video/webm')).toBe('Demo clip.webm');
    expect(withExtensionOf('Demo clip.mov', 'video/webm')).toBe('Demo clip.mov');
    expect(withExtensionOf('Notes', 'text/plain')).toBe('Notes.txt');
    expect(withExtensionOf('x', 'application/octet-stream')).toBe('x');
  });
  it('the bookkeeping prefix is not part of the name people see', () => {
    expect(publicFilename('linear-0123456789abcdef01234567-Screen recording.mp4')).toBe('Screen recording.mp4');
    expect(publicFilename('photo.png')).toBe('photo.png');
  });
  it('reads a name from Content-Disposition', () => {
    expect(dispositionFilename('attachment; filename="a b.mp4"')).toBe('a b.mp4');
    expect(dispositionFilename("inline; filename*=UTF-8''na%C3%AFve.pdf")).toBe('naïve.pdf');
    expect(dispositionFilename(null)).toBeNull();
    expect(dispositionFilename('inline')).toBeNull();
  });
  it('finds the name a person gave a file in the stored text (link nodes and markdown left as text)', () => {
    const a = 'https://uploads.linear.app/o/1/2';
    const b = 'https://uploads.linear.app/o/3/4';
    const names = findLinearUploadNames([
      { type: 'paragraph', content: [{ type: 'text', text: '!' }, { type: 'link', href: a, content: [{ type: 'text', text: 'Demo clip' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: `see [Spec.pdf](${b}) now` }] },
      { type: 'paragraph', content: [{ type: 'link', href: 'https://evil.test/x', content: [{ type: 'text', text: 'nope' }] }] },
    ]);
    expect([...names]).toEqual([[a, 'Demo clip'], [b, 'Spec.pdf']]);
  });
});

describe('Range', () => {
  it.each([
    ['bytes=0-99', 1000, { start: 0, end: 99 }], ['bytes=900-', 1000, { start: 900, end: 999 }], ['bytes=-100', 1000, { start: 900, end: 999 }],
    ['bytes=0-99999', 1000, { start: 0, end: 999 }], ['bytes=1000-', 1000, 'unsatisfiable'], ['bytes=5-2', 1000, 'unsatisfiable'], ['bytes=-0', 1000, 'unsatisfiable'],
    ['bytes=0-1,5-9', 1000, undefined], ['items=0-1', 1000, undefined], [undefined, 1000, undefined], ['bytes=', 1000, undefined], ['bytes=0-5', 0, undefined],
  ])('%s of %s bytes', (header, size, want) => {
    expect(parseRange(header as string | undefined, size)).toEqual(want);
  });
});

describe('the storage drivers write a stream, and leave nothing when it fails', () => {
  it('local disk: the whole stream, its count, and no file when the stream errors half way', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'storyos-1514-'));
    try {
      const store = new LocalDiskStorage(dir);
      expect(await store.putStream('a/b/ok', Readable.from([Buffer.from('hello '), Buffer.from('world')]), 'text/plain')).toBe(11);
      expect((await readFile(join(dir, 'a/b/ok'))).toString()).toBe('hello world');
      const broken = Readable.from((async function* () { yield Buffer.from('partial'); throw new Error('reset'); })());
      await expect(store.putStream('a/b/broken', broken, 'text/plain')).rejects.toThrow('reset');
      expect(await readdir(join(dir, 'a/b'))).toEqual(['ok']);
      const part = await store.getStream('a/b/ok', { start: 6, end: 10 });
      expect((await part.toArray()).toString()).toBe('world');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('s3: the stream is spooled to a temporary file and sent with its length; a failed stream sends nothing', async () => {
    const sent: Array<{ input: Record<string, unknown> }> = [];
    const s3 = new S3Storage({ send: async (cmd: { input: Record<string, unknown> }) => { sent.push(cmd); if (cmd.input['Body'] && typeof (cmd.input['Body'] as Readable).on === 'function') await (cmd.input['Body'] as Readable).toArray(); return {}; } } as never);
    expect(await s3.putStream('k/1', Readable.from([Buffer.from('12345'), Buffer.from('678')]), 'video/mp4')).toBe(8);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input).toMatchObject({ Key: 'k/1', ContentLength: 8, ContentType: 'video/mp4' });
    await expect(s3.putStream('k/2', Readable.from((async function* () { yield Buffer.from('x'); throw new Error('reset'); })()), 'video/mp4')).rejects.toThrow('reset');
    expect(sent).toHaveLength(1);
  });
});
