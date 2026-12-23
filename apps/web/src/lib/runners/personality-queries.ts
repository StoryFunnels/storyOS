import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentPersonalityPatch as PatchBody } from '@storyos/schemas';
import { API_URL, api } from '@/lib/api';
import type { PersonalityRead } from './personality';

export const personalityKeys = { one: (ws: string, agentId: string) => ['agent-personality', ws, agentId] as const };

/**
 * Ticket #1519 - `GET /agents/{agent}/personality` (ticket #1515). Any member who can read the agent can read it. A 404 or a 403 is NOT an
 * error on a page that works without a picture: it is `null`, and the agent shows today's mark and no personality section.
 */
export function usePersonality(ws: string, agentId: string | undefined) {
  return useQuery({
    queryKey: personalityKeys.one(ws, agentId ?? ''),
    enabled: Boolean(agentId),
    queryFn: async (): Promise<PersonalityRead | null> => {
      const res = (await api.GET('/api/v1/workspaces/{ws}/agents/{agent}/personality', { params: { path: { ws, agent: agentId! } } } as never)) as {
        data?: unknown;
        error?: unknown;
        response?: { status?: number };
      };
      const status = res.response?.status;
      if (status === 404 || status === 403) return null;
      if (res.error) throw res.error;
      return res.data as PersonalityRead;
    },
    staleTime: 30_000,
    retry: false,
  });
}

/** PATCH replaces each key it carries whole and keeps the rest; the answer is the whole read, so the cache is set from it, not refetched. */
export function useSavePersonality(ws: string, agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: PatchBody): Promise<PersonalityRead> => {
      const res = (await api.PATCH('/api/v1/workspaces/{ws}/agents/{agent}/personality', { params: { path: { ws, agent: agentId } }, body } as never)) as { data?: unknown; error?: unknown };
      if (res.error) throw res.error;
      return res.data as PersonalityRead;
    },
    onSuccess: (read) => qc.setQueryData(personalityKeys.one(ws, agentId), read),
  });
}

/** Upload an avatar image (png, jpeg, gif or webp, at most 2 MiB: the API says which and why) and return its file id for the PATCH. */
export async function uploadAgentAvatar(ws: string, file: File): Promise<string> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`${API_URL}/api/v1/workspaces/${ws}/files`, { method: 'POST', credentials: 'include', body: form });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error?.message ?? 'Could not upload that picture. Try again.');
  }
  return ((await res.json()) as { id: string }).id;
}
