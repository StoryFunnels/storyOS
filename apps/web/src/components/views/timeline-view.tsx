'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useRouter } from 'next/navigation';
import { CalendarRange } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '@/lib/use-media-query';
import { PHONE_NAME_MIN, PHONE_PINNED_SHARE, idFreezesOnPhone } from '../table-view/phone-table';
import { formatDayLabel } from '@/lib/format';
import { Select } from '@/components/ui/select';
import { recordHref, recordSegment } from '@/lib/records';
import { useOpenRecord } from '@/components/entity/split-panel-context';
import { CellDisplay, fieldValue, isDateField, isSystemDate, optionColor } from '../table-view/cells';
import { useDatabase, useMembers, useRecordCount, useRecordMutations, useRecordsInfinite } from '../table-view/use-table-data';
import type { Field, RecordRow } from '../table-view/use-table-data';
import { activeFilterNode, andFilterNodes } from './filter-config';
import type { FilterNode, ViewConfig } from './use-view-state';
import { queryBodyFromConfig } from './use-view-state';
import { useViewSearch } from './view-search';
import type { DragKind } from './timeline-math';
import {
  applyDrag,
  clampDragDelta,
  dependencyEdges,
  dragValuesToPersist,
  pxToDeltaDays,
  slippageDays,
  slippageLabel,
} from './timeline-math';
import { ViewQueryError } from './query-error';

const DAY = 86_400_000;
type Zoom = 'day' | 'week' | 'month' | 'quarter';

/** px-per-day + padding (days) per zoom level. */
const ZOOM: Record<Zoom, { px: number; label: string; pad: number }> = {
  day: { px: 30, label: 'Day', pad: 4 },
  week: { px: 13, label: 'Week', pad: 10 },
  month: { px: 4, label: 'Month', pad: 40 },
  quarter: { px: 1.8, label: 'Quarter', pad: 120 },
};

const ROW_H = 40;
const HEADER_H = 46; // two-tier axis header
const MIN_COL = 72;
const MAX_COL = 640;

function defaultColW(field: Field): number {
  if (field.type === 'title') return 240;
  if (field.type === 'select' || field.type === 'workflow' || field.type === 'multi_select' || field.type === 'relation') return 168;
  return 150;
}

/** Parse a date/datetime cell to an integer UTC day-number, or null. */
function toDay(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value.length <= 10 ? `${value}T00:00:00Z` : value);
  return Number.isNaN(d.getTime()) ? null : Math.floor(d.getTime() / DAY);
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const utcDay = (y: number, m: number, d = 1) => Math.floor(Date.UTC(y, m, d) / DAY);

interface Seg {
  left: number;
  width: number;
  label: string;
  key: string;
}

/** Axis header segment builders — each returns absolutely-positioned bands. */
function monthSegs(min: number, max: number, px: number, withYear: boolean): Seg[] {
  const out: Seg[] = [];
  const d = new Date(min * DAY);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  while (utcDay(y, m) <= max) {
    const first = utcDay(y, m);
    const next = utcDay(y, m + 1);
    const s = Math.max(first, min);
    const e = Math.min(next - 1, max);
    out.push({
      left: (s - min) * px,
      width: (e - s + 1) * px,
      label: formatDayLabel(new Date(Date.UTC(y, m, 1)), withYear ? 'monthYear' : 'month', { utc: true }),
      key: `${y}-${m}`,
    });
    m++;
    if (m > 11) { m = 0; y++; }
  }
  return out;
}

function yearSegs(min: number, max: number, px: number): Seg[] {
  const out: Seg[] = [];
  let y = new Date(min * DAY).getUTCFullYear();
  while (utcDay(y, 0) <= max) {
    const first = utcDay(y, 0);
    const next = utcDay(y + 1, 0);
    const s = Math.max(first, min);
    const e = Math.min(next - 1, max);
    out.push({ left: (s - min) * px, width: (e - s + 1) * px, label: String(y), key: String(y) });
    y++;
  }
  return out;
}

function daySegs(min: number, max: number, px: number): Seg[] {
  const out: Seg[] = [];
  for (let day = min; day <= max; day++) {
    out.push({ left: (day - min) * px, width: px, label: String(new Date(day * DAY).getUTCDate()), key: String(day) });
  }
  return out;
}

function weekSegs(min: number, max: number, px: number): Seg[] {
  const out: Seg[] = [];
  const offset = (new Date(min * DAY).getUTCDay() + 6) % 7; // days since Monday
  let day = min - offset;
  while (day <= max) {
    const s = Math.max(day, min);
    const e = Math.min(day + 6, max);
    out.push({
      left: (s - min) * px,
      width: (e - s + 1) * px,
      label: formatDayLabel(new Date(s * DAY), 'monthDay', { utc: true }),
      key: String(day),
    });
    day += 7;
  }
  return out;
}

function quarterSegs(min: number, max: number, px: number): Seg[] {
  const out: Seg[] = [];
  const d = new Date(min * DAY);
  let y = d.getUTCFullYear();
  let q = Math.floor(d.getUTCMonth() / 3);
  while (utcDay(y, q * 3) <= max) {
    const first = utcDay(y, q * 3);
    const next = utcDay(y, q * 3 + 3);
    const s = Math.max(first, min);
    const e = Math.min(next - 1, max);
    out.push({ left: (s - min) * px, width: (e - s + 1) * px, label: `Q${q + 1}`, key: `${y}-${q}` });
    q++;
    if (q > 3) { q = 0; y++; }
  }
  return out;
}

/**
 * Timeline view (#220 redesign): records laid out as bars/milestones on a
 * zoomable horizontal axis, with a configurable left field panel (columns beside
 * the bars) that honors the view's hidden-fields control. Single-date records
 * render as milestone diamonds; a "today" marker spans the canvas.
 */
export function TimelineView({
  ws,
  db,
  config,
  readOnly,
  onPatch,
  personalFilter,
}: {
  ws: string;
  db: string;
  config: ViewConfig;
  readOnly: boolean;
  onPatch: (updates: Partial<ViewConfig>) => void;
  /** #259 — narrows this view's results for the current viewer only. */
  personalFilter?: FilterNode;
}) {
  const database = useDatabase(ws, db);
  const router = useRouter();
  // #199 — the shared split/navigate decision, identical on every surface.
  const openRecord = useOpenRecord('swap');
  const { updateRecord } = useRecordMutations(ws, db);
  const search = useViewSearch(db);
  const queryBody = useMemo(
    () => ({ ...queryBodyFromConfig(config, personalFilter, search), limit: 200 }),
    [config, personalFilter, search],
  );
  const records = useRecordsInfinite(ws, db, queryBody);
  const rows = useMemo(() => (records.data?.pages ?? []).flatMap((p) => p.data), [records.data]);

  const members = useMembers(ws, true);
  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((m) => [m.user.id, m.user.name])),
    [members.data],
  );
  const memberImages = useMemo(
    () => new Map((members.data ?? []).map((m) => [m.user.id, m.user.image])),
    [members.data],
  );

  const [zoom, setZoom] = useState<Zoom>('week');
  const px = ZOOM[zoom].px;

  const fields = database.data?.fields ?? [];
  const dateFields = useMemo(() => fields.filter((f) => isDateField(f)), [fields]);
  const startField = fields.find((f) => f.id === config.start_date_field_id && isDateField(f));
  const endField = fields.find((f) => f.id === config.end_date_field_id && isDateField(f));
  // #757 — created_at/updated_at pass isDateField (MN-150: usable anywhere a date
  // is) but are system-managed and read_only server-side. isSystemDate is the
  // paired check; using isDateField alone to gate a WRITE (as opposed to display)
  // is exactly the bug this ticket fixes.
  const startIsSystemDate = startField ? isSystemDate(startField.type) : false;
  /* #227 — the optional baseline (planned) pair. Independent of the primary pair;
     dragging a bar rewrites only the primary dates, so the baseline stays put and
     the comparison remains meaningful. */
  const baselineStartField = fields.find(
    (f) => f.id === config.baseline_start_date_field_id && isDateField(f),
  );
  const baselineEndField = fields.find(
    (f) => f.id === config.baseline_end_date_field_id && isDateField(f),
  );
  const colorField = fields.find(
    (f) => f.id === config.color_by_field_id && (f.type === 'select' || f.type === 'workflow'),
  );

  // Left-panel columns: title always, plus every non-hidden field (mirrors the
  // table view's "Hide fields" semantics; the toolbar writes hidden_field_ids).
  const isPhone = useMediaQuery('(max-width: 767px)');
  const [viewportW, setViewportW] = useState(390);
  useEffect(() => {
    const read = () => setViewportW(window.innerWidth);
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, []);
  const allLeftFields = useMemo(
    () => fields.filter((f) => f.type === 'title' || (!config.hidden_field_ids.includes(f.id) && f.type !== 'created_by')),
    [fields, config.hidden_field_ids],
  );
  /* Ticket #1552: on a phone the frozen list takes at most about half the screen (the table's limit, ticket #1546), so the bars are
     on screen without swiping. Only Name is frozen, and the ID with it while Name still keeps about 140px; the other columns are not
     drawn here (they stay in the table). Long names end in an ellipsis. */
  const phoneCap = Math.floor(viewportW * PHONE_PINNED_SHARE);
  const PHONE_ID_W = 52;
  const phoneIdFrozen = idFreezesOnPhone({ viewportWidth: viewportW, gutterW: 0, idW: PHONE_ID_W });
  const leftFields = useMemo(
    () => (isPhone ? allLeftFields.filter((f) => f.type === 'title' || (f.type === 'id' && phoneIdFrozen)) : allLeftFields),
    [isPhone, allLeftFields, phoneIdFrozen],
  );

  // Column widths: live draft during a resize drag, persisted to config on drop.
  const [draftW, setDraftW] = useState<Record<string, number>>({});
  const phoneColW = (f: Field) => (f.type === 'id' ? PHONE_ID_W : Math.max(PHONE_NAME_MIN, phoneCap - (phoneIdFrozen ? PHONE_ID_W : 0)));
  const colW = (f: Field) => (isPhone ? phoneColW(f) : Math.round(draftW[f.id] ?? config.column_widths[f.id] ?? defaultColW(f)));
  const panelWidth = leftFields.reduce((a, f) => a + colW(f), 0);

  function beginResize(id: string, startW: number, clientX: number) {
    const move = (ev: PointerEvent) => {
      setDraftW((prev) => ({ ...prev, [id]: clamp(startW + (ev.clientX - clientX), MIN_COL, MAX_COL) }));
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const w = Math.round(clamp(startW + (ev.clientX - clientX), MIN_COL, MAX_COL));
      setDraftW((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      onPatch({ column_widths: { ...config.column_widths, [id]: w } });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  /* #227 — baseline spans by record id. A record missing the baseline pair simply
     has no entry and renders its primary bar alone, rather than being dropped or
     drawn against a fabricated zero-length baseline. */
  const baselineById = useMemo(() => {
    const map = new Map<string, { start: number; end: number }>();
    if (!baselineStartField) return map;
    for (const row of rows) {
      const start = toDay(fieldValue(row, baselineStartField));
      if (start === null) continue;
      const rawEnd = baselineEndField ? toDay(fieldValue(row, baselineEndField)) : null;
      map.set(row.id, { start, end: rawEnd !== null && rawEnd > start ? rawEnd : start });
    }
    return map;
  }, [rows, baselineStartField, baselineEndField]);

  // Bars: a record with no primary start still gets placed if it has a baseline
  // (actual) pair — #227's symmetric-handling decision, mirroring the primary-only
  // case this always supported. `fromBaseline` marks that shape so rendering draws
  // it in the solid/primary style (there's nothing to compare it against) and
  // skips the dashed comparison overlay a baseline entry would otherwise trigger.
  // A record with no end (or end <= start) is a single-day milestone, not a bar.
  const bars = useMemo(() => {
    const out: Array<{ row: RecordRow; start: number; end: number; milestone: boolean; fromBaseline: boolean }> = [];
    for (const row of rows) {
      const primaryStart = startField ? toDay(fieldValue(row, startField)) : null;
      if (primaryStart !== null) {
        const rawEnd = endField ? toDay(fieldValue(row, endField)) : null;
        const end = rawEnd !== null && rawEnd > primaryStart ? rawEnd : primaryStart;
        out.push({ row, start: primaryStart, end, milestone: end <= primaryStart, fromBaseline: false });
        continue;
      }
      const base = baselineById.get(row.id);
      if (!base) continue;
      out.push({ row, start: base.start, end: base.end, milestone: base.end <= base.start, fromBaseline: true });
    }
    return out;
  }, [rows, startField, endField, baselineById]);

  /*
   * #791 (T2) — this notice's SHAPE was already right ("N records without a
   * Due Date are hidden," only shown when N > 0 — exactly what #753 asks the
   * calendar to copy). But the number was `rows.length - bars.length`: the
   * LOADED page (`limit: 200` above), not the database. On a 740-record
   * table this undercounts exactly the way #755 already fixed for the board
   * and the list — being the good example on shape didn't exempt it on scope.
   * Server-computed via the same is_empty aggregate #753/#754 use elsewhere:
   * a record is undated when NEITHER the primary start NOR the baseline
   * start is set (#227's "narrowed to rows with NEITHER pair" rule, unchanged
   * — just counted correctly now).
   */
  const undatedFilter = useMemo(() => {
    if (!startField) return undefined;
    const active = andFilterNodes(activeFilterNode(config.filters), personalFilter);
    const clauses: unknown[] = active ? [active] : [];
    clauses.push({ field: startField.apiName, op: 'is_empty' });
    if (baselineStartField) clauses.push({ field: baselineStartField.apiName, op: 'is_empty' });
    return { and: clauses };
  }, [startField, baselineStartField, config.filters, personalFilter]);
  const undatedCountQuery = useRecordCount(ws, db, undatedFilter, Boolean(startField), search);
  const undated = startField ? (undatedCountQuery.data ?? 0) : 0;

  const today = Math.floor(Date.now() / DAY);
  const range = useMemo(() => {
    const pad = ZOOM[zoom].pad;
    if (bars.length === 0) return { min: today - pad, max: today + pad };
    // #227 — baseline spans widen the axis too; a planned range outside the actual
    // one would otherwise render off-screen with no hint it existed.
    const baselines = [...baselineById.values()];
    const min = Math.min(...bars.map((b) => b.start), ...baselines.map((b) => b.start), today);
    const max = Math.max(...bars.map((b) => b.end), ...baselines.map((b) => b.end), today);
    return { min: min - pad, max: max + pad };
  }, [bars, zoom, today, baselineById]);

  const axisWidth = (range.max - range.min + 1) * px;

  // Dependency lines (#245): relation fields are user-configured, so these are
  // looked up by api_name (== slugify(display name)) rather than assumed present.
  const blockedByField = fields.find((f) => f.type === 'relation' && f.apiName === 'blocked_by');
  const blockerForField = fields.find((f) => f.type === 'relation' && f.apiName === 'blocker_for');

  // Drag-to-reschedule/resize (#245): only local visual state changes while a
  // drag is in progress — the write happens once, on pointerup.
  const [drag, setDrag] = useState<{ id: string; kind: DragKind; deltaDays: number } | null>(null);
  const didDragRef = useRef(false);

  const displayBars = useMemo(() => {
    if (!drag) return bars;
    return bars.map((b) => {
      if (b.row.id !== drag.id) return b;
      const { start, end } = applyDrag(b, drag.kind, drag.deltaDays);
      return { ...b, start, end, milestone: end <= start };
    });
  }, [bars, drag]);

  const canvasHeight = HEADER_H + bars.length * ROW_H;
  const barGeom = useMemo(() => {
    const map = new Map<string, { x1: number; x2: number; y: number }>();
    displayBars.forEach((b, i) => {
      const y = HEADER_H + i * ROW_H + ROW_H / 2;
      const x = (b.start - range.min) * px;
      if (b.milestone) {
        const cx = x + px / 2;
        map.set(b.row.id, { x1: cx, x2: cx, y });
      } else {
        const width = Math.max(px, (b.end - b.start + 1) * px);
        map.set(b.row.id, { x1: x, x2: x + width, y });
      }
    });
    return map;
  }, [displayBars, range.min, px]);

  const depEdges = useMemo(
    () => dependencyEdges(bars.map((b) => b.row), blockedByField?.apiName, blockerForField?.apiName),
    [bars, blockedByField, blockerForField],
  );

  /** Start a bar move/resize drag; commits once on release via updateRecord. */
  function startBarPointer(
    e: ReactPointerEvent,
    bar: { row: RecordRow; start: number; end: number },
    kind: DragKind,
  ) {
    if (readOnly || !startField || startIsSystemDate) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const threshold = 3;
    let active = false;
    let delta = 0;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (!active) {
        if (Math.abs(dx) < threshold && Math.abs(ev.clientY - startY) < threshold) return;
        active = true;
        didDragRef.current = true;
      }
      delta = clampDragDelta(kind, pxToDeltaDays(dx, px), bar.start, bar.end);
      setDrag({ id: bar.row.id, kind, deltaDays: delta });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setDrag(null);
      if (!active || delta === 0) return;
      const startVal = fieldValue(bar.row, startField);
      const endVal = endField ? fieldValue(bar.row, endField) : null;
      const persisted = dragValuesToPersist(
        kind,
        delta,
        typeof startVal === 'string' ? startVal : null,
        typeof endVal === 'string' ? endVal : null,
      );
      const values: Record<string, unknown> = {};
      if (persisted.start !== undefined) values[startField.apiName] = persisted.start;
      if (persisted.end !== undefined && endField) values[endField.apiName] = persisted.end;
      if (Object.keys(values).length > 0) updateRecord.mutate({ rec: bar.row.id, values });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  const primary = useMemo(
    () => (zoom === 'month' || zoom === 'quarter' ? yearSegs(range.min, range.max, px) : monthSegs(range.min, range.max, px, true)),
    [zoom, range.min, range.max, px],
  );
  const secondary = useMemo(() => {
    if (zoom === 'day') return daySegs(range.min, range.max, px);
    if (zoom === 'week') return weekSegs(range.min, range.max, px);
    if (zoom === 'month') return monthSegs(range.min, range.max, px, false);
    return quarterSegs(range.min, range.max, px);
  }, [zoom, range.min, range.max, px]);

  // Keep "today" in view on mount and whenever the zoom reflows the axis.
  const scroller = useRef<HTMLDivElement>(null);
  function scrollToToday() {
    const el = scroller.current;
    if (!el) return;
    el.scrollLeft = Math.max(0, (today - range.min) * px - (isPhone ? 60 : 140));
  }
  useEffect(() => {
    scrollToToday();
  }, [zoom, range.min, axisWidth]);

  if (database.isLoading) return <p className="p-6 text-sm text-muted">Loading…</p>;

  // Degenerate state (#220 headline fix): never collapse into one column.
  if (!startField) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="flex max-w-sm flex-col items-center gap-3 text-center">
          {/* #706 — the only --text-faint left in this file, and deliberately.
              An icon is a non-text graphic, judged at 3:1, which faint clears;
              icon-only sites are explicitly out of scope for the sweep. */}
          <CalendarRange className="h-8 w-8 text-faint" />
          {dateFields.length === 0 ? (
            <>
              <p className="text-sm font-medium text-ink">This database has no date field</p>
              <p className="text-body text-muted">
                Add a Start (and optional Due) date field to the database, then choose it here to lay records out on a
                timeline.
              </p>
            </>
          ) : readOnly ? (
            <>
              <p className="text-sm font-medium text-ink">Timeline not configured</p>
              <p className="text-body text-muted">No start-date field has been chosen for this timeline yet.</p>
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-ink">Choose the dates to lay out</p>
              <p className="text-body text-muted">Pick which date field starts each bar, and optionally one that ends it.</p>
              <div className="mt-1 flex flex-col gap-2 text-left">
                <label className="flex items-center justify-between gap-3 text-body text-ink">
                  <span className="text-muted">Start date</span>
                  <Select
                    size="sm"
                    value=""
                    onChange={(e) => e.target.value && onPatch({ start_date_field_id: e.target.value })}
                  >
                    <option value="">Select a field…</option>
                    {dateFields.map((f) => (
                      <option key={f.id} value={f.id}>{f.displayName}</option>
                    ))}
                  </Select>
                </label>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // #346 — a rejected query must never render as an empty view. Placed after every
  // hook so the early return cannot change hook order.
  if (records.isError) return <ViewQueryError error={records.error} onRetry={() => void records.refetch()} />;
  return (
    <div className="flex h-full flex-col">
      {/* Controls: zoom, date-field selectors, today */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border-default px-3 py-1.5">
        <span className="mr-1 text-label text-muted">Zoom</span>
        {(['day', 'week', 'month', 'quarter'] as const).map((z) => (
          <button
            key={z}
            onClick={() => setZoom(z)}
            className={cn(
              'rounded px-2 py-0.5 text-label',
              zoom === z ? 'bg-active font-medium text-ink' : 'text-muted hover:bg-hover',
            )}
          >
            {ZOOM[z].label}
          </button>
        ))}

        <div className="mx-1 h-4 w-px bg-border-default" />
        <button
          onClick={scrollToToday}
          className="rounded px-2 py-0.5 text-label text-muted hover:bg-hover hover:text-ink"
        >
          Today
        </button>

        {!readOnly && (
          <div className="ml-auto flex items-center gap-1.5">
            <label className="flex items-center gap-1 text-label text-muted">
              Start
              <select
                className="h-6 rounded border border-border-default bg-card px-1 text-label text-ink"
                value={startField.id}
                onChange={(e) => onPatch({ start_date_field_id: e.target.value })}
              >
                {dateFields.map((f) => (
                  <option key={f.id} value={f.id}>{f.displayName}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1 text-label text-muted">
              End
              <select
                className="h-6 rounded border border-border-default bg-card px-1 text-label text-ink"
                value={endField?.id ?? ''}
                onChange={(e) => onPatch({ end_date_field_id: e.target.value || undefined })}
              >
                <option value="">None</option>
                {dateFields.filter((f) => f.id !== startField.id).map((f) => (
                  <option key={f.id} value={f.id}>{f.displayName}</option>
                ))}
              </select>
            </label>
            {/* #227 — the baseline pair. Offered right beside the primary pair
                because the renderer now draws it; a picker that offers less than
                the renderer draws is the bug (field-surfaces.md). Choosing a
                baseline start is what turns the feature on — the end is optional,
                exactly like the primary pair, so a single planned date still
                renders as a point rather than being rejected. */}
            <label className="flex items-center gap-1 text-label text-muted">
              Planned
              <select
                className="h-6 rounded border border-border-default bg-card px-1 text-label text-ink"
                value={baselineStartField?.id ?? ''}
                onChange={(e) =>
                  onPatch({
                    baseline_start_date_field_id: e.target.value || undefined,
                    // Clearing the start makes the end meaningless — drop it too,
                    // rather than leave a dangling half-configured baseline.
                    ...(e.target.value ? {} : { baseline_end_date_field_id: undefined }),
                  })
                }
              >
                <option value="">None</option>
                {dateFields.map((f) => (
                  <option key={f.id} value={f.id}>{f.displayName}</option>
                ))}
              </select>
            </label>
            {baselineStartField && (
              <label className="flex items-center gap-1 text-label text-muted">
                to
                <select
                  className="h-6 rounded border border-border-default bg-card px-1 text-label text-ink"
                  value={baselineEndField?.id ?? ''}
                  onChange={(e) => onPatch({ baseline_end_date_field_id: e.target.value || undefined })}
                >
                  <option value="">None</option>
                  {dateFields.filter((f) => f.id !== baselineStartField.id).map((f) => (
                    <option key={f.id} value={f.id}>{f.displayName}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
      </div>

      {/* #757 — said once, before a drag is ever attempted (not a silent refusal
          like the calendar's #753). Only for a system-date start field: these
          dates are recorded, not chosen, so there is nothing to reschedule. */}
      {startIsSystemDate && (
        <div className="border-b border-border-default px-3 py-1.5 text-label text-muted">
          {/* One template string — see calendar-view.tsx for why. */}
          {`${startField.displayName} is recorded automatically and can't be edited — bars here are read-only.`}
        </div>
      )}

      {/* Scrollable canvas: left panel (sticky) + axis, sharing one vertical scroll */}
      <div ref={scroller} className="min-h-0 flex-1 overflow-auto">
        <div className="relative flex" style={{ minWidth: panelWidth + axisWidth }}>
          {/* Left field panel */}
          <div className="sticky left-0 z-20 shrink-0 bg-card" style={{ width: panelWidth }}>
            <div className="sticky top-0 z-10 flex border-b border-border-default bg-app" style={{ height: HEADER_H }}>
              {leftFields.map((f, i) => (
                <div
                  key={f.id}
                  className="relative flex items-center border-r border-border-default px-3 text-meta font-semibold uppercase tracking-wide text-muted"
                  style={{ width: colW(f) }}
                >
                  <span className="truncate" title={f.displayName}>{f.displayName}</span>
                  {i < leftFields.length - 1 && (
                    <span
                      onPointerDown={(e) => {
                        e.preventDefault();
                        beginResize(f.id, colW(f), e.clientX);
                      }}
                      className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize"
                    />
                  )}
                </div>
              ))}
            </div>
            {bars.map(({ row }) => (
              <button
                key={row.id}
                onClick={(e) =>
                  openRecord(
                    { db, rec: recordSegment(row), title: row.title, number: row.number },
                    e,
                    () => router.push(recordHref(ws, db, row)),
                  )
                }
                className="flex w-full items-stretch border-b border-border-default text-left hover:bg-hover"
                style={{ height: ROW_H }}
              >
                {leftFields.map((f) => (
                  <div
                    key={f.id}
                    className="flex min-w-0 items-center border-r border-border-default px-3"
                    style={{ width: colW(f) }}
                  >
                    <CellDisplay field={f} value={fieldValue(row, f)} memberNames={memberNames} memberImages={memberImages} />
                  </div>
                ))}
              </button>
            ))}
            {/* Full-height splitter = resize the last column (moves the panel/canvas boundary). */}
            {leftFields.length > 0 && (
              <span
                onPointerDown={(e) => {
                  e.preventDefault();
                  const last = leftFields[leftFields.length - 1]!;
                  beginResize(last.id, colW(last), e.clientX);
                }}
                className="absolute bottom-0 right-0 top-0 z-30 w-1.5 cursor-col-resize hover:bg-border-strong max-md:hidden"
                title="Drag to resize"
              />
            )}
          </div>

          {/* Timeline canvas */}
          <div className="relative shrink-0" style={{ width: axisWidth }}>
            {/* Gridlines */}
            {secondary.map((s) =>
              s.left > 0 ? (
                <div
                  key={`g-${s.key}`}
                  className="pointer-events-none absolute z-0 w-px bg-border-default/40"
                  style={{ left: s.left, top: HEADER_H, bottom: 0 }}
                />
              ) : null,
            )}
            {/* Today marker */}
            {today >= range.min && today <= range.max && (
              <div
                className="pointer-events-none absolute z-[3] w-0.5 bg-primary-text"
                style={{ left: (today - range.min) * px, top: HEADER_H, bottom: 0 }}
              />
            )}

            {/* Dependency lines (#245): blocker's bar-end -> blocked record's bar-start.
                Placed before the bars in DOM order (both are z-auto) so the bars paint
                on top of the connectors, not the other way around. */}
            {depEdges.length > 0 && (
              <svg
                className="pointer-events-none absolute left-0 top-0"
                width={axisWidth}
                height={canvasHeight}
                aria-hidden="true"
              >
                <defs>
                  <marker
                    id="timeline-dep-arrow"
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M0,0 L8,4 L0,8 Z" fill="var(--border-strong)" />
                  </marker>
                </defs>
                {depEdges.map((edge) => {
                  const from = barGeom.get(edge.blockerId);
                  const to = barGeom.get(edge.blockedId);
                  if (!from || !to) return null;
                  const midX = (from.x2 + to.x1) / 2;
                  return (
                    <path
                      key={`${edge.blockerId}-${edge.blockedId}`}
                      d={`M ${from.x2} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.x1} ${to.y}`}
                      fill="none"
                      stroke="var(--border-strong)"
                      strokeWidth={1.5}
                      markerEnd="url(#timeline-dep-arrow)"
                    />
                  );
                })}
              </svg>
            )}

            {/* Two-tier axis header */}
            <div className="sticky top-0 z-10 bg-app" style={{ height: HEADER_H }}>
              <div className="relative border-b border-border-default" style={{ height: HEADER_H / 2 }}>
                {primary.map((s) => (
                  <div
                    key={s.key}
                    className="absolute flex items-center border-r border-border-default px-1.5 text-meta font-medium text-muted"
                    style={{ left: s.left, width: s.width, height: HEADER_H / 2 }}
                  >
                    <span className="truncate">{s.label}</span>
                  </div>
                ))}
              </div>
              <div className="relative border-b border-border-default" style={{ height: HEADER_H / 2 }}>
                {secondary.map((s) => (
                  <div
                    key={s.key}
                    className="absolute flex items-center justify-center border-r border-border-default text-micro tabular-nums text-muted"
                    style={{ left: s.left, width: s.width, height: HEADER_H / 2 }}
                  >
                    {s.width > 18 ? s.label : ''}
                  </div>
                ))}
              </div>
            </div>

            {/* Bars — draggable to reschedule (#245): dragging the body moves the
                whole bar, dragging an edge resizes that end. A drag only updates
                local visual state (`drag`); the record write happens once, on
                pointerup, via startBarPointer. */}
            {displayBars.map((bar) => {
              const { row, start, end, milestone, fromBaseline } = bar;
              const color = (colorField && optionColor(colorField, row.values[colorField.apiName])) || 'var(--primary-text)';
              const x = (start - range.min) * px;
              const handleClick = (e: MouseEvent) => {
                if (didDragRef.current) {
                  didDragRef.current = false;
                  return;
                }
                openRecord(
                  { db, rec: recordSegment(row), title: row.title, number: row.number },
                  e,
                  () => router.push(recordHref(ws, db, row)),
                );
              };
              // #227 — a bar drawn from the baseline pair (no primary set) carries
              // no plan to compare against; marked distinctly so it doesn't read as
              // an ordinary scheduled bar, without inventing a new visual language.
              const baselineOnlyTitle = fromBaseline ? ' (actual — no plan set)' : '';
              if (milestone) {
                const size = 14;
                return (
                  <div key={row.id} className="relative border-b border-border-default" style={{ height: ROW_H }}>
                    <button
                      onClick={handleClick}
                      onPointerDown={startIsSystemDate ? undefined : (e) => startBarPointer(e, bar, 'move')}
                      title={(row.title || 'Untitled') + baselineOnlyTitle}
                      className={cn('absolute rounded-[3px] shadow-sm hover:brightness-110', fromBaseline && 'opacity-70', !readOnly && !startIsSystemDate && 'cursor-grab active:cursor-grabbing')}
                      style={{
                        left: x + px / 2 - size / 2,
                        top: ROW_H / 2 - size / 2,
                        width: size,
                        height: size,
                        transform: 'rotate(45deg)',
                        backgroundColor: color,
                      }}
                    />
                    <span
                      className="pointer-events-none absolute truncate text-meta text-ink-secondary"
                      style={{ left: x + px / 2 + size, top: ROW_H / 2 - 8, maxWidth: 220 }}
                    >
                      {row.title || 'Untitled'}
                      {fromBaseline && <span className="ml-1 text-muted">(actual)</span>}
                    </span>
                  </div>
                );
              }
              const width = Math.max(px, (end - start + 1) * px);
              /* #227 — the baseline sits BEHIND the primary bar as a slimmer, muted
                 outline, so the two are comparable at a glance without competing:
                 the actual dates are the thing you act on, the plan is the ruler.
                 It is not interactive — dragging must only ever move the primary.
                 #227 — a baseline-ONLY row has no primary to compare against, so
                 it never gets this overlay (it IS the only bar, not a comparison). */
              const base = fromBaseline ? undefined : baselineById.get(row.id);
              const slip = slippageDays(bar, base);
              const slipText = slippageLabel(slip);
              return (
                <div key={row.id} className="relative border-b border-border-default" style={{ height: ROW_H }}>
                  {base && (
                    <div
                      aria-hidden
                      title={`Planned${slipText ? ` · ${slipText}` : ''}`}
                      className="pointer-events-none absolute rounded-[3px] border border-dashed border-border-strong bg-hover"
                      style={{
                        left: (base.start - range.min) * px,
                        top: ROW_H / 2 + 9,
                        width: Math.max(px, (base.end - base.start + 1) * px),
                        height: 6,
                      }}
                    />
                  )}
                  <button
                    onClick={handleClick}
                    onPointerDown={startIsSystemDate ? undefined : (e) => startBarPointer(e, bar, 'move')}
                    title={(row.title || 'Untitled') + baselineOnlyTitle}
                    className={cn(
                      'absolute flex items-center overflow-hidden rounded-md text-left text-meta text-[var(--text-on-dark)] shadow-sm hover:brightness-110',
                      fromBaseline && 'opacity-70',
                      !readOnly && !startIsSystemDate && 'cursor-grab active:cursor-grabbing',
                    )}
                    style={{ left: x, top: ROW_H / 2 - 11, width, height: 22, backgroundColor: color }}
                  >
                    <span className="truncate px-1.5">
                      {row.title || 'Untitled'}
                      {fromBaseline && <span className="opacity-80"> (actual)</span>}
                    </span>
                  </button>
                  {slipText && slip !== 0 && (
                    <span
                      className={cn(
                        'pointer-events-none absolute text-micro tabular-nums',
                        slip! > 0 ? 'text-error' : 'text-success',
                      )}
                      style={{ left: x + width + 6, top: ROW_H / 2 - 6 }}
                    >
                      {slipText}
                    </span>
                  )}
                  {!readOnly && !startIsSystemDate && endField && (
                    <>
                      <span
                        onPointerDown={(e) => startBarPointer(e, bar, 'resize-start')}
                        className="absolute cursor-ew-resize hover:bg-border-strong"
                        style={{ left: x - 3, top: ROW_H / 2 - 11, width: 8, height: 22 }}
                        title="Drag to resize"
                      />
                      <span
                        onPointerDown={(e) => startBarPointer(e, bar, 'resize-end')}
                        className="absolute cursor-ew-resize hover:bg-border-strong"
                        style={{ left: x + width - 5, top: ROW_H / 2 - 11, width: 8, height: 22 }}
                        title="Drag to resize"
                      />
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {undated > 0 && (
        <div className="border-t border-border-default px-3 py-1.5 text-label text-muted">
          {/* #227 — a baseline-only record now renders (see `bars`), so what's
              actually hidden is narrower than "no start date" once a baseline
              pair is mapped: neither a planned NOR an actual start exists. */}
          {undated} record{undated === 1 ? '' : 's'} without a {startField.displayName}
          {baselineStartField ? ` or ${baselineStartField.displayName}` : ''} date {undated === 1 ? 'is' : 'are'} hidden.
        </div>
      )}
    </div>
  );
}
