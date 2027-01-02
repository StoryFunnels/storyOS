#!/usr/bin/env node
/**
 * #747 — the replacement for CLAUDE.md rule 3's hand-maintained list of
 * "hotspot files".
 *
 * That list went stale the way lists do: `field-dialogs.tsx` was decomposed in
 * 2669191 and the rule kept naming it for weeks, while the file that inherited
 * its traffic (`field-dialog-shared.tsx`, 13 commits in 60 days) was never
 * named at all. The rule was written down correctly and protected nothing.
 *
 * So this does not replace the list with a better list, or with a habit. It
 * asks GitHub, on every PR, whether anyone else is already editing the files
 * you are editing.
 *
 * WHY THIS ONE MAY FAIL THE BUILD, WHERE THE CONTRAST ADVISORY MAY NOT (#722):
 * that advisory is report-only because it would go red across ~174 pre-existing
 * sites, and "a check that turns CI red across pre-existing sites gets disabled
 * by the first person it blocks". A collision cannot pre-exist — it only exists
 * between two CURRENTLY-OPEN pull requests, and it disappears when either one
 * lands. There is no backlog for it to go red against, so it can fail closed.
 *
 * FAILING CLOSED IS THE POINT. Every case where it cannot tell — gh missing,
 * unauthenticated, rate-limited, a base it cannot diff, a file list GitHub
 * truncated and could not be completed by paginating (ticket #1562) — exits
 * non-zero and says so. #722's own failure was answering
 * "skipped" and exiting 0 for four days; #745's rule is that unresolvable must
 * never read as "no problem".
 *
 * GITHUB IS THE SOURCE OF TRUTH, NEVER THE TRACKER. storyOS's PR sync stopped
 * at #463 (#666), so tracker PR records are 150+ behind and would confidently
 * match the wrong PR.
 *
 * Lane-agnostic by construction: it compares paths. apps/api binds exactly as
 * apps/web does.
 */
import { execFileSync } from 'node:child_process';

const BASE = process.env.COLLISION_BASE ?? 'origin/main';
/**
 * The PR being built, so it does not collide with itself.
 *
 * FOUND BY VERA'S ADVERSARIAL PASS, and it was severe: `github.event.pull_request`
 * does not exist on a `merge_group` trigger, so PR_NUMBER arrived EMPTY in the
 * merge queue, SELF became null, the self-exclusion never fired, and the PR was
 * flagged as an undeclared collision WITH ITS OWN FILES. She queued #862 for
 * real and watched it fail. Unconditional — once shipped, nothing would ever
 * have cleared the queue again.
 *
 * Two layers now, because one was what failed:
 *  1. The CI step runs only on `pull_request` (see ci.yml) — by merge-queue time
 *     the warning is too late to serve its purpose anyway, and git already
 *     handles the mechanical conflict.
 *  2. THIS guard, so the script cannot silently self-collide even if a future
 *     trigger change reaches it. A queue ref whose PR number will not parse DIES
 *     rather than proceeding with SELF unknown — the same fail-closed rule the
 *     rest of the file follows, applied to the check's own identity.
 */
const REF = process.env.GITHUB_REF_NAME ?? '';
let SELF = process.env.PR_NUMBER ? Number(process.env.PR_NUMBER) : null;
if (SELF === null && REF.startsWith('gh-readonly-queue/')) {
  const m = REF.match(/\/pr-(\d+)-/);
  if (!m) {
    /* die() is defined below; this branch is re-checked after its definition. */
    SELF = Number.NaN;
  } else {
    SELF = Number(m[1]);
  }
}
/**
 * The PR description, where an intentional overlap is declared.
 *
 * #839: this is NOT read from `github.event.pull_request.body`. That is the webhook
 * payload frozen at the instant the run was TRIGGERED; a rerun reuses it, and the
 * workflow does not trigger on `edited`, so "fix the Overlaps-With line and rerun"
 * could never go green — the check kept answering about a body that no longer
 * existed, and nothing in the failure said so. It is fetched from the API when the
 * job runs (see liveBody), which also covers an edit made while a run is in flight.
 * `PR_BODY` survives only as the answer when there is no PR to ask about (a local
 * run before one is open), never as a fallback for a failed lookup.
 */

function die(why, hint) {
  console.error(`\n  COLLISION CHECK COULD NOT RUN: ${why}`);
  if (hint) console.error(`  ${hint}`);
  console.error('  Treating "cannot tell" as a FAILURE, not as "no collision".\n');
  process.exit(2);
}

function sh(cmd, args) {
  try {
    /* stdio pipe: a tool's own usage dump must not bury our message. A loud
       failure nobody can read is a quiet one. */
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    return { __error: e?.message ?? String(e) };
  }
}

if (Number.isNaN(SELF)) {
  die('running on a merge-queue ref whose PR number could not be parsed',
      `ref: ${REF} — cannot exclude this PR from its own collision check.`);
}

const diff = sh('git', ['diff', '--name-only', `${BASE}...HEAD`]);
if (typeof diff !== 'string') {
  die(`could not diff against ${BASE}`,
      `Is ${BASE} fetched? CI needs actions/checkout with fetch-depth: 0 — see #847.`);
}
const mine = new Set(diff.split('\n').map((s) => s.trim()).filter(Boolean));

/* This compares COMMITTED state — `origin/main...HEAD`. Running it with work
   still in the working tree would otherwise print "clear" and exit 0, which is
   a silent pass on exactly the state the author cares about. Found by running
   it on its own branch before committing: it said "nothing to compare" and
   passed, which is the failure this whole check exists to prevent, one level
   up. In CI the tree is always clean, so this only bites locally — which is
   where it would have misled someone. */
const dirty = sh('git', ['status', '--porcelain']);
if (typeof dirty !== 'string') die('could not read the working tree state');
const uncommitted = dirty.split('\n').map((s) => s.slice(3).trim()).filter(Boolean);

if (mine.size === 0) {
  if (uncommitted.length > 0) {
    die(`no commits on this branch yet, but ${uncommitted.length} file(s) are uncommitted`,
        'This compares committed state. Commit first, or you are checking nothing.');
  }
  console.log('Collision check: this branch changes no files. Nothing to compare.');
  process.exit(0);
}
if (uncommitted.length > 0) {
  console.error(`  Note: ${uncommitted.length} uncommitted file(s) are NOT part of this check.`);
}

/*
 * The cap is NAMED so the guard below cannot drift from the flag. Two numbers
 * that must agree, written twice, is how this kind of check goes quietly wrong.
 */
const PR_LIMIT = 100;
const raw = sh('gh', ['pr', 'list', '--state', 'open', '--limit', String(PR_LIMIT),
                      '--json', 'number,title,headRefName,files,changedFiles']);
if (typeof raw !== 'string') {
  die('`gh pr list` failed',
      'Not authenticated, offline, or rate-limited. That is NOT the same as "no open PRs".');
}
let prs;
try {
  prs = JSON.parse(raw);
} catch {
  die('`gh` returned unparseable JSON');
}
if (!Array.isArray(prs)) die('`gh` returned an unexpected shape');

/*
 * OTTO'S FINDING, and the inconsistency mattered more than the cap. Vera's
 * per-PR truncation guard (below) dies loudly when ONE PR's file list is cut
 * short. This list could be cut short too — `--limit` is a maximum, and hitting
 * it exactly means there may be more open PRs we never saw. Without this the
 * script compared a subset, found no overlap in the part it could see, printed
 * "clear" and exited 0.
 *
 * So it died loudly on one truncation and passed silently on the other, inside
 * the script written to stop exactly that. At five open PRs the risk is remote,
 * which is precisely why nobody would notice it missing until the day it
 * mattered — and on that day it answers "clear". That is #722 green for four
 * days, one level in.
 */
if (prs.length >= PR_LIMIT) {
  die(`${prs.length} open PRs returned, which is the --limit cap`,
      'There may be more that were never fetched, so "no overlap" cannot be trusted.');
}

/*
 * LAST RESORT, AND THE ONE THAT MAKES THIS CORRECT EVERYWHERE: match the current
 * branch against the open PRs' own head refs.
 *
 * Vera's merge_group finding had a sibling I only saw by running it: locally, on
 * a branch that already has an open PR, nothing identified SELF either — so the
 * check flagged the PR as colliding with its own files. Same defect, different
 * context, and a pre-push hook is exactly where it would have bitten.
 *
 * Deriving identity from the branch removes the dependency on event fields
 * altogether, which was Vera's actual recommendation rather than the narrower
 * fix she offered. It is correct on pull_request, in the queue, locally, and on
 * a push to main — where no open PR has main as its head ref, so SELF stays null
 * and that is the right answer.
 */
if (SELF === null) {
  const branch = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (typeof branch === 'string') {
    const here = branch.trim();
    const own = prs.find((p) => p.headRefName === here);
    if (own) SELF = own.number;
  }
}

/**
 * The description as it is NOW. With a PR to ask about, a failed lookup is a
 * "cannot tell" and dies — falling back to the frozen payload would reintroduce
 * exactly the stale verdict this exists to remove (#839, #745).
 */
function liveBody() {
  if (SELF === null) return process.env.PR_BODY ?? '';
  const out = sh('gh', ['pr', 'view', String(SELF), '--json', 'body', '--jq', '.body // ""']);
  if (typeof out !== 'string') {
    die(`could not read the description of PR #${SELF} from GitHub`,
        'The description is read live when this job runs. Not authenticated, offline, or rate-limited is NOT the same as "no declaration".');
  }
  return out;
}

/**
 * ticket #1562: `gh pr list --json files` returns AT MOST 100 files per PR. A PR with
 * more (PR #1869 had 103) made the loop below die for EVERY other open PR, because
 * "returned 100 of 103 changed files" is a cannot-tell. Failing closed was right;
 * failing every PR in the repo for one large neighbour was the cost.
 *
 * So when the list is shorter than the PR's true `changedFiles`, fetch that one PR's
 * files through the paginated REST endpoint (100 per page) and compare the count
 * AGAIN. Only a still-short list, or a failed/unparseable request, dies. Never
 * "failed request = no files". The REST endpoint itself stops at 3000 files, so a
 * PR bigger than that still dies here, correctly: the count re-check catches it.
 *
 * The PR being checked is not subject to the 100 cap: its files come from the
 * local `git diff`, not from `gh pr list`, and it is skipped (SELF) in the loop.
 */
function fetchAllFiles(pr, have) {
  const out = sh('gh', ['api', '--paginate', `repos/{owner}/{repo}/pulls/${pr.number}/files?per_page=100`,
                        '--jq', '.[] | .filename | @json']);
  if (typeof out !== 'string') {
    die(`could not fetch the full file list of PR #${pr.number}`,
        `\`gh pr list\` returned ${have} of ${pr.changedFiles} and the paginated request failed. A failed request is NOT the same as "no more files".`);
  }
  const paths = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    let v;
    try {
      v = JSON.parse(line);
    } catch {
      die(`the paginated file list of PR #${pr.number} was unparseable`);
    }
    if (typeof v !== 'string') die(`the paginated file list of PR #${pr.number} had an unexpected shape`);
    paths.push(v);
  }
  return paths;
}

const hits = [];
for (const pr of prs) {
  if (SELF !== null && pr.number === SELF) continue;
  if (!Array.isArray(pr.files)) {
    die(`PR #${pr.number} returned no file list`,
        'GitHub truncates the file list for very large PRs. Cannot compare, so not passing.');
  }
  /* Vera's find: `changedFiles` is the PR's TRUE file count and `gh pr list`
     returns it for free, so a truncated `files` array is detectable with a real
     signal rather than by hoping it comes back a non-array. Confirmed live that
     the two match on an untruncated PR. */
  let paths = pr.files.map((f) => f.path);
  if (typeof pr.changedFiles === 'number' && pr.changedFiles !== paths.length) {
    paths = fetchAllFiles(pr, paths.length);
    if (pr.changedFiles !== paths.length) {
      die(`PR #${pr.number} returned ${paths.length} of ${pr.changedFiles} changed files, even paginated`,
          'GitHub truncated the list (the REST endpoint stops at 3000 files), so an overlap could be hiding in the part we cannot see.');
    }
  }
  const shared = paths.filter((p) => mine.has(p));
  if (shared.length) hits.push({ pr, shared });
}

if (hits.length === 0) {
  console.log(`Collision check: clear. ${mine.size} file(s) changed, ${prs.length} open PR(s), no overlap.`);
  process.exit(0);
}

/* An overlap is allowed — but declared, in the open, naming the PR. Blocking
   every overlap outright would be routed around within a week; a declaration
   leaves a record that `--no-verify` never does. */
const declared = new Set(
  [...liveBody().matchAll(/^\s*Overlaps-With:\s*#(\d+)/gim)].map((m) => Number(m[1])),
);

let undeclared = 0;
console.error('\n  FILES ALSO BEING CHANGED BY AN OPEN PULL REQUEST\n');
for (const { pr, shared } of hits) {
  const ok = declared.has(pr.number);
  if (!ok) undeclared++;
  console.error(`  ${ok ? 'declared ' : 'UNDECLARED'}  #${pr.number}  ${pr.title.slice(0, 58)}`);
  for (const p of shared) console.error(`              ${p}`);
}
if (undeclared === 0) {
  console.error("\n  All overlaps are declared in this PR's description. Passing.\n");
  process.exit(0);
}
console.error(`\n  ${undeclared} undeclared overlap(s).`);
console.error('  Coordinate with the other author, or declare it in the PR description');
console.error('  so the next reader can see it was a choice:\n');
console.error('      Overlaps-With: #NNN — why this is safe\n');
console.error('  The line goes at the START of a line, as `#NNN` (not `PR #NNN`).');
console.error('  This job reads the description when it RUNS, so after editing it,');
console.error('  re-running the job is enough — no push or close+reopen needed.\n');
process.exit(1);
