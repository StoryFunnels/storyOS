import { api } from '@/lib/api';
import { RECORD_PANEL_TABS } from './record-layout';

/**
 * Ticket #1380 — how an open record page learns that something was written to it by someone else.
 *
 * Checked on main before this was written: field changes do NOT reach an open record page live. There is no push channel (no
 * socket, no event stream) anywhere in the web app. The one path that exists is a re-read on an interval: `useRecordQuery` and the
 * table pages poll while an AI recompute is pending (#620). This reuses that path rather than inventing a second one.
 *
 * react-query pauses an interval while the browser tab is hidden (`refetchIntervalInBackground` is off by default), so a page
 * nobody is looking at costs nothing.
 */
export const LIVE_POLL_MS = 5_000;

export type CommentRow = { id: string } & Record<string, unknown>;

/** The ONE comments query. The thread and the tab's count both use it, so they share a cache entry: opening the Comments tab shows
 *  what the count already fetched and never lists a comment twice. */
export function commentsQueryOptions(ws: string, db: string, rec: string) {
  return {
    queryKey: ['comments', ws, db, rec],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/comments', {
        params: { path: { ws, db, rec } },
      });
      if (error) throw error;
      return (data as unknown as { data: CommentRow[] }).data;
    },
    refetchInterval: LIVE_POLL_MS,
  };
}

/** The panel tabs with the live comment count on "Comments" (nothing when there are none), so a comment that arrives while another tab
 *  is open shows up without a click. */
export function panelTabsWithCount(commentCount: number | undefined) {
  if (!commentCount) return RECORD_PANEL_TABS;
  return RECORD_PANEL_TABS.map((t) => (t.value === 'comments' ? { ...t, label: `Comments (${commentCount})` } : t));
}
