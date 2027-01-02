// Time off (ticket #1583, Dara's approved design) — the Who's away tab: List, Month, Team. Colleagues see who, when and the kind of
// leave, and requests still waiting; balances stay private (the server never sends them to a member).
'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, usePathname, useSearchParams } from 'next/navigation';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import { Avatar } from '@/components/ui/avatar';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Segmented } from '@/components/ui/segmented';
import { copyToClipboard } from '@/components/settings/copy-box';
import { cn } from '@/lib/utils';
import { confirmRotateFeed, confirmTurnOffFeed } from '@/lib/settings-confirmations';
import { useFeed, useFeedMutation } from '@/lib/time-off-feed-api';
import { useWorkspace } from '@/lib/queries';
import { TimeOffGate } from './time-off-frame';
import { FEED_HOWTO } from './feed-dialog';
import { TeamTimeline } from './team-timeline';
import { type Entry, type Iso, TODAY, addMonths, fmtDay, fmtMonthYear, fmtSpan, isWeekend, sixWeeks } from './model';
import { type Span, awayOn, backOn, bucketsOf, spansOf } from './away-model';
import { leaveColor } from './marks';
import { useTimeOff } from './time-off-data';
import { Card, Heading, Row, Status } from './time-off-ui';

type View = 'list' | 'month' | 'team';
const VIEWS = [
  { value: 'list', label: 'List' },
  { value: 'month', label: 'Month' },
  { value: 'team', label: 'Team' },
] as const;

export function TimeOffAway() {
  return <TimeOffGate>{({ ws, entries }) => <Away ws={ws} entries={entries} />}</TimeOffGate>;
}

function Away({ ws, entries }: { ws: string; entries: Entry[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const param = useSearchParams()?.get('view');
  const view: View = param === 'month' || param === 'team' ? param : 'list';
  const setView = (v: View) => router.replace(v === 'list' ? pathname : `${pathname}?view=${v}`);
  const spans = useMemo(() => spansOf(entries), [entries]);

  return (
    <div className="mx-auto max-w-5xl px-4 pb-10 pt-4 sm:px-8">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented label="How to see who is away" size="sm" value={view} onChange={setView} options={VIEWS} />
        <span className="text-body text-muted">You see who is away, when and the kind of leave, and requests still waiting for approval. Balances stay private.</span>
      </div>
      {view === 'list' && <AwayList spans={spans} />}
      {view === 'month' && <AwayMonth spans={spans} />}
      {view === 'team' && <div className="mt-4"><TeamTimeline entries={entries} onAdd={() => router.push(`/w/${ws}/time-off/new`)} /></div>}
      <Heading>In your own calendar</Heading>
      <Card>
        <FeedRow ws={ws} />
        <WhosOutRow ws={ws} />
      </Card>
    </div>
  );
}

function useNames() {
  const { people, leaveTypes, me } = useTimeOff();
  const name = (id: string) => people.find((p) => p.id === id)?.name ?? 'Someone';
  const kind = (s: Span) => (s.kind === 'swap' ? 'Swap a day' : s.kind === 'custom' ? (leaveTypes.find((t) => t.id === s.leaveTypeId)?.name ?? 'Leave') : s.kind === 'vacation' ? 'Vacation' : s.kind === 'sick' ? 'Sick' : s.kind === 'away' ? 'Away' : 'Unpaid');
  return { me, name, first: (id: string) => name(id).split(' ')[0]!, kind };
}

function AwayList({ spans }: { spans: Span[] }) {
  const { me, name, kind } = useNames();
  const buckets = bucketsOf(spans, TODAY);
  return (
    <>
      {buckets.map((b) => (
        <section key={b.label} aria-label={b.label}>
          <Heading meta={fmtSpan(b.from, b.to)}>{b.label}</Heading>
          {b.spans.length ? (
            <Card>
              {b.spans.map((s) => (
                <Row
                  key={`${b.label}-${s.id}`}
                  lead={<Avatar userId={s.person} name={name(s.person)} size={32} />}
                  title={<>{name(s.person)}{s.person === me && <span className="font-normal text-muted"> (you)</span>}</>}
                  meta={`${kind(s)}${s.half ? ` · ${s.half === 'am' ? 'morning' : 'afternoon'}` : ''}`}
                  side={
                    <>
                      <span className="text-body text-ink">{fmtSpan(s.from, s.to)}</span>
                      {s.pending ? <Status tone="wait">Waiting for approval</Status> : <Status>back {fmtDay(backOn(s.to))}</Status>}
                    </>
                  }
                />
              ))}
            </Card>
          ) : (
            <EmptyState variant="list" title="Nobody is away." />
          )}
        </section>
      ))}
    </>
  );
}

function AwayMonth({ spans }: { spans: Span[] }) {
  const { name, first, kind } = useNames();
  const [month, setMonth] = useState<Iso>(`${TODAY.slice(0, 7)}-01`);
  const [day, setDay] = useState<Iso>(TODAY);
  const weeks = sixWeeks(month).filter((w, i) => i < 5 || w.some((d) => d.startsWith(month.slice(0, 7))));
  const on = awayOn(spans, day);
  return (
    <>
      <div className="mt-4 flex items-center justify-between">
        <Button variant="ghost" aria-label="Earlier month" onClick={() => setMonth(addMonths(month, -1))}><ChevronLeft className="h-4 w-4" /></Button>
        <h2 className="text-body font-semibold text-ink" aria-live="polite">{fmtMonthYear(month)}</h2>
        <Button variant="ghost" aria-label="Later month" onClick={() => setMonth(addMonths(month, 1))}><ChevronRight className="h-4 w-4" /></Button>
      </div>
      <div className="mt-2 grid grid-cols-7 text-center text-label text-muted">{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => <span key={d}>{d}</span>)}</div>
      <div className="grid grid-cols-7 overflow-hidden rounded-lg border border-border-default bg-border-default" style={{ gap: 1 }}>
        {weeks.flat().map((d) => {
          const inMonth = d.startsWith(month.slice(0, 7));
          const here = awayOn(spans, d);
          return (
            <button
              key={d}
              type="button"
              onClick={() => setDay(d)}
              aria-pressed={d === day}
              aria-label={`${fmtDay(d)}${here.length ? `, ${here.length} away` : ''}`}
              className={cn('flex min-h-16 flex-col items-stretch gap-0.5 bg-card p-1 text-left sm:min-h-24', !inMonth && 'opacity-40', isWeekend(d) && 'bg-hover', d === day && 'ring-2 ring-inset ring-primary')}
            >
              <span className={cn('text-body', d === TODAY ? 'font-semibold text-primary-text underline' : 'text-ink')}>{Number(d.slice(8))}</span>
              <span className="hidden flex-col gap-0.5 sm:flex">
                {here.slice(0, 3).map((s) => (
                  <span key={s.id} className="truncate rounded px-1 text-label text-ink" style={{ backgroundColor: `color-mix(in srgb, ${leaveColor(s.kind === 'swap' ? 'vacation' : s.kind)} ${s.pending ? 12 : 30}%, var(--bg-card))`, border: s.pending ? `1px dashed ${leaveColor(s.kind === 'swap' ? 'vacation' : s.kind)}` : undefined }}>
                    {first(s.person)}{s.pending ? ' · waiting' : ''}
                  </span>
                ))}
                {here.length > 3 && <span className="text-label text-muted">+{here.length - 3} more</span>}
              </span>
              {here.length > 0 && <span className="text-label text-muted sm:hidden">{here.length} away</span>}
            </button>
          );
        })}
      </div>
      <Heading meta={isWeekend(day) ? 'weekend' : undefined}>{fmtDay(day)}</Heading>
      {on.length ? (
        <Card>{on.map((s) => <Row key={s.id} lead={<Avatar userId={s.person} name={name(s.person)} size={32} />} title={name(s.person)} meta={kind(s)} side={s.pending ? <Status tone="wait">Waiting for approval</Status> : undefined} />)}</Card>
      ) : (
        <EmptyState variant="list" title="Nobody is away." />
      )}
    </>
  );
}

/** My private calendar address, inline (no pop-up): copy it, see how to add it, rotate or turn it off (each confirmed first). */
function FeedRow({ ws }: { ws: string }) {
  const confirm = useConfirm();
  const feed = useFeed(ws);
  const enable = useFeedMutation(ws, 'enable');
  const rotate = useFeedMutation(ws, 'rotate');
  const revoke = useFeedMutation(ws, 'revoke');
  const [how, setHow] = useState(false);
  const [copied, setCopied] = useState(false);
  const busy = enable.isPending || rotate.isPending || revoke.isPending;
  const url = feed.data?.url ?? null;
  const act = async (m: typeof enable, ok: string) => {
    try { return await m.mutateAsync(), toast.success(ok), true; } catch (e) { toast.error((e as Error).message); return false; }
  };
  const copy = async (u: string) => { await copyToClipboard(u, 'time_off_feed_copied'); setCopied(true); };
  return (
    <Row
      title="Calendar feed"
      meta="Everyone's approved time off in Google Calendar, Outlook or Apple Calendar. Updates by itself. The link is private to you: anyone who has it can read the calendar."
      side={
        feed.isPending ? <Status>Loading…</Status> : url ? (
          <>
            <Button variant="secondary" onClick={() => void copy(url)}>{copied ? 'Copied' : 'Copy feed link'}</Button>
            <Button variant="ghost" aria-expanded={how} onClick={() => setHow(!how)}>How to add it</Button>
            <Button variant="ghost" disabled={busy} onClick={async () => { if (await confirm(confirmRotateFeed())) { setCopied(false); await act(rotate, 'New link ready'); } }}>New link</Button>
            <Button variant="ghost" disabled={busy} onClick={async () => { if (await confirm(confirmTurnOffFeed())) await act(revoke, 'Your calendar feed is off'); }}>Turn off</Button>
          </>
        ) : (
          <Button variant="secondary" disabled={busy || feed.isError} onClick={() => void act(enable, 'Your calendar feed is on')}>Turn on</Button>
        )
      }
      below={how && url && (
        <ul className="mt-3 flex flex-col gap-2 text-body">
          {FEED_HOWTO.map((h) => <li key={h.app}><b className="font-semibold text-ink">{h.app}</b><span className="block text-label text-muted">{h.steps}</span></li>)}
        </ul>
      )}
    />
  );
}

function WhosOutRow({ ws }: { ws: string }) {
  const workspace = useWorkspace(ws).data;
  const settings = workspace?.settings as Record<string, unknown> | undefined;
  const on = settings?.['time_off_whos_out'] === true;
  const zone = typeof settings?.['time_off_timezone'] === 'string' ? (settings['time_off_timezone'] as string) : 'UTC';
  const admin = workspace?.role === 'admin';
  return (
    <Row
      title="Who's out this morning"
      meta={on ? `On working days at 08:00 (${zone}), a note in everyone's Inbox when someone is out.${admin ? '' : ' An admin sets this up.'}` : `Off. ${admin ? 'Turn it on in Setup.' : 'An admin can turn it on.'}`}
      side={admin ? <Link href={`/w/${ws}/time-off/settings`} className={buttonVariants({ variant: 'secondary' })}>Change</Link> : <Status tone={on ? 'ok' : 'plain'}>{on ? 'On' : 'Off'}</Status>}
    />
  );
}
