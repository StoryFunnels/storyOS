'use client';

import { isAlwaysOnField } from '../views/always-on-fields';
import { Tooltip } from '@/components/ui/tooltip';
import { useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowUpDown,
  EyeOff,
  FilterX,
  Link2,
  ListFilter,
  MoreHorizontal,
  Minus,
  MoveHorizontal,
  Plus,
  Pencil,
  Snowflake,
  Trash2,
} from 'lucide-react';
import { headerMenuSeparators } from './header-menu-groups';
import { clampWidth, WIDTH_STEP } from './phone-table';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { toast } from 'sonner';
import { Dialog } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { vacatedSlotClass } from '@/components/ui/drag-presentation';
import { ChangeTypeDialog } from './change-type-dialog';
import { EditFieldDialog } from './edit-field-dialog';
import { useDeleteField } from './field-dialog-shared';
import type { Field } from './use-table-data';
import { HEADER_MENU_TRIGGER } from '@/components/ui/header-action';
import { opsForField, SORTABLE, defaultValueFor } from '../views/view-toolbar';
import type { ViewConfig } from '../views/use-view-state';
import {
  buildFilterGroup,
  clearConditionsForField,
  filterConditions,
  filterConnector,
} from '../views/filter-config';
import { MAX_SORTS, isSortableFormula } from '../views/sort-config';
import { appliedConditionsOnField } from '../views/filter-state';

export function HeaderCell({
  ws,
  db,
  field,
  fields,
  width,
  readOnly,
  onResize,
  onResetWidth,
  onFitWidth,
  onNarrow = false,
  stickyZ,
  reorderable = false,
  sticky = false,
  stickyLeft,
  isFirst = false,
  pinned = false,
  onTogglePin,
  onAddLookup,
  config,
  onPatch,
}: {
  ws: string;
  db: string;
  field: Field;
  /** MN-260: the view's full field list, so a formula column's "Sort by this
   * field" can be gated the same way the toolbar's sort builder gates it
   * (isSortableFormula needs to see what the formula depends on). */
  fields: Field[];
  width: number;
  readOnly: boolean;
  onResize: (width: number) => void;
  /** Back to the default width (the phone's own on a phone). */
  onResetWidth?: () => void;
  /** The width that fits this column's text. */
  onFitWidth?: () => number;
  /** A phone: the width is that phone's own, and the menu says so. */
  onNarrow?: boolean;
  onAddLookup?: (relationFieldId: string) => void;
  reorderable?: boolean;
  sticky?: boolean;
  stickyLeft?: number;
  stickyZ?: number;
  isFirst?: boolean;
  pinned?: boolean;
  onTogglePin?: () => void;
  /** View config + patch, so the header menu can filter/sort by this field (MN-225). */
  config?: ViewConfig;
  onPatch?: (updates: Partial<ViewConfig>) => void;
}) {
  const startRef = useRef<{ x: number; width: number } | null>(null);
  // The width shown while a finger or pointer is dragging the edge.
  const [dragW, setDragW] = useState<number | null>(null);
  const [widthOpen, setWidthOpen] = useState(false);
  const [dialog, setDialog] = useState<'edit' | 'change-type' | null>(null);
  const deleteField = useDeleteField({ ws, db, field, onDone: () => setDialog(null) });
  // #492 — this used to gate the WHOLE menu's visibility, conflating two
  // different questions: "can I run destructive schema ops on this field"
  // (still exactly this) and "does this column get a menu at all" (now
  // `hasMenu`, below the per-item flags it depends on). A system field
  // answers the first "no" and the second "yes, a reduced one" — the same
  // shape `canConfigureTitle` already gives the title field, generalised
  // rather than copied a third time (the drift this codebase has shipped at
  // least six times: #375/#380/#383/#399/#408/#422).
  const canManage = !readOnly && field.type !== 'title' && !field.isSystem;
  // MN-131: the title field isn't a normal managed field (no delete/change-type),
  // but its name mode (free text ⇆ computed) is configured through the same edit
  // dialog — expose a focused "Configure name…" entry for it.
  const canConfigureTitle = !readOnly && field.type === 'title';
  const sortable = useSortable({ id: field.id, disabled: !reorderable });

  // Header ⋯ menu: seed a filter clause for this field (MN-225), mirroring AddFilterButton.
  const canFilter = Boolean(config && onPatch && opsForField(field).length > 0);
  function filterByField() {
    if (!config || !onPatch) return;
    const first = opsForField(field)[0];
    if (!first) return;
    const connector = filterConnector(config.filters);
    const existing = filterConditions(config.filters);
    onPatch({
      filters: buildFilterGroup(connector, [
        ...existing,
        { field: field.apiName, op: first.op, value: defaultValueFor(first.input) },
      ]),
    });
  }

  // #224: a filtered column has to SAY so. The menu could already add a filter, but
  // nothing on the header indicated one was active, so a narrowed table read as
  // "the filter silently did nothing". Counts conditions at any depth, and the
  // clear is one action rather than a trip to the toolbar's builder.
  // #992 — only APPLIED conditions mark the header, the same rule as the Filter button (a disabled or
  // unfinished condition hides nothing, so it must not look like a filtered column).
  const filteredCount = useMemo(
    () => (config ? appliedConditionsOnField(config.filters as never, field.apiName) : 0),
    [config, field.apiName],
  );
  const isFiltered = filteredCount > 0;
  function clearFilterOnField() {
    if (!config || !onPatch) return;
    const remaining = clearConditionsForField(filterConditions(config.filters), field.apiName);
    onPatch({ filters: buildFilterGroup(filterConnector(config.filters), remaining) });
  }

  // #224 AC3: hide a column from its own header, not only from the toolbar's Fields
  // panel. Writes the same `hidden_field_ids` the toolbar's HiddenFieldsButton owns
  // — one persisted shape, so the two surfaces can't drift (field-surfaces.md).
  // #1281 — never on the title: it is always shown, and no other control could bring it back.
  const canHide = Boolean(config && onPatch) && !isAlwaysOnField(field);
  function hideField() {
    if (!config || !onPatch) return;
    if (config.hidden_field_ids.includes(field.id)) return;
    onPatch({ hidden_field_ids: [...config.hidden_field_ids, field.id] });
  }

  // Header ⋯ menu: cycle this field's sort asc → desc → none, capped at MAX_SORTS
  // (MN-225; the cap and the seeded default now live in sort-config.ts, MN-252,
  // shared with the toolbar's sort builder rather than duplicated here).
  const byApiName = useMemo(() => new Map(fields.map((f) => [f.apiName, f])), [fields]);
  const canSort = Boolean(
    config && onPatch && SORTABLE.has(field.type) && isSortableFormula(field, byApiName),
  );
  // #492 — the trigger's own visibility: canManage (destructive ops) OR any of
  // the already-independently-gated safe items. For an ordinary field this is
  // identical to `canManage` alone (canFilter/canSort/canHide are never the
  // ONLY true one there in practice, but even if they were, canManage is
  // already true so the OR is a no-op) — the only field type this actually
  // changes is `isSystem`, which is exactly this ticket's scope. readOnly
  // still hides the menu entirely for every field, unchanged: canManage
  // requires !readOnly, and canFilter/canSort/canHide are independent of
  // readOnly today (a view-level permission, not a schema one) — same as
  // before this change, not something this ticket alters.
  const menuSeparators = headerMenuSeparators({
    edit: canConfigureTitle || canManage || (field.type === 'relation' && Boolean(onAddLookup)),
    filterSort: canFilter || canSort || isFiltered,
    visibility: Boolean(isFirst && onTogglePin) || canHide,
    destructive: canManage,
  });
  const hasMenu = canManage || canFilter || canSort || canHide || canConfigureTitle || Boolean(isFirst && onTogglePin);
  const currentSort = config?.sorts.find((s) => s.field === field.apiName);
  // The rule number beside the arrow, shown only when more than one rule exists (prototype `.hdir sup`).
  const rank = currentSort && config && config.sorts.length > 1 ? config.sorts.indexOf(currentSort) + 1 : null;
  const sortLabel = !currentSort
    ? 'Sort by this field'
    : currentSort.direction === 'asc'
      ? 'Sorted ascending — click for descending'
      : 'Sorted descending — click to clear';
  function sortByField() {
    if (!config || !onPatch) return;
    const sorts = config.sorts;
    if (!currentSort) {
      if (sorts.length >= MAX_SORTS) {
        toast.error(`A view can sort by at most ${MAX_SORTS} fields`);
        return;
      }
      onPatch({ sorts: [...sorts, { field: field.apiName, direction: 'asc' }] });
    } else if (currentSort.direction === 'asc') {
      onPatch({ sorts: sorts.map((s) => (s.field === field.apiName ? { ...s, direction: 'desc' } : s)) });
    } else {
      onPatch({ sorts: sorts.filter((s) => s.field !== field.apiName) });
    }
  }

  const style: React.CSSProperties = {
    width,
    transform: reorderable ? CSS.Transform.toString(sortable.transform) : undefined,
    transition: reorderable ? sortable.transition : undefined,
    ...(sticky ? { position: 'sticky', left: stickyLeft, zIndex: stickyZ ?? 30 } : {}),
  };

  return (
    <div
      ref={reorderable ? sortable.setNodeRef : undefined}
      style={style}
      /*
       * #413 — the WHOLE header is the handle, not the 37px of label text.
       *
       * Measured on the deployed app: for a 180px `Won` column the element
       * carrying the listeners spanned 37px — about 20% — so pressing at the
       * header's natural centre did nothing at all. The first UAT attempt aimed
       * there, got no drag, and had to be re-aimed at the word.
       *
       * `sidebar.tsx` already learned this ("#322: the row itself is the handle,
       * not only the 12px grip — the exact thing header-cell.tsx records as 'too
       * hard to grab, so reorder felt broken'"). This file recorded the lesson
       * and never got the fix.
       *
       * Safe to widen because every control that must NOT start a drag already
       * stops propagation on pointerdown: the resize handle (MN-225) and the
       * dropdown triggers below.
       */
      {...(reorderable ? sortable.attributes : {})}
      {...(reorderable ? sortable.listeners : {})}
      title={reorderable ? 'Drag to reorder' : undefined}
      className={cn(
        /* #1275 item 2 — 36px + the header row's 1px rule = the design's 37px; 11px/600 (it was 32px, 12px/500). */
        'group/header relative flex h-9 shrink-0 items-center justify-between border-r border-border-default px-2 text-meta font-semibold text-muted',
        // #413 — the cursor must cover exactly what responds, or the header
        // grows a region that looks draggable and is not (and vice versa).
        reorderable && 'cursor-grab touch-none active:cursor-grabbing',
        sticky && 'bg-app shadow-[var(--shadow-edge-right)]',
        /* #409/#411 — `z-40 opacity-70` is what let the dragged header paint
           over its neighbours AND over the frozen first column (whose sticky z
           is 30 + …). The content now floats in the shared portalled overlay,
           so this slot never competes for stacking order. */
        vacatedSlotClass(sortable.isDragging),
      )}
    >
      {/* The label is the drag handle (the whole header carries the listeners, #413) — there is no grip icon to
          draw: the prototype's `.hsort` is just `cursor: grab`, and keyboard reorder rides the same sortable
          attributes on the cell (#815). #999: this header used to hold up to FOUR controls spread across the cell
          by `justify-between` — a freeze button, the column menu, and for the title column a SECOND menu whose only
          item was "Configure name…". It now holds the label, two small marks, and ONE ⋯ at the right edge. */}
      <span className="flex min-w-0 items-center gap-1">
        {/* #1275 item 3 — the record-number column is labelled "ID", as designed. #930 had cut it to "#" because the
            column was 56px and "ID" plus the pin button left room for one letter; #1018 widened the column to
            ID_COLUMN_WIDTH (76), which holds "ID", the 12px freeze mark and ⋯ side by side. */}
        <span className="truncate" title={field.displayName}>
          {field.type === 'id' ? 'ID' : field.displayName}
        </span>
        {/* The sort direction and its rank, inline, only when this column is sorted (prototype `.hdir`). */}
        {currentSort && (
          <span
            className="shrink-0 font-bold text-primary-text"
            title={
              currentSort.direction === 'asc'
                ? `Sorted ascending${rank ? `, rule ${rank}` : ''}`
                : `Sorted descending${rank ? `, rule ${rank}` : ''}`
            }
          >
            {currentSort.direction === 'asc' ? '↑' : '↓'}
            {rank && <sup className="ml-px text-[8px]">{rank}</sup>}
          </span>
        )}
        {/* #224: always visible, not hover-gated — an active filter is state the
            user needs to see without hunting for it. */}
        {isFiltered && (
          <span
            className="shrink-0 text-primary-text"
            title={
              filteredCount === 1
                ? `Filtered by ${field.displayName}`
                : `${filteredCount} filters on ${field.displayName}`
            }
          >
            <ListFilter className="h-3 w-3" />
          </span>
        )}
        {/* The freeze mark: shown only on the frozen column, never as a button — Freeze / Unfreeze is in the menu. */}
        {isFirst && pinned && (
          // #1018 — the prototype's `.hfrz`: --c2 (blue), 12px, beside the label. Gold is agency's colour (#831).
          <span className="flex shrink-0 text-[var(--c2)]" title="Frozen">
            <Snowflake className="h-3 w-3" aria-label="Frozen" />
          </span>
        )}
      </span>
      {hasMenu && (
        <DropdownMenu>
          <Tooltip label="Options">
            <DropdownMenuTrigger asChild>
              <button
                /* #413 — the cell is the drag handle now, so every control inside
                   it must keep its own gesture off the reorder sensor. Same guard
                   the resize handle has carried since MN-225. */
                onPointerDown={(e) => e.stopPropagation()}
                aria-label={`Options for ${field.displayName}`}
                /* #999/#900 — rests at --faint and darkens on hover/focus/open; never hover-only. #1225 — 24px, shared with the board. */
                className={HEADER_MENU_TRIGGER}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent>
            {/* #492 — Edit/Change-type/Delete are the three destructive schema
                ops a system field genuinely must not offer (read_only per
                system-fields.ts) — gated on canManage individually now, not by
                the whole menu's presence. */}
            {/* MN-131 — the title is not a normal managed field, but its name mode is configured through the same
                edit dialog; that entry used to be a second ⋯ menu on its own (#999). */}
            {canConfigureTitle && (
              <DropdownMenuItem onSelect={() => setDialog('edit')}>
                <Pencil className="mr-2 h-3.5 w-3.5" /> Configure name…
              </DropdownMenuItem>
            )}
            {canManage && (
              <DropdownMenuItem onSelect={() => setDialog('edit')}>
                <Pencil className="mr-2 h-3.5 w-3.5" /> Edit field
              </DropdownMenuItem>
            )}
            {canManage && (
              <DropdownMenuItem onSelect={() => setDialog('change-type')}>
                <ArrowLeftRight className="mr-2 h-3.5 w-3.5" /> Change type
              </DropdownMenuItem>
            )}
            {field.type === 'relation' && onAddLookup && (
              <DropdownMenuItem onSelect={() => onAddLookup(field.id)}>
                <Link2 className="mr-2 h-3.5 w-3.5" /> Add field from linked items
              </DropdownMenuItem>
            )}
            {menuSeparators.afterEdit && <DropdownMenuSeparator />}
            {canFilter && (
              <DropdownMenuItem onSelect={filterByField}>
                <ListFilter className="mr-2 h-3.5 w-3.5" /> Filter by this field
              </DropdownMenuItem>
            )}
            {canSort && (
              <DropdownMenuItem onSelect={sortByField}>
                <ArrowUpDown className="mr-2 h-3.5 w-3.5" /> {sortLabel}
              </DropdownMenuItem>
            )}
            {isFiltered && (
              <DropdownMenuItem onSelect={clearFilterOnField}>
                <FilterX className="mr-2 h-3.5 w-3.5" /> Clear filter on this field
              </DropdownMenuItem>
            )}
            {/* Freeze belongs to the first column only (the frozen block is the first column). It was a
                separate hover-only button in the header; it is a menu item now, with the mark beside the label. */}
            {menuSeparators.afterFilterSort && <DropdownMenuSeparator />}
            {isFirst && onTogglePin && (
              <DropdownMenuItem onSelect={onTogglePin}>
                <Snowflake className="mr-2 h-3.5 w-3.5" /> {pinned ? 'Unfreeze column' : 'Freeze column'}
              </DropdownMenuItem>
            )}
            {/* Column width: opens inside the menu (never a dialog) so the column can be seen changing behind it. Phone widths are that phone's own. */}
            <DropdownMenuItem
              onSelect={(e) => {
                e.preventDefault();
                setWidthOpen((o) => !o);
              }}
              data-testid="column-width-item"
            >
              <MoveHorizontal className="mr-2 h-3.5 w-3.5" /> {onNarrow ? 'Width on this phone' : 'Column width…'}
            </DropdownMenuItem>
            {widthOpen && (
              <div className="flex flex-col gap-2 px-2 pb-2" data-testid="column-width-stepper">
                <div className="flex items-center justify-between gap-2">
                  <button type="button" aria-label="Narrower" className="flex h-10 w-10 items-center justify-center rounded border border-border-default text-ink hover:bg-hover" onClick={() => onResize(clampWidth(width - WIDTH_STEP))}>
                    <Minus className="h-4 w-4" />
                  </button>
                  <span className="text-body font-medium tabular-nums text-ink" data-testid="column-width-value">{Math.round(width)}px</span>
                  <button type="button" aria-label="Wider" className="flex h-10 w-10 items-center justify-center rounded border border-border-default text-ink hover:bg-hover" onClick={() => onResize(clampWidth(width + WIDTH_STEP))}>
                    <Plus className="h-4 w-4" />
                  </button>
                </div>
                <div className="flex gap-2">
                  {onFitWidth && (
                    <button type="button" className="h-8 flex-1 rounded border border-border-default text-label font-medium text-ink hover:bg-hover" onClick={() => onResize(onFitWidth())}>
                      Fit to content
                    </button>
                  )}
                  {onResetWidth && (
                    <button type="button" className="h-8 flex-1 rounded border border-border-default text-label font-medium text-ink hover:bg-hover" onClick={onResetWidth}>
                      Reset
                    </button>
                  )}
                </div>
              </div>
            )}
            {canHide && (
              <DropdownMenuItem onSelect={hideField}>
                <EyeOff className="mr-2 h-3.5 w-3.5" /> Hide field
              </DropdownMenuItem>
            )}
            {menuSeparators.afterVisibility && <DropdownMenuSeparator />}
            {canManage && (
              <DropdownMenuItem className="text-error" onSelect={() => deleteField.mutate()}>
                <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete field
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Dialog open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        {dialog === 'edit' && (
          <EditFieldDialog
            ws={ws}
            db={db}
            field={field}
            onDone={() => setDialog(null)}
            onChangeType={() => setDialog('change-type')}
          />
        )}
        {dialog === 'change-type' && (
          <ChangeTypeDialog ws={ws} db={db} field={field} onDone={() => setDialog(null)} />
        )}
      </Dialog>
      {dragW !== null && (
        <span className="pointer-events-none absolute -top-6 right-0 z-50 rounded bg-ink px-1.5 py-0.5 text-meta font-medium tabular-nums text-card" data-testid="column-width-label">
          {Math.round(dragW)}px
        </span>
      )}
      <div
        // On touch the edge is a visible 3x16 grip (there is no hover to find a 6px strip) inside a 24px target centred on the edge;
        // `touch-none` stops the browser scrolling the table instead of resizing. Cancel and lost capture end the drag, keeping the last width.
        className="group/grip absolute -right-0.5 top-0 z-40 flex h-full w-1.5 cursor-col-resize touch-none items-center justify-center hover:bg-border-strong [@media(hover:none)]:-right-3 [@media(hover:none)]:w-6"
        data-testid="column-resize-handle"
        onPointerDown={(e) => {
          // Keep the resize gesture off the reorder sensor and any header-level click/sort handler: a drag on the handle is only ever a resize (MN-225).
          e.stopPropagation();
          startRef.current = { x: e.clientX, width };
          setDragW(width);
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onClick={(e) => e.stopPropagation()}
        onPointerMove={(e) => {
          if (!startRef.current) return;
          const w = Math.max(48, startRef.current.width + (e.clientX - startRef.current.x));
          setDragW(w);
          onResize(w);
        }}
        onPointerUp={() => {
          startRef.current = null;
          setDragW(null);
        }}
        onPointerCancel={() => {
          startRef.current = null;
          setDragW(null);
        }}
        onLostPointerCapture={() => {
          startRef.current = null;
          setDragW(null);
        }}
      >
        <span className="hidden h-4 w-[3px] rounded-full bg-border-strong [@media(hover:none)]:block" aria-hidden="true" />
      </div>
    </div>
  );
}
