'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, usePathname, useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, Database, FileText, FolderOpen, Home, Keyboard, LayoutTemplate, Package, Plus, Search, Settings, UserPlus, UserRound, Sparkles} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { useDatabases, useWorkspace } from '@/lib/queries';
import { orderPaletteRows, PALETTE_GROUP_ORDER, type PaletteGroup } from '@/lib/palette-order';
import { matchesTimeOff, timeOffSearchResult } from '@/lib/time-off-findable';
import { EntityIcon } from '@/components/ui/icon-picker';
import { useOpenRecord } from '@/components/entity/split-panel-context';
import { recordSegment } from '@/lib/records';
import { recordBreadcrumb } from '@/components/entity/mention-items';
import { openTyron } from '@/lib/tyron-panel';
import { OPEN_PALETTE_EVENT, openShortcuts, useShortcut } from '@/lib/shortcuts';
import { stepIndex } from '@/lib/list-nav';
import { cn } from '@/lib/utils';
import { databaseColor } from '@/lib/entity-color';
import { useBackLayer } from '@/lib/back-layers';
import { placeHref } from '@/lib/hidden-section';
import { EmptyState } from '@/components/ui/empty-state';

interface RecordHit {
  id: string;
  /** #462 — the search endpoint has always returned this; the local type just
   *  never declared it. Carried so a panel opened from the palette keys on the
   *  same pretty `slug-{number}` segment the record page uses and shares React
   *  Query's cache, and so a collapsed panel's rail can label its spine. */
  number: number | null;
  title: string;
  database_id: string;
  database_name: string;
  database_icon: string | null;
  /** The owning database's stored colour — the search endpoint has always returned it; ignoring it made ⌘K draw the id's DEFAULT colour where the sidebar draws the stored one. */
  database_color?: string | null;
}
interface PlaceHit {
  kind: 'database' | 'space';
  id: string;
  name: string;
  icon: string | null;
  /** #516/#517 — only ever set for kind: 'database'; a space has no owning
   *  space of its own to show a breadcrumb for. */
  database_color?: string | null;
  space_name?: string | null;
}

type Group = PaletteGroup;

interface Row {
  key: string;
  group: Group;
  icon: React.ReactNode;
  label: string;
  hint?: string;
  run: () => void;
}

/** Cmd+K palette (MN-048): search + navigate + quick actions, keyboard-first. */
export function CommandPalette() {
  const { ws } = useParams<{ ws: string }>();
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const debounced = useDebounced(query, 150);
  const listRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // #962 — Back (and the phone back gesture) closes the palette and stays on the page, same as Esc.
  useBackLayer(open, () => setOpen(false));

  const openIt = useCallback(() => {
    // No-op while another dialog is open (focus traps fight otherwise).
    if (document.querySelector('[role="dialog"]')) return;
    setQuery('');
    setIndex(0);
    setOpen(true);
  }, []);

  useShortcut('mod+k', (e) => {
    e.preventDefault();
    if (open) setOpen(false);
    else openIt();
  });

  useEffect(() => {
    const handler = () => openIt();
    window.addEventListener(OPEN_PALETTE_EVENT, handler);
    return () => window.removeEventListener(OPEN_PALETTE_EVENT, handler);
  }, [openIt]);

  const searching = debounced.trim().length > 0;

  const search = useQuery({
    queryKey: ['search', ws, debounced],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/search', {
        params: { path: { ws }, query: { q: debounced } },
      } as never);
      if (error) throw error;
      return data as unknown as { records: RecordHit[]; places: PlaceHit[] };
    },
    enabled: open && searching,
    placeholderData: (prev) => prev,
  });

  const recents = useQuery({
    queryKey: ['recents', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/recent', {
        params: { path: { ws } },
      } as never);
      if (error) throw error;
      return data as unknown as { records: RecordHit[] };
    },
    enabled: open,
    staleTime: 30_000,
  });

  const onDatabasePage = pathname.includes('/d/');
  // #253 — the database we're currently looking at (if any), so "Create …" offers
  // it first. Read off the path rather than a prop: the palette is mounted app-wide.
  const currentDbId = pathname.match(/\/d\/([0-9a-f-]{36})/i)?.[1] ?? null;

  // #253 — creating from the palette needs the workspace's databases. Only
  // fetched while the palette is open, so it costs nothing on a normal page.
  const databases = useDatabases(ws, open);
  // Ticket #1576 — Time off is findable by what people call it. The role and the switch decide what the result opens.
  const workspaceInfo = useWorkspace(ws);
  const timeOffResult = timeOffSearchResult({ on: workspaceInfo.data?.settings?.time_off === true, role: workspaceInfo.data?.role });

  /**
   * #253 — create a record titled by the typed query, then jump straight into it.
   * Keyboard-only: type a title, arrow to "Create … in <db>", Enter, and you land
   * on the new record. Errors surface as a toast rather than silently closing.
   */
  const createRecord = useCallback(
    async (databaseId: string, title: string) => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records', {
        params: { path: { ws, db: databaseId } },
        body: { values: { name: title } } as never,
      });
      if (error || !data) {
        toast.error('Could not create the record');
        return;
      }
      setOpen(false);
      router.push(`/w/${ws}/d/${databaseId}/r/${(data as unknown as { id: string }).id}`);
    },
    [ws, router],
  );

  /*
   * #462 — the palette is inside the layout's SplitHost now, so this sees a real
   * context and a result opens BESIDE what you were looking at instead of
   * replacing it. 'swap' for the same reason every list uses it: searching
   * repeatedly is queue-walking, and stacking would leave a rail behind for every
   * record you glanced at. Below `md`, or with a modifier held, `openRecord` falls
   * through to `go` and navigates exactly as it always has.
   */
  const openRecord = useOpenRecord('swap');

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const go = (path: string) => {
      setOpen(false);
      router.push(path);
    };
    const hits = searching ? (search.data?.records ?? []) : (recents.data?.records ?? []);
    for (const hit of hits) {
      out.push({
        key: `rec:${hit.id}`,
        group: 'Records',
        icon: <EntityIcon icon={hit.database_icon} color={databaseColor(hit.database_color, hit.database_id)} fallback={<FileText className="h-3.5 w-3.5" />} className="text-body" />,
        label: hit.title || 'Untitled',
        hint: hit.database_name,
        run: () => {
          // The palette closes either way — you have made your choice; what
          // differs is whether the record replaces the page behind it or opens
          // next to it.
          setOpen(false);
          openRecord(
            {
              db: hit.database_id,
              rec: recordSegment({ id: hit.id, title: hit.title, number: hit.number }),
              title: hit.title,
              number: hit.number,
            },
            // A palette row is activated by Enter as often as by a click, so there
            // is no mouse event to read: this is always an unmodified primary
            // "click", and the desktop/mobile rule inside `useOpenRecord` still
            // decides the rest.
            { button: 0 },
            () => router.push(`/w/${ws}/d/${hit.database_id}/r/${hit.id}`),
          );
        },
      });
    }
    // #253 — "Create <query> in <database>": only while a query is typed (an empty
    // query has no title to create), current database first when we're on one, and
    // capped so the palette stays scannable.
    const typed = debounced.trim();
    if (typed) {
      const dbs = [...(databases.data ?? [])].sort((a, b) => {
        const cur = currentDbId;
        if (cur && a.id === cur) return -1;
        if (cur && b.id === cur) return 1;
        return a.name.localeCompare(b.name);
      });
      for (const d of dbs.slice(0, 5)) {
        out.push({
          key: `new:${d.id}`,
          group: 'Create',
          icon: <Plus className="h-3.5 w-3.5" />,
          label: `Create “${typed}” in ${d.name}`,
          hint: 'New record',
          run: () => void createRecord(d.id, typed),
        });
      }
    }

    for (const place of search.data?.places ?? []) {
      out.push({
        key: `place:${place.id}`,
        group: 'Places',
        icon: <EntityIcon icon={place.icon} color={place.kind === 'database' ? databaseColor(place.database_color, place.id) : null} fallback={place.kind === 'database' ? <Database className="h-3.5 w-3.5" /> : <FolderOpen className="h-3.5 w-3.5" />} className="text-body" />,
        label: place.name,
        // #517 — a database place shows its owning space, matching the mentions
        // picker's exact breadcrumb (recordBreadcrumb, mention-items.ts:82) so
        // two same-named databases in different spaces read distinctly. A
        // space place has no breadcrumb of its own — stays the literal 'Space'.
        hint: place.kind === 'database' ? recordBreadcrumb(place.space_name ?? null, place.name) : 'Space',
        // ticket #1211 — a space opens ITS page; every space result used to go to the workspace home.
        run: () => go(placeHref(ws, place)),
      });
    }
    const actions: Array<[string, React.ReactNode, () => void]> = [
      /**
       * #356 — Tyron is reachable from ⌘K too.
       *
       * The ticket asked for ⌘K to open Tyron directly, but this palette has
       * owned that key since #254 and the cheat-sheet advertises it as "Search &
       * commands". Rather than break an established binding, Tyron takes ⌘J and
       * appears HERE as well — so someone who reaches for ⌘K still finds it,
       * which was the discoverability the original request was really after.
       */
      ['Ask Tyron', <Sparkles key="tyron" className="h-3.5 w-3.5" />, () => { setOpen(false); openTyron(); }],
      ['Go to Home', <Home key="home" className="h-3.5 w-3.5" />, () => go(`/w/${ws}`)],
      ['Go to My Work', <UserRound key="mywork" className="h-3.5 w-3.5" />, () => go(`/w/${ws}/me`)],
      // #967 — Business Packs is a sidebar row in the AI section AND a palette entry: the ticket's "reachable from ⌘K".
      ['Go to Business Packs', <Package key="packs" className="h-3.5 w-3.5" />, () => go(`/w/${ws}/packs`)],
      ...(onDatabasePage
        ? ([['New record here', <Plus key="a" className="h-3.5 w-3.5" />, () => { setOpen(false); window.dispatchEvent(new CustomEvent('storyos:new-record')); }]] as Array<[string, React.ReactNode, () => void]>)
        : []),
      ['Browse templates', <LayoutTemplate key="b" className="h-3.5 w-3.5" />, () => go(`/w/${ws}`)],
      ['Invite people', <UserPlus key="c" className="h-3.5 w-3.5" />, () => go(`/w/${ws}/settings/members`)],
      ['Settings', <Settings key="d" className="h-3.5 w-3.5" />, () => go(`/w/${ws}/settings`)],
      /*
       * #396 — the second independent route to the cheat-sheet.
       *
       * People DO find ⌘K. Nothing tells them to press "?", so the one thing
       * that would teach them every other shortcut was the one shortcut they
       * could not discover. Listing it here means anyone who has ever opened the
       * palette can stumble onto the rest — the same reasoning that put "Ask
       * Tyron" here rather than only behind ⌘J.
       */
      ['Keyboard shortcuts', <Keyboard key="kbd" className="h-3.5 w-3.5" />, () => { setOpen(false); openShortcuts(); }],
    ];
    const q = debounced.trim().toLowerCase();
    if (timeOffResult && matchesTimeOff(q)) {
      out.push({
        key: 'act:time-off',
        // The answer to the typed words: first, so Enter opens it instead of "Create ...".
        group: 'Best match',
        icon: <CalendarDays className="h-3.5 w-3.5" />,
        label: timeOffResult.label,
        hint: timeOffResult.hint,
        run: () => go(timeOffResult.to === 'calendar' ? `/w/${ws}/time-off` : `/w/${ws}/settings/time-off`),
      });
    }
    for (const [label, icon, run] of actions) {
      if (!q || label.toLowerCase().includes(q)) {
        out.push({ key: `act:${label}`, group: 'Actions', icon, label, run });
      }
    }
    // One order for the screen AND the keys (Enter, arrows): see orderPaletteRows.
    return orderPaletteRows(out);
  }, [search.data, recents.data, searching, debounced, ws, router, timeOffResult, onDatabasePage, databases.data, currentDbId, createRecord]);

  useEffect(() => setIndex(0), [rows.length, debounced]);

  // Keep the highlighted row in view during keyboard navigation.
  useEffect(() => {
    itemRefs.current[index]?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  if (!open) return null;

  const grouped: Array<{ group: Group; items: Array<{ row: Row; i: number }> }> = [];
  let flat = 0;
  for (const group of PALETTE_GROUP_ORDER) {
    const items: Array<{ row: Row; i: number }> = [];
    for (const row of rows) {
      if (row.group === group) items.push({ row, i: flat++ });
    }
    if (items.length > 0) grouped.push({ group, items });
  }

  const showSkeleton = searching && search.isLoading;
  const showEmpty = grouped.length === 0 && !showSkeleton;

  return (
    <div
      className="fixed inset-0 z-[var(--z-palette)] flex items-start justify-center bg-[var(--scrim)] px-4 pt-[15vh] backdrop-blur-[1px]"
      onClick={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search and commands"
        className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-[var(--radius-modal)] border border-border-default bg-card shadow-[var(--shadow-palette)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative flex items-center gap-2.5 border-b border-border-default px-3.5">
          {/* #669 — STAYS faint, and both palette icons do. A glyph is a
              non-text graphic, judged at 3:1, and faint measures 3.44:1 on card
              — it passes. Each also sits beside real text that carries the
              meaning (the placeholder here, the heading in the empty state), so
              darkening them would compete with the words rather than help. */}
          <Search className="h-4 w-4 shrink-0 text-faint" />
          <input
            autoFocus
            placeholder="Search items, databases, actions…"
            className="h-12 w-full bg-transparent text-sm text-ink outline-none placeholder:text-muted"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault(); // #834 — the palette owns this Esc
                setOpen(false);
              }
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIndex((i) => stepIndex(i, 1, rows.length));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((i) => stepIndex(i, -1, rows.length));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                rows[index]?.run();
              }
            }}
          />
          {searching && search.isFetching && (
            <span className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden">
              <span className="block h-full w-1/3 animate-[cmdk-slide_1s_ease-in-out_infinite] rounded-full bg-accent" />
            </span>
          )}
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {showSkeleton && (
            <div className="px-1">
              <p className="px-2.5 pb-1 pt-2 text-meta font-medium uppercase tracking-wider text-muted">Items</p>
              {[0, 1, 2, 3].map((n) => (
                <div key={n} className="flex items-center gap-2.5 px-2.5 py-2">
                  <span className="h-6 w-6 shrink-0 animate-pulse rounded-[var(--radius-control)] bg-hover" />
                  <span className="h-3.5 flex-1 animate-pulse rounded bg-hover" style={{ maxWidth: `${70 - n * 8}%` }} />
                </div>
              ))}
            </div>
          )}

          {showEmpty && (
            <EmptyState
              variant="list"
              className="py-8 text-center"
              title={
                searching
                  ? `No matches for “${debounced.trim()}”. Try a record title, database, or space.`
                  : 'Type to search. Find records, databases, spaces and actions.'
              }
            />
          )}

          {!showSkeleton && grouped.map(({ group, items }, gi) => (
            <div key={group} className={cn(gi > 0 && 'mt-1 border-t border-border-default/70 pt-1')}>
              {/* #669 — a group heading is how you parse the result list into
                  sections; it is not decoration. Kept in step with the skeleton
                  heading above so the label does not change colour when results
                  land. */}
              <p className="px-2.5 pb-0.5 pt-2 text-meta font-medium uppercase tracking-wider text-muted">
                {!searching && group === 'Records' ? 'Recent' : group}
              </p>
              {items.map(({ row, i }) => {
                const active = i === index;
                return (
                  <button
                    key={row.key}
                    ref={(el) => { itemRefs.current[i] = el; }}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-body text-ink transition-colors',
                      active ? 'bg-active' : 'hover:bg-hover',
                    )}
                    onMouseMove={() => setIndex(i)}
                    onClick={row.run}
                  >
                    <span
                      className={cn(
                        'flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-control)] border text-muted transition-colors',
                        active ? 'border-border-strong bg-card text-ink' : 'border-border-default bg-hover',
                      )}
                    >
                      {row.icon}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">{row.label}</span>
                    {row.hint && (
                      <span className="ml-2 max-w-[45%] shrink-0 truncate text-meta text-muted">{row.hint}</span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        {/* #669 — the verbs are the instruction. The row already sits at
            --text-muted and only these three spans opted down to faint, so the
            KEY glyphs were legible while the words saying what they do were not,
            which is the wrong way round. */}
        <div className="flex items-center justify-between border-t border-border-default px-3.5 py-2 text-meta text-muted">
          <span className="flex items-center gap-1.5">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            <span>navigate</span>
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd>↵</Kbd>
            <span>open</span>
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd>esc</Kbd>
            <span>close</span>
          </span>
        </div>
      </div>
    </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="inline-flex h-5 min-w-[1.25rem] items-center justify-center rounded border border-border-default bg-hover px-1 font-sans text-[11px] leading-none text-muted">
      {children}
    </kbd>
  );
}

function useDebounced(value: string, ms: number) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}
