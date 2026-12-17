// Time off (ticket #1404) — the bars a mark is drawn with, and their colours.
import type { CSSProperties, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import type { Kind, Leave, Person, PersonId } from './model';

/** One colour per kind on my own calendar; the label is written on the mark itself, so there is no legend. */
const TONE: Record<Kind, string> = {
  vacation: 'var(--c2)',
  swap: 'var(--c5)',
};
/** Teammates' colours, in turn: none of them the colour of my own vacation (c2) or swap (c5). */
const TEAM = ['var(--c7)', 'var(--c6)', 'var(--c3)', 'var(--c4)', 'var(--c8)', 'var(--c1)'];

export const toneColor = (kind: Kind) => TONE[kind];
/** Sick, unpaid and named leave each their own tone on my calendar (never my vacation's c2 or swap's c5). */
const LEAVE_TONE: Record<Leave, string> = { vacation: 'var(--c2)', sick: 'var(--c4)', unpaid: 'var(--c8)', custom: 'var(--c6)', away: 'var(--c8)' };
export const leaveColor = (leave: Leave) => LEAVE_TONE[leave];
/** A teammate's colour: by their place among the others on the calendar (names sorted), so it stays put between visits. */
export function personColor(people: Person[], me: PersonId, person: PersonId): string {
  const i = people.filter((p) => p.id !== me).findIndex((p) => p.id === person);
  return TEAM[Math.max(0, i) % TEAM.length]!;
}
/** A full-strength fill — the colour itself, not darkened. The label on it takes the card colour (white in the light theme,
 * near-black in the dark, where the tones are lighter), so it stays readable in both. */
const solid = (color: string): CSSProperties => ({ backgroundColor: color });

/** A capsule. `outline` draws the day worked instead: same colour, soft. */
/** `end` sits at the right end of the bar and never truncates (a swap's letter). `soft` = a teammate: pale fill, ink text. */
export function Bar({
  color,
  outline,
  soft,
  className,
  style,
  children,
  title,
  end,
  pending,
}: {
  color: string;
  outline?: boolean;
  soft?: boolean;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  title?: string;
  end?: ReactNode;
  /** Asked for, not approved yet (ticket #1436): hatched in its colour, outlined, ink text. The same tell on every surface. */
  pending?: boolean;
}) {
  return (
    <span
      title={title}
      className={cn(
        'flex h-6 min-w-0 items-center overflow-hidden rounded-full px-2.5 text-label font-semibold transition-[opacity,box-shadow] duration-150 ease-out',
        outline || soft || pending ? 'text-ink' : 'text-[var(--bg-card)]',
        pending && 'border border-dashed',
        className,
      )}
      data-pending={pending ? '' : undefined}
      style={{
        // A day worked: the same colour, soft — the pair's letter says which day off it pays for.
        ...(outline
          ? { backgroundColor: `color-mix(in srgb, ${color} 18%, var(--bg-card))` }
          : soft
            ? { backgroundColor: `color-mix(in srgb, ${color} 24%, var(--bg-card))` }
            : solid(color)),
        ...(pending
          ? {
              borderColor: color,
              backgroundColor: `color-mix(in srgb, ${color} 14%, var(--bg-card))`,
              backgroundImage: `repeating-linear-gradient(135deg, color-mix(in srgb, ${color} 38%, transparent) 0 3px, transparent 3px 7px)`,
            }
          : null),
        ...style,
      }}
    >
      <span className="truncate">{children}</span>
      {end && <span className="ml-auto pl-1 max-lg:mx-auto max-lg:pl-0">{end}</span>}
    </span>
  );
}
