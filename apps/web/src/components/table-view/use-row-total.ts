'use client';

import { useRecordCount } from './use-table-data';

/**
 * The view's TOTAL row count, for sizing the row gutter's number slot (ticket #1546). It is a width, never displayed: the gutter header carries
 * no count (that is the toolbar's "N of M", see header-polish.unit.test.ts). Total, not rows loaded, so the gutter does not jump when page 2 loads.
 */
export function useRowTotal(ws: string, db: string, queryBody: Record<string, unknown> | undefined, loaded: number): number {
  const q = useRecordCount(ws, db, queryBody?.['filter'], true, queryBody?.['q'] as string | undefined);
  return q.data ?? loaded;
}
