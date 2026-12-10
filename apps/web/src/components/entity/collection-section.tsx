'use client';

import { Tooltip } from '@/components/ui/tooltip';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, List, Palette, Plus } from 'lucide-react';
import { arrayMove } from '@dnd-kit/sortable';
import { api } from '@/lib/api';
import { atLeast } from '@/lib/access';
import { CellDisplay, CellEditor, EmptyFieldAffordance, OPTION_COLORS } from '@/components/table-view/cells';
import { Input } from '@/components/ui/input';
import { DbColorMarker, RelationEditor } from '@/components/table-view/relation-cell';
import type { LinkChip } from '@/components/table-view/relation-cell';
import {
  AddFilterButton,
  defaultValueFor,
  FilterChip,
  opsForField,
  SortButton,
} from '@/components/views/view-toolbar';
import { isApplied } from '@/components/views/filter-state';
import type { FilterCondition } from '@/components/views/use-view-state';
import { useDatabase } from '@/components/table-view/use-table-data';
import type { Field, RecordRow } from '@/components/table-view/use-table-data';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { recordHref, recordSegment } from '@/lib/records';
import { cn } from '@/lib/utils';
import {
  NOT_INLINE,
  useClearCollectionViewOverride,
  useCollectionViewOverride,
  useSetCollectionViewOverride,
} from './entity-field-utils';
import type { CollectionView, VP } from './entity-field-utils';
import { FieldMenu, useSetFieldConfig } from './field-controls';
import { FieldsMenu } from '@/components/views/fields-menu';
import { isSingleOption } from '@/components/table-view/field-kinds';
import { SelectDriftBanner } from './select-drift-banner';
import { SECTION_LABEL } from './section-label';
import { collectionControlsVisible } from './collection-empty';
import { useOpenInSplit } from './split-panel-context';
import { databaseColor } from '@/lib/entity-color';
import { StateGlyph } from '@/components/views/state-glyph';
import { collectionQueryView } from './collection-query';
import { EmptyState } from '@/components/ui/empty-state';
import { isReadOnlySystemDatabase } from '@/lib/system-databases';

const COLLECTION_CAP = 50;

/** Field types worth showing inline in a relation section (MN-206). */
const INLINE_COLUMN_TYPES = new Set([
  'select',
  // #311: `workflow` (State/Status) is select-shaped and was simply missing here, so
  // the State column could never be switched on for a linked-records list.
  'workflow',
  'multi_select',
  'user',
  'date',
  'checkbox',
  'number',
  'url',
  'email',
]);

/**
 * A to-many relation rendered as a working list in the body (MN-071), now with
 * filter / sort / color-by (MN-073). The linked records are fetched from the
 * TARGET database via the query engine — filtered to "linked to this record"
 * through the inverse relation field — so we get full values to sort/filter/color.
 */
export function CollectionSection({ field, schemaEditable, onToggleZone, readOnly, ws, db, rec, record, members, memberNames, memberImages }: VP & { field: Field }) {
  const [adding, setAdding] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const collapsed = field.config?.['entity_collapsed'] === true;
  const setConfig = useSetFieldConfig(ws, db);
  const chips = (record.values[field.apiName] as LinkChip[]) ?? [];

  const targetDbId = field.relation?.target_database_id ?? '';
  const targetDb = useDatabase(ws, targetDbId);
  const targetFields = useMemo(() => targetDb.data?.fields ?? [], [targetDb.data]);
  const inverseApi = targetFields.find((f) => f.id === field.relation?.inverse_field_id)?.apiName;
  // MN-144: if the TARGET database's title is computed (MN-131), it's read-only —
  // the server derives it and ignores any typed name. Inline quick-create must
  // therefore NOT offer a free-text name box (the text would be silently dropped);
  // it creates the record directly and lets the computed name / #<number> apply.
  const targetTitleComputed =
    (targetFields.find((f) => f.type === 'title')?.config as { name_mode?: string } | undefined)
      ?.name_mode === 'computed';

  // MN-206 part 2 (#142): edit the LINKED records' fields in place + create pre-linked.
  // Both act on the TARGET database, so its access ladder gates them — not this one's.
  const qc = useQueryClient();
  // #146: on the record page a linked-row click opens the target in the split
  // side panel (desktop ≥ md); off the record page / on mobile this is a no-op
  // and the <Link> navigates as before.
  const openInSplit = useOpenInSplit();
  const canEditTargets = atLeast(targetDb.data?.my_access, 'contributor');
  const [editingCell, setEditingCell] = useState<{ rowId: string; fieldId: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const invalidateCollection = () => {
    void qc.invalidateQueries({ queryKey: ['collection', ws, targetDbId, rec, field.id] });
    void qc.invalidateQueries({ queryKey: ['record', ws, db, rec] });
  };
  // MN-279: closing the editor is no longer baked into the mutation's global
  // callbacks — a multi-select toggle needs to persist without closing the
  // popover. Call sites that should close (checkbox toggle, the editor's
  // finishing commit) pass their own onSuccess/onError to do so.
  const updateLinked = useMutation({
    mutationFn: async ({ rowId, values }: { rowId: string; values: Record<string, unknown> }) => {
      const { error } = await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}', {
        params: { path: { ws, db: targetDbId, rec: rowId } },
        body: { values } as never,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      invalidateCollection();
    },
    onError: () => {
      toast.error('Could not update the linked record');
    },
  });
  const createLinked = useMutation({
    mutationFn: async (title: string) => {
      const titleApi = targetFields.find((f) => f.type === 'title')?.apiName ?? 'name';
      // MN-080 inline relation write: naming the inverse field links it in the same create.
      // MN-144: a computed-title target ignores a typed name — omit it entirely so the
      // server's derived name / #<number> applies rather than pretending the text stuck.
      const values: Record<string, unknown> = inverseApi ? { [inverseApi]: [rec] } : {};
      if (!targetTitleComputed && title) values[titleApi] = title;
      const { error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records', {
        params: { path: { ws, db: targetDbId } },
        body: { values } as never,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      setNewTitle('');
      setCreating(false);
      invalidateCollection();
    },
    onError: () => toast.error('Could not create the item'),
  });
  // #736 — the field's own `config.collection_view` is the shared DEFAULT every
  // viewer without a personal override still sees (never written to again by
  // this component); a personal override, when set, takes priority for THIS
  // viewer only. `overrideQuery.data` is `null` (loaded, no override) or
  // `undefined` (still loading) — both fall through to the shared default
  // rather than flashing an empty collection while the override loads.
  const defaultCv = (field.config?.['collection_view'] as CollectionView | undefined) ?? {};
  const overrideQuery = useCollectionViewOverride(ws, db, field.id);
  const hasPersonalOverride = Boolean(overrideQuery.data);
  const cv = overrideQuery.data ?? defaultCv;
  const setOverride = useSetCollectionViewOverride(ws, db);
  const clearOverride = useClearCollectionViewOverride(ws, db);
  const setCv = (patch: Partial<CollectionView>) =>
    setOverride.mutate({ fieldId: field.id, config: { ...cv, ...patch } });

  // #1116 — colour-by only changes how rows are PAINTED, so it stays out of the key (collection-query.ts):
  // switching it used to mint a new query, blank the list and fetch the same rows again. And while
  // a real change (filter, sort) is in flight the previous rows stay on screen instead of a loading gap.
  const linked = useQuery({
    queryKey: ['collection', ws, targetDbId, rec, field.id, collectionQueryView(cv)],
    placeholderData: keepPreviousData,
    enabled: Boolean(targetDbId && inverseApi) && !collapsed,
    queryFn: async () => {
      // Only APPLIED conditions run — a half-built filter (no value yet) must not 422 and must not narrow (#1161:
      // one shared definition, views/filter-state.ts, the same one the Filter button and the panel use).
      const usable = (cv.filters?.and ?? []).filter(isApplied);
      const filter = { and: [{ field: inverseApi!, op: 'has', value: [rec] }, ...usable] };
      // MN-252: same nulls-only-when-diverging-from-default rule as sortsBodyFromConfig.
      const nulls = cv.sorts?.length && cv.sorts_nulls === 'first' ? 'first' : undefined;
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records/query', {
        params: { path: { ws, db: targetDbId } },
        body: { filter, sorts: cv.sorts ?? [], nulls, limit: 200 } as never,
      });
      if (error) throw error;
      return (data as unknown as { data: RecordRow[] }).data;
    },
  });
  const rows = linked.data ?? [];
  const shown = showAll ? rows : rows.slice(0, COLLECTION_CAP);
  const filtersActive = (cv.filters?.and ?? []).some(isApplied) || (cv.sorts?.length ?? 0) > 0;
  const total = filtersActive ? rows.length : chips.length;
  // #642 item 3 — see collection-empty.ts: keyed on the UNFILTERED link count, so
  // a filter that narrows a populated list to zero never removes its own controls.
  const controlsVisible = collectionControlsVisible({ linkedCount: chips.length, filtersActive });

  const colorField = cv.color_by ? targetFields.find((f) => f.apiName === cv.color_by) : undefined;
  const dotColor = (row: RecordRow): string | null => {
    if (!colorField) return null;
    const opt = colorField.options?.find((o) => o.id === row.values[colorField.apiName]);
    return opt ? OPTION_COLORS[opt.color] ?? OPTION_COLORS.gray! : null;
  };
  const filterable = targetFields.filter((f) => opsForField(f).length > 0);
  const conditions = cv.filters?.and ?? [];
  const setConditions = (next: FilterCondition[]) => setCv({ filters: next.length ? { and: next } : undefined });

  // Inline columns (MN-206): the linked records' own fields shown per row. Explicit
  // choice via the Fields picker, else a sensible default (first status + assignee).
  const columnCandidates = targetFields.filter((f) => INLINE_COLUMN_TYPES.has(f.type));
  const defaultColumns = useMemo(() => {
    // #311/#181: prefer the database's actual State field for the default status
    // column; fall back to any single-select, as before.
    const status =
      columnCandidates.find((f) => f.type === 'workflow') ??
      columnCandidates.find((f) => f.type === 'select');
    const person = columnCandidates.find((f) => f.type === 'user');
    return [status, person].filter((f): f is Field => Boolean(f)).map((f) => f.apiName);
  }, [columnCandidates]);
  const columnApiNames = cv.fields ?? defaultColumns;
  // #1116 — the target's state (its workflow field, else the first categorised select) is drawn as a glyph
  // before the title, the way an issue list reads, so it leaves the column chips on the right (the state
  // pill was an inline editor; the state is edited on the record).
  const stateField =
    targetFields.find((f) => f.type === 'workflow') ??
    targetFields.find((f) => f.type === 'select' && (f.options ?? []).some((o) => o.category));
  const stateOf = (row: RecordRow) => stateField?.options?.find((o) => o.id === row.values[stateField.apiName]);
  const columns = columnApiNames
    .map((name) => targetFields.find((f) => f.apiName === name))
    .filter((f): f is Field => f !== undefined && INLINE_COLUMN_TYPES.has(f.type) && f.id !== stateField?.id);

  return (
    <div className="group mb-5">
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        <CollapseToggle
          collapsed={collapsed}
          onToggle={() => setConfig.mutate({ fieldId: field.id, config: { entity_collapsed: !collapsed } })}
        />
        <h2 className={SECTION_LABEL}>{field.displayName}</h2>
        <span className="text-meta text-faint">{total}</span>
        {schemaEditable && <FieldMenu field={field} onToggleZone={onToggleZone} ws={ws} db={db} collection />}
        {schemaEditable && !collapsed && controlsVisible && targetDb.data && (
          <span className="flex flex-wrap items-center gap-1">
            {conditions.map((c, i) => (
              <FilterChip
                key={i}
                fields={filterable}
                members={members}
                condition={c}
                onChange={(next) => setConditions(conditions.map((x, j) => (j === i ? next : x)))}
                onRemove={() => setConditions(conditions.filter((_, j) => j !== i))}
              />
            ))}
            <AddFilterButton
              fields={filterable}
              onAdd={(f) => {
                const op = opsForField(f)[0]!;
                // #1161 — the value the editor SHOWS is the value that is SAVED (every other surface adds it this way): the
                // old `undefined` stored nothing while the chip read "within next 7 days", so it looked applied and wasn't.
                setConditions([...conditions, { field: f.apiName, op: op.op as FilterCondition['op'], value: defaultValueFor(op.input) }]);
              }}
            />
            <SortButton
              fields={targetFields}
              sorts={cv.sorts ?? []}
              nulls={cv.sorts_nulls}
              onChange={(sorts) => setCv({ sorts: sorts.length ? sorts : undefined })}
              onNullsChange={(sorts_nulls) => setCv({ sorts_nulls })}
            />
            <ColorByButton
              fields={targetFields.filter(isSingleOption)}
              value={cv.color_by}
              onChange={(color_by) => setCv({ color_by })}
            />
            <FieldsButton
              fields={columnCandidates}
              selected={columnApiNames}
              onToggle={(apiName) => {
                const set = new Set(columnApiNames);
                if (set.has(apiName)) set.delete(apiName);
                else set.add(apiName);
                setCv({ fields: [...set] });
              }}
              onReorder={(activeApi, overApi) => {
                const from = columnApiNames.indexOf(activeApi);
                const to = columnApiNames.indexOf(overApi);
                if (from < 0 || to < 0) return;
                setCv({ fields: arrayMove(columnApiNames, from, to) });
              }}
            />
            {/*
             * #736 AC2 — a personal override reads identically to the shared
             * default otherwise (same filter chips, same sort/color/columns
             * controls), so without this a viewer has no way to tell "this is
             * what I set for myself" from "this is what everyone sees". Only
             * shown once an override actually exists — the common case (no
             * override, seeing the shared default) stays exactly as before.
             */}
            {hasPersonalOverride && (
              <span
                className="flex items-center gap-1 rounded-full border border-border-default bg-hover px-2 py-0.5 text-meta text-muted"
                title="This view of the collection is set for you only — other members see the database's shared default."
              >
                Personal
                <button
                  type="button"
                  className="underline hover:text-ink disabled:opacity-50"
                  disabled={clearOverride.isPending}
                  onClick={() => clearOverride.mutate(field.id)}
                >
                  Reset
                </button>
              </span>
            )}
          </span>
        )}
      </div>
      {!collapsed && (
        <>
          <SelectDriftBanner ws={ws} field={field} record={record} readOnly={readOnly} />
          {/* #642 item 3 — EMPTY BY NATURE collapses to the one Add row below: no
              bordered box, no toolbar. "Nothing linked yet." survives only for a
              read-only viewer, who has no Add row to explain the emptiness.
              "No matches." (a filter hiding rows) still gets the full box. */}
          {controlsVisible || readOnly || rows.length > 0 ? (
          <div
            className={cn(
              'rounded-[var(--radius-card)] border border-border-default bg-card',
              // The cell editor pops below its row — don't clip it while it's open.
              editingCell ? 'overflow-visible' : 'overflow-hidden',
            )}
          >
            {rows.length === 0 && (
              /* #669 — the other site ticket #637 named BY NAME. Both strings are
                 the panel's only explanation of why it is empty, and "No
                 matches." in particular is the sole signal that a FILTER is
                 hiding rows rather than there being none. */
              <EmptyState variant="list" title={filtersActive ? 'No matches.' : 'Nothing linked yet.'} />
            )}
            {shown.map((row) => {
              const color = dotColor(row);
              const state = stateOf(row);
              return (
                // Only the TITLE area navigates — the column cells are interactive
                // editors and must never live inside the anchor (MN-206 pt 2).
                <div
                  key={row.id}
                  className="flex h-10 items-center gap-2.5 border-b border-border-default px-3 text-prose text-ink last:border-b-0 hover:bg-hover-soft"
                >
                  <Link
                    href={recordHref(ws, targetDbId, row)}
                    onClick={openInSplit({
                      db: targetDbId,
                      rec: recordSegment(row),
                      title: row.title,
                      number: row.number,
                    })}
                    className="flex min-w-0 flex-1 items-center gap-2"
                  >
                    {/* MN-299: target-database cylinder marker — distinct from the
                        color-by dot below, which reflects THIS row's own color-by
                        field value, not the target database's color. */}
                    <DbColorMarker color={databaseColor(targetDb.data?.color, targetDbId)} />
                    {color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
                    {row.number != null && (
                      /* #669 — the record number STAYS faint. #326 names it as its
                         first example of genuinely decorative text, so this is the
                         rule working, not an exception to it. */
                      <span className="w-12 shrink-0 tabular-nums text-body text-faint">#{row.number}</span>
                    )}
                    {state && <StateGlyph category={state.category ?? null} color={OPTION_COLORS[state.color] ?? OPTION_COLORS.gray!} size={15} />}
                    <span className="min-w-0 flex-1 truncate">{row.title || 'Untitled'}</span>
                  </Link>
                  {columns.map((col) => {
                    const value = row.values[col.apiName];
                    const editable = canEditTargets && !NOT_INLINE.has(col.type);
                    const isEditing = editingCell?.rowId === row.id && editingCell.fieldId === col.id;
                    if (value == null && !editable) return null;
                    return (
                      <span
                        key={col.id}
                        className={cn(
                          'relative flex max-w-[9rem] shrink-0 items-center text-label',
                          editable && 'cursor-pointer rounded px-0.5 hover:bg-active',
                        )}
                        onClick={
                          editable
                            ? () => {
                                if (col.type === 'checkbox') {
                                  // Direct toggle, never opens the editor popover — nothing to close.
                                  updateLinked.mutate(
                                    { rowId: row.id, values: { [col.apiName]: !(value === true) } },
                                    { onSuccess: () => setEditingCell(null), onError: () => setEditingCell(null) },
                                  );
                                } else {
                                  setEditingCell(isEditing ? null : { rowId: row.id, fieldId: col.id });
                                }
                              }
                            : undefined
                        }
                      >
                        {value != null ? (
                          <CellDisplay
                            field={col}
                            value={value}
                            memberNames={memberNames}
                            memberImages={memberImages}
                          />
                        ) : (
                          // #187: empty editable column cell invites a fill
                          // ("Add/Set <field>") instead of a bare dash; the row's
                          // own onClick (above) opens the same CellEditor.
                          <EmptyFieldAffordance field={col} editable={editable} className="text-label" />
                        )}
                        {isEditing && (
                          // CellEditor self-positions (MN-230d, viewport-collision-aware);
                          // the `relative` cell span above is its anchor.
                          <CellEditor
                            ws={ws}
                            db={targetDbId}
                            field={col}
                            value={value ?? null}
                            members={members}
                            onCommit={(next) =>
                              updateLinked.mutate(
                                { rowId: row.id, values: { [col.apiName]: next } },
                                { onSuccess: () => setEditingCell(null), onError: () => setEditingCell(null) },
                              )
                            }
                            // MN-279: multi-select toggles persist immediately without
                            // closing the popover (no onSuccess/onError override here).
                            onToggleImmediate={(next) =>
                              updateLinked.mutate({ rowId: row.id, values: { [col.apiName]: next } })
                            }
                            onCancel={() => setEditingCell(null)}
                          />
                        )}
                      </span>
                    );
                  })}
                </div>
              );
            })}
            {rows.length > COLLECTION_CAP && (
              <button
                className="flex w-full items-center gap-1 px-3 py-2 text-label text-info hover:bg-hover"
                onClick={() => setShowAll((s) => !s)}
              >
                {showAll ? 'Show less' : `Show all ${rows.length}`}
              </button>
            )}
          </div>
          ) : null}
          {/* Add lives OUTSIDE the overflow-hidden card so its picker never clips. Ticket #1421: not offered when the target is a
              read-only system database (Time off on a Members record), where linking is the server's alone and would only fail. */}
          {!readOnly && !isReadOnlySystemDatabase(targetDb.data) && (
            <div
              className={cn(
                'relative flex items-center gap-3 px-1',
                // #642 item 3 — the collapsed empty relation IS this row: a fixed
                // 28px, no top margin (there is no box above it to space from).
                controlsVisible || rows.length > 0 ? 'mt-1' : 'h-7',
              )}
            >
              <button
                className="inline-flex items-center gap-1 text-body text-muted hover:text-ink"
                onClick={() => setAdding(true)}
              >
                <Plus className="h-3.5 w-3.5" /> Add
              </button>
              {canEditTargets && !creating && (
                <button
                  className="inline-flex items-center gap-1 text-body text-muted hover:text-ink"
                  // MN-144: computed-title target has no name to type — create straight away.
                  onClick={() => (targetTitleComputed ? createLinked.mutate('') : setCreating(true))}
                  disabled={createLinked.isPending}
                  title={targetTitleComputed ? 'Name is set automatically' : undefined}
                >
                  <Plus className="h-3.5 w-3.5" /> New
                </button>
              )}
              {creating && !targetTitleComputed && (
                <Input
                  autoFocus
                  size="sm"
                  className="h-7 w-64"
                  placeholder={`New ${targetDb.data?.name ?? 'record'} — Enter to create, linked here`}
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newTitle.trim()) createLinked.mutate(newTitle.trim());
                    if (e.key === 'Escape') {
                      setCreating(false);
                      setNewTitle('');
                    }
                  }}
                  disabled={createLinked.isPending}
                />
              )}
              {adding && (
                <RelationEditor
                  ws={ws}
                  db={db}
                  recordId={record.id}
                  field={field}
                  current={chips}
                  onSaved={invalidateCollection}
                  onDone={() => setAdding(false)}
                />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** "Fields" picker for a collection — choose which target fields render inline as
 * columns, and drag to reorder those columns (MN-206). #175 — now the shared
 * Fibery-parity Fields menu; selected columns lead the list (in their column
 * order) and are the ones that carry a drag handle. */
function FieldsButton({
  fields,
  selected,
  onToggle,
  onReorder,
}: {
  fields: Field[];
  selected: string[];
  onToggle: (apiName: string) => void;
  /** Reorder the selected columns — `activeApi`/`overApi` are field api_names. */
  onReorder: (activeApi: string, overApi: string) => void;
}) {
  if (fields.length === 0) return null;
  const selectedSet = new Set(selected);
  // Selected columns first, in their persisted order, then the rest — so the
  // draggable rows are contiguous and dragging maps cleanly onto the column order.
  const ordered = [
    ...selected.map((api) => fields.find((f) => f.apiName === api)).filter((f): f is Field => Boolean(f)),
    ...fields.filter((f) => !selectedSet.has(f.apiName)),
  ];
  return (
    <FieldsMenu
      fields={ordered}
      isVisible={(f) => selectedSet.has(f.apiName)}
      onToggle={(f) => onToggle(f.apiName)}
      onReorder={(activeId, overId) => {
        const activeApi = fields.find((f) => f.id === activeId)?.apiName;
        const overApi = fields.find((f) => f.id === overId)?.apiName;
        if (activeApi && overApi) onReorder(activeApi, overApi);
      }}
      isReorderable={(f) => selectedSet.has(f.apiName)}
      triggerIcon={List}
      triggerLabel="Fields"
      triggerActive={selected.length > 0}
    />
  );
}

/** "Color by" picker for a collection — colors rows by a target select field (MN-073). */
function ColorByButton({
  fields,
  value,
  onChange,
}: {
  fields: Field[];
  value: string | undefined;
  onChange: (apiName: string | undefined) => void;
}) {
  if (fields.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className={cn(
            'flex items-center gap-1 rounded px-1.5 py-1 text-label hover:bg-hover hover:text-ink',
            value ? 'text-ink' : 'text-muted',
          )}
        >
          <Palette className="h-3.5 w-3.5" /> Color
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => onChange(undefined)}>None</DropdownMenuItem>
        {fields.map((f) => (
          <DropdownMenuItem key={f.id} onSelect={() => onChange(f.apiName)}>
            {value === f.apiName ? '✓ ' : ''}
            {f.displayName}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Chevron that collapses/expands a field or section (persisted in config.entity_collapsed). */
export function CollapseToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return (
    <Tooltip label={collapsed ? 'Expand' : 'Collapse'}>
      <button
        className="-ml-1 rounded p-0.5 text-faint hover:bg-hover hover:text-ink"
        onClick={onToggle}
        aria-label={collapsed ? 'Expand section' : 'Collapse section'}
        aria-expanded={!collapsed}
      >
        {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
      </button>
    </Tooltip>
  );
}
