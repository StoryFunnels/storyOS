'use client';

import { entityQueryOptions } from '@/lib/entity-state';
import type { StateCategory } from '@storyos/schemas';
import { AI_POLL_MS, recordHasPendingAi } from '@/lib/ai-field-state';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { toast } from 'sonner';
import { api, apiErrorMessage } from '@/lib/api';
import { announceTrashed, requestTrash } from '@/lib/trash-record';
import { announceViewMatch, type CreatedWithViewMatch } from '@/lib/view-match';
import { useRouter } from 'next/navigation';

export interface SelectOption {
  id: string;
  label: string;
  color: string;
  /** #202: optional curated icon ref (`set:<name>` / `brand:<slug>`), null = none. */
  icon?: string | null;
  /** #1017 — what KIND of state this option is (ticket #1014). Null on a select option nobody categorised. */
  category?: StateCategory | null;
}

export interface Field {
  id: string;
  apiName: string;
  displayName: string;
  type: string;
  config: Record<string, unknown>;
  isSystem: boolean;
  /** #743 — set by `withSystemFields()` for a deprecated system field (e.g.
   *  `number`, superseded by `id`): it still resolves for an existing saved
   *  filter/sort, but `isPickableField()` excludes it from NEW picks. Absent
   *  (undefined) for every ordinary field. */
  deprecated?: boolean;
  options?: SelectOption[];
  relation?: {
    id: string;
    cardinality: 'one_to_many' | 'many_to_many';
    side: 'a' | 'b';
    target_database_id: string;
    target_database_name: string | null;
    /** MN-299: the target database's palette color, for the relation chip's
     * cylinder marker. Always resolved server-side (never null in practice). */
    target_database_color?: string | null;
    inverse_field_id: string;
  };
}

export interface DatabaseDetail {
  id: string;
  /** The space this database lives in (the API returns it; #964 reads it for the view menu's "Move to…"). */
  spaceId?: string;
  /**
   * #400 — the DATABASE's own one-line purpose.
   *
   * Not to be confused with the two keys below, despite the shared prefix: those
   * place the RECORD description block (#310) on a record page. This is the
   * sentence that says what belongs in this table.
   */
  description?: string | null;
  /** #310 — RECORD description block placement (see useUpdateDescriptionPlacement). */
  descriptionHidden?: boolean;
  descriptionOrder?: number | null;
  name: string;
  /** #1058 — set by the API on the databases it provisions (Agents, Runs, Agent Triggers, Members); see lib/system-databases. */
  isSystem?: boolean;
  icon: string | null;
  color: string | null;
  my_access: 'viewer' | 'commenter' | 'editor' | 'creator' | 'admin';
  fields: Field[];
  views: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }>;
}

export interface RecordRow {
  id: string;
  /** Per-database sequential public id — the human handle in URLs (MN-087). */
  number: number | null;
  /** Ticket #1363 — `PREFIX-number` (ISSUE-5201) when the database has an identifier prefix, else null. Derived by the API, never stored. */
  identifier?: string | null;
  title: string;
  values: Record<string, unknown>;
  position: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /** #1204/#1294 — when an agent or MCP client last changed this record; null = never. Drives the gold edge (#1205). */
  last_ai_change_at?: string | null;
  /** Persisted computed values; for an ai field also its `<id>:computed_at` / `<id>:error` siblings (#620). */
  computed_values?: Record<string, unknown>;
}

interface RecordsPage {
  data: RecordRow[];
  next_cursor: string | null;
  has_more: boolean;
}

/** The database-detail query, shared by `useDatabase` and by the sidebar's prefetch so they always agree on key + fetcher. */
export function databaseQuery(ws: string, db: string) {
  return {
    queryKey: ['database', ws, db] as const,
    // #1291 — a database that is gone (404/403) is not retried or refetched by the next observer: that refetch is what kept the page loading.
    ...entityQueryOptions,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/databases/{db}', {
        params: { path: { ws, db } },
      });
      if (error) throw error;
      return data as unknown as DatabaseDetail;
    },
  };
}

export function useDatabase(ws: string, db: string) {
  return useQuery({
    ...databaseQuery(ws, db),
    enabled: Boolean(ws && db),
  });
}

/**
 * #998 — warm a database's detail BEFORE the click: the page can show nothing but a skeleton until this answers,
 * and it is the first of two sequential round trips (the grid's rows need the view it carries). Called on
 * hover / focus / pointer-down of a sidebar row; a fresh cache entry (30s) is left alone, so hovering does not refetch.
 */
export function usePrefetchDatabase(ws: string) {
  const qc = useQueryClient();
  return useCallback(
    (db: string) => {
      if (!ws || !db) return;
      void qc.prefetchQuery({ ...databaseQuery(ws, db), staleTime: PREFETCH_STALE_MS });
    },
    [qc, ws],
  );
}

export const PREFETCH_STALE_MS = 30_000;

/**
 * Icon & color patch for the click-to-change database header (#251). Merges
 * the change straight into the `['database', ws, db]` cache so the header
 * updates without waiting on a refetch, and invalidates the sidebar's
 * `['databases', ws]` list so it reflects the same change immediately.
 */
/**
 * #310 — the record description's placement: hidden or not, and where it sits among
 * the body fields. Stored on the DATABASE (a schema decision, shared by everyone)
 * rather than per viewer. The description itself stays a versioned `documents` row —
 * this only moves the block, never the content.
 */
export function useUpdateDescriptionPlacement(ws: string, db: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (patch: { description_hidden?: boolean; description_order?: number | null }) => {
      const { data, error } = await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}', {
        params: { path: { ws, db } },
        body: patch as never,
      });
      if (error) throw error;
      return data as unknown as DatabaseDetail;
    },
    onSuccess: (data) => {
      qc.setQueryData(['database', ws, db], (prev: DatabaseDetail | undefined) =>
        prev
          ? {
              ...prev,
              descriptionHidden: (data as unknown as DatabaseDetail).descriptionHidden,
              descriptionOrder: (data as unknown as DatabaseDetail).descriptionOrder,
            }
          : prev,
      );
    },
  });
}

/**
 * PATCH a database's own presentation — icon, colour, description. ONE hook for
 * one endpoint, deliberately: this was `useUpdateDatabaseIcon` until #731 needed
 * the description too, and the cheap move would have been a second hook against
 * the same PATCH with its own cache-merge. That is how `config.share` and
 * `config.form` drifted (#713), and how the MCP grew its own copy of form config
 * (#718). One endpoint, one hook, one merge.
 *
 * NOTE THE ACCESS LEVEL: the server requires `creator` on the database for this
 * PATCH (`databases.controller.ts` → `assertAccess(..., 'creator')`), which is a
 * rung ABOVE the `editor` that the page's own `readOnly` flag tests. A caller
 * gating an affordance on `readOnly` would offer this to an editor and have the
 * API refuse — gate on `schemaEditable`/`atLeast(my_access, 'creator')` instead.
 */
export function useUpdateDatabase(ws: string, db: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (patch: { icon?: string | null; color?: string | null; description?: string | null }) => {
      const { data, error } = await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}', {
        params: { path: { ws, db } },
        body: patch,
      });
      if (error) throw error;
      return data as unknown as DatabaseDetail;
    },
    onSuccess: (data) => {
      qc.setQueryData(['database', ws, db], (prev: DatabaseDetail | undefined) =>
        prev ? { ...prev, icon: data.icon, color: data.color, description: data.description } : prev,
      );
      void qc.invalidateQueries({ queryKey: ['databases', ws] });
    },
  });
}

/**
 * Persist a drag-to-reorder of the canonical field order (#338). Writes each
 * moved field's new `position` (a schema op — `creator` access) and invalidates
 * the database detail so the table columns and the "Hide fields" panel — both
 * driven by `field.position` — refresh to the same order. Shared so those two
 * surfaces stay one canonical order rather than drifting apart.
 */
export function useReorderFields(ws: string, db: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (moves: Array<{ fieldId: string; position: number }>) => {
      for (const m of moves) {
        const { error } = await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}/fields/{field}', {
          params: { path: { ws, db, field: m.fieldId } },
          body: { position: m.position },
        });
        if (error) throw error;
      }
    },
    // Ticket #1528 — a drag on a record and one in the Display menu both end here: the list moves the instant it is dropped
    // (not after the writes and the refetch), and a failed write puts the old order back.
    onMutate: async (moves) => {
      await qc.cancelQueries({ queryKey: ['database', ws, db] });
      const before = qc.getQueryData<DatabaseDetail>(['database', ws, db]);
      if (before) {
        const to = new Map(moves.map((m) => [m.fieldId, m.position]));
        const at = new Map(before.fields.map((f, i) => [f.id, i]));
        const fields = before.fields
          .slice()
          .sort((a, b) => (to.get(a.id) ?? at.get(a.id)!) - (to.get(b.id) ?? at.get(b.id)!) || at.get(a.id)! - at.get(b.id)!);
        qc.setQueryData<DatabaseDetail>(['database', ws, db], { ...before, fields });
      }
      return { before };
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['database', ws, db] }),
    onError: (_e, _moves, ctx) => {
      if (ctx?.before) qc.setQueryData(['database', ws, db], ctx.before);
      toast.error('Could not reorder the fields');
    },
  });
}

export interface MailConnection {
  id: string;
  name: string;
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
  scopes: string[];
}

/** MN-256: connections a send_email action can reference — Resend/SMTP,
 * ready (a `from:` scope entry means resolveScopes validated a configured
 * from-address; see connections/providers/{resend,smtp}.ts). */
export function useMailConnections(ws: string) {
  return useQuery({
    queryKey: ['connections', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', {
        params: { path: { ws } },
      } as never);
      if (error) throw error;
      return (data as unknown as { data: MailConnection[] }).data.filter((c) =>
        ['resend', 'smtp'].includes(c.provider),
      );
    },
    enabled: Boolean(ws),
  });
}

export function useMembers(ws: string, enabled: boolean) {
  return useQuery({
    queryKey: ['members', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/members', {
        params: { path: { ws } },
      });
      if (error) throw error;
      return data as unknown as Array<{ role: string; user: { id: string; name: string; image: string | null } }>;
    },
    enabled,
    retry: false,
  });
}

// Exported for use-table-data.unit.test.ts, which pins the prefix separation
// this fix depends on — everything else in this file still only calls these
// as plain helpers.
export const recordsKey = (ws: string, db: string) => ['records', ws, db];
// #728 fix — a query key TanStack Query would happily prefix-match against
// recordsKey's own ['records', ws, db]. It used to (below), and every
// optimistic update in useRecordMutations paid for it: setQueriesData/
// getQueriesData match by PREFIX, so a plain-number count cache entry got
// run through updaters written for { pages: [...] }, threw on the first
// `.pages.map(...)`, and — because the throw happened inside onMutate,
// before mutationFn — silently aborted record edit/create/delete with no
// network request and no real error message. Its own key, not a shared one.
export const recordCountKey = (ws: string, db: string) => ['records-count', ws, db];

export function useRecordsInfinite(
  ws: string,
  db: string,
  queryBody?: Record<string, unknown>,
  /** #785 — a small, purpose-scoped query (e.g. the calendar's undated tray)
   * needs to skip entirely rather than fire with a default/empty body when its
   * own precondition (a configured date field) isn't met yet. Defaults to true
   * so every existing caller is unaffected. */
  enabled = true,
) {
  const body = queryBody ?? { limit: 100 };
  return useInfiniteQuery({
    queryKey: [...recordsKey(ws, db), body],
    initialPageParam: undefined as string | undefined,
    // #1116 — a new sort or filter is a new query; the rows already on screen stay until its first page lands, so the view never blanks and refills.
    placeholderData: keepPreviousData,
    queryFn: async ({ pageParam }) => {
      const { data, error } = await api.POST(
        '/api/v1/workspaces/{ws}/databases/{db}/records/query',
        {
          params: { path: { ws, db } },
          body: { ...body, ...(pageParam ? { cursor: pageParam } : {}) } as never,
        },
      );
      if (error) throw error;
      return data as unknown as RecordsPage;
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    // #620 — while any visible row has an AI recompute in flight (the API's `:pending_at` marker), re-read the pages so a
    // "computing" cell passes to "computed" without a reload. Stops by itself the moment no marker is left.
    // #1115 — a refetch of an infinite query replays EVERY loaded page, and a grouped view now loads them
    // all, so the interval stretches with the page count: the poll stays at one page-request per AI_POLL_MS.
    refetchInterval: (query) => {
      const pages = query.state.data?.pages ?? [];
      return pages.some((pg) => pg.data.some((r) => recordHasPendingAi(r))) ? AI_POLL_MS * Math.max(1, pages.length) : false;
    },
    // #306 — a space-level dashboard has no database until a tile names one, so
    // `db` can legitimately be empty. useDatabase already guards this way; this
    // one did not, and an empty id would POST to /databases//records/query.
    enabled: Boolean(ws && db) && enabled,
  });
}

/** The `/records/aggregate` op set — mirrors AggregateRecordsDto exactly. */
export type AggregateOp = 'count' | 'sum' | 'avg' | 'min' | 'max';

/**
 * #659/#759 — ONE server-computed number via `/records/aggregate`, rather than
 * paging the dataset client-side and reducing it in the browser —
 * `useRecordsInfinite` only holds however many pages have been scrolled (or
 * auto-fetched) into view so far, and the ADR-0016 rule against this ("counting
 * must not be done by fetching") applies just as much to a table's row count
 * or a dashboard tile as to Tyron's. Scoped by the SAME filter AST `/query`
 * takes, so the number always matches what a records view of the same filter
 * would show. Grant-scoped server-side exactly like `/query` — a database the
 * viewer cannot read throws (404/403) rather than returning a value, so a
 * caller can tell "no access" from "adds up to zero" (#304) by checking
 * `isError`, never by reading `0`.
 */
export function useRecordAggregate(
  ws: string,
  db: string,
  input: { op: AggregateOp; field?: string; filter?: unknown; /** #835 — find-in-view text */ q?: string },
  enabled = true,
) {
  return useQuery({
    queryKey: [...recordCountKey(ws, db), input],
    queryFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records/aggregate', {
        params: { path: { ws, db } },
        body: {
          op: input.op,
          ...(input.field ? { field: input.field } : {}),
          ...(input.filter ? { filter: input.filter } : {}),
          ...(input.q ? { q: input.q } : {}),
        } as never,
      });
      if (error) throw error;
      return (data as unknown as { value: number | null }).value;
    },
    enabled: Boolean(ws && db) && enabled,
  });
}

/**
 * #659 — the view's total row count, for the persistent "N records" indicator.
 * A thin `op: 'count'` wrapper over `useRecordAggregate` — see its own comment
 * for why this asks the server for one number rather than counting pages.
 * `count` never returns null server-side (records.service.ts's own `?? 0`),
 * so this coerces the shared hook's `number | null` back to the `number`
 * every existing caller already expects — a narrowing, not a behavior change.
 */
export function useRecordCount(ws: string, db: string, filter?: unknown, enabled = true, q?: string) {
  const query = useRecordAggregate(ws, db, { op: 'count', filter, q }, enabled);
  return { ...query, data: query.data ?? undefined };
}

/**
 * #750/#784 — ONE query for every column's true total, via `/aggregate/grouped`,
 * rather than a board reading `column.rows.length` (however many pages have
 * been scrolled into view so far — see `groupCountLabel`'s own comment on why
 * that undercounts). Same grant-scoped filter AST as `useRecordAggregate`.
 *
 * Returns raw `{key, value}` groups exactly as the server does — a `key` of
 * `null` is the ungrouped bucket, a date key is the bucket's START DATE (not
 * the client's compact bucket key), so callers group by a date field must
 * re-derive their own column id from it (`dateBucketKey`) rather than look
 * the raw key up directly. Left to the caller rather than done here: this
 * hook has no opinion on grouping semantics, only on fetching the numbers.
 */
export function useGroupedRecordCount(
  ws: string,
  db: string,
  input: { group_by: string; group_by_granularity?: 'week' | 'month' | 'quarter' | 'year'; filter?: unknown; q?: string },
  enabled = true,
) {
  return useQuery({
    queryKey: [...recordCountKey(ws, db), 'grouped', input],
    queryFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records/aggregate/grouped', {
        params: { path: { ws, db } },
        body: {
          op: 'count',
          group_by: input.group_by,
          ...(input.group_by_granularity ? { group_by_granularity: input.group_by_granularity } : {}),
          ...(input.filter ? { filter: input.filter } : {}),
          ...(input.q ? { q: input.q } : {}),
        } as never,
      });
      if (error) throw error;
      return (data as unknown as { groups: Array<{ key: string | null; value: number | null }> }).groups;
    },
    enabled: Boolean(ws && db) && enabled,
  });
}

/**
 * #795 — a chart/grouped-table widget's series in ONE request: the measure
 * (`count`/`sum`/`avg`/`min`/`max`) per group, computed by the server over the same
 * grant-scoped filter `/query` uses. Replaces paging the whole matching dataset
 * into the browser (six `/records/query` calls before a bar rendered, on a
 * 560-record database).
 *
 * Returns the server's RAW groups: `key` is an option id for select/multi_select, the
 * strings "true"/"false" for a checkbox, and `null` for the empty bucket; labels are
 * the caller's job (it owns the option lists). A multi_select record counts in EVERY
 * one of its options, so group counts can add up to MORE than the record total — that
 * is the correct reading, not a bug to normalise away.
 */
export function useGroupedAggregate(
  ws: string,
  db: string,
  input: {
    op: AggregateOp;
    field?: string;
    group_by: string;
    group_by_granularity?: 'week' | 'month' | 'quarter' | 'year';
    filter?: unknown;
  },
  enabled = true,
) {
  return useQuery({
    queryKey: [...recordCountKey(ws, db), 'grouped-aggregate', input],
    queryFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records/aggregate/grouped', {
        params: { path: { ws, db } },
        body: {
          op: input.op,
          group_by: input.group_by,
          ...(input.field ? { field: input.field } : {}),
          ...(input.group_by_granularity ? { group_by_granularity: input.group_by_granularity } : {}),
          ...(input.filter ? { filter: input.filter } : {}),
        } as never,
      });
      if (error) throw error;
      return (data as unknown as { groups: Array<{ key: string | null; value: number | null }> }).groups;
    },
    enabled: Boolean(ws && db) && enabled,
  });
}

/**
 * #728 fix — true only for the `{ pages: [...] }` shape every `setAll`
 * updater below assumes. `recordsKey` used to also match `useRecordCount`'s
 * cache entry (a plain number) via prefix, and the updaters threw on the
 * first `.pages` access; that collision is gone now that the count has its
 * own key (see `recordCountKey`), but this guard stays — a FUTURE query
 * sharing this same prefix then fails safe (the cache entry comes back
 * untouched) instead of silently reintroducing the exact same abort.
 */
export function isRecordsPageCache(data: unknown): data is { pages: RecordsPage[] } {
  return Boolean(data) && Array.isArray((data as { pages?: unknown }).pages);
}

/**
 * `viewId` is the view the person is looking at when the create STARTS FROM a view (ticket #1339): it is sent as `view_id`
 * so the server pre-fills what that view's filter needs, and the response's `view_match` drives the "not shown in this view"
 * toast. Omit it for a surface that is not a view (form submission, anything with no saved view id).
 */
export function useRecordMutations(ws: string, db: string, viewId?: string) {
  const router = useRouter();
  const qc = useQueryClient();
  const key = recordsKey(ws, db);
  const countKey = recordCountKey(ws, db);
  const setAll = (updater: (old: { pages: RecordsPage[] }) => unknown) =>
    qc.setQueriesData({ queryKey: key }, (old: unknown) =>
      isRecordsPageCache(old) ? updater(old) : old,
    );

  const updateRecord = useMutation({
    mutationFn: async ({ rec, values }: { rec: string; values: Record<string, unknown> }) => {
      const { data, error } = await api.PATCH(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}',
        { params: { path: { ws, db, rec } }, body: { values } },
      );
      if (error) throw error;
      return data as unknown as RecordRow;
    },
    onMutate: async ({ rec, values }) => {
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueriesData({ queryKey: key });
      setAll((old) => {
        return {
          ...old,
          pages: old.pages.map((page) => ({
            ...page,
            data: page.data.map((row) => {
              if (row.id !== rec) return row;
              const nextValues = { ...row.values };
              let nextTitle = row.title;
              for (const [k, v] of Object.entries(values)) {
                if (k === 'name') nextTitle = String(v ?? '');
                else if (v === null) delete nextValues[k];
                else nextValues[k] = v;
              }
              return { ...row, title: nextTitle, values: nextValues };
            }),
          })),
        };
      });
      return { previous };
    },
    onError: (err, _vars, context) => {
      for (const [k, v] of (context?.previous ?? []) as Array<[unknown, unknown]>) {
        qc.setQueryData(k as never, v as never);
      }
      // Surface what the API actually said — a rejected person now comes back
      // naming the candidates, which is useless if we swallow it (MN-119).
      toast.error(apiErrorMessage(err, 'Could not save — value rejected'));
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: key });
      // The count is filter-scoped (table-view.tsx passes the view's own
      // filter to useRecordCount), and a field edit CAN change whether a
      // record matches that filter — moving it in or out of the view changes
      // the "N records" total, not just the row set. Used to refresh for
      // free through the same prefix collision this file fixes; needs its
      // own invalidation now that the count has its own key.
      void qc.invalidateQueries({ queryKey: countKey });
      void qc.invalidateQueries({ queryKey: ['record', ws, db] });
      void qc.invalidateQueries({ queryKey: ['activity', ws, db] });
      // #199 — My Work lists records from EVERY database, so an edit made anywhere
      // can change a row it is showing (a title, an assignee that moves the record
      // off the list, a field it renders as a chip). Before split screen you always
      // navigated away and back, and the refetch was incidental; now the queue and
      // the record are on screen together, so a stale row is visible the moment you
      // edit. Not scoped by `db` for that reason — the key is cross-database.
      void qc.invalidateQueries({ queryKey: ['my-work', ws] });
    },
  });

  const createRecord = useMutation({
    mutationFn: async (values: Record<string, unknown>) => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records', {
        params: { path: { ws, db } },
        // `view_id` is on the API since PR 1612 and not yet in the generated SDK types (same cast as board-view's moves).
        body: { values, ...(viewId ? { view_id: viewId } : {}) } as never,
      });
      if (error) throw error;
      return data as unknown as RecordRow & CreatedWithViewMatch;
    },
    onSuccess: (created) => {
      // Before the caller's own onSuccess navigates: a toast outlives the route change.
      if (viewId) announceViewMatch(created, { ws, db, push: (href) => router.push(href) });
      setAll((old) => {
        if (old.pages.length === 0) return old;
        const pages = [...old.pages];
        const last = pages[pages.length - 1]!;
        pages[pages.length - 1] = { ...last, data: [...last.data, created] };
        return { ...old, pages };
      });
      // A new record changes the view's total — same count invalidation
      // `key` used to trigger incidentally via the prefix collision this
      // fixes; now explicit, since it no longer happens for free.
      void qc.invalidateQueries({ queryKey: countKey });
    },
    onError: () => toast.error('Could not create record'),
  });

  // #1275 — the delete + Undo toast itself lives in lib/trash-record.ts, shared with the record panel.
  const deleteRecord = useMutation({
    mutationFn: async (args: { id: string; title?: string | null; personalLens?: boolean }) => {
      await requestTrash(ws, db, args.id);
    },
    onSuccess: (_data, args) => {
      setAll((old) => ({
        ...old,
        pages: old.pages.map((p) => ({ ...p, data: p.data.filter((r) => r.id !== args.id) })),
      }));
      // A deleted (or restored) record changes the view's total — see the
      // matching note in createRecord.
      void qc.invalidateQueries({ queryKey: countKey });
      announceTrashed({
        ws,
        db,
        rec: args.id,
        title: args.title,
        personalLens: args.personalLens,
        onChanged: () => {
          void qc.invalidateQueries({ queryKey: key });
          void qc.invalidateQueries({ queryKey: countKey });
        },
      });
    },
    onError: () => toast.error('Could not delete. Nothing was moved to the trash.'),
  });

  return { updateRecord, createRecord, deleteRecord };
}

/** #1115 — a grouped view is a census, not a feed: a group that shows 1 of its 65 rows
 * misleads (#755's lower-bound label), so while a view is grouped the pages keep coming
 * until the last one — capped, so a runaway database cannot pin the tab. */
export const ALL_PAGES_CAP = 20;
/** Whether a grouped view asks for its next page now: only while grouped, only while a page remains, one request at a time, and never past the cap. */
export function shouldLoadNextPage(s: { enabled: boolean; hasNextPage: boolean; isFetchingNextPage: boolean; pages: number }): boolean {
  return s.enabled && s.hasNextPage && !s.isFetchingNextPage && s.pages < ALL_PAGES_CAP;
}
export function useAllPages(records: ReturnType<typeof useRecordsInfinite>, enabled: boolean): void {
  const pages = records.data?.pages.length ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = records;
  useEffect(() => {
    if (shouldLoadNextPage({ enabled, hasNextPage, isFetchingNextPage, pages })) void fetchNextPage();
  }, [enabled, hasNextPage, isFetchingNextPage, pages, fetchNextPage]);
}
