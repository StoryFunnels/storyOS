'use client';

import { cn } from '@/lib/utils';

/**
 * Ticket #1519 - a personality dial: two words, a track, one knob (the design's `.hx-sl`). It snaps to five stops, is a real
 * `<input type="range">` laid over the drawn track (so arrow keys, Home/End and a screen reader work as they do for any slider), and
 * has an UNSET state: no knob, "Not set", until it is touched, because an unset dial is absent in the API and is not a 50.
 */
export const DIAL_STOP_VALUES = [0, 25, 50, 75, 100] as const;

export function Dial({
  low,
  high,
  label,
  value,
  onChange,
  disabled,
  valueText,
  compact,
}: {
  low: string;
  high: string;
  label: string;
  /** 0 to 100, or undefined when never set. */
  value: number | undefined;
  onChange: (v: number) => void;
  disabled?: boolean;
  valueText: string;
  /** Narrower word columns, for a dial inside a card (the Pick cards) where the track would otherwise be a few pixels. */
  compact?: boolean;
}) {
  const set = value !== undefined;
  return (
    <div className={cn('grid items-center gap-2.5 text-label text-ink', compact ? 'grid-cols-[56px_1fr_64px]' : 'grid-cols-[84px_1fr_84px] max-[760px]:grid-cols-[64px_1fr_64px]')} data-testid={`dial-${label.toLowerCase()}`}>
      <span>{low}</span>
      <span className={cn('relative block h-6', disabled ? 'opacity-70' : '')}>
        <span aria-hidden className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-gradient-to-r from-hover to-active" />
        {DIAL_STOP_VALUES.map((s) => (
          <span key={s} aria-hidden className="absolute top-1/2 h-2 w-px -translate-y-1/2 bg-border-strong" style={{ left: `${s}%` }} />
        ))}
        {set && (
          <span
            aria-hidden
            className="absolute top-1/2 h-[18px] w-[18px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink bg-card shadow-sm"
            style={{ left: `${value}%` }}
          />
        )}
        <input
          type="range"
          min={0}
          max={100}
          step={25}
          value={value ?? 50}
          disabled={disabled}
          aria-label={label}
          aria-valuetext={valueText}
          onChange={(e) => onChange(Number(e.target.value))}
          // Unset: the first press on the track sets it where it was pressed (a range's change fires only when the value moves).
          onPointerUp={(e) => {
            if (!set) onChange(Number((e.target as HTMLInputElement).value));
          }}
          className={cn('absolute inset-0 h-full w-full cursor-pointer opacity-0', disabled && 'cursor-default')}
        />
      </span>
      <span className="text-right">{high}</span>
    </div>
  );
}
