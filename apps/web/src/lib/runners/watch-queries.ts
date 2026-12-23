'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, apiErrorMessage } from '@/lib/api';
import { isLiveWake, mergeSteps, type StepDto, type StepsPage, type StopResult } from './run-watch';
import type { WakesPage } from './types';

/**
 * Ticket #1499 — the calls the live block makes, on the endpoints of PR #1801 (steps) and PR #1802 (stop). There is no push channel in
 * the app (Marek's contract): the block POLLS while a run is live and stops once it is over. A viewer who may not see the queue (a
 * guest) is answered 404, which is "nothing to watch", never an error on the page.
 */
const POLL_LIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

export const watchKeys = {
  record: (ws: string, rec: string) => ['run-watch', ws, 'record', rec] as const,
  agent: (ws: string, agent: string) => ['run-watch', ws, 'agent', agent] as const,
  steps: (ws: string, wake: string) => ['run-watch', ws, 'steps', wake] as const,
};

/** The runs that woke an agent about ONE record, newest first. Polls fast while any is live, slowly otherwise. */
export function useRecordRuns(ws: string, recordId: string, enabled = true) {
  return useQuery({
    queryKey: watchKeys.record(ws, recordId),
    enabled,
    retry: false,
    queryFn: async (): Promise<WakesPage> => {
      const res = await api.GET('/api/v1/workspaces/{ws}/agent-wakes', { params: { path: { ws }, query: { record: recordId, limit: 10 } } } as never);
      const status = (res as { response?: { status?: number } }).response?.status;
      // Not allowed to read the queue (a guest, an Agents database closed to you): nothing to watch.
      if (status === 404 || status === 403) return { data: [], next_cursor: null, visibility: 'limited' };
      if (res.error) throw res.error;
      return res.data as unknown as WakesPage;
    },
    refetchInterval: (q) => (q.state.data?.data.some(isLiveWake) ? POLL_LIVE_MS : POLL_IDLE_MS),
  });
}

/**
 * One run's steps, accumulated: each poll asks only for what is new (`after_seq` = what is held) and merges by `seq`. `live` keeps it
 * polling; once the run is over one last read gets the tail and it stops.
 */
export function useRunSteps(ws: string, wakeId: string, live: boolean, enabled = true) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: watchKeys.steps(ws, wakeId),
    enabled,
    retry: false,
    queryFn: async (): Promise<StepsPage & { held: StepDto[] }> => {
      const prev = qc.getQueryData<StepsPage & { held: StepDto[] }>(watchKeys.steps(ws, wakeId));
      let held = prev?.held ?? [];
      let page: StepsPage | undefined;
      // A page holds at most 200: follow `has_more` so a long run is whole before the poll ends.
      for (let i = 0; i < 10; i++) {
        const after = held.length ? held[held.length - 1]!.seq : 0;
        const res = await api.GET('/api/v1/workspaces/{ws}/agent-wakes/{id}/steps', { params: { path: { ws, id: wakeId }, query: { after_seq: after, limit: 200 } } } as never);
        if (res.error) throw res.error;
        page = res.data as unknown as StepsPage;
        held = mergeSteps(held, page.data);
        if (!page.has_more) break;
      }
      return { ...(page as StepsPage), held };
    },
    refetchInterval: live ? POLL_LIVE_MS : false,
  });
}

export const stoppedKey = (ws: string, run: string) => ['run-stopped', ws, run] as const;

/** The stop answer this session got for a run (who stopped it, what had already changed), or undefined. Read-only: never fetches. */
export function useStoppedAnswer(ws: string, runId: string | null | undefined): StopResult | undefined {
  return useQuery({ queryKey: stoppedKey(ws, runId ?? ''), queryFn: () => null as unknown as StopResult, enabled: false, staleTime: Infinity }).data;
}

/** Stop a run (or cancel it before it starts). No body, no confirmation. The answer says what had already changed. */
export function useStopRun(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (runId: string): Promise<StopResult> => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/agent-runs/{run}/stop', { params: { path: { ws, run: runId } } } as never);
      if (error) throw new Error(apiErrorMessage(error, 'Could not stop it'));
      return data as unknown as StopResult;
    },
    // The answer is kept (not just shown): the run folds into the feed a moment later, and the sentence about what already changed must follow it.
    onSuccess: (r, runId) => {
      qc.setQueryData(stoppedKey(ws, runId), r);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['run-watch', ws] });
      void qc.invalidateQueries({ queryKey: ['agent-wakes', ws] });
      void qc.invalidateQueries({ queryKey: ['activity', ws] });
    },
  });
}
