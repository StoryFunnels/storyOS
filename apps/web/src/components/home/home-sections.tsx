'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, Check, ChevronDown, FileText, LayoutList, Star } from 'lucide-react';
import { DatabaseGlyph } from '@/components/database-glyph';
import { useFavorites } from '@/components/sidebar';
import { api } from '@/lib/api';
import { groupPlaces } from '@/lib/home-places';
import { reviewState } from '@/lib/home-blocks';
import { backLine, backWords, localToday, whoIsOut } from '@/lib/home-out';
import { useBlockReserve } from './block-reserve';
import { useTimeOffCalendar } from '@/components/time-off/time-off-data';
import { TODAY } from '@/components/time-off/model';
import { useDateFormat } from '@/lib/preferences';
import { actionKindLabel } from '@/lib/run-labels';
import type { DatabaseSummary, Space } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/ui/empty-state';
import { dueSections, DUE_FETCH, hasTickTarget, overdueWords, recentHref, recentMeta, RECENT_SHOWN, type DueItem, type HomeDue, type RecentOpened } from '@/lib/home-due';
import { recordHref, recordSegment } from '@/lib/records';
import { browserTimeZone } from '@/lib/my-work-email';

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
  const reserve = useBlockReserve('favs', favorites.isPending);
  const hint = favs.length === 0 && newWorkspace;
  useEffect(() => reserve.settle(favs.length > 0 || hint || favorites.isPending), [reserve.settle, favs.length, hint, favorites.isPending]);
  if (favorites.isPending) return reserve.placeholder;
  if (favs.length === 0) {
    if (!newWorkspace) return null;
    return (
      <p ref={reserve.ref} className="m-0 text-body text-muted" data-testid="home-favourites-hint">
        Star a database or a record, and it shows here.
      </p>
    );
  }
  return (
    <nav ref={reserve.ref} aria-label="Favourites" data-testid="home-favourites" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0">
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
  const reserve = useBlockReserve('needs', approvals.isPending);
  const shown = state.kind === 'some';
  useEffect(() => reserve.settle(shown || approvals.isPending), [reserve.settle, shown, approvals.isPending]);
  if (approvals.isPending) return reserve.placeholder;
  if (state.kind !== 'some') return null;
  const pending = approvals.data ?? [];
  return (
    <section ref={reserve.ref} className={cn(BLOCK_CARD, 'border-l-4 border-l-[color:var(--accent)]')} data-testid="home-needs-you">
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
  const reserve = useBlockReserve('out', cal.isPending);
  useEffect(() => reserve.settle(Boolean(cal.data) || cal.isPending), [reserve.settle, cal.data, cal.isPending]);
  if (cal.isPending) return reserve.placeholder;
  if (!cal.data) return null;
  const today = localToday();
  const out = whoIsOut(cal.data, today);
  return (
    <section ref={reserve.ref} className={BLOCK_CARD} data-testid="home-who-is-out">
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
              <span className="shrink-0 text-label text-muted">{backLine(backWords(o, today), fmt.date)}</span>
            </p>
          ))}
        </div>
      )}
    </section>
  );
}

function DueRow({ item: i, ws, fmt, pending, onTick }: { item: DueItem; ws: string; fmt: ReturnType<typeof useDateFormat>; pending: boolean; onTick: () => void }) {
  return (
    <div className="flex items-center gap-2 py-1.5">
      {hasTickTarget(i) ? (
        <button
          type="button"
          aria-label={`Mark ${i.title || 'Untitled'} done`}
          title={i.can_tick ? 'Mark done' : 'Cannot be marked done from here: open it to change its state'}
          disabled={!i.can_tick || !i.tick || pending}
          onClick={onTick}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded border border-border-strong text-transparent hover:text-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Check className="h-3.5 w-3.5" aria-hidden />
        </button>
      ) : (
        <span className="h-5 w-5 shrink-0" aria-hidden />
      )}
      <Link href={recordHref(ws, i.database.id, i)} className="min-w-0 flex-1">
        <span className="block truncate text-body text-ink">{i.title || 'Untitled'}</span>
        <span className="block truncate text-label text-muted">
          {i.database.name} · {i.bucket === 'overdue' ? `${overdueWords(i.days_from_today)} · ${fmt.date(i.due.day)}` : 'due today'}
        </span>
      </Link>
    </div>
  );
}

/**
 * "Due": my open assigned records that are overdue or due today, across every database (ticket #1550's `my-work/home`). Counts are the
 * server's exact ones. A tick PATCHes the exact body the API handed out and offers Undo with the other one; the server keeps no undo
 * state. A row that cannot be ticked here still shows a checkbox, disabled, with the reason (no button is hidden). Not drawn while it
 * loads or when the read fails: a card saying "nothing due" about a list that did not load would be a lie.
 */
export function DueToday({ ws }: { ws: string }) {
  const qc = useQueryClient();
  const fmt = useDateFormat();
  const tz = browserTimeZone() ?? undefined;
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const due = useQuery({
    queryKey: ['home-due', ws, tz],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/my-work/home' as never, {
        params: { path: { ws }, query: { tz, limit: DUE_FETCH } },
      } as never);
      if (error) throw error;
      return data as unknown as HomeDue;
    },
    retry: false,
  });
  const patch = useMutation({
    mutationFn: async (v: { db: string; id: string; body: { values: Record<string, string | null> } }) => {
      const { error } = await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}', {
        params: { path: { ws, db: v.db, rec: v.id } },
        body: v.body,
      } as never);
      if (error) throw error;
    },
  });
  const reserve = useBlockReserve('due', due.isPending);
  useEffect(() => reserve.settle(Boolean(due.data) || due.isPending), [reserve.settle, due.data, due.isPending]);
  if (due.isPending) return reserve.placeholder;
  if (!due.data) return null;
  const { overdue, today, later, dueNow } = dueSections(due.data, ticked);
  const flag = (id: string, on: boolean) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const tick = (item: DueItem) => {
    if (!item.tick || !item.undo) return;
    flag(item.id, true);
    patch.mutate(
      { db: item.database.id, id: item.id, body: item.tick },
      {
        onSuccess: () => {
          void qc.invalidateQueries({ queryKey: ['home-due', ws] });
          toast.success(`Done: ${item.title || 'Untitled'}`, {
            action: {
              label: 'Undo',
              onClick: () =>
                patch.mutate(
                  { db: item.database.id, id: item.id, body: item.undo! },
                  {
                    onSuccess: () => {
                      flag(item.id, false);
                      void qc.invalidateQueries({ queryKey: ['home-due', ws] });
                    },
                    onError: () => toast.error('Could not undo'),
                  },
                ),
            },
          });
        },
        onError: () => {
          flag(item.id, false);
          toast.error('Could not mark it done');
        },
      },
    );
  };
  return (
    <section ref={reserve.ref} className={BLOCK_CARD} data-testid="home-due">
      <div className="mb-1 flex items-center justify-between">
        <h2 className={BLOCK_TITLE}>Due{dueNow > 0 ? ` · ${dueNow}` : ''}</h2>
        <Link href={`/w/${ws}/me`} className={LINK}>
          My work
        </Link>
      </div>
      {dueNow === 0 ? (
        <EmptyState variant="list" title={`All clear for today.${later > 0 ? ` ${later} due later this week.` : ''}`} />
      ) : (
        <div className="flex flex-col gap-2">
          {[overdue, today].map((sec) =>
            sec.count === 0 ? null : (
              <div key={sec.bucket} data-testid={`home-due-${sec.bucket}`}>
                <h3 className={cn('m-0 mb-0.5 text-label font-semibold', sec.bucket === 'overdue' ? 'text-error' : 'text-muted')}>
                  {sec.bucket === 'overdue' ? 'Overdue' : 'Today'} · {sec.count}
                </h3>
                <div className="divide-y divide-border-default">
                  {sec.rows.map((i) => (
                    <DueRow key={i.id} item={i} ws={ws} fmt={fmt} pending={patch.isPending} onTick={() => tick(i)} />
                  ))}
                </div>
                {sec.more > 0 && (
                  <p className="m-0 mt-0.5 text-label text-muted">
                    {sec.rows.length === 0 ? `${sec.more} ${sec.bucket === 'overdue' ? 'overdue' : 'due today'}: open My work to see them` : `${sec.more} more`}
                  </p>
                )}
              </div>
            ),
          )}
        </div>
      )}
      {dueNow > 0 && later > 0 && <p className="m-0 mt-2 text-label text-muted">{later} due later this week</p>}
    </section>
  );
}

/**
 * "Recently used": the places this person opened last (ticket #1550's `recent/opened`), newest first. It is theirs alone: private from
 * everyone, admins too. A place they lost access to is simply absent. Nothing is drawn while it loads, fails, or is empty (a new person
 * has opened nothing yet, and the favourites row already carries that welcome).
 */
export function RecentlyUsed({ ws }: { ws: string }) {
  const recent = useQuery({
    queryKey: ['home-recent', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/recent/opened' as never, {
        params: { path: { ws }, query: { limit: RECENT_SHOWN } },
      } as never);
      if (error) throw error;
      return (data as unknown as { items: RecentOpened[] }).items;
    },
    retry: false,
  });
  const items = (recent.data ?? []).slice(0, RECENT_SHOWN);
  const reserve = useBlockReserve('recent', recent.isPending);
  useEffect(() => reserve.settle(items.length > 0 || recent.isPending), [reserve.settle, items.length, recent.isPending]);
  if (recent.isPending) return reserve.placeholder;
  if (items.length === 0) return null;
  return (
    <section ref={reserve.ref} className={BLOCK_CARD} data-testid="home-recent">
      <h2 className={cn(BLOCK_TITLE, 'mb-1')}>Recently used</h2>
      <div className="divide-y divide-border-default">
        {items.map((r) => {
          return (
            <Link
              key={`${r.kind}:${r.id}`}
              href={recentHref(ws, r, r.kind === 'record' ? recordSegment({ id: r.id, title: r.name, number: r.number }) : undefined)}
              className="flex items-center gap-2 py-1.5"
            >
              {r.kind === 'document' ? (
                <FileText className="h-4 w-4 shrink-0 text-muted" aria-hidden />
              ) : r.kind === 'view' ? (
                <LayoutList className="h-4 w-4 shrink-0 text-muted" aria-hidden />
              ) : (
                <DatabaseGlyph icon={r.icon} color={r.color} id={r.database?.id ?? r.id} />
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body text-ink">{r.name || 'Untitled'}</span>
                <span className="block truncate text-label text-muted">{recentMeta(r)}</span>
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
