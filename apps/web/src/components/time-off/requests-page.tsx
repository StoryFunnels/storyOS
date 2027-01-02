// Time off requests (ticket #1444, Dara's mocks 9 and 10): what is waiting for me to decide, and my own requests with why one was declined.
// Who may decide is the server's; this page only draws what GET …/time-off/requests returned and sends the decision.
'use client';

import { useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import type { TimeOffRequest } from '@storyos/schemas';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Textarea } from '@/components/ui/textarea';
import { formatDayLabel } from '@/lib/format';
import { useWorkspace } from '@/lib/queries';
import { useDecide, useDecidedRequests, useRequests } from '@/lib/time-off-approvals-api';
import { decidedBy, decidedDay, decidedWhen, windowWords, type DecidedRow } from '@/lib/time-off-decided';
import { useLeaveTypes } from '@/lib/time-off-terms-api';
import { swapLines } from '@/lib/time-off-decided';
import { fromBookings, fmtRange, YEAR, type Iso } from './model';
import { isApproverOf } from './time-off-tabs';
import { WINDOW } from './time-off-frame';
import { Group } from './time-off-ui';
import { TimeOffUnavailable, useTimeOffCalendar } from './time-off-data';

const KIND: Record<TimeOffRequest['kind'], string> = { vacation: 'Vacation', sick: 'Sick leave', unpaid: 'Unpaid leave', custom: 'Leave', swap: 'Day off swap' };
/** What a request is called: a custom leave by the admin's own name for it (as the calendar says it), else the kind's word. */
export const requestKindName = (r: Pick<TimeOffRequest, 'kind' | 'leave_type_id'>, types: { id: string; name: string }[]): string =>
  r.kind === 'custom' ? (types.find((t) => t.id === r.leave_type_id)?.name ?? KIND.custom) : KIND[r.kind];
const stamp = (iso: string | null) => (iso ? formatDayLabel(new Date(iso), 'monthDay') : '');
const words = (r: TimeOffRequest) => (r.kind === 'swap' ? swapLines(r.pairs ?? []) : fmtRange(r.start, r.end));
/** Weekdays a range covers, as the page can honestly say it: the requester's own working week is theirs, not ours. */
const weekdaysIn = (a: Iso, b: Iso) => {
  let n = 0;
  for (let d = new Date(`${a}T00:00:00Z`); d <= new Date(`${b}T00:00:00Z`); d = new Date(d.getTime() + 86_400_000)) if (d.getUTCDay() % 6 !== 0) n++;
  return n;
};
const size = (r: TimeOffRequest) => {
  if (r.kind === 'swap') return '';
  const n = weekdaysIn(r.start, r.end);
  return r.half_day && r.start === r.end ? 'half a day' : `${n} ${n === 1 ? 'weekday' : 'weekdays'}`;
};

export function RequestsPage() {
  const { ws } = useParams<{ ws: string }>();
  const router = useRouter();
  const requests = useRequests(ws);
  const customTypes = useLeaveTypes(ws).data?.custom ?? [];
  const kindName = (r: Pick<TimeOffRequest, 'kind' | 'leave_type_id'>) => requestKindName(r, customTypes);
  // Mid-sentence the kind's word is lower case; the admin's own name for a leave is a name and keeps its capitals.
  const kindInSentence = (r: Pick<TimeOffRequest, 'kind' | 'leave_type_id'>) => (r.kind === 'custom' ? kindName(r) : kindName(r).toLowerCase());
  const decide = useDecide(ws);
  const calendar = useTimeOffCalendar(ws, YEAR, WINDOW.from, WINDOW.to);
  const workspace = useWorkspace(ws).data;
  const approverDecided = useDecidedRequests(ws, 'approver');
  const [declining, setDeclining] = useState<TimeOffRequest | null>(null);
  const [note, setNote] = useState('');
  const [dismissed, setDismissed] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem(`time-off-dismissed:${ws}`) ?? '[]') as string[]; } catch { return []; }
  });
  const entries = useMemo(() => (calendar.data ? fromBookings(calendar.data.bookings) : []), [calendar.data]);
  const names = useMemo(() => Object.fromEntries((calendar.data?.people ?? []).map((p) => [p.user_id, p.name])), [calendar.data]);

  // A guest (or a workspace with Time off off) gets the same plain sentence the other tabs give, not "could not load".
  if (calendar.error instanceof TimeOffUnavailable) return <p role="status" className="p-6 text-body text-muted">{calendar.error.message}.</p>;
  if (requests.isPending) return <p role="status" className="p-6 text-body text-muted">Loading…</p>;
  if (requests.isError || !requests.data) return <p role="alert" className="p-6 text-body text-error">Could not load the requests. Try again in a moment.</p>;
  const { mine, waiting_for_me: waiting } = requests.data;
  // An approver is an admin, someone with a request waiting, or someone who has decided one (the server answers a member who decides nothing with an empty list).
  const isApprover = isApproverOf({ isAdmin: workspace?.role === 'admin', approvesForAnyone: calendar.data?.approves_for_anyone, waiting: waiting.length });
  const declined = mine.filter((r) => r.status === 'declined' && !dismissed.includes(r.id));

  const alsoOff = (r: TimeOffRequest) => {
    const people = new Set<string>();
    for (const e of entries) {
      if (e.person === r.user_id) continue;
      const [a, b] = e.kind === 'vacation' ? [e.from, e.to] : [e.day, e.day];
      if (e.kind !== 'work' && a <= r.end && b >= r.start) people.add(e.person);
    }
    return [...people].map((id) => names[id]).filter(Boolean);
  };
  const dismiss = (id: string) => {
    const next = [...dismissed, id];
    setDismissed(next);
    localStorage.setItem(`time-off-dismissed:${ws}`, JSON.stringify(next));
  };
  const approve = (r: TimeOffRequest) =>
    decide.mutate({ id: r.id, decision: 'approve' }, { onSuccess: () => toast.success(`Approved ${r.name.split(' ')[0]}'s ${kindInSentence(r)}`), onError: (e) => toast.error(e.message) });
  const sendDecline = () => {
    if (!declining) return;
    const r = declining;
    decide.mutate({ id: r.id, decision: 'decline', note: note.trim() || undefined }, {
      onSuccess: () => { toast.success(`Declined ${r.name.split(' ')[0]}'s request`); setDeclining(null); setNote(''); },
      onError: (e) => toast.error(e.message),
    });
  };

  const rowOf = (r: (typeof waiting)[number]) => {
    const also = alsoOff(r);
    const isDeclining = declining?.id === r.id;
    return (
      <li key={r.id} data-testid="waiting-row" className="px-3.5 py-3">
        <div className="flex flex-wrap items-start gap-3">
        <Avatar userId={r.user_id} name={r.name} size={26} />
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-body font-semibold text-ink">{r.name}</p>
          {r.kind === 'swap'
                      ? <><p className="text-label text-ink-secondary">Swap a day · {r.pairs?.length ?? 0} {r.pairs?.length === 1 ? 'swap' : 'swaps'}</p><p data-testid="swap-lines" className="whitespace-pre-line text-label text-ink-secondary">{words(r)}</p></>
                      : <p className="text-label text-ink-secondary">{words(r)} · {kindInSentence(r)}{size(r) && ` · ${size(r)}`}</p>}
          {/* Ticket #1459: what the days are drawn from. The requester's balance is visible here and nowhere else to a member approver; absent = not shown, never a 0. */}
          {r.days_left !== undefined && <p data-testid="requester-days-left" className="text-label tabular-nums text-ink-secondary">{num(r.days_left)} {r.days_left === 1 ? 'day' : 'days'} left before this request</p>}
          {r.request_note && <p data-testid="request-note" className="mt-1 text-body text-ink">“{r.request_note}”</p>}
          <p className="text-label text-muted">{also.length ? `Also off then: ${also.slice(0, 3).join(', ')}${also.length > 3 ? ` and ${also.length - 3} more` : ''}` : 'Also off then: no one'}{r.as === 'admin' && ' · you decide as an admin'}</p>
        </div>
        {!isDeclining && (
          <span className="flex shrink-0 gap-1.5">
            <Button variant="secondary" onClick={() => { setNote(''); setDeclining(r); }}>Decline</Button>
            <Button onClick={() => approve(r)} disabled={decide.isPending}>Approve</Button>
          </span>
        )}
        </div>
        {/* No pop-up: the decline, and the note they will see, open on the row. */}
        {isDeclining && (
          <div role="group" aria-label={`Decline ${r.name.split(' ')[0]}'s request`} className="mt-3 rounded-[var(--radius-card)] border border-border-default bg-surface p-3">
            <label className="text-label font-semibold text-ink">Note to {r.name.split(' ')[0]} <span className="font-normal text-muted">· they see this</span>
              <Textarea className="mt-1" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" autoFocus />
            </label>
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDeclining(null)}>Keep waiting</Button>
              <Button variant="destructive" onClick={sendDecline} disabled={decide.isPending}>Decline request</Button>
            </div>
          </div>
        )}
      </li>
    );
  };
  // An admin sees every pending request. The ones that wait for somebody else's answer are their own group; a request nobody approves is the admin's to answer.
  const mine_ = waiting.filter((r) => r.as === 'approver' || !r.approver);
  const others = waiting.filter((r) => r.as === 'admin' && r.approver);
  const approvalsOff = (workspace?.settings as Record<string, unknown> | undefined)?.['time_off_approvals'] === false;

  return (
    <div className="mx-auto max-w-5xl px-4 pb-10 pt-4 sm:px-8">
      {declined.map((r) => (
        <section key={r.id} data-testid="declined-card" className="mt-4 rounded-[var(--radius-card)] border border-error/40 bg-card">
          <div className="flex gap-3 px-3.5 py-3">
            <Avatar userId={r.decided_by?.user_id ?? r.id} name={r.decided_by?.name ?? 'Approver'} size={26} />
            <div className="min-w-0">
              <p className="text-body"><b className="font-semibold text-ink">{r.decided_by?.name ?? 'Your approver'} declined your request</b> <span className="text-muted">· {stamp(r.decided_at)}</span></p>
              <p className="text-label text-muted">{kindName(r)} · {words(r)}</p>
              {r.note && <p className="mt-1.5 text-body text-ink">“{r.note}”</p>}
            </div>
          </div>
          <div className="flex justify-end gap-2 border-t border-border-default px-3.5 py-2">
            <Button variant="secondary" onClick={() => dismiss(r.id)}>Dismiss</Button>
            <Button onClick={() => router.push(`/w/${ws}/time-off`)}>Request other dates</Button>
          </div>
        </section>
      ))}

      {approvalsOff && waiting.length === 0 && (
        <EmptyState
          variant="card"
          title="Approvals are off."
          body={`Time off counts as soon as someone adds it. ${workspace?.role === 'admin' ? 'Turn approvals on in Setup.' : 'An admin can turn approvals on.'}`}
          {...(workspace?.role === 'admin' ? { action: { label: 'Open Setup', onClick: () => router.push(`/w/${ws}/time-off/settings`) } } : {})}
        />
      )}

      {isApprover && !(approvalsOff && waiting.length === 0) && (
        <section aria-labelledby="waiting-heading">
          <h2 id="waiting-heading" className="text-body font-semibold text-ink">Waiting for you <span className="font-normal text-muted">{mine_.length > 0 && mine_.length}</span></h2>
          <p className="mb-2 text-label text-muted">Time off requests you can approve or decline.</p>
          {mine_.length === 0 ? (
            <EmptyState variant="list" title="Nothing waits for you." body="New requests you can decide show here." />
          ) : (
          <ul className="divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default bg-card">
            {mine_.map(rowOf)}
          </ul>
          )}
        </section>
      )}

      {isApprover && others.length > 0 && (
        <section aria-labelledby="others-heading" className="mt-6">
          <h2 id="others-heading" className="text-body font-semibold text-ink">Waiting for other approvers <span className="font-normal text-muted">{others.length}</span></h2>
          <p className="mb-2 text-label text-muted">You can answer these as an admin. Each shows who it is waiting for.</p>
          <ul className="divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default bg-card">{others.map(rowOf)}</ul>
        </section>
      )}

      {isApprover && (
        <Group title="Answered" meta="Requests you approved or declined, newest first">
          <div className="p-3"><DecidedList query={approverDecided} me={calendar.data?.me} kindName={kindName} empty="Nothing decided yet." /></div>
        </Group>
      )}

      {!isApprover && declined.length === 0 && (
        <EmptyState variant="list" title="You have no requests to answer." body="Requests show here when someone asks you to approve their time off." />
      )}

    </div>
  );
}

/** The Decided tab (ticket #1451): who asked, which days, the decision, who made it and when, and both notes. Pages by the server's cursor. */
function DecidedList({ query, me, kindName, empty }: { query: ReturnType<typeof useDecidedRequests>; me: string | undefined; kindName: (r: Pick<DecidedRow, 'kind' | 'leave_type_id'>) => string; empty: string }) {
  if (query.isPending) return <p role="status" className="text-body text-muted">Loading…</p>;
  if (query.isError) return <p role="alert" className="text-body text-error">Could not load the decisions. Try again in a moment.</p>;
  const rows = query.data.pages.flatMap((p) => p.data);
  const win = query.data.pages[0];
  if (rows.length === 0) return (
    <>
      <EmptyState variant="list" title={empty} />
      {win && <p className="mt-2 text-label text-muted">{windowWords(win.from, win.to)}</p>}
    </>
  );
  return (
    <>
      <ul className="divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default bg-card">
        {rows.map((r) => (
          <li key={r.id} data-testid="decided-row" className="flex items-start gap-3 px-3.5 py-3">
            <Avatar userId={r.user_id} name={r.name} size={26} />
            <div className="min-w-0 flex-1">
              <p className="text-body font-semibold text-ink">{r.name}</p>
              <p className="text-label text-ink-secondary">{decidedWhen(r)} · {kindName(r).toLowerCase()}</p>
              {r.request_note && <p className="mt-1 text-label text-muted">Asked: “{r.request_note}”</p>}
              {r.note && <p className="mt-1 text-body text-ink">“{r.note}”</p>}
              <p className="text-label text-muted">{decidedBy(r, me)} · {decidedDay(r.decided_at)}</p>
            </div>
            <span className={r.decision === 'declined' ? 'shrink-0 rounded-full bg-error/10 px-2 py-0.5 text-label font-semibold text-error' : 'shrink-0 rounded-full bg-success/10 px-2 py-0.5 text-label font-semibold text-success-text'}>{r.decision === 'declined' ? 'Declined' : 'Approved'}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-label text-muted">{win && windowWords(win.from, win.to)}</p>
      {query.hasNextPage && <Button variant="ghost" className="mt-1" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>Show more</Button>}
    </>
  );
}

const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
