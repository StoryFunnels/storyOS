import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { DOCS_READERS, NOT_DOCS_READERS, looksLikeDocsReader, commandsFor, trackedTestFiles } from './docs-reading-tests.mjs';
import { docsOnly } from './docs-only-changed.mjs';
import { notGreen } from './ci-gate.mjs';

// Ticket #1541. The registry of docs-reading tests is checked against a scan of the real tree, so it cannot drift.

const scanned = () => trackedTestFiles().filter((f) => existsSync(f) && looksLikeDocsReader(readFileSync(f, 'utf8')));

test('every test file that looks like it reads docs is registered, or excused with a reason', () => {
  const known = new Set([...DOCS_READERS.map((r) => r.file), ...Object.keys(NOT_DOCS_READERS)]);
  const unknown = scanned().filter((f) => !known.has(f));
  assert.deepEqual(
    unknown,
    [],
    `These tests read docs (or the whole tree) but a docs-only PR would skip them (ci.yml \`changes\`, #953). ` +
      `Add each to DOCS_READERS in scripts/docs-reading-tests.mjs (so \`test-docs-readers\` runs it), or to NOT_DOCS_READERS with a reason.`,
  );
});

test('no registry entry is stale: each file exists and still matches the scan', () => {
  const now = new Set(scanned());
  for (const { file } of DOCS_READERS) {
    assert.ok(existsSync(file), `${file} no longer exists: remove it from DOCS_READERS`);
    assert.ok(now.has(file), `${file} no longer reads docs: remove it from DOCS_READERS (a stale entry keeps asserting a rule that is gone)`);
  }
  for (const file of Object.keys(NOT_DOCS_READERS)) assert.ok(now.has(file), `${file} no longer matches the scan: remove it from NOT_DOCS_READERS`);
  assert.equal(new Set([...DOCS_READERS.map((r) => r.file), ...Object.keys(NOT_DOCS_READERS)]).size, DOCS_READERS.length + Object.keys(NOT_DOCS_READERS).length, 'a file is in both lists or twice');
});

test('the scan recognises every shape of docs read that exists today', () => {
  const reads = {
    literal: "const x = readFileSync(resolve(ROOT, 'apps/docs/src/content/docs/self-hosting/overview.md'))",
    relative: "readFileSync(new URL('../../../../docs/architecture/personal-space.md', import.meta.url))",
    segments: "readFileSync(join(REPO, 'docs', 'api', 'openapi.json'), 'utf8')",
    wholeTree: "execFileSync('git', ['ls-files', '-z'])",
    rootMarkdown: "readFileSync('CLAUDE.md', 'utf8')",
  };
  for (const [name, src] of Object.entries(reads)) assert.equal(looksLikeDocsReader(src), true, name);
});

test('the scan does not fire on a test that only talks about docs, or only reads code', () => {
  assert.equal(looksLikeDocsReader("expect(path.startsWith('/api/docs')).toBe(true)"), false, 'no fs read');
  assert.equal(looksLikeDocsReader("readFileSync(join(dir, 'src', 'index.ts'), 'utf8')"), false, 'no docs path');
  assert.equal(looksLikeDocsReader("readFileSync(p); const source = { utm_source: 'docs', n: 1 }"), false, 'a string that is merely the word docs');
});

test('mutation: dropping a reader from the list is caught by the scan', () => {
  const without = DOCS_READERS.filter((r) => r.file !== 'apps/api/src/config/selfhost-files.test.ts').map((r) => r.file);
  const known = new Set([...without, ...Object.keys(NOT_DOCS_READERS)]);
  const unknown = scanned().filter((f) => !known.has(f));
  assert.deepEqual(unknown, ['apps/api/src/config/selfhost-files.test.ts']);
});

test('what a docs-only PR touches: each documented read is a path the docs-only filter treats as docs', () => {
  // The whole reason these tests need the job: a diff that changes only these files is "docs-only".
  for (const f of ['apps/docs/src/content/docs/self-hosting/overview.md', 'docs/self-hosting.md', 'docs/api/openapi.json', 'docs/architecture/personal-space.md', 'docs/api/guides/mcp-tool-annotations.md', 'docs/self-hosting-integrations.md']) {
    assert.equal(docsOnly([f]), true, f);
  }
});

test('commandsFor groups the readers per package and runs scripts with node --test', () => {
  const cmds = commandsFor(DOCS_READERS.map((r) => r.file));
  const line = (c) => `${c[0]} ${c[1].join(' ')}`;
  const all = cmds.map(line);
  assert.ok(all.some((l) => l.startsWith('pnpm --filter @storyos/api exec vitest run src/config/selfhost-files.test.ts')), all.join('\n'));
  assert.ok(all.some((l) => l.startsWith('node --test scripts/compose-env-passthrough.test.mjs')), all.join('\n'));
  assert.equal(cmds.length, new Set(DOCS_READERS.map((r) => r.file.split('/').slice(0, 2).join('/')).map((d) => (d.startsWith('scripts') ? 'scripts' : d))).size);
});

test('the gate: docs-only needs test-docs-readers to SUCCEED; a code diff may skip it; nothing else may', () => {
  const ok = { result: 'success' }, skipped = { result: 'skipped' }, failure = { result: 'failure' };
  const all = (over = {}) => ({ changes: ok, checks: ok, 'test-api': ok, 'test-other': ok, 'test-docs-readers': ok, ...over });
  // docs-only: the two big jobs skip, the readers job runs
  assert.deepEqual(notGreen(all({ 'test-api': skipped, 'test-other': skipped }), 'true'), []);
  assert.deepEqual(notGreen(all({ 'test-api': skipped, 'test-other': skipped, 'test-docs-readers': failure }), 'true'), ['test-docs-readers']);
  // docs-only but the readers job was skipped (a bad `if`): NOT green, or the hole reopens silently
  assert.deepEqual(notGreen(all({ 'test-api': skipped, 'test-other': skipped, 'test-docs-readers': skipped }), 'true'), ['test-docs-readers']);
  // code diff: the full suites already ran every reader, so the readers job may skip; the others may not
  assert.deepEqual(notGreen(all({ 'test-docs-readers': skipped }), 'false'), []);
  assert.deepEqual(notGreen(all({ 'test-docs-readers': skipped }), ''), ['test-docs-readers']);
  assert.deepEqual(notGreen(all({ 'test-docs-readers': skipped, 'test-api': skipped }), 'false'), ['test-api']);
  assert.deepEqual(notGreen(all({ changes: failure, 'test-docs-readers': skipped }), 'false'), ['changes', 'test-docs-readers']);
});

test('ci.yml wires the job: it runs on docs-only, needs `changes`, and the `ci` gate waits on it', () => {
  const yml = readFileSync('.github/workflows/ci.yml', 'utf8');
  const job = yml.split(/\n  test-docs-readers:\n/)[1]?.split(/\n  \S+:\n/)[0] ?? '';
  assert.match(job, /needs: changes/);
  assert.match(job, /if: needs\.changes\.outputs\.docs_only == 'true'/);
  assert.match(job, /node scripts\/docs-reading-tests\.mjs run/);
  assert.match(yml, /needs: \[changes, checks, test-api, test-other, test-docs-readers, images\]/);
});
