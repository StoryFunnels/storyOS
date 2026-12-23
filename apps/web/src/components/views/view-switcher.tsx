'use client';

import { useMemo, useState } from 'react';
import { ChevronDown, GripVertical, Plus, Search, Star } from 'lucide-react';
import { DndContext, closestCenter } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { DragEndEvent } from '@dnd-kit/core';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { useDatabases } from '@/lib/queries';
import { useDragPresentation, useSortableSensors } from '@/components/ui/drag-presentation';
import { VIEW_ICON } from './view-tab';
import type { ViewSummary } from './use-view-state';
import { switcherGroups, viewSources } from './pinned-tabs';
import { sharedOrderMoves } from './view-order';

/**
 * #966 — the one switcher that holds every shared view, so the tab strip can stay at the 2–3 you pinned.
 * "<view> · N views" opens a searchable list in two groups (Pinned, All views). Each row NAMES ITS SOURCES
 * ("Health Board · Clients"): colour alone does not say what a view reads. The pin star rests at --faint and is a
 * real button on every row, so nothing waits for a hover (#900); the + New view foot opens the existing dialog,
 * which already shows all nine types with their "Needs …" reasons.
 *
 * Ticket #1527 — every row carries the sidebar's grip (the same icon, size and faint colour, shown on hover; the global
 * touch rule keeps it showing on a phone, which has no hover). Dragging in "All views" writes the SHARED order the sidebar
 * reads, so it needs the edit rights the sidebar's own drag needs and a viewer sees neither grip nor line; dragging in
 * "Pinned" orders only the person's own tabs, as dragging the tabs does, so it needs none. The handle is the grip, not the
 * row: a finger that scrolls the list must not lift a view.
 *
 * Personal views are not here: they stay in the sidebar's Personal section.
 */
export function ViewSwitcher({
  ws,
  db,
  databaseName,
  views,
  activeId,
  pinnedIds,
  canCreate,
  onNavigate,
  onSetPinned,
  onNewView,
  canReorder,
  onReorderShared,
  onReorderPinned,
}: {
  ws: string;
  db: string;
  databaseName: string;
  views: ViewSummary[];
  activeId: string | undefined;
  pinnedIds: string[];
  canCreate: boolean;
  onNavigate: (viewId: string) => void;
  onSetPinned: (viewId: string, wanted: boolean) => void;
  onNewView: () => void;
  /** Ticket #1527 — edit rights on the database: only these may put the shared order right. */
  canReorder: boolean;
  /** The writes that put the shared list in its new order (every moved view's position, over the WHOLE list). */
  onReorderShared: (moves: Array<{ id: string; position: number }>) => void;
  /** One drop in "Pinned": the visible pinned ids in order, and what was dragged onto what. */
  onReorderPinned: (visibleIds: string[], activeId: string, overId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // Only a dashboard names a database other than this one, so the list is fetched on first open, not on page load.
  const databases = useDatabases(ws, open);
  const nameOf = (id: string) => databases.data?.find((d) => d.id === id)?.name;
  const sourcesOf = (v: ViewSummary) => viewSources(v, databaseName, db, nameOf);

  const shared = useMemo(() => views.filter((v) => !v.ownerUserId), [views]);
  const groups = useMemo(
    () => switcherGroups(views, pinnedIds, query, sourcesOf),
    [views, pinnedIds, query, databases.data],
  );
  const active = shared.find((v) => v.id === activeId);

  const nameOfView = (id: string) => views.find((v) => v.id === id)?.name;
  const pinnedIdsShown = groups.pinned.map((v) => v.id);
  const allIdsShown = groups.all.map((v) => v.id);
  const sensors = useSortableSensors();
  const pinnedDrag = useDragPresentation(
    nameOfView,
    {
      onDragEnd: (e: DragEndEvent) => {
        if (e.over && e.active.id !== e.over.id) onReorderPinned(pinnedIdsShown, String(e.active.id), String(e.over.id));
      },
    },
    pinnedIdsShown,
  );
  const allDrag = useDragPresentation(
    nameOfView,
    {
      onDragEnd: (e: DragEndEvent) => {
        if (!canReorder || !e.over || e.active.id === e.over.id) return;
        // Over the whole shared list, not the filtered one: see sharedOrderMoves.
        const moves = sharedOrderMoves(views, String(e.active.id), String(e.over.id));
        if (moves.length) onReorderShared(moves);
      },
    },
    allIdsShown,
  );
  // The icons of both groups stay in one column: a viewer who has pinned tabs can drag those, so the rows of "All views"
  // keep the empty slot where the grip would be.
  const gutter = canReorder || groups.pinned.length > 0;

  const row = (view: ViewSummary, group: 'pinned' | 'all') => (
    <SwitcherRow
      key={`${group}:${view.id}`}
      view={view}
      sources={sourcesOf(view)}
      isActive={view.id === activeId}
      pinned={pinnedIds.includes(view.id)}
      grip={group === 'pinned' || canReorder}
      gutter={gutter}
      onOpen={() => {
        setOpen(false);
        onNavigate(view.id);
      }}
      onSetPinned={onSetPinned}
    />
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Switch view"
          // #994 — the prototype's `.switcher`: a bordered control, chevron first, the view's name bold, then the count.
          className="flex h-[27px] shrink-0 items-center gap-[7px] whitespace-nowrap rounded-[var(--radius-control)] border border-border-default bg-card px-2.5 text-label text-muted hover:border-border-strong hover:text-ink"
        >
          <ChevronDown className="h-3 w-3" />
          <b className="max-w-[6rem] truncate font-[650] text-ink sm:max-w-[10rem]">{active?.name ?? 'Views'}</b>
          {/* #996 — the count hides with the TOOLBAR's own width (a container query), not the viewport's: the toolbar sits
              in a column that is narrower than the window whenever a record peek is open. */}
          <span className="whitespace-nowrap @max-[520px]:hidden">
            · {shared.length} view{shared.length === 1 ? '' : 's'}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-1">
        <div className="relative px-1 pb-1 pt-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-[40%] text-faint" />
          <Input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a view…"
            aria-label="Find a view"
            size="sm"
            className="w-full pl-7"
          />
        </div>
        <div className="max-h-80 overflow-y-auto">
          {groups.pinned.length > 0 && (
            <>
              <span className="block px-2 pb-0.5 pt-1.5 text-meta font-semibold uppercase tracking-wider text-muted">
                Pinned
              </span>
              <DndContext sensors={sensors} collisionDetection={closestCenter} {...pinnedDrag.contextProps}>
                <SortableContext items={pinnedIdsShown} strategy={verticalListSortingStrategy}>
                  {groups.pinned.map((v) => row(v, 'pinned'))}
                </SortableContext>
              </DndContext>
            </>
          )}
          <span className="block px-2 pb-0.5 pt-1.5 text-meta font-semibold uppercase tracking-wider text-muted">
            All views
          </span>
          <DndContext sensors={sensors} collisionDetection={closestCenter} {...allDrag.contextProps}>
            <SortableContext items={allIdsShown} strategy={verticalListSortingStrategy}>
              {groups.all.map((v) => row(v, 'all'))}
            </SortableContext>
          </DndContext>
          {groups.all.length === 0 && (
            <p className="px-2 py-2 text-label text-faint">No view matches.</p>
          )}
        </div>
        {canReorder && (
          <p className="px-2 pb-1 pt-1.5 text-label text-muted">
            Drag to reorder for everyone. The star adds a view to your tabs.
          </p>
        )}
        {canCreate && (
          <div className="mt-1 border-t border-border-default pt-1">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onNewView();
              }}
              className="flex w-full items-center gap-2 rounded-[var(--radius-chip)] px-2 py-1.5 text-left text-body text-ink hover:bg-hover"
            >
              <Plus className="h-3.5 w-3.5 text-muted" /> New view
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * One row of the switcher. A component of its own because `useSortable` is a hook: it must run inside a `SortableContext`,
 * once per row. The row moves in place while it is dragged (no overlay: the popover is a portal of its own, and a second
 * one stacked above it would sit outside its focus and its outside-click handling).
 */
function SwitcherRow({
  view,
  sources,
  isActive,
  pinned,
  grip,
  gutter,
  onOpen,
  onSetPinned,
}: {
  view: ViewSummary;
  sources: string[];
  isActive: boolean;
  pinned: boolean;
  /** Whether this row can be dragged at all (a viewer has no grip in "All views"). */
  grip: boolean;
  /** Whether to keep the grip's slot when there is no grip, so the icons of both groups line up. */
  gutter: boolean;
  onOpen: () => void;
  onSetPinned: (viewId: string, wanted: boolean) => void;
}) {
  const Icon = VIEW_ICON[view.type];
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: view.id,
    disabled: !grip,
  });
  return (
    <div
      ref={setNodeRef}
      // Vertical only: the list is one column, so a row follows the pointer up and down and never sideways.
      style={{ transform: CSS.Transform.toString(transform && { ...transform, x: 0 }), transition }}
      className={cn(
        'group flex items-center gap-1 rounded-[var(--radius-chip)] pr-1 hover:bg-hover',
        isActive && 'bg-active',
        isDragging && 'relative z-10 bg-card shadow-sm',
      )}
    >
      {grip ? (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          title="Drag to reorder"
          aria-label={`Drag ${view.name} to reorder`}
          // The sidebar's grip: a 12px icon, faint, there on hover and on focus (the global touch rule keeps it showing on a phone). The
          // button is 20px wide and pulled back 4px each side, so the icon takes the 12px the design gives it and a finger still finds it.
          className="-mx-1 flex h-6 w-5 shrink-0 cursor-grab touch-none items-center justify-center rounded text-faint opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
        >
          <GripVertical className="h-3 w-3" />
        </button>
      ) : (
        gutter && <span aria-hidden className="block h-6 w-3 shrink-0" />
      )}
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-2 text-left"
      >
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted" />
        <span className="min-w-0">
          <span className="block truncate text-body text-ink">{view.name}</span>
          <span className="block truncate text-label text-muted">{sources.join(' · ')}</span>
        </span>
      </button>
      <button
        type="button"
        onClick={() => onSetPinned(view.id, !pinned)}
        aria-pressed={pinned}
        aria-label={pinned ? `Unpin ${view.name} from tabs` : `Pin ${view.name} to tabs`}
        title={pinned ? 'Unpin from tabs' : 'Pin to tabs'}
        className={cn(
          'shrink-0 rounded p-1.5 hover:bg-active hover:text-ink',
          pinned ? 'text-primary-text' : 'text-faint',
        )}
      >
        <Star className={cn('h-3.5 w-3.5', pinned && 'fill-current')} />
      </button>
    </div>
  );
}
