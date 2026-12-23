import { createHash } from 'node:crypto';

/**
 * Ticket #1478 - finding and rewriting Linear-hosted upload addresses inside stored text.
 *
 * Pure functions, no I/O, so the rules that decide WHICH address is Linear's (and so may be sent the workspace's Linear credential) and
 * WHAT is touched in a stored document are testable on their own, and reusable by the import itself.
 *
 * What the importer really stores (markdown-to-blocks.ts): `![alt](url)` becomes a "!" text run followed by a link inline node whose
 * `href` is the address; `![](url)` and a bare address stay plain text. A BlockNote image block carries the address in `props.url`.
 * The same walk handles all of them, and a legacy comment's segment array, because it only looks at string leaves.
 */

/** The ONE host the Linear credential may ever be sent to. Compared exactly, never with endsWith / includes. */
export const LINEAR_UPLOAD_HOST = 'uploads.linear.app';

/**
 * The address as a URL, when - and only when - it is an https address on exactly `uploads.linear.app`: no userinfo (so
 * `https://uploads.linear.app@evil.test/` and `https://evil.test\@uploads.linear.app/` are refused), the default port, a path.
 * `new URL` lower-cases the host, so `UPLOADS.LINEAR.APP` is the same host; a lookalike (`uploads.linear.app.evil.test`,
 * `evil.test/uploads.linear.app`, `notuploads.linear.app`) is a different host and is refused.
 */
export function parseLinearUploadUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.hostname !== LINEAR_UPLOAD_HOST) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port !== '') return null; // https default port only (URL drops :443 itself)
  if (url.pathname.length <= 1) return null;
  return url;
}

export const isLinearUploadUrl = (raw: string): boolean => parseLinearUploadUrl(raw) !== null;

/** Origin + path, with the query and fragment (which may carry a token) left off: what a report or a copy key is made from. */
export function redactLinearUrl(raw: string): string {
  const url = parseLinearUploadUrl(raw);
  return url ? `${url.origin}${url.pathname}` : '(not a Linear upload address)';
}

/** A short stable key for one upload, from its address without the query: the same image has the same key in every document that shows it. */
export function linearUploadKey(raw: string): string {
  return createHash('sha256').update(redactLinearUrl(raw)).digest('hex').slice(0, 24);
}

/** String properties whose WHOLE value is an address: a block's `props.url`, a link's `href`, a legacy `src`. */
const ADDRESS_KEYS = new Set(['url', 'href', 'src']);

/**
 * An address inside running text: only where it starts the string or follows whitespace or an opening bracket/quote, and the host is
 * followed by a slash. So `https://evil.test/?u=https://uploads.linear.app/x` (preceded by `=`) and
 * `https://uploads.linear.app.evil.test/x` (no slash after `app`) are not matched, and a candidate is still validated by
 * `parseLinearUploadUrl` before it counts.
 */
const TEXT_ADDRESS = /(?<=^|[\s(["'<])https:\/\/uploads\.linear\.app\/[^\s)\]"'<>]+/g;

function textAddresses(text: string): string[] {
  if (!text.includes(LINEAR_UPLOAD_HOST)) return [];
  return [...text.matchAll(TEXT_ADDRESS)].map((m) => m[0]).filter(isLinearUploadUrl);
}

/** Every distinct Linear upload address in a stored JSON value (a document's blocks, a comment's body), in first-seen order. */
export function findLinearUploadUrls(value: unknown): string[] {
  const seen = new Set<string>();
  const walk = (node: unknown, key?: string): void => {
    if (typeof node === 'string') {
      if (key && ADDRESS_KEYS.has(key)) {
        if (isLinearUploadUrl(node)) seen.add(node.trim());
        return;
      }
      for (const a of textAddresses(node)) seen.add(a);
      return;
    }
    if (Array.isArray(node)) return node.forEach((n) => walk(n));
    if (node && typeof node === 'object') for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, k);
  };
  walk(value);
  return [...seen];
}

/**
 * The same value with each address in `replacements` swapped for its copy - and NOTHING else: every other string, number, key and its
 * position is carried over unchanged (the walk copies a node only on the path to a change, and untouched subtrees are the very same
 * objects). An address that is not a Linear upload address, or not in the map, is left alone. `changed` is false when nothing matched,
 * so a caller never writes an unchanged document.
 */
export function rewriteLinearUploadUrls<T>(value: T, replacements: ReadonlyMap<string, string>): { value: T; changed: boolean } {
  let changed = false;
  const walk = (node: unknown, key?: string): unknown => {
    if (typeof node === 'string') {
      if (key && ADDRESS_KEYS.has(key)) {
        const to = isLinearUploadUrl(node) ? replacements.get(node.trim()) : undefined;
        if (to === undefined) return node;
        changed = true;
        return to;
      }
      if (!node.includes(LINEAR_UPLOAD_HOST)) return node;
      const next = node.replace(TEXT_ADDRESS, (match) => {
        const to = isLinearUploadUrl(match) ? replacements.get(match) : undefined;
        if (to === undefined) return match;
        changed = true;
        return to;
      });
      return next;
    }
    if (Array.isArray(node)) {
      let copy: unknown[] | null = null;
      node.forEach((n, i) => {
        const r = walk(n);
        if (r !== n) (copy ??= node.slice())[i] = r;
      });
      return copy ?? node;
    }
    if (node && typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      let copy: Record<string, unknown> | null = null;
      for (const k of Object.keys(obj)) {
        const r = walk(obj[k], k);
        if (r !== obj[k]) (copy ??= { ...obj })[k] = r;
      }
      return copy ?? node;
    }
    return node;
  };
  const result = walk(value) as T;
  return { value: result, changed };
}


/**
 * Ticket #1514 - the NAME a person gave each Linear upload, from the text that shows it: a file is written `[name.mp4](address)` (or
 * `![name](address)`), stored as a link node whose content is the name. Address -> first usable name (not an address itself, not empty).
 * The name is DATA from the stored text: callers clean it before it becomes a file name.
 */
export function findLinearUploadNames(value: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const note = (address: string, name: string) => {
    const clean = name.replace(/\s+/g, ' ').trim();
    if (!clean || /^https?:\/\//i.test(clean) || names.has(address)) return;
    names.set(address, clean);
  };
  const textOf = (node: unknown): string => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node && typeof node === 'object') {
      const o = node as Record<string, unknown>;
      if (typeof o['text'] === 'string') return o['text'];
      return textOf(o['content']);
    }
    return '';
  };
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      // Markdown left as text: `[name](address)` / `![name](address)`.
      if (!node.includes(LINEAR_UPLOAD_HOST)) return;
      for (const m of node.matchAll(/!?\[([^\]]*)\]\((https:\/\/uploads\.linear\.app\/[^\s)]+)\)/g)) if (isLinearUploadUrl(m[2]!)) note(m[2]!, m[1]!);
      return;
    }
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      const o = node as Record<string, unknown>;
      if (o['type'] === 'link' && typeof o['href'] === 'string' && isLinearUploadUrl(o['href'])) note(o['href'].trim(), textOf(o['content']));
      for (const v of Object.values(o)) walk(v);
    }
  };
  walk(value);
  return names;
}
