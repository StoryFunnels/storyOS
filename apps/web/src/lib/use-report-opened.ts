import { useEffect } from 'react';
import { api } from '@/lib/api';
import type { RecentKind } from '@/lib/home-due';

/**
 * Ticket #1551 / #1550: tell the server this person opened a place, for Home's "Recently used". Fire and forget: a failure changes
 * nothing visible, and the server skips the write when it is already their newest place and under 5 minutes old, so reporting on
 * every mount is cheap. `id` must be the UUID (a slug is not accepted); pass null until it is known. Private to the person: the
 * server never shows it to anyone else.
 */
export function useReportOpened(ws: string, kind: RecentKind, id: string | null | undefined): void {
  useEffect(() => {
    if (!id) return;
    void api
      .POST('/api/v1/workspaces/{ws}/recent/opened' as never, { params: { path: { ws } }, body: { kind, id } } as never)
      .catch(() => undefined);
  }, [ws, kind, id]);
}
