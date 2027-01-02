// Time off (ticket #1583, Dara's approved design) — the frame every Time off page sits in: the title, ONE named "+ Take time off" button,
// and the tabs: Mine, Who's away, Requests (approvers, with a count), Setup (admins). Each tab is a page of its own, so a reload or a
// link opens the same one.
'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useParams, usePathname } from 'next/navigation';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useWorkspace } from '@/lib/queries';
import { useRequests } from '@/lib/time-off-approvals-api';
import { useTimeOffCalendar } from './time-off-data';
import { WINDOW } from './time-off-frame';
import { YEAR } from './model';
import { isApproverOf, tabsFor } from './time-off-tabs';
import { TimeOffFirstRun } from './time-off-first-run';

export function TimeOffShell({ children }: { children: ReactNode }) {
  const { ws } = useParams<{ ws: string }>();
  const pathname = usePathname() ?? '';
  const base = `/w/${ws}/time-off`;
  const workspace = useWorkspace(ws).data;
  const isAdmin = workspace?.role === 'admin';
  const approvalsOn = (workspace?.settings as Record<string, unknown> | undefined)?.['time_off_approvals'] === true;
  // While Time off is off, an admin gets the first-run setup in place of every page; everyone else gets the "off" sentence from the page itself.
  const timeOffOn = (workspace?.settings as Record<string, unknown> | undefined)?.['time_off'] === true;
  const firstRun = workspace !== undefined && isAdmin && !timeOffOn;
  const requests = useRequests(ws, timeOffOn);
  // The same read the pages make (one cache entry), so the server's own answer to "do I approve for anyone" costs nothing extra.
  const calendar = useTimeOffCalendar(ws, YEAR, WINDOW.from, WINDOW.to);
  const waiting = requests.data?.waiting_for_me.length ?? 0;
  // An approver is an admin, or anyone the server says is the named approver of someone (approves_for_anyone, ticket #1583), even with nothing waiting.
  const isApprover = isApproverOf({ isAdmin, approvesForAnyone: calendar.data?.approves_for_anyone, waiting });
  const tabs = tabsFor({ base, pathname, isAdmin, approvalsOn, isApprover, waiting });

  if (firstRun)
    return (
      <div className="flex h-full flex-col">
        <div className="shrink-0 px-4 pt-4 sm:px-8"><div className="mx-auto max-w-5xl"><h1 className="text-xl font-semibold text-ink">Time off</h1></div></div>
        <div className="min-h-0 flex-1 overflow-y-auto"><TimeOffFirstRun /></div>
      </div>
    );

  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 px-4 pt-4 sm:px-8">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
          <h1 className="text-xl font-semibold text-ink">Time off</h1>
          <Link href={`${base}/new`} className={buttonVariants({})}>+ Take time off</Link>
        </div>
        <nav aria-label="Time off" className="mx-auto mt-3 flex max-w-5xl gap-5 overflow-x-auto border-b border-border-default">
          {tabs.map((t) => (
            <Link
              key={t.key}
              href={t.href}
              aria-current={t.current ? 'page' : undefined}
              className={cn('-mb-px flex shrink-0 items-center gap-1.5 border-b-2 py-2 text-body transition-colors', t.current ? 'border-ink font-semibold text-ink' : 'border-transparent text-muted hover:text-ink')}
            >
              {t.label}
              {t.count ? <span className="rounded-full bg-primary px-1.5 text-label font-semibold text-[var(--text-on-dark)]" data-testid="waiting-count">{t.count}</span> : null}
            </Link>
          ))}
        </nav>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </div>
  );
}
