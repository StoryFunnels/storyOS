'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, Star } from 'lucide-react';
import { DatabaseGlyph } from '@/components/database-glyph';
import { useFavorites } from '@/components/sidebar';
import { api } from '@/lib/api';
import { groupPlaces } from '@/lib/home-places';
import { reviewState } from '@/lib/home-blocks';
import { whoIsOut } from '@/lib/home-out';
import { useTimeOffCalendar } from '@/components/time-off/time-off-data';
import { TODAY } from '@/components/time-off/model';
import { useDateFormat } from '@/lib/preferences';
import { actionKindLabel } from '@/lib/run-labels';
import type { DatabaseSummary, Space } from '@/lib/queries';
import { cn } from '@/lib/utils';

/**
 * Ticket #1551: the workspace Home, direction A "Your day" with the favourites row (design: the final Home screen, ticket #1547).
 * Sections are separate components so the page can order them differently on a phone and on a desktop.
 *
 * Gone from today's Home, on purpose (the design): the empty-approvals card and the automation-runs block, which keeps its own page.
 * Kept: greeting and date, the sample data bar, Share workspace, Getting started with Hide, approvals waiting, every database (under All
 * places), Start something new, and links to Automation runs and Agents.
 */

export const BLOCK_CARD = 'rounded-[var(--radius-card)] border border-border-default bg-card p-[14px]';
export const BLOCK_TITLE = 'm-0 text-[14px] font-bold leading-[17px] text-ink';
const LINK = 'text-label text-muted underline-offset-2 hover:text-ink hover:underline';
const ROW = 'flex min-h-[30px] items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-[7px] text-[13px] text-ink hover:bg-hover';

interface FavoriteRow {
  target_type: 'record' | 'database';
  target_id: string;
  title: string;
  database_id?: string;
}

const favoriteHref = (ws: string, f: FavoriteRow): string => (f.target_type === 'record' ? `/w/${ws}/d/${f.database_id}/r/${f.target_id}` : `/w/${ws}/d/${f.target_id}`);

/** The row under the greeting. Hidden with no favourites, except in a new workspace, where one line says how to add one. On a phone it scrolls sideways. */
export function FavouritesRow({ ws, newWorkspace }: { ws: string; newWorkspace: boolean }) {
  const favorites = useFavorites(ws);
  const favs = (favorites.data ?? []) as FavoriteRow[];
  if (favs.length === 0) {
    if (!newWorkspace || favorites.isPending) return null;
    return (
      <p className="m-0 text-body text-muted" data-testid="home-favourites-hint">
        Star a database or a record, and it shows here.
      </p>
    );
  }
  return (
    <nav aria-label="Favourites" data-testid="home-favourites" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0">
      {favs.map((f) => (
        <Link
          key={`${f.target_type}:${f.target_id}`}
          href={favoriteHref(ws, f)}
          className="inline-flex h-[30px] max-w-[220px] shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] border border-border-default bg-card px-2.5 text-[13px] text-ink hover:bg-hover"
        >
          <Star className="h-3.5 w-3.5 shrink-0 fill-primary-text text-primary-text" aria-hidden />
          <span className="truncate">{f.title}</span>
        </Link>
      ))}
    </nav>
  );
}

interface ApprovalRow {
  id: string;
  preview_text: string | null;
  created_at: string;
  action_snapshot: { kind?: string } | null;
}

/** Pending approvals across the whole workspace — a bare array (the same read as before). */
function usePendingApprovals(ws: string) {
  return useQuery({
    queryKey: ['home-approvals', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/approvals', { params: { path: { ws }, query: { status: 'pending' } } } as never);
      if (error) throw error;
      return data as unknown as ApprovalRow[];
    },
  });
}

/**
 * "Needs you": only when something waits, and nothing takes its place when nothing does. An approvals list that did not load is not
 * "nothing is waiting" (ticket #1274): unknown draws nothing here rather than a confident empty. Gold edge: an agent is waiting on a person.
 */
export function NeedsYou({ ws }: { ws: string }) {
  const approvals = usePendingApprovals(ws);
  const fmt = useDateFormat();
  const state = reviewState({ isPending: approvals.isPending, isError: approvals.isError, data: approvals.data });
  if (state.kind !== 'some') return null;
  const pending = approvals.data ?? [];
  return (
    <section className={cn(BLOCK_CARD, 'border-l-4 border-l-[color:var(--accent)]')} data-testid="home-needs-you">
      <div className="mb-1 flex items-center justify-between">
        <h2 className={BLOCK_TITLE}>Needs you · {state.count}</h2>
        <Link href={`/w/${ws}/runs`} className={LINK}>
          See all
        </Link>
      </div>
      <div className="divide-y divide-border-default">
        {pending.slice(0, 5).map((a) => (
          <div key={a.id} className="flex items-start gap-2 py-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body text-ink">{a.preview_text || actionKindLabel(a.action_snapshot?.kind)}</span>
              <span className="block text-label text-muted">waiting since {fmt.date(a.created_at)}</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

type PlaceSource = ReadonlyArray<Pick<DatabaseSummary, 'id' | 'name' | 'icon' | 'color' | 'spaceId'>>;
type SpaceSource = ReadonlyArray<Pick<Space, 'id' | 'name'>>;

/**
 * Every database, grouped by space. On a phone each space folds to one row (name and count) that opens in place; from sm up every group is
 * open. A name two databases share says which space it is in.
 */
export function AllPlaces({ ws, databases, spaces }: { ws: string; databases: PlaceSource; spaces: SpaceSource }) {
  const groups = groupPlaces(databases, spaces);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (groups.length === 0) return null;
  return (
    <section className={BLOCK_CARD} data-testid="home-all-places">
      <h2 className={cn(BLOCK_TITLE, 'mb-2')}>All places</h2>
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {groups.map((g) => {
          const isOpen = open[g.id] ?? false;
          return (
            <div key={g.id} data-testid="home-place-group">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setOpen((o) => ({ ...o, [g.id]: !isOpen }))}
                className="flex min-h-[30px] w-full items-center justify-between gap-2 rounded-[var(--radius-control)] px-1.5 text-left sm:pointer-events-none sm:cursor-default"
              >
                <span className="min-w-0 truncate text-label font-semibold uppercase tracking-[0.04em] text-muted">{g.name}</span>
                <span className="flex shrink-0 items-center gap-1 text-label text-muted">
                  {g.places.length}
                  <ChevronDown className={cn('h-3.5 w-3.5 transition-transform sm:hidden', isOpen && 'rotate-180')} aria-hidden />
                </span>
              </button>
              <div className={cn('flex-col', isOpen ? 'flex' : 'hidden sm:flex')}>
                {g.places.map((p) => (
                  <Link key={p.id} href={`/w/${ws}/d/${p.id}`} title={`${p.name} · ${p.spaceName}`} className={ROW}>
                    <DatabaseGlyph icon={p.icon} color={p.color} id={p.id} />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {p.sameName && <span className="max-w-[40%] shrink-0 truncate text-label text-muted">{p.spaceName}</span>}
                  </Link>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Start something new, and the two links that replace the Automation runs block: its own page, and Agents. */
export function HomeLinks({ ws, onStartNew, guest = false }: { ws: string; onStartNew?: () => void; guest?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2" data-testid="home-links">
      {onStartNew && (
        <button type="button" className="text-body text-muted hover:text-ink" onClick={onStartNew}>
          Start something new →
        </button>
      )}
      {!guest && (
        <>
          <Link href={`/w/${ws}/runs`} className="text-body text-muted hover:text-ink">
            Automation runs
          </Link>
          <Link href={`/w/${ws}/agents`} className="text-body text-muted hover:text-ink">
            Agents
          </Link>
        </>
      )}
    </div>
  );
}

const addDays = (iso: string, n: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * "Who is out": names and days only, from the existing time-off read. Not shown while it loads, when Time off is not switched on here
 * (404), to a guest (403), or when the read fails: a card that says "everyone is in" about a calendar that did not load would be a lie.
 */
export function WhoIsOut({ ws }: { ws: string }) {
  const fmt = useDateFormat();
  const cal = useTimeOffCalendar(ws, Number(TODAY.slice(0, 4)), TODAY, addDays(TODAY, 90));
  if (!cal.data) return null;
  const out = whoIsOut(cal.data, TODAY);
  return (
    <section className={BLOCK_CARD} data-testid="home-who-is-out">
      <h2 className={cn(BLOCK_TITLE, 'mb-1')}>Who is out</h2>
      {out.today.length === 0 ? (
        <p className="m-0 text-body text-muted">
          Everyone is in.{out.next ? ` ${out.next.name} is off from ${fmt.date(out.next.from)}.` : ''}
        </p>
      ) : (
        <div className="flex flex-col">
          {out.today.map((o) => (
            <p key={o.name} className="m-0 flex items-baseline justify-between gap-2 py-1 text-body text-ink">
              <span className="truncate">{o.name}</span>
              <span className="shrink-0 text-label text-muted">back after {fmt.date(addDays(o.until, 1))}</span>
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
