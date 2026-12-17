'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useMembers } from '@/components/table-view/use-table-data';
import { useDismissedHints } from '@/lib/dismissed-hints';
import { useSidebarMutations } from '@/lib/queries';
import { settingsPageHref } from '@/lib/settings-nav';
import { TIME_OFF_OFFER_HINT, showTimeOffOffer } from '@/lib/time-off-offer';

/**
 * Ticket #1423 — the one-time Time off offer to a workspace admin, as a card in the toast corner (the shape of
 * quill/install-toasts.tsx, the neutral tokens of my-work/my-work-email-offer.tsx; gold is for agents). Ievgen (2026-12-10) asked
 * for it so an admin learns the calendar exists without finding the Settings switch. Who sees it: lib/time-off-offer.ts.
 *
 * Turn on, Not now, the x and a swipe all store the dismissed hint, so it never returns on another device. A failed Turn on does
 * NOT: the card stays and the admin can try again. Not fired on the Time off page or on Settings → General, where the switch is
 * already in front of the admin; leaving one of those pages, or the sidebar unmounting, takes the card away without an answer.
 */
export function TimeOffOffer({ ws, role, timeOffOn }: { ws: string; role: string | undefined; timeOffOn: boolean }) {
  const pathname = usePathname();
  const hints = useDismissedHints(ws);
  const { updateWorkspace } = useSidebarMutations(ws);
  // Ask for the member list only while the answer could still be yes.
  const members = useMembers(ws, role === 'admin' && !timeOffOn && hints.dismissed?.includes(TIME_OFF_OFFER_HINT) === false);
  const switchInFront = pathname === `/w/${ws}/time-off` || pathname === settingsPageHref(ws, 'general');
  const show = !switchInFront && showTimeOffOffer({ role, timeOffOn, dismissed: hints.dismissed, members: members.data });

  // One card per time `show` turns true; the cleanup takes it away when `show` turns false or on unmount, so two never stack. No
  // "fired once" ref: with React's dev double-mount, the cleanup would close the first card and the ref would block the second.
  useEffect(() => {
    if (!show) return;
    let settled = false; // answered, or taken away by us: a later onDismiss must not store an answer
    const answer = () => {
      settled = true;
      hints.setDismissed(TIME_OFF_OFFER_HINT, true);
      toast.dismiss(id);
    };
    const turnOn = () =>
      updateWorkspace.mutate(
        { time_off: true },
        {
          onSuccess: () => {
            answer();
            // The Settings switch's own words (settings/general/page.tsx).
            toast.success('Time off is on: the calendar is in the sidebar');
          },
          onError: () => toast.error('Could not turn Time off on. Try again in Settings → General.'),
        },
      );
    const id = toast.custom(
      () => (
        <section
          aria-label="Time off"
          className="w-[356px] max-w-[calc(100vw-32px)] rounded-[var(--radius-card)] border border-border-default bg-card px-3.5 py-3 text-body shadow-[var(--shadow-popover)]"
        >
          <div className="flex items-center">
            <b className="font-semibold text-ink">Time off</b>
            <span className="flex-1" />
            <button type="button" onClick={answer} aria-label="Dismiss" className="-mr-1 rounded p-1 text-muted hover:bg-hover">
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
          {/* The Settings → General row's description, word for word: the offer and the switch describe one thing. */}
          <p className="mt-1 leading-[1.45] text-ink-secondary">
            A team calendar where each member marks their own vacation and days off, and sees everyone&apos;s. Guests do not see it.
          </p>
          <div className="mt-2.5 flex gap-1.5">
            <Button onClick={turnOn}>Turn on</Button>
            <Button variant="secondary" onClick={answer}>
              Not now
            </Button>
          </div>
        </section>
      ),
      {
        duration: Infinity,
        // A swipe closes it without our buttons; toast.dismiss(id) from answer() or the cleanup lands here too, already settled.
        onDismiss: () => {
          if (settled) return;
          settled = true;
          hints.setDismissed(TIME_OFF_OFFER_HINT, true);
        },
      },
    );
    return () => {
      settled = true;
      toast.dismiss(id);
    };
    // `hints.setDismissed` and `updateWorkspace.mutate` are stable per workspace; `ws` is here so a card never answers for another one.
  }, [show, ws]);

  return null;
}
