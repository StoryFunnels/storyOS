// Tests for scripts/collision-check.mjs (ticket #839, ticket #1562). Run: node --test scripts/collision-check.test.mjs
//
// Real subprocess, real git, a stub `gh` on PATH. The stub's description file is
// rewritten BETWEEN runs while PR_BODY in the environment stays frozen — that is
// precisely the sequence that cost a cycle on 2026-10-08: open with a malformed
// Overlaps-With line, edit only the body, rerun the same job. What a stub cannot
// show — that GitHub Actions really hands a rerun the old payload — is covered by
// the scratch-PR reproduction recorded on the ticket.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'collision-check.mjs');
let root;
let repo;
let bin;
let bodyFile;

const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });

before(() => {
  root = mkdtempSync(join(tmpdir(), 'collision-'));
  repo = join(root, 'repo');
  bin = join(root, 'bin');
  bodyFile = join(root, 'body.txt');
  mkdirSync(repo);
  mkdirSync(bin);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t.test');
  git('config', 'user.name', 't');
  writeFileSync(join(repo, 'shared.txt'), 'base\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feature');
  writeFileSync(join(repo, 'shared.txt'), 'mine\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'mine');

  // `gh pr list` → one other open PR touching shared.txt. `gh pr view` → body file,
  // or a failure when STUB_VIEW_FAIL is set.
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
if [ "$1 $2" = "pr list" ]; then
  echo '[{"number":977,"title":"other","headRefName":"other","changedFiles":1,"files":[{"path":"shared.txt"}]}]'
elif [ "$1 $2" = "pr view" ]; then
  [ -n "$STUB_VIEW_FAIL" ] && { echo "gh: boom" >&2; exit 1; }
  cat "${bodyFile}"
else
  exit 1
fi
`);
  chmodSync(join(bin, 'gh'), 0o755);
});
after(() => rmSync(root, { recursive: true, force: true }));

function run(env = {}) {
  const r = spawnSync('node', [SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
    // GITHUB_REF_NAME is pinned: the script reads it to find its own PR number on a merge-queue
    // ref (`gh-readonly-queue/main/pr-N-...`), so a test that INHERITS it from the environment
    // passes on a PR branch and fails when this suite runs in the queue (the "no PR to ask about"
    // case below resolves SELF from the queue ref and asks the stub for a body). Same for the
    // PR-number and body variables: nothing the CI job exports may leak in.
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      COLLISION_BASE: 'main',
      GITHUB_REF_NAME: 'feature',
      PR_BODY: '',
      PR_NUMBER: '980',
      ...env,
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('a body edited AFTER the run was triggered is what counts: malformed fails, corrected passes, stale PR_BODY ignored', () => {
  const FROZEN = 'Overlaps-With: PR #977 — frozen at trigger time';
  writeFileSync(bodyFile, FROZEN);
  const first = run({ PR_BODY: FROZEN });
  assert.equal(first.code, 1, first.out);
  assert.match(first.out, /UNDECLARED\s+#977/);

  // The rerun: ONLY the description changes. PR_BODY (the frozen payload) is the same.
  writeFileSync(bodyFile, 'Overlaps-With: #977 — both edit the shared file\n');
  const rerun = run({ PR_BODY: FROZEN });
  assert.equal(rerun.code, 0, rerun.out);
  assert.match(rerun.out, /declared/);
});

test('live wins in the other direction too: a stale PR_BODY that declares cannot rescue a body that does not', () => {
  writeFileSync(bodyFile, 'no declaration here');
  const r = run({ PR_BODY: 'Overlaps-With: #977 — stale and generous' });
  assert.equal(r.code, 1, r.out);
});

test('the format is unchanged: "PR #977" and a mid-line mention are still not declarations', () => {
  writeFileSync(bodyFile, 'Overlaps-With: PR #977');
  assert.equal(run().code, 1);
  writeFileSync(bodyFile, 'see Overlaps-With: #977 in passing');
  assert.equal(run().code, 1);
});

test('an unreadable description is "cannot tell": exit 2, never a pass and never the frozen fallback', () => {
  const r = run({ STUB_VIEW_FAIL: '1', PR_BODY: 'Overlaps-With: #977 — would pass if used' });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /could not read the description of PR #980/);
});

test('a real undeclared overlap still fails, and the failure names the remedy', () => {
  writeFileSync(bodyFile, '');
  const r = run();
  assert.equal(r.code, 1);
  assert.match(r.out, /re-running the job is enough/);
  assert.match(r.out, /not `PR #NNN`/);
});

test('with no PR to ask about (local, before one is open) PR_BODY is the declaration', () => {
  const r = run({ PR_NUMBER: '', PR_BODY: 'Overlaps-With: #977 — local' });
  assert.equal(r.code, 0, r.out);
});

// ---------------------------------------------------------------------------
// ticket #1562: `gh pr list` caps each PR's file list at 100. When a PR has more,
// the script fetches that PR's files through paginated `gh api` and re-checks the
// count. Still no network: a second stub `gh` serves canned `pr list` JSON and
// canned `gh api` output, and logs every `gh api` call so "no extra call" is assertable.
// ---------------------------------------------------------------------------
let bigBin;
let listFile;
let apiFile;
let apiLog;

function setupBig() {
  if (bigBin) return;
  bigBin = join(root, 'bigbin');
  listFile = join(root, 'list.json');
  apiFile = join(root, 'api.out');
  apiLog = join(root, 'api.log');
  mkdirSync(bigBin);
  writeFileSync(join(bigBin, 'gh'), `#!/bin/sh
if [ "$1 $2" = "pr list" ]; then
  cat "${listFile}"
elif [ "$1 $2" = "pr view" ]; then
  cat "${bodyFile}"
elif [ "$1" = "api" ]; then
  echo "$*" >> "${apiLog}"
  [ -n "$STUB_API_FAIL" ] && { echo "gh: api boom" >&2; exit 1; }
  cat "${apiFile}"
else
  exit 1
fi
`);
  chmodSync(join(bigBin, 'gh'), 0o755);
}

const names = (n, prefix = 'f') => Array.from({ length: n }, (_, i) => `${prefix}/${i}.txt`);
// What `gh api --paginate --jq '.[] | .filename | @json'` prints: one JSON string per line.
const apiOut = (paths) => paths.map((p) => JSON.stringify(p)).join('\n') + '\n';

function runBig({ listed, changedFiles, full, env = {} }) {
  setupBig();
  writeFileSync(listFile, JSON.stringify([{
    number: 977, title: 'big', headRefName: 'big', changedFiles,
    files: listed.map((path) => ({ path })),
  }]));
  writeFileSync(apiFile, full === undefined ? '' : (typeof full === 'string' ? full : apiOut(full)));
  writeFileSync(apiLog, '');
  writeFileSync(bodyFile, '');
  const r = spawnSync('node', [SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bigBin}:${process.env.PATH}`,
      COLLISION_BASE: 'main',
      GITHUB_REF_NAME: 'feature',
      PR_BODY: '',
      PR_NUMBER: '980',
      ...env,
    },
  });
  const calls = readFileSync(apiLog, 'utf8').split('\n').filter(Boolean);
  return { code: r.status, out: `${r.stdout}${r.stderr}`, calls };
}

test('ticket #1562: 150-file PR that shares nothing with this branch passes, via paginated fetch', () => {
  const all = names(150);
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 150, full: all });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0], /pulls\/977\/files\?per_page=100/);
  assert.match(r.calls[0], /--paginate/);
});

test('ticket #1562: the overlap hiding PAST the first 100 files is found, and fails when undeclared', () => {
  // shared.txt is file 120 of 150: invisible in the truncated list, visible only when paginated.
  const all = names(150);
  all[120] = 'shared.txt';
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 150, full: all });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /UNDECLARED\s+#977/);
  assert.match(r.out, /shared\.txt/);
});

test('ticket #1562: the same overlap passes when declared with Overlaps-With', () => {
  const all = names(150);
  all[120] = 'shared.txt';
  setupBig();
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 150, full: all });
  assert.equal(r.code, 1);
  // runBig resets the body each call, so declare via the no-PR path (PR_NUMBER unset, PR_BODY is the declaration).
  const declared = runBig({
    listed: all.slice(0, 100), changedFiles: 150, full: all,
    env: { PR_NUMBER: '', PR_BODY: 'Overlaps-With: #977 — big refactor, shared file untouched by me' },
  });
  assert.equal(declared.code, 0, declared.out);
});

test('ticket #1562: pagination across 3 pages (250 files) is accepted when the count matches', () => {
  const all = names(250);
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 250, full: all });
  assert.equal(r.code, 0, r.out);
});

test('ticket #1562: a paginated fetch that returns fewer than changedFiles fails closed (exit 2)', () => {
  const all = names(150);
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 150, full: all.slice(0, 120) });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /120 of 150/);
});

test('ticket #1562: a failed paginated request (non-zero exit) is "cannot tell", never "no more files"', () => {
  const all = names(150);
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 150, full: all, env: { STUB_API_FAIL: '1' } });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /could not fetch the full file list of PR #977/);
});

test('ticket #1562: unparseable paginated output fails closed', () => {
  const all = names(150);
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 150, full: 'not json at all\n' });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /unparseable/);
});

test('ticket #1562: an EMPTY paginated answer is not read as "zero files"', () => {
  const all = names(150);
  const r = runBig({ listed: all.slice(0, 100), changedFiles: 150, full: '' });
  assert.equal(r.code, 2, r.out);
});

test('ticket #1562: exactly 100 files with changedFiles 100 makes no extra call', () => {
  const all = names(100);
  const r = runBig({ listed: all, changedFiles: 100, full: all });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.calls.length, 0);
});
