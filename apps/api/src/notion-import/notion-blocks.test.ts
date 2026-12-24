import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BLOCK_TABLE } from './notion-blocks';

/** Ticket #258: the reference page and the importer's own table list exactly the same block types, so they cannot drift. Needs no database. */
const PAGE = resolve(process.cwd(), '../../docs/architecture/notion-block-mapping.md') // vitest runs from apps/api;

describe('docs/architecture/notion-block-mapping.md (ticket #258)', () => {
  it('lists exactly the block types BLOCK_TABLE does', () => {
    const page = readFileSync(PAGE, 'utf8');
    const named = [...page.matchAll(/^\| `([a-z_0-9]+)` \|/gm)].map((m) => m[1]!);
    for (const type of Object.keys(BLOCK_TABLE)) expect(named, `${type} is missing from docs/architecture/notion-block-mapping.md`).toContain(type);
    for (const t of named) expect(BLOCK_TABLE[t], `${t} is on the page but not in the table`).toBeTruthy();
    expect(new Set(named).size).toBe(named.length);
  });
});
