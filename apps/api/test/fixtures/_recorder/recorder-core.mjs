/**
 * Ticket #1557 - the shared core of every "record what the real vendor API answers" script (ClickUp today; the next importers plug in the same
 * way, see README.md in this folder). A recording script is a CONFIG over this file: the vendor's host, how it wants the token, an allowlist
 * per kind of file, and a `crawl` that makes the GET calls and hands each answer to `record`. Everything that must hold lives HERE, once:
 *
 *  - The token comes from ONE environment variable (the source names it). It is never an argument (a token found in the arguments is refused),
 *    never printed, never written, never in an error: every line this file prints is passed through the scrubber, which removes it.
 *  - Requests go to the ONE declared origin and nowhere else (a path that would change the host is refused before any network call);
 *    redirects are never followed (`redirect: 'error'`), so the token cannot be carried to another address; only GET exists.
 *  - Requests are throttled, COUNTED, and a 429 is waited out (until the vendor's reset, else Retry-After, else a minute).
 *  - `record(name, kind, value)` NEVER writes. It queues the answer in memory and registers the people in it. `finish()` scrubs every queued
 *    answer (allowlist, then invented people, then the string rules), re-reads the scrubbed text and REFUSES to write if anything the scrubber
 *    promised to remove survived, and only then writes. Raw answers exist only in memory. The scrubber's registry of real people is never
 *    written anywhere.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createScrubber } from './scrub.mjs';

export { S, allowedKeys, createScrubber, defaultIsPerson, people, norm } from './scrub.mjs';

export class UsageError extends Error {}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.json$/;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 120_000;

/** The ONE origin requests may go to: https (plain http only for a loopback address, which only a test passes). */
function declaredOrigin(base) {
  const u = new URL(base);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new Error('The declared host must be https');
  if (u.username || u.password) throw new Error('The declared host must carry no credentials');
  return u.origin;
}

/**
 * A throttled, counting, read-only GET against ONE origin. `sleep`, `now` and `fetchImpl` are seams for tests; the CLI passes none.
 * `authHeaders(token)` says how this vendor wants the token (ClickUp: bare in Authorization; most others: "Bearer <token>").
 */
export function createHttp({ base, token, authHeaders, label = 'The service', minIntervalMs = 700, maxRateLimitWaits = 6, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, rateLimitWaitMs }) {
  const origin = declaredOrigin(base);
  if (typeof token !== 'string' || token.length === 0 || /[\s\u0000-\u001f]/.test(token)) throw new Error('The token is empty or has whitespace in it');
  let calls = 0;
  let rateLimited = 0;
  let last = 0;

  const waitAfter429 = (res) => {
    const custom = rateLimitWaitMs?.(res, now());
    const retry = Number(res.headers.get('retry-after'));
    const ms = Number.isFinite(custom) ? custom : Number.isFinite(retry) && retry > 0 ? retry * 1000 : 60_000;
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
  };

  async function get(path, query = {}) {
    // A path that is not a plain absolute path ("//other.host/x", "http://...", "\\") could change the host: refused before any request.
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[\s\u0000-\u001f]/.test(path)) throw new Error(`${label}: refusing a request whose address is not a plain path on the declared host`);
    const url = new URL(origin + path);
    if (url.origin !== origin) throw new Error(`${label}: refusing a request to another host`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    for (let attempt = 0; attempt <= maxRateLimitWaits; attempt++) {
      const wait = last + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
      calls++;
      let res;
      try {
        res = await fetchImpl(url, { method: 'GET', headers: { ...authHeaders(token), accept: 'application/json' }, redirect: 'error' });
      } catch {
        throw new Error(`${label}: the request for ${path} failed (no answer, or a redirect, which is never followed)`);
      }
      if (res.status === 429) {
        rateLimited++;
        await sleep(waitAfter429(res));
        continue;
      }
      if (!res.ok) throw new Error(`${label} answered HTTP ${res.status} for ${path}`); // the body is never printed
      try {
        return await res.json();
      } catch {
        throw new Error(`${label} answered something that is not JSON for ${path}`);
      }
    }
    throw new Error(`${label} kept answering 429 (too many requests)`);
  }
  return { get, calls: () => calls, rateLimited: () => rateLimited };
}

/** The recorder: queue answers, scrub them all, verify, write. */
export function createRecorder({ schemas, scrubber, outDir }) {
  const queue = [];
  const names = new Set();
  return {
    /** Queue one answer under a file name. Nothing is written. A kind with no schema is refused: an unclassified answer cannot be recorded. */
    record(name, kind, value) {
      if (!FILE_NAME.test(name)) throw new Error('A recorded file name must be a plain name ending in .json');
      if (!Object.hasOwn(schemas, kind)) throw new Error(`No allowlist is declared for "${kind}": the source must say what it reads before it can record it`);
      if (names.has(name)) throw new Error(`"${name}" was recorded twice`);
      names.add(name);
      scrubber.harvest(value);
      queue.push({ name, kind, value });
    },
    /** Scrub everything, check the result, then write. Returns the file names written. */
    finish() {
      const files = queue.map((q) => { const v = scrubber.scrub(schemas[q.kind], q.value) ?? null; return { name: q.name, value: v, text: JSON.stringify(v) + '\n' }; });
      for (const f of files) { scrubber.assertClean(f.text, f.name); scrubber.assertCleanValue(f.value, f.name); }
      if (files.length === 0) return [];
      mkdirSync(outDir, { recursive: true });
      for (const f of files) writeFileSync(join(outDir, f.name), f.text);
      return files.map((f) => f.name);
    },
    count: () => queue.length,
  };
}

/**
 * Run one source's recording script. Returns the process exit code (0 done, 1 failed, 2 wrong usage); never calls process.exit, never reads
 * process.env or argv itself: the CLI passes them, a test passes its own.
 *
 * `source` is the plug-in contract:
 *   name            "ClickUp"                       for messages
 *   host            "https://api.example.com"       the ONE origin
 *   tokenEnv        "EXAMPLE_TOKEN"                 the only place the token may come from
 *   authHeaders     (token) => ({ authorization: token })
 *   minIntervalMs   700                             least time between two requests
 *   rateLimitWaitMs (res, nowMs) => ms | undefined  optional: the vendor's own reset
 *   fakeFileHost    "files.example.test"            host the invented file links point at
 *   schemas         { kind: <S.* schema> }          the ALLOWLIST, one per kind of file
 *   usage           "EXAMPLE_TOKEN=... node record.mjs <arg> <outputFolder>"
 *   parseArgs(argv) => { outDir, ...whatCrawlNeeds } or throw new UsageError(message)
 *   crawl({ get, record, args, log })               make the GET calls; hand each answer to record(name, kind, value)
 */
export async function runRecorder(source, { argv = [], env = {}, io, baseUrl, fetchImpl, sleep, now, minIntervalMs } = {}) {
  const say = (s) => io.out(`${s}\n`);
  const token = env[source.tokenEnv];
  if (!token) { io.err(`Set ${source.tokenEnv} in the environment (not on the command line).\n`); return 2; }
  const scrubber = createScrubber({ fakeHost: source.fakeFileHost, secrets: [token], isPerson: source.isPerson });
  // Everything this function prints goes through the scrubber: the token cannot reach the terminal by any path.
  const safe = (s) => scrubber.scrubString(String(s));
  const out = (s) => io.out(`${safe(s)}\n`);
  const fail = (s) => io.err(`${safe(s)}\n`);

  if (argv.some((a) => a.includes(token))) { fail(`The token was given on the command line. It would stay in the shell history and the process list: put it in ${source.tokenEnv} only, and revoke the one you typed.`); return 2; }
  let args;
  try {
    args = source.parseArgs(argv);
  } catch (e) {
    fail(e instanceof UsageError ? e.message || `Usage: ${source.usage}` : 'Wrong arguments.');
    fail(`Usage: ${source.usage}`);
    return 2;
  }
  const outDir = resolve(args.outDir);
  let http;
  try {
    http = createHttp({ base: baseUrl ?? source.host, token, authHeaders: source.authHeaders, label: source.name, minIntervalMs: minIntervalMs ?? source.minIntervalMs ?? 700, fetchImpl, sleep, now, rateLimitWaitMs: source.rateLimitWaitMs });
  } catch (e) {
    fail(e.message);
    return 2;
  }
  const rec = createRecorder({ schemas: source.schemas, scrubber, outDir });

  let crawlError = null;
  try {
    await source.crawl({ get: http.get, record: rec.record, args, log: out });
  } catch (e) {
    crawlError = e;
  }
  // What was recorded before a failure is still scrubbed and written: re-asking a rate limited API costs minutes.
  let written = [];
  try {
    written = rec.finish();
  } catch (e) {
    fail(e.message);
    return 1;
  }
  out(`${crawlError ? 'STOPPED EARLY' : 'Done'}. ${http.calls()} ${source.name} API calls (${http.rateLimited()} answered 429). ${written.length} files written to ${outDir}, scrubbed: an allowlist of what the importer reads, ${scrubber.inventedCount()} invented people.`);
  out('A person must read the files before anything is committed: the scrubber cannot know a customer name typed into a title or a description. The output folder is ignored by git; commit with `git add -f` after reviewing.');
  if (crawlError) { fail(`Stopped: ${crawlError.message}`); return 1; }
  return 0;
}
