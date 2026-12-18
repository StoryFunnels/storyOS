'use client';

import { useState } from 'react';
import { CalendarPlus } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogClose, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { CopyBox, copyToClipboard } from '@/components/settings/copy-box';
import { confirmRotateFeed, confirmTurnOffFeed } from '@/lib/settings-confirmations';
import { useFeed, useFeedMutation } from '@/lib/time-off-feed-api';

/** Where each calendar app takes a subscription by address. Words only; nothing here talks to those apps. */
export const FEED_HOWTO: { app: string; steps: string }[] = [
  { app: 'Google Calendar', steps: 'On a computer: Other calendars (+) → From URL → paste the address → Add calendar. Google refreshes it every few hours.' },
  { app: 'Apple Calendar', steps: 'File → New Calendar Subscription → paste the address → Subscribe. On iPhone: Settings → Calendar → Accounts → Add Subscribed Calendar.' },
  { app: 'Outlook', steps: 'Add calendar → Subscribe from web → paste the address → Import. Outlook refreshes it about once a day.' },
];

/**
 * Ticket #1462 — "Subscribe in your calendar": my private address to the team calendar (ticket #1435). Off until I turn it on. Rotate and
 * Turn off confirm first, because each ends the old address at once for every app that uses it. The address is a secret: it is shown only
 * here, in this dialog, to me.
 */
export function FeedDialog({ ws }: { ws: string }) {
  const [open, setOpen] = useState(false);
  const confirm = useConfirm();
  const feed = useFeed(ws, open);
  const enable = useFeedMutation(ws, 'enable');
  const rotate = useFeedMutation(ws, 'rotate');
  const revoke = useFeedMutation(ws, 'revoke');
  const busy = enable.isPending || rotate.isPending || revoke.isPending;
  const url = feed.data?.url ?? null;

  const act = async (m: typeof enable, ok: string) => {
    try { await m.mutateAsync(); toast.success(ok); } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" className="gap-1.5"><CalendarPlus className="h-4 w-4" aria-hidden />Subscribe</Button>
      </DialogTrigger>
      <DialogContent title="Subscribe in your calendar" className="max-w-lg">
        <p className="text-body text-ink-secondary">See the team's approved time off in Google, Apple or Outlook. The address is private to you: anyone who has it can read the calendar, so don't share it.</p>
        {feed.isPending && <p role="status" className="mt-4 text-body text-muted">Loading…</p>}
        {feed.isError && <p role="alert" className="mt-4 text-body text-error">Could not load your calendar address. Try again in a moment.</p>}
        {feed.data && !url && (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-border-default bg-hover px-3 py-2.5">
            <span className="text-body text-ink-secondary">Your address is off.</span>
            <Button size="sm" disabled={busy} onClick={() => void act(enable, 'Your calendar address is on')}>Turn on</Button>
          </div>
        )}
        {url && (
          <>
            <CopyBox value={url} label="calendar address" onCopy={() => void copyToClipboard(url, 'time_off_feed_copied')} />
            <ul className="mt-4 flex flex-col gap-2.5">
              {FEED_HOWTO.map((h) => (
                <li key={h.app} className="text-body">
                  <b className="font-semibold text-ink">{h.app}</b>
                  <span className="block text-label text-muted">{h.steps}</span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-label text-muted">Only approved time off is in it. Your calendar app decides how often it refreshes.</p>
          </>
        )}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-2">
            {url && (
              <>
                <Button variant="secondary" size="sm" disabled={busy} onClick={async () => { if (await confirm(confirmRotateFeed())) await act(rotate, 'New address ready'); }}>Rotate</Button>
                <Button variant="secondary" size="sm" disabled={busy} onClick={async () => { if (await confirm(confirmTurnOffFeed())) await act(revoke, 'Your calendar address is off'); }}>Turn off</Button>
              </>
            )}
          </div>
          <DialogClose asChild><Button size="sm">Done</Button></DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
