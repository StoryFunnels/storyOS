'use client';
import { AgencyEdgeContext, useViewSeen } from '@/lib/agency-edge';
import { entityGateView } from '@/components/quill/entity-gate';
import { entityState } from '@/lib/entity-state';
import { databaseDisplayName } from '@/lib/system-databases';
import { OPEN_PARAM } from '@/components/entity/split-screen';
import { Tooltip } from '@/components/ui/tooltip';

import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ErrorBoundary } from '@/components/ui/error-boundary';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { DndContext, closestCenter } from '@dnd-kit/core';
import { useDragPresentation, useSortableSensors } from '@/components/ui/drag-presentation';
import type { DragEndEvent } from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy } from '@dnd-kit/sortable';
import { Database as DatabaseIcon, UserRound } from 'lucide-react';
import { toast } from 'sonner';
import { ME_ID, findMeView, meLabel } from '@/lib/me-label';
import { MeViewHint, markFreshMeView, notDoneConditions } from '@/components/views/me-view';
import { VIEW_ICON } from '@/components/views/view-tab';
import { BoardView } from '@/components/views/board-view';
import { DashboardView } from '@/components/views/dashboard-view';
import { CalendarView } from '@/components/views/calendar-view';
import { editableCalendarDateFields } from '@/components/views/calendar-date-fields';
import { GalleryView } from '@/components/views/gallery-view';
import { ListView } from '@/components/views/list-view';
import { canGroupBoardBy } from '@/components/views/groupable-fields';
import { FeedView } from '@/components/views/feed-view';
import { TimelineView } from '@/components/views/timeline-view';
import { FormView } from '@/components/views/form-view';
import { TableView } from '@/components/table-view/table-view';
import { ListSurface } from '@/components/entity/split-screen-host';
import { EntityIconChip, IconColorPicker } from '@/components/ui/icon-picker';
import { ViewToolbar } from '@/components/views/view-toolbar';
import { DatabasePageSkeleton } from '@/components/views/database-page-skeleton';
import { SummaryWidgetStrip } from '@/components/views/summary-widget-strip';
import { viewSupportsSummaryWidgets } from '@/components/views/summary-widget-support';
import { ViewTab } from '@/components/views/view-tab';
import { ViewSwitcher } from '@/components/views/view-switcher';
import { reorderPinned, stripViews, useViewPins } from '@/components/views/pinned-tabs';
import { useViewMenuActions, useViewMoves } from '@/components/views/view-menu-items';
import { ShareViewDialog } from '@/components/views/share-view-dialog';
import { defaultTableHiddenFieldIds } from './default-table-columns';
import {
  EMPTY_CONFIG,
  queryBodyFromConfig,
  useClearPersonalFilter,
  useViewMutations,
  useViewState,
} from '@/components/views/use-view-state';
import type { ViewConfig, ViewSummary } from '@/components/views/use-view-state';
import { setViewSearch, useViewSearch } from '@/components/views/view-search';
import { EmptyDatabase, databaseNoun } from '@/components/views/empty-database';
import { EmptyViewNotice, useEmptyViewCause } from '@/components/views/empty-view-notice';
import { useDatabase, useMembers, useRecordMutations, useReorderFields, useUpdateDatabase } from '@/components/table-view/use-table-data';
import { DescriptionDialogContent } from '@/components/description-dialog';
import type { Field } from '@/components/table-view/use-table-data';
import { atLeast } from '@/lib/access';
import { fieldReorderMoves } from '@/lib/reorder';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { cn } from '@/lib/utils';
import { databaseColor } from '@/lib/entity-color';
import { newRecordHref } from '@/components/entity/new-record';
import { useReportOpened } from '@/lib/use-report-opened';

function DatabasePageInner() {
  const confirm = useConfirm();
  const { ws, db } = useParams<{ ws: string; db: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const database = useDatabase(ws, db);
  const readOnly = !atLeast(database.data?.my_access, 'editor');
  const schemaEditable = atLeast(database.data?.my_access, 'creator');
  const updateDatabase = useUpdateDatabase(ws, db);

  const viewId = searchParams.get('view');
  // #497 — the ontology diagram's edge deep-link: `?field={id}` opens that
  // field's Edit dialog on load (table-view.tsx / HeaderCell), rather than
  // just landing on the database. Cleared from the URL once consumed so a
  // refresh or re-visit doesn't keep reopening it.
  const openFieldId = searchParams.get('field');
  const { views, activeView, config, patch, personalFilter } = useViewState(ws, db, database.data, viewId, readOnly);
  // Home's "Recently used" (ticket #1551): the database, and the view when one was picked on purpose (the default view is not a choice).
  useReportOpened(ws, 'database', database.data?.id);
  useReportOpened(ws, 'view', viewId ? activeView?.id : null);
  const viewMutations = useViewMutations(ws, db);
  // #966 — THIS viewer's pinned tabs (per-viewer state, ADR-0019), not the database's view order.
  const pins = useViewPins(ws, db);
  const strip = useMemo(() => stripViews(views, pins.pinned, activeView?.id), [views, pins.pinned, activeView?.id]);
  const [newViewOpen, setNewViewOpen] = useState(false);
  // #964 — the ONE view menu: the actions every door runs the same way, and where a view can be moved.
  const viewActions = useViewMenuActions(ws, db);
  const movesFor = useViewMoves(ws, db, database.data?.spaceId);
  const members = useMembers(ws, !readOnly);
  const memberList = useMemo(
    () => (members.data ?? []).map((m) => ({ id: m.user.id, name: m.user.name, image: m.user.image })),
    [members.data],
  );

  const search = useViewSearch(db);
  const queryBody = useMemo(() => queryBodyFromConfig(config, personalFilter, search), [config, personalFilter, search]);
  // #965 — WHY a record-grid view is empty: filters, the personal filter, or Find, never "add your first".
  const emptyCause = useEmptyViewCause(ws, db, config, personalFilter);
  const { createRecord } = useRecordMutations(ws, db, activeView?.id);
  const lastLookedAt = useViewSeen(ws, db, activeView?.id); // #1205: opening a view marks it seen; the edge compares against the time BEFORE
  const clearPersonal = useClearPersonalFilter(ws, db);

  const viewSensors = useSortableSensors();
  // #527 — the view being published/managed, or null when the dialog is closed.
  const [sharingViewId, setSharingViewId] = useState<string | null>(null);
  const [describing, setDescribing] = useState(false);
  const sharingView = views.find((v) => v.id === sharingViewId);
  const canShare = (type: string) => type === 'table' || type === 'board' || type === 'dashboard';
  // #964 — the sidebar door's "Share…" lands here with `?share=1`: open the dialog for the view in
  // the URL, once, then drop the flag so a refresh or a back-navigation does not reopen it.
  const wantsShare = searchParams.get('share');
  useEffect(() => {
    if (!wantsShare || !activeView) return;
    if (canShare(activeView.type) && !activeView.ownerUserId) setSharingViewId(activeView.id);
    router.replace(`/w/${ws}/d/${db}?view=${activeView.id}`);
  }, [wantsShare, activeView?.id]);
  // #962 — a view is a PLACE: switching tabs, and landing on a view you just made or duplicated, pushes a history
  // entry, so Back steps through the views you visited. (The `?share`/`?field` clean-ups above and the delete below
  // stay `replace` — they rewrite where you already are, or leave something that no longer exists.)
  // A split panel open beside the view stays open across the switch (`?open` is carried over).
  const goToView = (id: string) => {
    const next = new URLSearchParams({ view: id });
    for (const open of searchParams.getAll(OPEN_PARAM)) next.append(OPEN_PARAM, open);
    router.push(`/w/${ws}/d/${db}?${next.toString()}`);
  };
  // The delete confirmation is one function: the tab's ⋯ and the toolbar's ⋯ both run it.
  const confirmDeleteView = async (view: { id: string; name: string }) => {
    if (
      !(await confirm({
        title: `Delete view "${view.name}"?`,
        message: 'The view is removed. Records are not affected.',
        confirmLabel: 'Delete',
        danger: true,
      }))
    )
      return;
    viewMutations.deleteView.mutate(view.id);
    router.replace(`/w/${ws}/d/${db}`);
  };

  // Drag-to-reorder the canonical field order from the "Hide fields" panel (#338)
  // — the same field.position the table columns use, so both surfaces agree.
  const reorderFields = useReorderFields(ws, db);
  const onReorderFields = (activeId: string, overId: string) => {
    const moves = fieldReorderMoves(database.data?.fields ?? [], activeId, overId);
    if (moves.length) reorderFields.mutate(moves);
  };
  // #966 — dragging a tab reorders YOUR pinned tabs (a per-viewer list). The database's own view order is the
  // sidebar's drag, untouched here, and the transient unpinned-active tab cannot be dragged.
  function onViewDragEnd(e: DragEndEvent) {
    if (!e.over || e.active.id === e.over.id) return;
    const next = reorderPinned(
      pins.pinned,
      strip.filter((t) => t.pinned).map((t) => t.view.id),
      String(e.active.id),
      String(e.over.id),
    );
    if (next) pins.reorder(next);
  }
  // #985 — a view tab is announced by its NAME ("Picked up Board, position 2 of 4"), never its uuid.
  const viewDrag = useDragPresentation(
    (id) => views.find((v) => v.id === id)?.name,
    { onDragEnd: onViewDragEnd },
    // "position N of M" counts the tabs that can be dragged: the pinned ones in the strip.
    strip.filter((t) => t.pinned).map((t) => t.view.id),
  );

  // #1291 — a database that is not there for this person (404 or 403, the same page, so a guest cannot tell the two apart) gets the 404;
  // a failed load gets a Retry; only a load that is still in flight gets the skeleton. It used to wait on an error forever.
  const dbState = entityState(database);
  const blocked = entityGateView(dbState, () => void database.refetch());
  if (blocked) return blocked;
  if (dbState.kind === 'loading') return <DatabasePageSkeleton ws={ws} db={db} />;

  return (
    <div className="@container flex h-full flex-col">
      {/* View tabs */}
      {/* #994 — the prototype's `.tophd`: title, tabs and switcher share ONE bottom-aligned row (padding 10px 16px 0, a
          hairline under it), so an active tab sits on the line and reads as joined to the page. */}
      <div className="flex items-end gap-2.5 border-b border-border-default px-4 pt-2.5">
        <h1 className="flex shrink-0 items-center gap-2 pb-2.5 text-title font-bold tracking-[-0.02em] text-ink">
          {readOnly ? (
            database.data?.icon && (
              <EntityIconChip
                icon={database.data.icon}
                color={databaseColor(database.data.color, database.data.id)}
                size={15}
                fallback={null}
                className="h-6 w-6"
              />
            )
          ) : (
            <DropdownMenu>
              <Tooltip label="Change icon">
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Change icon & color"
                  className="rounded-[6px] hover:bg-hover"
                >
                  <EntityIconChip
                    icon={database.data?.icon}
                    color={databaseColor(database.data?.color, database.data?.id)}
                    size={15}
                    fallback={<DatabaseIcon className="h-3.5 w-3.5" />}
                    className="h-6 w-6"
                  />
                </button>
              </DropdownMenuTrigger>
              </Tooltip>
              <DropdownMenuContent align="start" className="w-auto p-2">
                <IconColorPicker
                  icon={database.data?.icon ?? null}
                  color={database.data?.color ?? null}
                  onChange={(patch) => updateDatabase.mutate(patch)}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {databaseDisplayName(database.data)}
        </h1>
        {/* Tabs scroll horizontally instead of clipping under the flex parent
            (MN-230b); min-w-0 lets this flex item shrink below content size so
            overflow-x-auto actually kicks in rather than pushing the row wide. */}
        <div className="flex min-w-0 flex-1 items-end gap-0.5 overflow-x-auto">
          <DndContext sensors={viewSensors} collisionDetection={closestCenter} {...viewDrag.contextProps}>
            <SortableContext
              items={strip.filter((t) => t.pinned).map((t) => t.view.id)}
              strategy={horizontalListSortingStrategy}
            >
              {strip.map(({ view, pinned }) => (
                <ViewTab
                  key={view.id}
                  view={view}
                  isActive={view.id === activeView?.id}
                  pinned={pinned}
                  onSetPinned={(wanted) => pins.setPinned(view.id, wanted)}
                  canManage={!readOnly}
                  canDelete={!readOnly && views.length > 1}
                  mutations={viewMutations}
                  onNavigate={() => goToView(view.id)}
                  onDuplicated={goToView}
                  // #751 — #555 shipped board/dashboard support in the public
                  // payload (board grouping, dashboard tiles) and #709 shipped
                  // rendering both on the public page itself; this gate was
                  // never widened to match; a "Share…" action never existed
                  // to reach either, so the API's own publish-time validation
                  // (cross-database tiles, hidden-field references) was
                  // unreachable from the UI at all.
                  onShare={canShare(view.type) ? () => setSharingViewId(view.id) : undefined}
                  onCopyLink={viewActions ? () => void viewActions.copyLink(view.id) : undefined}
                  moves={movesFor(view.id)}
                  onDelete={() => void confirmDeleteView(view)}
                />
              ))}
            </SortableContext>
          </DndContext>
        </div>
        {database.data && (
          <div className="shrink-0 pb-[9px]">
            <ViewSwitcher
              ws={ws}
              db={db}
              databaseName={database.data.name}
              views={views}
              activeId={activeView?.id}
              pinnedIds={pins.pinned}
              canCreate={!readOnly}
              onNavigate={goToView}
              onSetPinned={pins.setPinned}
              onNewView={() => setNewViewOpen(true)}
              // Ticket #1527 — the shared order needs edit rights (the API says the same); the pinned order is the person's own.
              canReorder={!readOnly}
              onReorderShared={(moves) => viewMutations.reorderViews.mutate(moves)}
              onReorderPinned={(visibleIds, activeId, overId) => {
                const next = reorderPinned(pins.pinned, visibleIds, activeId, overId);
                if (next) pins.reorder(next);
              }}
            />
          </div>
        )}
        {!readOnly && database.data && (
          <NewViewDialog
            open={newViewOpen}
            onOpenChange={setNewViewOpen}
            fields={database.data.fields}
            existingNames={views.map((v) => v.name)}
            views={views}
            onOpenExisting={(v) => {
              goToView(v.id);
              toast(`Opened “${v.name}” — it’s already here`);
            }}
            onCreate={(name, type, configPatch, opts) =>
              viewMutations.createView.mutate(
                { name, type, config: { ...EMPTY_CONFIG, ...configPatch } },
                {
                  onSuccess: (v) => {
                    goToView(v.id);
                    // #928 — "Assigned to me" is pinned to the tab strip and explains itself once, here.
                    if (opts?.assignedToMe) {
                      pins.setPinned(v.id, true);
                      markFreshMeView(v.id);
                    }
                  },
                },
              )
            }
          />
        )}
      </div>
      <MeViewHint ws={ws} viewId={activeView?.id} />
      {sharingView && database.data && (
        <ShareViewDialog
          open
          onOpenChange={(o) => !o && setSharingViewId(null)}
          view={sharingView}
          fields={database.data.fields}
          mutations={viewMutations}
          existingNames={views.map((v) => v.name)}
          onCopyReady={(id) => {
            router.replace(`/w/${ws}/d/${db}?view=${id}`);
            setSharingViewId(id);
          }}
        />
      )}

      {/*
        #400 — the purpose line, rendered ONLY when there is one.

        Deliberately conditional rather than a reserved row. The header above is a
        dense 44px tab bar, and a permanent line beneath it would cost every user
        vertical space on every database forever to serve the ones that have been
        described. Absent means absent (#305: unconfigured is not invalid) — no
        placeholder, no empty line that reads as a rendering bug.
      */}
      {database.data?.description &&
        (schemaEditable ? (
          /*
            #731 — the banner is the obvious place to fix a wrong description and
            was the one place you could not. The capability existed; only the
            sidebar's ⋯ menu could reach it, which is not where anyone looks when
            they are staring at the sentence itself.

            GATED ON `schemaEditable`, NOT `readOnly`. The PATCH behind this
            requires `creator` on the database; `readOnly` tests for `editor`,
            a rung lower. Using it here would offer click-to-edit to someone the
            API then refuses — which is the very defect this ticket is about, in
            a new place (see also #725: a control shown where it does nothing).

            The sidebar menu item stays exactly as it is: when a database has NO
            description there is no banner to click, so the menu remains the only
            way to ADD one.
          */
          <Dialog open={describing} onOpenChange={setDescribing}>
            <DialogTrigger asChild>
              <button
                type="button"
                title="Edit description"
                className="shrink-0 cursor-pointer border-b border-border-default px-3 py-1.5 text-left text-label text-muted hover:bg-hover hover:text-ink"
              >
                {database.data.description}
              </button>
            </DialogTrigger>
            {describing && (
              <DescriptionDialogContent
                name={database.data.name}
                noun="database"
                initial={database.data.description}
                onSave={(description) => {
                  updateDatabase.mutate({ description });
                  setDescribing(false);
                }}
              />
            )}
          </Dialog>
        ) : (
          /* Without `creator` this is exactly what it was: a read-only line.
             No hover, no cursor, nothing implying an edit that would be refused. */
          <p className="shrink-0 border-b border-border-default px-3 py-1.5 text-label text-muted">
            {database.data.description}
          </p>
        ))}

      {/*
        #424 — the toolbar is the highest-risk widget on this route: it renders
        user-authored config (a saved filter whose field was deleted, an
        operator that no longer applies), and #423 was exactly that. Wrapping it
        HERE rather than inside view-toolbar.tsx keeps the boundary with the
        parent that decides the layout, and means a broken filter panel costs
        the toolbar — not the grid underneath it.
      */}
      <ErrorBoundary label="The view toolbar" onReset={() => patch({ filters: undefined })}>
      <ViewToolbar
        fields={database.data?.fields ?? []}
        config={config}
        members={memberList}
        viewType={activeView?.type}
        onPatch={patch}
        ws={ws}
        db={db}
        databaseId={database.data?.id}
        viewId={activeView?.id}
        personalFilter={personalFilter}
        onReorderFields={schemaEditable ? onReorderFields : undefined}
        readOnly={readOnly}
        view={
          activeView
            ? {
                name: activeView.name,
                isDefault: Boolean(activeView.isDefault),
                personal: Boolean(activeView.ownerUserId),
                pinned: pins.isPinned(activeView.id),
              }
            : undefined
        }
        viewMenu={
          activeView
            ? {
                canManage: !readOnly,
                canDelete: !readOnly && views.length > 1,
                onDuplicate: () =>
                  viewMutations.duplicateView.mutate(activeView.id, {
                    onSuccess: (v) => goToView(v.id),
                  }),
                onSetDefault: () => viewMutations.setDefaultView.mutate(activeView.id),
                onSetPinned: (wanted) => pins.setPinned(activeView.id, wanted),
                onCopyLink: viewActions ? () => void viewActions.copyLink(activeView.id) : undefined,
                onShare: canShare(activeView.type) ? () => setSharingViewId(activeView.id) : undefined,
                onCopyToPersonal: () => viewMutations.copyViewToPersonal.mutate(activeView.id),
                moves: movesFor(activeView.id),
                onDelete: () => void confirmDeleteView(activeView),
              }
            : undefined
        }
        onRenameView={activeView ? (name) => viewMutations.renameView.mutate({ id: activeView.id, name }) : undefined}
      />
      </ErrorBoundary>

      {/*
        #228 — the strip's own boundary, same reasoning as the toolbar's just
        above: it renders user-authored config (a widget naming a field that's
        since been deleted, though cleanViewConfig already prunes that on
        read) and sits in the parent that owns layout, so a broken widget
        costs the strip, never the grid underneath it.

        Only for the record-grid view types — table/board/gallery/list are
        "a view with rows a widget could summarise"; calendar/timeline/feed
        have their own window/date framing a stray count would misrepresent,
        form has no rows to summarise, and dashboard already has this exact
        capability as its own tiles/widgets.
      */}
      {viewSupportsSummaryWidgets(activeView?.type) && (
        <ErrorBoundary label="The summary widgets" onReset={() => patch({ summary_widgets: [] })}>
          <SummaryWidgetStrip
            ws={ws}
            db={db}
            fields={database.data?.fields ?? []}
            config={config}
            activeFilter={queryBody.filter}
            readOnly={readOnly}
            onPatch={patch}
          />
        </ErrorBoundary>
      )}

      <AgencyEdgeContext.Provider value={lastLookedAt}>
      <div className="min-h-0 flex-1">
        {/* Ticket #1291 — an EMPTY database is one screen in every record view (table, board and calendar drew only a bare header row). */}
        {emptyCause.cause === 'empty' && activeView && RECORD_VIEW_TYPES.includes(activeView.type) ? (
          <EmptyDatabase
            noun={databaseNoun(database.data?.name)}
            description={database.data?.description}
            onAdd={
              readOnly
                ? undefined
                : () =>
                    createRecord.mutate(
                      {},
                      { onSuccess: (created) => router.push(newRecordHref(ws, db, created.id)) },
                    )
            }
          />
        ) : emptyCause.cause && emptyCause.cause !== 'empty' && activeView && ['table', 'board', 'gallery', 'list', 'feed'].includes(activeView.type) ? (
          <EmptyViewNotice
            cause={emptyCause.cause}
            total={emptyCause.total}
            search={emptyCause.search}
            hasViewFilter={emptyCause.hasViewFilter}
            onClearFilters={() => patch({ filters: undefined })}
            onClearPersonal={() => clearPersonal.mutate(activeView.id)}
            onClearSearch={() => setViewSearch(db, '')}
          />
        ) : activeView?.type === 'board' ? (
          <BoardView
            ws={ws}
            db={db}
            viewId={activeView.id}
            config={config}
            readOnly={readOnly}
            personalFilter={personalFilter}
            onPatch={patch}
          />
        ) : activeView?.type === 'calendar' ? (
          <CalendarView ws={ws} db={db} viewId={activeView.id} config={config} readOnly={readOnly} onPatch={patch} personalFilter={personalFilter} />
        ) : activeView?.type === 'gallery' ? (
          <GalleryView ws={ws} db={db} viewId={activeView.id} config={config} readOnly={readOnly} personalFilter={personalFilter} />
        ) : activeView?.type === 'list' ? (
          <ListView ws={ws} db={db} viewId={activeView.id} config={config} readOnly={readOnly} personalFilter={personalFilter} onPatch={patch} />
        ) : activeView?.type === 'feed' ? (
          <FeedView ws={ws} db={db} viewId={activeView.id} config={config} readOnly={readOnly} personalFilter={personalFilter} />
        ) : activeView?.type === 'timeline' ? (
          <TimelineView ws={ws} db={db} config={config} readOnly={readOnly} onPatch={patch} personalFilter={personalFilter} />
        ) : activeView?.type === 'form' ? (
          <FormView ws={ws} db={db} config={config} readOnly={readOnly} onPatch={patch} viewId={activeView?.id} />
        ) : activeView?.type === 'dashboard' ? (
          <DashboardView ws={ws} db={db} config={config} readOnly={readOnly} onPatch={patch} personalFilter={personalFilter} />
        ) : (
          <TableView
            ws={ws}
            db={db}
            viewId={activeView?.id}
            personalLens={Boolean(activeView?.ownerUserId)}
            readOnly={readOnly}
            schemaEditable={schemaEditable}
            queryBody={queryBody}
            hiddenFieldIds={config.hidden_field_ids}
            columnWidths={config.column_widths}
            config={config}
            onPatch={patch}
            autoOpenFieldId={openFieldId}
            onAutoOpenFieldConsumed={() => {
              const next = new URLSearchParams(searchParams);
              next.delete('field');
              const qs = next.toString();
              router.replace(`/w/${ws}/d/${db}${qs ? `?${qs}` : ''}`);
            }}
            onColumnResize={(fieldId, width) =>
              // Round at the source: a drag yields fractional px, which the saved
              // config rejects — and auto-save would then retry it forever (#78).
              patch({
                column_widths: {
                  ...config.column_widths,
                  [fieldId]: Math.min(1200, Math.max(40, Math.round(width))),
                },
              })
            }
          />
        )}
      </div>
      </AgencyEdgeContext.Provider>
    </div>
  );
}

type ViewKind = 'table' | 'board' | 'calendar' | 'gallery' | 'list' | 'feed' | 'timeline' | 'form' | 'dashboard';

const VIEW_KIND_LABEL: Record<ViewKind, string> = {
  table: 'Table',
  board: 'Board',
  calendar: 'Calendar',
  gallery: 'Gallery',
  list: 'List',
  feed: 'Feed',
  timeline: 'Timeline',
  form: 'Form',
  dashboard: 'Dashboard',
};
/**
 * #660 — "why do I need to name the view I am creating? Give it a dumb name
 * and id, that's enough" (Ievgen, live). Picking a Type is now the WHOLE
 * action: the view is created immediately with an auto-generated, collision-
 * avoided name (Table, Table 2, …) and sensible defaults for whatever a type
 * needs (board/list group-by, calendar/timeline date field) — the exact same
 * fallbacks this dialog already computed before, just applied without an
 * extra click. Naming and every one of those defaults stays adjustable
 * afterward through the view's own existing mechanisms (rename — the same
 * one #277's bug is in — and its own toolbar's Group By / date-field
 * pickers), never a second naming/config system.
 */
function NewViewDialog({
  open,
  onOpenChange,
  fields,
  existingNames,
  views,
  onOpenExisting,
  onCreate,
}: {
  /** #928 — to find a view that is already "<person field> is me", which the tile opens instead of copying. */
  views: ViewSummary[];
  onOpenExisting: (view: ViewSummary) => void;
  /** #966 — opened from the view switcher's foot ("+ New view"); it has no trigger of its own. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fields: Field[];
  existingNames: string[];
  onCreate: (
    name: string,
    type: ViewKind,
    configPatch?: Partial<ViewConfig>,
    opts?: { assignedToMe?: boolean },
  ) => void;
}) {
  // #928 — the person field "Assigned to me" is about: the first real `user` field, in field order. A relation to
  // the Members database does not qualify (ADR-0017: `me` resolves only on user-typed fields).
  const meField = fields.find((f) => f.type === 'user');
  const dateFields = fields.filter((f) => f.type === 'date' || f.type === 'created_at' || f.type === 'updated_at');
  // #272: both group-by pickers now read the SHARED rule (./groupable-fields), which
  // mirrors the API's `boardGroupError`. This List list used to be
  // `f.type === 'select'` inline, which silently hid the workflow/State field from
  // "Group by" on a List even though list-view renders workflow groups fine — the
  // same drift #267 already fixed once elsewhere.
  // MN-079: a board column per value needs a single-valued field — select, a single
  // user, or the single side of a one-to-many relation. The API enforces the same rule.
  const boardGroupFields = fields.filter(canGroupBoardBy);
  // #181: a Board defaults to grouping by the database's workflow field when it
  // has one.
  const workflowField = fields.find((f) => f.type === 'workflow');
  const boardDefaultGroupId = workflowField?.id || boardGroupFields[0]?.id;

  // Mirrors packs.service.ts's uniqueDuplicateName (database duplication) — same
  // "base, base 2, base 3…" shape, scoped here to this database's own view names.
  function uniqueViewName(base: string): string {
    const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; ; i++) {
      const candidate = `${base} ${i}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  /** #928 — one click: a SHARED board (a table when nothing can group it), filtered to "<field> is me" and not done,
   *  with the Me condition PINNED so its chip is the lasting explanation (#965: chips appear only when pinned). One per
   *  field: a database that already has such a view opens it instead of growing "Assigned to me 2". */
  function createMeView(field: Field) {
    const existing = findMeView(views, field.apiName);
    if (existing) {
      onOpenExisting(existing);
      onOpenChange(false);
      return;
    }
    const kind: ViewKind = boardDefaultGroupId ? 'board' : 'table';
    const patch: Partial<ViewConfig> = {
      filters: {
        and: [{ field: field.apiName, op: 'has', value: [ME_ID], pinned: true }, ...notDoneConditions(fields)],
      },
    };
    if (kind === 'board') patch.group_by_field_id = boardDefaultGroupId;
    else patch.hidden_field_ids = defaultTableHiddenFieldIds(fields);
    onCreate(uniqueViewName(meLabel(field.displayName)), kind, patch, { assignedToMe: true });
    onOpenChange(false);
  }

  function createView(kind: ViewKind) {
    const patch: Partial<ViewConfig> = {};
    if (kind === 'table') patch.hidden_field_ids = defaultTableHiddenFieldIds(fields);
    if (kind === 'board') patch.group_by_field_id = boardDefaultGroupId;
    // #808 — a calendar defaults to a WRITABLE date: defaulting to created_at (the
    // first date-capable field on most databases) built a view that could not move
    // a card, which is the dead view this ticket is about.
    if (kind === 'calendar') patch.date_field_id = editableCalendarDateFields(fields)[0]?.id;
    if (kind === 'timeline') patch.start_date_field_id = dateFields[0]?.id;
    onCreate(uniqueViewName(VIEW_KIND_LABEL[kind]), kind, patch);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="New view">
        {/* #928 — first, full width, above the type grid (prototype `.nvme`). With no person field it is disabled and
            says why, in the same words every other refused tile uses. */}
        <button
          type="button"
          disabled={!meField}
          title={meField ? undefined : 'Needs a person field'}
          onClick={() => meField && createMeView(meField)}
          className={cn(
            'mb-2 flex w-full items-center gap-2.5 rounded-[var(--radius-control)] border border-border-default bg-card px-3 py-2.5 text-left text-ink hover:bg-hover',
            !meField && 'cursor-not-allowed text-muted hover:bg-card',
          )}
        >
          <UserRound className="h-4 w-4 shrink-0" />
          <span className="flex flex-col gap-px">
            <b className={cn('text-body font-semibold leading-[normal]!', !meField && 'text-muted')}>
              {meField ? meLabel(meField.displayName) : 'Assigned to me'}
            </b>
            <i className="text-label not-italic leading-[normal]! text-muted">
              {meField ? 'Each teammate sees their own' : 'Needs a person field'}
            </i>
          </span>
        </button>
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              { kind: 'table', label: 'Table', Icon: VIEW_ICON.table },
              { kind: 'board', label: 'Board', Icon: VIEW_ICON.board, need: boardGroupFields.length === 0 ? 'Needs a select, user, or one-to-many relation field' : null },
              { kind: 'calendar', label: 'Calendar', Icon: VIEW_ICON.calendar, need: editableCalendarDateFields(fields).length === 0 ? 'Needs an editable date field' : null },
              { kind: 'gallery', label: 'Gallery', Icon: VIEW_ICON.gallery },
              { kind: 'list', label: 'List', Icon: VIEW_ICON.list },
              { kind: 'feed', label: 'Feed', Icon: VIEW_ICON.feed },
              { kind: 'timeline', label: 'Timeline', Icon: VIEW_ICON.timeline, need: dateFields.length === 0 ? 'Needs a date field' : null },
              { kind: 'form', label: 'Form', Icon: VIEW_ICON.form },
              { kind: 'dashboard', label: 'Dashboard', Icon: VIEW_ICON.dashboard },
            ] as Array<{ kind: ViewKind; label: string; Icon: (typeof VIEW_ICON)[ViewKind]; need?: string | null }>
          ).map(({ kind, label, Icon, need }) => (
            <button
              key={kind}
              type="button"
              disabled={Boolean(need)}
              title={need ?? undefined}
              onClick={() => createView(kind)}
              className={cn(
                'flex h-16 flex-col items-center justify-center gap-1 rounded-[var(--radius-control)] border text-body border-border-default text-muted hover:border-primary-text hover:bg-hover hover:text-ink',
                need && 'cursor-not-allowed opacity-50 hover:border-border-default hover:bg-transparent hover:text-muted',
              )}
            >
              <Icon className="h-4 w-4" />
              <span>{label}</span>
              {need && <span className="text-micro text-faint">{need}</span>}
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * #199 — the database page is a LIST surface: clicking a row in any of its views
 * (table, list, board, gallery, feed) opens that record in the split panel beside
 * the view instead of replacing it, so you keep your place in the queue. The split
 * model is the same one the record page uses — `ListSurface` is `SplitHost` with
 * the view as the primary pane rather than a record.
 *
 * The rail label reads from the database name here rather than inside the view so
 * the docked spine says "Issues", not "Database".
 */
function DatabasePageSurface() {
  const { ws, db } = useParams<{ ws: string; db: string }>();
  const database = useDatabase(ws, db);
  return (
    <ListSurface label={databaseDisplayName(database.data) || 'Database'}>
      <DatabasePageInner />
    </ListSurface>
  );
}

/** The views that draw rows or dated cards of the database's records: an empty database shows the empty state in all of them. */
const RECORD_VIEW_TYPES: readonly string[] = ['table', 'board', 'calendar', 'gallery', 'list', 'feed'];

export default function DatabasePage() {
  return (
    <Suspense>
      <DatabasePageSurface />
    </Suspense>
  );
}
