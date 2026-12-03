import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { inboxQueryKeys } from './inbox-queries';

const src = resolve(__dirname, '..');
const read = (p: string) => readFileSync(resolve(src, p), 'utf8');

describe('ticket #1279 follow-up: the Inbox page and the slide-over refresh the same queries', () => {
  it('lists the page query, the panel query and the unread badge, for one workspace', () => {
    expect(inboxQueryKeys('w1')).toEqual([
      ['inbox', 'w1'],
      ['notifications', 'w1'],
      ['unread', 'w1'],
    ]);
  });

  // The panel's "Mark all read" left the page's unread dots on screen because it never invalidated ['inbox', ws].
  it.each([
    ['the slide-over', 'components/inbox-panel.tsx'],
    ['the Inbox page', 'app/w/[ws]/inbox/page.tsx'],
  ])('%s invalidates through the shared list, not its own hand-written keys', (_name, file) => {
    const text = read(file);
    expect(text).toContain('inboxQueryKeys(ws)');
    expect(text).not.toMatch(/invalidateQueries\(\{ queryKey: \['(inbox|notifications|unread)', ws\] \}\)/);
  });
});
