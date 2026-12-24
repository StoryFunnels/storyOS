// Sign requests (ticket #1440): the sender's side, from a record. The one file that talks to ticket #1439's member routes. The signer's
// side (no account, no cookie) lives with its page, in app/sign/[token], because it must never share a client with a signed-in one.
'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateSignRequestInput, RemindSignRequestInput, SignRequestView } from '@storyos/schemas';
import { api } from '@/lib/api';
import { SIGN_REFRESH_MS, awaitsSigners, signErrorMessage, signListIsNotForYou } from '@/components/sign/model';

const REC = '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/sign-requests';
const ONE = '/api/v1/workspaces/{ws}/sign-requests/{id}';
export const SIGN_KEY = (ws: string, db: string, rec: string) => ['sign-requests', ws, db, rec];

export const useSignRequests = (ws: string, db: string, rec: string, enabled = true) =>
  useQuery({
    queryKey: SIGN_KEY(ws, db, rec),
    enabled,
    // Ticket #1469: a signer signs on another device, so the card re-reads while a request is out and stops once none is. React Query
    // pauses an interval in a background tab by default and refetches on focus, so a hidden record page costs nothing.
    refetchInterval: (q) => (q.state.status !== 'error' && awaitsSigners(q.state.data) ? SIGN_REFRESH_MS : false),
    queryFn: async () => {
      const { data, error, response } = await api.GET(REC as never, { params: { path: { ws, db, rec } } } as never);
      if (signListIsNotForYou(response?.status)) return [];
      if (error) throw new Error(signErrorMessage(error, 'Could not load the signature requests'));
      return (data as unknown as { data: SignRequestView[] }).data;
    },
  });

export function useCreateSignRequest(ws: string, db: string, rec: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: CreateSignRequestInput): Promise<SignRequestView> => {
      const { data, error } = await api.POST(REC as never, { params: { path: { ws, db, rec } }, body } as never);
      if (error) throw new Error(signErrorMessage(error, 'Could not send the request for signature'));
      return data as unknown as SignRequestView;
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: SIGN_KEY(ws, db, rec) }),
  });
}

/** Send a draft, remind the people still to sign, or revoke. Each answers the request as it now stands. */
export function useSignAction(ws: string, db: string, rec: string, action: 'send' | 'remind' | 'revoke') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, body }: { id: string; body?: RemindSignRequestInput }): Promise<SignRequestView> => {
      const { data, error } = await api.POST(`${ONE}/${action}` as never, { params: { path: { ws, id } }, body: body ?? {} } as never);
      if (error) throw new Error(signErrorMessage(error, `Could not ${action} the request`));
      return data as unknown as SignRequestView;
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: SIGN_KEY(ws, db, rec) }),
  });
}
