import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Ticket #548 - a fake Airtable Web API (and the host that serves attachment files), served from JSON files in test/fixtures/airtable/<set>/.
 *
 * THE FIXTURES ARE HAND-WRITTEN FROM AIRTABLE'S PUBLISHED WEB API DOCUMENTATION. THEY ARE NOT RECORDINGS OF A LIVE BASE: no token existed when
 * they were written. They prove the importer's behaviour on the documented shape; they do not prove Airtable answers with that shape.
 * To replace them with a recording, see test/fixtures/airtable/README.md (a read-only script, the token from an environment variable only):
 * the fake serves whatever files are in the folder, with the same names, so a recording drops in without a code change.
 *
 *   bases.json            GET /v0/meta/bases
 *   schema.json           GET /v0/meta/bases/{base}/tables
 *   records/<tbl>.json    GET /v0/{base}/{table}, as an array of records keyed by field id (returnFieldsByFieldId=true)
 *   files/<name>          what the attachment host serves
 *
 * What it does like the real thing: Bearer authentication on api.airtable.com only; `pageSize` (max 100) with an opaque `offset` cursor;
 * `fields[]` limits the answer; a record's empty cells are absent; a 429 can be injected; the attachment host (dl.airtable.com) answers a
 * file from a signed-looking address and records every header it was sent, so a test can prove no credential ever reached it.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../fixtures/airtable');

export interface FakeRequest { host: string; path: string; query: URLSearchParams; authorization: string | null; headers: Record<string, string> }

export interface AirtableFake {
  /** Pass as the importer's transport (`AirtableImportService.seams.transport`). */
  transport: typeof fetch;
  /** Every request, in order, to either host. */
  requests: FakeRequest[];
  apiCalls(): FakeRequest[];
  fileCalls(): FakeRequest[];
  /** Answer the next `n` requests to the API with HTTP 429. */
  rateLimitNext(n: number): void;
  /** Make the attachment host answer 410 (the signed address expired) / 404 for every file. */
  setFileStatus(status: number | null): void;
  /** Throw a network error for the next `n` API requests. */
  failNext(n: number): void;
  /** Files the attachment host serves IN ADDITION to the fixtures' `files/` (by file name): an oversized one, a disguised one. */
  extraFiles: Record<string, { body: Buffer; type: string }>;
  /** The token the API accepts. */
  token: string;
  /** Edit the data between runs (a changed cell, a new record, a deleted one). Records are by table id. */
  records: Record<string, Array<{ id: string; createdTime?: string; fields: Record<string, unknown> }>>;
  schema: { tables: Array<Record<string, unknown>> };
  bases: { bases: Array<Record<string, unknown>> };
}

const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const MIME: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', mp4: 'video/mp4' };

export function makeAirtableFake(opts: { set?: string; token: string }): AirtableFake {
  const dir = join(ROOT, opts.set ?? 'pinewood');
  const bases = readJson(join(dir, 'bases.json'));
  const schema = readJson(join(dir, 'schema.json'));
  const records: AirtableFake['records'] = {};
  for (const f of readdirSync(join(dir, 'records'))) records[f.replace(/\.json$/, '')] = readJson(join(dir, 'records', f));
  const requests: FakeRequest[] = [];
  let limited = 0;
  let failing = 0;
  let fileStatus: number | null = null;
  const extraFiles: AirtableFake['extraFiles'] = {};
  const baseId = bases.bases[0].id as string;

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const req: FakeRequest = { host: url.host, path: url.pathname, query: url.searchParams, authorization: headers['authorization'] ?? null, headers };
    requests.push(req);

    if (url.host === 'dl.airtable.com') {
      if (fileStatus) return new Response('gone', { status: fileStatus });
      const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const extra = extraFiles[name];
      if (extra) return new Response(new Uint8Array(extra.body), { status: 200, headers: { 'content-type': extra.type } });
      const file = join(dir, 'files', name);
      if (!existsSync(file)) return new Response('not found', { status: 404 });
      const ext = name.split('.').pop() ?? '';
      return new Response(new Uint8Array(readFileSync(file)), { status: 200, headers: { 'content-type': MIME[ext] ?? 'application/octet-stream' } });
    }
    if (url.host !== 'api.airtable.com') return new Response('unexpected host', { status: 500 });

    if (failing > 0) { failing--; throw new TypeError('fake network failure'); }
    if (req.authorization !== `Bearer ${opts.token}`) return json({ error: { type: 'AUTHENTICATION_REQUIRED' } }, 401);
    if (limited > 0) { limited--; return json({ error: { type: 'RATE_LIMIT_REACHED' } }, 429); }

    if (url.pathname === '/v0/meta/bases') return json(bases);
    const meta = url.pathname.match(/^\/v0\/meta\/bases\/(app\w+)\/tables$/);
    if (meta) return meta[1] === baseId ? json(schema) : json({ error: { type: 'NOT_FOUND' } }, 404);
    const rec = url.pathname.match(/^\/v0\/(app\w+)\/(tbl\w+)$/);
    if (rec) {
      const all = records[rec[2]!];
      if (rec[1] !== baseId || !all) return json({ error: { type: 'TABLE_NOT_FOUND' } }, 404);
      const size = Math.min(100, Number(url.searchParams.get('pageSize') ?? 100));
      const cursor = url.searchParams.get('offset');
      const start = cursor ? Number(cursor.replace(/^itr/, '')) : 0;
      const only = url.searchParams.getAll('fields[]');
      const page = all.slice(start, start + size).map((r) => ({
        id: r.id,
        createdTime: r.createdTime,
        fields: only.length ? Object.fromEntries(Object.entries(r.fields).filter(([k]) => only.includes(k))) : r.fields,
      }));
      const end = start + page.length;
      return json({ records: page, ...(end < all.length ? { offset: `itr${end}` } : {}) });
    }
    return json({ error: { type: 'NOT_FOUND' } }, 404);
  }) as typeof fetch;

  return {
    transport, requests,
    apiCalls: () => requests.filter((r) => r.host === 'api.airtable.com'),
    fileCalls: () => requests.filter((r) => r.host === 'dl.airtable.com'),
    rateLimitNext: (n) => { limited = n; },
    setFileStatus: (s) => { fileStatus = s; },
    failNext: (n) => { failing = n; },
    token: opts.token, extraFiles, records, schema, bases,
  };
}

export const AIRTABLE_BASE_ID = 'appPinewood00001';
export const AT = { clients: 'tblClients0000001', projects: 'tblProjects000001', tasks: 'tblTasks00000001' } as const;

/** The field id the fixture generator (fixtures/airtable/pinewood/generate_fixtures.py) gives a field: `fld` + the key padded with zeros to 14 characters. */
export const FID = (key: string) => `fld${key.padEnd(14, '0').slice(0, 14)}`;
