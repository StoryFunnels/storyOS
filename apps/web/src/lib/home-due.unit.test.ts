import { describe, expect, it } from 'vitest';
import { ambiguousNames, dueRows, hasTickTarget, overdueWords, recentHref, type DueItem, type HomeDue, type RecentOpened } from './home-due';

const item = (id: string, bucket: DueItem['bucket'], days = 0): DueItem => ({
  id, number: 1, title: id, bucket, days_from_today: days, due: { value: '2026-12-24', day: '2026-12-24', has_time: false },
  database: { id: 'd', name: 'Tasks', icon: null, color: null }, space: { id: 's', name: 'Work' }, can_tick: true, tick: { values: {} }, undo: { values: {} }, state: { current: null, finished: { id: 'f', label: 'Done' } },
});
const data = (items: DueItem[], counts: HomeDue['counts']): HomeDue => ({ tz: 'UTC', tz_source: 'utc', today: '2026-12-24', counts, truncated: false, items });

describe('Home Due (ticket #1551)', () => {
  it('lists overdue and today; this week is a count, not rows', () => {
    const d = data([item('a', 'overdue', -2), item('b', 'today'), item('c', 'this_week', 3)], { overdue: 1, today: 1, this_week: 1, total: 3 });
    const r = dueRows(d, new Set());
    expect(r.rows.map((x) => x.id)).toEqual(['a', 'b']);
    expect(r.later).toBe(1);
    expect(r.more).toBe(0);
  });
  it('"more" comes from the exact counts, not the page: 40 due, 5 drawn, page of 20', () => {
    const items = Array.from({ length: 20 }, (_, i) => item(`i${i}`, 'overdue', -1));
    const r = dueRows(data(items, { overdue: 40, today: 0, this_week: 0, total: 40 }), new Set());
    expect(r.rows).toHaveLength(5);
    expect(r.more).toBe(35);
    expect(r.dueNow).toBe(40);
  });
  it('a ticked item leaves the list and the exact total drops by one, so a tick never shows a stale count', () => {
    const d = data([item('a', 'overdue', -1), item('b', 'today')], { overdue: 1, today: 1, this_week: 0, total: 2 });
    const r = dueRows(d, new Set(['a']));
    expect(r.rows.map((x) => x.id)).toEqual(['b']);
    expect(r.dueNow).toBe(1);
  });
  it('undo (id removed from the ticked set) brings the row and the count back', () => {
    const d = data([item('a', 'overdue', -1)], { overdue: 1, today: 0, this_week: 0, total: 1 });
    expect(dueRows(d, new Set()).dueNow).toBe(1);
  });
  it('a database with no finished state gets no circle; one the person cannot edit still gets a disabled one', () => {
    expect(hasTickTarget({ state: null })).toBe(false);
    expect(hasTickTarget({ state: { current: null, finished: null } })).toBe(false);
    expect(hasTickTarget(item('a', 'today'))).toBe(true);
  });
  it('words', () => {
    expect(overdueWords(-1)).toBe('1 day overdue');
    expect(overdueWords(-3)).toBe('3 days overdue');
  });
});

const rec = (over: Partial<RecentOpened>): RecentOpened => ({ kind: 'database', id: 'x', name: 'N', icon: null, color: null, view_type: null, number: null, database: null, space: null, opened_at: '', ...over });

describe('Home Recently used', () => {
  it('links every kind, a view with no database being a space dashboard', () => {
    expect(recentHref('w', rec({ kind: 'database', id: 'd1' }))).toBe('/w/w/d/d1');
    expect(recentHref('w', rec({ kind: 'view', id: 'v1', database: { id: 'd1', name: 'T' } }))).toBe('/w/w/d/d1?view=v1');
    expect(recentHref('w', rec({ kind: 'view', id: 'v1' }))).toBe('/w/w/v/v1');
    expect(recentHref('w', rec({ kind: 'document', id: 'x1' }))).toBe('/w/w/doc/x1');
    expect(recentHref('w', rec({ kind: 'record', id: 'r1', database: { id: 'd1', name: 'T' } }), 'fix-login-42')).toBe('/w/w/d/d1/r/fix-login-42');
  });
  it('names two places share are flagged, and a name used once is not', () => {
    expect([...ambiguousNames([{ name: 'Tasks' }, { name: 'Notes' }, { name: 'Tasks' }])]).toEqual(['Tasks']);
  });
});
