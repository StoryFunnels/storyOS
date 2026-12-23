import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { AgentUsage, UsagePeriodKey } from './usage';

/**
 * Ticket #1502 - `GET /agent-runs/usage`: what agents used, in ONE read (`totals`, `by_agent`, `by_model`, `by_week`).
 *
 * The API answers 404 to anyone who cannot read both the Agents and the Runs databases, and to a nonexistent agent: that is NOT an
 * error here, it is `null`, and the tab says there is nothing to show you rather than failing. `agent` narrows the read to one agent
 * (an opened row, the budget card's line); absent = every agent the viewer can see.
 */
export function useAgentUsage(ws: string, period: UsagePeriodKey, agent?: string, enabled = true) {
  return useQuery({
    queryKey: ['agent-usage', ws, period, agent ?? 'all'],
    enabled,
    queryFn: async (): Promise<AgentUsage | null> => {
      const query: Record<string, string> = { period };
      if (agent) query.agent = agent;
      const res = (await api.GET('/api/v1/workspaces/{ws}/agent-runs/usage', { params: { path: { ws }, query } } as never)) as {
        data?: unknown;
        error?: unknown;
        response?: { status?: number };
      };
      if (res.response?.status === 404) return null;
      if (res.error) throw res.error;
      return res.data as AgentUsage;
    },
    // A run finishing changes the figures; a minute is fresh enough for a page about the month.
    staleTime: 30_000,
    retry: false,
  });
}
