// Time off (ticket #1404) — beside the calendar: what is left, what is coming.
'use client';

import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { COUNTRY_NAME, weekdaysWord } from '@/lib/time-off-terms-model';
import type { Commit } from './draft';
import { SwapTag, bookingLabel, said, swapTags, swapWords } from './month-grid';
import { leaveColor, toneColor } from './marks';
import {
  TODAY,
  YEAR,
  fmtMonth,
  leaveOf,
  span,
  vacationUse,
  without,
  type Entry,
  type Iso,
  type Vacation,
} from './model';
import { useTimeOff } from './time-off-data';

const VAC = toneColor('vacation');

/** The days left, and how the days being selected right now would change it. One bar: taken · planned · selected · left. */
/** `later` = selected days that next year's days pay for (a range across New Year). */
export function Balance({
  entries,
  selected,
  later = 0,
}: {
  entries: Entry[];
  selected: number;
  later?: number;
}) {
  const { me, people, counting, allowance: own, terms, extraDays, holidayNames, isDefault } = useTimeOff();
  const carried = people.find((p) => p.id === me)?.carriedOver ?? 0;
  const allowance = own + carried;
  const u = vacationUse(entries, me, carried, undefined, counting, own);
  const holidaysOnWorkDays = Object.keys(holidayNames).filter((d) => counting.weekdays.includes((new Date(`${d}T00:00:00Z`).getUTCDay() || 7)) && d.startsWith(String(YEAR))).length;
  const left = u.free - selected;
  const pct = (n: number) => `${allowance > 0 ? (Math.max(0, n) / allowance) * 100 : 0}%`;
  return (
    <section aria-label="Vacation left" className="flex flex-col gap-2">
      <p className="flex items-baseline gap-2 text-ink">
        <span
          aria-live="polite"
          className={cn(
            'text-[40px] font-bold leading-none tabular-nums tracking-[-0.02em]',
            left < 0 && 'text-[var(--warning-text)]',
          )}
        >
          {left}
        </span>
        <span className="text-body font-medium">
          {Math.abs(left) === 1 ? 'day left' : 'days left'}
        </span>
        <span className="text-label text-muted">of {allowance}</span>
        {selected > 0 && (
          <span className="ml-auto rounded-[var(--radius-pill)] bg-active px-2 py-0.5 text-label font-semibold tabular-nums text-ink max-lg:ml-1">
            −{selected}
          </span>
        )}
      </p>
      <div className="flex h-2 overflow-hidden rounded-full bg-hover" aria-hidden>
        <span
          className="transition-[width] duration-150"
          style={{ width: pct(u.used), background: VAC }}
        />
        <span
          className="transition-[width] duration-150"
          style={{
            width: pct(u.planned),
            background: `color-mix(in srgb, ${VAC} 45%, var(--bg-card))`,
          }}
        />
        <span
          className="transition-[width] duration-150"
          data-testid="requested-segment"
          style={{
            width: pct(u.requested),
            background: `repeating-linear-gradient(135deg, color-mix(in srgb, ${VAC} 55%, transparent) 0 2px, transparent 2px 5px)`,
          }}
        />
        <span
          className="transition-[width] duration-150"
          style={{
            width: pct(Math.min(selected, u.free)),
            background: `repeating-linear-gradient(135deg, ${VAC} 0 3px, color-mix(in srgb, ${VAC} 30%, var(--bg-card)) 3px 6px)`,
          }}
        />
      </div>
      <p className="text-label tabular-nums text-muted">
        {u.used} taken · {u.planned} planned{u.requested > 0 && ` · ${u.requested} requested`}{selected > 0 && ` · ${selected} selected`}
        {later > 0 && ` · ${later} more in ${YEAR + 1}`}
      </p>
      {carried !== 0 && (
        <p className="text-label tabular-nums text-muted">
          {carried > 0 ? '+' : '−'}
          {Math.abs(carried)} carried over from {YEAR - 1}
        </p>
      )}
      {/* The balance explains itself (ticket #1433): where its days come from, and what is not counted. Nothing is added until an admin sets something. */}
      {terms && !isDefault && (
        <div data-testid="my-terms" className="flex flex-col gap-1 rounded-[var(--radius-control)] bg-hover px-2.5 py-2 text-label text-ink-secondary">
          <p className="font-semibold text-ink">Your terms</p>
          <p className="tabular-nums">
            {terms.allowance_days} a year
            {extraDays.length > 0 && <> + {extraDays.reduce((n, e) => n + e.days, 0)} extra ({extraDays.map((e) => e.note || `${e.days > 0 ? '+' : ''}${e.days}`).join(', ')})</>}
            {carried !== 0 && <> {carried > 0 ? '+' : '−'} {Math.abs(carried)} carried</>}
            {' '}− {u.used + u.planned} taken or booked = {allowance - u.used - u.planned}.{u.requested > 0 && <> {u.requested} more {u.requested === 1 ? 'is' : 'are'} requested and waiting.</>}
          </p>
          {holidaysOnWorkDays > 0 && (
            <p>
              {holidaysOnWorkDays} public holidays{terms.country ? ` (${COUNTRY_NAME[terms.country]})` : ''} fall on your working days and are not counted.
            </p>
          )}
          <p>You work {weekdaysWord(terms.working_weekdays)}. An admin sets these; ask one to change them.</p>
        </div>
      )}
    </section>
  );
}

/** A calendar-leaf date: the day number over the month. */
function DateTile({ day, tone }: { day: Iso; tone: string }) {
  return (
    <span
      className="flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-[10px] leading-none"
      style={{ background: `color-mix(in srgb, ${tone} 16%, var(--bg-card))` }}
    >
      <span className="text-title font-bold leading-none tabular-nums text-ink">
        {Number(day.slice(8))}
      </span>
      <span className="mt-0.5 text-micro font-semibold uppercase text-muted">{fmtMonth(day)}</span>
    </span>
  );
}

/**
 * My marks from today on, soonest first: vacations, then days off in plain words with the letter their two days carry on the
 * calendar. Pointing at a row lights up its days there; a click shows its month; the × takes it away (Undo in the toast).
 */
export function MyList({
  entries,
  commit,
  hot,
  onHot,
  onShow,
}: {
  entries: Entry[];
  commit: Commit;
  hot: string | null;
  onHot: (g: string | null) => void;
  onShow: (day: Iso) => void;
}) {
  const { me } = useTimeOff();
  const mine = entries.filter((e) => e.person === me);
  const tags = swapTags(mine);
  const groups = new Map<string, Entry[]>();
  for (const e of mine)
    if (span(e)[1] >= TODAY) groups.set(e.group, [...(groups.get(e.group) ?? []), e]);
  const list = [...groups.values()]
    .map((g) => ({ g, first: g.map((e) => span(e)[0]).sort()[0]! }))
    .sort((a, b) => (a.first < b.first ? -1 : 1));
  const vacations = list.filter(({ g }) => g.some((e) => e.kind === 'vacation'));
  const swaps = list.filter(({ g }) => !g.some((e) => e.kind === 'vacation'));
  const row = ({ g, first }: (typeof list)[number]) => {
    const vac = g.some((e) => e.kind === 'vacation');
    const b = bookingLabel(g);
    const group = g[0]!.group;
    return (
      <li
        key={group}
        onPointerEnter={() => onHot(group)}
        onPointerLeave={() => onHot(null)}
        className={cn(
          'group relative flex items-center rounded-xl border bg-card p-2 transition-colors duration-150 ease-out',
          hot === group ? 'border-border-strong bg-hover' : 'border-border-default',
        )}
      >
        <button
          type="button"
          onClick={() => onShow(first)}
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
        >
          <DateTile day={first} tone={vac ? leaveColor(leaveOf(g.find((e): e is Vacation => e.kind === 'vacation')!)) : toneColor('swap')} />
          <span className="min-w-0 flex-1">
            {vac ? (
              <>
                <span className="block truncate text-body font-semibold text-ink">{b.title}</span>
                <span className="block truncate text-label text-muted">{b.detail}</span>
              </>
            ) : (
              swapWords(g).map((w) => (
                <span key={w} className="flex items-center gap-1.5 text-body text-ink">
                  <SwapTag letter={tags[group]} />
                  <span className="min-w-0">{w}</span>
                </span>
              ))
            )}
          </span>
        </button>
        <button
          type="button"
          aria-label={`Remove ${b.title} ${b.detail}`}
          onClick={() =>
            commit(
              without(
                entries,
                g.map((e) => e.id),
              ),
              said(g, 'removed'),
            )
          }
          className="absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full border border-border-default bg-card text-muted opacity-0 shadow-[0_2px_6px_rgb(0_0_0/0.08)] transition-[opacity,background-color] duration-150 ease-out hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 max-lg:opacity-100"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </li>
    );
  };
  return (
    <>
      <section aria-label="Vacations" className="flex flex-col gap-2">
        <h2 className="text-label font-semibold uppercase tracking-[0.04em] text-muted">
          {vacations.some(({ g }) => g.some((e) => e.kind === 'vacation' && leaveOf(e) !== 'vacation')) ? 'Vacations & leave' : 'Vacations'}
        </h2>
        {vacations.length ? (
          <ul className="flex flex-col gap-2">{vacations.map(row)}</ul>
        ) : (
          <p className="text-body text-muted">None coming up.</p>
        )}
      </section>
      <section aria-label="Days off" className="flex flex-col gap-2">
        <h2 className="text-label font-semibold uppercase tracking-[0.04em] text-muted">
          Days off
        </h2>
        {swaps.length ? (
          <ul className="flex flex-col gap-2">{swaps.map(row)}</ul>
        ) : (
          <p className="text-body text-muted">None coming up.</p>
        )}
      </section>
    </>
  );
}
