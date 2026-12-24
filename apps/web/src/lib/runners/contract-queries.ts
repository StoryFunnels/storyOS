import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentContractVersion, AgentContractVersionsResponse } from '@storyos/schemas';
import { api } from '@/lib/api';
import { classifySignFailure } from './contract';
import type { ContractRead, SignFailure } from './contract';

export const contractKeys = {
  one: (ws: string, agentId: string) => ['agent-contract', ws, agentId] as const,
  versions: (ws: string, agentId: string) => ['agent-contract-versions', ws, agentId] as const,
  version: (ws: string, agentId: string, n: number) => ['agent-contract-version', ws, agentId, n] as const,
};

type Res = { data?: unknown; error?: unknown; response?: { status?: number } };

/** `GET /agents/{agent}/contract` (ticket #1517). Anyone who can read the agent reads it; a 404 or 403 is "no contract page", not an error. */
export function useContract(ws: string, agentId: string | undefined) {
  return useQuery({
    queryKey: contractKeys.one(ws, agentId ?? ''),
    enabled: Boolean(agentId),
    queryFn: async (): Promise<ContractRead | null> => {
      const res = (await api.GET('/api/v1/workspaces/{ws}/agents/{agent}/contract', { params: { path: { ws, agent: agentId! } } } as never)) as Res;
      const status = res.response?.status;
      if (status === 404 || status === 403) return null;
      if (res.error) throw res.error;
      return res.data as ContractRead;
    },
    staleTime: 15_000,
    retry: false,
  });
}

export function useContractVersions(ws: string, agentId: string | undefined) {
  return useQuery({
    queryKey: contractKeys.versions(ws, agentId ?? ''),
    enabled: Boolean(agentId),
    queryFn: async (): Promise<AgentContractVersionsResponse> => {
      const res = (await api.GET('/api/v1/workspaces/{ws}/agents/{agent}/contract/versions', { params: { path: { ws, agent: agentId! } } } as never)) as Res;
      if (res.error) throw res.error;
      return res.data as AgentContractVersionsResponse;
    },
    retry: false,
  });
}

export function useContractVersion(ws: string, agentId: string | undefined, n: number) {
  return useQuery({
    queryKey: contractKeys.version(ws, agentId ?? '', n),
    enabled: Boolean(agentId) && Number.isInteger(n) && n > 0,
    queryFn: async (): Promise<AgentContractVersion | null> => {
      const res = (await api.GET('/api/v1/workspaces/{ws}/agents/{agent}/contract/versions/{version}', { params: { path: { ws, agent: agentId!, version: n } } } as never)) as Res;
      if (res.response?.status === 404) return null;
      if (res.error) throw res.error;
      return res.data as AgentContractVersion;
    },
    retry: false,
  });
}

/** A refused signature, already told apart: the page decides what to say and whether to re-read. */
export class SignRefused extends Error {
  constructor(
    readonly failure: SignFailure,
    message: string,
  ) {
    super(message);
  }
}

/** `POST /agents/{agent}/contract/sign` with the `review_hash` of the contract the person read. The answer is the contract as it now stands (its `current` is the version just signed). */
export function useSignContract(ws: string, agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (reviewHash: string): Promise<ContractRead> => {
      const res = (await api.POST('/api/v1/workspaces/{ws}/agents/{agent}/contract/sign', { params: { path: { ws, agent: agentId } }, body: { review_hash: reviewHash } } as never)) as Res;
      if (res.error) {
        const e = res.error as { error?: { code?: string; message?: string } };
        throw new SignRefused(classifySignFailure(res.response?.status, e.error?.code), e.error?.message ?? 'Could not sign.');
      }
      return res.data as ContractRead;
    },
    onSuccess: (read) => qc.setQueryData(contractKeys.one(ws, agentId), read),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: contractKeys.one(ws, agentId) });
      void qc.invalidateQueries({ queryKey: contractKeys.versions(ws, agentId) });
    },
  });
}
