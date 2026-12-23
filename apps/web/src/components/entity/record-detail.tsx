'use client';

import { entityGateView } from '@/components/quill/entity-gate';
import { combineEntityStates, entityQueryOptions, entityState } from '@/lib/entity-state';
import { databaseDisplayName } from '@/lib/system-databases';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { backOrParent } from '@/lib/nav-trail';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, CSSProperties, ReactNode, RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DndContext, closestCenter } from '@dnd-kit/core';
import type { DragEndEvent } from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ChevronDown,
  ChevronRight,
  ArrowLeft,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelRight,
  Plus,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/auth-client';
import { useDatabases, useSpaces, useWorkspace } from '@/lib/queries';
import { DbMarker } from './db-marker';
import { atLeast } from '@/lib/access';
import {
  useDatabase,
  useMembers,
  useRecordMutations,
  useReorderFields,
  useUpdateDescriptionPlacement,
} from '@/components/table-view/use-table-data';
import type { Field } from '@/components/table-view/use-table-data';
import { LinearDriftNotice } from '@/components/entity/linear-drift-notice';
import { PublishingCard } from '@/components/social/publishing-card';
import { DescriptionEditor, useDescriptionDocument, type MarkdownSourceLike } from '@/components/entity/description-editor';
import { LongTextHeader, LongTextMenu } from '@/components/entity/long-text-block';
import { PromotedProse } from '@/components/entity/promoted-prose';
import { Tooltip } from '@/components/ui/tooltip';
import {
  CollapsibleBody,
  useCollapsedSection,
} from '@/components/entity/collapsible-section';
import { SECTION_LABEL } from '@/components/entity/section-label';
import { Tabs, tabId, tabPanelId } from '@/components/ui/tabs';
import { PEEK_TABS } from '@/components/entity/peek-tabs';
import { RECORD_SPLIT_QUERY } from '@/components/entity/record-layout';
import { commentsQueryOptions, panelTabsWithCount } from '@/components/entity/live-record-panels';
import { commentDrafts } from '@/components/entity/comment-draft';
import type { RecordPanelTab } from '@/components/entity/record-layout';
import { useMediaQuery } from '@/lib/use-media-query';
import type { PeekTab } from '@/components/entity/peek-tabs';
import { RunWatchLine } from '@/components/runners/run-watch';
import { AboutPanel, ActivityPanel, AttachmentsStrip, CommentsPanel, useWatchers } from '@/components/entity/panels';
import { SignaturesPanel } from '@/components/sign/signatures-panel';
import { Segmented } from '@/components/ui/segmented';
import {
  AUDIT_TYPES,
  HIDDEN,
  fieldGroup,
  hasOwnRecordOrder,
  isCollection,
  isEmptyBlocks,
  isHidden,
  linearDriftText,
  orderKey,
  resetOrderPlan,
  zonesOf,
} from '@/components/entity/entity-field-utils';
import type { FieldGroup, Zone } from '@/components/entity/entity-field-utils';
import { FieldPicker, TopRowMenu, TopStripAdd, useSetFieldConfig } from '@/components/entity/field-controls';
import { addableProperties, canPinToStrip, fieldTitle, gridFieldsExcludingStrip, partitionStrip, stripFields, stripPlan } from '@/components/entity/strip-fields';
import { STRIP_LABEL, StripChipContext } from '@/components/entity/strip-chip';
import { BodyScalar, ScalarValue, SidebarField, TopChip, UnifiedFieldRow } from '@/components/entity/scalar-fields';
import { CollectionSection } from '@/components/entity/collection-section';
import { RichTextFieldSection } from '@/components/entity/rich-text-field';
import {
  AddFieldRow,
  CopyLinkButton,
  FieldsPopover,
  HEADER_ICON_BTN,
  HiddenFieldRow,
  RecordActions,
  StarButton,
  StarMenuItem,
  WatchButton,
  WatchMenuItem,
} from '@/components/entity/record-chrome';
import { EmptyState } from '@/components/ui/empty-state';
import { parseRecordParam, recordHandle } from '@/lib/records';
import {
  clampSidebarWidth,
  SIDEBAR_DEFAULT_W,
  SIDEBAR_MAX_W,
  SIDEBAR_MIN_BODY_W,
  SIDEBAR_MIN_W,
  SIDEBAR_STEP,
  useRecordSidebarWidth,
} from '@/lib/record-sidebar-width';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { DragPreview, useDragPresentation, vacatedSlotClass } from '@/components/ui/drag-presentation';
import { DragGrip } from '@/components/ui/drag-grip';
import { recordFieldDragPlan } from './record-field-drag';
import type { RecordRow } from '@/components/table-view/use-table-data';
import { useSortableSensors } from '@/components/ui/drag-presentation';
import { AI_POLL_MS, recordHasPendingAi } from '@/lib/ai-field-state';
import { NEW_RECORD_PARAM, wantsTitleFocus } from './new-record';

/**
 * The full record body — title, pinned strip, body fields (collections + rich
 * text + scalars), description, attachments, discussion, and the properties
 * sidebar — extracted from the record-page route (#146, plan §3.1) so it renders
 * identically in BOTH the full page (`app/w/[ws]/d/[db]/r/[rec]/page.tsx`, a thin
 * wrapper) and a split-screen side panel. It takes `ws`/`db`/`rec` as PROPS
 * instead of reading `useParams()`, which is what lets a panel mount it for a
 * different record than the route.
 *
 * `onClose` switches the header's Close control from route-back (the page's own
 * behavior, preserved) to closing the panel (the split host's behavior).
 *
 * In a split, the host passes the SAME pane-chrome controls (#167/#182) to every
 * pane — the primary AND each panel: `onCollapse` docks it to its rail, and
 * `onToggleMaximize` flips between the shared ~50/50 pair and filling the split
 * area (`isMaximized` picks the Maximize/Minimize icon + label). They're absent on
 * the full page. `onClose` is passed to panels (dismiss the panel) but not to the
 * primary pane, whose Close stays route-back — the primary can't be removed from
 * the split (dock it via its rail instead).
 */
/**
 * The one record fetch, shared. Extracted for #325: the split-screen host needs
 * the primary record's TITLE for its collapsed rail spine, and the rail used to
 * hard-code the literal "Record" because it had no way to reach it. Two
 * consumers of the same query key deduplicate to a single request, so the rail
 * reads whatever `RecordDetail` already loaded rather than fetching again.
 */
export function useRecordQuery(ws: string, db: string, rec: string) {
  return useQuery({
    queryKey: ['record', ws, db, rec],
    // #1291 — a record that is gone (404/403) is not retried or refetched by the next observer.
    ...entityQueryOptions,
    // #620 — re-read while an AI recompute is in flight, so the field passes from "computing" to its result on its own.
    refetchInterval: (query) => (recordHasPendingAi(query.state.data) ? AI_POLL_MS : false),
    queryFn: async () => {
      // Resolve either a legacy UUID or a pretty `slug-{number}` URL (MN-087).
      const parsed = parseRecordParam(rec);
      if (parsed.kind === 'number') {
        const { data, error } = await api.GET(
          '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}',
          { params: { path: { ws, db, number: String(parsed.value) } } } as never,
        );
        if (error) throw error;
        return data as unknown as RecordRow;
      }
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}', {
        params: { path: { ws, db, rec: parsed.value } },
      });
      if (error) throw error;
      return data as unknown as RecordRow;
    },
  });
}

export function RecordDetail({
  ws,
  db,
  rec,
  onClose,
  onCollapse,
  onToggleMaximize,
  isMaximized = false,
  variant,
  backLabel,
}: {
  ws: string;
  db: string;
  rec: string;
  onClose?: () => void;
  onCollapse?: () => void;
  onToggleMaximize?: () => void;
  isMaximized?: boolean;
  /**
   * #996 — how the host shows this record. `peek`: a pane beside a view, header trimmed to Expand · ⋯ · Close with
   * everything else inside the ⋯. `expanded`: the record as a full page, with a labelled Back (`backLabel`, the
   * name of what it came from) in place of the old collapsed-strip. Absent: the record's own route, unchanged.
   */
  variant?: 'peek' | 'expanded';
  backLabel?: string;
}) {
  const router = useRouter();
  const workspace = useWorkspace(ws);
  const database = useDatabase(ws, db);
  // Breadcrumb context (#197): the database's parent space. Both queries are the
  // sidebar's cached lists, so this reuses them rather than fetching anew. There
  // is no dedicated space route yet, so Space renders as text, not a link.
  const databases = useDatabases(ws);
  const spaces = useSpaces(ws);
  const spaceName = useMemo(() => {
    const summary = databases.data?.find((d) => d.id === db);
    return summary ? spaces.data?.find((s) => s.id === summary.spaceId)?.name : undefined;
  }, [databases.data, spaces.data, db]);
  const { data: session } = useSession();
  const readOnly = !atLeast(database.data?.my_access, 'editor');
  const canComment = atLeast(database.data?.my_access, 'commenter');
  const schemaEditable = atLeast(database.data?.my_access, 'creator');
  // #310 — moves/hides the description BLOCK; never touches its content.
  const updateDescription = useUpdateDescriptionPlacement(ws, db);
  const { updateRecord } = useRecordMutations(ws, db);

  const record = useRecordQuery(ws, db, rec);
  // Ticket #1380: the Comments tab's count, re-read on an interval, so a comment posted by an agent or the API while this page is open
  // shows on the tab without a click. The thread (CommentsPanel) shares this query's cache entry, so opening the tab never duplicates it.
  const liveComments = useQuery({
    ...commentsQueryOptions(ws, db, record.data?.id ?? ''),
    enabled: canComment && variant !== 'peek' && Boolean(record.data?.id),
  });
  const panelTabs = panelTabsWithCount(liveComments.data?.length);

  const members = useMembers(ws, !readOnly);
  const memberList = useMemo(
    () => (members.data ?? []).map((m) => ({ id: m.user.id, name: m.user.name, image: m.user.image })),
    [members.data],
  );
  const memberNames = useMemo(() => new Map(memberList.map((m) => [m.id, m.name])), [memberList]);
  const memberImages = useMemo(() => new Map(memberList.map((m) => [m.id, m.image])), [memberList]);

  const apiIndex = useMemo(() => {
    const map = new Map<string, number>();
    (database.data?.fields ?? []).forEach((f, i) => map.set(f.id, i));
    return map;
  }, [database.data]);

  const allFields = useMemo(
    () => (database.data?.fields ?? []).filter((f) => !HIDDEN.has(f.type)),
    [database.data],
  );
  const visibleFields = useMemo(
    () => (record.data ? allFields.filter((f) => !isHidden(f, record.data!)) : []),
    [allFields, record.data],
  );
  const byOrder = useMemo(
    () => (list: Field[]) =>
      [...list].sort((a, b) => orderKey(a, apiIndex.get(a.id) ?? 0) - orderKey(b, apiIndex.get(b.id) ?? 0)),
    [apiIndex],
  );
  const topFields = useMemo(() => byOrder(visibleFields.filter((f) => zonesOf(f).includes('top'))), [visibleFields, byOrder]);
  const sidebarFields = useMemo(() => byOrder(visibleFields.filter((f) => zonesOf(f).includes('sidebar'))), [visibleFields, byOrder]);
  const bodyFields = useMemo(() => byOrder(visibleFields.filter((f) => zonesOf(f).includes('body'))), [visibleFields, byOrder]);
  /**
   * #780 — field zoning (which of top/sidebar/body a field renders in) is
   * hidden now, per Ievgen's ruling on this ticket: every non-body field
   * renders in ONE unified area instead of split across a top strip and a
   * separate properties sidebar. `topFields` and `sidebarFields` above are
   * UNCHANGED (still read from `zonesOf`/stored config — nothing about the
   * data model moved) and merged here for rendering only; a field whose
   * config lists BOTH zones would otherwise render twice.
   */
  const unifiedFields = useMemo(() => {
    const seen = new Set<string>();
    return byOrder([...topFields, ...sidebarFields].filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true))));
  }, [topFields, sidebarFields, byOrder]);
  /**
   * #780 Rule 1/Rule 2 — real evidence from the Ten Real Records artifact
   * (M1NWWboSsyroxUqunyajSV), not invented thresholds: `report` at 2,770
   * chars on a three-field record was unreadable in a 148px-label grid row;
   * Backlog in Stages linked 45 records, pushing two OTHER fields off
   * screen. A field crossing these leaves the unified grid entirely and
   * renders as its own titled block below it instead — the grid stays
   * scannable, the outlier gets room. 180/12 are the artifact's own
   * LONG/RELBLOCK constants, not eyeballed. Note: the 6-chip inline cap
   * (a SEPARATE, smaller threshold — the artifact's own RELCAP) lives in
   * `ScalarValue` itself (scalar-fields.tsx), since it applies to every
   * relation-shaped chip list, not only ones dense enough to promote here.
   */
  const promotedProseFields = useMemo(() => {
    if (!record.data) return [];
    return unifiedFields.filter((f) => {
      const v = record.data!.values[f.apiName];
      return f.type === 'text' && typeof v === 'string' && v.length > 180;
    });
  }, [unifiedFields, record.data]);
  const promotedRelationFields = useMemo(() => {
    if (!record.data) return [];
    return unifiedFields.filter((f) => {
      const v = record.data!.values[f.apiName];
      return f.type === 'relation' && Array.isArray(v) && v.length > 12;
    });
  }, [unifiedFields, record.data]);
  /**
   * #780 — the status strip: a fixed, non-configurable summary row under the
   * title (workflow state, an assignee-shaped field, a due-date-shaped
   * field, watcher count), per the design screenshots — NOT a return of the
   * old "pin any field to top" mechanism (that's the zoning feature being
   * hidden). `workflow` is capped at one per database by the schema itself
   * (#172), so `.find` is unambiguous; assignee/due have no such first-class
   * concept in the data model, so this is a best-effort pick of the first
   * matching type among fields that would have shown near the top before —
   * flagged on the ticket as provisional, not a designed mapping.
   * #809: it reads the stored `top` zone and falls back to that heuristic only while a database has none.
   */
  const strip = useMemo(() => stripFields({ topFields, visibleFields, unifiedFields }), [topFields, visibleFields, unifiedFields]);
  /**
   * #937 — a field shown as a chip in the row under the title is not repeated in the grid below. The
   * grid used to be `topFields + sidebarFields` from when the row was hidden (#780); the row is back
   * (#809), so the grid is everything the row does NOT already show. Unpinning a field puts it back here,
   * because `strip` is what the row renders.
   */
  const gridFields = useMemo(
    () => gridFieldsExcludingStrip(unifiedFields, strip, [...promotedProseFields, ...promotedRelationFields]),
    [unifiedFields, promotedProseFields, promotedRelationFields, strip],
  );
  /** #780 — the artifact's own four collapsible headings, in its own order. */
  const FIELD_GROUP_ORDER: FieldGroup[] = ['Details', 'Links', 'Computed', 'System'];
  /**
   * #937 — the heading the person reads. The first group is stored and collapsed under the key `Details`, but a
   * record very often also has a rich-text field NAMED "Details" with its own heading; two headings reading
   * DETAILS on one screen. Only the label changes, so every stored collapsed-state keeps working.
   */
  const GROUP_LABEL: Record<FieldGroup, string> = { Details: 'Properties', Links: 'Links', Computed: 'Computed', System: 'System' };
  const groupedFields = useMemo(() => {
    const groups = new Map<FieldGroup, Field[]>(FIELD_GROUP_ORDER.map((g) => [g, []]));
    for (const f of gridFields) groups.get(fieldGroup(f))!.push(f);
    return FIELD_GROUP_ORDER.map((g) => [g, groups.get(g)!] as const).filter(([, fs]) => fs.length > 0);
  }, [gridFields]);
  // #780 — one useCollapsedSection call per POSSIBLE group, fixed at 4 and
  // unconditional (never inside groupedFields' own .map, which varies in
  // length per record) — hooks can't be called a variable number of times;
  // same reasoning as the file's own comment above propDrag about hook order.
  const detailsSection = useCollapsedSection(db, 'field-group-details');
  const linksSection = useCollapsedSection(db, 'field-group-links');
  const computedSection = useCollapsedSection(db, 'field-group-computed');
  const systemSection = useCollapsedSection(db, 'field-group-system');
  const groupSection: Record<FieldGroup, ReturnType<typeof useCollapsedSection>> = {
    Details: detailsSection,
    Links: linksSection,
    Computed: computedSection,
    System: systemSection,
  };
  /**
   * #310 — the description joins the body ordering model.
   *
   * It is NOT a field (it's a versioned `documents` row), so it has no field config
   * to carry entity_order. Its position and visibility live on the DATABASE, and it
   * takes part here as a virtual item so one drag reorders fields and the
   * description together, in a single integer space.
   */
  const descriptionHidden = database.data?.descriptionHidden === true;
  const descriptionOrder = database.data?.descriptionOrder;
  const bodyItems = useMemo(() => {
    const items: Array<{ id: string; field?: Field }> = bodyFields.map((f) => ({ id: f.id, field: f }));
    if (descriptionHidden) return items;
    // null order = the historical position: after every body field.
    const at = descriptionOrder == null ? items.length : Math.max(0, Math.min(items.length, descriptionOrder));
    items.splice(at, 0, { id: DESCRIPTION_ITEM_ID });
    return items;
  }, [bodyFields, descriptionHidden, descriptionOrder]);

  // #301: the rows that actually participate in the drag. Everything in the body is
  // sortable when the schema is editable; nothing is when it isn't. Renumbering must
  // run over THIS list, or a drop would rewrite entity_order for rows the user can't
  // move and the persisted order wouldn't match the order the drag previewed.
  const sortableBodyIds = useMemo(
    () => (schemaEditable ? bodyItems.map((i) => i.id) : []),
    [schemaEditable, bodyItems],
  );
  // Fields eligible to be pinned to the top strip (movable, not already there).
  const topCandidates = useMemo(
    () => visibleFields.filter((f) => f.type !== 'rich_text' && !isCollection(f) && !zonesOf(f).includes('top')),
    [visibleFields],
  );
  const hiddenFields = useMemo(
    () => (record.data ? allFields.filter((f) => isHidden(f, record.data!)) : []),
    [allFields, record.data],
  );
  const [showHidden, setShowHidden] = useState(false);
  // #1019 — strip properties the person has asked to fill in through "+ Add property".
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());

  const setFieldConfig = useSetFieldConfig(ws, db);
  const reorderFieldPositions = useReorderFields(ws, db);
  const sensors = useSortableSensors();

  /**
   * #310 — reorder a body list that mixes fields with the description block. One
   * integer space: each item's new index is persisted to its own home — a field's to
   * its `entity_order` field-config, the description's to the database's
   * `description_order`.
   */
  function reorderBody(items: Array<{ id: string; field?: Field }>, event: DragEndEvent) {
    if (!event.over || event.active.id === event.over.id) return;
    const from = items.findIndex((i) => i.id === event.active.id);
    const to = items.findIndex((i) => i.id === event.over!.id);
    if (from < 0 || to < 0) return;
    arrayMove(items, from, to).forEach((item, i) => {
      if (item.id === DESCRIPTION_ITEM_ID) {
        if (database.data?.descriptionOrder !== i) updateDescription.mutate({ description_order: i });
        return;
      }
      const f = item.field!;
      if (orderKey(f, apiIndex.get(f.id) ?? 0) !== i) {
        setFieldConfig.mutate({ fieldId: f.id, config: { entity_order: i } });
      }
    });
  }

  /**
   * Ticket #1528 — a field dropped on another in the same group: the Display menu's own order (`position`, through
   * `useReorderFields`), plus the record's own order for any field in the group that has one. See `recordFieldDragPlan`.
   */
  function dropField(group: Field[], activeId: string, overId: string) {
    const plan = recordFieldDragPlan(database.data?.fields ?? [], group.map((f) => f.id), activeId, overId);
    if (plan.moves.length) reorderFieldPositions.mutate(plan.moves);
    for (const o of plan.entityOrder) setFieldConfig.mutate({ fieldId: o.fieldId, config: { entity_order: o.order } });
  }

  function reorderWithin(list: Field[], event: DragEndEvent) {
    if (!event.over || event.active.id === event.over.id) return;
    const from = list.findIndex((f) => f.id === event.active.id);
    const to = list.findIndex((f) => f.id === event.over!.id);
    if (from < 0 || to < 0) return;
    arrayMove(list, from, to).forEach((f, i) => {
      if (orderKey(f, apiIndex.get(f.id) ?? 0) !== i) {
        setFieldConfig.mutate({ fieldId: f.id, config: { entity_order: i } });
      }
    });
  }
  /**
   * "Follow the database order" (#414 AC2) — the way back out of the one-way door.
   *
   * Clears `entity_order` on every field that carries one and returns the
   * description to its unset position, after which `orderKey` falls back to the
   * field's API position and the properties panel matches the grid again.
   *
   * One mutation per field rather than a bulk endpoint: the same
   * `setFieldConfig` path the drags already use, so there is no second way to
   * write this config that could drift from the first. A database with enough
   * fields for that to be slow has a bigger problem than this button.
   */
  function followDatabaseOrder() {
    const plan = resetOrderPlan(allFields, descriptionOrder);
    for (const fieldId of plan.fieldIds) setFieldConfig.mutate({ fieldId, config: { entity_order: null } });
    if (plan.clearDescription) updateDescription.mutate({ description_order: null });
  }

  /** Toggle a field's presence in a zone (MN-077). Unchecking the last zone hides the field. */
  const toggleZone = (field: Field, zone: Zone) => {
    const cur = zonesOf(field);
    const next = cur.includes(zone) ? cur.filter((z) => z !== zone) : [...cur, zone];
    if (next.length === 0) setFieldConfig.mutate({ fieldId: field.id, config: { entity_hidden: true } });
    else setFieldConfig.mutate({ fieldId: field.id, config: { entity_zones: next, entity_hidden: false } });
  };

  /** #809 — add a field to, or take one out of, the row under the title. Writes the stored `top` zone. */
  const setStripMember = (field: Field, on: boolean) => {
    for (const w of stripPlan({ current: strip, field, on })) {
      setFieldConfig.mutate({ fieldId: w.field.id, config: { entity_zones: w.zones } });
    }
  };

  // #740 AC2 — three tabs (Activity/Comments/About), per Ievgen's answer to the
  // "Contents" ambiguity: it was never a fourth tab, it was "About" garbled.
  const [tab, setTab] = useState<RecordPanelTab>('activity');
  // Ticket #1277 — the draft store is a module singleton (comment-draft.ts), so a half-typed comment survives the layout switch AND
  // leaving the record and coming back. Dropping drafts of another workspace is the workspace layout's job (onWorkspaceChange).
  // Ticket #1277 — 900px and wider the panel is the side column; below it the SAME panel stacks under the fields (record-layout.ts).
  const sideBeside = useMediaQuery(RECORD_SPLIT_QUERY);
  // Ticket #1277 item 6 — the peek's own tabs: Details (everything the peek already showed) and Comments (the full page's component).
  // Activity stays on the full page only; the peek has no third tab.
  const [peekTab, setPeekTab] = useState<PeekTab>('details');
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  // #937 — the title is a textarea that grows to its text: a record title wraps, it is never cut to one line with an ellipsis.
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const titleText = titleDraft ?? record.data?.title ?? '';
  // Ticket #1326 — arrived from a quick-add / New (`?new=1`): put the cursor in the title once the record has rendered,
  // then drop the flag so a refresh or Back does not steal focus. Only the record's own route (no `variant`): a peek
  // pane beside a view must not grab focus from the view.
  const recordLoaded = !!record.data;
  const databaseLoaded = !!database.data;
  useEffect(() => {
    if (variant || !recordLoaded || typeof window === 'undefined') return;
    if (!wantsTitleFocus(window.location.search)) return;
    const el = titleRef.current;
    if (!el) return; // gate still showing — retry on the next render
    el.focus();
    const url = new URL(window.location.href);
    url.searchParams.delete(NEW_RECORD_PARAM);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [variant, recordLoaded, databaseLoaded]);
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [titleText]);
  // Also re-fit when the pane is resized (a split view or a rotated phone changes where the title wraps).
  useEffect(() => {
    const el = titleRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      // Only a WIDTH change moves the wrap point; reacting to our own height write would loop.
      if (el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  /**
   * #780 — Ievgen's ruling: the side panel is collapsible by the user, open
   * by default on the full record page, and auto-collapsed on mount when
   * opened as a split-screen panel (a halved viewport shouldn't also lose
   * 344px to a panel nobody asked to see). `onClose` is passed ONLY for the
   * split-panel case (see this component's own prop doc above) — the same
   * signal already used to distinguish "Close dismisses the panel" from
   * "Close navigates back" — so it doubles as the panel-vs-primary check
   * here rather than inventing a second one. Lazy initializer: this only
   * needs to run once at mount, matching "auto-collapse on open", not on
   * every render.
   *
   * Simple version, not persisted across remounts or sessions — a manual
   * expand "sticks" only as long as this component instance stays mounted.
   * Otto's own note allowed this: "if that's awkward given how split-
   * screen-host mounts, do the simple version and note it on #780." Doing
   * that: `RecordSurface`/the panel host key records by id, so navigating to
   * a DIFFERENT record in the same panel does NOT remount this component in
   * every case, which means the simple version mostly holds already; a full
   * page reload resets it, which is the one gap.
   */
  const [sidePanelCollapsed, setSidePanelCollapsed] = useState(() => Boolean(onClose));
  // #936 — the Fields popover is opened from the ⋯ menu's "Customize fields…".
  const [fieldsOpen, setFieldsOpen] = useState(false);
  // #312 — retire the title draft only once the saved value has actually arrived, so
  // the input never falls back to a stale title mid-save. If the save fails the draft
  // stays, which is the right outcome: the user keeps what they typed.
  const serverTitle = record.data?.title;
  useEffect(() => {
    if (titleDraft !== null && serverTitle === titleDraft) setTitleDraft(null);
  }, [serverTitle, titleDraft]);

  // Resizable properties sidebar (#198). `columnsRef` measures the body+aside
  // flex row so the drag/keyboard math can keep the body from getting too
  // narrow. Width applies only at lg+ (see the inline style + ResizeHandle).
  const columnsRef = useRef<HTMLDivElement | null>(null);
  const { width: sidebarWidth, setWidth: setSidebarWidth, persist: persistSidebarWidth } =
    useRecordSidebarWidth();

  /*
   * #409/#412/#415 — one presentation for all three property zones (top chips,
   * body, sidebar). Only one drag runs at a time, so a single hook serves them;
   * `label` resolves a field id to its display name, which is what #415 needs —
   * these lists are keyed by field uuid, so the stock announcements were hex.
   *
   * ABOVE the early returns below, and it must stay there. #412 landed it after
   * them, which meant this component called 110 hooks while the record was
   * loading and 111 once it arrived — "Rendered more hooks than during the
   * previous render", and every record page was a blank error boundary on main.
   * Any hook added to RecordDetail belongs in this block, not further down.
   */
  const fieldLabel = (id: string) => visibleFields.find((f) => f.id === id)?.displayName;
  const propDrag = useDragPresentation(fieldLabel);

  // #780 — same rule as propDrag above: hooks belong here, not after the
  // early returns. Regression fix: the watchers endpoint does NOT accept a
  // pretty slug the way useRecordQuery does — it 500s on every poll when
  // `rec` (the raw route param) is one. `record.data?.id` is the resolved
  // uuid, available here as soon as the fetch above completes even though we
  // are still ahead of the early-return guards; `useWatchers`'s `enabled`
  // guard keeps this from firing at all until that id exists.
  const watchers = useWatchers(ws, db, record.data?.id ?? '');

  // #1291 — a record or a database that is not there for this person (404/403) is the 404 page; a failed load is a Retry; only a
  // load in flight says Loading. A record's database counts: a record of a database you cannot see is not there for you either.
  const recordGate = combineEntityStates(entityState(record), entityState(database));
  const blocked = entityGateView(recordGate, () => {
    void record.refetch();
    void database.refetch();
  });
  if (blocked) return blocked;
  if (recordGate.kind === 'loading' || !record.data) return <p className="p-6 text-sm text-muted">Loading…</p>;

  // The route param can be a pretty `slug-{number}` (MN-087); every child + mutation
  // must use the resolved UUID, never the raw param.
  const recordId = record.data.id;
  // #996 — the three ways the host shows a record (see the `variant` prop). `pageLayout` is the two full-page ones: the
  // route and the expanded peek, whose content is centred at the prototype's 720 (`.recwrap`) instead of left-aligned.
  const peek = variant === 'peek';
  const pageLayout = variant !== 'peek';

  // MN-131: when the title field is in `computed` mode (#130) the name is derived
  // from a template and materialized server-side — it must be read-only here.
  const titleComputed =
    ((database.data?.fields ?? []).find((f) => f.type === 'title')?.config as { name_mode?: string } | undefined)
      ?.name_mode === 'computed';
  const titleReadOnly = readOnly || titleComputed;

  // #1019 — which strip properties are drawn: those with a value, plus any asked for through "+ Add property".
  const stripParts = partitionStrip(
    strip.fields,
    (f) => (AUDIT_TYPES.has(f.type) ? true : record.data?.values[f.apiName]),
    revealed,
  );
  // #1060 — what the strip draws: the strip's own values, plus any field asked for through "+ Add property" (even one that is not
  // in the strip's configuration), and the empty eligible fields that remain are what "+ Add property" offers.
  const stripValueOf = (f: Field) => (AUDIT_TYPES.has(f.type) ? true : record.data?.values[f.apiName]);
  const stripShown = [
    ...stripParts.shown,
    ...visibleFields.filter((f) => revealed.has(f.id) && !strip.fields.some((s) => s.id === f.id) && f.type !== 'button'),
  ];
  const stripAddable = addableProperties(visibleFields, stripShown, stripValueOf);
  const vp = {
    ws,
    db,
    rec: recordId,
    record: record.data,
    members: memberList,
    memberNames,
    memberImages,
    readOnly,
    schemaEditable,
    onToggleZone: toggleZone,
    onCommit: (field: Field, value: unknown) => updateRecord.mutate({ rec: recordId, values: { [field.apiName]: value } }),
  };

  // Ticket #1277 — the Activity / Comments / About panel body, mounted by exactly one of the two layouts (side column or stacked).
  const panelBody = (
    <>
    {tab === 'activity' ? (
      <ActivityPanel ws={ws} db={db} rec={recordId} />
    ) : tab === 'comments' ? (
      !canComment ? (
        <p className="text-body text-muted">You can view this item but not comment on it.</p>
      ) : (
        <CommentsPanel
          ws={ws}
          db={db}
          rec={recordId}
          members={memberList}
          currentUserId={session?.user.id ?? ''}
          isAdmin={workspace.data?.role === 'admin'}
          drafts={commentDrafts}
        />
      )
    ) : (
      <AboutPanel
        ws={ws}
        db={db}
        rec={recordId}
        members={memberList}
        databaseName={databaseDisplayName(database.data)}
        spaceName={spaceName}
        recordHandle={recordHandle(record.data)}
        createdAt={record.data.created_at}
        updatedAt={record.data.updated_at}
        myAccess={database.data?.my_access}
      />
    )}
    </>
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {/* #780 — top chrome: 47px tall (9px/14px padding), 1px bottom border,
          never scrolls — measured from the design artifact (BhswniXwukzMpZE4kW9iJs)
          at 1270px. Was page padding with no border/height of its own. */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border-default px-3.5 py-[9px]">
        {/* Breadcrumb (#197): Space › Database › #id. Database links to its list
            view and carries the db colour/icon; Space is text-only (no dedicated
            space route yet). Route-back is preserved by the Close control. */}
        {/* #996 — the expanded page names where it came from and goes back to it: a labelled button, not the
            vertical strip that used to stand in for the view. */}
        {variant === 'expanded' && onToggleMaximize && (
          <button
            type="button"
            onClick={onToggleMaximize}
            aria-label={`Back to ${backLabel || 'the list'}`}
            title={`Back to ${backLabel || 'the list'}`}
            className="mr-1 inline-flex h-7 max-w-[12rem] shrink-0 items-center gap-1.5 rounded px-1.5 text-body text-muted hover:bg-hover hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">Back</span>
          </button>
        )}
        <nav
          aria-label="Breadcrumb"
          className="flex min-w-0 items-center gap-0.5 text-body text-muted"
        >
          {spaceName && (
            <>
              <span className="hidden max-w-[9rem] truncate sm:inline" title={spaceName}>
                {spaceName}
              </span>
              {/* #706 — the breadcrumb chevrons KEEP faint: aria-hidden separators
                  with no text, judged as non-text graphics at 3:1, which faint clears. */}
              <ChevronRight className="hidden h-3.5 w-3.5 shrink-0 text-faint sm:inline" aria-hidden />
            </>
          )}
          <Link
            href={`/w/${ws}/d/${db}`}
            className="inline-flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 hover:bg-hover hover:text-ink"
          >
            <DbMarker icon={database.data?.icon} color={database.data?.color} id={database.data?.id} />
            <span className="truncate">{databaseDisplayName(database.data)}</span>
          </Link>
          {recordHandle(record.data) !== null && (
            <>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
              <span className="shrink-0 tabular-nums text-muted" title={record.data.identifier ? 'Identifier' : 'Public id'} data-testid="record-handle">
                {recordHandle(record.data)}
              </span>
            </>
          )}
        </nav>
        {/* #936 — pinned to the right edge (`ml-auto`), two groups split by a divider: content actions, then
            window controls. Close is always last.
            #996 — in a PEEK the header is only Expand · ⋯ · Close: star, watch, the comments-and-activity toggle and
            the collapse-to-rail control are items of the ⋯ menu (nothing removed, two clicks away). */}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!peek && (
            <>
              {variant === 'expanded' && <CopyLinkButton ws={ws} db={db} rec={record.data ?? { id: recordId }} />}
              <StarButton ws={ws} rec={recordId} />
              {/* #780 — promoted to a header icon, matching the design artifact's
                  cluster (star/watch/copy-link/split-view/delegate/actions). Reuses
                  the same fetch/mutation the About tab's watcher list already used. */}
              <WatchButton ws={ws} db={db} rec={recordId} />
            </>
          )}
          {/* The ⋯ menu also holds "Customize fields…" (#936): the Fields popover opens from an invisible anchor
              laid over the ⋯ button, so it appears where the person just clicked. */}
          <span className="relative inline-flex">
            <RecordActions
              ws={ws}
              db={db}
              dbName={database.data?.name ?? ''}
              rec={recordId}
              recTitle={record.data?.title}
              recNumber={record.data?.number}
              fields={allFields}
              readOnly={readOnly}
              canCreate={schemaEditable}
              isAdmin={workspace.data?.role === 'admin'}
              onGone={onClose}
              onCustomizeFields={schemaEditable ? () => setTimeout(() => setFieldsOpen(true), 0) : undefined}
              extraItems={
                peek ? (
                  <>
                    <StarMenuItem ws={ws} rec={recordId} />
                    <WatchMenuItem ws={ws} db={db} rec={recordId} />
                    <DropdownMenuItem onSelect={() => setSidePanelCollapsed((c) => !c)}>
                      <PanelRight className="mr-2 h-3.5 w-3.5" />{' '}
                      {sidePanelCollapsed ? 'Show comments & activity' : 'Hide comments & activity'}
                    </DropdownMenuItem>
                    {onCollapse && (
                      <DropdownMenuItem onSelect={onCollapse}>
                        <PanelLeftClose className="mr-2 h-3.5 w-3.5" /> Collapse to side rail
                      </DropdownMenuItem>
                    )}
                  </>
                ) : undefined
              }
            />
            {schemaEditable && (
              <FieldsPopover ws={ws} db={db} fields={allFields} anchorOnly open={fieldsOpen} onOpenChange={setFieldsOpen} />
            )}
          </span>
          {!peek && (
            <>
              <span className="mx-1 h-4 w-px shrink-0 bg-border-default" aria-hidden />
              {/* #780 — Ievgen's ruling: collapsible by the user, open by default
                  on the full page, auto-collapsed on mount in split view (see
                  sidePanelCollapsed's own lazy init above). */}
              <Tooltip label={sidePanelCollapsed ? 'Show comments & activity' : 'Hide comments & activity'}>
                <button
                  type="button"
                  aria-label={sidePanelCollapsed ? 'Show comments & activity' : 'Hide comments & activity'}
                  className={HEADER_ICON_BTN}
                  onClick={() => setSidePanelCollapsed((c) => !c)}
                >
                  <PanelRight className={cn('h-4 w-4', !sidePanelCollapsed && 'text-primary-text')} />
                </button>
              </Tooltip>
            </>
          )}
          {/* Split-panel chrome (#167): collapse to a peek-rail, and maximize /
              restore the split area. Only present when the host mounts this record
              as a panel. A peek keeps only Expand; collapse moved into the ⋯, and an expanded page
              has its labelled Back instead of a restore icon. */}
          {onCollapse && !variant && (
            <Tooltip label="Collapse to side rail">
              <button
                type="button"
                aria-label="Collapse to side rail"
                className={HEADER_ICON_BTN}
                onClick={onCollapse}
              >
                <PanelLeftClose className="h-4 w-4" />
              </button>
            </Tooltip>
          )}
          {onToggleMaximize && variant !== 'expanded' && (
            <Tooltip label={isMaximized ? 'Restore split view' : variant === 'peek' ? 'Expand to full page' : 'Expand to full width'}>
              <button
                type="button"
                aria-label={isMaximized ? 'Restore split view' : variant === 'peek' ? 'Expand to full page' : 'Expand to full width'}
                className={HEADER_ICON_BTN}
                onClick={onToggleMaximize}
              >
                {isMaximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
            </Tooltip>
          )}
          <Tooltip label="Close">
          <button
            type="button"
            aria-label="Close"
            className={HEADER_ICON_BTN}
            onClick={() => {
              // In a split panel, Close dismisses the panel (#146). On the full
              // page, the one back rule (#962): return to wherever they came from,
              // or to the database view for a pasted link / fresh tab.
              if (onClose) onClose();
              else backOrParent(router, `/w/${ws}/d/${db}`);
            }}
          >
            <X className="h-4 w-4" />
          </button>
          </Tooltip>
        </div>
      </div>

      {/* #780 — three independent regions per the design artifact: top chrome
          (above, never scrolls), MAIN (own scroll) and the fixed 344px SIDE
          panel (own scroll, hidden below 900px total width — the artifact's
          own breakpoint, distinct from Tailwind's 1024px `lg:`). This is a
          genuine architectural change from the single-shared-scroller the
          rest of the app uses (MN-117: "main must be the scroll container") —
          the outer app shell's own <main> still wraps this route like every
          other, but this component now fills it (`h-full` above) and owns
          its OWN two scrollers instead of relying on the shell's scroll.
          Verified live: the shell's own scroll never activates because this
          subtree never overflows it, so this isn't the "two nested
          scrollers" failure #462 fixed — that was two scrollers BOTH trying
          to scroll the SAME content; here exactly one of the three regions
          scrolls at a time, by design. */}
      {peek && (
        <Tabs
          label="Item sections"
          idBase={`peek-${recordId}`}
          options={PEEK_TABS}
          value={peekTab}
          onChange={setPeekTab}
          className="shrink-0"
        />
      )}
      <div className="flex min-h-0 flex-1">
        {/* MAIN: title, status strip, unified fields, collections + rich
            sections, description, attachments. Its own scroll region. */}
        <div
          className={cn('min-w-0 flex-1 overflow-y-auto px-[26px] pb-[60px] pt-[22px]', peek && peekTab !== 'details' && 'hidden')}
          style={{ minWidth: SIDEBAR_MIN_BODY_W }}
          {...(peek ? { role: 'tabpanel', id: tabPanelId(`peek-${recordId}`, 'details'), 'aria-labelledby': tabId(`peek-${recordId}`, 'details') } : {})}
        >
          <div className={cn(pageLayout && 'mx-auto w-full max-w-[720px]')}>
          <div className="mb-4 flex items-center gap-2">
            {/* #675 — this placeholder STAYS faint, and it is measured rather than
                a taste call. At text-2xl (24px) it is WCAG LARGE TEXT (>=24px), so the bar is
                3:1, not 4.5 — and this input is bg-transparent over --bg-app,
                where --text-faint measures 3.22:1 in light and 4.24:1 in dark
                (measured live, both themes). It already passes.

                Which leaves the design question, and it points the same way: the
                "Untitled" ghost is not an instruction, it is the ABSENCE of a
                title. Darkening it would make an untitled record look like one
                actually titled "Untitled" — trading a passing ratio for a worse
                product. The placeholder->muted rule (#637) is about instructions
                at body size; it is not about every string in a placeholder. */}
            <textarea
              ref={titleRef}
              rows={1}
              className="w-full resize-none overflow-hidden whitespace-pre-wrap break-words bg-transparent text-xl font-bold tracking-[-0.02em] text-ink outline-none placeholder:text-faint read-only:cursor-default sm:text-2xl"
              placeholder="Untitled"
              value={titleDraft ?? record.data.title}
              readOnly={titleReadOnly}
              title={titleComputed ? 'This name is computed from a template — edit the template in the Name field’s settings.' : undefined}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => {
                // #312: don't drop the draft here when it differs — `value` is
                // `titleDraft ?? record.data.title`, so clearing it synchronously
                // snaps the input back to the STALE title until the save's refetch
                // lands, i.e. your new title visibly reverts and then re-applies.
                // The effect below clears it once the server agrees.
                if (titleDraft !== null && titleDraft !== record.data!.title) {
                  updateRecord.mutate({ rec: recordId, values: { name: titleDraft } });
                  return;
                }
                setTitleDraft(null);
              }}
              // Enter commits (it never inserts a line break into a record title).
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  (e.target as HTMLTextAreaElement).blur();
                }
              }}
            />
            {titleComputed && (
              <span
                className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-meta text-muted"
                title="This name is computed from a template — edit the template in the Name field’s settings."
              >
                Computed
              </span>
            )}
            {/* One-click share (#197): always visible next to the title, copies the
                same record URL as the … menu's Copy link. */}
            {!variant && <CopyLinkButton ws={ws} db={db} rec={record.data ?? { id: recordId }} />}
          </div>

          {/* #780 — field zoning's own UI (pin-to-top strip + drag-reorder) is
              HIDDEN, not deleted, per Ievgen's ruling on this ticket: the
              feature, its stored config (entity_zones/entity_order) and this
              code all stay exactly as they are; SHOW_LEGACY_ZONING_UI is the
              literal "conditional that always evaluates false" this ticket's
              own thread asked for when no feature-flag system already covers
              this case. Flip it back to re-enable; nothing here was removed. */}
          {SHOW_LEGACY_ZONING_UI && (topFields.length > 0 || schemaEditable) && (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              {...propDrag.contextProps}
              onDragEnd={(e) => { reorderWithin(topFields, e); propDrag.contextProps.onDragEnd(e); }}
            >
              <SortableContext items={topFields.map((f) => f.id)} strategy={horizontalListSortingStrategy}>
                <div className="mb-5 flex flex-wrap items-center gap-2">
                  {topFields.map((field) => (
                    <TopChip key={field.id} field={field} {...vp} />
                  ))}
                  {schemaEditable && (
                    <TopStripAdd candidates={topCandidates} empty={topFields.length === 0} onPick={(f) => toggleZone(f, 'top')} />
                  )}
                </div>
              </SortableContext>
            </DndContext>
          )}

          {/* #780 — status strip: workflow state + best-effort assignee/due +
              watcher count, per the design screenshots. Hangs under the
              TITLE (same left inset as the title text, not the icon —
              matches the artifact's own `margin-left` offset), not a return
              of field-zoning's pin-to-top UI. #809: the row reads the stored `top` zone, and falls
              back to the type heuristic only while a database has none. */}
          {(strip.fields.length > 0 || (watchers.query.data?.watchers.length ?? 0) > 0) && (
            <StripChipContext.Provider value>
              <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                {/* #1060 (replacing #1019's draft) — every VALUE is the one pill (select, state, relation) or the person (avatar +
                    name), the prototype's `.strip`; a faint label names each value that does not name itself ("Priority [Low]"),
                    and every one carries its field name as a tooltip and aria-label ("Priority: Low"). Empty properties are
                    absent and come back through "+ Add property" — EXCEPT a person or a date (#1089: "Set Assignee", "Set Due date"),
                    the two things set on a new record, which are drawn while empty (`SET_ON_CREATE_TYPES`); an ACTION is the app's secondary button, set apart at the
                    right end, never a tinted chip like a value. */}
                {stripShown.map((field) => {
                  const title = fieldTitle(field, record.data?.values[field.apiName], memberNames);
                  return (
                    <span key={field.id} role="group" aria-label={title} title={title} className="inline-flex min-h-[19px] items-center gap-1.5">
                      {!SELF_EVIDENT_IN_STRIP.has(field.type) && <span className={STRIP_LABEL}>{field.displayName}</span>}
                      <ScalarValue field={field} strip {...vp} />
                    </span>
                  );
                })}
                {!readOnly && stripAddable.length > 0 && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button type="button" className="inline-flex h-[19px] items-center gap-1 text-label text-muted hover:text-ink">
                        <Plus className="h-3 w-3" aria-hidden /> Add property
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                      {stripAddable.map((field) => (
                        <DropdownMenuItem key={field.id} onSelect={() => setRevealed((r) => new Set(r).add(field.id))}>
                          {field.displayName}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {(watchers.query.data?.watchers.length ?? 0) > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-[var(--radius-chip)] px-2 py-1 text-label text-muted">
                    {watchers.query.data!.watchers.length} watching
                  </span>
                )}
                {stripParts.buttons.length > 0 && (
                  <span className="ml-auto flex flex-wrap items-center gap-1.5">
                    {stripParts.buttons.map((field) => (
                      <ScalarValue key={field.id} field={field} strip {...vp} />
                    ))}
                  </span>
                )}
              </div>
            </StripChipContext.Provider>
          )}

          {/* #780 — the unified field area: every field that was in a top or
              sidebar zone renders here now, grouped Details/Links/Computed/
              System per the design artifact's own grouping. Body fields
              (collections, rich text) are unaffected — see the DndContext
              below, unchanged. Ticket #1528 answered the question #780 left open here: a field can be
              dragged into order within its group (see PropertyGroupRows), by the same grip the body uses. */}
          {groupedFields.map(([group, fields]) => (
            <div key={group} className="mb-1.5">
              <button
                type="button"
                onClick={groupSection[group].toggle}
                className={cn('flex h-6.5 w-full items-center gap-1.5 hover:text-ink-secondary', SECTION_LABEL)}
              >
                <ChevronRight
                  className={cn('h-3 w-3 shrink-0 transition-transform', !groupSection[group].collapsed && 'rotate-90')}
                  aria-hidden
                />
                {GROUP_LABEL[group]}
                <span className="h-px flex-1 bg-border-default" aria-hidden />
              </button>
              <CollapsibleBody collapsed={groupSection[group].collapsed}>
                <PropertyGroupRows
                  fields={fields}
                  // Ticket #1528 — inside its group only, and never the fixed System group; the right is the one the Display menu needs.
                  draggable={schemaEditable && group !== 'System'}
                  onDrop={(activeId, overId) => dropField(fields, activeId, overId)}
                  vp={vp}
                />
              </CollapsibleBody>
            </div>
          ))}
          {schemaEditable && (
            <div className="mb-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
              <AddFieldRow ws={ws} db={db} />
              <TopRowMenu
                candidates={visibleFields.filter(canPinToStrip)}
                selectedIds={new Set(strip.fields.map((f) => f.id))}
                configured={strip.configured}
                onToggle={setStripMember}
              />
            </div>
          )}
          {/* #780 — provisional home for two controls that only lived inside
              the now-hidden Properties aside: the hidden-fields list and the
              #414 "two orders" banner. Flagged on the ticket for Dara to give
              a real placement; this keeps them reachable rather than gone. */}
          {schemaEditable && hasOwnRecordOrder(allFields, descriptionOrder) && (
            <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-muted">
              <span>Arranged for items, so it no longer follows the database order.</span>
              <button
                type="button"
                onClick={followDatabaseOrder}
                disabled={setFieldConfig.isPending}
                className="font-medium text-primary-text underline underline-offset-2 disabled:opacity-50"
              >
                Follow the database order
              </button>
            </div>
          )}
          {schemaEditable && (hiddenFields.length > 0 || descriptionHidden) && (
            <div className="mb-1.5">
              <button
                className="flex items-center gap-1 text-label text-muted hover:text-ink"
                onClick={() => setShowHidden((s) => !s)}
              >
                {showHidden ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                {hiddenFields.length + (descriptionHidden ? 1 : 0)} hidden
              </button>
              {showHidden && (
                <>
                  {descriptionHidden && (
                    <div className="flex items-center justify-between py-1 text-body text-muted">
                      <span>Description</span>
                      <button
                        type="button"
                        className="rounded px-1.5 py-0.5 text-label text-info hover:bg-hover"
                        onClick={() => updateDescription.mutate({ description_hidden: false })}
                      >
                        Show
                      </button>
                    </div>
                  )}
                  {hiddenFields.map((field) => (
                    <HiddenFieldRow key={field.id} ws={ws} db={db} field={field} />
                  ))}
                </>
              )}
            </div>
          )}

          {/* Ticket #1499: while an agent works on this record, one quiet line says so; "See its steps" opens the Activity tab on the live block. The peek has no Activity tab, so no line there. */}
          {!peek && (
            <RunWatchLine
              ws={ws}
              rec={recordId}
              onSeeSteps={() => {
                setTab('activity');
                setSidePanelCollapsed(false);
                window.setTimeout(() => document.getElementById('run-watch')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 60);
              }}
            />
          )}

          {/* #780 Rule 2 — a relation field with more than 12 links leaves the
              grid and becomes its own titled block with a count, per the Ten
              Real Records artifact (Backlog in Stages: 45 links). Still capped
              at 6 inline chips + "+N more" (ScalarValue's own cap), same as
              every relation chip list — this block only changes WHERE it
              renders, not how the chips themselves render. */}
          {/* #954 — the vertical rhythm between long blocks has ONE owner: this container. Each block used
              to set its own margin (`mt-6` here, `mb-5` on rich text, nothing on the description), so after a
              promoted block the description header sat 0px below it and 8px above its own body, and read as
              the footer of the block above. 24px above a header against 6px below it can only read as
              belonging to what is under it. */}
          <div className="mt-6 space-y-6">
          {promotedRelationFields.map((field) => {
            const count = Array.isArray(record.data!.values[field.apiName])
              ? (record.data!.values[field.apiName] as unknown[]).length
              : 0;
            return (
              <div key={field.id}>
                <div className="mb-1.5 flex items-center gap-2">
                  <h4 className="text-body font-semibold text-ink">{field.displayName}</h4>
                  <span className="rounded border border-border-default px-1 font-mono text-micro text-muted">
                    {count} linked
                  </span>
                </div>
                <ScalarValue field={field} {...vp} />
              </div>
            );
          })}

          {/* #780 Rule 1 — a text field over 180 characters leaves the grid
              and becomes a titled prose block, clipped with "Show all", per
              the Ten Real Records artifact (a real incident `report` field
              ran 2,770 characters on a three-field record — unreadable in a
              148px-label grid row). The common case, not the exception: five
              of the artifact's ten sampled records had a field long enough
              to trigger this. */}
          {promotedProseFields.map((field) => (
            <PromotedProse
              key={field.id}
              ws={ws}
              db={db}
              field={field}
              text={String(record.data!.values[field.apiName] ?? '')}
              readOnly={readOnly}
              schemaEditable={schemaEditable}
              onToggleZone={toggleZone}
              onCommit={vp.onCommit}
            />
          ))}

          {/* #955 — Linear's text is hidden above; this is the one time it is offered. */}
          {(() => {
            const drift = record.data ? linearDriftText(database.data?.fields ?? [], record.data) : null;
            return drift === null ? null : <LinearDriftNotice text={drift} />;
          })()}

          {/* Ticket #1359 — what this record's posts and uploads to LinkedIn, X and YouTube did. Nothing is drawn for a record never published from. */}
          {!peek && <PublishingCard ws={ws} db={db} rec={recordId} />}

          {/* Body fields: collections (lists), scalars-in-body, rich text — in order.
              All are drag-reorderable via a hover-revealed handle EXCEPT rich-text
              sections, which stay put (founder's call): scalar/collection fields
              reorder around the fixed rich-text blocks. Every field is in the
              SortableContext, but rich-text rows are marked non-sortable so they
              are neither draggable nor a drop target. */}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            {...propDrag.contextProps}
            onDragEnd={(e) => { reorderBody(bodyItems, e); propDrag.contextProps.onDragEnd(e); }}
          >
            {/* #301: a row that isn't sortable must be OUT of this list, not merely
                `disabled`. dnd-kit still lays out and transforms a disabled member,
                which is what made a tall rich-text card slide over its neighbours
                mid-drag and read as one field nested inside another. */}
            <SortableContext items={sortableBodyIds} strategy={verticalListSortingStrategy}>
              {bodyItems.map((item) => {
                // #310 — the description block sorts alongside the fields.
                if (!item.field) {
                  return (
                    <BodyRow key={item.id} rowId={item.id} draggable={schemaEditable}>
                      <DescriptionSection
                        ws={ws}
                        db={db}
                        recordId={recordId}
                        readOnly={readOnly}
                        onHide={
                          schemaEditable
                            ? () => updateDescription.mutate({ description_hidden: true })
                            : undefined
                        }
                      />
                    </BodyRow>
                  );
                }
                const field = item.field;
                // #301: rich-text was draggable={false}, which froze Details /
                // Acceptance Criteria / User Story — exactly the rows a long record
                // most needs moved. Practical now that #309 can collapse them.
                return field.type === 'rich_text' ? (
                  <BodyRow key={field.id} rowId={field.id} draggable={schemaEditable}>
                    <RichTextFieldSection
                      key={`${recordId}:${field.id}`}
                      ws={ws}
                      db={db}
                      field={field}
                      value={record.data.values[field.apiName]}
                      readOnly={readOnly}
                      schemaEditable={schemaEditable}
                      onToggleZone={toggleZone}
                      onCommit={(value) => updateRecord.mutate({ rec: recordId, values: { [field.apiName]: value } })}
                    />
                  </BodyRow>
                ) : field.type === 'relation' ? (
                  <BodyRow key={field.id} rowId={field.id} draggable={schemaEditable}>
                    <CollectionSection field={field} {...vp} />
                  </BodyRow>
                ) : (
                  <BodyRow key={field.id} rowId={field.id} draggable={schemaEditable}>
                    <BodyScalar field={field} {...vp} />
                  </BodyRow>
                );
              })}
            </SortableContext>
            <DragPreview>
              {propDrag.activeId && (
                <div className="rounded-[var(--radius-control)] border border-border-default bg-card px-2 py-1 text-body text-ink shadow-[var(--shadow-lifted)]">
                  {fieldLabel(propDrag.activeId) ?? ''}
                </div>
              )}
            </DragPreview>
          </DndContext>
          </div>

          {/* #740 AC1 — no longer a default block; own margin lives inside
              AttachmentsStrip now, since it renders nothing (no wrapper div,
              no blank space) for a database with no attachment field and no
              pre-existing attachments on this record. */}
          <AttachmentsStrip
            ws={ws}
            db={db}
            rec={recordId}
            readOnly={readOnly}
            hasAttachmentField={allFields.some((f) => f.type === 'attachment')}
          />

          {/* Ticket #1440 - the record's signature requests (mock 5). Renders nothing for a record never sent for signature. */}
          <SignaturesPanel ws={ws} db={db} rec={recordId} canEdit={!readOnly} />

          {/* Ticket #1277 (Otto, 2026-11-15) — below 900px the side column cannot fit, so the SAME panel stacks under the fields after a
              hairline and scrolls with the page (no inner scroll). Fields first, then the tabs; one mounted layout at a time. */}
          {!peek && !sidePanelCollapsed && !sideBeside && (
            <section aria-label="Comments and activity" className="mt-6 border-t border-border-default pt-1">
              <Tabs
                label="Item panel"
                idBase={`rec-${recordId}`}
                options={panelTabs}
                value={tab}
                onChange={setTab}
                className="px-0"
              />
              <div
                role="tabpanel"
                id={tabPanelId(`rec-${recordId}`, tab)}
                aria-labelledby={tabId(`rec-${recordId}`, tab)}
                className="py-3.5"
              >
                {panelBody}
              </div>
            </section>
          )}
          </div>
        </div>

        {/* Ticket #1277 item 6 — the peek's Comments tab: the SAME CommentsPanel the full page's side panel mounts (read and answer
            without leaving the view). Mounted only while its tab is selected, so it fetches nothing for a peek nobody reads. */}
        {peek && peekTab === 'comments' && (
          <div
            role="tabpanel"
            id={tabPanelId(`peek-${recordId}`, 'comments')}
            aria-labelledby={tabId(`peek-${recordId}`, 'comments')}
            className="min-w-0 flex-1 overflow-y-auto px-[26px] pb-[60px] pt-[16px]"
          >
            {!canComment ? (
              <p className="text-body text-muted">You can view this item but not comment on it.</p>
            ) : (
              <CommentsPanel
                ws={ws}
                db={db}
                rec={recordId}
                members={memberList}
                currentUserId={session?.user.id ?? ''}
                isAdmin={workspace.data?.role === 'admin'}
              />
            )}
          </div>
        )}

        {/* #780 — SIDE: fixed 344px, never flexes, hidden entirely below a
            900px TOTAL width (the artifact's own breakpoint — deliberately
            not Tailwind's 1024px `lg:`, which is what the app's other
            two-column layouts use; this one page follows the design's own
            number instead). Own scroll region; the tab bar is pinned above
            it (outside `.side-scroll` in the artifact), so switching tabs
            never requires scrolling back up. Activity/Comments/About moved
            here from the bottom of MAIN — same three panels, same content,
            just relocated per the design. */}
        {!sidePanelCollapsed && sideBeside && (
        <aside className="hidden w-[344px] shrink-0 flex-col border-l border-border-default min-[900px]:flex">
          <div className="shrink-0 px-2 pt-[7px]">
            <Segmented
              label="Item panel"
              options={panelTabs}
              value={tab}
              onChange={setTab}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
            {panelBody}
          </div>
        </aside>
        )}

        {/* #780 — the OLD resizable Properties sidebar: HIDDEN, not deleted,
            same SHOW_LEGACY_ZONING_UI flag as the top-strip block above.
            Scalar fields that used to render here now render in the unified
            field area in MAIN instead (see groupedFields above). */}
        {SHOW_LEGACY_ZONING_UI && (
        <>
        <ResizeHandle
          width={sidebarWidth}
          containerRef={columnsRef}
          onResize={setSidebarWidth}
          onCommit={persistSidebarWidth}
        />
        <aside
          style={{ '--rec-sidebar-w': `${sidebarWidth}px` } as CSSProperties}
          className="w-full shrink-0 lg:sticky lg:top-6 lg:w-[var(--rec-sidebar-w)]"
        >
          <div className="rounded-[var(--radius-card)] border border-border-default bg-card">
            <div className="flex items-center justify-between border-b border-border-default px-3 py-2">
              <span className="text-meta font-semibold uppercase tracking-wider text-muted">Properties</span>
              {schemaEditable && (
                <FieldPicker
                  label="Add a property"
                  candidates={visibleFields.filter((f) => !zonesOf(f).includes('sidebar') && !isCollection(f) && f.type !== 'rich_text')}
                  onPick={(f) => toggleZone(f, 'sidebar')}
                />
              )}
            </div>
            {/* #414 — two orders are fine; two orders that LOOK like one are not.
                Shown only when this database actually has its own arrangement, so
                the default case stays quiet. */}
            {schemaEditable && hasOwnRecordOrder(allFields, descriptionOrder) && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-default px-3 py-2 text-meta text-muted">
                <span>Arranged for items, so it no longer follows the database order.</span>
                <button
                  type="button"
                  onClick={followDatabaseOrder}
                  disabled={setFieldConfig.isPending}
                  className="font-medium text-primary-text underline underline-offset-2 disabled:opacity-50"
                >
                  Follow the database order
                </button>
              </div>
            )}
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              {...propDrag.contextProps}
              onDragEnd={(e) => { reorderWithin(sidebarFields, e); propDrag.contextProps.onDragEnd(e); }}
            >
              <SortableContext items={sidebarFields.map((f) => f.id)} strategy={verticalListSortingStrategy}>
                <div className="flex flex-col gap-0.5 p-1.5">
                  {sidebarFields.length === 0 && (
                    <EmptyState variant="list" title="No sidebar properties." />
                  )}
                  {/* #179: mark the first system/audit field that trails a user
                      field so SidebarField can draw a subtle group divider. */}
                  {(() => {
                    const dividerId = sidebarFields.find(
                      (f, i) => AUDIT_TYPES.has(f.type) && i > 0 && !AUDIT_TYPES.has(sidebarFields[i - 1]!.type),
                    )?.id;
                    return sidebarFields.map((field) => (
                      <SidebarField key={field.id} field={field} topDivider={field.id === dividerId} {...vp} />
                    ));
                  })()}
                </div>
              </SortableContext>
            </DndContext>

            {schemaEditable && (hiddenFields.length > 0 || descriptionHidden) && (
              <div className="border-t border-border-default px-3 py-1.5">
                <button
                  className="flex items-center gap-1 text-label text-muted hover:text-ink"
                  onClick={() => setShowHidden((s) => !s)}
                >
                  {showHidden ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  {hiddenFields.length + (descriptionHidden ? 1 : 0)} hidden
                </button>
                {showHidden && (
                  <>
                    {/* #310 — hiding the description must not be a one-way door: it
                        comes back from the same place every hidden field does. Its
                        CONTENT was never deleted, only the block. */}
                    {descriptionHidden && (
                      <div className="flex items-center justify-between py-1 text-body text-muted">
                        <span>Description</span>
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 text-label text-info hover:bg-hover"
                          onClick={() => updateDescription.mutate({ description_hidden: false })}
                        >
                          Show
                        </button>
                      </div>
                    )}
                    {hiddenFields.map((field) => (
                      <HiddenFieldRow key={field.id} ws={ws} db={db} field={field} />
                    ))}
                  </>
                )}
              </div>
            )}
            {schemaEditable && (
              <div className="border-t border-border-default px-3 py-1.5">
                <AddFieldRow ws={ws} db={db} />
              </div>
            )}
          </div>
        </aside>
        </>
        )}
      </div>
    </div>
  );
}

/** #780 — field zoning's own dedicated UI (pin-to-top strip, the resizable
 * Properties aside) is hidden pending a real placement decision from Dara
 * for what remains (hidden-fields list, "Add a property", database-order
 * banner), per Ievgen's ruling: hide the UI, keep the code and the stored
 * config exactly as they are. This is the literal smallest mechanism that
 * stops it rendering, since no feature-flag system already covers this. */
/** Ticket #1060 — values that name themselves in the strip: the state and people carry no label. */
const SELF_EVIDENT_IN_STRIP = new Set(['workflow', 'user', 'created_by']);
const SHOW_LEGACY_ZONING_UI = false;

/**
 * Ticket #1528 — one group of properties (Properties, Links, Computed), draggable within itself.
 *
 * Its own `DndContext` per group: a drag cannot be dropped in another group, and a row of one group never slides to make
 * room in another. The grip sits where the body rows' does (outside the row, so nothing moves at rest), is the drag handle
 * (not the row, so editing a value is never a drag), and works from the keyboard as the sidebar's does. Whoever may not
 * change the database gets no grip and the rows exactly as they were.
 */
function PropertyGroupRows({
  fields,
  draggable,
  onDrop,
  vp,
}: {
  fields: Field[];
  draggable: boolean;
  onDrop: (activeId: string, overId: string) => void;
  vp: Omit<ComponentProps<typeof UnifiedFieldRow>, 'field'>;
}) {
  const sensors = useSortableSensors();
  const names = useMemo(() => new Map(fields.map((f) => [f.id, f.displayName])), [fields]);
  const ids = useMemo(() => fields.map((f) => f.id), [fields]);
  const drag = useDragPresentation((id) => names.get(id), {
    onDragEnd: (e: DragEndEvent) => {
      if (e.over && e.active.id !== e.over.id) onDrop(String(e.active.id), String(e.over.id));
    },
  }, ids);
  const rows = (
    <div className="flex flex-col">
      {fields.map((field) => (
        <PropertyRow key={field.id} field={field} draggable={draggable} vp={vp} />
      ))}
    </div>
  );
  if (!draggable) return rows;
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} {...drag.contextProps}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        {rows}
      </SortableContext>
    </DndContext>
  );
}

function PropertyRow({
  field,
  draggable,
  vp,
}: {
  field: Field;
  draggable: boolean;
  vp: Omit<ComponentProps<typeof UnifiedFieldRow>, 'field'>;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: field.id,
    disabled: !draggable,
  });
  if (!draggable) return <UnifiedFieldRow field={field} {...vp} />;
  return (
    <div
      ref={setNodeRef}
      // Vertical only: the group is one column.
      style={{ transform: CSS.Transform.toString(transform && { ...transform, x: 0 }), transition }}
      className={cn('group/proprow relative', isDragging && 'z-10 rounded-[var(--radius-control)] bg-card opacity-80 shadow-sm')}
    >
      <DragGrip
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        label={`Drag ${field.displayName} to reorder`}
        hoverClass="group-hover/proprow:opacity-100"
        dragging={isDragging}
        iconClass="h-4 w-4"
        className="absolute -left-6 top-0.5 h-6 w-5 hover:bg-hover hover:text-muted sm:-left-7"
      />
      <UnifiedFieldRow field={field} {...vp} />
    </div>
  );
}

/**
 * Sortable wrapper for a body field. Reorder is driven by a hover-revealed grab
 * handle only (never the row body) so field content/editing is never disturbed.
 * `draggable={false}` (rich-text sections) marks the row non-sortable — no handle,
 * and it is neither draggable nor a drop target, so other rows reorder around it.
 */
/** #310 — the virtual sortable id for the description block (it has no field id). */
const DESCRIPTION_ITEM_ID = '__description__';

function BodyRow({
  rowId,
  draggable,
  children,
}: {
  /** #310 — a field id, or the virtual description id; BodyRow no longer needs the Field. */
  rowId: string;
  draggable: boolean;
  children: ReactNode;
}) {
  const sortable = useSortable({ id: rowId, disabled: !draggable });
  // #301: never transform a row that isn't participating in the sort — a stale
  // transform on a tall card is what made rows visually overlap during a drag.
  const style = draggable
    ? { transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition }
    : undefined;
  return (
    <div
      ref={sortable.setNodeRef}
      style={style}
      // #409 — the floating card used to print over `Owner` and `Won` on its
      // way up the panel. It now renders in the shared portalled overlay.
      className={cn('group/bodyrow relative', vacatedSlotClass(sortable.isDragging))}
    >
      {draggable && (
        <Tooltip label="Drag" side="left">
          <DragGrip
            {...sortable.attributes}
            {...sortable.listeners}
            label="Drag to reorder"
            hoverClass="group-hover/bodyrow:opacity-100"
            dragging={sortable.isDragging}
            iconClass="h-4 w-4"
            className="absolute -left-6 top-0.5 h-6 w-5 hover:bg-hover hover:text-muted sm:-left-7"
            onClick={(e) => e.stopPropagation()}
          />
        </Tooltip>
      )}
      {children}
    </div>
  );
}

/**
 * The draggable divider between the record body and the properties sidebar
 * (#198). Desktop-only (`hidden lg:block`) — a thin hairline that brightens on
 * hover/focus/drag, with a wide invisible hit area. Dragging left grows the
 * sidebar (the body takes the rest); double-click or Home resets to the 288px
 * default; ArrowLeft/ArrowRight nudge the width. Drag is pointer-event based:
 * pointerdown captures the start, window pointermove updates the live width
 * (clamped against the measured container so the body never gets too narrow),
 * and pointerup persists. `role="separator"` + arrow keys make it accessible.
 */
function ResizeHandle({
  width,
  containerRef,
  onResize,
  onCommit,
}: {
  width: number;
  containerRef: RefObject<HTMLDivElement | null>;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
}) {
  const drag = useRef<{ startX: number; startW: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  // Keep the latest width in a ref so the window listeners (bound once) read the
  // current value without re-subscribing on every resize.
  const widthRef = useRef(width);
  widthRef.current = width;

  const containerWidth = () => containerRef.current?.getBoundingClientRect().width;

  useEffect(() => {
    function onMove(e: PointerEvent) {
      const s = drag.current;
      if (!s) return;
      // Sidebar is on the right: dragging the handle left (smaller clientX) grows it.
      onResize(clampSidebarWidth(s.startW + (s.startX - e.clientX), containerWidth()));
    }
    function onUp() {
      if (!drag.current) return;
      drag.current = null;
      setDragging(false);
      onCommit(widthRef.current);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    // containerRef is a stable ref; onResize/onCommit are stable callbacks.
  }, [containerRef, onResize, onCommit]);

  const nudge = (deltaPx: number) =>
    onCommit(clampSidebarWidth(widthRef.current + deltaPx, containerWidth()));

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize properties sidebar"
      aria-valuemin={SIDEBAR_MIN_W}
      aria-valuemax={SIDEBAR_MAX_W}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { startX: e.clientX, startW: widthRef.current };
        setDragging(true);
      }}
      onDoubleClick={() => onCommit(SIDEBAR_DEFAULT_W)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          nudge(SIDEBAR_STEP); // grow the sidebar
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          nudge(-SIDEBAR_STEP); // shrink the sidebar
        } else if (e.key === 'Home') {
          e.preventDefault();
          onCommit(SIDEBAR_DEFAULT_W);
        }
      }}
      className={cn(
        'group relative hidden shrink-0 cursor-col-resize touch-none self-stretch lg:block',
        // Negative margins let the wide hit area overlap the gap-6 without adding width.
        '-mx-2 w-4',
        dragging && 'select-none',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors',
          dragging
            ? 'bg-primary-text'
            : 'bg-border-default group-hover:bg-border-strong group-focus-visible:bg-border-strong',
        )}
      />
    </div>
  );
}

/**
 * #309 — the Description block, foldable like every other rich-text section.
 *
 * Its own component only because Description is not a field: it's hard-coded into
 * the page rather than living in the body-field list, so it can't reuse
 * RichTextFieldSection. #310 tracks making it first-class; when that lands, this
 * wrapper should disappear rather than grow.
 */
function DescriptionSection({
  ws,
  db,
  recordId,
  readOnly,
  onHide,
}: {
  ws: string;
  db: string;
  recordId: string;
  readOnly: boolean;
  /** #310 — remove the description block from this DATABASE's records. Content is
   * kept (the documents row is untouched); switching it back on restores it. */
  onHide?: () => void;
}) {
  const { collapsed, toggle } = useCollapsedSection(db, 'description');
  // #954 — Copy / Download live in the ⋯ menu; the editor registers itself here so the menu can read it.
  const markdownRef = useRef<MarkdownSourceLike | null>(null);
  const markdown = {
    get: async () => (await markdownRef.current?.blocksToMarkdownLossy()) ?? '',
    filename: 'description',
  };
  // #813 — same rule as every rich-text field: empty means one quiet line.
  const doc = useDescriptionDocument(ws, db, recordId);
  const [opened, setOpened] = useState(false);
  const quiet = !doc.isLoading && !doc.isError && isEmptyBlocks(doc.data?.content) && !opened;
  if (quiet && readOnly) return null;
  if (quiet) {
    return (
      <div className="group/desc mb-1 flex items-center gap-1">
        <button
          type="button"
          onClick={() => setOpened(true)}
          className={cn('group flex h-6 items-center gap-1.5 rounded-[var(--radius-control)] px-1 hover:bg-hover hover:text-ink', SECTION_LABEL)}
        >
          <Plus className="h-3 w-3 text-faint group-hover:text-ink" aria-hidden />
          Description
        </button>
        <LongTextMenu label="Description" onHide={onHide} hideLabel="Hide Description" />
      </div>
    );
  }
  return (
    <div>
      <LongTextHeader
        label="Description"
        collapsed={collapsed}
        onToggle={toggle}
        menu={<LongTextMenu label="Description" markdown={markdown} onHide={onHide} hideLabel="Hide Description" />}
      />
      <CollapsibleBody collapsed={collapsed}>
        <DescriptionEditor ws={ws} db={db} rec={recordId} readOnly={readOnly} autoFocus={opened} onBlurEmpty={() => setOpened(false)} markdownRef={markdownRef} />
      </CollapsibleBody>
    </div>
  );
}
