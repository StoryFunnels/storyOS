import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LIVE_POLL_MS, commentsQueryOptions, panelTabsWithCount } from './live-record-panels';
import { RECORD_PANEL_TABS } from './record-layout';

const read = (f: string) => readFileSync(fileURLToPath(new URL(f, import.meta.url)), 'utf8');

describe('an open record page learns about a new comment by itself (ticket #1380)', () => {
  it('re-reads the comments every few seconds', () => {
    expect(commentsQueryOptions('w', 'd', 'r').refetchInterval).toBe(LIVE_POLL_MS);
    expect(LIVE_POLL_MS).toBeGreaterThanOrEqual(2_000);
    expect(LIVE_POLL_MS).toBeLessThanOrEqual(10_000);
  });

  it('the tab count and the thread share ONE query key, so opening the tab cannot list a comment twice', () => {
    expect(commentsQueryOptions('w', 'd', 'r').queryKey).toEqual(['comments', 'w', 'd', 'r']);
    const panels = read('./panels.tsx');
    expect(panels).toContain('...commentsQueryOptions(ws, db, rec)');
    // the post still invalidates that same key
    expect(panels.match(/const key = \['comments', ws, db, rec\]/g)?.length).toBeGreaterThanOrEqual(1);
  });

  it('the Activity list is re-read too, so "commented" shows on the default tab', () => {
    expect(read('./panels.tsx')).toMatch(/queryKey: \['activity', ws, db, rec\][\s\S]{0,700}refetchInterval: LIVE_POLL_MS/);
  });

  it('shows the count on the Comments tab, and nothing when there are none', () => {
    expect(panelTabsWithCount(0)).toBe(RECORD_PANEL_TABS);
    expect(panelTabsWithCount(undefined)).toBe(RECORD_PANEL_TABS);
    expect(panelTabsWithCount(3).map((t) => t.label)).toEqual(['Activity', 'Comments (3)', 'About']);
    expect(panelTabsWithCount(3).map((t) => t.value)).toEqual(['activity', 'comments', 'about']); // values never change
  });

  it('the record page uses the record\'s own id for the count (the thread keys on it), only on the full page and only for those who may comment', () => {
    const src = read('./record-detail.tsx');
    expect(src).toContain("commentsQueryOptions(ws, db, record.data?.id ?? '')");
    expect(src).toContain("enabled: canComment && variant !== 'peek' && Boolean(record.data?.id)");
  });
});
