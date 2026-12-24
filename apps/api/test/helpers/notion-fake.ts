import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Ticket #258 - a fake Notion API (and the host that serves Notion-hosted files), served from JSON files in test/fixtures/notion/<set>/.
 *
 * THE FIXTURES ARE HAND-WRITTEN FROM NOTION'S PUBLISHED DEVELOPER DOCUMENTATION (generate_fixtures.mjs). THEY ARE NOT RECORDINGS OF A LIVE
 * WORKSPACE: no integration token existed when they were written. They prove the importer's behaviour on the documented shapes; they do not prove
 * Notion answers with those shapes. To replace them with a recording, see test/fixtures/notion/README.md (a read-only script, the token from an
 * environment variable only): the fake serves whatever files are in the folders, so a recording drops in without a code change.
 *
 *   databases/<id>.json   GET /v1/databases/{id}
 *   rows/<dbid>.json      POST /v1/databases/{id}/query, an array of page objects
 *   pages/<id>.json       GET /v1/pages/{id}   (a database row is found in rows/ too)
 *   blocks/<id>.json      GET /v1/blocks/{id}/children, an array of block objects (a page is a block)
 *   relation-items.json   GET /v1/pages/{id}/properties/{prop}: "<pageId>.<propId>" -> the full list of related page ids
 *   files/<name>          what the file host serves
 *
 * What it does like the real thing: Bearer authentication on api.notion.com only, and the Notion-Version header must be the one the importer
 * is written for; `page_size` (max 100) with an opaque `start_cursor`; POST /v1/search with an object filter; 404 for what the integration was
 * not given; a 429 with Retry-After can be injected; the file host answers a signed-looking address and records every header it was sent, so a
 * test can prove no credential ever reached it; a host that is not Notion's answers anything (and the test proves it was never asked).
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../fixtures/notion');

export interface FakeRequest { host: string; path: string; method: string; query: URLSearchParams; authorization: string | null; headers: Record<string, string>; body: unknown }

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface NotionFake {
  transport: typeof fetch;
  requests: FakeRequest[];
  apiCalls(): FakeRequest[];
  fileCalls(): FakeRequest[];
  otherCalls(): FakeRequest[];
  rateLimitNext(n: number): void;
  /** Make the file host answer this status for every file (410 / 403: the signed address expired). null clears it. */
  setFileStatus(status: number | null): void;
  failNext(n: number): void;
  extraFiles: Record<string, { body: Buffer; type: string }>;
  token: string;
  /** Edit the data between runs. */
  databases: Record<string, J>;
  rows: Record<string, J[]>;
  pages: Record<string, J>;
  blocks: Record<string, J[]>;
  relationItems: Record<string, string[]>;
}

const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const MIME: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', mp4: 'video/mp4' };
export const NOTION_FILE_HOST = 'prod-files-secure.s3.us-west-2.amazonaws.com';

export function makeNotionFake(opts: { set?: string; token: string }): NotionFake {
  const dir = join(ROOT, opts.set ?? 'pinewood');
  const load = (sub: string) => Object.fromEntries(readdirSync(join(dir, sub)).map((f) => [f.replace(/\.json$/, ''), readJson(join(dir, sub, f))]));
  const databases: Record<string, J> = load('databases');
  const rows: Record<string, J[]> = load('rows');
  const pages: Record<string, J> = load('pages');
  const blocks: Record<string, J[]> = load('blocks');
  const relationItems: Record<string, string[]> = readJson(join(dir, 'relation-items.json'));
  const me = readJson(join(dir, 'users-me.json'));
  const requests: FakeRequest[] = [];
  let limited = 0;
  let failing = 0;
  let fileStatus: number | null = null;
  const extraFiles: NotionFake['extraFiles'] = {};

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const missing = (what: string) => json({ object: 'error', status: 404, code: 'object_not_found', message: `Could not find ${what} with ID. Make sure the relevant pages and databases are shared with your integration.` }, 404);
  const list = (all: J[], url: URL, body: J | null) => {
    const size = Math.min(100, Number(body?.['page_size'] ?? url.searchParams.get('page_size') ?? 100));
    const cursor = (body?.['start_cursor'] as string | undefined) ?? url.searchParams.get('start_cursor');
    const start = cursor ? Number(cursor.replace(/^cur/, '')) : 0;
    const slice = all.slice(start, start + size);
    const end = start + slice.length;
    return json({ object: 'list', results: slice, next_cursor: end < all.length ? `cur${end}` : null, has_more: end < all.length });
  };
  const allPages = (): J[] => [...Object.values(pages), ...Object.values(rows).flat()];
  const findPage = (id: string): J | undefined => allPages().find((p) => p['id'] === id);

  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    let body: J | null = null;
    if (typeof init?.body === 'string') { try { body = JSON.parse(init.body); } catch { body = null; } }
    const req: FakeRequest = { host: url.host, path: url.pathname, method: (init?.method ?? 'GET').toUpperCase(), query: url.searchParams, authorization: headers['authorization'] ?? null, headers, body };
    requests.push(req);

    if (url.host === NOTION_FILE_HOST) {
      if (fileStatus) return new Response('gone', { status: fileStatus });
      const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const extra = extraFiles[name];
      if (extra) return new Response(new Uint8Array(extra.body), { status: 200, headers: { 'content-type': extra.type } });
      const file = join(dir, 'files', name);
      if (!existsSync(file)) return new Response('not found', { status: 404 });
      return new Response(new Uint8Array(readFileSync(file)), { status: 200, headers: { 'content-type': MIME[name.split('.').pop() ?? ''] ?? 'application/octet-stream' } });
    }
    if (url.host !== 'api.notion.com') return new Response('someone else\'s host', { status: 200 });

    if (failing > 0) { failing--; throw new TypeError('fake network failure'); }
    if (req.authorization !== `Bearer ${opts.token}`) return json({ object: 'error', status: 401, code: 'unauthorized', message: 'API token is invalid.' }, 401);
    if (headers['notion-version'] !== '2022-06-28') return json({ object: 'error', status: 400, code: 'invalid_request', message: 'unexpected Notion-Version' }, 400);
    if (limited > 0) { limited--; return json({ object: 'error', status: 429, code: 'rate_limited', message: 'rate limited' }, 429, { 'retry-after': '1' }); }

    const p = url.pathname;
    if (p === '/v1/users/me') return json(me);
    if (p === '/v1/search' && req.method === 'POST') {
      const kind = (body?.['filter'] as J | undefined)?.['value'];
      const all = kind === 'database'
        ? Object.values(databases)
        : [...Object.values(pages), ...Object.values(rows).flat()];
      return list(all, url, body);
    }
    let m = p.match(/^\/v1\/databases\/([0-9a-f-]+)$/);
    if (m) return databases[m[1]!] ? json(databases[m[1]!]) : missing('database');
    m = p.match(/^\/v1\/databases\/([0-9a-f-]+)\/query$/);
    if (m && req.method === 'POST') return rows[m[1]!] ? list(rows[m[1]!]!, url, body) : missing('database');
    m = p.match(/^\/v1\/pages\/([0-9a-f-]+)$/);
    if (m) { const pg = findPage(m[1]!); return pg ? json(pg) : missing('page'); }
    m = p.match(/^\/v1\/pages\/([0-9a-f-]+)\/properties\/([^/]+)$/);
    if (m) {
      const ids = relationItems[`${m[1]}.${m[2]}`];
      if (!ids) return missing('property');
      return list(ids.map((id) => ({ object: 'property_item', type: 'relation', id: 'x', relation: { id } })), url, null);
    }
    m = p.match(/^\/v1\/blocks\/([0-9a-f-]+)\/children$/);
    if (m) return blocks[m[1]!] ? list(blocks[m[1]!]!, url, null) : missing('block');
    return json({ object: 'error', status: 404, code: 'invalid_request_url', message: 'Invalid request URL.' }, 404);
  }) as typeof fetch;

  return {
    transport, requests,
    apiCalls: () => requests.filter((r) => r.host === 'api.notion.com'),
    fileCalls: () => requests.filter((r) => r.host === NOTION_FILE_HOST),
    otherCalls: () => requests.filter((r) => r.host !== 'api.notion.com' && r.host !== NOTION_FILE_HOST),
    rateLimitNext: (n) => { limited = n; },
    setFileStatus: (s) => { fileStatus = s; },
    failNext: (n) => { failing = n; },
    token: opts.token, extraFiles, databases, rows, pages, blocks, relationItems,
  };
}

export const NT = {
  clients: 'dc000001-0000-4000-8000-000000000001',
  projects: 'dc000002-0000-4000-8000-000000000002',
  handbook: 'a1000000-0000-4000-8000-000000000001',
  onboarding: 'a1000000-0000-4000-8000-000000000002',
  policies: 'a1000000-0000-4000-8000-000000000003',
  holidays: 'a1000000-0000-4000-8000-000000000004',
  riverside: 'cc000001-0000-4000-8000-000000000001',
  cedar: 'cc000002-0000-4000-8000-000000000002',
  harbour: 'cc000003-0000-4000-8000-000000000003',
  project1: 'ac000001-0000-4000-8000-000000000001',
} as const;
