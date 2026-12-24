/**
 * Ticket #1551 / #1550: Home's "Due" and "Recently used". The API's shapes (docs/architecture/home-api.md) and the few rules the
 * screen adds on top. Counts come from the server and are exact; the list is a window, never the number.
 */

export interface DueItem {
  id: string;
  number: number | null;
  title: string;
  bucket: 'overdue' | 'today' | 'this_week';
  days_from_today: number;
  due: { value: string; day: string; has_time: boolean };
  database: { id: string; name: string; icon: string | null; color: string | null };
  space: { id: string; name: string };
  /** `finished: null` means the database has no finished state, so there is nothing a tick could set. */
  state: { current: { id: string; label: string; category: string } | null; finished: { id: string; label: string } | null } | null;
  can_tick: boolean;
  tick: { values: Record<string, string | null> } | null;
  undo: { values: Record<string, string | null> } | null;
}

export interface HomeDue {
  tz: string;
  tz_source: 'query' | 'preference' | 'workspace' | 'utc';
  today: string;
  counts: { overdue: number; today: number; this_week: number; total: number };
  truncated: boolean;
  items: DueItem[];
}

export type RecentKind = 'database' | 'view' | 'document' | 'record';

export interface RecentOpened {
  kind: RecentKind;
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  view_type: string | null;
  number: number | null;
  database: { id: string; name: string } | null;
  space: { id: string; name: string } | null;
  opened_at: string;
}

/** How many rows Home draws of each; the counts beside them stay exact. */
export const DUE_SHOWN = 5;
export const RECENT_SHOWN = 6;

/**
 * What Home lists under "Due": overdue and today, in the order the API gave (most overdue first), minus what was just ticked in this
 * visit. "This week" is a count line, not rows. `more` is what the counts say is due now but is not drawn: from the exact counts, never
 * from the page length.
 */
export function dueRows(data: HomeDue, ticked: ReadonlySet<string>, shown = DUE_SHOWN) {
  const now = data.items.filter((i) => i.bucket !== 'this_week' && !ticked.has(i.id));
  const rows = now.slice(0, shown);
  const dueNow = data.counts.overdue + data.counts.today - [...ticked].filter((id) => data.items.some((i) => i.id === id && i.bucket !== 'this_week')).length;
  return { rows, more: Math.max(0, dueNow - rows.length), later: data.counts.this_week, dueNow: Math.max(0, dueNow) };
}

/** A circle is drawn only where a tick has somewhere to go. A row the person cannot edit still has one (disabled, with the reason). */
export function hasTickTarget(i: Pick<DueItem, 'state'>): boolean {
  return Boolean(i.state?.finished);
}

/** "3 days overdue", "Today", "Due 1 Jan" is drawn by the caller; this is the overdue wording only. */
export function overdueWords(daysFromToday: number): string {
  const n = Math.abs(daysFromToday);
  return `${n} ${n === 1 ? 'day' : 'days'} overdue`;
}

/** Where a recently opened place lives. A view with no database is a space dashboard. */
export function recentHref(ws: string, r: RecentOpened, recordSeg?: string): string {
  switch (r.kind) {
    case 'database':
      return `/w/${ws}/d/${r.id}`;
    case 'view':
      return r.database ? `/w/${ws}/d/${r.database.id}?view=${r.id}` : `/w/${ws}/v/${r.id}`;
    case 'document':
      return `/w/${ws}/doc/${r.id}`;
    case 'record':
      return `/w/${ws}/d/${r.database?.id ?? ''}/r/${recordSeg ?? r.id}`;
  }
}

/** Two places with one name say where they live, so "Tasks" in two spaces is not two identical rows. */
export function ambiguousNames(items: ReadonlyArray<{ name: string }>): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const i of items) (seen.has(i.name) ? dup : seen).add(i.name);
  return dup;
}
