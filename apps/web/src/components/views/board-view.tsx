'use client';

import { useAgencyEdge } from '@/lib/agency-edge';
import { useRouter } from 'next/navigation';
import {
  ALL_HIDDEN_LINK_TARGET,
  allHiddenNotice,
  allOptionColumnsHidden,
  arrangeBoardColumns,
  canHideBoardColumn,
  focusTargetAfterHide,
  hideBoardColumn,
} from './board-columns';
import { requestOpenDisplayMenu } from './display-menu-open';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ErrorBoundary } from '@/components/ui/error-boundary';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StateCategory } from '@storyos/schemas';
import type { MouseEvent } from 'react';
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import type { DragEndEvent, DragStartEvent } from '@dnd-kit/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, EyeOff, Lock, MoreHorizontal, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { recordHref, recordSegment } from '@/lib/records';
import { useOpenRecord } from '@/components/entity/split-panel-context';
import { cn } from '@/lib/utils';
import { RECORD_TITLE_WEIGHT } from '@/lib/record-title';
import { StateGlyph } from './state-glyph';
import { API_URL } from '@/lib/api';
import { boardCollision, isTouchActivator, TOUCH_SCROLL_STEPS, touchAutoScroll } from './board-drag';
import { coverImageUrl, isUrlCoverField } from './cover-fields';
import { Avatar } from '@/components/ui/avatar';
import { HEADER_ADD_BUTTON, HEADER_MENU_TRIGGER } from '@/components/ui/header-action';
import { CellDisplay, OPTION_COLORS, OptionIcon, fieldValue, formatNumberValue, formatRollupNumber } from '../table-view/cells';
import { isPercentField } from '../table-view/cell-text';
import {
  bucketColumnsFor,
  bucketLabel,
  bucketStartISO,
  dateBucketKey,
  isDateGranularity,
} from './date-buckets';
import type { DateGranularity } from './date-buckets';
import { RelationChip } from '../table-view/relation-cell';
import { useRelationGroupTargets } from './relation-group-targets';
import type { LinkChip } from '../table-view/relation-cell';
import {
  recordCountKey,
  useAllPages,
  useDatabase,
  useGroupedRecordCount,
  useMembers,
  useRecordMutations,
  useRecordsInfinite,
} from '../table-view/use-table-data';
import type { Field, RecordRow } from '../table-view/use-table-data';
import type { FilterNode, ViewConfig } from './use-view-state';
import { queryBodyFromConfig } from './use-view-state';
import { useViewSearch } from './view-search';
import { ViewQueryError } from './query-error';
import { boardGroupIsReadOnly } from './groupable-fields';
import { groupCountLabel } from './paginated-count';
import { databaseColor } from '@/lib/entity-color';
import { newRecordHref } from '@/components/entity/new-record';

const NO_VALUE = '__none__';

interface NumberBin {
  label: string;
  min: number | null;
  max: number | null;
}

/** #498 — which configured bin a value falls in, `[min, max)`, max exclusive. */
function binIndexFor(value: number, bins: NumberBin[]): number | null {
  for (let i = 0; i < bins.length; i++) {
    const bin = bins[i]!;
    if ((bin.min === null || value >= bin.min) && (bin.max === null || value < bin.max)) return i;
  }
  return null;
}

/**
 * #498 — a number written back by a drop must re-bucket into the SAME column
 * it was dropped in (the same guarantee #307 gives dates via bucketStartISO).
 * The bin's own floor always satisfies `[min, max)` for that bin by
 * construction, so it's the one value guaranteed to resolve back to it.
 */
function representativeNumberForBin(bin: NumberBin): number {
  if (bin.min !== null) return bin.min;
  if (bin.max !== null) return bin.max - 1;
  return 0;
}

export function BoardView({
  ws,
  db,
  viewId,
  config,
  readOnly,
  personalFilter,
  onPatch,
}: {
  ws: string;
  db: string;
  /** #499 — named on every move so the server can refuse a re-group write
   * when this view's group field is read-only for grouping (text/lookup). */
  viewId: string;
  config: ViewConfig;
  readOnly: boolean;
  /** #259 — narrows this view's results for the current viewer only. */
  personalFilter?: FilterNode;
  /** #1162 — the page's view-config patch (autosaves the FULL config); the column menu's Hide writes through it. */
  onPatch?: (updates: Partial<ViewConfig>) => void;
}) {
  const database = useDatabase(ws, db);
  const qc = useQueryClient();
  const groupField = database.data?.fields.find((f) => f.id === config.group_by_field_id);
  // #499 — a card lands in the right column but can never be dragged to a
  // different one: text/lookup grouping is single-valued, just not writable.
  const groupIsReadOnly = groupField ? boardGroupIsReadOnly(groupField) : false;
  // #307 — period per column when grouping by a date. Month is the roadmap default;
  // an unset/legacy config therefore renders sensibly rather than not at all.
  const granularity: DateGranularity = isDateGranularity(config.group_by_granularity)
    ? config.group_by_granularity
    : 'month';
  const hasSorts = config.sorts.length > 0;

  const search = useViewSearch(db);
  // #1115 — a grouped board loads every page; the API's largest page halves the round trips.
  const queryBody = useMemo<Record<string, unknown>>(
    () => ({ ...queryBodyFromConfig(config, personalFilter, search), ...(config.group_by_field_id ? { limit: 200 } : {}) }),
    [config, personalFilter, search],
  );
  const records = useRecordsInfinite(ws, db, queryBody);
  useAllPages(records, Boolean(config.group_by_field_id));
  const { createRecord } = useRecordMutations(ws, db, viewId);

  const memberQuery = useMembers(ws, !readOnly);
  const memberNames = useMemo(
    () => new Map((memberQuery.data ?? []).map((m) => [m.user.id, m.user.name])),
    [memberQuery.data],
  );
  const memberImages = useMemo(
    () => new Map((memberQuery.data ?? []).map((m) => [m.user.id, m.user.image])),
    [memberQuery.data],
  );

  const rows = useMemo(
    () => (records.data?.pages ?? []).flatMap((p) => p.data),
    [records.data],
  );

  const cardFields = useMemo(
    () =>
      (database.data?.fields ?? []).filter(
        (f) => config.card_field_ids.includes(f.id) && f.id !== config.group_by_field_id,
      ),
    [database.data, config],
  );

  // MN-079: a board groups by a select, a single user, or the single side of a
  // one-to-many relation. Each supplies the same two things — the columns to show,
  // and which column a card sits in.
  const targetDb = groupField?.type === 'relation' ? groupField.relation?.target_database_id : undefined;
  const targets = useRelationGroupTargets(ws, targetDb);

  const groupOf = useCallback(
    (row: RecordRow): string => {
      if (!groupField) return NO_VALUE;
      const raw = row.values[groupField.apiName];
      if (groupField.type === 'relation') return (raw as LinkChip[] | undefined)?.[0]?.id ?? NO_VALUE;
      // #307: a date field groups into periods, so the column id is the bucket key.
      if (groupField.type === 'date') return dateBucketKey(raw, granularity) ?? NO_VALUE;
      // #498: the column id is the bin's INDEX, not the raw number — several
      // distinct numbers share one column, unlike every other groupable type.
      if (groupField.type === 'number') {
        const bins = (groupField.config?.['bins'] as NumberBin[] | undefined) ?? [];
        const idx = typeof raw === 'number' ? binIndexFor(raw, bins) : null;
        return idx === null ? NO_VALUE : String(idx);
      }
      // #499: text/lookup have no fixed option list — the value itself IS the
      // column id, same shape as a select's option id.
      if (groupField.type === 'text' || groupField.type === 'lookup') {
        return raw === null || raw === undefined || raw === '' ? NO_VALUE : String(raw);
      }
      return (raw as string | null | undefined) ?? NO_VALUE;
    },
    [groupField, granularity],
  );

  const columns = useMemo(() => {
    if (!groupField) return [];
    // #215: `icon` is optional because only select/workflow columns have an
    // option to take one from — a date bucket or a member column has none.
    const defs: Array<{ id: string; label: string; color: string; icon?: string | null; category?: StateCategory | null }> =
      // #307: a date axis has no schema to enumerate — columns come from the data,
      // chronologically. Emitting every period between min and max would explode
      // into empty columns the moment one record has a far-future date.
      groupField.type === 'date'
        ? bucketColumnsFor(
            rows.map((r) => r.values[groupField.apiName]),
            granularity,
          ).map((key) => ({
            id: key,
            label: bucketLabel(key, granularity),
            color: OPTION_COLORS.gray!,
          }))
        : groupField.type === 'select' || groupField.type === 'workflow'
        ? (groupField.options ?? []).map((o) => ({
            id: o.id,
            label: o.label,
            color: OPTION_COLORS[o.color] ?? OPTION_COLORS.gray!,
            // #215: carried so the group header can draw the option's icon. Only
            // select/workflow columns have one — a date bucket or a member column
            // has no option to take an icon from, hence undefined elsewhere.
            icon: o.icon,
            // #1115 — the option's state category, so the header draws the state's glyph (dashed, pie, tick) and not only a dot.
            category: o.category ?? null,
          }))
        : groupField.type === 'user'
          ? (memberQuery.data ?? []).map((m) => ({
              id: m.user.id,
              label: m.user.name,
              color: OPTION_COLORS.gray!,
            }))
          : groupField.type === 'number'
            // #498 — one column per configured bin, in order. Unlike every other
            // axis, the schema (not the data) is the source of truth for which
            // columns exist: an empty bin is still a real, offered column.
            ? ((groupField.config?.['bins'] as NumberBin[] | undefined) ?? []).map((bin, i) => ({
                id: String(i),
                label: bin.label,
                color: OPTION_COLORS.gray!,
              }))
            : groupField.type === 'text' || groupField.type === 'lookup'
              // #499 — no fixed option list, so columns come from whatever
              // distinct values are actually present, same as #307's date axis.
              ? Array.from(
                  new Set(
                    rows
                      .map((r) => r.values[groupField.apiName])
                      .filter((v): v is string | number => v !== null && v !== undefined && v !== ''),
                  ),
                )
                  .map(String)
                  .sort()
                  .map((v) => ({ id: v, label: v, color: OPTION_COLORS.gray! }))
              : (targets.data ?? []).map((t) => ({
                  id: t.id,
                  label: t.title || 'Untitled',
                  color: OPTION_COLORS.gray!,
                }));

    const buckets = new Map<string, RecordRow[]>();
    for (const def of defs) buckets.set(def.id, []);
    buckets.set(NO_VALUE, []);
    for (const row of rows) (buckets.get(groupOf(row)) ?? buckets.get(NO_VALUE)!).push(row);

    return [
      ...defs.map((def) => ({ ...def, rows: buckets.get(def.id)! })),
      {
        id: NO_VALUE,
        label:
          groupField.type === 'date'
            ? 'No date'
            : groupField.type === 'select' || groupField.type === 'workflow' || groupField.type === 'number'
              ? 'No value'
              : 'Unassigned',
        color: OPTION_COLORS.gray!,
        rows: buckets.get(NO_VALUE)!,
      },
    ];
  }, [groupField, rows, groupOf, memberQuery.data, targets.data]);

  /*
   * #427 / #428 — which of those columns are shown, and in what order.
   *
   * Applied AFTER the buckets are filled, deliberately: "empty" means "no cards
   * in it right now", which is not knowable until the rows are distributed. It
   * also keeps the arrangement rules pure and testable, out of a useMemo that
   * already juggles four grouping kinds.
   */
  const shownColumns = useMemo(
    () =>
      arrangeBoardColumns(
        columns,
        {
          column_sort: config.column_sort,
          hide_empty_groups: config.hide_empty_groups,
          hide_empty_no_value_group: config.hide_empty_no_value_group,
          hidden_option_ids: config.hidden_option_ids,
        },
        { groupType: groupField?.type ?? '', hasMore: Boolean(records.hasNextPage) },
      ),
    [
      columns,
      config.column_sort,
      config.hide_empty_groups,
      config.hide_empty_no_value_group,
      config.hidden_option_ids,
      groupField,
      records.hasNextPage,
    ],
  );

  // #1162 — every option column hidden: say so beside the No value lane (a bare "No value" reads as data loss).
  const allHiddenCount = allOptionColumnsHidden(columns, config.hidden_option_ids);
  // #1162 — after a Hide the focused column's ⋯ is gone; the target is picked at Hide time and focused once the
  // columns have re-rendered. Always applied (a mouse Hide moves focus too, harmlessly: no focus ring after a click).
  const pendingFocus = useRef<string | null>(null);
  useEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    pendingFocus.current = null;
    const el =
      id === ALL_HIDDEN_LINK_TARGET
        ? document.querySelector<HTMLElement>('[data-all-hidden-link]')
        : document.querySelector<HTMLElement>(`[data-column-menu="${CSS.escape(id)}"]`);
    // preventScroll + scrolling the whole SENTENCE into view: focusing the link alone scrolls only the link, and with
    // the board scrolled right at 390 that left the start of the sentence clipped off the left edge.
    el?.focus({ preventScroll: true });
    (id === ALL_HIDDEN_LINK_TARGET ? el?.closest('p') : el)?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [shownColumns]);

  const columnLabels = useMemo(() => new Map(columns.map((c) => [c.id, c.label])), [columns]);

  // #750/#784 — the board's real per-column totals, one query rather than
  // reading however many pages have scrolled into view (see groupCountLabel's
  // own comment on why that undercounts). Same filter AST as the board's own
  // records query, so the two can never disagree about which rows count.
  const groupedCounts = useGroupedRecordCount(
    ws,
    db,
    {
      group_by: groupField?.apiName ?? '',
      ...(groupField?.type === 'date' ? { group_by_granularity: granularity } : {}),
      ...(queryBody.filter ? { filter: queryBody.filter } : {}),
      ...(search ? { q: search } : {}),
    },
    Boolean(groupField),
  );
  const trueCounts = useMemo(() => {
    if (!groupField || !groupedCounts.data) return null;
    const map = new Map<string, number>();
    for (const g of groupedCounts.data) {
      if (g.value == null) continue;
      // A date group's key is the bucket's START DATE (server-side), not the
      // client's compact bucket key — re-derive it with the same function
      // that builds every OTHER date column id, so the two can't drift apart.
      const key = g.key === null ? NO_VALUE : groupField.type === 'date' ? (dateBucketKey(g.key, granularity) ?? NO_VALUE) : g.key;
      map.set(key, (map.get(key) ?? 0) + g.value);
    }
    return map;
  }, [groupField, groupedCounts.data, granularity]);

  const router = useRouter();
  const [dragging, setDragging] = useState<RecordRow | null>(null);
  // A click that lands right after a drag is the drag's pointer-up, not intent to open.
  const lastDragEnd = useRef(0);
  // Ticket #1559: while a finger holds a card the edge scroll starts slow and speeds up (see board-drag.ts); null for a mouse.
  const [touchStep, setTouchStep] = useState<number | null>(null);
  useEffect(() => {
    if (touchStep === null) return;
    const timers = TOUCH_SCROLL_STEPS.map((s, i) => (i === 0 ? null : window.setTimeout(() => setTouchStep(i), s.afterMs))).filter((t): t is number => t !== null);
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [touchStep === null]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ticket #1554: a mouse drags after 6px; a finger after a short press (250ms, steady within 8px), so a normal vertical scroll or a
  // sideways swipe never picks a card up. A pointer sensor loses a touch to the browser's own scrolling.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );

  // #199 — the shared split/navigate decision. Named `openInSplitOrNavigate` so the
  // board's own drag guard below stays the only board-specific rule in the path.
  const openInSplitOrNavigate = useOpenRecord('swap');

  function openCard(row: RecordRow, event: MouseEvent) {
    if (Date.now() - lastDragEnd.current < 200) return;
    openInSplitOrNavigate(
      { db, rec: recordSegment(row), title: row.title, number: row.number },
      event,
      () => router.push(recordHref(ws, db, row)),
    );
  }

  const move = useMutation({
    mutationFn: async (input: {
      rec: string;
      after_record_id?: string;
      before_record_id?: string;
      values?: Record<string, unknown>;
      /** MN-079: relation columns re-link instead of patching values. */
      link?: string | null;
    }) => {
      const { rec, link, ...body } = input;
      // Relation values are rejected by the value validator by design — links have
      // their own endpoint, so a relation column change is a PUT before the move.
      if (link !== undefined && groupField) {
        const { error } = await api.PUT(
          '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/links/{field}',
          {
            params: { path: { ws, db, rec, field: groupField.id } },
            body: { record_ids: link ? [link] : [] },
          },
        );
        if (error) throw error;
      }
      // The move endpoint needs an anchor or values; a relation re-link with no
      // reorder has neither, and the PUT above already did the work.
      if (Object.keys(body).length === 0) return;
      const { error } = await api.POST(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/move',
        { params: { path: { ws, db, rec } }, body: { ...body, view_id: viewId } as never },
      );
      if (error) throw error;
    },
    // Optimistically move the card in the cache — both its column (group value) AND
    // its position (via the before/after anchor) — so a dropped card stays exactly where
    // it landed instead of snapping back until the refetch, then jumping (MN-19).
    onMutate: async (input) => {
      if (!groupField) return {};
      const apiName = groupField.apiName;
      await qc.cancelQueries({ queryKey: ['records', ws, db] });
      const snapshot = qc.getQueriesData<{ pages: Array<{ data: RecordRow[] }> }>({ queryKey: ['records', ws, db] });
      qc.setQueriesData<{ pages: Array<{ data: RecordRow[] }> }>({ queryKey: ['records', ws, db] }, (old) => {
        if (!old?.pages) return old;
        const sizes = old.pages.map((p) => p.data.length);
        const flat = old.pages.flatMap((p) => p.data);
        const idx = flat.findIndex((r) => r.id === input.rec);
        if (idx === -1) return old;
        let card = flat[idx]!;
        if (input.values && apiName in input.values) {
          card = { ...card, values: { ...card.values, [apiName]: (input.values[apiName] as string | null) ?? null } };
        } else if (input.link !== undefined) {
          // Mirror the chip shape the read path returns, so the card lands in the
          // relation column immediately instead of after the refetch.
          const chip = columnLabels.get(input.link ?? '');
          card = {
            ...card,
            values: {
              ...card.values,
              [apiName]: input.link ? [{ id: input.link, title: chip ?? '' }] : [],
            },
          };
        }
        const next = flat.filter((_, i) => i !== idx);
        let at = next.length;
        if (input.before_record_id) {
          const j = next.findIndex((r) => r.id === input.before_record_id);
          if (j >= 0) at = j;
        } else if (input.after_record_id) {
          const j = next.findIndex((r) => r.id === input.after_record_id);
          if (j >= 0) at = j + 1;
        }
        next.splice(at, 0, card);
        // Re-chunk into the original page sizes (the last page absorbs the remainder).
        let cur = 0;
        const pages = old.pages.map((page, i) => {
          const take = i === old.pages.length - 1 ? next.length - cur : sizes[i]!;
          const slice = next.slice(cur, cur + take);
          cur += take;
          return { ...page, data: slice };
        });
        return { ...old, pages };
      });
      return { snapshot };
    },
    onError: (_err, _input, ctx) => {
      toast.error('Could not move the card');
      for (const [key, data] of ctx?.snapshot ?? []) qc.setQueryData(key, data);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['records', ws, db] });
      void qc.invalidateQueries({ queryKey: ['record', ws, db] });
      // #750/#784 — a move can change which column a card counts toward,
      // so the aggregate counts are stale exactly when the row cache is.
      void qc.invalidateQueries({ queryKey: recordCountKey(ws, db) });
      // A re-link changes the other side of the relation too.
      if (targetDb) {
        void qc.invalidateQueries({ queryKey: ['records', ws, targetDb] });
        void qc.invalidateQueries({ queryKey: ['record', ws, targetDb] });
      }
      void qc.invalidateQueries({ queryKey: ['collection', ws] });
    },
  });

  function onDragStart(event: DragStartEvent) {
    setDragging(rows.find((r) => r.id === event.active.id) ?? null);
    setTouchStep(isTouchActivator(event.activatorEvent) ? 0 : null);
  }

  function onDragEnd(event: DragEndEvent) {
    setDragging(null);
    setTouchStep(null);
    lastDragEnd.current = Date.now();
    if (!groupField || !event.over) return;
    const overId = String(event.over.id);
    const recId = String(event.active.id);
    const record = rows.find((r) => r.id === recId);
    if (!record) return;

    // Drop target: either a column (col:<optionId>) or a card (position anchor).
    let targetColumn: string;
    let anchor: { before_record_id?: string; after_record_id?: string } = {};
    if (overId.startsWith('col:')) {
      targetColumn = overId.slice(4);
      const column = columns.find((c) => c.id === targetColumn);
      const lastCard = column?.rows.filter((r) => r.id !== recId).at(-1);
      if (lastCard && !hasSorts) anchor = { after_record_id: lastCard.id };
    } else {
      const overRecord = rows.find((r) => r.id === overId);
      if (!overRecord) return;
      targetColumn = groupOf(overRecord);
      if (!hasSorts && overId !== recId) anchor = { before_record_id: overId };
    }

    const currentColumn = groupOf(record);
    const changesColumn = targetColumn !== currentColumn;
    if (!changesColumn && Object.keys(anchor).length === 0) return;
    if (readOnly) return;
    // #499 — text/lookup grouping is read-only: a card may still be reordered
    // within its own column (anchor-only), but never dragged into another.
    if (changesColumn && groupIsReadOnly) return;

    // #307: dropping into a period column writes that period's FIRST day, which is
    // the only value that re-buckets into the same column (see date-buckets tests).
    // #498: dropping into a bin column writes that bin's own floor — same
    // "must re-resolve to the same column" guarantee, see representativeNumberForBin.
    const value =
      targetColumn === NO_VALUE
        ? null
        : groupField.type === 'date'
          ? bucketStartISO(targetColumn, granularity)
          : groupField.type === 'number'
            ? representativeNumberForBin(
                ((groupField.config?.['bins'] as NumberBin[] | undefined) ?? [])[Number(targetColumn)]!,
              )
            : targetColumn;
    move.mutate({
      rec: recId,
      ...anchor,
      ...(changesColumn
        ? groupField.type === 'relation'
          ? { link: value as string | null }
          : { values: { [groupField.apiName]: value } }
        : {}),
    });

    // Artifact Rule 5 — say what the drop wrote, in the card's own terms, with
    // an undo. A drop that changes a date/number column writes a REPRESENTATIVE
    // value (the bucket's first day, the bin's floor — see the comments above),
    // never the value the user actually saw before dragging, so a silent write
    // is the one board interaction most worth confirming.
    if (changesColumn) {
      const prevRaw = record.values[groupField.apiName];
      const newLabel = columnLabels.get(targetColumn) ?? targetColumn;
      const undo = async () => {
        if (groupField.type === 'relation') {
          const prevLink = (prevRaw as LinkChip[] | undefined)?.[0]?.id ?? null;
          const { error } = await api.PUT('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/links/{field}', {
            params: { path: { ws, db, rec: recId, field: groupField.id } },
            body: { record_ids: prevLink ? [prevLink] : [] },
          });
          if (error) throw error;
        } else {
          const { error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/move', {
            params: { path: { ws, db, rec: recId } },
            body: { values: { [groupField.apiName]: (prevRaw as string | number | null) ?? null }, view_id: viewId } as never,
          });
          if (error) throw error;
        }
        void qc.invalidateQueries({ queryKey: ['records', ws, db] });
        void qc.invalidateQueries({ queryKey: recordCountKey(ws, db) });
      };
      toast.success(`${groupField.displayName} → ${newLabel}`, {
        action: {
          label: 'Undo',
          onClick: () => {
            void undo().catch(() => toast.error('Could not undo'));
          },
        },
      });
    }
  }

  if (!groupField) {
    return (
      <p className="p-6 text-sm text-muted">
        This board has no valid group-by field. Edit the view and pick a select, a user, or a
        one-to-many relation field.
      </p>
    );
  }

  // #346 — a rejected query must never render as an empty view. Placed after every
  // hook so the early return cannot change hook order.
  if (records.isError) return <ViewQueryError error={records.error} onRetry={() => void records.refetch()} />;
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={boardCollision}
      autoScroll={touchStep === null ? true : touchAutoScroll(touchStep)}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        setDragging(null);
        setTouchStep(null);
      }}
    >
      <div className="flex h-full flex-col">
      {/* Artifact's own flagged defect: "some groupings cannot be dragged, and
          nothing says so" — #499's read-only grouping (text/lookup) disabled the
          drag handle with no visible reason, so the only way to learn it was to
          try. Same border-border-default/text-muted treatment as the rest of the
          view's inline banners, not a bespoke color. */}
      {groupIsReadOnly && (
        <div className="mx-4 mt-3 flex items-start gap-2 rounded-[var(--radius-control)] border border-border-default bg-sidebar px-3 py-2 text-body text-ink-secondary">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
          <span>
            Grouped by <span className="font-medium text-ink">{groupField.displayName}</span> — a{' '}
            {`${groupField.type} field can't be reordered by dragging between columns.`}
          </span>
        </div>
      )}
      <div className={cn('flex flex-1 gap-[11px] overflow-x-auto px-4 py-3.5', 'max-md:snap-x max-md:scroll-px-4', !dragging && 'max-md:snap-mandatory')} data-testid="board-scroller">
        {shownColumns.map((column) => (
          /*
           * #424 — per COLUMN, not per board. A board groups by a user-chosen
           * field, so one column can carry a value the card renderer chokes on
           * (an option deleted from the select, a formula whose type changed)
           * while every other column is fine. A board-level boundary would take
           * all of them for one bad group.
           */
          <ErrorBoundary key={column.id} label={`The "${column.label}" column`}>
          <BoardColumn
            key={column.id}
            column={column}
            hasMore={Boolean(records.hasNextPage)}
            trueCount={trueCounts?.get(column.id)}
            cardFields={cardFields}
            size={config.card_size ?? 'medium'}
            memberNames={memberNames} memberImages={memberImages}
            readOnly={readOnly}
            dragDisabled={groupIsReadOnly}
            onHide={
              onPatch && canHideBoardColumn({ columnId: column.id, groupType: groupField.type, readOnly })
                ? () => {
                    const previous = config.hidden_option_ids;
                    pendingFocus.current = focusTargetAfterHide(
                      shownColumns.filter((c) => c.id !== NO_VALUE).map((c) => c.id),
                      column.id,
                    );
                    onPatch({ hidden_option_ids: hideBoardColumn(columns, previous, column.id) });
                    toast.success('Column hidden. Show it again in Display.', {
                      action: { label: 'Undo', onClick: () => onPatch({ hidden_option_ids: previous }) },
                    });
                  }
                : undefined
            }
            onOpen={openCard}
            onAdd={() =>
              createRecord.mutate(
                {
                  // #499 — lookup is never writable (even at create), so a new
                  // card in a lookup column lands unassigned rather than erroring.
                  ...(column.id !== NO_VALUE && groupField.type !== 'lookup'
                    ? {
                        [groupField.apiName]:
                          groupField.type === 'number'
                            ? representativeNumberForBin(
                                ((groupField.config?.['bins'] as NumberBin[] | undefined) ?? [])[
                                  Number(column.id)
                                ]!,
                              )
                            : column.id,
                      }
                    : {}),
                },
                {
                  // Land on the new record so it can be named right away.
                  onSuccess: (created) => router.push(newRecordHref(ws, db, created.id)),
                },
              )
            }
          />
          </ErrorBoundary>
        ))}
        {allHiddenCount > 0 && groupField && (
          <p className="order-first scroll-ml-4 mt-0.5 w-[85vw] shrink-0 self-start text-label text-muted md:order-none md:w-[258px]">
            {allHiddenNotice(allHiddenCount, groupField.displayName, readOnly).text}{' '}
            {!readOnly && (
              <button
                type="button"
                data-all-hidden-link
                onClick={requestOpenDisplayMenu}
                className="rounded text-ink underline underline-offset-2 hover:text-ink"
              >
                {allHiddenNotice(allHiddenCount, groupField.displayName).link}
              </button>
            )}
          </p>
        )}
      </div>
      {/* #755 — the board otherwise never advances past its first page: no
          affordance meant every column count (and hide_empty_groups) was
          permanently wrong past 100 records, not just transiently. Same
          "Load more" idiom list-view.tsx already uses, so reaching "fully
          loaded" (and the plain count/hide-empty behavior that unlocks) works
          identically on both surfaces. */}
      {records.hasNextPage && (
        <div className="shrink-0 border-t border-border-default px-4 py-2">
          <button
            className="rounded px-2 py-1 text-body text-info hover:bg-hover"
            onClick={() => void records.fetchNextPage()}
            disabled={records.isFetchingNextPage}
          >
            {records.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
      </div>
      <DragOverlay>
        {dragging && (
          <Card row={dragging} cardFields={cardFields} size={config.card_size ?? 'medium'} memberNames={memberNames} memberImages={memberImages} overlay />
        )}
      </DragOverlay>
    </DndContext>
  );
}

export type CardSize = 'small' | 'medium' | 'large';

function BoardColumn({
  column,
  hasMore,
  trueCount,
  cardFields,
  size,
  memberNames,
  memberImages,
  readOnly,
  dragDisabled,
  onHide,
  onOpen,
  onAdd,
}: {
  column: { id: string; label: string; color: string; icon?: string | null; category?: StateCategory | null; rows: RecordRow[] };
  /** #755 — while more pages remain unloaded, this column's row count can only
   *  ever be a lower bound; the header must say so rather than read as final. */
  hasMore: boolean;
  /** #750/#784 — the real total from the aggregate endpoint, when it has
   * loaded; falls back to `groupCountLabel`'s loaded-count reading until then
   * (or if the query errors), never a wrong number in place of a slow one. */
  trueCount?: number;
  cardFields: Field[];
  size: CardSize;
  memberNames: Map<string, string>;
  memberImages?: Map<string, string | null>;
  readOnly: boolean;
  /** #499 — separate from `readOnly`: a text/lookup-grouped board has full
   * write access otherwise, it just can never move a card between columns. */
  dragDisabled: boolean;
  /** #1162 — set only when this viewer may hide this column (see `canHideBoardColumn`); no menu otherwise. */
  onHide?: () => void;
  onOpen: (row: RecordRow, event: MouseEvent) => void;
  onAdd: () => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `col:${column.id}` });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        // MN-230d: a fixed 288px column is near full-bleed on a 375px phone with
        // no room to see the next column; 85vw keeps one primary column visible
        // with a peek of the next, `md:w-[258px]` restores the desktop width.
        // #994 — the prototype's `.col`: 258px wide and BARE (no tinted box, no border), a 7px gap between the header and
        // the cards. The drop target is still this element, so while a card is over it the column gets the ring.
        // h-full: the bare column is the drop target, so it spans the board's height — a card can be dropped anywhere in
        // its lane, not only on the strip its cards happen to cover.
        'flex h-full w-[85vw] shrink-0 flex-col gap-[7px] max-md:snap-start md:w-[258px]',
        isOver && 'rounded-[var(--radius-card)] outline outline-2 outline-offset-4 outline-[var(--primary-text)]',
      )}
    >
      <div className="flex items-center justify-between px-[3px]">
        <span className="flex items-center gap-[7px] text-label font-bold text-ink">
          {/* #215: the option's icon where it has one, the colour dot otherwise.
              Not both — two markers for one option reads as two things. The icon
              is tinted with the option's colour so the header still carries the
              same colour cue the dot gave. */}
          {column.icon ? (
            <span className="flex items-center" style={{ color: column.color }}>
              <OptionIcon icon={column.icon} />
            </span>
          ) : column.category ? (
            <StateGlyph category={column.category} color={column.color} size={13} />
          ) : (
            <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: column.color }} />
          )}
          {column.label}
          <span className="font-semibold tabular-nums text-faint">
            {trueCount !== undefined ? trueCount : groupCountLabel(column.rows.length, hasMore)}
          </span>
        </span>
        <span className="flex items-center gap-0.5">
          {onHide && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Column actions for ${column.label}`}
                  data-column-menu={column.id}
                  /* #1162/#900 — rests at --faint and darkens on hover/focus/open; never hover-only. */
                  className={HEADER_MENU_TRIGGER}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={onHide}>
                  <EyeOff className="h-3.5 w-3.5" /> Hide column
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {!readOnly && (
            <button onClick={onAdd} className={HEADER_ADD_BUTTON} title="Add card">
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </span>
      </div>
      <div className="flex min-h-10 flex-1 flex-col gap-[7px] overflow-y-auto">
        {column.rows.map((row) => (
          <DraggableCard
            key={row.id}
            row={row}
            cardFields={cardFields}
            size={size}
            memberNames={memberNames} memberImages={memberImages}
            disabled={readOnly || dragDisabled}
            onOpen={(e) => onOpen(row, e)}
          />
        ))}
      </div>
    </div>
  );
}

function DraggableCard({
  row,
  cardFields,
  size,
  memberNames,
  memberImages,
  disabled,
  onOpen,
}: {
  row: RecordRow;
  cardFields: Field[];
  size: CardSize;
  memberNames: Map<string, string>;
  memberImages?: Map<string, string | null>;
  disabled: boolean;
  onOpen: (event: MouseEvent) => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: row.id,
    disabled,
  });
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      className={cn(isDragging && 'opacity-40')}
      onClick={onOpen}
    >
      <Card row={row} cardFields={cardFields} size={size} memberNames={memberNames} memberImages={memberImages} />
    </div>
  );
}

const SIZE_STYLES: Record<CardSize, { pad: string; title: string; clamp: string; gap: string }> = {
  small: { pad: 'p-2', title: 'text-label', clamp: 'line-clamp-1', gap: 'gap-1' },
  // #994 — the prototype's `.ccard`: 9px / 10px padding.
  medium: { pad: 'px-2.5 py-[9px]', title: 'text-body', clamp: 'line-clamp-2', gap: 'gap-1.5' },
  large: { pad: 'p-3', title: 'text-body', clamp: 'line-clamp-3', gap: 'gap-2' },
};

/** The warm palette (option colors), used to give each card field its own stable hue. */
const TRIANGLE_PALETTE = ['gold', 'orange', 'red', 'pink', 'purple', 'blue', 'teal', 'green', 'brown'] as const;
function fieldColor(fieldId: string): string {
  let hash = 0;
  for (let i = 0; i < fieldId.length; i++) hash = (hash * 31 + fieldId.charCodeAt(i)) >>> 0;
  return OPTION_COLORS[TRIANGLE_PALETTE[hash % TRIANGLE_PALETTE.length]!]!;
}

/** The signature colored triangle marker (▸) before a value chip. */
function Triangle({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="shrink-0"
      style={{
        width: 0,
        height: 0,
        borderTop: '3.5px solid transparent',
        borderBottom: '3.5px solid transparent',
        borderLeft: `6px solid ${color}`,
      }}
    />
  );
}

export function Card({
  row,
  cardFields,
  size,
  memberNames,
  memberImages,
  overlay = false,
  cover,
}: {
  row: RecordRow;
  cardFields: Field[];
  size: CardSize;
  memberNames: Map<string, string>;
  memberImages?: Map<string, string | null>;
  overlay?: boolean;
  /** #391 — the attachment field a gallery card draws its image from. */
  cover?: { field: Field; ws: string; db: string };
}) {
  const s = SIZE_STYLES[size];
  const chips = cardFields
    .map((field) => ({ field, value: fieldValue(row, field) }))
    .filter(({ value }) => !(value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)));

  const agencyEdge = useAgencyEdge(row.last_ai_change_at); // #1205
  return (
    <div
      title={agencyEdge?.title}
      className={cn(
        'cursor-pointer rounded-[var(--radius-card)] border border-border-default bg-card hover:border-border-strong',
        s.pad,
        agencyEdge?.className,
        /* #631 — `overlay` is the cursor-following ghost, NOT a dragged-in-place
           row, which is what --shadow-lifted already names ("something detached
           from the page: the <DragPreview> ghosts that follow the cursor"). This
           was the fifth such ghost and the only one still on a literal, because
           it predates DragPreview. #409's comment claims DragPreview "matches
           board-view"; it did not (4px/12px at 0.15 vs 8px/24px at 0.25). Now it
           does. */
        overlay && 'shadow-[var(--shadow-lifted)]',
      )}
    >
      <CardCover row={row} cover={cover} />
      <p className={cn(RECORD_TITLE_WEIGHT, 'text-ink', s.title, s.clamp, 'leading-[1.4]!')}>{row.title || 'Untitled'}</p>
      {chips.length > 0 && (
        <div className={cn('mt-[7px] flex flex-wrap items-center', s.gap)}>
          {chips.map(({ field, value }) => (
            <CardFieldChip
              key={field.id}
              field={field}
              value={value}
              memberNames={memberNames}
              memberImages={memberImages}
              surface="card"
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The gallery card image (#391) — the FIRST file in the chosen attachment field.
 *
 * Renders nothing at all when there is no cover field, no value, or the first
 * file has no thumbnail. A placeholder box on every card in a gallery that has
 * not chosen a cover field would be worse than the absence it advertises, and a
 * non-image attachment (a PDF, a zip) has no thumbnail to show — `has_thumbnail`
 * is projected precisely so the card can ask before it renders an <img> that
 * would break.
 */
function CardCover({
  row,
  cover,
}: {
  row: RecordRow;
  cover?: { field: Field; ws: string; db: string };
}) {
  if (!cover) return null;
  const alt = row.title || 'Untitled';
  // #825 — a URL/text field holds the image's address itself.
  if (isUrlCoverField(cover.field)) {
    const url = coverImageUrl(row.values[cover.field.apiName]);
    return url ? <UrlCoverImage key={url} src={url} alt={alt} /> : null;
  }
  const files = row.values[cover.field.apiName];
  const first = Array.isArray(files) ? (files[0] as { id?: string; has_thumbnail?: boolean } | undefined) : undefined;
  if (!first?.id || !first.has_thumbnail) return null;
  return (
    <img
      /* API_URL, not a relative path: the web app and the API are different
         origins in dev, and a relative src silently resolves against the web
         server — the image 404s and the card shows an empty box. Matches how
         AttachmentsStrip builds its thumbnail URLs. */
      src={`${API_URL}/api/v1/workspaces/${cover.ws}/databases/${cover.db}/records/${row.id}/attachments/${first.id}/thumbnail`}
      /* #754 — was alt="", correct for a DECORATIVE image but not here: on a
         gallery card the picture is the content (that's the reason to choose
         the view), so a screen-reader user got nothing from the card's main
         element. Simplest defensible choice per #754 AC2: both board and
         gallery cards get the title, rather than the component taking a
         per-caller distinction neither ticket asked for. */
      alt={alt}
      loading="lazy"
      className={COVER_IMG_CLASS}
    />
  );
}

const COVER_IMG_CLASS = 'mb-2 aspect-[4/3] w-full rounded-[calc(var(--radius-card)-2px)] object-cover';

/**
 * #825 — a cover read from a URL. A text/URL field is not guaranteed to hold an
 * image, so a failed load falls back to this CARD's no-cover rendering (nothing
 * at all, exactly what a card with no value shows) rather than a broken-image
 * icon. State is per card: one bad URL cannot blank the gallery. The caller keys
 * this by `src`, so editing the URL gets a fresh attempt.
 */
function UrlCoverImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} className={COVER_IMG_CLASS} />;
}

/** One field value on a card: self-colored types render their own chip; everything
 * else gets a muted pill with the field's stable colored triangle (MN-089). */
/**
 * #765 — the permanent record number badge, shared by list and feed (the only
 * two views that still render it inline — board/calendar/gallery never show
 * it at all, per #702). #1275 item 3: it writes the bare figure, the way the
 * table's "ID" column does, so the four views say a record's number one way.
 * (Mentions, relation chips and the record page header still write "#N";
 * they are not one of the four views and are left for a product call.)
 * This is the one definition of the glyph, not of the layout: callers still
 * own their slot's width (`className`), since that genuinely differs (a fixed
 * gutter slot vs. an inline footer item).
 *
 * `table-view.tsx`'s own gutter is deliberately NOT a third caller: since
 * #739 it shows a different concept entirely — the view-relative row INDEX
 * (1, 2, 3…), never stored, never hideable — while the permanent number lives
 * in an ordinary "ID" column there instead. Unifying markup across a concept
 * that split in two would be the wrong fix, not a missed case.
 */
export function RecordNumberBadge({ number, className }: { number: number; className?: string }) {
  /* #1275 item 3 — the number is written ONE way on every view: the bare figure, 10px faint, which is how the table's ID
     column draws it (header "ID", cells plain). The list and the feed used to write "#4" at 13px / 11px. The size is
     the badge's own, so a caller passes only the width of its slot. */
  return <span className={cn('tabular-nums text-micro text-faint', className)}>{number}</span>;
}

export function CardFieldChip({
  field,
  value,
  memberNames,
  memberImages,
  status,
  surface = 'row',
}: {
  field: Field;
  value: unknown;
  memberNames: Map<string, string>;
  memberImages?: Map<string, string | null>;
  /**
   * #1275 item 4 — `card` is the board / gallery card's meta row: people are an 18px initials avatar (the full name on
   * hover, the Avatar's own title) and a date is a glyph with a 10px muted figure. `row` (default) is the list and the
   * feed, which have a row's width to name people in: the name pill and the body-size date stay. Both draw through the
   * shared `ui/avatar` and CellDisplay controls.
   */
  surface?: 'card' | 'row';
  /** #1115 — the row's state (or the group's), so a percent draws that state's glyph (a pie while in progress) in its colour. */
  status?: { color: string; category?: StateCategory | null };
}) {
  if (field.type === 'select' || field.type === 'multi_select' || field.type === 'workflow') {
    return <CellDisplay field={field} value={value} memberNames={memberNames} memberImages={memberImages} />;
  }
  if (field.type === 'user' && surface === 'card') {
    const ids = Array.isArray(value) ? (value as string[]) : [String(value)];
    return (
      <span className="inline-flex items-center -space-x-1">
        {ids.map((id) => (
          <Avatar key={id} userId={id} name={memberNames.get(id) ?? '?'} image={memberImages?.get(id)} size={18} />
        ))}
      </span>
    );
  }
  if (field.type === 'user') {
    const ids = Array.isArray(value) ? (value as string[]) : [String(value)];
    return (
      <span className="inline-flex items-center gap-1">
        {ids.map((id) => (
          <span
            key={id}
            className="inline-flex items-center gap-1 rounded-full bg-hover px-1.5 py-0.5 text-meta text-ink-secondary"
          >
            <Avatar userId={id} name={memberNames.get(id) ?? '?'} image={memberImages?.get(id)} size={16} />
            <span className="max-w-24 truncate">{memberNames.get(id) ?? '—'}</span>
          </span>
        ))}
      </span>
    );
  }
  if (field.type === 'checkbox') {
    /* #812 — a card is not a form: a boolean reads as a chip, drawn by the shared
       CellDisplay glyph, and only when true (the field name says what is true).
       An unticked box on a card was an inert control that looked tickable. */
    if (value !== true) return null;
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-hover px-1.5 py-0.5 text-meta text-ink-secondary">
        <CellDisplay field={field} value={value} memberNames={memberNames} memberImages={memberImages} />
        {field.displayName}
      </span>
    );
  }

  // #1275 item 4 — a date on a card is meta, not content: a calendar glyph and a 10px muted figure (CellDisplay's
  // `compact` date), so it no longer outweighs the label chip beside it. The FORMAT is not touched here (item 5).
  if (field.type === 'date' && surface === 'card') {
    return (
      <span className="inline-flex items-center gap-1 text-muted">
        <CalendarDays className="h-2.5 w-2.5 shrink-0" aria-hidden />
        <CellDisplay field={field} value={value} memberNames={memberNames} memberImages={memberImages} compact />
      </span>
    );
  }

  // #281: relation references get the shared outline-only chip (same shape as
  // table/record-page relation chips) instead of the field-hued triangle pill below
  // — a relation isn't a category, so it shouldn't borrow the category-hue system.
  if (field.type === 'relation') {
    const links = (value as LinkChip[]) ?? [];
    return (
      <>
        {links.map((chip) => (
          <RelationChip
            key={chip.id}
            title={chip.title}
            className="max-w-32"
            color={databaseColor(field.relation?.target_database_color, field.relation?.target_database_id)}
          />
        ))}
      </>
    );
  }

  // #1115 — a number is a quantity, not a category: it reads as a plain tabular figure
  // rather than a field-hued pill. A percent (the one rule cell-text.ts's isPercentField
  // states, shared with the record page's bar) also draws the state glyph with the percent
  // as its pie, so a list of projects scans like a progress report (Issues · 95%).
  if (field.type === 'number' || field.type === 'formula' || field.type === 'rollup') {
    const n = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(n)) {
      const percent = isPercentField(field);
      return (
        <span className="inline-flex items-center gap-1.5 tabular-nums text-body text-ink-secondary">
          {percent && <StateGlyph category={status?.category ?? null} color={status?.color} percent={n} size={15} />}
          {/* A percent keeps a fixed slot after its glyph, so glyphs line up down a column instead of drifting with the digits. */}
          <span className={percent ? 'inline-block w-10 text-left' : undefined}>{field.type === 'rollup' ? formatRollupNumber(field, n) : formatNumberValue(field, value)}</span>
        </span>
      );
    }
  }

  // #1115 — text is a value, not a category: an identifier such as SF-521 or a person's
  // name reads as plain secondary text, not a field-hued pill.
  if (field.type === 'text') {
    return <span className="truncate text-body text-ink-secondary">{String(value)}</span>;
  }

  const color = fieldColor(field.id);
  const pill = 'inline-flex max-w-full items-center gap-1 rounded-full bg-hover px-1.5 py-0.5 text-meta text-ink-secondary';
  return (
    <span className={pill}>
      <Triangle color={color} />
      <span className="max-w-40 truncate">
        <CellDisplay field={field} value={value} memberNames={memberNames} memberImages={memberImages} />
      </span>
    </span>
  );
}
