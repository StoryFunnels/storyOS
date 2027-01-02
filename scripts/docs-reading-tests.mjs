#!/usr/bin/env node
/**
 * Ticket #1541 — the tests that READ docs, and the job that runs them when a PR is docs-only.
 *
 * The hole: ci.yml's `changes` job (#953) skips `test-api` and `test-other` on a docs-only diff. But some of
 * those tests read docs files as their fixture, so a docs-only PR can break them and nothing runs them. PR #1831
 * (docs only: `up -d caddy` -> `up -d --build caddy`) was green, merged, and turned main red because
 * apps/api/src/config/selfhost-files.test.ts asserts the exact command in the docs (ticket #1540).
 *
 * The fix is the smallest one that keeps #953's saving: on a docs-only diff the `test-docs-readers` job runs
 * ONLY the files in DOCS_READERS below (instead of the 6-shard API suite + every other package).
 *
 * THE LIST IS NOT TRUSTED. CLAUDE.md rule 3 is the lesson: a filename list drifts and the rule keeps asserting
 * it. So scripts/docs-reading-tests.test.mjs scans every tracked test file and fails when one looks like it
 * reads docs but is neither in DOCS_READERS nor in NOT_DOCS_READERS (with a reason), and when an entry in either
 * list no longer matches the scan. Adding a test that reads docs therefore cannot pass CI without going on the list.
 *
 * What the scan CANNOT see (say it here, not only in the PR): a test that reaches docs through a helper module
 * (the test file itself has no docs path in it), or builds the path from pieces that do not look like docs.
 * Those are not caught. The scan is a tripwire for the shape every current reader has, not a proof.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** A test file that touches the filesystem at all. */
export const FS_READ = /\b(readFileSync|readFile|readdirSync|readdir|existsSync|statSync|globSync|createReadStream|openSync)\b|ls-files/;

/**
 * A reference to a path a docs-only diff can change: docs/, apps/docs/, tickets/ as a path or as a path segment
 * (`join(REPO, 'docs', 'api', ...)`), or a root-level markdown file. (isDocFile in docs-only-changed.mjs is the
 * other side of this: a *.md under apps/ or packages/ is NOT docs, so a test reading one is already run.)
 */
export const DOCS_REF = new RegExp(
  [
    String.raw`['"\`](?:\.\.?/)*(?:apps/docs|docs|tickets)/`, // 'docs/…', '../../docs/…', 'apps/docs/…'
    String.raw`,\s*['"\`](?:docs|tickets)['"\`]\s*,`, // join(REPO, 'docs', …): a MIDDLE segment (not `utm_source: 'docs'`)
    String.raw`['"\`/](?:README|CLAUDE|AGENTS|CHANGELOG|CONTRIBUTING|SECURITY)\.md['"\`]`, // root markdown
    String.raw`ls-files`, // a scan of the whole tracked tree reads the docs too
  ].join('|'),
);

export function looksLikeDocsReader(source) {
  return FS_READ.test(source) && DOCS_REF.test(source);
}

/**
 * Every test file below reads docs (or the whole tree) as its fixture. `reads` is what a human is told it
 * reads; the scan, not this string, is what keeps the LIST honest.
 */
export const DOCS_READERS = [
  { file: 'apps/api/src/config/selfhost-files.test.ts', reads: 'apps/docs/…/self-hosting/{overview,configuration}.md, docs/self-hosting.md (the exact commands the quickstart tells people to run; the #1831 breakage)' },
  { file: 'apps/api/src/notion-import/notion-blocks.test.ts', reads: 'docs/architecture/notion-block-mapping.md (the page lists exactly the block types the importer\'s table does; no database needed)' },
  { file: 'apps/api/test/ai-field-pending.test.ts', reads: 'docs/api/openapi.json (the committed spec documents the record response)' },
  { file: 'apps/web/src/lib/personal-space-copy.unit.test.ts', reads: 'docs/architecture/personal-space.md (the privacy sentence, word for word)' },
  { file: 'packages/mcp/src/coverage.test.ts', reads: 'docs/api/openapi.json (every endpoint has a tool or an exclusion)' },
  { file: 'packages/mcp/src/role-gates.test.ts', reads: 'docs/api/openapi.json' },
  { file: 'packages/mcp/src/tool-annotations.test.ts', reads: 'docs/api/guides/mcp-tool-annotations.md (the table as it stands)' },
  { file: 'packages/runner/test/contract.test.ts', reads: 'docs/api/openapi.json' },
  { file: 'scripts/compose-env-passthrough.test.mjs', reads: 'docs/self-hosting-integrations.md, apps/docs/…/self-hosting/configuration.md (every env var the docs name reaches the api container)' },
  { file: 'scripts/no-infra-identifiers.test.mjs', reads: 'every tracked file (git ls-files): the guard that keeps hosting details out of this public repo, CLAUDE.md rule 6' },
];

/** Matches the scan but is not a docs reader. Each needs a reason; a stale entry fails the guard. */
export const NOT_DOCS_READERS = {
  'scripts/docs-reading-tests.test.mjs': 'this guard: docs paths appear only in its scan fixtures, and it reads ci.yml and the test files, not docs',
  'apps/api/test/linear-text-file-copy.test.ts': 'fixture bytes named `README.md` and files it stores itself; reads no repo docs',
  'apps/api/src/mail/quill-header.test.ts': 'walks apps/api/src and names `docs/docs.controller.ts` (the Nest docs controller, code) in an allowlist',
  'apps/web/src/lib/self-hosted-fonts.unit.test.ts': 'reads the README inside the web fonts folder (under apps/, so not docs to the filter)',
  'scripts/check-runner-license-boundary.test.mjs': 'a docs path inside a fixture string written to a temp dir',
};

/** The package a test file belongs to, as `pnpm --filter` knows it, or null for repo-level scripts. */
export function packageOf(file) {
  const m = /^(apps\/(?:api|web)|packages\/(?:mcp|runner))\//.exec(file);
  if (!m) return null;
  return { 'apps/api': '@storyos/api', 'apps/web': '@storyos/web', 'packages/mcp': '@storyos/mcp', 'packages/runner': '@storyos/runner' }[m[1]];
}

/** The commands that run `files`, one per package, plus one `node --test` for scripts. */
export function commandsFor(files) {
  const byPkg = new Map();
  const scripts = [];
  for (const f of files) {
    const pkg = packageOf(f);
    if (!pkg) {
      scripts.push(f);
      continue;
    }
    const dir = f.split('/').slice(0, 2).join('/');
    byPkg.set(pkg, [...(byPkg.get(pkg) ?? []), f.slice(dir.length + 1)]);
  }
  const cmds = [...byPkg].map(([pkg, rel]) => ['pnpm', ['--filter', pkg, 'exec', 'vitest', 'run', ...rel]]);
  if (scripts.length) cmds.push(['node', ['--test', ...scripts]]);
  return cmds;
}

export function trackedTestFiles() {
  return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter((f) => /\.(test|spec)\.(ts|tsx|mjs|js)$/.test(f));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (mode === 'list') {
    for (const r of DOCS_READERS) console.log(`${r.file}\n    reads: ${r.reads}`);
  } else if (mode === 'run') {
    let failed = false;
    for (const [cmd, args] of commandsFor(DOCS_READERS.map((r) => r.file))) {
      console.log(`\n$ ${cmd} ${args.join(' ')}`);
      const res = spawnSync(cmd, args, { stdio: 'inherit' });
      if (res.status !== 0) failed = true; // run every group, so one red package does not hide another
    }
    process.exit(failed ? 1 : 0);
  } else {
    console.error('usage: docs-reading-tests.mjs list | run');
    process.exit(2);
  }
}
