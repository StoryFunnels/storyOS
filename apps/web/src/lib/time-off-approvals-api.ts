// Time off approvals (ticket #1444): the one file that talks to ticket #1436's request routes. The decision itself is the server's:
// who may decide, and what a decision does to the balance, are never worked out here.
'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TimeOffRequests } from '@storyos/schemas';
import { api, apiErrorMessage } from '@/lib/api';
import type { DecidedPage } from '@/lib/time-off-decided';

const BASE = '/api/v1/workspaces/{ws}/time-off/requests';
export const REQUESTS_KEY = (ws: string) => ['time-off-requests', ws];

/** My bookings that are pending or declined, and the pending ones I can decide (I am the approver, or an admin; never my own). */
export const useRequests = (ws: string, enabled = true) =>
  useQuery({
    queryKey: REQUESTS_KEY(ws),
    enabled,
    queryFn: async () => {
      const { data, error } = await api.GET(BASE as never, { params: { path: { ws } } } as never);
      if (error) throw new Error(apiErrorMessage(error, 'Could not load the requests'));
      return data as unknown as TimeOffRequests;
    },
  });

/** Approve or decline one request, with an optional note (the person sees a decline's note). Refreshes the queue and the calendar. */
export function useDecide(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, decision, note }: { id: string; decision: 'approve' | 'decline'; note?: string }) => {
      const { error } = await api.POST(`${BASE}/{booking}/${decision}` as never, { params: { path: { ws, booking: id } }, body: note ? { note } : {} } as never);
      if (error) throw new Error(apiErrorMessage(error, decision === 'approve' ? 'Could not approve' : 'Could not decline'));
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: REQUESTS_KEY(ws) });
      void qc.invalidateQueries({ queryKey: ['time-off-decided', ws] }); // a decision moves a request from Waiting to Decided
      void qc.invalidateQueries({ queryKey: ['time-off', ws] });
    },
  });
}

/** The pending count a refused switch-off (409 time_off_pending_confirm) asks the admin to confirm; null for any other error. */
export function pendingCountOf(e: unknown): number | null {
  const x = e as { error?: { code?: string; meta?: { pending_count?: number } }; code?: string; meta?: { pending_count?: number } } | null;
  const body = x?.error ?? x;
  return body?.code === 'time_off_pending_confirm' && typeof body.meta?.pending_count === 'number' ? body.meta.pending_count : null;
}

/**
 * Ticket #1451: the decisions list (GET …/time-off/requests/decided, newest decision first, last 12 months unless the server is told otherwise).
 * `mine` = decisions on my own requests; `approver` = decisions I made (an admin: everyone's). Pages by the server's `next_cursor`.
 * Who may see what is the server's: this only asks and draws.
 */
export const useDecidedRequests = (ws: string, view: 'mine' | 'approver', status?: 'approved' | 'declined', enabled = true) =>
  useInfiniteQuery({
    queryKey: ['time-off-decided', ws, view, status ?? 'all'],
    enabled,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: DecidedPage) => last.next_cursor ?? undefined,
    queryFn: async ({ pageParam }) => {
      const { data, error } = await api.GET(`${BASE}/decided` as never, { params: { path: { ws }, query: { view, ...(status ? { status } : {}), limit: 20, ...(pageParam ? { cursor: pageParam } : {}) } } } as never);
      if (error) throw new Error(apiErrorMessage(error, 'Could not load the decisions'));
      return data as unknown as DecidedPage;
    },
  });
