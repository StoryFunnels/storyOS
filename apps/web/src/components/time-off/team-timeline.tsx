// Time off (ticket #1447) — the team timeline: a row per person, a column per day. A SECOND view next to the month calendar (Dara's
// approved mock 4), read-only: marking days, Undo and the balance all stay in the month view.
'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { leaveColor, toneColor } from './marks';
import { SOFT_BTN, SOFT_ICON, THIS_MONTH, leaveLabel } from './month-grid';
import { TODAY, fmtMonthYear, fmtRange, isWeekend, type Entry, type Iso, type Person } from './model';
import { barsFor, fmtLeft, holidaysIn, legendFor, monthDays, shiftMonth, showLeftColumn, type TimelineBar } from './team-timeline-model';
import { useTimeOff } from './time-off-data';

/** The person's column keeps its place while the days scroll sideways. */
// Dara's mock 4: a 150px person column, 24px days, a 78px Left column, 38px rows.
const NAME_W = 'clamp(118px,30vw,176px)';
const DAY_W = 'minmax(24px,1fr)';
const LEFT_W = '78px';
/** The weekend shade, as in the month calendar: ink at low strength so it reads in both themes. */
const WEEKEND = 'color-mix(in srgb, var(--bg-hover) 60%, transparent)';
/** A public holiday of that person, not counted: the same hatching the month calendar draws. */
const HOLIDAY = 'repeating-linear-gradient(135deg, color-mix(in srgb, var(--c7) 22%, transparent) 0 4px, transparent 4px 8px)';

const colorOf = (look: TimelineBar['look']) => (look === 'swap-off' || look === 'swap-work' ? toneColor('swap') : leaveColor(look));

/** Mock 4: a bar is the kind's colour at about 65%, 21px tall with a 4px corner. Waiting for approval = hatched and dashed (the tell used everywhere); a swap's day worked is outlined. */
function barStyle(color: string, b: TimelineBar): CSSProperties {
  if (b.pending)
    return {
      border: `1px dashed ${color}`,
      backgroundColor: `color-mix(in srgb, ${color} 14%, var(--bg-card))`,
      backgroundImage: `repeating-linear-gradient(135deg, color-mix(in srgb, ${color} 38%, transparent) 0 3px, transparent 3px 7px)`,
    };
  if (b.look === 'swap-work') return { border: `1px dashed ${color}`, backgroundColor: `color-mix(in srgb, ${color} 14%, var(--bg-card))` };
  return { backgroundColor: `color-mix(in srgb, ${color} 65%, transparent)` };
}

export function TeamTimeline({ entries, onAdd }: { entries: Entry[]; onAdd: () => void }) {
  const { people, leaveTypes, me } = useTimeOff();
  const [first, setFirst] = useState<Iso>(THIS_MONTH);
  const days = monthDays(first);
  // Open on today: a month is wider than a phone, and the day people look for is today. Only for the month that holds it; every other month opens at day 1.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Scroll the table's own box, never the page: scrollIntoView would also slide the app shell sideways.
    const box = scroller.current;
    if (!box) return;
    // A new month starts at its first day: the box keeps its scroll position across months, so without this January would open on days 15-31
    // and a vacation on 1-5 January would be off-screen with nothing saying so. Only the month that holds today is then centred on it.
    box.scrollLeft = 0;
    if (first !== THIS_MONTH) return;
    const cell = box.querySelector<HTMLElement>('[data-today]');
    if (!cell) return;
    const at = cell.getBoundingClientRect().left - box.getBoundingClientRect().left + box.scrollLeft;
    box.scrollLeft = at - box.clientWidth / 2 + cell.offsetWidth / 2;
  }, [first]);
  const left = showLeftColumn(people);
  const cols = `${NAME_W} repeat(${days.length}, ${DAY_W})${left ? ` ${LEFT_W}` : ''}`;
  const rows = people.map((p) => ({ person: p, bars: barsFor(entries, p.id, days) }));
  const legend = legendFor(rows.flatMap((r) => r.bars));
  // Me first: the row people look for. The rest keep the API's order.
  const ordered = [...rows].sort((a, b) => Number(b.person.id === me) - Number(a.person.id === me));

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-6 max-lg:h-auto max-lg:p-3" data-testid="team-timeline">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <h2 aria-live="polite" className="min-w-[200px] text-[24px] font-bold leading-[29px] tracking-[-0.02em] text-ink max-lg:min-w-0 max-lg:text-[19px]">
          {fmtMonthYear(first)}
        </h2>
        <Button variant="secondary" aria-label="Previous month" onClick={() => setFirst(shiftMonth(first, -1))} className={SOFT_ICON}>
          <ChevronLeft className="h-5 w-5" />
        </Button>
        <Button variant="secondary" aria-label="Next month" onClick={() => setFirst(shiftMonth(first, 1))} className={SOFT_ICON}>
          <ChevronRight className="h-5 w-5" />
        </Button>
        <Button variant="secondary" onClick={() => setFirst(THIS_MONTH)} disabled={first === THIS_MONTH} className={cn(SOFT_BTN, 'px-4')}>
          Today
        </Button>
        <Button variant="primary" onClick={onAdd} className={cn(SOFT_BTN, 'ml-auto gap-1.5 px-4')}>
          <Plus className="h-4 w-4" /> Add time off
        </Button>
      </div>

      <div ref={scroller} className="min-h-0 overflow-auto rounded-2xl border border-border-default bg-card" data-testid="team-timeline-scroll">
        <div role="table" aria-label={`Time off, ${fmtMonthYear(first)}`} className="min-w-max">
          <div role="row" className="sticky top-0 z-20 grid border-b border-border-default bg-card text-label text-muted" style={{ gridTemplateColumns: cols }}>
            <div role="columnheader" className="sticky left-0 z-20 border-r border-border-default bg-card px-3 py-2">
              Person
            </div>
            {days.map((d) => (
              <div
                key={d}
                role="columnheader"
                aria-label={fmtRange(d, d)}
                data-today={d === TODAY ? '' : undefined}
                className={cn('py-2 text-center tabular-nums', d === TODAY && 'font-bold text-ink')}
                style={isWeekend(d) ? { backgroundColor: WEEKEND } : undefined}
              >
                {Number(d.slice(8))}
              </div>
            ))}
            {left && (
              <div role="columnheader" className="border-l border-border-default bg-card px-3 py-2 text-right lg:sticky lg:right-0 lg:z-20">
                Left
              </div>
            )}
          </div>

          {ordered.map(({ person, bars }) => (
            <PersonRow key={person.id} person={person} bars={bars} days={days} cols={cols} left={left} custom={leaveTypes} />
          ))}
        </div>
      </div>

      <Legend {...legend} />
    </div>
  );
}

function PersonRow({
  person,
  bars,
  days,
  cols,
  left,
  custom,
}: {
  person: Person;
  bars: TimelineBar[];
  days: Iso[];
  cols: string;
  left: boolean;
  custom: { id: string; name: string }[];
}) {
  const holidays = holidaysIn(person, days);
  return (
    <div role="row" data-testid={`team-row-${person.id}`} className="grid min-h-[38px] border-b border-border-default last:border-b-0" style={{ gridTemplateColumns: cols }}>
      <div role="rowheader" className="sticky left-0 z-10 flex min-w-0 items-center gap-2 border-r border-border-default bg-card px-3 py-1.5">
        <Avatar userId={person.id} name={person.name} size={24} />
        <span className="truncate text-body font-semibold text-ink">{person.name}</span>
      </div>
      {days.map((d, i) => {
        const holiday = holidays.get(i + 1);
        return (
          <div
            key={d}
            role="cell"
            title={holiday}
            data-holiday={holiday ? '' : undefined}
            className={cn('relative border-l border-border-default first:border-l-0', d === TODAY && 'shadow-[inset_2px_0_0_0_var(--text-primary)]')}
            style={{
              gridColumn: i + 2,
              gridRow: 1,
              ...(holiday ? { backgroundImage: HOLIDAY } : isWeekend(d) ? { backgroundColor: WEEKEND } : null),
            }}
          />
        );
      })}
      {bars.map((b) => {
        const label =
          b.entry.kind === 'vacation' ? leaveLabel(b.entry, custom) : b.look === 'swap-off' ? 'Day off' : 'Day worked';
        const when = fmtRange(b.start, b.end);
        return (
          <div
            key={b.key}
            role="cell"
            className="pointer-events-none z-[1] flex items-center px-0.5"
            style={{
              gridColumn: `${b.from + 1} / ${b.to + 2}`,
              gridRow: 1,
              ...(b.half ? { width: '50%', justifySelf: b.half === 'am' ? 'start' : 'end' } : null),
            }}
          >
            <span
              title={`${person.name} · ${label} · ${when}${b.pending ? ' · waiting for approval' : ''}`}
              data-pending={b.pending ? '' : undefined}
              className="pointer-events-auto block h-[21px] w-full rounded-[4px]"
              style={barStyle(colorOf(b.look), b)}
            >
              <span className="sr-only">{`${person.name}: ${label}, ${when}${b.pending ? ', waiting for approval' : ''}`}</span>
            </span>
          </div>
        );
      })}
      {left && (
        <div role="cell" className="flex items-center justify-end border-l border-border-default bg-card px-3 text-body tabular-nums text-ink lg:sticky lg:right-0 lg:z-10" style={{ gridColumn: days.length + 2, gridRow: 1 }}>
          {person.daysLeft === undefined ? '' : fmtLeft(person.daysLeft)}
        </div>
      )}
    </div>
  );
}

function Legend({ named, swap, pending, half }: { named: boolean; swap: boolean; pending: boolean; half: boolean }) {
  const dot = (color: string) => <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: color }} />;
  return (
    <ul className="m-0 flex shrink-0 list-none flex-wrap items-center gap-x-4 gap-y-1 p-0 text-label text-muted" data-testid="team-legend">
      <li className="flex items-center gap-1.5">{dot(leaveColor('vacation'))} Vacation</li>
      <li className="flex items-center gap-1.5">{dot(leaveColor('sick'))} Sick</li>
      <li className="flex items-center gap-1.5">{dot(leaveColor('unpaid'))} Unpaid</li>
      {named && <li className="flex items-center gap-1.5">{dot(leaveColor('custom'))} Named leave</li>}
      {swap && <li className="flex items-center gap-1.5">{dot(toneColor('swap'))} Swap</li>}
      <li className="flex items-center gap-1.5">
        <span aria-hidden className="inline-block h-3 w-4 rounded-sm border border-border-default" style={{ backgroundImage: HOLIDAY }} /> Public holiday for that person, not counted
      </li>
      {pending && <li>Hatched bar = waiting for approval</li>}
      {half && <li>Half bar = half day</li>}
    </ul>
  );
}
