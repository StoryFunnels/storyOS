import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// Ticket #1360 — an operator is told to put a variable in `.env`, but `docker compose` only hands the
// api container the variables the `api` service lists under `environment:`. A documented variable that
// is not listed is silently dropped: the operator sets META_APP_ID, restarts, and the provider stays
// "operator-only" with nothing saying why. This test reads two docs and the compose file and fails
// when a documented operator variable is not passed through. It only READS files; it writes nothing.
//
// docker-compose.prod.yml overrides `image:` only, so it inherits `environment:` from the base file
// and is covered by this same check.
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// Documented variables that are deliberately NOT passed to the api container. Each needs a reason.
const EXCLUDED = {
  POSTGRES_PASSWORD: 'consumed by the postgres service and interpolated into DATABASE_URL, not read by api by name',
  HTTP_PORT: 'host port of the Caddy proxy, interpolated by compose only',
  HTTPS_PORT: 'host port of the Caddy proxy, interpolated by compose only',
  NEXT_PUBLIC_API_URL: 'a build-time arg for the web image, not a runtime api variable',
  CSP_MODE: 'read by the web container',
  API_INTERNAL_URL: 'read by the web container',
  MCP_PUBLIC_URL: 'read by the mcp service',
  MCP_AUTH_SERVER: 'read by the mcp service',
  MCP_MAX_BODY_BYTES: 'read by the mcp service',
};

const NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

/** Variables an operator is told to set: `NAME=` lines in code fences, and backticked names in the
 *  first column of a table row (configuration.md) or the "client id/secret env" columns (integrations). */
function documentedVars(markdown) {
  const found = new Set();
  for (const fence of markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const m of fence[1].matchAll(/^\s*([A-Z][A-Z0-9_]*)=/gm)) found.add(m[1]);
  }
  for (const row of markdown.split('\n').filter((l) => /^\|/.test(l))) {
    const cells = row.split('|').slice(1, -1);
    const first = cells[0] ?? '';
    for (const m of first.matchAll(/`([A-Z0-9_]+)`/g)) found.add(m[1]);
    if (/^\|\s*(YouTube|Google Calendar|Facebook)/.test(row)) {
      for (const c of cells.slice(2, 4)) for (const m of c.matchAll(/`([A-Z0-9_]+)`/g)) found.add(m[1]);
    }
  }
  return [...found].filter((n) => NAME.test(n));
}

/** Raw lines of one service's `environment:` block (a text read; no YAML dependency in scripts/). */
function serviceEnvironmentLines(compose, service) {
  const lines = compose.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^  ${service}:\\s*$`).test(l));
  assert.ok(start >= 0, `compose has a ${service} service`);
  const out = [];
  let inEnv = false;
  for (const l of lines.slice(start + 1)) {
    if (/^  \S/.test(l)) break; // next service
    if (/^    environment:\s*$/.test(l)) {
      inEnv = true;
      continue;
    }
    if (inEnv && /^    \S/.test(l)) inEnv = false; // next key of the service
    if (inEnv) out.push(l);
  }
  return out;
}

/** Names under a service's `environment:` block. */
function serviceEnvironment(compose, service) {
  const names = new Set();
  for (const l of serviceEnvironmentLines(compose, service)) {
    const m = l.match(/^      ([A-Z][A-Z0-9_]*):/);
    if (m) names.add(m[1]);
  }
  return names;
}

const apiEnvironment = (compose) => serviceEnvironment(compose, 'api');

const DOCS = ['docs/self-hosting-integrations.md', 'apps/docs/src/content/docs/self-hosting/configuration.md'];

test('every operator variable the self-hosting docs name reaches the api container', () => {
  const env = apiEnvironment(read('docker-compose.yml'));
  assert.ok(env.size > 10, 'sanity: the api environment was parsed');
  const missing = DOCS.flatMap((doc) =>
    documentedVars(read(doc))
      .filter((v) => !env.has(v) && !(v in EXCLUDED))
      .map((v) => `${v} (documented in ${doc})`),
  );
  assert.deepEqual(missing, [], `documented but not passed through docker-compose.yml api.environment:\n${missing.join('\n')}`);
});

test('an excluded variable that compose now passes through is dropped from the exclusion list', () => {
  const env = apiEnvironment(read('docker-compose.yml'));
  for (const v of Object.keys(EXCLUDED)) {
    assert.ok(!env.has(v), `${v} is excluded but compose passes it: drop it from EXCLUDED`);
  }
});

test('the parsers catch what they are for', () => {
  assert.deepEqual(documentedVars('```\nFOO_BAR=1\n```\n| `A_B` / `C_D` | x |\n'), ['FOO_BAR', 'A_B', 'C_D']);
  const compose = '  api:\n    environment:\n      A_B: ${A_B:-}\n    ports: []\n  web:\n    environment:\n      NOT_API: 1\n';
  assert.deepEqual([...apiEnvironment(compose)], ['A_B']);
});

// Ticket #1500 — WEB_FORWARD_SECRET (ticket #1467) is read by TWO processes that must hold the same value: the API trusts the
// forwarded X-Signer-IP / X-Signer-User-Agent only when X-Web-Forward-Secret matches, and the web server sends them. Compose
// hands a container only what it lists, and there is no env_file, so a variable listed on one service but not the other (or on
// neither, as it was) silently turns the feature off. The default is EMPTY: the API schema treats '' as unset (see
// apps/api/test/web-forward-secret-env.unit.test.ts) and the web server forwards nothing for ''.
const LINE = /^      WEB_FORWARD_SECRET: (.*)$/;
const valueOn = (compose, service) => serviceEnvironmentLines(compose, service).map((l) => l.match(LINE)?.[1]).find(Boolean);

test('WEB_FORWARD_SECRET reaches BOTH the api and the web container, from the one .env value, empty by default', () => {
  const compose = read('docker-compose.yml');
  const api = valueOn(compose, 'api');
  const web = valueOn(compose, 'web');
  assert.equal(api, '${WEB_FORWARD_SECRET:-}', 'api must pass WEB_FORWARD_SECRET through, defaulting to empty');
  assert.equal(web, api, 'web must receive the same expression as api, so one .env value feeds both');
  // The other services never need it.
  for (const svc of ['mcp', 'caddy']) assert.equal(valueOn(compose, svc), undefined, `${svc} must not get the secret`);
});

test('the prod override cannot drop or change WEB_FORWARD_SECRET: it overrides image only', () => {
  const prod = read('docker-compose.prod.yml');
  assert.ok(!/WEB_FORWARD_SECRET/.test(prod) && !/^\s+environment:/m.test(prod) && !/env_file/.test(prod), 'prod overrides image: only');
  assert.ok(!/env_file/.test(read('docker-compose.yml')), 'there is no env_file: compose only passes what environment: lists');
});

test('WEB_FORWARD_SECRET stays out of every browser-reachable place', () => {
  const compose = read('docker-compose.yml');
  assert.ok(!/NEXT_PUBLIC_WEB_FORWARD_SECRET/.test(compose + read('.env.example') + read('docker/web.Dockerfile')), 'no NEXT_PUBLIC_ name');
  // not a build arg (those are baked into the image and, for NEXT_PUBLIC_*, into the client bundle)
  const webStart = compose.indexOf('\n  web:');
  const webBlock = compose.slice(webStart, compose.indexOf('\n  mcp:', webStart));
  const args = webBlock.slice(webBlock.indexOf('args:'), webBlock.indexOf('image:'));
  assert.ok(args.includes('NEXT_PUBLIC_API_URL') && !args.includes('WEB_FORWARD_SECRET'), 'sanity: parsed the build args; secret is not one');
  assert.ok(!/WEB_FORWARD_SECRET/.test(read('docker/web.Dockerfile')), 'the web image does not bake it (no ARG/ENV)');
  assert.ok(!/WEB_FORWARD_SECRET/.test(read('apps/web/next.config.mjs')), 'next.config does not inline it into the bundle');
  // no client component reads it
  const offenders = [];
  const walk = (dir) => {
    for (const e of readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (/\.(ts|tsx|js|jsx|mjs)$/.test(e.name)) {
        const src = read(rel);
        if (/WEB_FORWARD_SECRET/.test(src) && /^\s*['"]use client['"]/m.test(src)) offenders.push(rel);
      }
    }
  };
  walk('apps/web/src');
  assert.deepEqual(offenders, [], `a client component must never mention WEB_FORWARD_SECRET: ${offenders.join(', ')}`);
});

test('the root .env.example documents WEB_FORWARD_SECRET empty, with no real value', () => {
  const ex = read('.env.example');
  assert.match(ex, /^WEB_FORWARD_SECRET=$/m, 'present and empty');
  assert.match(ex, /same value|SAME value/i);
});
