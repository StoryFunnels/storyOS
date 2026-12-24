import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentCandidatesResponse, HireAgentRequest, HireAgentResponse, PrepareHireResponse } from '@storyos/schemas';
import { api } from '@/lib/api';

function unwrap<T>({ data, error }: { data?: unknown; error?: unknown }): T {
  if (error) throw error;
  return data as T;
}

export const candidateKeys = {
  list: (ws: string) => ['agent-candidates', ws] as const,
  prepare: (ws: string, key: string, body: HireAgentRequest) => ['agent-candidates', ws, key, 'prepare', body] as const,
};

/** Ticket #1526: who can be hired here, and whether this workspace has what each one needs. */
export function useCandidates(ws: string, enabled = true) {
  return useQuery({
    queryKey: candidateKeys.list(ws),
    enabled,
    queryFn: async () => unwrap<AgentCandidatesResponse>(await api.GET('/api/v1/workspaces/{ws}/agents/candidates', { params: { path: { ws } } } as never)),
  });
}

/** The dry run: what hiring would create and what would stop it. It writes nothing, so it is safe to ask on every change. */
export function usePrepareHire(ws: string, key: string, body: HireAgentRequest, enabled: boolean) {
  return useQuery({
    queryKey: candidateKeys.prepare(ws, key, body),
    enabled,
    placeholderData: (prev) => prev,
    queryFn: async () => unwrap<PrepareHireResponse>(await api.POST('/api/v1/workspaces/{ws}/agents/candidates/{key}/prepare', { params: { path: { ws, key } }, body } as never)),
  });
}

export function useHireCandidate(ws: string, key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: HireAgentRequest) => unwrap<HireAgentResponse>(await api.POST('/api/v1/workspaces/{ws}/agents/candidates/{key}/hire', { params: { path: { ws, key } }, body } as never)),
    onSuccess: () => void qc.invalidateQueries(),
  });
}
