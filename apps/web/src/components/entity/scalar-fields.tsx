'use client';

import { STRIP_PILL } from './strip-chip';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Check, GripVertical, Plus, X } from 'lucide-react';
import { api } from '@/lib/api';
import { aiFieldState, aiStateSpeaks } from '@/lib/ai-field-state';
import { CellDisplay, CellEditor, EmptyFieldAffordance, PressButton, formatNumberValue, isPercentField } from '@/components/table-view/cells';
import { DbColorMarker, RelationEditor, patchRelationProjection } from '@/components/table-view/relation-cell';
import type { LinkChip } from '@/components/table-view/relation-cell';
import type { Field } from '@/components/table-view/use-table-data';
import { fieldTypeIcon } from '@/components/views/field-type-icon';
import { Popover, PopoverContent, PopoverParentAnchor } from '@/components/ui/popover';
import { recordHref, recordSegment } from '@/lib/records';
import { cn } from '@/lib/utils';
import { TOUCH_REACH_ABSOLUTE } from '@/lib/touch-target';
import { vacatedSlotClass } from '@/components/ui/drag-presentation';
import { useDatabases, useSpaces } from '@/lib/queries';
import type { DatabaseSummary, Space } from '@/lib/queries';
import { qualifiedDatabaseLabel, resolveDatabaseIds, serializeDatabaseIds } from '@/lib/database-labels';
import { AUDIT_TYPES, NOT_INLINE, auditValue, computedBadgeLabel } from './entity-field-utils';
import type { VP } from './entity-field-utils';
import { FieldMenu } from './field-controls';
import { useOpenInSplit } from './split-panel-context';
import { databaseColor } from '@/lib/entity-color';

/**
 * Remove a single link from a relation field, reusing the tested links-replace
 * endpoint + optimistic projection patch from RelationEditor so the sidebar chip
 * updates instantly (#176 inline chip remove ×).
 */
function useRemoveRelationLink(ws: string, db: string, recordId: string, field: Field) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (chips: LinkChip[]) => {
      const { error } = await api.PUT('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/links/{field}', {
        params: { path: { ws, db, rec: recordId, field: field.id } },
        body: { record_ids: chips.map((c) => c.id) },
      });
      if (error) throw error;
    },
    onMutate: async (chips) => {
      const recordsKey = ['records', ws, db];
      const recordKey = ['record', ws, db];
      await qc.cancelQueries({ queryKey: recordsKey });
      await qc.cancelQueries({ queryKey: recordKey });
      const previous = [
        ...qc.getQueriesData({ queryKey: recordsKey }),
        ...qc.getQueriesData({ queryKey: recordKey }),
      ];
      const patch = (old: unknown) => patchRelationProjection(old, recordId, field.apiName, chips);
      qc.setQueriesData({ queryKey: recordsKey }, patch);
      qc.setQueriesData({ queryKey: recordKey }, patch);
      return { previous };
    },
    onError: (_err, _vars, context) => {
      for (const [k, v] of (context?.previous ?? []) as Array<[unknown, unknown]>) {
        qc.setQueryData(k as never, v as never);
      }
      toast.error('Could not update links');
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['records', ws, db] });
      void qc.invalidateQueries({ queryKey: ['record', ws, db] });
    },
  });
}

/**
 * Inline value renderer for scalar fields (sidebar, top strip, body). `cell`
 * wraps the editable value in a subtle bordered/hover cell (Fibery-parity
 * Properties panel, #176) so the value area reads as a clickable control.
 */
/** #780 — exported so the record page's status strip (record-detail.tsx) can
 * render a workflow/assignee/due chip using the SAME generic per-type
 * rendering every other field surface already goes through, rather than a
 * second formatter for just these three types. */
export function ScalarValue({ field, cell, strip, record, ws, db, rec, members, memberNames, memberImages, readOnly, onCommit }: VP & {
  field: Field;
  cell?: boolean;
  /** #1019 — drawn as a chip in the record header strip: one shape, no dashed "+" box (adding goes through the
   *  strip's own "+ Add property"), the remove × shown on hover AND keyboard focus. */
  strip?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [showAllChips, setShowAllChips] = useState(false);
  const value = AUDIT_TYPES.has(field.type) ? auditValue(field, record) : record.values[field.apiName];
  const databases = useDatabases(ws);
  const spaces = useSpaces(ws);
  const removeLink = useRemoveRelationLink(ws, db, record.id, field);
  // #146: a single-relation chip on the record page opens its target in the
  // split side panel (desktop ≥ md); a no-op elsewhere / on mobile.
  const openInSplit = useOpenInSplit();

  // MN-126: audit fields are read-only and sourced from the record row. CellDisplay
  // already renders created_at/updated_at as datetimes and created_by as a person.
  if (AUDIT_TYPES.has(field.type)) {
    // #780 — this early return bypasses the generic value-wrapper below
    // (and its badge) entirely, the same way the `button` branch further
    // down does — both needed their own `<ComputedBadge>` rather than one
    // shared placement covering every computed field.
    return (
      <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-1.5">
        {value === undefined || value === null ? (
          <span className="text-body text-faint">—</span>
        ) : (
          <CellDisplay field={field} value={value} memberNames={memberNames} memberImages={memberImages} />
        )}
        <ComputedBadge type={field.type} />
      </div>
    );
  }

  if (field.type === 'relation') {
    // Single reference (collections render as their own body section).
    const chips = (value as LinkChip[]) ?? [];
    // #780 Rule 2 (the Ten Real Records artifact, M1NWWboSsyroxUqunyajSV) —
    // Backlog in Stages linked 45 records as inline chips and pushed two
    // OTHER fields off screen entirely. Real evidence, not a guess: cap at
    // 6 chips + "+N more" (RELCAP in the artifact's own source). Fields
    // dense enough to exceed 12 leave the grid entirely — see
    // record-detail.tsx's promotedRelationFields, a separate concern from
    // this cap (a field can be capped here without ever being promoted).
    const shown = showAllChips ? chips : chips.slice(0, 6);
    return (
      <div className="relative flex flex-wrap items-center gap-1">
        {shown.map((chip) => (
          // #176: consistent chip control — the title opens the target (split
          // panel / navigation), the × unlinks it (only when editable). The ×
          // is a sibling of the link, never nested, so their clicks can't reach
          // each other.
          <span
            key={chip.id}
            className={cn(
              'group/chip inline-flex max-w-full items-center gap-1 text-label text-ink',
              // #1060 — in the strip a relation wears the SAME pill as every other value (entity/strip-chip.ts), in a neutral
              // tint with the target database's glyph; the bordered pill with a dot is gone.
              strip
                ? cn(STRIP_PILL, 'bg-hover pr-1 text-ink-secondary hover:bg-active')
                : 'rounded border border-border-default bg-hover px-1.5 py-0.5 hover:border-border-strong',
            )}
          >
            <Link
              href={recordHref(ws, field.relation!.target_database_id, chip)}
              onClick={openInSplit({
                db: field.relation!.target_database_id,
                rec: recordSegment(chip),
                title: chip.title,
                number: chip.number,
              })}
              className="flex min-w-0 items-center gap-1 truncate hover:underline"
            >
              <DbColorMarker color={databaseColor(field.relation?.target_database_color, field.relation?.target_database_id)} />
              <span className="truncate">{chip.title || 'Untitled'}</span>
            </Link>
            {!readOnly && (
              <button
                type="button"
                aria-label={`Remove ${chip.title || 'Untitled'}`}
                className={cn(
                  'shrink-0 text-faint hover:text-error',
                  // #1019 — shown on hover AND on keyboard focus of the chip, never hover-only.
                  strip && 'opacity-0 focus-visible:opacity-100 group-focus-within/chip:opacity-100 group-hover/chip:opacity-100',
                )}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  removeLink.mutate(chips.filter((c) => c.id !== chip.id));
                }}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        ))}
        {chips.length > 6 && (
          <button
            type="button"
            className="text-label text-muted underline hover:text-ink"
            onClick={() => setShowAllChips((s) => !s)}
          >
            {showAllChips ? 'Show fewer' : `+${chips.length - 6} more`}
          </button>
        )}
        {!readOnly && !(strip && chips.length > 0) && (
          <button
            className={
              strip
                ? 'text-label text-faint hover:text-ink'
                : 'inline-flex items-center gap-0.5 rounded border border-dashed border-border-default px-1.5 py-0.5 text-label text-muted hover:border-border-strong hover:text-ink'
            }
            onClick={() => setEditing(true)}
          >
            {strip ? 'Add' : <Plus className="h-3 w-3" />} {!strip && chips.length === 0 && 'Add'}
          </button>
        )}
        {editing && (
          <RelationEditor ws={ws} db={db} recordId={record.id} field={field} current={chips} onDone={() => setEditing(false)} />
        )}
      </div>
    );
  }
  if (field.apiName === 'target_databases') {
    // #105: the #317 fix swapped raw UUIDs for qualified "Space / Database"
    // chips but dropped every edit affordance, leaving the field read-only in
    // the record panel. Restore editing: chips open a multi-database picker
    // that persists through the same record-update mutation (onCommit) the
    // field used before, while keeping the qualified labels and the red
    // "Unavailable database" chip for dangling ids.
    const targets = resolveDatabaseIds(value, databases.data ?? [], spaces.data ?? []);
    const selectedIds = targets.map((target) => target.id);
    const save = (ids: string[]) => onCommit(field, serializeDatabaseIds(ids));
    return (
      <div className="relative flex flex-wrap items-center gap-1">
        {targets.map((target) => (
          <span
            key={target.id}
            className={cn(
              'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-label',
              target.missing
                ? 'border-error/40 bg-error/5 text-error'
                : 'border-border-default bg-hover text-ink',
              !readOnly && 'cursor-pointer hover:border-border-strong',
            )}
            onClick={readOnly ? undefined : () => setEditing(true)}
          >
            {target.label}
            {!readOnly && (
              <button
                type="button"
                aria-label={`Remove ${target.label}`}
                className="text-faint hover:text-ink"
                onClick={(event) => {
                  event.stopPropagation();
                  save(selectedIds.filter((id) => id !== target.id));
                }}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        ))}
        {/* #669 — "Empty" is the only text telling you a read-only relation has
            nothing in it; an em dash would be decorative, a WORD is not. */}
        {targets.length === 0 && readOnly && <span className="text-body text-muted">Empty</span>}
        {!readOnly && (
          <button
            type="button"
            className="inline-flex items-center gap-0.5 rounded border border-dashed border-border-default px-1.5 py-0.5 text-label text-muted hover:border-border-strong hover:text-ink"
            onClick={() => setEditing(true)}
          >
            <Plus className="h-3 w-3" /> {targets.length === 0 && 'Add'}
          </button>
        )}
        {editing && (
          <DatabasePicker
            databases={databases.data ?? []}
            spaces={spaces.data ?? []}
            selected={selectedIds}
            onToggle={save}
            onClose={() => setEditing(false)}
          />
        )}
      </div>
    );
  }
  // #811 — no type badge: see computedBadgeLabel. The control labels itself.
  if (field.type === 'button') return <PressButton ws={ws} db={db} recordId={rec} field={field} disabled={readOnly} strip={strip} />;
  if (editing) {
    // relative anchor so absolute-positioned option lists / pickers drop under the field
    return (
      <div className="relative min-h-6">
        <CellEditor
          ws={ws}
          db={db}
          rec={rec}
          field={field}
          value={value}
          members={members}
          onCommit={(next) => {
            setEditing(false);
            onCommit(field, next);
          }}
          // MN-279: multi-select toggles persist immediately without closing
          // the popover — bypasses the setEditing(false) above.
          onToggleImmediate={(next) => onCommit(field, next)}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }
  // #620 — a failed AI recompute is information even with no value to show; it must not collapse to the
  // empty "—" placeholder. Read from what the API reports (see lib/ai-field-state.ts).
  const aiState = field.type === 'ai' ? aiFieldState(record, field.id) : undefined;
  const empty = (value === undefined || value === null || value === '') && !aiStateSpeaks(aiState);
  // Inline-editable when not read-only and not a computed/audit type (NOT_INLINE).
  const editableInline = !readOnly && !NOT_INLINE.has(field.type);
  // #780 — the artifact badges the VALUE, not just the row, so this stays
  // regardless of `empty`: an em-dash placeholder still needs the badge to
  // explain why it isn't a fake "Add value" affordance.
  // #1116 — the type badge ("rollup", "formula") is gone from the value cell: the Computed heading already says what
  // these are, and the badge wrapped under the label beside a right-aligned figure, so every row read crooked.
  return (
    <div
      className={cn(
        'min-h-6 min-w-0',
        // #176: subtle bordered/hover cell so the value reads as an editable
        // control. Transparent by default; the border + hover only earn their
        // place when the value can actually be edited.
        // #640 — was `-mx-1.5 ... py-1`: the negative margin bled the cell's
        // own padding outward to keep the value's text flush with the label
        // ABOVE it (label and value shared one left edge, stacked). Now that
        // #640 puts them in separate columns, that compensation no longer
        // applies — and py-1 was stacking with the row's own py-1.5, which is
        // exactly the "44px of content, 21px dead space" this ticket measured.
        // py-0.5 keeps a real hit target without re-adding that dead space.
        cell && 'rounded-[var(--radius-control)] border border-transparent px-1.5 py-0.5 transition-colors',
        cell && editableInline && 'hover:border-border-default hover:bg-hover/60',
        editableInline && 'cursor-pointer',
      )}
      onClick={() => {
        if (!editableInline) return;
        if (field.type === 'checkbox') onCommit(field, !(value === true));
        else setEditing(true);
      }}
    >
      {empty ? (
        // #176/#187: empty renders as a faint, clickable ghost affordance inside
        // the cell ("Add/Set <field>"), not dead gray text. Computed / read-only
        // fields show a neutral em dash instead (no fake affordance).
        <EmptyFieldAffordance field={field} editable={editableInline} />
      ) : isPercentField(field) ? (
        // #179/#190: a percent-formatted number — or a percent-marked number
        // formula — renders as a value + subtle filled track (Fibery parity),
        // only when explicitly percent-formatted, never guessed from a raw number.
        <PercentBar field={field} value={value} />
      ) : PROSE_TYPES.has(field.type) ? (
        <ClampedValue>
          {/* #317: ws lets CellDisplay resolve agent-config ref ids (database /
              state_field / state_option) to labels instead of raw UUIDs. */}
          <CellDisplay field={field} value={value} aiState={aiState} memberNames={memberNames} memberImages={memberImages} ws={ws} wrap />
        </ClampedValue>
      ) : (
        <CellDisplay field={field} value={value} aiState={aiState} wrap={aiStateSpeaks(aiState)} memberNames={memberNames} memberImages={memberImages} ws={ws} />
      )}
    </div>
  );
}

/** Sidebar prose fields that should wrap rather than clip (MN-132). */
const PROSE_TYPES = new Set(['text', 'email', 'url', 'rich_text']);

/**
 * #105: a searchable multi-database picker for the agent `target_databases`
 * field. No shared multi-database picker existed (the integrations pages use
 * single-select native `<select>`s), so this is the minimal one. It mirrors the
 * MN-279 multi-select popover: each toggle persists immediately via `onToggle`
 * (parent saves the comma-separated id list) while the popover stays open.
 * Databases are shown with their qualified "Space / Database" label so
 * duplicate names stay distinguishable.
 */
function DatabasePicker({
  databases,
  spaces,
  selected,
  onToggle,
  onClose,
}: {
  databases: DatabaseSummary[];
  spaces: Space[];
  selected: string[];
  onToggle: (ids: string[]) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();
  const options = databases
    .map((database) => ({ id: database.id, label: qualifiedDatabaseLabel(database, spaces) }))
    .filter((option) => (trimmed ? option.label.toLowerCase().includes(trimmed) : true))
    .sort((a, b) => a.label.localeCompare(b.label));

  const toggle = (id: string) =>
    onToggle(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverParentAnchor />
      <PopoverContent
        className="flex max-h-80 w-64 flex-col gap-1 p-1"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          autoFocus
          value={query}
          placeholder="Search databases…"
          // #717 — plain `rounded` bypassed the radius token; --radius-control
          // is the fix, not the `<Input>` primitive (its `sm` size would also
          // swap py-1 for a fixed h-8, a restyle this ticket's AC forbids).
          className="w-full rounded-[var(--radius-control)] border border-border-default bg-card px-2 py-1 text-body text-ink outline-none placeholder:text-muted"
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="max-h-60 overflow-y-auto">
          {options.map((option) => {
            const isSelected = selected.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-body text-ink hover:bg-hover"
                onClick={() => toggle(option.id)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <input type="checkbox" readOnly checked={isSelected} />
                  <span className="truncate">{option.label}</span>
                </span>
                {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-primary-text" />}
              </button>
            );
          })}
          {options.length === 0 && (
            <p className="px-2 py-1.5 text-label text-muted">No databases</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * MN-132: wrap a long value to a few lines, with expand-on-click. Measures whether
 * the content actually overflows the clamp so the toggle only shows when it earns
 * its place. Clicking the toggle must not open the field editor — hence stopPropagation.
 */
function ClampedValue({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setOverflows(el.scrollHeight > el.clientHeight + 1);
  }, [children, expanded]);

  return (
    <div className="min-w-0">
      <div ref={ref} className={cn('min-w-0', !expanded && 'line-clamp-4')}>
        {children}
      </div>
      {(overflows || expanded) && (
        <button
          type="button"
          className="mt-0.5 text-meta text-muted hover:text-ink"
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}

/**
 * #179: percent value + a subtle progress track. The value stores the percentage
 * itself (57 → 57%), so the fill is `clamp(value, 0, 100)%`. Track uses the
 * neutral border token; the fill uses --accent — matching the panel's token
 * language without introducing a new colour. `aria-hidden` on the bar: the
 * formatted number above it is the accessible value, the bar is decoration.
 */
function PercentBar({ field, value }: { field: Field; value: unknown }) {
  const n = Number(value);
  const fill = Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
  // #1116 — one line: the figure, then a short track — stacked, the track pushed the row taller than its neighbours.
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="text-body tabular-nums text-ink-secondary">{formatNumberValue(field, value)}</span>
      <div className="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-[var(--border-default)]" aria-hidden>
        <div className="h-full rounded-full bg-primary-text transition-[width]" style={{ width: `${fill}%` }} />
      </div>
    </div>
  );
}

/**
 * #206: a field's identity — its type icon + label — must read identically
 * wherever the field is placed (sidebar, top strip, body). Same icon size
 * (h-3.5), same gap, same label style. Single source so the three placements
 * can't drift apart. The #176 type icon lives here.
 */
const FIELD_LABEL_CLS = 'text-label font-medium text-muted';

/**
 * Ticket #1277 item 2: the record page's field row is the design's `.frow`: 30px, the label 13px / regular weight in the muted
 * colour (a 500 weight made the labels compete with the values), the value 13px / regular in the secondary ink. Only the unified
 * row takes it; the header strip and the body scalar keep FIELD_LABEL_CLS. A value that names its own colour keeps it: this is the
 * row's INHERITED value colour, so a number or text value (which name none) picks it up.
 */
export const ROW_LABEL_CLS = 'text-body font-normal text-muted';
export const ROW_VALUE_CLS = 'text-ink-secondary';

function FieldTypeGlyph({ type, className }: { type: string; className?: string }) {
  const Icon = fieldTypeIcon(type);
  return <Icon className={cn('h-3.5 w-3.5 shrink-0 text-faint', className)} aria-hidden />;
}

/** #780 — the artifact's `.computed` badge. `text-micro`/`--radius-chip` are
 * the nearest role-scale/radius-token steps to the artifact's raw 9px/3px —
 * type and radius come from main's established scale, not the artifact's
 * literal pixels (matching those would revert #900). `font-mono` is the
 * project's existing monospace utility (no bespoke `--font-mono` token; every
 * other monospace usage in this codebase already reaches for this same
 * Tailwind default stack). */
function ComputedBadge({ type }: { type: string }) {
  const label = computedBadgeLabel(type);
  if (!label) return null;
  return (
    <span className="shrink-0 rounded-[var(--radius-chip)] border border-border-default px-1 font-mono text-micro tracking-wide text-muted">
      {label}
    </span>
  );
}

/** Compact draggable property in the right sidebar (label above value). */
export function SidebarField({ field, schemaEditable, onToggleZone, topDivider, ...vp }: VP & { field: Field; topDivider?: boolean }) {
  const sortable = useSortable({ id: field.id, disabled: !schemaEditable });
  const style = { transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition };
  return (
    <div
      ref={sortable.setNodeRef}
      style={style}
      className={cn(
        // #640 — was py-1.5 (12px), sized for the old two-LINE (label over
        // value) row.
        'group relative rounded-md py-0.5 pr-1.5 hover:bg-hover/50',
        /*
         * #331 — the grip needs its own lane. It is absolutely positioned (see
         * #209 below) and 20px wide, while the type glyph starts at the content
         * edge; with the old flat `pl-1.5` the two occupied the same 14px and
         * the grip's z-10 painted OVER the glyph, so hovering a row replaced
         * its type icon with grip dots.
         *
         * Padding the ROW rather than the label is what keeps #209 satisfied:
         * its requirement was that the label and value share one left edge, and
         * row padding moves BOTH together. Reserved at render, not on hover, so
         * nothing shifts under the pointer — and only when the row is actually
         * draggable, so read-only rows don't indent for an affordance they
         * never get.
         */
        schemaEditable ? 'pl-6' : 'pl-1.5',
        // #179: a hairline + a touch more breathing room above the first system
        // field (created/updated/by) sets the read-only audit block apart from
        // the user's own properties without a heavy divider.
        topDivider && 'mt-1.5 border-t border-border-default/60 pt-2.5',
        // #409 — was `z-10 opacity-80`, which is what made the dragged card
        // print over its neighbours. The content now floats in the shared
        // <DragPreview>; this slot is just a dimmed placeholder.
        vacatedSlotClass(sortable.isDragging),
      )}
    >
      {/* #209: drag grip pulled OUT of the label's flow (absolute) so it no
          longer indents the label past the value. Appears on row hover. */}
      {schemaEditable && (
        <button
          aria-label="Drag to reorder"
          title="Drag to reorder"
          className={cn(
            // #331: sits in the lane reserved by the row's pl-6 above, so it
            // lands BESIDE the type glyph instead of on top of it.
            // #640: was `top-2`, tuned for the old stacked (label-over-value)
            // row's taller content; centered instead, since the row is now a
            // single ~28px line and a fixed offset would sit off-center.
            'absolute left-0 top-1/2 z-10 flex h-5 w-5 -translate-y-1/2 touch-none items-center justify-center rounded text-faint opacity-0 transition-opacity hover:bg-hover hover:text-muted group-hover:opacity-100',
            TOUCH_REACH_ABSOLUTE,
            sortable.isDragging ? 'cursor-grabbing' : 'cursor-grab',
          )}
          {...sortable.attributes}
          {...sortable.listeners}
          onClick={(e) => e.stopPropagation()}
        >
          <GripVertical className="h-3.5 w-3.5" />
        </button>
      )}
      {/* #640 — label and value on ONE row instead of stacked: was 65px/property
          (44px of content, 21px dead space below it); a fixed 88px label column
          (the longest real label, "Monthly Value" at 12px, measures ~85px) plus
          a flexible value column brings a property to ~28px. The type icon still
          gets its own gutter, matching #209's original alignment intent. */}
      <div className="flex items-center gap-1.5">
        <FieldTypeGlyph type={field.type} />
        {/* #174: labels stay text-muted (readable); #176: Title-case-ish, not
            all-caps, for Fibery parity. #206: shared label style. */}
        <span className={cn('w-[88px] shrink-0 truncate', FIELD_LABEL_CLS)} title={field.displayName}>
          {field.displayName}
        </span>
        <div className="min-w-0 flex-1">
          <ScalarValue field={field} cell schemaEditable={schemaEditable} onToggleZone={onToggleZone} {...vp} />
        </div>
        {schemaEditable && <FieldMenu field={field} onToggleZone={onToggleZone} ws={vp.ws} db={vp.db} />}
      </div>
    </div>
  );
}

/**
 * #780 — the record page's UNIFIED field row: replaces `SidebarField`'s 88px
 * label (its own #640 comment: "the longest real label, 'Monthly Value',
 * measures ~85px") now that every non-body field renders in one place at
 * full main-column width instead of a narrow aside. 150px is the artifact's
 * own measured `.frow` label column — fixed width is what makes every
 * value start at one x regardless of label length, same reasoning #640
 * already established, just re-measured for the wider column.
 *
 * No drag handle: reordering within the top/sidebar zones was part of the
 * zoning feature being hidden (#780 ticket comment), and reordering a newly
 * merged list is a separate, un-ruled-on capability — flagged there rather
 * than assumed. Renders in `zonesOf`/`orderKey` sort order, read-only.
 */
export function UnifiedFieldRow({ field, schemaEditable, onToggleZone, ...vp }: VP & { field: Field }) {
  return (
    <div className={cn('group grid grid-cols-[150px_1fr] items-start gap-2.5 rounded-[var(--radius-control)] pr-1.5 hover:bg-hover/50', ROW_VALUE_CLS)}>
      {/* items-start + the glyph's top margin keep the type icon on the label's
          FIRST line when a long name wraps (centred, it floated mid-paragraph). */}
      <span className={cn('flex min-h-[30px] items-start gap-1.5', ROW_LABEL_CLS)}>
        <FieldTypeGlyph type={field.type} className="mt-2 h-[13px] w-[13px] shrink-0" />
        {/* A field name is never cut off: it wraps in full. Similar names often
            differ only at the END ("Total payments · Spring fair tickets" vs
            "… donations"), so a truncated or 2-line-clamped label made those
            rows indistinguishable, with no way to read them. Field names are
            capped at 100 chars, so the worst case is a few lines. */}
        <span className="min-w-0 break-words py-1" title={field.displayName}>
          {field.displayName}
        </span>
      </span>
      <div className="flex min-h-[30px] min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1">
          <ScalarValue field={field} cell schemaEditable={schemaEditable} onToggleZone={onToggleZone} {...vp} />
        </div>
        {schemaEditable && (
          <FieldMenu field={field} onToggleZone={onToggleZone} hideZoneToggle ws={vp.ws} db={vp.db} />
        )}
      </div>
    </div>
  );
}

/** Pinned essential in the top strip (label + value inline). */
export function TopChip({ field, schemaEditable, onToggleZone, ...vp }: VP & { field: Field }) {
  const sortable = useSortable({ id: field.id, disabled: !schemaEditable });
  const style = { transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition };
  return (
    <div
      ref={sortable.setNodeRef}
      style={style}
      className={cn(
        'group flex items-center gap-1.5 rounded-md border border-border-default bg-card px-2.5 py-1.5',
        schemaEditable && (sortable.isDragging ? 'cursor-grabbing' : 'cursor-grab'),
        // #409 — see the note above; same defect, second surface.
        vacatedSlotClass(sortable.isDragging),
      )}
      {...(schemaEditable ? sortable.attributes : {})}
      {...(schemaEditable ? sortable.listeners : {})}
    >
      {schemaEditable && (
        <GripVertical
          aria-hidden
          className="-ml-1.5 h-3.5 w-3.5 shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100"
        />
      )}
      {/* #206: same type icon + label treatment as the sidebar / body — a field
          reads identically wherever it's placed. (The top strip already means
          "pinned"; the type icon replaces the redundant pin glyph.) */}
      <span className="flex items-center gap-1">
        <FieldTypeGlyph type={field.type} />
        <span className={FIELD_LABEL_CLS}>{field.displayName}</span>
      </span>
      <div onPointerDown={(e) => e.stopPropagation()}>
        <ScalarValue field={field} schemaEditable={schemaEditable} onToggleZone={onToggleZone} {...vp} />
      </div>
      {schemaEditable && (
        <span onPointerDown={(e) => e.stopPropagation()}>
          <FieldMenu field={field} onToggleZone={onToggleZone} ws={vp.ws} db={vp.db} />
        </span>
      )}
    </div>
  );
}

/** A scalar field the user moved into the main body (full-width, label left). */
export function BodyScalar({ field, schemaEditable, onToggleZone, ...vp }: VP & { field: Field }) {
  return (
    <div className="group mb-4 flex items-start gap-3 border-b border-border-default pb-3">
      {/* #206: same type icon + label treatment as the sidebar / top strip. */}
      <span className={cn('flex w-40 shrink-0 items-center gap-1 pt-0.5', FIELD_LABEL_CLS)}>
        <FieldTypeGlyph type={field.type} />
        <span className="truncate" title={field.displayName}>
          {field.displayName}
        </span>
        {schemaEditable && <FieldMenu field={field} onToggleZone={onToggleZone} ws={vp.ws} db={vp.db} />}
      </span>
      <div className="min-w-0 flex-1">
        <ScalarValue field={field} schemaEditable={schemaEditable} onToggleZone={onToggleZone} {...vp} />
      </div>
    </div>
  );
}
