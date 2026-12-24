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
export const OVERDUE_SHOWN = 3;
export const TODAY_SHOWN = 3;
export const RECENT_SHOWN = 6;
/** The most the API returns in one page. Asked for in full so "today" rows are in the window even when many things are overdue. */
export const DUE_FETCH = 100;

export interface DueSection {
  bucket: 'overdue' | 'today';
  /** Exact, from the server's counts (minus what was just ticked in this visit). */
  count: number;
  rows: DueItem[];
  /** Due in this section but not drawn: from the counts, never from the page length. */
  more: number;
}

/**
 * What Home lists under "Due", as drawn: "Overdue · N" (up to 3 rows) then "Today · N" (up to 3). They are separate so twenty old
 * overdue tasks never push everything due today off the screen. Rows come in the order the API gave (most overdue first); a row ticked
 * in this visit leaves its section and the exact count drops by one. A section whose count is above zero but has no rows in the page
 * (more overdue than the page holds) is still drawn with its count: `rows` is empty and `more` equals `count`.
 * "This week" is a count line, not rows.
 */
export function dueSections(data: HomeDue, ticked: ReadonlySet<string>) {
  const make = (bucket: DueSection['bucket'], total: number, shown: number): DueSection => {
    const inPage = data.items.filter((i) => i.bucket === bucket);
    const tickedHere = inPage.filter((i) => ticked.has(i.id)).length;
    const rows = inPage.filter((i) => !ticked.has(i.id)).slice(0, shown);
    const count = Math.max(0, total - tickedHere);
    return { bucket, count, rows, more: Math.max(0, count - rows.length) };
  };
  const overdue = make('overdue', data.counts.overdue, OVERDUE_SHOWN);
  const today = make('today', data.counts.today, TODAY_SHOWN);
  return { overdue, today, later: data.counts.this_week, dueNow: overdue.count + today.count };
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

const KIND_LABEL: Record<RecentKind, string> = { database: 'Database', view: 'View', document: 'Document', record: 'Record' };

/** "5 min", "3 h", "2 d": short, because the row is narrow and the kind and space come first. */
export function openedAgo(iso: string, now: Date = new Date()): string {
  const mins = Math.floor((now.getTime() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(mins) || mins < 1) return 'now';
  if (mins < 60) return `${mins} min`;
  if (mins < 24 * 60) return `${Math.floor(mins / 60)} h`;
  return `${Math.floor(mins / (24 * 60))} d`;
}

/**
 * The line under a Recently used row: kind, where it lives and when, e.g. "Database · Client Work · 5 min". A workspace can hold two
 * places called "Tasks", so a bare name is ambiguous. A record or a view also names its database.
 */
export function recentMeta(r: RecentOpened, now: Date = new Date()): string {
  return [KIND_LABEL[r.kind], r.database && r.kind !== 'database' ? r.database.name : null, r.space?.name ?? null, openedAgo(r.opened_at, now)].filter(Boolean).join(' · ');
}
