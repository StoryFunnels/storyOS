'use client';

import { useQuery } from '@tanstack/react-query';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, apiErrorMessage } from '@/lib/api';
import type { SocialTarget } from './post-social-model';

export interface SocialConnection {
  id: string;
  name: string;
  provider: string;
  status: 'active' | 'expired' | 'revoked' | 'error';
}

/**
 * The workspace's LinkedIn and X connections. Its own query key on purpose: `useMailConnections`
 * caches a FILTERED list under `['connections', ws]`, so sharing that key would hand this hook the
 * mail connections (or the reverse) depending on which mounted first.
 */
export function useSocialConnections(ws: string) {
  return useQuery({
    queryKey: ['connections', ws, 'social'],
    enabled: Boolean(ws),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { data: SocialConnection[] }).data.filter((c) => ['linkedin', 'x', 'youtube'].includes(c.provider));
    },
  });
}

export interface PendingApproval {
  id: string;
  status: string;
  /** `{ ctx, action }`: the rendered action is under `.action` (approvals.service.ts ApprovalActionSnapshot). */
  action_snapshot: { action?: { type?: string } & Record<string, unknown> } | null;
}

/** Pending approvals, once per workspace; a row picks its own out by id instead of fetching the list again. */
export function usePendingApprovals(ws: string, enabled: boolean) {
  return useQuery({
    queryKey: ['approvals-pending', ws],
    enabled: Boolean(ws) && enabled,
    staleTime: 15_000,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/approvals', {
        params: { path: { ws }, query: { status: 'pending' } },
      } as never);
      if (error) throw error;
      return data as unknown as PendingApproval[];
    },
  });
}

export interface SocialAccount {
  id: string;
  name: string;
  type: string;
  handle?: string | null;
}

/** An error that keeps what the API said, so the form can tell "not enabled here" from "reconnect it". */
export class SocialApiError extends Error {}

/**
 * The channels a connection can post to (`GET /connections/{id}/social-accounts`; ticket #60 for YouTube). The API answers 403 to anyone but
 * an admin or the connection's creator, 422 when the deployment switch is off or the token is refused ("Reconnect it"), 502 for any other
 * refusal: the sentence is the API's own and is shown as it came. No token is ever in it.
 */
export function useSocialAccounts(ws: string, connectionId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['connections', ws, 'social-accounts', connectionId],
    enabled: Boolean(ws) && Boolean(connectionId) && enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/connections/{id}/social-accounts', {
        params: { path: { ws, id: connectionId } },
      } as never);
      if (error) throw new SocialApiError(apiErrorMessage(error, 'Could not load the channels for this account.'));
      const body = data as unknown as { data: SocialAccount[]; warnings?: Array<{ code: string; message: string }> };
      return { accounts: body.data, warnings: body.warnings ?? [] };
    },
  });
}

export type PublishState = 'awaiting_approval' | 'sent_back' | 'expired' | 'queued' | 'running' | 'published' | 'failed';

/** One channel of one record, as `GET .../records/{rec}/social-publishes` answers it (ticket #42, progress added by #60). Safe for anyone who can read the record. */
export interface SocialPublish {
  channel: string;
  target: SocialTarget;
  account: { connection_id: string | null; connection_name: string | null; account_id: string | null };
  state: PublishState;
  publish_id: string | null;
  attempt: number;
  max_attempts: number;
  next_attempt_at: string | null;
  will_retry: boolean;
  error: { code: string; message: string } | null;
  post_url: string | null;
  progress: { sent_bytes: number; total_bytes: number } | null;
  can_retry: boolean;
  updated_at: string;
}

export function usePublishes(ws: string, db: string, rec: string, enabled = true) {
  return useQuery({
    queryKey: ['social-publishes', ws, db, rec],
    enabled: Boolean(ws && db && rec) && enabled,
    staleTime: 10_000,
    // A running upload moves, so look again while anything is in flight; otherwise the answer is at rest.
    refetchInterval: (q) => ((q.state.data as SocialPublish[] | undefined)?.some((p) => p.state === 'running' || p.state === 'queued') ? 4000 : false),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/social-publishes', {
        params: { path: { ws, db, rec } },
      } as never);
      if (error) throw error;
      return (data as unknown as { data: SocialPublish[] }).data;
    },
  });
}

/** The retry takes no input but its body is validated as an OBJECT: no body at all is a 422 ("expected object, received undefined"), found live. */
export const RETRY_BODY: Record<string, never> = {};

/** "Try again": the API reuses the original account and text, with no second approval. 409 means it already went out or hit the cap. */
export function useRetryPublish(ws: string, db: string, rec: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (publishId: string) => {
      const { error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/social-publishes/{publish}/retry', {
        params: { path: { ws, db, rec, publish: publishId } },
        body: RETRY_BODY,
      } as never);
      if (error) throw new SocialApiError(apiErrorMessage(error, 'Could not try again.'));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['social-publishes', ws, db, rec] }),
  });
}
