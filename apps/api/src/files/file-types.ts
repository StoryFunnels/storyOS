import { sniffImageMime } from './image-sniff';

/**
 * Ticket #1514 - what a COPIED file (a video, a PDF, a document) is, decided from its BYTES, and how each type may be served.
 *
 * WHY AN ALLOW-LIST. A copy is a file somebody else's service handed us; we serve it from the app's own origin (`GET /api/v1/files/:id`),
 * so anything a browser would EXECUTE from there runs as the viewer. So nothing is stored unless its bytes are one of the types below, and
 * the type that decides is the one the BYTES show: neither the type the other side declared, nor the extension in the address, nor the
 * name in the text is consulted for what the file IS (`video/mp4` over HTML bytes is refused; `evil.mp4` holding an SVG is refused).
 *
 * THE FOUR WAYS A STORED FILE IS SERVED (`serveMode`), by the stored type:
 *  - `image`  : png, jpeg, gif, webp - inline, as before (ticket #1031).
 *  - `media`  : mp4, webm, quicktime video - inline with its own type, so a <video> or a browser tab plays it. A video response is a media
 *               resource, not a document: it is never parsed as markup, and `nosniff` goes with it (no sandbox CSP: Chrome will not play a video opened on its own under one).
 *  - `pdf`    : inline with its own type (a browser's own viewer opens it), `nosniff`, no CSP (a sandbox CSP stops the viewer).
 *  - `attachment`: everything else on the list (zip, Office files, text, csv) - forced to a download as `application/octet-stream`.
 * Anything else that is stored (a row from before this list existed, or a bug that let a type through) is also `attachment`: the serve
 * route re-reads the first bytes of a media or PDF file and falls back to `attachment` when they do not match the stored type.
 *
 * NEVER ALLOWED (named in the report so the admin knows): HTML, SVG, XML/XHTML, JavaScript, MHTML and any other text a browser would run
 * as a page. They are not on the list, and the text sniffer below rejects markup outright even for a `.txt` or `.csv` name.
 *
 * TEXT, ticket #1536. Plain text (`.txt`), CSV (`.csv`) and Markdown (`.md`) have no signature, and Linear serves a Markdown file as
 * `application/octet-stream`, so they are taken by NAME + CONTENT, in this one place (`TEXT_TYPES`, `sniffText`, `textGuard`), for every
 * importer that goes through `FilesService.storeImportedFile`: the name must end in one of the three, and the whole content (not only the
 * first bytes) must be valid UTF-8 with no NUL byte. The declared type is never consulted. A text file is stored with a text type and is
 * ALWAYS served as an opaque download (`serveModeOf` gives `attachment`), so even a Markdown file that is really a web page cannot run.
 */
export type FileKind = 'image' | 'video' | 'pdf' | 'archive' | 'office' | 'text';
export type ServeMode = 'image' | 'media' | 'pdf' | 'attachment';

export interface ClassifiedFile {
  mime: string;
  kind: FileKind;
}

/** Bytes needed to decide every type below (an `ftyp` box, an EBML header with its doctype, a PDF header). */
export const SNIFF_BYTES = 4096;

const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString('latin1');

/** ISO base media (`ftyp` box at offset 4): QuickTime when the major brand is `qt  `, otherwise MP4 (mp42, isom, avc1, M4V ...). */
function sniffIsoVideo(head: Buffer): ClassifiedFile | null {
  if (head.length < 12 || ascii(head, 4, 8) !== 'ftyp') return null;
  const size = head.readUInt32BE(0);
  if (size !== 1 && size < 12) return null; // a box smaller than its own header is not a box
  const brand = ascii(head, 8, 12);
  // Audio-only and image brands share the container; only video-capable brands are accepted.
  if (['M4A ', 'M4B ', 'M4P ', 'heic', 'heix', 'mif1', 'avif', 'crx '].includes(brand)) return null;
  return brand === 'qt  ' ? { mime: 'video/quicktime', kind: 'video' } : { mime: 'video/mp4', kind: 'video' };
}

/** WebM: the EBML magic, and the document type `webm` inside the first bytes (a Matroska `.mkv` says `matroska` and is not on the list). */
function sniffWebm(head: Buffer): ClassifiedFile | null {
  if (head.length < 8 || head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) return null;
  return head.subarray(0, 64).includes(Buffer.from('webm', 'latin1')) ? { mime: 'video/webm', kind: 'video' } : null;
}

const sniffPdf = (head: Buffer): ClassifiedFile | null => (head.length >= 5 && ascii(head, 0, 5) === '%PDF-' ? { mime: 'application/pdf', kind: 'pdf' } : null);

/** A zip (and so the Office formats, which are zips). Served as a download whatever it holds. */
function sniffZip(head: Buffer, filename: string): ClassifiedFile | null {
  if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b || head[2] !== 0x03 || head[3] !== 0x04) return null;
  const ext = extensionOf(filename);
  const office: Record<string, string> = {
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  // The name only picks between two harmless labels of the same bytes (a zip); it never makes anything servable.
  return office[ext] ? { mime: office[ext]!, kind: 'office' } : { mime: 'application/zip', kind: 'archive' };
}

/** The text types taken by name, and the type each is stored as. ONE table: the copy, the dry run and the stored name all read it (ticket #1536). */
export const TEXT_TYPES: Record<string, { mime: string }> = {
  txt: { mime: 'text/plain' },
  csv: { mime: 'text/csv' },
  md: { mime: 'text/markdown' },
};
export const isTextName = (filename: string): boolean => Object.hasOwn(TEXT_TYPES, extensionOf(filename));

/**
 * Plain text, CSV and Markdown have no signature, so they are accepted only when the NAME says `.txt`, `.csv` or `.md`, the head has no NUL
 * byte, is valid UTF-8 (and `textGuard` holds the rest of the file to the same), and, for `.txt` and `.csv`, does not look like markup or
 * script (it does not start with `<`, and holds no `<script` / `<html` / `<svg`). It is served as a download in any case; this is a second
 * wall, not the only one.
 *
 * MARKDOWN IS ALLOWED TO CONTAIN HTML (a README starts with `<img>`, a note folds with `<details>`): an HTML-looking `.md` is still text,
 * so it is taken, and it is safe because of how it is SERVED (a download of opaque bytes, `nosniff`, a sandbox CSP), which a test proves
 * through the real route. A file that is not text at all (a picture, a PDF, a zip, a binary) is refused under a `.md` name rather than stored
 * under its real type: a name that says Markdown promises text.
 */
function sniffText(head: Buffer, filename: string): ClassifiedFile | null {
  const ext = extensionOf(filename);
  const type = Object.hasOwn(TEXT_TYPES, ext) ? TEXT_TYPES[ext]! : null;
  if (!type) return null;
  if (head.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length));
  } catch {
    // A head cut off at SNIFF_BYTES may end in the middle of a multi-byte character; only a failure before the last 4 bytes means the text is
    // not UTF-8. A file that ENDS inside the head has no such excuse: a broken character at its end is a broken file.
    if (head.length < SNIFF_BYTES) return null;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, Math.max(0, head.length - 4)));
    } catch {
      return null;
    }
  }
  if (ext !== 'md') {
    const lead = text.replace(/^\uFEFF/, '').trimStart();
    if (lead.startsWith('<')) return null;
    if (/<\s*(script|html|svg|iframe|\?xml|!doctype)/i.test(text)) return null;
  }
  return { mime: type.mime, kind: 'text' };
}

/**
 * The check on EVERYTHING after the head, for a file stored as text: no NUL byte and valid UTF-8 from the first byte to the last. The head
 * check cannot see a binary tail, and a text file is held to the same rule over its whole length. Feed it every chunk in order; `finish()`
 * answers for the end (a multi-byte character cut off by the end of the file). Each returns false when the content is not text.
 */
export function textGuard(): { chunk(bytes: Uint8Array): boolean; finish(): boolean } {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return {
    chunk(bytes) {
      if (bytes.includes(0)) return false;
      try {
        decoder.decode(bytes, { stream: true });
        return true;
      } catch {
        return false;
      }
    },
    finish() {
      try {
        decoder.decode();
        return true;
      } catch {
        return false;
      }
    },
  };
}

export const extensionOf = (filename: string): string => /\.([A-Za-z0-9]{1,8})$/.exec(filename.trim())?.[1]?.toLowerCase() ?? '';

/** The types that have a signature (pictures, video, PDF, zip). */
function sniffBinary(head: Buffer, filename: string): ClassifiedFile | null {
  const image = sniffImageMime(head);
  if (image) return { mime: image, kind: 'image' };
  return sniffIsoVideo(head) ?? sniffWebm(head) ?? sniffPdf(head) ?? sniffZip(head, filename);
}

/**
 * What the file is, from its first `SNIFF_BYTES` bytes, or null when it is not on the allow-list. `filename` is used for the two things
 * bytes cannot say (a plain-text file, and which Office label a zip gets) and for nothing that makes a file more servable.
 */
export function classifyFile(head: Buffer, filename = ''): ClassifiedFile | null {
  // A name that says Markdown promises text: a picture, video, PDF or zip under it is refused (ticket #1536), not stored under its real type.
  const binary = sniffBinary(head, filename);
  if (extensionOf(filename) === 'md') return binary ? null : sniffText(head, filename);
  return binary ?? sniffText(head, filename);
}

/**
 * A fixed word for what a REFUSED file looks like, for the report ("type_not_allowed: html"). Never the other side's text: only one of
 * these words, or `unknown`. Markup is named so an admin can tell "a login page where a video should be" from "a format we do not take".
 */
export function describeRefused(head: Buffer): string {
  if (head.length === 0) return 'empty';
  const text = head.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'))) return 'svg';
  if (text.startsWith('<!doctype html') || text.startsWith('<html') || text.startsWith('<head') || text.startsWith('<body') || text.startsWith('<script')) return 'html';
  if (text.startsWith('<?xml') || text.startsWith('<')) return 'xml';
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'matroska';
  if (head.length >= 12 && ascii(head, 4, 8) === 'ftyp') return 'iso-media-other';
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  if (head.length >= 4 && ascii(head, 0, 4) === 'Rar!') return 'rar';
  if (head.length >= 6 && ascii(head, 0, 6) === '7z\xbc\xaf\x27\x1c') return '7z';
  if (head.length >= 4 && ascii(head, 0, 4) === 'RIFF') return 'riff';
  if (head.length >= 3 && ascii(head, 0, 3) === 'ID3') return 'mp3';
  if (text.startsWith('mime-version') || text.startsWith('from:')) return 'mhtml';
  if (head.includes(0)) return 'binary'; // none of the named kinds above, and a NUL byte: not text (ticket #1536)
  return 'unknown';
}

/** How a stored type is served. Only a type this module put there, over bytes that still match, is anything but a download. */
export function serveModeOf(storedMime: string): ServeMode {
  if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(storedMime)) return 'image';
  if (['video/mp4', 'video/webm', 'video/quicktime'].includes(storedMime)) return 'media';
  if (storedMime === 'application/pdf') return 'pdf';
  return 'attachment';
}

/** Do the first bytes of a stored file still say what its stored type claims? (The serve route's check before it replays a type inline.) */
export function bytesMatchStoredMime(head: Buffer, storedMime: string): boolean {
  const found = classifyFile(head);
  return found !== null && found.mime === storedMime;
}

/** The part of a stored file name a person gave it: the copy's `linear-<key>-` bookkeeping prefix is not part of the name they see. */
export const publicFilename = (stored: string): string => stored.replace(/^[a-z]+-[0-9a-f]{24}-/, '') || 'download';

const EXTENSION_OF_MIME: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'application/pdf': 'pdf', 'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt', 'text/csv': 'csv', 'text/markdown': 'md',
};

/** The name as it was, with the extension of what its bytes are added ONLY when the name has none ("Demo clip" -> "Demo clip.webm"): a copy opens in the right program. */
export function withExtensionOf(filename: string, mime: string): string {
  const ext = EXTENSION_OF_MIME[mime];
  return !ext || extensionOf(filename) ? filename : `${filename}.${ext}`;
}

/**
 * The dry run's PREDICTION (ticket #1514), from what the other side DECLARES (a real copy decides from the bytes): is this type on the list?
 * A generic or missing type falls back to the name's extension. Never used to store or serve anything.
 */
export function declaredTypeAllowed(declared: string | null, filename: string): boolean {
  const mime = (declared ?? '').split(';')[0]!.trim().toLowerCase();
  const ext = extensionOf(filename);
  const nameIsOnTheList = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'webm', 'mov', 'pdf', 'zip', 'docx', 'xlsx', 'pptx', ...Object.keys(TEXT_TYPES)].includes(ext);
  // A text type is taken by NAME (`sniffText`), whatever the host declares (Linear says `application/octet-stream` for a Markdown file),
  // so the prediction goes by the name for a text type and for a generic one alike (ticket #1536).
  if (mime && Object.values(TEXT_TYPES).some((t) => t.mime === mime)) return nameIsOnTheList;
  if (mime && EXTENSION_OF_MIME[mime]) return true;
  if (mime && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') return false;
  return nameIsOnTheList;
}
