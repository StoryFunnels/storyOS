#!/usr/bin/env node
/**
 * #865 / #953 — the decision behind the required `ci` status. Reads the `needs` context as JSON
 * (NEEDS) and `changes`' verdict (DOCS_ONLY). Every job must be `success`, with ONE exception:
 * `test-api` and `test-other` may be `skipped`, and only when `changes` itself succeeded and said
 * docs-only (plus, ticket #1541, `test-docs-readers` may be skipped only on a CODE diff). A test job skipped for any other reason (a failed dependency, a bad `if`) stays red:
 * a gate that lets "didn't run" through lets anything through.
 */
import { pathToFileURL } from 'node:url';

const SKIPPABLE = new Set(['test-api', 'test-other']);
// ticket #1541: the mirror image. `test-docs-readers` runs ONLY on a docs-only diff (the tests that read docs, which the two
// jobs above are skipped for); on a code diff the full suites already ran those same tests, so it may skip. A skip on a
// docs-only diff (a bad `if`) or with `changes` unresolved is NOT green: that would reopen the hole this job closes.
const SKIPPABLE_ON_CODE = new Set(['test-docs-readers']);

export function notGreen(needs, docsOnly) {
  const changesOk = needs.changes?.result === 'success';
  const docsOk = docsOnly === 'true' && changesOk;
  const codeOk = docsOnly === 'false' && changesOk;
  return Object.entries(needs)
    .filter(([name, v]) => !(v.result === 'success' || (docsOk && SKIPPABLE.has(name) && v.result === 'skipped') || (codeOk && SKIPPABLE_ON_CODE.has(name) && v.result === 'skipped')))
    .map(([name]) => name);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const needs = JSON.parse(process.env.NEEDS || '{}');
  for (const [name, v] of Object.entries(needs)) console.log(`${name}: ${v.result}`);
  const bad = notGreen(needs, process.env.DOCS_ONLY);
  if (bad.length) {
    console.error(`::error::not green: ${bad.join(' ')}`);
    process.exit(1);
  }
  console.log('all required jobs succeeded');
}
