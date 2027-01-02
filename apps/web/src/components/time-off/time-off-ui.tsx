// Time off (ticket #1583) — the few shapes the new pages share: a card of rows, a row, a collapsible group, a status tag, a heading.
'use client';

import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

export const Card = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div className={cn('divide-y divide-border-default overflow-hidden rounded-lg border border-border-default bg-card', className)}>{children}</div>
);

export const Heading = ({ children, meta }: { children: ReactNode; meta?: ReactNode }) => (
  <h2 className="mb-2 mt-6 flex items-baseline gap-2 text-body font-semibold text-ink">{children}{meta ? <span className="font-normal text-muted">{meta}</span> : null}</h2>
);

/** One row: what it is on the left (title, a muted line, an optional note), what to do or its status on the right. */
export function Row({ lead, title, meta, note, side, below, className }: { lead?: ReactNode; title: ReactNode; meta?: ReactNode; note?: ReactNode; side?: ReactNode; below?: ReactNode; className?: string }) {
  return (
    <div className={cn('px-4 py-3', className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          {lead}
          <div className="flex min-w-0 flex-col">
            <b className="text-body font-semibold text-ink">{title}</b>
            {meta && <span className="text-body text-muted">{meta}</span>}
            {note && <span className="text-label text-ink-secondary">{note}</span>}
          </div>
        </div>
        {side && <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">{side}</div>}
      </div>
      {below}
    </div>
  );
}

const TONE = { wait: 'text-warning-text', ok: 'text-success', no: 'text-error', plain: 'text-muted' } as const;
export const Status = ({ tone = 'plain', children }: { tone?: keyof typeof TONE; children: ReactNode }) => (
  <span className={cn('text-body font-medium', TONE[tone])}>{children}</span>
);

/** A group that opens in place. Closed by default, so a long list does not push the rest away. */
export function Group({ title, meta, children, open: initial = false }: { title: string; meta?: ReactNode; children: ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className="mt-4 rounded-lg border border-border-default bg-card">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <ChevronRight className={cn('h-4 w-4 shrink-0 text-muted transition-transform', open && 'rotate-90')} aria-hidden />
        <b className="text-body font-semibold text-ink">{title}</b>
        {meta && <span className="ml-auto text-body text-muted">{meta}</span>}
      </button>
      {open && <div className="border-t border-border-default">{children}</div>}
    </div>
  );
}
