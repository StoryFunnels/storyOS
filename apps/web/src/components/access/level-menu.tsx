'use client';

import { Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { GRANT_ROLE_ORDER } from '@/lib/access-model';
import type { GrantRole } from '@/lib/access-model';
import { levelWord } from '@/lib/teams-access-model';

/**
 * Ticket #1427 — the level picker the Teams screens share (Dara's mock, ticket #1426): the same five grant levels as the
 * Share dialog's `RoleMenu`, in the mock's words ("Can view" … "Full"), plus "No access", and optionally "Same as space"
 * for a database that follows its space. A custom Popover, never a native select (the design's ruling, ticket #924).
 */
export function LevelMenu({
  level,
  onChange,
  label,
  disabled,
  sameAsSpace,
  variant = 'field',
  onRemove,
}: {
  level: GrantRole | null;
  onChange: (level: GrantRole | null) => void;
  /** Who/what this is for, so the button has a name a screen reader can read. */
  label: string;
  disabled?: boolean;
  /** Offer "Same as space" (a database row); picking it calls this instead of `onChange`. */
  sameAsSpace?: () => void;
  /** `field`: a bordered control with a chevron (a list row). `cell`: the matrix's flat pill, tinted by the level (the mock's grid, ticket #1426). */
  variant?: 'field' | 'cell';
  /** A last, separate item that removes the row (a personal exception), instead of a link beside the control. */
  onRemove?: { label: string; run: () => void };
}) {
  const [open, setOpen] = useState(false);
  const pick = (next: GrantRole | null) => {
    setOpen(false);
    if (next !== level) onChange(next);
  };
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Level for ${label}: ${levelWord(level)}`}
          className={cn(
            variant === 'cell'
              ? cn(
                  'inline-block min-w-[74px] whitespace-nowrap rounded-[5px] border px-1.5 py-[3px] text-label disabled:opacity-60 max-md:min-h-10 max-md:min-w-[88px]',
                  open ? 'border-primary-text' : 'border-transparent',
                  level === 'editor' || level === 'contributor' ? 'bg-success/10 text-success' : level === 'creator' ? 'bg-primary-text/15 text-primary-text' : 'text-ink hover:bg-hover',
                  level === null && 'text-faint',
                )
              : cn(
                  'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] border border-border-default bg-card px-2.5 text-label text-ink hover:bg-hover disabled:opacity-60 disabled:hover:bg-card max-md:h-10',
                  level === null && 'text-faint',
                ),
          )}
        >
          {variant === 'cell' && level === null ? '—' : levelWord(level)}
          {variant === 'field' && <ChevronDown className="h-3 w-3 text-muted" aria-hidden />}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-52 p-1">
        <ul role="menu" className="flex flex-col">
          {([null, ...GRANT_ROLE_ORDER] as (GrantRole | null)[]).map((l) => (
            <li key={l ?? 'none'} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={l === level}
                onClick={() => pick(l)}
                className="flex w-full items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover max-md:py-2.5"
              >
                <Check className={cn('h-3.5 w-3.5 shrink-0', l === level ? 'text-ink' : 'opacity-0')} aria-hidden />
                {levelWord(l)}
              </button>
            </li>
          ))}
          {(sameAsSpace || onRemove) && <li role="separator" className="my-1 h-px bg-border-default" />}
          {sameAsSpace && (
            <li role="none">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  sameAsSpace();
                }}
                className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover max-md:py-2.5"
              >
                Same as space
              </button>
            </li>
          )}
          {onRemove && (
            <li role="none">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onRemove.run();
                }}
                className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-error hover:bg-hover max-md:py-2.5"
              >
                {onRemove.label}
              </button>
            </li>
          )}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
