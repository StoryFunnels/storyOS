// Time off (ticket #1583, Dara's approved design) — the Mine tab: what I have left, who is away this week, what I have coming up, what I
// took, and the public holidays. Change and cancel are confirmed in place (no pop-up).
'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Avatar } from '@/components/ui/avatar';
import { useWorkspace } from '@/lib/queries';
import { useRequests } from '@/lib/time-off-approvals-api';
import { COUNTRY_NAME } from '@/lib/time-off-terms-model';
import { TimeOffGate } from './time-off-frame';
import { TODAY, YEAR, type Entry, addDays, fmtDay, fmtSpan } from './model';
import { type Span, spansOf } from './away-model';
import { type MineRow, balanceLine, fmtDays, halfText, mineRows } from './mine-model';
import { useCommit, useTimeOff } from './time-off-data';
import { Card, Group, Heading, Row, Status } from './time-off-ui';

export function TimeOffMine() {
  return <TimeOffGate>{({ ws, entries }) => <Mine ws={ws} entries={entries} />}</TimeOffGate>;
}

function Mine({ ws, entries }: { ws: string; entries: Entry[] }) {
  const { me, people, counting, allowance, terms, holidayNames, leaveTypes, approval } = useTimeOff();
  const router = useRouter();
  const workspace = useWorkspace(ws).data;
  // The switch itself is an admin's to read; a member knows approvals are on from the server's answer about their own bookings.
  const approvalsOn = (workspace?.settings as Record<string, unknown> | undefined)?.['time_off_approvals'] === true || approval.approverName !== null || approval.requires.vacation;
  const requests = useRequests(ws, true);
  const commit = useCommit(ws, me, entries);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [how, setHow] = useState(false);

  const self = people.find((p) => p.id === me);
  const { coming, taken } = useMemo(() => mineRows(entries, me, counting, TODAY, YEAR), [entries, me, counting]);
  const others = useMemo(() => spansOf(entries.filter((e) => e.person !== me)), [entries, me]);
  const nameOf = (id: string) => people.find((p) => p.id === id)?.name ?? 'Someone';
  const first = (id: string) => nameOf(id).split(' ')[0]!;
  const awayThisWeek = others.filter((s) => !s.pending && s.from <= addDays(TODAY, 4) && s.to >= TODAY);
  const waitingForMe = requests.data?.waiting_for_me ?? [];

  const requested = self?.requested ?? 0;
  const used = self?.used ?? 0;
  const booked = self?.booked ?? 0;
  const left = self?.daysLeft ?? allowance + (self?.carriedOver ?? 0) - used - booked;
  const approver = approval.approverName?.split(' ')[0] ?? null;
  const takenDays = taken.reduce((n, r) => n + (r.kind === 'vacation' ? r.days : 0), 0);
  const holidays = Object.entries(holidayNames).filter(([d]) => d.startsWith(String(YEAR))).sort(([a], [b]) => (a < b ? -1 : 1));
  const nextHoliday = holidays.find(([d]) => d >= TODAY);

  const kind = (r: Span) => (r.kind === 'swap' ? 'Swap a day' : r.kind === 'custom' ? (leaveTypes.find((t) => t.id === r.leaveTypeId)?.name ?? 'Leave') : r.kind === 'vacation' ? 'Vacation' : r.kind === 'sick' ? 'Sick' : 'Unpaid');
  const costOf = (r: MineRow) => (r.kind === 'swap' ? 'no days used' : r.kind === 'vacation' ? fmtDays(r.days) : `${fmtDays(r.days)}, not from your allowance`);
  const statusOf = (r: MineRow) =>
    r.pending ? <Status tone="wait">Waiting for {r.approver?.split(' ')[0] ?? approver ?? 'approval'}</Status> : r.to < TODAY ? <Status>Taken</Status> : <Status tone="ok">{approvalsOn ? 'Approved' : 'Booked'}</Status>;
  const change = (r: MineRow) => (r.kind === 'swap' ? `/w/${ws}/time-off/calendar` : `/w/${ws}/time-off/new?edit=${r.id}`);
  const cancel = (r: MineRow) => {
    setCancelling(null);
    commit(entries.filter((e) => e.group !== r.id), r.pending ? 'Request withdrawn' : 'Time off cancelled');
  };

  const rowOf = (r: MineRow, own: boolean) => (
    <Row
      key={r.id}
      title={fmtSpan(r.from, r.to)}
      meta={`${kind(r)}${r.half ? ` · ${r.half === 'am' ? 'Morning' : 'Afternoon'}` : ''} · ${costOf(r)}`}
      note={r.note}
      side={
        <>
          {statusOf(r)}
          {own && (
            <>
              <Link href={change(r)} className={buttonVariants({ variant: 'secondary' })}>Change</Link>
              <Button variant="secondary" onClick={() => setCancelling(r.id)}>{r.pending ? 'Withdraw' : 'Cancel'}</Button>
            </>
          )}
        </>
      }
      below={
        cancelling === r.id && (
          <div role="group" aria-label="Confirm" className="mt-3 rounded-md bg-hover p-3 text-body">
            <b className="font-semibold text-ink">{r.pending ? 'Withdraw this request?' : 'Cancel this time off?'}</b>{' '}
            {fmtSpan(r.from, r.to)}. {r.pending ? `${r.approver?.split(' ')[0] ?? approver ?? 'Your approver'} will see it was withdrawn.` : `${r.kind === 'vacation' ? `The ${fmtDays(r.days)} go back to your balance. ` : ''}Cancelling never needs approval.`}
            <div className="mt-2 flex gap-2">
              <Button variant="destructive" onClick={() => cancel(r)}>{r.pending ? 'Withdraw request' : 'Cancel time off'}</Button>
              <Button variant="secondary" onClick={() => setCancelling(null)}>Keep it</Button>
            </div>
          </div>
        )
      }
    />
  );

  return (
    <div className="mx-auto max-w-5xl px-4 pb-10 pt-4 sm:px-8">
      {waitingForMe.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-default bg-card px-4 py-3">
          <div className="flex flex-col">
            <b className="text-body font-semibold text-ink">{waitingForMe.length} {waitingForMe.length === 1 ? 'request waits' : 'requests wait'} for you</b>
            <span className="text-body text-muted">{[...new Set(waitingForMe.map((r) => r.name.split(' ')[0]))].join(', ')}</span>
          </div>
          <Link href={`/w/${ws}/time-off/requests`} className={buttonVariants({})}>Answer requests</Link>
        </div>
      )}

      <section className="rounded-lg border border-border-default bg-card p-5" aria-label="My days">
        <p className="flex items-baseline gap-2"><b className="text-4xl font-semibold text-ink" data-testid="days-left">{halfText(left)}</b><span className="text-body font-medium text-ink">days left this year</span></p>
        <p className="mt-2 text-body text-ink-secondary">{balanceLine({ allowance, carried: self?.carriedOver ?? 0, used, booked, requested, year: YEAR, approver, empty: coming.length + taken.length === 0 })}</p>
        <button type="button" className="mt-2 text-body font-semibold text-primary-text hover:underline" aria-expanded={how} onClick={() => setHow(!how)}>{how ? 'Hide how it is counted' : 'How it is counted'}</button>
        {how && (
          <>
            <dl className="mt-2 grid max-w-sm grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-body">
              {([
                [`Allowance for ${YEAR}`, `${halfText(allowance)} days`],
                [`Carried over from ${YEAR - 1}`, `${halfText(self?.carriedOver ?? 0)} days`],
                ['Taken', halfText(used)],
                ['Booked, not taken yet', halfText(booked)],
                ['Waiting for approval', halfText(requested)],
              ] as const).map(([k, v]) => <div key={k} className="contents"><dt className="text-muted">{k}</dt><dd className="text-right text-ink">{v}</dd></div>)}
              <dt className="font-semibold text-ink">Left</dt><dd className="text-right font-semibold text-ink">{halfText(left)}</dd>
            </dl>
            <p className="mt-3 text-label text-muted">
              Public holidays{terms?.country ? ` (${COUNTRY_NAME[terms.country]})` : ''} and the days you do not work are not counted. Only an admin can change these.
            </p>
          </>
        )}
      </section>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span className="text-body text-muted">Away this week</span>
        {awayThisWeek.length === 0 && <span className="text-body text-ink-secondary">Nobody</span>}
        {awayThisWeek.map((s) => (
          <span key={s.id} className="inline-flex items-center gap-2 rounded-full border border-border-default bg-card py-1 pl-1 pr-3 text-body">
            <Avatar userId={s.person} name={nameOf(s.person)} size={24} />
            <b className="font-semibold text-ink">{first(s.person)}</b>
            <span className="text-muted">{s.from === s.to ? fmtDay(s.from).slice(0, 3) : `${fmtDay(s.from).slice(0, 3)}–${fmtDay(s.to).slice(0, 3)}`} · {kind(s as MineRow).toLowerCase()}</span>
          </span>
        ))}
        <Link href={`/w/${ws}/time-off/away`} className="text-body font-semibold text-primary-text hover:underline">See who&apos;s away →</Link>
      </div>

      <Heading meta={coming.length ? coming.length : undefined}>Coming up</Heading>
      {coming.length ? (
        <Card>{coming.map((r) => rowOf(r, true))}</Card>
      ) : (
        <EmptyState
          variant="card"
          title="Nothing coming up."
          body={`Take a day, a week or half a day. ${approvalsOn && approver ? `${approver} approves it.` : 'It counts as soon as you add it.'}`}
          action={{ label: '+ Take time off', onClick: () => router.push(`/w/${ws}/time-off/new`) }}
        />
      )}

      {taken.length > 0 && (
        <Group title="Taken this year" meta={`${taken.length} · ${halfText(takenDays)} days`}>
          <div className="divide-y divide-border-default">{taken.map((r) => rowOf(r, false))}</div>
        </Group>
      )}

      <Group title="Public holidays" meta={terms?.country ? `${COUNTRY_NAME[terms.country]}${nextHoliday ? ` · next: ${nextHoliday[1]}, ${fmtDay(nextHoliday[0])}` : ''}` : undefined}>
        {holidays.length ? (
          <div className="divide-y divide-border-default">
            {holidays.map(([d, n]) => <Row key={d} title={fmtDay(d)} meta={n} side={<Status>{d < TODAY ? 'Passed' : 'Not counted'}</Status>} />)}
          </div>
        ) : (
          <EmptyState variant="list" title="No public holidays are set for you. An admin sets them." />
        )}
      </Group>
    </div>
  );
}
