'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { AgentCandidate } from '@storyos/schemas';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Dial } from '@/components/ui/dial';
import { canHireAgents } from '@/lib/runners/access';
import { candidateTag, fallbackColour, filterCandidates, pickOrder, PICK_FILTERS, readinessLine } from '@/lib/runners/candidates';
import type { PickFilter } from '@/lib/runners/candidates';
import { useCandidates } from '@/lib/runners/candidates-queries';
import { DIALS, dialWord } from '@/lib/runners/personality';
import { useWorkspace } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { AgentMark, RAVEN_COLOUR } from './agent-mark';

/** The card colour is the raven's palette colour (never gold), so the card and the picture it carries always agree. */
export function candidateColour(c: AgentCandidate): string {
  return (c.raven && RAVEN_COLOUR[c.raven]) || fallbackColour(c.pack?.slug ?? c.key);
}

/** A candidate with no raven drawn (most pack agents): a plain squircle with its initial, in ink. Never the gold agent badge, which means an agent is acting. */
export function CandidateMark({ c, size = 64 }: { c: AgentCandidate; size?: number }) {
  if (c.raven) return <AgentMark name={c.name} avatar={{ kind: 'builtin', key: c.raven } as never} size="lg" />;
  return (
    <span role="img" aria-label={`${c.name} (agent)`} className="inline-flex shrink-0 items-center justify-center rounded-[22%] bg-card text-[26px] font-bold text-ink" style={{ width: size, height: size }}>
      {c.name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

/**
 * Ticket #1519, the design's Pick: the agents this workspace can really hire, as cards. Choosing one goes to its own page to adjust and
 * hire; "start from blank" is today's page. Every card is a candidate the API says can be hired (its pack or template exists); one that
 * needs something first says what, on the card, instead of hiding or disabling it.
 */
export function PickPage({ ws }: { ws: string }) {
  const router = useRouter();
  const role = useWorkspace(ws).data?.role;
  const allowed = role !== undefined && canHireAgents(role);
  const q = useCandidates(ws, allowed);
  const [filter, setFilter] = useState<PickFilter>('all');
  const [picked, setPicked] = useState<string | null>(null);
  const back = (
    <Link href={`/w/${ws}/agents`} className="w-fit text-label font-semibold text-primary-text hover:underline" data-testid="hire-back">
      ← Agents
    </Link>
  );
  if (role === undefined) return <p className="p-6 text-body text-muted">Loading…</p>;
  if (!allowed) {
    return (
      <div className="mx-auto flex max-w-[780px] flex-col gap-3 p-4 sm:px-7 sm:py-8">
        {back}
        <p className="m-0 text-body text-muted" data-testid="hire-unavailable">Hiring an agent is for members. Ask an admin to hire one for you.</p>
      </div>
    );
  }
  const all = q.data?.candidates ?? [];
  const shown = pickOrder(filterCandidates(all, filter));
  const current = all.find((c) => c.key === picked) ?? null;
  return (
    <div className="mx-auto flex max-w-[1020px] flex-col gap-[18px] p-4 sm:px-7 sm:py-8" data-testid="pick-page">
      {back}
      <div>
        <h1 className="m-0 text-[20px] font-bold leading-[24px] tracking-[-0.02em] text-ink">Hire an agent</h1>
        <p className="mt-0.5 text-body leading-normal text-muted">Pick someone close to what you need. Everything about them can change before you hire.</p>
      </div>
      <div role="group" aria-label="Show" className="flex flex-wrap gap-2" data-testid="pick-filters">
        {PICK_FILTERS.map((f) => {
          const n = filterCandidates(all, f.key).length;
          return (
            <button
              key={f.key}
              type="button"
              aria-pressed={filter === f.key}
              onClick={() => setFilter(f.key)}
              className={cn('h-7 rounded-full border px-3 text-label font-semibold', filter === f.key ? 'border-ink bg-ink text-card' : 'border-border-default bg-card text-ink hover:bg-hover')}
            >
              {f.label} {n}
            </button>
          );
        })}
      </div>
      {q.isPending ? (
        <p className="m-0 text-body text-muted">Loading…</p>
      ) : q.isError ? (
        <p className="m-0 text-body text-error-text" data-testid="pick-error">The list of agents did not load. Reload the page to try again.</p>
      ) : shown.length === 0 ? (
        <div data-testid="pick-empty"><EmptyState variant="list" title="No one to show here." /></div>
      ) : (
        <ul className="m-0 grid list-none grid-cols-3 gap-4 p-0 max-[900px]:grid-cols-2 max-[640px]:grid-cols-1" data-testid="pick-grid">
          {shown.map((c) => (
            <li key={c.key} className="contents">
              <CandidateCard c={c} selected={picked === c.key} onPick={() => setPicked(c.key)} />
            </li>
          ))}
        </ul>
      )}
      <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center justify-between gap-3 border-t border-border-default bg-card px-4 py-3 sm:-mx-7 sm:px-7" data-testid="pick-bar">
        <span className="text-label text-muted">
          {all.length} to choose from · or{' '}
          <Link href={`/w/${ws}/agents/hire/blank`} className="font-semibold text-primary-text hover:underline" data-testid="pick-blank">
            start from blank
          </Link>
        </span>
        <Button type="button" size="sm" disabled={!current} onClick={() => current && router.push(`/w/${ws}/agents/hire/${current.key}`)} data-testid="pick-hire">
          {current ? `Hire ${current.name}` : 'Choose one to hire'}
        </Button>
      </div>
    </div>
  );
}

function CandidateCard({ c, selected, onPick }: { c: AgentCandidate; selected: boolean; onPick: () => void }) {
  const colour = candidateColour(c);
  const note = readinessLine(c);
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onPick}
      data-testid="pick-card"
      data-key={c.key}
      data-status={c.status}
      className={cn('flex flex-col overflow-hidden rounded-[var(--radius-card)] border bg-card text-left', selected ? 'border-ink ring-2 ring-ink' : 'border-border-default hover:border-border-strong')}
    >
      <span className="relative flex h-[72px] items-start justify-end px-3 pt-2.5 text-[10px] font-bold uppercase tracking-[0.06em] text-[var(--text-on-dark)]" style={{ background: `linear-gradient(150deg, color-mix(in srgb, var(--${colour}) 72%, #000), var(--${colour}))` }}>
        {candidateTag(c)}
        <span className="absolute -bottom-7 left-3 rounded-[22%] border-2 border-card bg-card">
          <CandidateMark c={c} />
        </span>
      </span>
      <span className="flex flex-1 flex-col gap-2.5 px-3 pb-3 pt-9">
        <span>
          <span className="block text-[17px] font-bold leading-[22px] text-ink">{c.name}</span>
          <span className="block text-label text-muted">{c.role}</span>
        </span>
        {c.sample_work && (
          <span className="rounded-[var(--radius-control)] bg-hover px-3 py-2.5 text-body leading-normal text-ink" data-testid="pick-sample">
            <span className="sr-only">{c.sample_work.label}: </span>
            {c.sample_work.text}
          </span>
        )}
        {c.personality && (
          <span className="flex flex-col gap-0.5" aria-label="How it comes across">
            {DIALS.map((d) => (
              <Dial key={d.key} low={d.low} high={d.high} label={d.label} value={c.personality?.traits[d.key]} valueText={dialWord(d, c.personality?.traits[d.key])} compact disabled onChange={() => undefined} />
            ))}
          </span>
        )}
        <span className="mt-auto border-t border-border-default pt-2 text-label text-muted">{c.works_in ?? c.summary}</span>
        {note && <span className="text-label text-muted" data-testid="pick-note">{note}</span>}
      </span>
    </button>
  );
}
