// Time off (ticket #1583, Dara's approved design) — "Take time off": what kind, which days, what it costs, send. One page, no pop-ups.
// The picker takes two taps (first day, last day); a tap always selects the day that was tapped (ticket #1582, see take-time-off-model.ts).
'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import type { TimeOffBookingInput } from '@storyos/schemas';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { TimeOffProvider } from './time-off-provider';
import { TimeOffUnavailable, useBook, useTimeOff, useTimeOffCalendar } from './time-off-data';
import {
  type Entry,
  type Iso,
  type Leave,
  TODAY,
  YEAR,
  addMonths,
  fmtDay,
  fmtMonthYear,
  fmtSpan,
  fromBookings,
  leaveOf,
  sixWeeks,
  vacationUse,
} from './model';
import { NO_PICK, type Pick, blockedReason, costOf, pickDay, promptFor } from './take-time-off-model';

const WINDOW = { from: `${YEAR}-01-01`, to: `${YEAR + 1}-12-31` };
const FIRST_MONTH = `${YEAR}-01-01`;
const LAST_MONTH = `${YEAR + 1}-12-01`;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const HALVES = [
  { value: undefined, label: 'Whole day' },
  { value: 'am', label: 'Morning' },
  { value: 'pm', label: 'Afternoon' },
] as const;
const KIND_HELP: Partial<Record<Leave, string>> = {
  sick: "Sick days don't use your allowance.",
  unpaid: "Unpaid days don't use your allowance.",
  custom: "This kind doesn't use your allowance.",
};

const half = (n: number) => String(n).replace('.5', '½').replace(/^0½/, '½');
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function TakeTimeOffPage() {
  const { ws } = useParams<{ ws: string }>();
  const calendar = useTimeOffCalendar(ws, YEAR, WINDOW.from, WINDOW.to);
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border-default px-4">
        <h1 className="text-sm font-semibold text-ink">Time off</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {calendar.data ? (
          <TimeOffProvider ws={ws} data={calendar.data}>
            <Form ws={ws} entries={fromBookings(calendar.data.bookings)} />
          </TimeOffProvider>
        ) : calendar.error instanceof TimeOffUnavailable ? (
          <EmptyState variant="big" title={calendar.error.message} body="Time off is for the members of a workspace where an admin turned it on." />
        ) : calendar.error ? (
          <EmptyState variant="big" title="Time off did not load" body={calendar.error.message} action={{ label: 'Try again', onClick: () => void calendar.refetch() }} />
        ) : (
          <p role="status" className="p-6 text-body text-muted">Loading…</p>
        )}
      </div>
    </div>
  );
}

function Form({ ws, entries }: { ws: string; entries: Entry[] }) {
  const { me, people, counting, holidayNames, leaveTypes, approval, allowance } = useTimeOff();
  const router = useRouter();
  const book = useBook(ws);
  const editId = useSearchParams()?.get('edit') ?? null;
  const editing = editId ? entries.find((e) => e.kind === 'vacation' && e.group === editId && e.person === me) : undefined;
  const editingSwap = editId ? entries.some((e) => e.kind !== 'vacation' && e.group === editId && e.person === me) : false;

  const [leave, setLeave] = useState<Leave>(editing ? leaveOf(editing as never) : 'vacation');
  const [leaveTypeId, setLeaveTypeId] = useState<string | undefined>(editing && editing.kind === 'vacation' ? editing.leaveTypeId : undefined);
  const [pick, setPick] = useState<Pick>(editing && editing.kind === 'vacation' ? { from: editing.from, to: editing.to, end: 'done' } : NO_PICK);
  const [halfDay, setHalfDay] = useState<'am' | 'pm' | undefined>(editing && editing.kind === 'vacation' ? editing.half : undefined);
  const [note, setNote] = useState(editing && editing.kind === 'vacation' ? (editing.requestNote ?? '') : '');
  const [more, setMore] = useState(leave === 'custom');
  const [month, setMonth] = useState<Iso>(`${(pick.from ?? TODAY).slice(0, 7)}-01`);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const others = useMemo(() => entries.filter((e) => e.person !== me), [entries, me]);
  // My own other bookings: days I cannot book twice. The one being changed is free.
  const mineOther = useMemo(() => entries.filter((e) => e.person === me && e.group !== editId), [entries, me, editId]);
  const name = (id: string) => people.find((p) => p.id === id)?.name ?? 'Someone';
  const first = (id: string) => name(id).split(' ')[0]!;

  const { from, to } = pick;
  const one = Boolean(from && from === to);
  const cost = from && to ? costOf(from, to, counting, holidayNames, one && Boolean(halfDay)) : null;
  const counts = leave === 'vacation';
  const askKey = leave === 'away' ? 'vacation' : leave;
  const asks = approval.requires[askKey];
  const approver = approval.approverName?.split(' ')[0] ?? 'your approver';
  const overlaps = Boolean(from && to && mineOther.some((e) => (e.kind === 'vacation' ? rangeHit(e, from, to) : swapHit(e, from, to))));
  const blocked = blockedReason(pick, cost, overlaps);

  const me_ = people.find((p) => p.id === me);
  const use = vacationUse(entries.filter((e) => e.group !== editId), me, me_?.carriedOver ?? 0, undefined, counting, allowance);
  const left = me_?.daysLeft !== undefined && !editing ? me_.daysLeft : use.left;
  const waiting = use.requested;
  const otherWaiting = mineOther.filter((e) => e.kind === 'vacation' && e.status === 'pending' && leaveOf(e) === 'vacation').length;
  const sameYear = from?.startsWith(String(YEAR)) ?? false;
  const clash = from && to ? others.filter((e) => e.kind === 'vacation' && rangeHit(e, from, to)) : [];

  const submit = async () => {
    if (blocked || !from || !to) return;
    const input: TimeOffBookingInput = {
      kind: leave as TimeOffBookingInput['kind'],
      start: from,
      end: to,
      ...(leave === 'custom' && leaveTypeId ? { leave_type_id: leaveTypeId } : {}),
      ...(one && halfDay ? { half_day: halfDay } : {}),
      ...(asks && note.trim() ? { request_note: note.trim() } : {}),
    };
    setSending(true);
    setError(null);
    try {
      await book(input, editId ?? undefined);
      toast.success(asks ? `Sent to ${approver}: ${fmtSpan(from, to)}.` : `Added: ${fmtSpan(from, to)}.`);
      router.push(`/w/${ws}/time-off`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
      setSending(false);
    }
  };

  if (editingSwap) {
    return (
      <div className="mx-auto max-w-3xl p-4 sm:p-8">
        <Back ws={ws} />
        <EmptyState variant="big" title="A swap is changed on the calendar" body="Open it from the calendar to change the days." action={{ label: 'Back to Time off', onClick: () => router.push(`/w/${ws}/time-off`) }} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-8">
      <Back ws={ws} />
      <h2 className="mb-4 mt-2 text-xl font-semibold text-ink">{editId ? 'Change time off' : 'Take time off'}</h2>
      <div className="flex flex-col gap-4">
        <Step n={1} title="What kind">
          <div className="flex flex-wrap gap-2" role="group" aria-label="What kind">
            {(['vacation', 'sick', 'unpaid'] as const).map((k) => (
              <Button key={k} variant={leave === k ? 'primary' : 'secondary'} aria-pressed={leave === k} onClick={() => { setLeave(k); setLeaveTypeId(undefined); }}>
                {k === 'vacation' ? 'Vacation' : k === 'sick' ? 'Sick' : 'Unpaid'}
              </Button>
            ))}
            {leaveTypes.length > 0 && (more || leave === 'custom')
              ? leaveTypes.map((t) => (
                  <Button key={t.id} variant={leave === 'custom' && leaveTypeId === t.id ? 'primary' : 'secondary'} aria-pressed={leave === 'custom' && leaveTypeId === t.id} onClick={() => { setLeave('custom'); setLeaveTypeId(t.id); }}>
                    {t.name}
                  </Button>
                ))
              : leaveTypes.length > 0 && <Button variant="secondary" onClick={() => setMore(true)}>More kinds…</Button>}
          </div>
          {/* Ticket #1583, fix 2: this line has a reserved height for the longest help, so choosing Sick never moves the calendar below it. */}
          <p className="mt-2 min-h-[2.75rem] text-body text-muted sm:min-h-[1.5rem]" data-testid="kind-help">{KIND_HELP[leave] ?? ''}</p>
        </Step>

        <Step n={2} title="Which days">
          <div className="flex flex-wrap items-center gap-2">
            <EndButton label="First day" value={from} active={pick.end === 'from' || !from} onClick={() => setPick({ ...pick, end: 'from' })} />
            <span className="text-muted">to</span>
            <EndButton label="Last day" value={to} active={pick.end === 'to'} disabled={!from} onClick={() => setPick({ ...pick, end: 'to' })} />
            {from && <Button variant="ghost" onClick={() => setPick(NO_PICK)}>Clear</Button>}
          </div>
          <p role="status" className="mt-2 text-body font-medium text-primary-text">{promptFor(pick, fmtDay)}</p>
          <Calendars month={month} setMonth={setMonth} pick={pick} onPick={(d) => setPick((p) => pickDay(p, d))} mine={mineOther} holidayNames={holidayNames} weekdays={counting.weekdays} />
          {one && (
            <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Part of the day">
              {HALVES.map((h) => (
                <Button key={h.label} variant={halfDay === h.value ? 'primary' : 'secondary'} aria-pressed={halfDay === h.value} onClick={() => setHalfDay(h.value)}>{h.label}</Button>
              ))}
            </div>
          )}
        </Step>

        <Step n={3} title="What it costs">
          {cost && from && to ? (
            <div className="flex flex-col gap-1 text-body" data-testid="cost">
              {cost.none ? (
                <p role="alert" className="font-medium text-ink">{cost.why}</p>
              ) : (
                <p className="text-ink">
                  <b>{half(cost.days)} working {plural(cost.days, 'day', 'days')}</b>
                  {counts ? (sameYear ? <> · you go from {half(left)} to <b>{half(left - cost.days)}</b> days left</> : <> · from your {from.slice(0, 4)} days</>) : ' · not from your allowance'}
                </p>
              )}
              {counts && !cost.none && sameYear && asks && waiting > 0 && (
                <span className="text-muted">{half(left - cost.days - waiting)} if your {otherWaiting === 1 ? 'other request' : `${otherWaiting} other requests`} ({half(waiting)} days) {otherWaiting === 1 ? 'is' : 'are'} approved too.</span>
              )}
              {!cost.none && from < TODAY && <span className="text-muted">Some of these days are in the past: they count as taken.{leave === 'sick' ? ' Sick days are usually added afterwards.' : ''}</span>}
              {!cost.none && <span className="text-muted">{cost.holidays.length ? `${[...new Set(cost.holidays.map((h) => h.name))].join(', ')} and weekends are not counted.` : 'Weekends are not counted.'}</span>}
              {!cost.none && <span className="text-muted">
                {clash.length
                  ? `Also away then: ${clash.map((e) => (e.kind === 'vacation' ? `${first(e.person)} (${fmtSpan(e.from, e.to)}${e.status === 'pending' ? ', waiting' : ''})` : '')).filter(Boolean).join(', ')}.`
                  : 'Nobody else is away then.'}
              </span>}
            </div>
          ) : (
            <p className="text-body text-muted">Pick your days to see how many this uses.</p>
          )}
          {asks && (
            <label className="mt-3 flex flex-col gap-1 text-body font-medium text-ink">
              <span>Note for {approver} <span className="font-normal text-muted">(optional)</span></span>
              <Input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Family trip, back on Mon 1 Feb" />
            </label>
          )}
        </Step>

        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={Boolean(blocked) || sending} onClick={() => void submit()}>
            {asks ? `Send to ${approver} for approval` : editId ? 'Save changes' : 'Add time off'}
          </Button>
          <Button variant="secondary" onClick={() => router.push(`/w/${ws}/time-off`)}>Cancel</Button>
          <span className="text-body text-muted">
            {asks ? `${approver} gets an Inbox notice. It counts once approved.` : leave === 'sick' ? 'Added straight away.' : 'It counts straight away.'}
          </span>
        </div>
        {error && <p role="alert" className="text-body text-error">{error}</p>}
        {!error && blocked && from && <p className="sr-only" role="status">{blocked}</p>}
      </div>
    </div>
  );
}

function rangeHit(e: Entry, from: Iso, to: Iso) {
  return e.kind === 'vacation' && e.from <= to && e.to >= from;
}
function swapHit(e: Entry, from: Iso, to: Iso) {
  return e.kind !== 'vacation' && e.day >= from && e.day <= to;
}

function Back({ ws }: { ws: string }) {
  return (
    <Link href={`/w/${ws}/time-off`} className="inline-flex items-center gap-1 text-body font-medium text-primary-text hover:underline">
      <ChevronLeft className="h-4 w-4" /> Time off
    </Link>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="flex gap-3 rounded-lg border border-border-default bg-card p-4">
      <span aria-hidden className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-hover text-label font-semibold text-ink">{n}</span>
      <div className="min-w-0 flex-1">
        <h3 className="mb-2 text-body font-semibold text-ink">{title}</h3>
        {children}
      </div>
    </section>
  );
}

function EndButton({ label, value, active, disabled, onClick }: { label: string; value: Iso | null; active: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={active}
      onClick={onClick}
      className={cn('flex min-w-36 flex-col rounded-md border px-3 py-1.5 text-left disabled:opacity-60', active ? 'border-primary ring-1 ring-primary' : 'border-border-default')}
    >
      <small className="text-label text-muted">{label}</small>
      <span className="text-body font-semibold text-ink">{value ? fmtDay(value) : 'Pick a day'}</span>
    </button>
  );
}

function Calendars({ month, setMonth, pick, onPick, mine, holidayNames, weekdays }: { month: Iso; setMonth: (m: Iso) => void; pick: Pick; onPick: (d: Iso) => void; mine: Entry[]; holidayNames: Record<string, string>; weekdays: number[] }) {
  return (
    <div className="mt-3 flex items-start gap-2">
      <Button variant="ghost" aria-label="Earlier months" disabled={month <= FIRST_MONTH} onClick={() => setMonth(addMonths(month, -1))}><ChevronLeft className="h-4 w-4" /></Button>
      <div className="grid min-w-0 flex-1 gap-6 md:grid-cols-2">
        <Month first={month} pick={pick} onPick={onPick} mine={mine} holidayNames={holidayNames} weekdays={weekdays} />
        <div className="hidden md:block">
          <Month first={addMonths(month, 1)} pick={pick} onPick={onPick} mine={mine} holidayNames={holidayNames} weekdays={weekdays} />
        </div>
      </div>
      <Button variant="ghost" aria-label="Later months" disabled={addMonths(month, 1) >= LAST_MONTH} onClick={() => setMonth(addMonths(month, 1))}><ChevronRight className="h-4 w-4" /></Button>
    </div>
  );
}

function Month({ first, pick, onPick, mine, holidayNames, weekdays }: { first: Iso; pick: Pick; onPick: (d: Iso) => void; mine: Entry[]; holidayNames: Record<string, string>; weekdays: number[] }) {
  const weeks = useMemo(() => sixWeeks(first).filter((w, i) => i < 5 || w.some((d) => d.startsWith(first.slice(0, 7)))), [first]);
  const inMonth = (d: Iso) => d.startsWith(first.slice(0, 7));
  return (
    <div>
      <div className="mb-1 text-center text-body font-semibold text-ink" aria-live="polite">{fmtMonthYear(first)}</div>
      <div className="grid grid-cols-7 text-center text-label text-muted">{WEEKDAYS.map((d) => <span key={d}>{d}</span>)}</div>
      <div className="grid grid-cols-7 gap-y-0.5">
        {weeks.flat().map((d) => {
          if (!inMonth(d)) return <span key={d} />;
          const wk = new Date(`${d}T00:00:00Z`).getUTCDay() || 7;
          const works = weekdays.includes(wk);
          const holiday = works ? holidayNames[d] : undefined;
          const booking = mine.find((e) => (e.kind === 'vacation' ? e.from <= d && d <= e.to : e.day === d));
          const waiting = booking?.status === 'pending';
          const end = d === pick.from || d === pick.to;
          const inRange = Boolean(pick.from && pick.to && d >= pick.from && d <= pick.to);
          const tag = holiday ? 'holiday' : booking ? (waiting ? 'waiting' : 'booked') : '';
          return (
            <button
              key={d}
              type="button"
              disabled={Boolean(booking)}
              data-day={d}
              data-selected={inRange ? (end ? 'end' : 'in') : undefined}
              aria-pressed={inRange}
              aria-label={`${fmtDay(d)}${holiday ? `, ${holiday}` : ''}${booking ? (waiting ? ', waiting for approval' : ', already booked') : ''}`}
              onClick={() => onPick(d)}
              className={cn(
                'flex h-12 flex-col items-center justify-center rounded-md text-body',
                !works && !inRange && 'text-muted',
                end ? 'bg-primary font-semibold text-[var(--text-on-dark)]' : inRange ? 'bg-[color-mix(in_srgb,var(--primary)_16%,var(--bg-card))] text-ink' : 'text-ink hover:bg-hover',
                d === TODAY && !end && 'underline underline-offset-4',
                booking && (waiting ? 'border border-dashed border-warning' : 'border-b-2 border-ink'),
                booking && 'cursor-not-allowed',
              )}
            >
              <span>{Number(d.slice(8))}</span>
              {tag && <i className={cn('text-[10px] not-italic leading-none', end ? 'text-[var(--text-on-dark)]' : 'text-muted')}>{tag}</i>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
