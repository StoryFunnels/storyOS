// Time off requests (ticket #1444, Dara's mocks 9 and 10): what is waiting for me to decide, and my own requests with why one was declined.
// Who may decide is the server's; this page only draws what GET …/time-off/requests returned and sends the decision.
'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import type { TimeOffRequest } from '@storyos/schemas';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Segmented } from '@/components/ui/segmented';
import { Textarea } from '@/components/ui/textarea';
import { formatDayLabel } from '@/lib/format';
import { useWorkspace } from '@/lib/queries';
import { useDecide, useDecidedRequests, useRequests } from '@/lib/time-off-approvals-api';
import { decidedBy, decidedDay, decidedWhen, windowWords, type DecidedRow } from '@/lib/time-off-decided';
import { useLeaveTypes, usePersonBalance, usePersonTerms } from '@/lib/time-off-terms-api';
import { fromBookings, fmtDay, fmtRange, YEAR, type Iso } from './model';
import { SHOWN_DAYS } from './calendar-view';
import { useTimeOffCalendar } from './time-off-data';

const KIND: Record<TimeOffRequest['kind'], string> = { vacation: 'Vacation', sick: 'Sick leave', unpaid: 'Unpaid leave', custom: 'Leave', swap: 'Day off swap' };
/** What a request is called: a custom leave by the admin's own name for it (as the calendar says it), else the kind's word. */
export const requestKindName = (r: Pick<TimeOffRequest, 'kind' | 'leave_type_id'>, types: { id: string; name: string }[]): string =>
  r.kind === 'custom' ? (types.find((t) => t.id === r.leave_type_id)?.name ?? KIND.custom) : KIND[r.kind];
const stamp = (iso: string | null) => (iso ? formatDayLabel(new Date(iso), 'monthDay') : '');
const words = (r: TimeOffRequest) => (r.kind === 'swap' ? `${r.pairs?.length ?? 0} ${r.pairs?.length === 1 ? 'day' : 'days'} off` : fmtRange(r.start, r.end));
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
  const calendar = useTimeOffCalendar(ws, YEAR, SHOWN_DAYS.from, SHOWN_DAYS.to);
  const workspace = useWorkspace(ws).data;
  const [tab, setTab] = useState<'waiting' | 'decided'>('waiting');
  const approverDecided = useDecidedRequests(ws, 'approver');
  const approvedMine = useDecidedRequests(ws, 'mine', 'approved');
  const [declining, setDeclining] = useState<TimeOffRequest | null>(null);
  const [note, setNote] = useState('');
  const [dismissed, setDismissed] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem(`time-off-dismissed:${ws}`) ?? '[]') as string[]; } catch { return []; }
  });
  const entries = useMemo(() => (calendar.data ? fromBookings(calendar.data.bookings) : []), [calendar.data]);
  const names = useMemo(() => Object.fromEntries((calendar.data?.people ?? []).map((p) => [p.user_id, p.name])), [calendar.data]);

  if (requests.isPending) return <p role="status" className="p-6 text-body text-muted">Loading…</p>;
  if (requests.isError || !requests.data) return <p role="alert" className="p-6 text-body text-error">Could not load the requests. Try again in a moment.</p>;
  const { mine, waiting_for_me: waiting } = requests.data;
  // An approver is an admin, someone with a request waiting, or someone who has decided one (the server answers a member who decides nothing with an empty list).
  const isApprover = workspace?.role === 'admin' || waiting.length > 0 || (approverDecided.data?.pages[0]?.data.length ?? 0) > 0;
  const approved = (approvedMine.data?.pages ?? []).flatMap((p) => p.data);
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

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-8">
      <p className="mb-2 text-label text-muted"><Link href={`/w/${ws}/time-off`} className="hover:underline">Time off</Link> ›</p>
      <h1 className="text-lg font-bold text-ink">Requests</h1>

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

      {isApprover && (
        <section aria-labelledby="waiting-heading" className="mt-6">
          <div className="mb-2 flex items-start justify-between gap-3">
            <div>
              <h2 id="waiting-heading" className="text-body font-semibold text-ink">{tab === 'waiting' ? 'Waiting for you' : 'Decided'}</h2>
              <p className="text-label text-muted">{tab === 'waiting' ? 'Time off requests you can approve or decline.' : 'Requests you approved or declined, newest first.'}</p>
            </div>
            <Segmented
              label="Requests"
              value={tab}
              onChange={setTab}
              options={[{ value: 'waiting', label: waiting.length > 0 ? `Waiting · ${waiting.length}` : 'Waiting' }, { value: 'decided', label: 'Decided' }]}
            />
          </div>
          {tab === 'decided' ? (
            <DecidedList query={approverDecided} me={calendar.data?.me} kindName={kindName} empty="Nothing decided yet." />
          ) : waiting.length === 0 ? (
            <EmptyState variant="list" title="Nothing is waiting for you." body="New requests you can decide show here." />
          ) : (
          <ul className="divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default bg-card">
            {waiting.map((r) => {
              const also = alsoOff(r);
              return (
                <li key={r.id} data-testid="waiting-row" className="flex items-start gap-3 px-3.5 py-3">
                  <Avatar userId={r.user_id} name={r.name} size={26} />
                  <div className="min-w-0 flex-1">
                    <p className="text-body font-semibold text-ink">{r.name}</p>
                    <p className="text-label text-ink-secondary">{words(r)} · {kindInSentence(r)}{size(r) && ` · ${size(r)}`}</p>
                    {/* Ticket #1459: what the days are drawn from. The requester's balance is visible here and nowhere else to a member approver; absent = not shown, never a 0. */}
                    {r.days_left !== undefined && <p data-testid="requester-days-left" className="text-label tabular-nums text-ink-secondary">{num(r.days_left)} {r.days_left === 1 ? 'day' : 'days'} left before this request</p>}
                    {r.request_note && <p data-testid="request-note" className="mt-1 text-body text-ink">“{r.request_note}”</p>}
                    <p className="text-label text-muted">{also.length ? `Also off then: ${also.slice(0, 3).join(', ')}${also.length > 3 ? ` and ${also.length - 3} more` : ''}` : 'Also off then: no one'}{r.as === 'admin' && ' · you decide as an admin'}</p>
                  </div>
                  <span className="flex shrink-0 gap-1.5">
                    <Button variant="secondary" onClick={() => { setNote(''); setDeclining(r); }}>Decline</Button>
                    <Button onClick={() => approve(r)} disabled={decide.isPending}>Approve</Button>
                  </span>
                </li>
              );
            })}
          </ul>
          )}
        </section>
      )}

      {calendar.data && <MyBalance ws={ws} me={calendar.data.me} />}

      <section aria-labelledby="mine-heading" className="mt-6">
        <h2 id="mine-heading" className="mb-2 text-body font-semibold text-ink">My requests</h2>
        {mine.length === 0 && approved.length === 0 ? (
          <p className="text-body text-muted">Time off you add shows here while it waits for approval, and again if it is declined.</p>
        ) : (
          <ul className="divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default bg-card">
            {mine.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-body text-ink">
                <span>{kindName(r)} · {words(r)}</span>
                <span className="flex items-center gap-2 text-label">
                  {r.status === 'pending' && r.approver && <span className="text-muted">waiting for {r.approver.name}</span>}
                  <span className={r.status === 'declined' ? 'rounded-full bg-error/10 px-2 py-0.5 font-semibold text-error' : 'rounded-full bg-hover px-2 py-0.5 font-semibold text-ink-secondary'}>{r.status === 'declined' ? 'Declined' : 'Pending'}</span>
                </span>
              </li>
            ))}
            {approved.map((r) => (
              <li key={r.id} data-testid="approved-row" className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-body text-ink">
                <span>{kindName(r)} · {decidedWhen(r)}{r.auto && <span className="text-muted"> · approved automatically</span>}</span>
                <span className="rounded-full bg-success/10 px-2 py-0.5 text-label font-semibold text-success-text">Approved</span>
              </li>
            ))}
          </ul>
        )}
        {approvedMine.hasNextPage && <Button variant="ghost" className="mt-2" onClick={() => void approvedMine.fetchNextPage()} disabled={approvedMine.isFetchingNextPage}>Show more approved</Button>}
      </section>

      <Dialog open={declining !== null} onOpenChange={(o) => !o && setDeclining(null)}>
        <DialogContent title={declining ? `Decline ${declining.name.split(' ')[0]}'s request?` : 'Decline'}>
          {declining && <p className="-mt-2 mb-3 text-label text-muted">{kindName(declining)} · {declining.kind === 'swap' ? words(declining) : declining.start === declining.end ? fmtDay(declining.start) : fmtRange(declining.start, declining.end)}</p>}
          <label className="text-label font-semibold text-ink">Note to {declining?.name.split(' ')[0]} <span className="font-normal text-muted">· they see this</span>
            <Textarea className="mt-1" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
          </label>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDeclining(null)}>Cancel</Button>
            <Button variant="destructive" onClick={sendDecline} disabled={decide.isPending}>Decline</Button>
          </div>
        </DialogContent>
      </Dialog>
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
const plain = (n: number) => (n === 0 ? '0' : `${n > 0 ? '+' : '−'}${num(Math.abs(n))}`);

/** My year in the server's numbers (Dara's mock 10): allowance, carried over, extra days, used (before today), booked (from today), requested, left. Same meaning as the Time off tab (ticket #1457). */
function MyBalance({ ws, me }: { ws: string; me: string }) {
  const terms = usePersonTerms(ws, me, YEAR);
  const balance = usePersonBalance(ws, me, YEAR);
  if (!terms.data || !balance.data) return null;
  const allowance = terms.data.terms.allowance_days;
  const extra = terms.data.extra_days.filter((e) => e.year === YEAR).reduce((n, e) => n + e.days, 0);
  // My own entry always carries its balance (a teammate's does not, ticket #1455); usePersonBalance reads mine.
  const carried = balance.data.carried_over ?? 0;
  const left = balance.data.days_left ?? 0;
  // The server splits the year's vacation at today; if a response lacks the split, the old "used" is everything taken or booked.
  const split = balance.data.used !== undefined && balance.data.booked !== undefined ? { used: balance.data.used, booked: balance.data.booked } : null;
  const taken = allowance + carried + extra - left;
  const cell = (label: string, value: string, good = false) => (
    <div className="border-r border-border-default px-3.5 py-2.5 last:border-r-0">
      <dt className="text-label text-muted">{label}</dt>
      <dd className={`mt-1 text-[22px] font-bold tabular-nums ${good ? 'text-success-text' : 'text-ink'}`}>{value}</dd>
    </div>
  );
  return (
    <section aria-label={`${YEAR} balance`} className="mt-6 rounded-[var(--radius-card)] border border-border-default bg-card">
      <h2 className="flex items-center justify-between border-b border-border-default px-3.5 py-2.5 text-body font-semibold text-ink">
        {YEAR} balance<span className="text-label font-normal text-muted">Holidays are not counted</span>
      </h2>
      <dl className={split ? 'grid grid-cols-3 sm:grid-cols-7' : 'grid grid-cols-3 sm:grid-cols-6'}>
        {cell('Allowance', num(allowance))}
        {cell('Carried over', plain(carried))}
        {cell('Extra days', plain(extra))}
        {split ? cell('Used', num(split.used)) : cell('Taken & booked', num(taken))}
        {split && cell('Booked', num(split.booked))}
        {cell('Requested', num(balance.data.requested ?? 0))}
        {cell('Left', num(left), true)}
      </dl>
    </section>
  );
}
