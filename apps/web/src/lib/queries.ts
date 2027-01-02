'use client';

import { withDisplayName } from '@/lib/system-databases';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { EffectiveRole } from './access';
import { workspaceNameCacheKeys } from './workspace-name';

export interface Space {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  position: number;
  /** The row's creation time (the list sends the whole row); used to pick a new space's next colour. */
  createdAt?: string;
  /** #400's purpose line. Absent from this type until #457 — which is part of why
   *  nothing in the app ever offered to write one. */
  description?: string | null;
  /** #293 — the backend row (spaces.personal, schema.ts) was always on the wire;
   *  this type just didn't declare it. Needed to filter a personal space out of a
   *  "move to shared space" destination picker without a second round-trip. */
  personal?: boolean;
  ownerUserId?: string | null;
  /** #924 / ADR-0018 — closed to members and guests without a grant; only people who can see it ever receive this row. */
  restricted?: boolean;
  /** #742 finding 04 — presentational sidebar group; null/absent = ungrouped. */
  groupId?: string | null;
}
/** #742 finding 04 — a presentational-only sidebar tier above spaces. Carries
 *  no access semantics; see the schema comment on `spaceGroups` in the API. */
export interface SpaceGroup {
  id: string;
  name: string;
  color: string | null;
  position: number;
}
export interface DatabaseSummary {
  id: string;
  spaceId: string;
  folderId: string | null;
  name: string;
  icon: string | null;
  color: string | null;
  apiSlug: string;
  position: number;
  /** #1058 — the API marks the databases it provisions itself (Agents, Runs, Agent Triggers, Members). On the list payload
   *  already (the row is spread); never set over HTTP. */
  isSystem?: boolean;
  /** #1063 — WHICH system database (`members`, `time_off`, …), null for every user database. On the payloads (the row is spread). */
  systemKey?: string | null;
  /** #924 / ADR-0018 — closed to members and guests without a grant. */
  restricted?: boolean;
  spaceSlug?: string | null;
  qualifiedSlug?: string;
  /** #400 — the one-line purpose. Null/absent is the normal state. */
  description?: string | null;
  /** Ticket #1363/#1381 — `ISSUE` makes its records read `ISSUE-123`; null/absent = plain `#123`. On the list and update payloads (the row is spread). */
  identifierPrefix?: string | null;
  /** #562/#611 — the caller's own effective role on this database, batched
   * server-side. Present on the LIST endpoint only (`DatabasesService.list`,
   * where a write-access-only picker like #433's Copy-to dialog needs it) —
   * absent on create/update's response, same as `spaceSlug`/`qualifiedSlug`
   * above, so optional rather than a type lie. */
  my_access?: EffectiveRole | null;
}
// #524 — hand-typed because the API's OpenAPI doc has no response schema for
// this endpoint (see duplicateDatabase mutation below); matches
// PacksService.duplicateDatabase's actual return type verbatim.
export interface DuplicateDatabaseResult {
  id: string;
  name: string;
  records_copied: number;
  skipped_relations: string[];
  skipped_derived_fields: Array<{ name: string; reason: string }>;
}
export interface WorkspaceBranding {
  logo_url?: string | null;
  accent_color?: string | null;
}
/**
 * Ticket #1446 - what `GET /workspaces/:ws` (and the PATCH that edits it) answers. The API answers a ROLE VIEW, not the row
 * (packages/schemas/src/workspaces.ts has the reasons and the evidence for each key), so the keys below that a role is not given
 * are absent for that role: read them as "off / none" (`=== true`, `?? null`), never as an error. Every key is marked with the roles
 * that are given it.
 */
export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Every role. */
  slug?: string;
  role: 'admin' | 'member' | 'guest';
  /** Member and admin. #400's purpose line, writable from the app since #457. */
  description?: string | null;
  settings?: {
    /** Every role. */
    branding?: WorkspaceBranding;
    /** Admin only: the skill-sharing switch, read by Agent rules (the view carries it only once it has been stored; absent = on). */
    agents_may_publish_skills?: boolean;
    /** Member and admin. Ticket #1180 — null/absent = pass nothing (the tool's own default). */
    default_agent_model?: string | null;
    /** Member and admin. Ticket #1404 — the Time off calendar is on (an admin's switch in Settings → General). */
    time_off?: boolean;
    /** Member and admin: how many sample records templates created and nobody has removed (the home page's "Remove sample data" bar). */
    sample_record_count?: number;
  };
}

function unwrap<T>({ data, error }: { data?: unknown; error?: unknown }): T {
  if (error) throw error;
  return data as T;
}

export function useWorkspace(ws: string) {
  return useQuery({
    queryKey: ['workspace', ws],
    queryFn: async () =>
      unwrap<WorkspaceInfo>(await api.GET('/api/v1/workspaces/{ws}', { params: { path: { ws } } })),
  });
}

export function useSpaces(ws: string, enabled = true) {
  return useQuery({
    queryKey: ['spaces', ws],
    queryFn: async () =>
      unwrap<Space[]>(await api.GET('/api/v1/workspaces/{ws}/spaces', { params: { path: { ws } } })),
    enabled: enabled && Boolean(ws),
  });
}

/** #742 finding 04 — the workspace's presentational sidebar groups. */
export function useSpaceGroups(ws: string, enabled = true) {
  return useQuery({
    queryKey: ['space-groups', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/space-groups', {
        params: { path: { ws } },
      } as never);
      if (error) throw error;
      return (data as unknown as { data: SpaceGroup[] }).data;
    },
    enabled: enabled && Boolean(ws),
  });
}

export function useDatabases(ws: string, enabled = true) {
  return useQuery({
    queryKey: ['databases', ws],
    queryFn: async () =>
      unwrap<DatabaseSummary[]>(
        await api.GET('/api/v1/workspaces/{ws}/databases', { params: { path: { ws } } }),
      ),
    enabled: enabled && Boolean(ws),
    // Ticket #1583: one place for the display rename of the Time off records, so every consumer of the list shows the same name.
    select: (rows) => rows.map(withDisplayName),
  });
}

export interface ConnectionSummary {
  id: string;
  provider: string;
  name: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/** MN-263: the http_request action's connection picker needs just the 'http'-
 * provider subset — shared here (rather than duplicating settings/connections'
 * local hook) so both call sites invalidate the same react-query cache key. */
export function useHttpConnections(ws: string) {
  return useQuery({
    queryKey: ['connections', ws],
    queryFn: async () =>
      unwrap<{ data: ConnectionSummary[] }>(
        await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } }),
      ).data,
    select: (rows: ConnectionSummary[]) => rows.filter((c) => c.provider === 'http'),
  });
}

export function useSidebarMutations(ws: string) {
  const qc = useQueryClient();
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['spaces', ws] });
    void qc.invalidateQueries({ queryKey: ['databases', ws] });
    // #457 — the sidebar's LIST of databases (`['databases', ws]`) and the open
    // database's OWN record (`['database', ws, db]`, from `useDatabase`) are
    // separate queries reading the same row. Only the list was invalidated here,
    // so a rename or an icon change refreshed the sidebar while the database page
    // showing the same thing kept the old value until a reload. That was invisible
    // while everything these mutations changed was rendered only in the sidebar;
    // the description is the first field written from the sidebar and read on the
    // page, so it surfaced immediately (the line under the title stayed blank
    // until F5). Invalidating the singular key too keeps the two in step.
    void qc.invalidateQueries({ queryKey: ['database', ws] });
  };
  const invalidateGroups = () => void qc.invalidateQueries({ queryKey: ['space-groups', ws] });

  return {
    /**
     * #457 — the workspace's purpose line. The PATCH endpoint has existed since
     * #400; nothing in the web app ever called it, which is why a workspace could
     * be described by an agent but not by a person.
     */
    updateWorkspace: useMutation({
      mutationFn: async (body: {
        name?: string;
        description?: string | null;
        branding?: WorkspaceBranding;
        agents_may_publish_skills?: boolean;
        /** Ticket #1180 — `null` clears it; admin and a signed-in person only (the API refuses a token). */
        default_agent_model?: string | null;
        /** Ticket #1404 — the Time off calendar's switch (admin). */
        time_off?: boolean;
        /** Ticket #1436 — approvals; turning them OFF with requests waiting needs `approve_pending_count` = how many (409 time_off_pending_confirm tells). */
        time_off_approvals?: boolean;
        time_off_sick_exempt?: boolean;
        approve_pending_count?: number;
      }) =>
        unwrap<WorkspaceInfo>(
          await api.PATCH('/api/v1/workspaces/{ws}', { params: { path: { ws } }, body }),
        ),
      onSuccess: () => {
        // #1186 — one list of the caches that hold the workspace's name, so a rename reaches every place it shows.
        for (const queryKey of workspaceNameCacheKeys(ws)) void qc.invalidateQueries({ queryKey: [...queryKey] });
      },
    }),
    createSpace: useMutation({
      mutationFn: async (body: { name: string; color?: string }) =>
        unwrap<Space>(
          await api.POST('/api/v1/workspaces/{ws}/spaces', { params: { path: { ws } }, body }),
        ),
      onSuccess: invalidate,
    }),
    updateSpace: useMutation({
      mutationFn: async ({
        id,
        ...body
      }: {
        id: string;
        name?: string;
        icon?: string | null;
        color?: string | null;
        position?: number;
        description?: string | null;
        /** #742 finding 04 — null removes the space from its group. */
        groupId?: string | null;
      }) =>
        unwrap<Space>(
          await api.PATCH('/api/v1/workspaces/{ws}/spaces/{space}', {
            params: { path: { ws, space: id } },
            body,
          }),
        ),
      onSuccess: invalidate,
    }),
    deleteSpace: useMutation({
      // #417 — `confirm` is the typed space name, required by the API whenever
      // the space still holds databases. Sent from the UI's typed-confirm dialog;
      // the API rejects the call without it, so the guard cannot be bypassed by
      // a caller that forgets to ask.
      mutationFn: async ({ id, confirm }: { id: string; confirm?: string }) =>
        unwrap<unknown>(
          await api.DELETE('/api/v1/workspaces/{ws}/spaces/{space}', {
            params: { path: { ws, space: id } },
            body: { confirm } as never,
          }),
        ),
      onSuccess: invalidate,
    }),
    // #742 finding 04 — presentational sidebar groups, above spaces.
    createGroup: useMutation({
      mutationFn: async (body: { name: string; color?: string }) =>
        unwrap<SpaceGroup>(
          await api.POST('/api/v1/workspaces/{ws}/space-groups', {
            params: { path: { ws } },
            body,
          } as never),
        ),
      onSuccess: invalidateGroups,
    }),
    updateGroup: useMutation({
      mutationFn: async ({ id, ...body }: { id: string; name?: string; color?: string | null; position?: number }) =>
        unwrap<SpaceGroup>(
          await api.PATCH('/api/v1/workspaces/{ws}/space-groups/{group}', {
            params: { path: { ws, group: id } },
            body,
          } as never),
        ),
      onSuccess: invalidateGroups,
    }),
    deleteGroup: useMutation({
      mutationFn: async (id: string) =>
        unwrap<unknown>(
          await api.DELETE('/api/v1/workspaces/{ws}/space-groups/{group}', {
            params: { path: { ws, group: id } },
          } as never),
        ),
      // Spaces fall back to ungrouped server-side (FK set null) — refresh both.
      onSuccess: () => {
        invalidateGroups();
        invalidate();
      },
    }),
    createDatabase: useMutation({
      mutationFn: async (body: { space_id: string; name: string }) =>
        unwrap<DatabaseSummary>(
          await api.POST('/api/v1/workspaces/{ws}/databases', { params: { path: { ws } }, body }),
        ),
      onSuccess: invalidate,
    }),
    updateDatabase: useMutation({
      mutationFn: async ({
        id,
        ...body
      }: {
        id: string;
        name?: string;
        icon?: string | null;
        color?: string | null;
        space_id?: string;
        folder_id?: string | null;
        position?: number;
        /** #457 — the purpose line. `null` clears it; omitting it leaves it alone,
         *  which is `descriptionPatchSchema`'s contract, not this hook's. */
        description?: string | null;
        /** Ticket #1381 — admin only (the API refuses anyone else). `null` returns the database to plain numbers. */
        identifier_prefix?: string | null;
      }) =>
        unwrap<DatabaseSummary>(
          await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}', {
            params: { path: { ws, db: id } },
            body,
          }),
        ),
      onSuccess: (_result, vars) => {
        invalidate();
        // Ticket #1381 — a record's handle (`ISSUE-5` / `#5`) is derived from the prefix and carried on every record payload, so an open
        // record page and any list showing handles would keep the old one until a reload. Only a prefix change pays for this.
        if ('identifier_prefix' in vars) {
          void qc.invalidateQueries({ queryKey: ['records', ws] });
          void qc.invalidateQueries({ queryKey: ['record', ws] });
        }
      },
    }),
    deleteDatabase: useMutation({
      mutationFn: async ({ id, confirm }: { id: string; confirm: string }) =>
        unwrap<unknown>(
          await api.DELETE('/api/v1/workspaces/{ws}/databases/{db}', {
            params: { path: { ws, db: id } },
            // The typed-name confirm already covers the destructive intent;
            // relations into a deleted database cannot outlive it.
            body: { confirm, sever_relations: true },
          }),
        ),
      onSuccess: invalidate,
    }),
    // #524 — the controller has no @ApiResponse decorator, so the generated
    // SDK types this response `never`; the real shape is PacksService
    // .duplicateDatabase's own return type, hand-typed here the same way
    // deleteDatabase's `unknown` result is above.
    duplicateDatabase: useMutation({
      mutationFn: async ({ id, name, include_records }: { id: string; name?: string; include_records?: boolean }) =>
        unwrap<DuplicateDatabaseResult>(
          await api.POST('/api/v1/workspaces/{ws}/databases/{db}/duplicate', {
            params: { path: { ws, db: id } },
            body: { name, include_records },
          }),
        ),
      onSuccess: invalidate,
    }),
  };
}
