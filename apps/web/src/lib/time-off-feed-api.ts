// Time off calendar feed (ticket #1462): the one file that talks to ticket #1435's feed routes. The address is a bearer secret and is
// MINE only (the API has no :user), so it lives in the query cache and the dialog and nowhere else: never logged, never in a URL.
'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TimeOffFeed } from '@storyos/schemas';
import { api, apiErrorMessage } from '@/lib/api';

const BASE = '/api/v1/workspaces/{ws}/time-off/feed';
export const FEED_KEY = (ws: string) => ['time-off-feed', ws];

export const useFeed = (ws: string, enabled = true) =>
  useQuery({
    queryKey: FEED_KEY(ws),
    enabled,
    queryFn: async () => {
      const { data, error } = await api.GET(BASE as never, { params: { path: { ws } } } as never);
      if (error) throw new Error(apiErrorMessage(error, 'Could not load your calendar address'));
      return data as unknown as TimeOffFeed;
    },
  });

/** Turn on, rotate or turn off. Each answers the new state (off answers nothing, so the cache is set to "off" by hand). */
export function useFeedMutation(ws: string, action: 'enable' | 'rotate' | 'revoke') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<TimeOffFeed> => {
      if (action === 'revoke') {
        const { error } = await api.DELETE(BASE as never, { params: { path: { ws } } } as never);
        if (error) throw new Error(apiErrorMessage(error, 'Could not turn the calendar address off'));
        return { enabled: false, url: null };
      }
      const { data, error } = await api.POST((action === 'rotate' ? `${BASE}/rotate` : BASE) as never, { params: { path: { ws } } } as never);
      if (error) throw new Error(apiErrorMessage(error, action === 'rotate' ? 'Could not rotate the address' : 'Could not turn the calendar address on'));
      return data as unknown as TimeOffFeed;
    },
    onSuccess: (feed) => qc.setQueryData(FEED_KEY(ws), feed),
  });
}
