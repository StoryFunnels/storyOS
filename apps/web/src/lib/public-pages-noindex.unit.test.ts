import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const page = (p: string) => readFileSync(join(__dirname, '..', 'app', p, 'page.tsx'), 'utf8');

/**
 * Every page reachable by a secret link is kept out of search results. The shared view has one allowed exception: the person who
 * shared it can switch indexing on, and then it must follow that choice. Written over ALL the token pages so a new one that forgets
 * fails here instead of being listed.
 */
describe('pages opened by a link tell search engines not to list them', () => {
  for (const p of ['s/[token]', 'f/[token]', 'sign/[token]']) {
    it(`${p} is never indexable`, () => {
      expect(page(p)).toMatch(/index: false/);
      expect(page(p)).not.toMatch(/index: true/);
    });
  }

  const view = page('v/[token]');
  it('a shared view is closed by default, including when the link does not resolve', () => {
    expect(view).toMatch(/const closed = \{ index: false, follow: false, nocache: true \}/);
    expect(view).toMatch(/if \(!def\) return \{ title: 'Page not found', robots: closed \}/);
  });
  it('a shared view opens only when the share allows it', () => {
    expect(view).toMatch(/robots: def\.indexable \? \{ index: true, follow: true \} : closed/);
    expect((view.match(/index: true/g) ?? []).length).toBe(1);
  });

  it('every page under a token folder is covered here', () => {
    const { readdirSync, existsSync } = require('node:fs') as typeof import('node:fs');
    const root = join(__dirname, '..', 'app');
    const found = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(root, d.name, '[token]', 'page.tsx')))
      .map((d) => `${d.name}/[token]`)
      .sort();
    expect(found).toEqual(['f/[token]', 's/[token]', 'sign/[token]', 'v/[token]']);
  });
});
