import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, apiErrorMessage } from '@/lib/api';

/**
 * Ticket #1400 — the person's default workspace, stored on the SERVER with their account (never the browser's own storage: it has to
 * follow them across browsers and devices).
 *
 * THE CONTRACT THIS FILE ASSUMES (the API half is built in parallel; if its paths move, this is the ONE module to change):
 *   GET   /api/v1/me  -> { …, default_workspace_id?: string | null }   (uuid of a workspace the person is a member of, or null)
 *   PATCH /api/v1/me  <- { default_workspace_id: string | null }       (a non-member id answers 404; null clears the choice)
 *
 * THE RULES under every surface that reads it:
 *  - ABSENT is not "set". An API that does not return the field (older than this feature) reads as "no default": the switcher and the
 *    Preferences select still render, they just show none chosen.
 *  - STALE is not "set" either. An id that is not in the person's own /workspaces list (they left that workspace) is treated as no
 *    default EVERYWHERE: no "Default" tag, the select shows None, the root URL goes to the first workspace.
 * The switcher and the Preferences select both go through `useDefaultWorkspace` / `useSetDefaultWorkspace`, so they cannot disagree.
 */

export interface MeDefaultWorkspace {
  default_workspace_id?: string | null;
}

/** The workspace id the server says is the default, or null when it is null, not a string, or the field is absent (an older API). */
export function defaultWorkspaceIdOf(me: MeDefaultWorkspace | null | undefined): string | null {
  const id = me?.default_workspace_id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** The default only when the person is still a member of it (it is in their workspace list); otherwise null. */
export function effectiveDefaultWorkspace(defaultId: string | null | undefined, workspaceIds: readonly string[]): string | null {
  return defaultId && workspaceIds.includes(defaultId) ? defaultId : null;
}

/** The select's value for "no default"; real workspace ids are uuids and can never equal it. */
export const NO_DEFAULT_VALUE = '';
export const NO_DEFAULT_LABEL = 'None (first workspace)';

export function defaultWorkspaceOptions(workspaces: ReadonlyArray<{ id: string; name: string }>): { value: string; label: string }[] {
  return [{ value: NO_DEFAULT_VALUE, label: NO_DEFAULT_LABEL }, ...workspaces.map((w) => ({ value: w.id, label: w.name }))];
}

/** One row of the workspace switcher: whether it carries the "Default" tag, and whether it offers "Set as default". */
export function workspaceRowModel(workspaceId: string, currentWorkspaceId: string, effectiveDefault: string | null) {
  const isDefault = workspaceId === effectiveDefault;
  return { isDefault, isCurrent: workspaceId === currentWorkspaceId, canSetDefault: !isDefault };
}

export const DEFAULT_WORKSPACE_QUERY_KEY = ['me-default-workspace'] as const;

export function useDefaultWorkspace(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: DEFAULT_WORKSPACE_QUERY_KEY,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/me' as never);
      if (error) throw error;
      return defaultWorkspaceIdOf(data as unknown as MeDefaultWorkspace);
    },
    staleTime: 60_000,
    // The root URL waits for this answer: a failed read must settle at once (and read as "no default"), not retry for seconds.
    retry: false,
    enabled: options.enabled ?? true,
  });
}

export function useSetDefaultWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (workspaceId: string | null) => {
      const { error } = await api.PATCH('/api/v1/me' as never, { body: { default_workspace_id: workspaceId } } as never);
      if (error) throw error;
      return workspaceId;
    },
    onSuccess: (workspaceId) => {
      qc.setQueryData(DEFAULT_WORKSPACE_QUERY_KEY, workspaceId);
      void qc.invalidateQueries({ queryKey: DEFAULT_WORKSPACE_QUERY_KEY });
    },
    onError: (error) => toast.error(apiErrorMessage(error, 'Could not save your default workspace — try again')),
  });
}
