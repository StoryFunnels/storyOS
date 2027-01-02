// Time off (ticket #1404) — the page: the team calendar read from the API, once the workspace's admin turned it on.
'use client';

import { useMemo } from 'react';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { CalendarDays, Moon, Settings, Sun } from 'lucide-react';
import type { TimeOffCalendar } from '@storyos/schemas';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { EmptyState } from '@/components/ui/empty-state';
import { useTheme } from '@/lib/theme';
import { CalendarView, SHOWN_DAYS } from './calendar-view';
import { TeamTimeline } from './team-timeline';
import { SOFT_ICON } from './month-grid';
import { FeedDialog } from './feed-dialog';
import { YEAR, fromBookings } from './model';
import { TimeOffProvider } from './time-off-provider';
import { useWorkspace } from '@/lib/queries';
import { useRequests } from '@/lib/time-off-approvals-api';
import { TimeOffUnavailable, useCommit, useTimeOffCalendar } from './time-off-data';

export function TimeOffPage() {
  const { ws } = useParams<{ ws: string }>();
  const calendar = useTimeOffCalendar(ws, YEAR, SHOWN_DAYS.from, SHOWN_DAYS.to);
  // The app's own theme (the same setting as Preferences), switchable right here to look at both (Anton, 2026-12-01).
  const { resolved, setPreference } = useTheme();
  const dark = resolved === 'dark';
  // Ticket #1447: Month | Team. The choice lives in the address (?view=team), so a reload or a shared link opens the same view.
  const router = useRouter();
  const pathname = usePathname();
  const view: 'month' | 'team' = useSearchParams()?.get('view') === 'team' ? 'team' : 'month';
  const setView = (v: 'month' | 'team') => router.replace(v === 'team' ? `${pathname}?view=team` : pathname);

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border-default px-4">
        <CalendarDays className="h-4 w-4 shrink-0 text-muted" />
        <h1 className="shrink-0 text-sm font-semibold text-ink">Time off</h1>
        <div className="ml-auto flex items-center gap-1">
          {calendar.data && (
            <Segmented
              label="Calendar view"
              size="sm"
              value={view}
              onChange={setView}
              options={[
                { value: 'month', label: 'Month' },
                { value: 'team', label: 'Team' },
              ]}
              className="mr-1"
            />
          )}
          <ApprovalLinks ws={ws} />
          {calendar.data && (
            <Button onClick={() => router.push(`/w/${ws}/time-off/new`)}>+ Take time off</Button>
          )}
          <Button
            variant="ghost"
            aria-label={dark ? 'Light theme' : 'Dark theme'}
            title={dark ? 'Light theme' : 'Dark theme'}
            onClick={() => setPreference(dark ? 'light' : 'dark')}
            className={SOFT_ICON}
          >
            {dark ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {calendar.data ? (
          <Loaded ws={ws} data={calendar.data} view={view} onAdd={() => setView('month')} />
        ) : calendar.error instanceof TimeOffUnavailable ? (
          <EmptyState
            variant="big"
            title={calendar.error.message}
            body={
              calendar.error.reason === 'off'
                ? 'This workspace does not have the team calendar. An admin of this workspace turns it on in Settings → General.'
                : 'The team calendar is for the members of this workspace.'
            }
          />
        ) : calendar.error ? (
          <EmptyState
            variant="big"
            title="Time off did not load"
            body={calendar.error.message}
            action={{ label: 'Try again', onClick: () => void calendar.refetch() }}
          />
        ) : (
          <p role="status" className="p-6 text-body text-muted">
            Loading the team calendar…
          </p>
        )}
      </div>
    </div>
  );
}

/** "Requests (N)" once approvals are in play for me (something waits for me, or I have a request open); "Settings" for admins. Nothing at all with approvals off. */
function ApprovalLinks({ ws }: { ws: string }) {
  const router = useRouter();
  const workspace = useWorkspace(ws).data;
  const approvalsOn = (workspace?.settings as Record<string, unknown> | undefined)?.['time_off_approvals'] === true;
  const isAdmin = workspace?.role === 'admin';
  const requests = useRequests(ws, !isAdmin || approvalsOn);
  const waiting = requests.data?.waiting_for_me.length ?? 0;
  const open = (requests.data?.mine.length ?? 0) + waiting;
  return (
    <>
      <FeedDialog ws={ws} />
      {open > 0 && (
        <Button variant="ghost" className="gap-1.5" onClick={() => router.push(`/w/${ws}/time-off/requests`)}>
          Requests{waiting > 0 && <span data-testid="waiting-count" className="ml-1 rounded-full bg-primary px-1.5 text-label font-semibold text-[var(--text-on-dark)]">{waiting}</span>}
        </Button>
      )}
      {isAdmin && (
        <Link href={`/w/${ws}/time-off/settings`} aria-label="Time off settings" title="Time off settings" className={SOFT_ICON + ' inline-flex items-center justify-center'}>
          <Settings className="h-5 w-5" />
        </Link>
      )}
    </>
  );
}

function Loaded({ ws, data, view, onAdd }: { ws: string; data: TimeOffCalendar; view: 'month' | 'team'; onAdd: () => void }) {
  const entries = useMemo(() => fromBookings(data.bookings), [data.bookings]);
  const commit = useCommit(ws, data.me, entries);
  return (
    <TimeOffProvider ws={ws} data={data}>
      {view === 'team' ? <TeamTimeline entries={entries} onAdd={onAdd} /> : <CalendarView entries={entries} commit={commit} />}
    </TimeOffProvider>
  );
}
