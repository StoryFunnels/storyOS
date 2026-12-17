#!/usr/bin/env node
/**
 * Refreshes apps/api/test/fixtures/linear/schema.graphql, the committed copy of Linear's PUBLIC GraphQL schema that
 * test/linear-queries-schema.test.ts validates every importer query against (ticket 1395).
 *
 *   pnpm --filter @storyos/api linear:schema:refresh               # downloads the published SDL (no API key, no account)
 *   pnpm --filter @storyos/api linear:schema:refresh ./copy.graphql  # or reads a local copy of it
 *
 * Source: https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql (Linear's own published SDL).
 * Descriptions are stripped: they are most of the file and nothing validates against them. Types, fields, arguments, input
 * types, enums and directives are kept as published. The date and source go in the header so a reviewer can see how stale it is.
 * Nothing here talks to a Linear workspace, so there is no credential to leak and no real data to copy.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSchema, parse, print, visit } from 'graphql';

const SOURCE_URL = 'https://raw.githubusercontent.com/linear/linear/master/packages/sdk/src/schema.graphql';
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../test/fixtures/linear/schema.graphql');

const arg = process.argv[2];
let sdl;
if (arg) {
  sdl = await readFile(arg, 'utf8');
} else {
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`Could not fetch ${SOURCE_URL}: HTTP ${res.status}`);
  sdl = await res.text();
}

const stripped = visit(parse(sdl), {
  enter(node) {
    if ('description' in node && node.description) return { ...node, description: undefined };
    return undefined;
  },
});
const body = print(stripped);
buildSchema(body); // refuse to write a file that is not a valid schema

const header = [
  '# Linear public GraphQL schema, descriptions stripped. Do not edit by hand: run `pnpm --filter @storyos/api linear:schema:refresh`.',
  `# Source: ${SOURCE_URL}`,
  `# Fetched: ${new Date().toISOString().slice(0, 10)}`,
  '# Used only by test/linear-queries-schema.test.ts (offline); nothing at runtime reads it.',
  '',
].join('\n');
await writeFile(OUT, `${header}${body}\n`);
console.log(`wrote ${OUT} (${Math.round((header.length + body.length) / 1024)} KiB)`);
