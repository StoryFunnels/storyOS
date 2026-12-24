'use client';
import { AgencyEdgeContext, agencyEdgeFor } from '@/lib/agency-edge';
import { isAlwaysOnField } from '../views/always-on-fields';
import { Tooltip } from '@/components/ui/tooltip';

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import Link from 'next/link';
import { Check, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { DndContext, closestCenter } from '@dnd-kit/core';
import type { DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, horizontalListSortingStrategy } from '@dnd-kit/sortable';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { aiFieldState, aiStateSpeaks } from '@/lib/ai-field-state';
import { useShortcut, useWithShortcut } from '@/lib/shortcuts';
import { Dialog, DialogTrigger } from '@/components/ui/dialog';
import { CellDisplay, CellEditor, EmptyFieldAffordance, OpenRecordButton, PressButton, cellToText, fieldValue } from './cells';
import { AddFieldDialog } from './add-field-dialog';
import { BatchBar } from './batch-bar';
import { SelectionReadout } from './selection-readout';
import { summarizeSelection } from './selection-summary';
import { EditFieldDialog } from './edit-field-dialog';
import { HeaderCell } from './header-cell';
import { useRowTotal } from './use-row-total';
import { PASTE_WRONG_TARGET, coercePaste, resolvePasteSource } from './paste';
import { computeRangeBounds, hasCrossedDragThreshold, parseCellDataset, type Cursor } from './range-select';
import { RelationEditor } from './relation-cell';
import {
  useDatabase,
  useMembers,
  useRecordMutations,
  useRecordsInfinite,
} from './use-table-data';
import type { Field, RecordRow } from './use-table-data';
import {
  flattenHierarchy,
  useHierarchyChildCounts,
  useHierarchyChildren,
  useHierarchyExpansion,
  type HierarchyRow,
} from './use-hierarchy';
import type { ViewConfig } from '../views/use-view-state';
import { andFilterNodes } from '../views/filter-config';
import { databaseNoun, recordHref, recordSegment } from '@/lib/records';
import { useOpenRecord } from '@/components/entity/split-panel-context';
import { withSystemFields } from '../views/system-fields';
import { atLeast } from '@/lib/access';
import { gutterShowsPosition } from './number-column';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '@/lib/use-media-query';
import { clampWidth, columnWidthPhoneKey, gutterWidth, idFreezesOnPhone, isStickyColumn, numberSlot, phoneIdWidth, phoneNameWidth, readPhoneWidths, stickyLeftFor } from './phone-table';
import { DragPreview, useDragPresentation } from '@/components/ui/drag-presentation';
import { ViewQueryError } from '../views/query-error';
import { useSortableSensors } from '@/components/ui/drag-presentation';

const DEFAULT_WIDTH = 180;
/** #1018 — wide enough for "#", the 12px freeze mark and ⋯ side by side (56 clipped them); still a number gutter. */
const ID_COLUMN_WIDTH = 76;
const TITLE_WIDTH = 260;
// #296: how far the pointer has to move before a mousedown-on-a-cell turns into
// a range-select drag rather than an ordinary click — same distance columnSensors'
// PointerSensor below already uses for drag-to-reorder-columns.
const DRAG_THRESHOLD = 6;

// #739 — the view-relative row index renders in the gutter; the permanent
// record number ("ID") is its own column now, computed separately (see
// `numberEntry` below) and never passed through the STORED-field filter this
// set applies to, so it's unaffected by `HIDDEN_TYPES` excluding type `id`.
/**
 * STORED field-row types the table never renders as a column. Applies only to
 * `database.data.fields` (real rows) — the raw internal UUID (a genuine
 * stored `id`-type row) and `created_by` are excluded here because they
 * render nowhere useful, not because the compiler-level `id` TYPE itself is
 * forbidden: the synthetic "ID" column (`numberEntry`, api_name `number`)
 * also carries `type: 'id'` per its registry entry and is added to `fields`
 * separately, downstream of this filter.
 *
 * #408 — exported so the relationship with `NON_TOGGLABLE` can be ASSERTED
 * rather than assumed. The two lists encode halves of one rule ("what renders"
 * and "what may be turned off"), and the ticket's real complaint is that the
 * rule lives in two places plus a hand-added exception for `number`. A test now
 * pins the invariant that matters: anything the table RENDERS must be
 * TOGGLABLE, or it is a column nobody can turn off.
 */
export const HIDDEN_TYPES = new Set(['id', 'created_by']);
// checkbox toggles on click; rich_text edits on the record page; lookup is computed.
// Types with no inline editor. `rollup` was missing, which had two consequences:
// an empty rollup cell offered a fake "Add <field>" affordance, and double-clicking
// one opened an editor on a value the server computes and will never accept.
// created_by/updated_by are system columns for the same reason. #739 — `id`
// joins them: the only field that ever reaches this code with type `id` is
// the synthetic "ID" column (HIDDEN_TYPES keeps the raw UUID stored row out
// of `fields` entirely), and it's exactly as read-only as created_at.
const NO_EDITOR = new Set([
  'checkbox', 'rich_text', 'lookup', 'rollup', 'button', 'formula',
  'created_at', 'updated_at', 'created_by', 'updated_by', 'id',
]);

/** #187: empty for the ghost-affordance check — null/blank, or an empty
 * multi-value (multi_select / user / relation) array. */
const isEmptyCellValue = (v: unknown): boolean =>
  v == null || v === '' || (Array.isArray(v) && v.length === 0);

// #296: resolves "which cell is the pointer over right now" from raw client
// coordinates during a drag — a mousemove event has no React target for the
// cell you're currently hovering, unlike a click, so we read it back off the
// DOM via the data-row/data-col attributes each cell renders below. The
// string→number parsing itself lives in parseCellDataset (range-select.ts)
// so it's unit-testable without a DOM.
function cellFromPoint(x: number, y: number): Cursor | null {
  const target = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>(
    '[data-row][data-col]',
  );
  return parseCellDataset(target?.dataset);
}

export function TableView({
  ws,
  db,
  viewId,
  personalLens = false,
  readOnly,
  schemaEditable = !readOnly,
  queryBody,
  hiddenFieldIds,
  columnWidths,
  onColumnResize,
  config,
  onPatch,
  autoOpenFieldId,
  onAutoOpenFieldConsumed,
}: {
  ws: string;
  db: string;
  /** #233 — hierarchy expansion state is persisted per-VIEW (sessionStorage),
   * not per-database; optional so every other call site (there is only one
   * today) needn't change. */
  viewId?: string;
  /** #1275 — this is a personal view: a delete through it lands for everyone, and the Undo toast says so. */
  personalLens?: boolean;
  readOnly: boolean;
  schemaEditable?: boolean;
  queryBody?: Record<string, unknown>;
  hiddenFieldIds?: string[];
  columnWidths?: Record<string, number>;
  onColumnResize?: (fieldId: string, width: number) => void;
  /** View config + patch, so column headers can filter/sort by their field (MN-225). */
  config?: ViewConfig;
  onPatch?: (updates: Partial<ViewConfig>) => void;
  /** #497 — the ontology diagram's edge deep-link (`?field={id}` on the
   *  database route): opens this field's Edit dialog on load, independent of
   *  whichever HeaderCell instance it renders as (and even if the current
   *  view has it hidden — the point is reaching the relation's config, not
   *  reproducing the view's own visibility rule). */
  autoOpenFieldId?: string | null;
  onAutoOpenFieldConsumed?: () => void;
}) {
  // #396 — platform-correct: ⌘ on a Mac, Ctrl elsewhere.
  const newRecordTitle = useWithShortcut('New record', 'new-record');
  const database = useDatabase(ws, db);
  // #149 — the operator's word for a row ("task"), not "record".
  const noun = databaseNoun(database.data?.name);
  // #739 T8 — density control, three steps on the 4px grid. Undefined = 32,
  // the pre-#739 hardcoded height.
  const rowHeight = config?.row_height ?? 32;

  // #233 — hierarchy mode. `hierarchyField` is the "Parent" side field this
  // view nests by, resolved from config; undefined is the overwhelming
  // default (flat table), and every branch below collapses to today's exact
  // behaviour in that case.
  const hierarchyField = useMemo(() => {
    if (!config?.hierarchy_field_id) return undefined;
    return (database.data?.fields ?? []).find((f) => f.id === config.hierarchy_field_id);
  }, [config?.hierarchy_field_id, database.data]);

  // The TOP-LEVEL query becomes "rows with no parent" when nesting is on —
  // composed on top of the shared queryBody the same way calendar-view.tsx
  // already composes its own date-window filter, never by touching
  // queryBodyFromConfig (shared by every other view type/widget).
  const rootQueryBody = useMemo(() => {
    // #835 — a search is FLAT: restricting to roots would hide a matching child
    // whose parent does not match, i.e. a confident wrong "no results".
    if (!hierarchyField || queryBody?.['q']) return queryBody;
    const filter = andFilterNodes(queryBody?.['filter'], { field: hierarchyField.apiName, op: 'is_empty' });
    return { ...(queryBody ?? {}), ...(filter ? { filter } : {}) };
  }, [queryBody, hierarchyField]);

  const records = useRecordsInfinite(ws, db, rootQueryBody);
  const { updateRecord, createRecord, deleteRecord } = useRecordMutations(ws, db, viewId);
  // #659 — the persistent "how many rows does this view hold" answer the row
  // index alone can't give without scrolling to the end. Same filter as the
  // grid's own query (root-only when nested), so it always matches what's on
  // screen at the top level.

  // #739 — the permanent record number as an ORDINARY column, "ID" in the UI,
  // `number` in code (T6). Computed via the SAME shared registry helper
  // view-toolbar.tsx's Fields picker already uses for this — one source, not
  // a second copy that could disagree about when the synthetic entry applies.
  // `undefined` when the database happens to have a REAL field literally
  // named `number` (rare): that real row already flows through the ordinary
  // ` fields ` list below with no special-casing at all (registry semantics,
  // real always wins).
  const numberEntry = useMemo(() => {
    const liveFields = database.data?.fields ?? [];
    if (liveFields.some((f) => f.apiName === 'number')) return undefined;
    return withSystemFields(liveFields).find((f) => f.apiName === 'number');
  }, [database.data]);
  // #739 AC3 — the system date columns (Created, Last edited), offered from
  // Fields off by default (view-toolbar.tsx's matching systemDateEntries).
  // Rendered here the same way numberEntry is: only when the database has no
  // REAL stored field of that type, and only once actually made visible.
  const systemDateEntries = useMemo(() => {
    const liveFields = database.data?.fields ?? [];
    return withSystemFields(liveFields).filter(
      (f) =>
        (f.type === 'created_at' || f.type === 'updated_at') &&
        !liveFields.some((real) => real.apiName === f.apiName),
    );
  }, [database.data]);

  const fields = useMemo(() => {
    // HIDDEN_TYPES only ever applies to STORED rows (the raw UUID, created_by)
    // — numberEntry is synthetic and never passes through it, so its own
    // type `id` can't collide with the raw UUID's exclusion.
    //
    // #739 T3 — rich_text is excluded from RENDERING here too, not just from
    // the Fields picker's offer list (view-toolbar.tsx): a rich_text field
    // that simply hasn't been hidden yet (hidden_field_ids doesn't name it)
    // would otherwise still render as a column despite never being offered
    // as one — "absent from the list" only holds if it can never appear.
    const ordinary = (database.data?.fields ?? []).filter(
      (f) =>
        !HIDDEN_TYPES.has(f.type) &&
        f.type !== 'rich_text' &&
        // #1281 — the title is always on; a stale hidden id (hidden from its own header before this) is ignored.
        (isAlwaysOnField(f) || !(hiddenFieldIds ?? []).includes(f.id)),
    );
    const numberVisible = numberEntry && !(hiddenFieldIds ?? []).includes(numberEntry.id);
    const visibleDateEntries = systemDateEntries.filter((f) => !(hiddenFieldIds ?? []).includes(f.id));
    return [...(numberVisible ? [numberEntry] : []), ...ordinary, ...visibleDateEntries];
  }, [database.data, hiddenFieldIds, numberEntry, systemDateEntries]);
  // #497 — looked up against the database's FULL field list, not the current
  // view's filtered `fields` above: the deep link's whole point is reaching a
  // relation's config regardless of whether this view happens to hide it.
  const autoOpenField = autoOpenFieldId
    ? (database.data?.fields ?? []).find((f) => f.id === autoOpenFieldId)
    : undefined;
  // Nothing to show (field deleted, or the id belongs elsewhere) — still clear
  // the stale param rather than leaving a dead `?field=` in the URL forever.
  useEffect(() => {
    if (autoOpenFieldId && database.data && !autoOpenField) onAutoOpenFieldConsumed?.();
  }, [autoOpenFieldId, database.data, autoOpenField, onAutoOpenFieldConsumed]);

  const hasUserField = fields.some((f) => f.type === 'user');
  const members = useMembers(ws, hasUserField && !readOnly);
  const memberList = useMemo(
    () => (members.data ?? []).map((m) => ({ id: m.user.id, name: m.user.name, image: m.user.image })),
    [members.data],
  );
  const memberNames = useMemo(() => new Map(memberList.map((m) => [m.id, m.name])), [memberList]);
  const memberImages = useMemo(() => new Map(memberList.map((m) => [m.id, m.image])), [memberList]);
  // MN-294: cellToText (copy-to-clipboard) has no member data of its own — it's a
  // pure {field,value} function — so resolve a user id to the same display name
  // CellDisplay already shows on screen, via the same memberNames map.
  const resolveMemberName = useCallback((id: string) => memberNames.get(id) ?? id, [memberNames]);

  const rootRows = useMemo(
    () => (records.data?.pages ?? []).flatMap((page) => page.data),
    [records.data],
  );

  // #233 — expand/collapse state (session-persisted per view), the currently
  // loaded children of every expanded row (any depth), and the flattened
  // parent-then-children list this drives everything below from. Every hook
  // here is called unconditionally (rules of hooks); each one is a documented
  // no-op when `hierarchyField` is undefined — `expandedIds`/`countIds` are
  // empty arrays, so `useHierarchyChildren`/`useHierarchyChildCounts` fire no
  // queries, and `flattenHierarchy` isn't even called.
  const { expanded, toggle: toggleExpanded, expandAll, collapseAll } = useHierarchyExpansion(
    hierarchyField ? viewId : undefined,
  );
  const expandedIds = useMemo(() => (hierarchyField ? [...expanded] : []), [hierarchyField, expanded]);
  // #233 — the view's OWN filter, not `rootQueryBody`'s: that one has the
  // root-scoping `is_empty` condition ANDed in, which would AND against the
  // `has [parentId]` condition below and always evaluate to zero (a row
  // can't simultaneously have no parent and have this exact parent). Every
  // row at every depth still respects the view's real filter/sort — only the
  // is_empty clause is root-specific and must not leak into child queries.
  const childrenByParent = useHierarchyChildren(
    ws,
    db,
    hierarchyField,
    expandedIds,
    queryBody?.['filter'],
    (queryBody?.['sorts'] as unknown[]) ?? [],
  );

  const hierarchyRows: HierarchyRow[] = useMemo(
    () =>
      hierarchyField
        ? flattenHierarchy(rootRows, childrenByParent, expanded)
        : rootRows.map((row) => ({
            row,
            depth: 0,
            isExpanded: false,
            childrenLoading: false,
            hasMoreChildren: false,
          })),
    [hierarchyField, rootRows, childrenByParent, expanded],
  );

  // The rest of this component (virtualizer, selection, cursor, copy/paste,
  // keyboard nav) is written entirely against a flat `RecordRow[]` and row
  // INDEX — that contract predates #233 and stays exactly as it was. Nesting
  // lives entirely upstream of this line: `rows[i]` is simply "the i-th
  // visible row, parents and currently-expanded children interleaved",
  // structurally indistinguishable from the pre-#233 flat list to every line
  // below. `hierarchyRows[i]` (same length, same order) carries the depth/
  // expansion info those lines don't need.
  const rows = useMemo(() => hierarchyRows.map((h) => h.row), [hierarchyRows]);

  // Child-count checks (for the expand caret) run against every row CURRENTLY
  // in `rows` — bounded by however many top-level pages have been fetched
  // plus whatever's been expanded so far, never the whole database. Skipped
  // entirely outside hierarchy mode.
  const hierarchyCountIds = useMemo(() => (hierarchyField ? rows.map((r) => r.id) : []), [hierarchyField, rows]);
  // #233 — same reasoning as childrenByParent above: the view's own filter,
  // never rootQueryBody's (its is_empty root-scoping would AND against
  // `has [id]` and always read zero children for every row).
  const childCounts = useHierarchyChildCounts(ws, db, hierarchyField, hierarchyCountIds, queryBody?.['filter']);

  const [widths, setWidths] = useState<Record<string, number>>({});
  // Phone: below md a width set with a finger is this device's own (localStorage), never the view's shared config, so it cannot
  // change what the desktop shows, and the desktop's widths are only the starting point on a phone.
  const isPhone = useMediaQuery('(max-width: 767px)');
  const phoneKey = columnWidthPhoneKey(viewId ?? db);
  const [phoneWidths, setPhoneWidths] = useState<Record<string, number>>({});
  const [viewportW, setViewportW] = useState(390);
  useEffect(() => {
    setPhoneWidths(readPhoneWidths(window.localStorage.getItem(phoneKey)));
  }, [phoneKey]);
  useEffect(() => {
    const on = () => setViewportW(window.innerWidth);
    on();
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  const [cursor, setCursor] = useState<Cursor | null>(null);
  // MN-285: the far corner of a shift-click/shift-arrow cell range, anchored at
  // `cursor`. Null means "just the one cell" — the pre-existing behavior.
  const [rangeEnd, setRangeEnd] = useState<Cursor | null>(null);
  const [editing, setEditing] = useState(false);
  const [addingField, setAddingField] = useState<null | { type?: string; relationId?: string }>(null);

  // First column frozen by default; per-user, per-database preference (MN-083).
  const pinKey = `storyos:pin-first:${db}`;
  const [pinned, setPinned] = useState(true);
  useEffect(() => {
    if (typeof window !== 'undefined') setPinned(window.localStorage.getItem(pinKey) !== '0');
  }, [pinKey]);
  const togglePinned = () => {
    setPinned((p) => {
      const next = !p;
      if (typeof window !== 'undefined') window.localStorage.setItem(pinKey, next ? '1' : '0');
      return next;
    });
  };

  // Drag-to-reorder columns → writes field.position (MN-083).
  const qc = useQueryClient();
  const columnSensors = useSortableSensors();
  const reorderColumns = useMutation({
    mutationFn: async (moves: Array<{ fieldId: string; position: number }>) => {
      for (const m of moves) {
        const { error } = await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}/fields/{field}', {
          params: { path: { ws, db, field: m.fieldId } },
          body: { position: m.position },
        });
        if (error) throw error;
      }
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['database', ws, db] }),
  });
  function onColumnDragEnd(event: DragEndEvent) {
    if (!event.over || event.active.id === event.over.id) return;
    // The frozen leading columns (id, title) stay put; reorder happens among the rest.
    const rest = fields.slice(frozenCount);
    const from = rest.findIndex((f) => f.id === event.active.id);
    const to = rest.findIndex((f) => f.id === event.over!.id);
    if (from < 0 || to < 0) return;
    const next = [...fields.slice(0, frozenCount), ...arrayMove(rest, from, to)];
    const moves = next
      .map((f, i) => ({ f, i }))
      .filter(({ f }) => !f.isSystem)
      .map(({ f, i }) => ({ fieldId: f.id, position: i }));
    if (moves.length) reorderColumns.mutate(moves);
  }
  const gridRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  // #199 — the ONE decision about whether a row opens beside the table or replaces
  // it. Shared with My Work, the other views and the relation links inside a record.
  const openRecord = useOpenRecord('swap');

  // MN-050: multi-select + batch edit
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchorRef = useRef<number | null>(null);
  const toggleSelect = useCallback(
    (rowIndex: number, shift: boolean) => {
      setSelected((prev) => {
        const next = new Set(prev);
        // #233 — `rows` is already "every visible row, parents and expanded
        // children interleaved" (see its own definition above), so a
        // shift-range here naturally spans into/across a nested group the
        // same way it always spanned a flat list — no special-casing needed.
        if (shift && anchorRef.current !== null) {
          const [lo, hi] = [Math.min(anchorRef.current, rowIndex), Math.max(anchorRef.current, rowIndex)];
          for (let i = lo; i <= hi; i++) {
            const id = rows[i]?.id;
            if (id) next.add(id);
          }
        } else {
          const id = rows[rowIndex]?.id;
          if (!id) return next;
          if (next.has(id)) next.delete(id);
          else next.add(id);
          anchorRef.current = rowIndex;
        }
        return next;
      });
    },
    [rows],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const agencySince = useContext(AgencyEdgeContext); // #1205: when this view was last looked at, before this visit
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 20,
  });
  // #1230 — TanStack Virtual caches each row's size the first time it is
  // asked, and never re-asks when `estimateSize` changes. Without this, the
  // row boxes take the new height (:1297) but `item.start` keeps the old
  // pitch, leaving gaps (28) or overlaps (40) until a reload.
  useEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);

  // Infinite scroll: fetch the next page as the tail approaches.
  const virtualItems = virtualizer.getVirtualItems();
  useEffect(() => {
    const last = virtualItems[virtualItems.length - 1];
    if (!last) return;
    if (last.index >= rows.length - 30 && records.hasNextPage && !records.isFetchingNextPage) {
      void records.fetchNextPage();
    }
  }, [virtualItems, rows.length, records]);

  // The view's TOTAL row count (not the rows loaded so far), so the number slot does not jump when page 2 loads.
  const totalRows = useRowTotal(ws, db, queryBody, rows.length);
  const idShown = !gutterShowsPosition(fields);
  const gutterW = gutterWidth({ isPhone, total: totalRows, idShown });
  const slotW = numberSlot(totalRows, idShown);
  // Phone: the ID stays frozen only while Name keeps about 140px after it; otherwise it scrolls with the rest (the saved pinning is untouched).
  const idFrozen = !isPhone || idFreezesOnPhone({ viewportWidth: viewportW, gutterW, idW: phoneIdWidth(totalRows) });
  const defaultWidthOf = (field: Field) =>
    field.type === 'id' ? ID_COLUMN_WIDTH : field.type === 'title' ? TITLE_WIDTH : DEFAULT_WIDTH;
  const widthOf = useCallback(
    (field: Field) => {
      if (isPhone) {
        // A phone has its own widths. Missing = the phone default, never the desktop's width. A width the person set wins over the cap.
        const set = phoneWidths[field.id];
        if (set !== undefined) return set;
        if (field.type === 'id') return phoneIdWidth(totalRows);
        if (field.type === 'title' && pinned) return phoneNameWidth({ viewportWidth: viewportW, gutterW, idW: idFrozen ? phoneIdWidth(totalRows) : 0 });
        return defaultWidthOf(field);
      }
      return widths[field.id] ?? columnWidths?.[field.id] ?? defaultWidthOf(field);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [widths, columnWidths, phoneWidths, isPhone, pinned, viewportW, gutterW, totalRows, idFrozen],
  );
  /** One resize path for every header: a phone keeps its width to itself, everything else saves to the view. */
  const resizeColumn = (fieldId: string, w: number) => {
    if (isPhone) {
      setPhoneWidths((prev) => {
        const next = { ...prev, [fieldId]: clampWidth(w) };
        window.localStorage.setItem(phoneKey, JSON.stringify(next));
        return next;
      });
      return;
    }
    setWidths((prev) => ({ ...prev, [fieldId]: w }));
    onColumnResize?.(fieldId, w);
  };
  const resetColumn = (field: Field) => {
    if (isPhone) {
      setPhoneWidths((prev) => {
        const next = { ...prev };
        delete next[field.id];
        window.localStorage.setItem(phoneKey, JSON.stringify(next));
        return next;
      });
      return;
    }
    resizeColumn(field.id, defaultWidthOf(field));
  };
  /** "Fit to content": the widest of the header and the loaded rows' text, measured, plus the cell's padding. */
  const fitColumn = (field: Field): number => {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return widthOf(field);
    ctx.font = '14px ui-sans-serif, system-ui, sans-serif';
    let max = ctx.measureText(field.displayName).width + 56;
    for (const r of rows.slice(0, 200)) max = Math.max(max, ctx.measureText(cellToText(field, valueOf(r, field), resolveMemberName)).width + 24);
    return clampWidth(Math.min(max, 480));
  };

  const valueOf = (row: RecordRow, field: Field): unknown =>
    fieldValue(row, field);

  // Leading non-reorderable columns stay frozen when pinned: the public id (MN-087)
  // then the title. Everything after is draggable. If the id column is hidden, only
  // the title freezes.
  const frozenCount = useMemo(() => {
    let n = 0;
    for (const f of fields) {
      if (f.type === 'id' || f.type === 'title') n++;
      else break;
    }
    return n;
  }, [fields]);
  // Cumulative left offset (after the 56px gutter) for each frozen column.
  const isSticky = useCallback(
    (colIndex: number) => isStickyColumn({ pinned, colIndex, frozenCount }) && !(fields[colIndex]?.type === 'id' && !idFrozen),
    [pinned, frozenCount, fields, idFrozen],
  );
  // Only columns that stick take room before this one: an unfrozen ID scrolls away under the sticky Name.
  const frozenLeft = useCallback(
    (colIndex: number) =>
      stickyLeftFor({ gutterW, offset: fields.slice(0, colIndex).reduce((sum, f, i) => sum + (isSticky(i) ? widthOf(f) : 0), 0) }),
    [fields, widthOf, gutterW, isSticky],
  );

  // #251 Column virtualization — only render non-frozen columns visible in the
  // horizontal scroll window. Frozen columns (id + title) always render.
  const nonFrozenFields = useMemo(
    () => fields.slice(frozenCount),
    [fields, frozenCount],
  );
  const frozenTotalWidth = useMemo(
    () => gutterW + fields.slice(0, frozenCount).reduce((sum, f) => sum + widthOf(f), 0),
    [fields, frozenCount, widthOf, gutterW],
  );
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: nonFrozenFields.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => widthOf(nonFrozenFields[i]!),
    paddingStart: frozenTotalWidth,
    overscan: 3,
  });

  /*
   * #409/#412/#415 — the shared drag presentation for column reordering.
   *
   * The header used to stay in the flow with a pointer-following transform, so
   * two labels painted on the same pixels mid-drag — the header literally read
   * "Stagunt". `columnLabel` is also what fixes #415 here: columns are keyed by
   * field uuid, so dnd-kit's stock announcements read out hex.
   */
  const columnLabel = (id: string) => fields.find((f) => f.id === id)?.displayName;
  const columnDrag = useDragPresentation(
    columnLabel,
    { onDragEnd: onColumnDragEnd },
    fields.slice(frozenCount).map((f) => f.id),
  );

  /*
   * #410 — the body must preview the SAME order the header previews.
   *
   * Only the header cells sit inside the `SortableContext`, so dnd-kit gave them
   * a preview transform while the virtualized rows below kept rendering straight
   * from `fields`. Mid-drag the grid therefore stated, in plain sight, that
   * Amount = "New" and Stage = "1,200" — with one record it looks like a glitch;
   * with a screenful it looks like the data moved.
   *
   * Recomputed on `over` CHANGE, not per pointermove: `over` only flips when the
   * pointer crosses a column boundary, so this is a handful of renders per drag
   * rather than one per mouse event (AC4's concern).
   *
   * The frozen leading columns are excluded, exactly as `onColumnDragEnd` does —
   * they never move, and including them would let a drop preview a position the
   * commit cannot produce.
   */
  const previewFields = useMemo(() => {
    const { activeId, overId } = columnDrag;
    if (!activeId || !overId || activeId === overId) return fields;
    const head = fields.slice(0, frozenCount);
    const rest = fields.slice(frozenCount);
    const from = rest.findIndex((f) => f.id === activeId);
    const to = rest.findIndex((f) => f.id === overId);
    if (from < 0 || to < 0) return fields;
    return [...head, ...arrayMove(rest, from, to)];
  }, [fields, frozenCount, columnDrag]);


  function commitEdit(row: RecordRow, field: Field, value: unknown) {
    setEditing(false);
    const current = valueOf(row, field) ?? null;
    if (JSON.stringify(current) === JSON.stringify(value)) return;
    updateRecord.mutate({ rec: row.id, values: { [field.apiName]: value } });
    scrollRef.current?.focus();
  }

  // The rectangular cell range spanning `cursor` (the anchor) to `rangeEnd` (the
  // far corner), normalized to top-left/bottom-right. Null when there's no active
  // range — i.e. every existing single-cell code path is unaffected (MN-285).
  // #296: `rangeEnd` may have been set by shift+click, shift+arrow, or a mouse
  // drag — computeRangeBounds (range-select.ts) doesn't know or care which.
  const rangeBounds = useMemo(() => computeRangeBounds(cursor, rangeEnd), [cursor, rangeEnd]);

  // #296: mousedown-on-a-cell + drag + release range selection — the mouse
  // counterpart to MN-285's shift+click/shift+arrow, feeding the exact same
  // cursor/rangeEnd state (not a parallel selection mechanism). A mousedown
  // only remembers where it started; nothing changes yet, so an ordinary
  // click (no movement past DRAG_THRESHOLD) still runs the click handler
  // below completely untouched — including #293's relation-chip link-through
  // and the title text's link (renderTitleLink), both of which stop propagation
  // on their own click today. Only once the pointer has moved past the
  // threshold do we treat it as a real drag: anchor the range at the
  // mousedown cell (like a fresh, non-shift click would) and grow the far
  // corner from there as the pointer moves.
  const dragAnchorRef = useRef<{ row: number; col: number; x: number; y: number } | null>(null);
  const draggingRef = useRef(false);
  // Swallows the single click that follows a real drag's mouseup, so
  // whatever the pointer happens to land on (a cell, a relation chip, the
  // title text's link, a row button, …) doesn't also fire its own click on
  // top of the range we just finished dragging out.
  const suppressClickRef = useRef(false);
  const [dragSelecting, setDragSelecting] = useState(false);

  const handleDragMove = useCallback((e: MouseEvent) => {
    const anchor = dragAnchorRef.current;
    if (!anchor) return;
    if (!draggingRef.current) {
      if (!hasCrossedDragThreshold(anchor, e.clientX, e.clientY, DRAG_THRESHOLD)) return;
      draggingRef.current = true;
      setDragSelecting(true);
      setEditing(false);
      setCursor({ row: anchor.row, col: anchor.col });
    }
    const cell = cellFromPoint(e.clientX, e.clientY);
    if (cell) setRangeEnd((prev) => (prev && prev.row === cell.row && prev.col === cell.col ? prev : cell));
  }, []);

  const handleDragUp = useCallback(() => {
    window.removeEventListener('mousemove', handleDragMove);
    window.removeEventListener('mouseup', handleDragUp);
    if (draggingRef.current) {
      suppressClickRef.current = true;
      scrollRef.current?.focus();
    }
    draggingRef.current = false;
    dragAnchorRef.current = null;
    setDragSelecting(false);
  }, [handleDragMove]);

  // Belt-and-suspenders: if the component unmounts mid-drag (e.g. navigating
  // away while the mouse is still down), don't leak the window listeners.
  useEffect(() => {
    return () => {
      window.removeEventListener('mousemove', handleDragMove);
      window.removeEventListener('mouseup', handleDragUp);
    };
  }, [handleDragMove, handleDragUp]);

  // Copy/paste a cell value between cells (MN-15). Keeps the raw copied value +
  // source field so same-type paste is exact; falls back to the clipboard text.
  const copiedRef = useRef<{ field: Field; value: unknown } | null>(null);
  // MN-285: a rectangular multi-cell copy — a grid of the same {field,value}
  // shape, kept separate from `copiedRef` so the original single-cell path
  // above (and its exact error messaging) is untouched when there's no range.
  const copiedRangeRef = useRef<Array<Array<{ field: Field; value: unknown }>> | null>(null);
  const READONLY_TYPES = ['id', 'created_at', 'updated_at', 'created_by', 'lookup', 'rollup', 'formula'];

  function copyCell() {
    if (!cursor) return;
    const row = rows[cursor.row];
    const field = fields[cursor.col];
    if (!row || !field) return;
    const value = valueOf(row, field) ?? null;
    copiedRef.current = { field, value };
    void navigator.clipboard?.writeText(cellToText(field, value, resolveMemberName)).catch(() => {});
    toast.success('Copied');
  }

  async function pasteCell() {
    if (!cursor || readOnly) return;
    const row = rows[cursor.row];
    const target = fields[cursor.col];
    if (!row || !target) return;
    if (READONLY_TYPES.includes(target.type)) {
      toast.error(`${target.displayName} is read-only`);
      return;
    }
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      /* clipboard read blocked — fall back to the in-app copied value */
    }
    const value = coercePaste(target, text, copiedRef.current);
    if (value === PASTE_WRONG_TARGET) {
      toast.error(
        target.type === 'relation'
          ? 'Paste into a relation only from a relation pointing at the same database'
          : `Can't paste into a ${target.displayName}`,
      );
      return;
    }
    if (value === undefined) {
      toast.error(`Can't paste into a ${target.type} field`);
      return;
    }
    commitEdit(row, target, value);
  }

  // #580 — the throwaway readout: a pure function of the selected rectangle, recomputed client-side
  // as it changes and gone the moment the range is. One cell is a cursor, not a selection.
  const selectionSummary = useMemo(() => {
    if (!rangeBounds) return null;
    const { r0, r1, c0, c1 } = rangeBounds;
    if (r0 === r1 && c0 === c1) return null;
    const cells: Array<{ field: Field; value: unknown }> = [];
    for (let r = r0; r <= r1; r++) {
      const row = rows[r];
      if (!row) continue;
      for (let c = c0; c <= c1; c++) {
        const field = fields[c];
        if (field) cells.push({ field, value: fieldValue(row, field) });
      }
    }
    return summarizeSelection(cells);
  }, [rangeBounds, rows, fields]);

  // MN-285: copy every cell in the selected range as a TSV block (system
  // clipboard) + the raw {field,value} grid (in-app, for exact same-type paste).
  function copyRange() {
    if (!cursor || !rangeBounds) return;
    const { r0, r1, c0, c1 } = rangeBounds;
    const grid: Array<Array<{ field: Field; value: unknown }>> = [];
    const textRows: string[] = [];
    for (let r = r0; r <= r1; r++) {
      const row = rows[r];
      const gridRow: Array<{ field: Field; value: unknown }> = [];
      const textCols: string[] = [];
      for (let c = c0; c <= c1; c++) {
        const field = fields[c];
        if (!row || !field) continue;
        const value = valueOf(row, field) ?? null;
        gridRow.push({ field, value });
        textCols.push(cellToText(field, value, resolveMemberName));
      }
      grid.push(gridRow);
      textRows.push(textCols.join('\t'));
    }
    copiedRangeRef.current = grid;
    void navigator.clipboard?.writeText(textRows.join('\n')).catch(() => {});
    const count = grid.reduce((n, gr) => n + gr.length, 0);
    toast.success(`Copied ${count} cell${count === 1 ? '' : 's'}`);
  }

  // MN-285: fill a destination range (explicit, or — pasting a multi-cell copy
  // onto a single cursor cell — anchored at the cursor and sized to the copied
  // block) by tiling the copied grid / pasted clipboard text with wraparound,
  // the same "repeat the pattern" rule spreadsheets use for fill-paste. Cells
  // the target field can't accept are skipped rather than blocking the batch —
  // the single-cell path above is what still surfaces a precise per-field error.
  async function pasteRange() {
    if (!cursor || readOnly) return;
    // MN-292: see resolvePasteSource — folds a lone single-cell copy in as a
    // 1x1 grid so a range fill-down keeps full field fidelity instead of
    // silently dropping to lossy clipboard text.
    const inSession = resolvePasteSource(copiedRangeRef.current, copiedRef.current);
    let clipboardGrid: string[][] | null = null;
    if (!inSession) {
      let text = '';
      try {
        text = await navigator.clipboard.readText();
      } catch {
        /* clipboard read blocked — nothing to tile from */
      }
      if (text) clipboardGrid = text.replace(/\r/g, '').split('\n').map((line) => line.split('\t'));
    }
    const srcRows = inSession?.length ?? clipboardGrid?.length ?? 1;
    const srcCols = inSession?.[0]?.length ?? clipboardGrid?.[0]?.length ?? 1;
    const r0 = rangeBounds?.r0 ?? cursor.row;
    const c0 = rangeBounds?.c0 ?? cursor.col;
    const r1 = rangeBounds?.r1 ?? Math.min(rows.length - 1, cursor.row + srcRows - 1);
    const c1 = rangeBounds?.c1 ?? Math.min(fields.length - 1, cursor.col + srcCols - 1);

    let applied = 0;
    for (let r = r0; r <= r1; r++) {
      const row = rows[r];
      if (!row) continue;
      for (let c = c0; c <= c1; c++) {
        const target = fields[c];
        if (!target || READONLY_TYPES.includes(target.type)) continue;
        const sr = (r - r0) % srcRows;
        const sc = (c - c0) % srcCols;
        const copiedCell = inSession?.[sr]?.[sc] ?? null;
        const text = clipboardGrid ? clipboardGrid[sr]?.[sc] ?? '' : '';
        const value = coercePaste(target, text, copiedCell);
        if (value === PASTE_WRONG_TARGET || value === undefined) continue;
        const current = valueOf(row, target) ?? null;
        if (JSON.stringify(current) === JSON.stringify(value)) continue;
        updateRecord.mutate({ rec: row.id, values: { [target.apiName]: value } });
        applied++;
      }
    }
    if (applied > 0) toast.success(`Pasted ${applied} cell${applied === 1 ? '' : 's'}`);
    else toast.error('Nothing to paste there');
    scrollRef.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (editing || rows.length === 0) return;
    // #200 data-loss guard: React portals bubble keydown through the React tree,
    // so a field-edit/formula dialog's Cmd+A (or Cmd+C/V, arrows, etc.) would
    // otherwise hit the grid and select/mutate every row behind the modal. Ignore
    // any key event originating in a dialog, menu, listbox, or editable control.
    const target = e.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]')) {
      return;
    }
    const max: Cursor = { row: rows.length - 1, col: fields.length - 1 };
    // MN-285: plain arrow moves the single-cell cursor and drops any active range
    // (matching a plain click); shift+arrow instead grows the range's far corner,
    // anchored at the existing cursor.
    const move = (dr: number, dc: number, extend: boolean) => {
      e.preventDefault();
      if (extend && cursor) {
        setRangeEnd((prev) => {
          const anchor = prev ?? cursor;
          const next = {
            row: Math.min(max.row, Math.max(0, anchor.row + dr)),
            col: Math.min(max.col, Math.max(0, anchor.col + dc)),
          };
          virtualizer.scrollToIndex(next.row);
          if (next.col >= frozenCount) columnVirtualizer.scrollToIndex(next.col - frozenCount);
          return next;
        });
        return;
      }
      setRangeEnd(null);
      setCursor((prev) => {
        const base = prev ?? { row: 0, col: 0 };
        const next = {
          row: Math.min(max.row, Math.max(0, base.row + dr)),
          col: Math.min(max.col, Math.max(0, base.col + dc)),
        };
        virtualizer.scrollToIndex(next.row);
        if (next.col >= frozenCount) columnVirtualizer.scrollToIndex(next.col - frozenCount);
        return next;
      });
    };
    // A multi-cell in-app copy that hasn't been consumed by a range paste yet —
    // lets a single-cell Cmd+V still fill-paste a previously copied block,
    // anchored at the cursor (see pasteRange's destination-sizing fallback).
    const hasRangeCopy = (copiedRangeRef.current?.length ?? 0) > 1 || (copiedRangeRef.current?.[0]?.length ?? 0) > 1;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && cursor) {
      e.preventDefault();
      if (rangeBounds) copyRange();
      else copyCell();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v' && cursor && !readOnly) {
      e.preventDefault();
      if (rangeBounds || hasRangeCopy) void pasteRange();
      else void pasteCell();
    } else if (e.key === 'ArrowDown') move(1, 0, e.shiftKey);
    else if (e.key === 'ArrowUp') move(-1, 0, e.shiftKey);
    else if (e.key === 'ArrowRight') move(0, 1, e.shiftKey);
    else if (e.key === 'Tab') move(0, 1, false);
    else if (e.key === 'ArrowLeft') move(0, -1, e.shiftKey);
    else if (e.key === 'Escape' && (selected.size > 0 || rangeEnd)) {
      // #834 — claim it: a selection is a layer above the open record, so the record's
      // own Esc must not also fire on the same keystroke.
      e.preventDefault();
      setSelected(new Set());
      setRangeEnd(null);
    } else if (e.key.toLowerCase() === 'x' && cursor && !readOnly) {
      e.preventDefault();
      toggleSelect(cursor.row, e.shiftKey);
    } else if (e.key.toLowerCase() === 'e' && cursor) {
      const row = rows[cursor.row];
      // #199 — the keyboard's "open" goes through the same entry point the title
      // link uses, so `e` and a click cannot disagree about whether a record opens
      // in the split panel. A keyboard event carries no mouse button, so it is
      // always an unmodified primary "click" as far as `useOpenRecord` is concerned.
      if (row)
        openRecord(
          { db, rec: recordSegment(row), title: row.title, number: row.number },
          { button: 0, preventDefault: () => {} },
          () => router.push(recordHref(ws, db, row)),
        );
    } else if (e.key.toLowerCase() === 'a' && (e.metaKey || e.ctrlKey) && !readOnly) {
      e.preventDefault();
      setSelected(new Set(rows.map((r) => r.id)));
    } else if (e.key === 'Enter' && cursor && !readOnly) {
      e.preventDefault();
      setRangeEnd(null);
      const field = fields[cursor.col]!;
      if (field.type === 'checkbox') {
        const row = rows[cursor.row]!;
        commitEdit(row, field, !(valueOf(row, field) === true));
      } else if (!NO_EDITOR.has(field.type)) {
        setEditing(true);
      }
    }
  }

  useShortcut('n', () => {
    if (readOnly) return;
    // #739 — col 0 used to always be the title (the only frozen-by-default
    // column). With "ID" now also frozen-leading and read-only, hardcoding 0
    // would land the cursor on a column that refuses to enter edit mode
    // (`id` is in NO_EDITOR) instead of the record's new name. Find title
    // explicitly rather than re-deriving frozenCount's own leading-column rule.
    const nameCol = fields.findIndex((f) => f.type === 'title');
    createRecord.mutate(
      {},
      {
        onSuccess: () => {
          setCursor({ row: rows.length, col: nameCol >= 0 ? nameCol : 0 });
          setEditing(true);
          requestAnimationFrame(() => virtualizer.scrollToIndex(rows.length));
        },
      },
    );
  });

  if (database.isLoading) return <p className="p-6 text-sm text-muted">Loading…</p>;

  const totalWidth =
    fields.reduce((sum, f) => sum + widthOf(f), 0) + gutterW + (schemaEditable ? 110 : 0);

  // #251 Column virtualization: which non-frozen columns to render this frame.
  // During a column drag, dnd-kit needs every item mounted, so skip windowing.
  const virtualCols = columnVirtualizer.getVirtualItems();
  const isDraggingCol = !!columnDrag.activeId;
  const firstVCol = virtualCols[0];
  const lastVCol = virtualCols[virtualCols.length - 1];
  const colLeftSpacer =
    isDraggingCol || !firstVCol ? 0 : firstVCol.start - frozenTotalWidth;
  const colRightSpacer =
    isDraggingCol || !lastVCol
      ? 0
      : columnVirtualizer.getTotalSize() - (lastVCol.start + lastVCol.size);

  /**
   * #1020 — the title TEXT is the way into a record, as a click on a card or row already is
   * in every other view (board, gallery, list, feed, timeline). It replaced a hover
   * "Open" chip at the cell's right edge that was hard to find and hard to hit.
   *
   * Only the text is the link, so the rest of the cell keeps the grid's model:
   * a click on the empty part selects the cell, double-click or Enter renames, and
   * a single click never starts a rename (2474278b). Shift-click is left to the
   * cell so it still extends a range; a drag that starts on the text is still a
   * range select (the grid's onClickCapture swallows the click that ends it).
   * #199 — opens beside the table in the split panel on desktop; the `href`
   * still carries cmd/middle-click to a new tab, and below `md` the default
   * navigation runs unchanged.
   */
  function renderTitleLink(field: Field, rowIdx: number, colIndex: number, row: RecordRow) {
    const value = valueOf(row, field);
    return (
      <Link
        href={recordHref(ws, db, row)}
        draggable={false}
        onClick={(e) => {
          if (e.shiftKey) {
            e.preventDefault();
            return;
          }
          e.stopPropagation();
          setRangeEnd(null);
          setCursor({ row: rowIdx, col: colIndex });
          openRecord({ db, rec: recordSegment(row), title: row.title, number: row.number }, e);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        className="min-w-0 max-w-full truncate rounded-sm underline-offset-2 hover:underline"
      >
        {isEmptyCellValue(value) ? (
          <span className="text-body font-medium text-faint">Untitled</span>
        ) : (
          <CellDisplay field={field} value={value} memberNames={memberNames} memberImages={memberImages} ws={ws} />
        )}
      </Link>
    );
  }

  // #251 — cell renderer extracted so frozen and non-frozen columns share
  // one render path (field-surfaces.md: never duplicate render logic).
  function renderBodyCell(
    field: Field,
    colIndex: number,
    rowIdx: number,
    row: RecordRow,
    hierarchyInfo?: HierarchyRow,
  ) {
    const isCursor = cursor?.row === rowIdx && cursor?.col === colIndex;
    const isCellEditing = isCursor && editing;
    const inRange =
      rangeBounds !== null &&
      rowIdx >= rangeBounds.r0 &&
      rowIdx <= rangeBounds.r1 &&
      colIndex >= rangeBounds.c0 &&
      colIndex <= rangeBounds.c1;
    return (
      <div
        key={field.id}
        data-row={rowIdx}
        data-col={colIndex}
        style={{
          width: widthOf(field),
          ...(isSticky(colIndex)
            ? { left: frozenLeft(colIndex) }
            : {}),
        }}
        className={cn(
          'group/cell relative flex shrink-0 items-center overflow-visible border-r border-border-default px-2',
          // On touch the open button is always showing over the cell's right edge: keep the title's text out from under it,
          // so a long name ends in an ellipsis instead of being cut mid-letter.
          field.type === 'title' && '[@media(hover:none)]:pr-9',
          isCursor && 'z-20 ring-2 ring-inset ring-[var(--focus-ring-color)]',
          isSticky(colIndex)
            ? cn(
                'sticky z-10',
                colIndex === frozenCount - 1 &&
                  'shadow-[var(--shadow-edge-right)]',
                /*
                 * #735 — a frozen cell's background must stay OPAQUE in
                 * every state, including range selection, which none of the
                 * ticket's three named states (base/hover/selected) covers
                 * but which breaks the same way: the real bug was TWO
                 * classes both setting background-color on one element —
                 * this branch's opaque bg-card/bg-active, and the
                 * translucent bg-active/60 below — with the
                 * translucent one winning the cascade, so a frozen cell
                 * mid-range-select let the row's own ground bleed through
                 * at 40%. Folding range selection into THIS branch (so a
                 * frozen cell only ever gets one background-color source)
                 * fixes it; non-frozen cells keep the translucent tint,
                 * which was never the reported defect.
                 */
                inRange && !isCursor
                  ? 'bg-active'
                  : selected.has(row.id)
                    ? 'bg-active'
                    : 'bg-card group-hover:bg-hover',
              )
            : inRange && !isCursor && 'z-10 bg-active/60',
        )}
        onMouseDown={(e) => {
          suppressClickRef.current = false;
          if (e.button !== 0 || e.shiftKey || isCellEditing) return;
          dragAnchorRef.current = {
            row: rowIdx,
            col: colIndex,
            x: e.clientX,
            y: e.clientY,
          };
          window.addEventListener('mousemove', handleDragMove);
          window.addEventListener('mouseup', handleDragUp);
        }}
        onClick={(e) => {
          if (e.shiftKey && cursor) {
            setRangeEnd({ row: rowIdx, col: colIndex });
            scrollRef.current?.focus();
            return;
          }
          setRangeEnd(null);
          setCursor({ row: rowIdx, col: colIndex });
          scrollRef.current?.focus();
          if (readOnly) return;
          if (field.type === 'checkbox') {
            commitEdit(row, field, !(valueOf(row, field) === true));
          } else if (
            field.type !== 'title' &&
            field.type !== 'id' &&
            field.type !== 'select' &&
            field.type !== 'workflow' &&
            field.type !== 'relation' &&
            !NO_EDITOR.has(field.type)
          ) {
            setEditing(true);
          }
        }}
        onDoubleClick={() => {
          if (
            !readOnly &&
            (field.type === 'title' ||
              field.type === 'select' ||
              field.type === 'workflow' ||
              field.type === 'relation')
          ) {
            setRangeEnd(null);
            setCursor({ row: rowIdx, col: colIndex });
            setEditing(true);
          }
        }}
      >
        {isCellEditing && field.type === 'relation' ? (
          <RelationEditor
            ws={ws}
            db={db}
            recordId={row.id}
            field={field}
            current={
              (valueOf(row, field) as Array<{
                id: string;
                title: string;
              }>) ?? []
            }
            onDone={() => {
              setEditing(false);
              scrollRef.current?.focus();
            }}
          />
        ) : isCellEditing && !NO_EDITOR.has(field.type) ? (
          <CellEditor
            ws={ws}
            db={db}
            rec={row.id}
            field={field}
            value={valueOf(row, field)}
            members={memberList}
            onCommit={(value) => commitEdit(row, field, value)}
            onCancel={() => {
              setEditing(false);
              scrollRef.current?.focus();
            }}
          />
        ) : field.type === 'button' ? (
          <PressButton
            ws={ws}
            db={db}
            recordId={row.id}
            field={field}
            disabled={readOnly}
            onPressed={() => updateRecord.reset()}
          />
        ) : isEmptyCellValue(valueOf(row, field)) &&
          // #620 — a failed or computing AI field with no value yet says so, not an "Add" ghost.
          !(field.type === 'ai' && aiStateSpeaks(aiFieldState(row, field.id))) &&
          !readOnly &&
          field.type !== 'id' &&
          field.type !== 'title' &&
          !NO_EDITOR.has(field.type) ? (
          // #1004 — blank at rest: the prompt shows only on hover or keyboard focus of THIS cell (the cursor cell is
          // the focused one; on touch a tap puts the cursor there, #900). The cell still owns the click.
          <EmptyFieldAffordance
            field={field}
            editable
            className={cn(
              'transition-opacity',
              isCursor ? 'opacity-100' : 'opacity-0 group-hover/cell:opacity-100',
            )}
          />
        ) : field.type === 'title' && hierarchyInfo ? (
          // #233 — the expand caret + indent live ONLY on the title cell, the
          // one column every row renders regardless of view config, matching
          // where Notion/Airtable/Wrike put the same affordance. A row with
          // no children (hasChildren false) still reserves the caret's width
          // via the empty span, so titles stay vertically aligned across a
          // mix of leaf and parent rows at the same depth.
          <div className="flex min-w-0 items-center gap-1" style={{ paddingLeft: hierarchyInfo.depth * 16 }}>
            {hierarchyInfo.isExpanded || (childCounts.get(row.id) ?? 0) > 0 ? (
              <button
                type="button"
                className="shrink-0 rounded p-0.5 text-faint hover:bg-hover hover:text-ink"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpanded(row.id);
                }}
                aria-label={hierarchyInfo.isExpanded ? `Collapse ${row.title}` : `Expand ${row.title}`}
                aria-expanded={hierarchyInfo.isExpanded}
              >
                <ChevronRight
                  className={cn('h-3 w-3 transition-transform', hierarchyInfo.isExpanded && 'rotate-90')}
                />
              </button>
            ) : (
              <span className="h-3 w-3 shrink-0" />
            )}
            <div className="min-w-0 flex-1 truncate">{renderTitleLink(field, rowIdx, colIndex, row)}</div>
            {/* #233 — the child page-size ceiling (200) is a real limit, not a
                display choice; naming it here rather than silently truncating
                matches how the rest of this codebase declares a gap instead
                of hiding one (dashboard exports, the audit-pack ticket). */}
            {hierarchyInfo.isExpanded && hierarchyInfo.hasMoreChildren && (
              <span className="shrink-0 text-meta text-faint" title="Only the first 200 children load inline">
                200+
              </span>
            )}
          </div>
        ) : field.type === 'title' ? (
          renderTitleLink(field, rowIdx, colIndex, row)
        ) : (
          <CellDisplay
            field={field}
            value={valueOf(row, field)}
            aiState={field.type === 'ai' ? aiFieldState(row, field.id) : undefined}
            memberNames={memberNames}
            memberImages={memberImages}
            ws={ws}
          />
        )}
        {field.type === 'title' && !isCellEditing && (
          <OpenRecordButton
            title={row.title}
            active={isCursor}
            selected={selected.has(row.id)}
            // Below md there is no split panel, so `openRecord` only navigates when it is handed where to go (every other view does).
            onOpen={(e) => openRecord({ db, rec: recordSegment(row), title: row.title, number: row.number }, e, () => router.push(recordHref(ws, db, row)))}
          />
        )}
      </div>
    );
  }

  // #346 — a rejected query must never render as an empty view. Placed after every
  // hook so the early return cannot change hook order.
  if (records.isError) return <ViewQueryError error={records.error} onRetry={() => void records.refetch()} />;
  return (
    <div className="relative flex h-full flex-col">
      {/* #233 — expand/collapse-all, outside the scroll container so it stays
          reachable regardless of scroll position. "Expand all" opens every
          row CURRENTLY KNOWN to have children (see useHierarchyExpansion's
          own comment on why this isn't a full-depth eager expand) — a second
          click after the newly-revealed rows' own counts land opens the next
          level down. */}
      {hierarchyField && (
        <div className="flex items-center gap-2 border-b border-border-default bg-app px-3 py-1 text-label text-muted">
          <button
            type="button"
            className="hover:text-ink"
            onClick={() => expandAll(rows.filter((r) => (childCounts.get(r.id) ?? 0) > 0).map((r) => r.id))}
          >
            Expand all
          </button>
          <span aria-hidden>·</span>
          <button type="button" className="hover:text-ink" onClick={() => collapseAll()}>
            Collapse all
          </button>
        </div>
      )}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-auto"
        tabIndex={0}
        onKeyDown={onKeyDown}
        onClickCapture={(e) => {
          // #296: swallow exactly the one click that follows a real
          // drag-select's mouseup — see handleDragUp — regardless of what
          // element it landed on (capture runs before any nested onClick,
          // including the relation-chip/title-link ones that stop
          // propagation on themselves).
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        <div
          ref={gridRef}
          style={{ width: totalWidth }}
          className={cn('outline-none', dragSelecting && 'select-none')}
        >
          {/* Header */}
          <div className="sticky top-0 z-20 flex border-b border-border-default bg-app">
            <div
              // #1018 — the gutter header holds nothing: the count is the toolbar's "N of M", never a noun
              // squeezed into 56px ("1 / agent trigg…"). (#930 put it here; #659's "always on screen" is the
              // toolbar's, which is above the table and never scrolls.)
              // The row gutter always stays in place (not only when a column is pinned): it is the row's number and its selection.
              className="sticky left-0 z-30 flex shrink-0 items-center justify-center overflow-hidden bg-app"
              style={{ width: gutterW }}
            />
            {fields.slice(0, frozenCount).map((field, i) => (
              <HeaderCell
                key={field.id}
                ws={ws}
                db={db}
                field={field}
                fields={fields}
                width={widthOf(field)}
                readOnly={!schemaEditable}
                sticky={isSticky(i)}
                stickyLeft={frozenLeft(i)}
                stickyZ={30 + (frozenCount - i)}
                isFirst={i === 0}
                pinned={pinned}
                onTogglePin={i === 0 ? togglePinned : undefined}
                config={config}
                onPatch={onPatch}
                onResize={(w) => resizeColumn(field.id, w)} onResetWidth={() => resetColumn(field)} onFitWidth={() => fitColumn(field)} onNarrow={isPhone}
              />
            ))}
            <DndContext
              sensors={columnSensors}
              collisionDetection={closestCenter}
              {...columnDrag.contextProps}
            >
              <SortableContext items={nonFrozenFields.map((f) => f.id)} strategy={horizontalListSortingStrategy}>
                {colLeftSpacer > 0 && <div key="__hdr-l" style={{ width: colLeftSpacer, flexShrink: 0 }} />}
                {(isDraggingCol
                  ? nonFrozenFields
                  : virtualCols.map((vc) => nonFrozenFields[vc.index]!)
                ).map((field) => (
                  <HeaderCell
                    key={field.id}
                    ws={ws}
                    db={db}
                    field={field}
                    fields={fields}
                    width={widthOf(field)}
                    readOnly={!schemaEditable}
                    // #492 — a system field's position is fixed server-side
                    // (fields.service.ts's update() refuses a position patch
                    // for `isSystem` fields, same "schema is fixed" rule as
                    // its name/type). Before this, the handle rendered anyway
                    // — a drag visually succeeded, then reverted on the next
                    // refetch, since table-view.tsx's own reorder mutation
                    // already filtered system fields out of what it persists.
                    // A draggable column whose move never sticks is worse
                    // than one that plainly isn't draggable — disabling the
                    // handle here matches what the server has always enforced.
                    reorderable={schemaEditable && !field.isSystem}
                    config={config}
                    onPatch={onPatch}
                    onAddLookup={(id) => setAddingField({ type: 'lookup', relationId: id })}
                    onResize={(w) => resizeColumn(field.id, w)} onResetWidth={() => resetColumn(field)} onFitWidth={() => fitColumn(field)} onNarrow={isPhone}
                  />
                ))}
                {colRightSpacer > 0 && <div key="__hdr-r" style={{ width: colRightSpacer, flexShrink: 0 }} />}
              </SortableContext>
              <DragPreview>
                {columnDrag.activeId && (
                  <div className="rounded-[var(--radius-control)] border border-border-default bg-card px-2 py-1 text-label font-medium text-ink shadow-[var(--shadow-lifted)]">
                    {columnLabel(columnDrag.activeId) ?? ''}
                  </div>
                )}
              </DragPreview>
            </DndContext>
            {schemaEditable && (
              <Dialog open={addingField !== null} onOpenChange={(open) => setAddingField(open ? {} : null)}>
                <DialogTrigger asChild>
                  <button className="flex h-9 w-[110px] shrink-0 items-center gap-1.5 border-r border-border-default px-2 text-meta font-semibold text-muted hover:bg-hover hover:text-ink">
                    <Plus className="h-3.5 w-3.5" /> New field
                  </button>
                </DialogTrigger>
                {addingField && (
                  <AddFieldDialog
                    ws={ws}
                    db={db}
                    initialType={addingField.type}
                    initialRelationId={addingField.relationId}
                    onDone={() => setAddingField(null)}
                  />
                )}
              </Dialog>
            )}
          </div>

          {/* Virtualized rows */}
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualItems.map((item) => {
              const row = rows[item.index]!;
              // #233 — only truthy in hierarchy mode. `hierarchyRows` always
              // has an entry per row (flat mode just fills in depth-0
              // defaults, see its own definition above), so this can't be
              // inferred from truthiness alone — passing it unconditionally
              // would make every flat table's title cell take the nested
              // rendering branch below, caret placeholder and all.
              const hierarchyInfo = hierarchyField ? hierarchyRows[item.index] : undefined;
              const agencyEdge = agencyEdgeFor(row.last_ai_change_at, agencySince);
              return (
                <div
                  key={row.id}
                  className={cn('group absolute left-0 flex w-full border-b border-border-default hover:bg-hover', selected.has(row.id) ? 'bg-active' : 'bg-card')}
                  style={{ top: item.start, height: rowHeight }}
                >
                  <div
                    style={{ width: gutterW }}
                    className={cn(
                      // Always sticky, like the header's gutter: the row number and its checkbox stay put while the row scrolls.
                      'sticky left-0 z-10 flex shrink-0 items-center justify-center',
                      selected.has(row.id) ? 'bg-active' : 'bg-card group-hover:bg-hover',
                      agencyEdge?.className,
                    )}
                    title={agencyEdge?.title}
                  >
                    {/*
                      #659/#739 — the view-relative row index (1, 2, 3…) is
                      the gutter's ONLY content: a live position/count
                      indicator derived straight from this view's own
                      filtered/sorted row order (`item.index`), so it
                      recalculates for free whenever that order changes. It
                      is not a field — never stored, never itself hideable,
                      never labelled. It fades to row actions on hover.

                      #739 — the permanent record number used to merge into
                      this same gutter as a small corner badge (#699 AC5).
                      It's now an ordinary column instead — "ID" in `fields`
                      below, ordinary Hide-Fields visibility, no special
                      fade/hover handling of its own — because a value that
                      renders inside another field's cell isn't a value a
                      user can point at, filter by, or reason about the same
                      way as any other column. See the follow-up noted on
                      #739 for list/feed, which still merge it into their own
                      gutter and haven't been re-skinned yet.
                    */}
                    {/*
                      #971 — the checkbox RESTS visible, at --faint, and goes full on hover, keyboard focus or
                      checked: selecting must not be a thing you discover by hovering (#900). The slot beside it
                      is unchanged — the row number at rest, the trash on hover (and on every row while a
                      selection is active, as before). The trash stays hover-only on purpose.
                    */}
                    <div className="flex items-center justify-start gap-1.5 pl-2">
                      {!readOnly && (
                        <span className="relative flex h-3 w-3 shrink-0 [@media(hover:none)]:h-4 [@media(hover:none)]:w-4">
                          <input
                            type="checkbox"
                            aria-label={`Select ${noun}`}
                            className={cn(
                              'peer h-3 w-3 cursor-pointer appearance-none rounded-[3px] border bg-transparent [@media(hover:none)]:h-4 [@media(hover:none)]:w-4',
                              'checked:border-primary checked:bg-primary',
                              // faint at rest; full on row hover, keyboard focus, checked, or while selecting
                              selected.size > 0
                                ? 'border-ink/60'
                                : 'border-faint group-hover:border-ink focus-visible:border-ink',
                            )}
                            checked={selected.has(row.id)}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleSelect(item.index, (e.nativeEvent as MouseEvent).shiftKey);
                            }}
                            readOnly
                          />
                          <Check
                            aria-hidden
                            strokeWidth={3}
                            className="pointer-events-none absolute inset-0 h-3 w-3 text-[var(--text-on-dark)] opacity-0 peer-checked:opacity-100 [@media(hover:none)]:h-4 [@media(hover:none)]:w-4"
                          />
                        </span>
                      )}
                      <span className="relative flex h-5 items-center justify-end [@media(hover:none)]:gap-1.5" style={isPhone ? undefined : { minWidth: Math.max(slotW, 16) }}>
                        {/* #1004 — ONE number per row. While the record's ID column is showing, IT is the number and
                            this slot holds only the row actions; with the ID hidden, the slot keeps the row's position
                            so a database never has no numbering at all. */}
                        {gutterShowsPosition(fields) && (
                          <span
                            style={isPhone ? { width: slotW } : undefined}
                            className={cn(
                              'flex items-center justify-end gap-0.5 text-right text-meta tabular-nums text-faint',
                              selected.size > 0 ? 'opacity-0' : 'group-hover:opacity-0',
                            )}
                          >
                            {item.index + 1}
                          </span>
                        )}
                        {/* The title text is the single way to open a row from the mouse
                            (#90, see renderTitleLink) — no duplicate icon here. */}
                        {!readOnly && (
                          <div
                            className={cn(
                              // on touch there is no hover to swap the number for the trash (#933 keeps the trash
                              // always visible), so the two sit side by side instead of overlapping. #1275: a tap
                              // is safe there because the delete is undoable (10 s toast, lib/trash-record.ts)
                              'absolute inset-0 flex items-center justify-center [@media(hover:none)]:static [@media(hover:none)]:inset-auto',
                              selected.size > 0 ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                            )}
                          >
                            <Tooltip label="Delete">
                              <button
                                aria-label={`Delete ${noun}`}
                                className="rounded p-0.5 text-faint hover:text-error"
                                onClick={() => deleteRecord.mutate({ id: row.id, title: row.title, personalLens })}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </Tooltip>
                          </div>
                        )}
                      </span>
                    </div>
                  </div>
                  {/* #251 Column virtualization: frozen always, non-frozen windowed.
                       #410 — during drag, preview order so values stay under their headers. */}
                  {fields.slice(0, frozenCount).map((field, i) =>
                    renderBodyCell(field, i, item.index, row, hierarchyInfo),
                  )}
                  {colLeftSpacer > 0 && (
                    <div key="__cl" style={{ width: colLeftSpacer, flexShrink: 0 }} />
                  )}
                  {(isDraggingCol
                    ? previewFields
                        .slice(frozenCount)
                        .map((f) => ({ field: f, colIndex: fields.indexOf(f) }))
                    : virtualCols.map((vc) => ({
                        field: nonFrozenFields[vc.index]!,
                        colIndex: frozenCount + vc.index,
                      }))
                  ).map(({ field, colIndex }) =>
                    renderBodyCell(field, colIndex, item.index, row, hierarchyInfo),
                  )}
                  {colRightSpacer > 0 && (
                    <div key="__cr" style={{ width: colRightSpacer, flexShrink: 0 }} />
                  )}
                </div>
              );
            })}
          </div>

          {/* + New row */}
          {!readOnly && (
            <button
              // #254 — the tooltip names the shortcut, from the shared registry.
              title={newRecordTitle}
              className="flex h-8 w-full items-center gap-2 px-3 text-body text-muted hover:bg-hover"
              onClick={() => {
                createRecord.mutate(
                  {},
                  {
                    onSuccess: () => {
                      setCursor({ row: rows.length, col: 0 });
                      setEditing(true);
                      requestAnimationFrame(() => virtualizer.scrollToIndex(rows.length));
                    },
                  },
                );
              }}
            >
              <Plus className="h-3.5 w-3.5" /> New
            </button>
          )}
        </div>
      </div>

      {selectionSummary && <SelectionReadout summary={selectionSummary} />}
      {!readOnly && selected.size > 0 && (
        <BatchBar
          ws={ws}
          db={db}
          fields={fields.filter((f) => !NO_EDITOR.has(f.type) && f.type !== 'relation' && !f.isSystem)}
          relationFields={fields.filter((f) => f.type === 'relation')}
          buttonFields={fields.filter((f) => f.type === 'button')}
          exportFields={fields.filter((f) => f.type !== 'button')}
          members={memberList}
          selected={[...selected]}
          selectedRows={rows.filter((r) => selected.has(r.id))}
          moreUnloaded={Boolean(records.hasNextPage)}
          canDelete={atLeast(database.data?.my_access, 'editor')}
          onClear={() => setSelected(new Set())}
        />
      )}
      {/* #497 — ontology diagram edge deep-link: opens this field's Edit
          dialog on load, independent of any single HeaderCell instance. */}
      {autoOpenField && (
        <Dialog open onOpenChange={(open) => !open && onAutoOpenFieldConsumed?.()}>
          <EditFieldDialog ws={ws} db={db} field={autoOpenField} onDone={() => onAutoOpenFieldConsumed?.()} />
        </Dialog>
      )}
    </div>
  );
}
