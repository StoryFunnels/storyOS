import { describe, expect, it } from 'vitest';
import { ambiguousNames, dueSections, openedAgo, recentMeta, hasTickTarget, overdueWords, recentHref, type DueItem, type HomeDue, type RecentOpened } from './home-due';

const item = (id: string, bucket: DueItem['bucket'], days = 0): DueItem => ({
  id, number: 1, title: id, bucket, days_from_today: days, due: { value: '2026-12-24', day: '2026-12-24', has_time: false },
  database: { id: 'd', name: 'Tasks', icon: null, color: null }, space: { id: 's', name: 'Work' }, can_tick: true, tick: { values: {} }, undo: { values: {} }, state: { current: null, finished: { id: 'f', label: 'Done' } },
});
const data = (items: DueItem[], counts: HomeDue['counts']): HomeDue => ({ tz: 'UTC', tz_source: 'utc', today: '2026-12-24', counts, truncated: false, items });

describe('Home Due (ticket #1551)', () => {
  it('splits Overdue and Today; this week is a count, not rows', () => {
    const d = data([item('a', 'overdue', -2), item('b', 'today'), item('c', 'this_week', 3)], { overdue: 1, today: 1, this_week: 1, total: 3 });
    const r = dueSections(d, new Set());
    expect(r.overdue.rows.map((x) => x.id)).toEqual(['a']);
    expect(r.today.rows.map((x) => x.id)).toEqual(['b']);
    expect(r.later).toBe(1);
  });
  it('twenty overdue never push today off the screen: 3 of each, and each section says how many more', () => {
    const items = [...Array.from({ length: 20 }, (_, i) => item(`o${i}`, 'overdue', -20)), ...Array.from({ length: 5 }, (_, i) => item(`t${i}`, 'today'))];
    const r = dueSections(data(items, { overdue: 20, today: 5, this_week: 0, total: 25 }), new Set());
    expect(r.overdue.rows).toHaveLength(3);
    expect(r.today.rows).toHaveLength(3);
    expect(r.overdue.more).toBe(17);
    expect(r.today.more).toBe(2);
    expect(r.dueNow).toBe(25);
  });
  it('counts come from the exact counts, not the page: 40 overdue, page of 20, none of them today', () => {
    const items = Array.from({ length: 20 }, (_, i) => item(`i${i}`, 'overdue', -1));
    const r = dueSections(data(items, { overdue: 40, today: 4, this_week: 0, total: 44 }), new Set());
    expect(r.overdue.more).toBe(37);
    expect(r.today.rows).toEqual([]);
    expect(r.today.count).toBe(4);
    expect(r.today.more).toBe(4);
  });
  it('a ticked item leaves its section and its exact count drops by one; undo brings it back', () => {
    const d = data([item('a', 'overdue', -1), item('b', 'today')], { overdue: 1, today: 1, this_week: 0, total: 2 });
    const r = dueSections(d, new Set(['a']));
    expect(r.overdue.rows).toEqual([]);
    expect(r.overdue.count).toBe(0);
    expect(r.today.rows.map((x) => x.id)).toEqual(['b']);
    expect(r.dueNow).toBe(1);
    expect(dueSections(d, new Set()).dueNow).toBe(2);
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

describe('Recently used lines (Dara, ticket #1551)', () => {
  const now = new Date('2026-12-24T12:00:00Z');
  const rec = (over: Partial<RecentOpened>): RecentOpened => ({ kind: 'database', id: 'x', name: 'Tasks', icon: null, color: null, view_type: null, number: null, database: null, space: { id: 's', name: 'Client Work' }, opened_at: '2026-12-24T11:55:00Z', ...over });
  it('says kind, space and how long ago, so two places called Tasks differ', () => {
    expect(recentMeta(rec({}), now)).toBe('Database · Client Work · 5 min');
  });
  it('a record or a view also names its database; a place with no space leaves that part out', () => {
    expect(recentMeta(rec({ kind: 'record', database: { id: 'd', name: 'Tasks' } }), now)).toBe('Record · Tasks · Client Work · 5 min');
    expect(recentMeta(rec({ kind: 'document', space: null }), now)).toBe('Document · 5 min');
  });
  it('short times', () => {
    expect(openedAgo('2026-12-24T11:59:40Z', now)).toBe('now');
    expect(openedAgo('2026-12-24T09:00:00Z', now)).toBe('3 h');
    expect(openedAgo('2026-12-21T12:00:00Z', now)).toBe('3 d');
  });
});
