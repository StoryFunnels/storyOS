'use client';

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';

/**
 * Ticket #1205 (design: ticket #831, gold means agency) — a gold edge on the table rows and board cards whose record an AGENT
 * or an MCP client changed since the person last looked at this view. Human and automation changes stay silent: the API stamps
 * `last_ai_change_at` for agent and MCP writes only (ticket #1294), so this file never has to tell sources apart. It costs no column
 * and no token — it is the existing `--accent`, in ONE place, so a table row and a board card cannot drift apart.
 *
 * "Since you last looked" is the per-view seen time (ticket #1204): opening a view marks it seen NOW and hands back the time BEFORE
 * the call. The edge compares against that earlier time and keeps it for the whole visit, so what was new when you arrived stays
 * marked while you read it. A view never looked at before has no earlier time, so nothing is "since" yet and no row is marked.
 */

/** The edge itself: a 3px inset bar on the leading side, the same on every surface (`tr.ai`, `.ccard.ai` in the design). */
export const AGENCY_EDGE_CLASS = 'shadow-[inset_3px_0_0_var(--accent)]';

/** Does this record carry the edge? `since` is the earlier seen time; both are ISO strings (the API sends Dates as ISO). */
export function agencyEdgeApplies(lastAiChangeAt: string | Date | null | undefined, since: string | null | undefined): boolean {
  if (!lastAiChangeAt || !since) return false;
  const changed = new Date(lastAiChangeAt).getTime();
  const seen = new Date(since).getTime();
  return Number.isFinite(changed) && Number.isFinite(seen) && changed > seen;
}

/** The hover text, as the design words it. Says "an agent" — an MCP client acts as one. */
export function agencyEdgeTitle(lastAiChangeAt: string | Date): string {
  return `Changed by an agent on ${formatDate(lastAiChangeAt)}, after you last looked`;
}

/** The earlier seen time for the view being looked at; null when there is none (first visit, or not known yet). */
export const AgencyEdgeContext = createContext<string | null>(null);

/** The edge for one record given the earlier seen time: its class and hover text, or null. A plain function so a list can call it per row. */
export function agencyEdgeFor(
  lastAiChangeAt: string | Date | null | undefined,
  since: string | null | undefined,
): { className: string; title: string } | null {
  return agencyEdgeApplies(lastAiChangeAt, since) ? { className: AGENCY_EDGE_CLASS, title: agencyEdgeTitle(lastAiChangeAt!) } : null;
}

/** The edge for one record, read from the view's context (for a component that draws one record, like a board card). */
export function useAgencyEdge(lastAiChangeAt: string | Date | null | undefined) {
  return agencyEdgeFor(lastAiChangeAt, useContext(AgencyEdgeContext));
}

/**
 * Mark the view seen once when it is opened and return the time before that. One call per view per mount: React's strict-mode
 * double effect would otherwise make the second call overwrite the earlier time with "now" and hide every edge. A failure is
 * silence, never an error: no edge is the safe answer.
 */
export function useViewSeen(ws: string, db: string, viewId: string | undefined): string | null {
  const [previous, setPrevious] = useState<{ viewId: string; at: string | null } | null>(null);
  const called = useRef<string | null>(null);
  useEffect(() => {
    if (!viewId || called.current === viewId) return;
    called.current = viewId;
    void (async () => {
      try {
        const { data } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/views/{view}/seen', { params: { path: { ws, db, view: viewId } } });
        const at = (data as { previous_seen_at?: string | null } | undefined)?.previous_seen_at ?? null;
        setPrevious({ viewId, at });
      } catch {
        setPrevious({ viewId, at: null });
      }
    })();
  }, [ws, db, viewId]);
  return previous && previous.viewId === viewId ? previous.at : null;
}
