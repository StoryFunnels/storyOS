'use client';

// Ticket #1499 (Dara's "Watch an agent work"): the live block. While an agent works on a record it shows its steps as they happen and
// a Stop button (Cancel before a Runner has started); when the run ends it folds into the feed as one line that opens to the steps.
// Everything it says is the server's: the run state and `can_stop` from the wake row, the steps from the steps endpoint, what already
// changed from the stop answer. Gold means acting now or waiting for approval, and nowhere else here.
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Bot, ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { describeRun } from '@/lib/runners/status';
import { clockTime } from '@/lib/runners/words';
import { endedLine, headerClock, isLiveWake, phaseOf, stepText, stopButton, stopSentence, type StopResult } from '@/lib/runners/run-watch';
import { useRecordRuns, useRunSteps, useStoppedAnswer, useStopRun } from '@/lib/runners/watch-queries';
import type { WakeDto } from '@/lib/runners/types';
import { StatusMark } from './status-mark';

/** A clock that ticks while something is live, so "for 3 min" moves without a request. */
function useNow(live: boolean): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(t);
  }, [live]);
  return now;
}

/** The steps list: a tick for each finished step, the verb and what it touched, the time. While working, the last row is the one in progress. */
function Steps({ ws, wake, live, now }: { ws: string; wake: WakeDto; live: boolean; now: Date }) {
  const steps = useRunSteps(ws, wake.id, live);
  const held = steps.data?.held ?? [];
  if (steps.isPending) return <p role="status" className="px-3.5 py-2 text-label text-muted">Loading its steps…</p>;
  if (steps.isError) return <p role="alert" className="px-3.5 py-2 text-label text-muted">Its steps could not be loaded.</p>;
  if (held.length === 0) return <p className="px-3.5 py-2 text-label text-muted">{live ? 'Nothing has happened yet.' : 'It took no steps.'}</p>;
  return (
    <ol className="m-0 list-none p-0" data-testid="run-steps">
      {held.map((s) => {
        const t = stepText(s);
        return (
          <li key={s.seq} className="flex items-baseline gap-2 px-3.5 py-1.5 text-body text-ink">
            <span aria-hidden className="w-3 shrink-0 text-muted">✓</span>
            <span className="min-w-0 flex-1">
              {t.verb}
              {t.target && <> <b className={cn('font-semibold', !t.readable && 'font-normal text-muted')}>{t.target}</b></>}
            </span>
            <time className="shrink-0 text-label tabular-nums text-muted" dateTime={s.at}>{clockTime(s.at)}</time>
          </li>
        );
      })}
      {steps.data?.capped && <li className="px-3.5 py-1.5 text-label text-muted">It took more than {steps.data.steps_cap} steps. Only the first are shown.</li>}
      {live && phaseOf(wake) === 'working' && (
        <li className="flex items-baseline gap-2 px-3.5 py-1.5 text-body font-semibold text-ink">
          <span aria-hidden className="mt-1 h-2 w-2 shrink-0 self-center rounded-full bg-accent motion-safe:animate-pulse" />
          <span className="flex-1">Working…</span>
          <span className="text-label font-normal text-muted">now</span>
        </li>
      )}
      {/* `now` keeps the list re-rendering with the clock while live. */}
      <li hidden aria-hidden data-now={now.getTime()} />
    </ol>
  );
}

/**
 * One live run: header (who, how long, Stop or Cancel), what it is doing in words, then its steps. `title` is set on the agent page,
 * where the same block sits under the record it works on.
 */
export function RunWatchCard({ ws, wake, masked = false, title, id }: { ws: string; wake: WakeDto; masked?: boolean; title?: { text: string; href: string | null }; id?: string }) {
  const live = isLiveWake(wake);
  const now = useNow(live);
  const phase = phaseOf(wake);
  const line = describeRun(wake, { masked });
  const stop = useStopRun(ws);
  const [result, setResult] = useState<StopResult | null>(null);
  const button = stopButton(wake);
  const runId = wake.run_id;
  const gold = phase === 'working' || phase === 'approval';
  const agentName = wake.agent.name ?? 'The agent';
  const onStop = () => {
    if (!runId) return;
    stop.mutate(runId, {
      onSuccess: (r) => setResult(r),
      onError: (e) => toast.error(e.message),
    });
  };
  return (
    <section
      id={id}
      data-testid="run-watch"
      data-phase={phase}
      className={cn('rounded-[var(--radius-card)] border bg-card', gold ? 'border-[color-mix(in_srgb,var(--accent)_45%,var(--border-default))]' : 'border-border-default')}
    >
      <div className="flex items-center gap-2.5 px-3.5 py-2.5">
        <span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-[var(--radius-control)] bg-active text-ink-secondary"><Bot className="h-3.5 w-3.5" /></span>
        <div className="min-w-0 flex-1">
          {title ? (
            title.href ? <Link href={title.href} className="block truncate text-body font-semibold text-ink hover:underline">{title.text}</Link> : <b className="block truncate text-body font-semibold text-ink">{title.text}</b>
          ) : (
            <b className="block truncate text-body font-semibold text-ink">{agentName}</b>
          )}
        </div>
        <span className="shrink-0 text-label text-muted">{headerClock(wake, now)}</span>
        {button && !result && (
          <Button variant="secondary" onClick={onStop} disabled={stop.isPending || !runId} data-testid="run-stop">
            {button}
          </Button>
        )}
      </div>
      <p className="px-3.5 pb-2 text-label text-muted">
        <StatusMark tone={line.tone} className="mr-1.5 align-middle">{line.label}</StatusMark>
        {line.sub}
      </p>
      {phase === 'approval' && (
        <p className="px-3.5 pb-2 text-label text-muted">
          Anything that leaves the workspace needs a yes. <Link href={`/w/${ws}/runs`} className="font-semibold text-primary-text underline">Review</Link>
        </p>
      )}
      {result && <p role="status" data-testid="stop-result" className="mx-3.5 mb-2 rounded-[var(--radius-control)] bg-hover px-2.5 py-1.5 text-label text-ink-secondary">{stopSentence(result, title ? 'that record' : 'this record')}</p>}
      <div className="border-t border-border-default py-1">
        <Steps ws={ws} wake={wake} live={live} now={now} />
      </div>
    </section>
  );
}

/** An ended run, folded into the feed: one line (what ended it, how many steps, how long) that opens to the steps it took. */
export function RunWatchFolded({ ws, wake }: { ws: string; wake: WakeDto }) {
  const answer = useStoppedAnswer(ws, wake.run_id);
  // A run stopped a moment ago in this session opens on what the stop said; any other ended run stays folded.
  const [open, setOpen] = useState(Boolean(answer));
  const steps = useRunSteps(ws, wake.id, false);
  const base = describeRun(wake);
  // A run ended by a person is "Stopped" here (the mock's word); the Runs list keeps the API's "Canceled".
  const line = phaseOf(wake) === 'stopped' ? { ...base, label: 'Stopped' } : base;
  const count = steps.data?.held.length;
  return (
    <section data-testid="run-folded" data-phase={phaseOf(wake)} className="rounded-[var(--radius-card)] border border-border-default bg-card">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left">
        <ChevronRight aria-hidden className={cn('h-3.5 w-3.5 shrink-0 text-muted transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1">
          <b className="text-body font-semibold text-ink">{wake.agent.name ?? 'The agent'}</b>{' '}
          <StatusMark tone={line.tone} className="ml-1 align-middle">{line.label}</StatusMark>
          <span className="block text-label text-muted">{count === undefined ? line.sub : endedLine(wake, count, { stoppedBy: answer?.stopped_by?.name ?? wake.stopped_by?.name })}</span>
        </span>
      </button>
      {open && (
        <div className="border-t border-border-default py-1">
          {answer && <p role="status" data-testid="stop-result" className="mx-3.5 my-1.5 rounded-[var(--radius-control)] bg-hover px-2.5 py-1.5 text-label text-ink-secondary">{stopSentence(answer)}</p>}
          <Steps ws={ws} wake={wake} live={false} now={new Date()} />
        </div>
      )}
    </section>
  );
}

/**
 * The top of a record's Activity: its live runs as open blocks, and its recent ended ones folded. Nothing at all when no agent has worked
 * on the record (or the viewer may not read the queue), so a record without agents reads exactly as before.
 */
export function RunWatchFeed({ ws, rec, masked = false }: { ws: string; rec: string; masked?: boolean }) {
  const runs = useRecordRuns(ws, rec);
  const wakes = runs.data?.data ?? [];
  const live = wakes.filter(isLiveWake);
  const ended = wakes.filter((w) => !isLiveWake(w) && w.run_id).slice(0, 3);
  if (live.length === 0 && ended.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="run-watch-feed">
      {live.map((w, i) => <RunWatchCard key={w.id} ws={ws} wake={w} masked={masked} id={i === 0 ? 'run-watch' : undefined} />)}
      {ended.map((w) => <RunWatchFolded key={w.id} ws={ws} wake={w} />)}
    </div>
  );
}

/** The one quiet line under a record's title while an agent works on it: "Triage agent ● is working on this · 3 min · See its steps". */
export function RunWatchLine({ ws, rec, onSeeSteps, masked = false }: { ws: string; rec: string; onSeeSteps: () => void; masked?: boolean }) {
  const runs = useRecordRuns(ws, rec);
  const wake = (runs.data?.data ?? []).find(isLiveWake);
  const now = useNow(Boolean(wake));
  if (!wake) return null;
  const phase = phaseOf(wake);
  const line = describeRun(wake, { masked });
  const name = wake.agent.name ?? 'An agent';
  const clock = headerClock(wake, now).replace(/^for /, '').replace(/^waiting /, '');
  return (
    <p data-testid="run-watch-line" className="mt-2 flex flex-wrap items-center gap-x-1.5 text-body text-ink-secondary">
      <span aria-hidden className={cn('h-2 w-2 rounded-full', phase === 'working' || phase === 'approval' ? 'bg-accent' : 'bg-faint', phase === 'working' && 'motion-safe:animate-pulse')} />
      <b className="font-semibold text-ink">{name}</b>
      <span>{phase === 'working' ? `is working on this · ${clock}` : phase === 'approval' ? 'is waiting for approval' : line.label}</span>
      <span aria-hidden>·</span>
      <button type="button" onClick={onSeeSteps} className="text-primary-text underline">See its steps</button>
    </p>
  );
}
