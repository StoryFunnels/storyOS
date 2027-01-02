// Time off (ticket #1583) — what every page of Time off needs before it can draw: one read of the calendar (the same window for all of
// them, so it is fetched once), its context, and the words for "off", "guests" and "did not load".
'use client';

import type { ReactNode } from 'react';
import { useParams } from 'next/navigation';
import type { TimeOffCalendar } from '@storyos/schemas';
import { EmptyState } from '@/components/ui/empty-state';
import { type Entry, YEAR, fromBookings } from './model';
import { TimeOffProvider } from './time-off-provider';
import { TimeOffUnavailable, useTimeOffCalendar } from './time-off-data';
import { useMemo } from 'react';

/** The days every Time off page reads bookings for: this year and next. */
export const WINDOW = { from: `${YEAR}-01-01`, to: `${YEAR + 1}-12-31` };

export function TimeOffGate({ children }: { children: (ctx: { ws: string; data: TimeOffCalendar; entries: Entry[] }) => ReactNode }) {
  const { ws } = useParams<{ ws: string }>();
  const calendar = useTimeOffCalendar(ws, YEAR, WINDOW.from, WINDOW.to);
  const data = calendar.data;
  const entries = useMemo(() => (data ? fromBookings(data.bookings) : []), [data]);
  if (data)
    return (
      <TimeOffProvider ws={ws} data={data}>
        {children({ ws, data, entries })}
      </TimeOffProvider>
    );
  if (calendar.error instanceof TimeOffUnavailable)
    return (
      <EmptyState
        variant="big"
        title={calendar.error.message}
        body={calendar.error.reason === 'off' ? 'This workspace does not have Time off. An admin turns it on in Settings → General.' : 'Time off is for the members of this workspace.'}
      />
    );
  if (calendar.error)
    return <EmptyState variant="big" title="Time off did not load" body={calendar.error.message} action={{ label: 'Try again', onClick: () => void calendar.refetch() }} />;
  return <p role="status" className="p-6 text-body text-muted">Loading…</p>;
}
