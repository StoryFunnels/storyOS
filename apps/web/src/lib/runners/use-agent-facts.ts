'use client';

import { useQuery } from '@tanstack/react-query';
import type { AgentWakeSourcesResponse } from '@storyos/schemas';
import { api } from '@/lib/api';
import type { AgentScopeDto } from './wake-facts';

/**
 * Ticket #1289 — the reads behind the agent page's "Wakes when" and "Works in" rows. Works in is admin-only on the server, so
 * `enabled` is false for everyone else and nothing is asked: the page hides the row rather than claim "nothing configured".
 *
 *  - Works in: `GET /workspaces/{ws}/agents/{agent}/scope`, resolved by the server now. The SDK types this response as empty, so
 *    the shape is `AgentScopeDto` here and the call casts through `unknown`.
 *  - Wakes when: the one wake-sources call below (admin or the agent's manager; see `useAgentWakeSources`).
 */
export type FactsState<T> = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; value: T };

export function useAgentScope(ws: string, agentId: string, enabled: boolean): FactsState<AgentScopeDto> {
  const q = useQuery({
    queryKey: ['agent-scope', ws, agentId],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/agents/{agent}/scope', { params: { path: { ws, agent: agentId } } } as never);
      if (error) throw error;
      return data as unknown as AgentScopeDto;
    },
    enabled: enabled && Boolean(ws && agentId),
    staleTime: 15_000,
    retry: false,
  });
  if (q.isError) return { status: 'failed' };
  if (q.data) return { status: 'ready', value: q.data };
  return { status: 'loading' };
}

export type WakeSourcesState = FactsState<AgentWakeSourcesResponse> | { status: 'hidden' };

/**
 * `GET /workspaces/{ws}/agents/{agent}/wake-sources`: everything that can start the agent. Readable by an admin or the agent's manager;
 * anyone else gets 404 (a guest 403), which is read as `hidden`: the row is not drawn and nothing is claimed. `enabled` is false for a
 * viewer who cannot read it, so the request is not even made.
 */
export function useAgentWakeSources(ws: string, agentId: string, enabled: boolean): { state: WakeSourcesState; retry: () => void } {
  const q = useQuery({
    queryKey: ['agent-wake-sources', ws, agentId],
    queryFn: async (): Promise<AgentWakeSourcesResponse | 'hidden'> => {
      const { data, error, response } = await api.GET('/api/v1/workspaces/{ws}/agents/{agent}/wake-sources', { params: { path: { ws, agent: agentId } } } as never);
      if (response?.status === 404 || response?.status === 403) return 'hidden';
      if (error) throw error;
      return data as unknown as AgentWakeSourcesResponse;
    },
    enabled: enabled && Boolean(ws && agentId),
    staleTime: 15_000,
    retry: false,
  });
  const retry = () => void q.refetch();
  if (!enabled) return { state: { status: 'hidden' }, retry };
  if (q.isError) return { state: { status: 'failed' }, retry };
  if (q.data === 'hidden') return { state: { status: 'hidden' }, retry };
  if (q.data) return { state: { status: 'ready', value: q.data }, retry };
  return { state: { status: 'loading' }, retry };
}
