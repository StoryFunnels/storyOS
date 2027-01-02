// Time off (ticket #1404).
// One calendar: a continuous strip of weeks; mark your own days on it, the team's time away sits under yours.
'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { cn } from '@/lib/utils';
import {
  type EdgeRoll,
  IDLE_EDGE,
  leaveEdge,
  moveEdge,
  pressEdge,
  rollDirection,
} from './calendar-edge';
import { type Commit, type Draft, type End, countDays, useDraft } from './draft';
import {
  MarkPopover,
  Pinned,
  SOFT_BTN,
  SOFT_ICON,
  SWAP,
  THIS_MONTH,
  VAC,
  WEEKDAYS,
  WeekRows,
  plural,
  rangeLooks,
  type Looks,
} from './month-grid';
import {
  TODAY,
  YEAR,
  addDays,
  addMonths,
  eachDay,
  fmtDay,
  fmtMonth,
  fmtMonthYear,
  weekStart,
  weekday,
  type Entry,
  type Iso,
  type Leave,
} from './model';
import { useTimeOff } from './time-off-data';
import { Balance, MyList } from './side-panel';

const LEAVE_NAME: Record<Leave, string> = { vacation: 'Vacation', sick: 'Sick leave', unpaid: 'Unpaid leave', custom: 'Leave', away: 'Away' };
const short = (d: Iso) => `${Number(d.slice(8))} ${fmtMonth(d)}`;
// #1404: deliberate — 44px targets (month arrows, Today, the range ends, the card's buttons), asked for by Anton (2026-12-01);
// listed in the 28px button rule's exceptions (lib/button-single-size-1282.unit.test.ts) until Ievgen rules on it.
const BIG = 'h-11';

/** The weeks the calendar scrolls through: every week from January of this year to June of the next, one after another. */
const FIRST = weekStart(`${YEAR}-01-01`);
const WEEKS: Iso[][] = Array.from({ length: 78 }, (_, i) =>
  eachDay(addDays(FIRST, i * 7), addDays(FIRST, i * 7 + 6)),
);
/** The days the calendar can show: the window its bookings are read for. */
export const SHOWN_DAYS = { from: FIRST, to: WEEKS.at(-1)![6]! };
const weekOf = (d: Iso) =>
  Math.max(
    0,
    WEEKS.findIndex((w) => w[0]! <= d && d <= w[6]!),
  );
const SHOWN = 6;
/** A phone's row is fixed; on a wide screen six rows share the height there is. */
const PHONE_ROW = 84;

/** The month most of these days belong to: what the title says. */
function mainMonth(days: Iso[]): Iso {
  const n = new Map<string, number>();
  for (const d of days) n.set(d.slice(0, 7), (n.get(d.slice(0, 7)) ?? 0) + 1);
  return `${[...n].sort((a, b) => b[1] - a[1])[0]![0]}-01`;
}

/**
 * The calendar is one strip of weeks, six in sight. The wheel, a trackpad or a swipe moves it a week at a time (it snaps to
 * weeks); the arrows move it a month; Today brings this month back. Picking: a click starts a range and the calendar waits
 * for its end — the range follows the pointer, and holding the pointer at the bottom or top edge rolls the weeks on, so an
 * end in another month needs no button. Either end can be picked up again (press it — drag, or click and then the new day —
 * or its date above the calendar). Scrolling never touches the selection; Escape or a press off the calendar drops it.
 */
export function CalendarView({ entries, commit }: { entries: Entry[]; commit: Commit }) {
  const d = useDraft(entries, commit);
  const [hover, setHover] = useState<Iso | null>(null);
  /** A mouse press that may become a drag: the end that stays put, and whether the pointer has left the first day. */
  const [drag, setDrag] = useState<{ anchor: Iso; moved: boolean } | null>(null);
  /** The day the card sits over: the last one clicked or dragged to. */
  const [pin, setPin] = useState<Iso | null>(null);
  const [opened, setOpened] = useState<Entry | null>(null);
  const [hot, setHot] = useState<string | null>(null);
  const [top, setTop] = useState(weekOf(THIS_MONTH));
  const [row, setRow] = useState(PHONE_ROW);
  const [phone, setPhone] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const topRef = useRef(top);
  const { from, to, waiting, reset, setWaiting } = d;
  const visible = WEEKS.slice(top, top + SHOWN).flat();
  const shown = new Set(visible);
  const month = mainMonth(visible);

  // Row height: six rows fill the box on a wide screen; a phone keeps a fixed row. Keeps the same week on top through a resize.
  useLayoutEffect(() => {
    const sc = scroller.current!;
    const fit = () => {
      const small = window.matchMedia('(max-width: 1023px)').matches;
      // Before the first layout the box has no height yet: wait for a real one rather than shrink the rows to nothing.
      if (!small && sc.clientHeight < SHOWN * 40) return;
      setPhone(small);
      setRow(small ? PHONE_ROW : sc.clientHeight / SHOWN);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(sc);
    return () => ro.disconnect();
  }, []);
  // Once rows have their height, put the same week back on top (first: this month's first week).
  const placed = useRef(false);
  useLayoutEffect(() => {
    scroller.current!.scrollTop = topRef.current * row;
    placed.current = true;
  }, [row, phone]);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onScroll = () => {
    if (!placed.current) return;
    const i = Math.round(scroller.current!.scrollTop / row);
    topRef.current = i;
    setTop(i);
    setScrolling(true);
    clearTimeout(settle.current);
    settle.current = setTimeout(() => setScrolling(false), 160);
  };
  const goWeek = (i: number) =>
    scroller.current?.scrollTo({
      top: Math.max(0, Math.min(i, WEEKS.length - SHOWN)) * row,
      behavior: 'smooth',
    });
  const goMonth = (m: Iso) => goWeek(weekOf(m));

  useEffect(() => {
    if (!from) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && reset();
    const out = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && reset();
    window.addEventListener('keydown', esc);
    window.addEventListener('pointerdown', out);
    return () => (
      window.removeEventListener('keydown', esc),
      window.removeEventListener('pointerdown', out)
    );
  }, [from, reset]);
  // The end of a drag, wherever the pointer is let go: a drag that went somewhere sets the range; a plain click keeps waiting.
  useEffect(() => {
    if (!drag) return;
    const up = () => (drag.moved && setWaiting(null), setDrag(null));
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, [drag, setWaiting]);

  const onDayDown = (day: Iso, mouse: boolean) => {
    // A press is not a move toward an edge: the weeks roll only after the pointer has travelled away from here.
    if (mouse) edge.current = pressEdge(edge.current);
    if (d.swap) return d.pickWork(day);
    setPin(day);
    if (from && to && waiting) {
      d.setRange(waiting === 'to' ? from : to, day);
      return setWaiting(null);
    }
    if (from && to && (day === from || day === to)) {
      const end: End = day === from && from !== to ? 'from' : 'to';
      setWaiting(end);
      if (mouse) setDrag({ anchor: end === 'from' ? to : from, moved: false });
      return;
    }
    d.start(day);
    if (mouse) setDrag({ anchor: day, moved: false });
  };
  const onDayEnter = (day: Iso | null) => {
    setHover(day);
    if (drag && day && (drag.moved || day !== drag.anchor)) {
      d.setRange(drag.anchor, day);
      setPin(day);
      if (!drag.moved) setDrag({ ...drag, moved: true });
    }
  };

  // While an end is being chosen, a pointer held at the bottom (top) edge rolls the weeks on (back), one week at a time; the
  // range then follows to the day that came under the pointer.
  const picking = Boolean(from && (waiting || drag || d.swap));
  const edge = useRef<EdgeRoll>(IDLE_EDGE);
  const live = useRef({ picking, onDayEnter, row });
  live.current = { picking, onDayEnter, row };
  const onEdgeMove = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    edge.current = moveEdge(
      edge.current,
      { x: e.clientX, y: e.clientY },
      scroller.current!.getBoundingClientRect(),
    );
  };
  useEffect(() => {
    const id = setInterval(() => {
      const { x, y } = edge.current;
      const dir = rollDirection(edge.current, live.current.picking);
      if (!dir) return;
      scroller.current?.scrollBy({ top: dir * live.current.row, behavior: 'smooth' });
      setTimeout(() => {
        const day = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-day]')
          ?.dataset.day;
        if (day) live.current.onDayEnter(day);
      }, 350);
    }, 600);
    return () => clearInterval(id);
  }, []);

  // What is shown: the selection, with the end being chosen following the pointer.
  const follow = waiting && !drag && !d.swap && hover;
  const [a, b] =
    !from || !to
      ? [null, null]
      : follow
        ? (waiting === 'to' ? [from, hover] : [hover, to]).sort()
        : [from, to];
  const looks: Looks = a && b ? rangeLooks(a, b, d.swap ? SWAP : VAC) : {};
  if (d.swap) {
    if (d.offs.length > 1) d.offs.forEach((o, i) => (looks[o] = { ...looks[o]!, badge: i + 1 }));
    d.works.forEach(
      (w, i) =>
        (looks[w] = {
          tone: SWAP,
          part: 'one',
          dashed: true,
          badge: d.offs.length > 1 ? i + 1 : undefined,
        }),
    );
    if (hover && !looks[hover]) looks[hover] = { tone: SWAP, part: 'one', dashed: true };
  }
  const { counting } = useTimeOff();
  const count = a && b ? countDays(a, b, counting, d.leave, d.half) : { all: 0, taken: 0, thisYear: 0 };
  // The card sits over the day last picked; if that one is out of sight, over whichever end is in sight. It steps aside while
  // the weeks move and while an end is being picked up again, so it never covers the day you are about to click.
  const pinDay = [pin, to, from].find(
    (x) => x && x >= (from ?? '') && x <= (to ?? '') && shown.has(x),
  );

  return (
    <div className="flex h-full min-h-0 gap-6 p-6 max-lg:h-auto max-lg:flex-col max-lg:p-3">
      <div
        ref={wrap}
        className="relative flex min-h-[620px] min-w-0 flex-1 flex-col max-lg:min-h-0"
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <h2
            aria-live="polite"
            className="min-w-[200px] text-[24px] font-bold leading-[29px] tracking-[-0.02em] text-ink max-lg:min-w-0 max-lg:text-[19px]"
          >
            {fmtMonthYear(month)}
          </h2>
          <Button
            variant="secondary"
            aria-label="Previous month"
            onClick={() => goMonth(addMonths(month, -1))}
            className={SOFT_ICON}
          >
            <ChevronLeft className="h-5 w-5" />
          </Button>
          <Button
            variant="secondary"
            aria-label="Next month"
            onClick={() => goMonth(addMonths(month, 1))}
            className={SOFT_ICON}
          >
            <ChevronRight className="h-5 w-5" />
          </Button>
          <Button
            variant="secondary"
            onClick={() => goMonth(THIS_MONTH)}
            disabled={shown.has(TODAY)}
            className={cn(SOFT_BTN, 'px-4')}
          >
            Today
          </Button>
          {/* The bar's room is kept even while it is empty. Without it the line wrapped only once a day was picked, the strip dropped
              52px and the days moved under a pointer that had not (ticket #1582). */}
          <div className="ml-auto flex min-h-11 items-center lg:min-w-[22rem] max-lg:ml-0 max-lg:w-full">
            {a && b && <RangeBar d={d} range={[a, b]} count={count} waiting={waiting} />}
          </div>
        </div>
        <div aria-hidden className="mt-3 grid shrink-0 grid-cols-7 text-label text-muted">
          {WEEKDAYS.map((w) => (
            <span key={w} className="px-3 pb-2 max-lg:px-1.5">
              {w}
            </span>
          ))}
        </div>
        <div
          ref={box}
          // The gap between months shows this frame colour; the strip itself is a soft rounded panel.
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-[var(--bg-frame)] max-lg:flex-none"
        >
          <div
            ref={scroller}
            aria-label={`Weeks, ${fmtMonthYear(month)}`}
            onScroll={onScroll}
            onPointerMove={onEdgeMove}
            onPointerLeave={() => ((edge.current = leaveEdge(edge.current)), setHover(null))}
            // A mark's menu is pinned where it opened: a scroll by hand closes it.
            onWheel={() => setOpened(null)}
            onTouchMove={() => setOpened(null)}
            className="min-h-0 flex-1 select-none snap-y snap-mandatory overflow-y-auto overscroll-contain [scrollbar-width:none] max-lg:flex-none"
            style={{ height: phone ? row * SHOWN : undefined }}
          >
            <WeekRows
              weeks={WEEKS}
              row={row}
              entries={entries}
              looks={looks}
              picking={Boolean(from)}
              dimGroup={d.editing}
              hot={hot ?? opened?.group}
              onHot={setHot}
              onDayDown={onDayDown}
              onDayEnter={onDayEnter}
              onMark={setOpened}
            />
          </div>
          {picking && !phone && (
            <>
              <span
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-0 flex h-6 items-start justify-center bg-gradient-to-b from-[color-mix(in_srgb,var(--bg-frame)_80%,transparent)] to-transparent text-muted"
              >
                <ChevronUp className="h-4 w-4" />
              </span>
              <span
                aria-hidden
                className="pointer-events-none absolute inset-x-0 bottom-0 flex h-6 items-end justify-center bg-gradient-to-t from-[color-mix(in_srgb,var(--bg-frame)_80%,transparent)] to-transparent text-muted"
              >
                <ChevronDown className="h-4 w-4" />
              </span>
            </>
          )}
        </div>
        {a && b && pinDay && !drag && !scrolling && (!waiting || d.from === d.to) && (
          <Pinned
            container={wrap}
            within={box}
            anchor={`[data-day="${pinDay}"]`}
            label="Mark days"
            className="w-[300px]"
          >
            <ActionCard d={d} count={count} />
          </Pinned>
        )}
        {opened && (
          <MarkPopover
            entry={opened}
            entries={entries}
            container={wrap}
            onClose={() => setOpened(null)}
            commit={commit}
            onChange={() => (d.change(opened), setPin(null), setOpened(null))}
          />
        )}
      </div>
      <aside aria-label="Your time off" className="flex w-72 shrink-0 flex-col gap-5 max-lg:w-full">
        <Balance
          entries={d.base}
          selected={d.swap ? 0 : count.thisYear}
          later={d.swap ? 0 : count.taken - count.thisYear}
        />
        <MyList
          entries={entries}
          commit={commit}
          hot={hot}
          onHot={setHot}
          onShow={(day) => goWeek(weekOf(day) - 1)}
        />
      </aside>
    </div>
  );
}

/** One end of the range above the calendar: its date, or a dashed slot while that end is being chosen. */
function EndChip({
  day,
  active,
  onClick,
  label,
}: {
  day: Iso | null;
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        BIG,
        'min-w-[64px] rounded-xl border px-3 text-body font-semibold tabular-nums text-ink transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.97]',
        active
          ? 'border-dashed border-[var(--c2)] bg-[color-mix(in_srgb,var(--c2)_10%,var(--bg-card))]'
          : 'border-border-default bg-card hover:bg-hover',
      )}
    >
      {day ? short(day) : <span className="font-normal text-muted">end</span>}
    </button>
  );
}

/** Above the calendar: "28 Dec → 8 Jan · 10 working days", each date a handle on its end. */
function RangeBar({
  d,
  range: [from, to],
  count,
  waiting,
}: {
  d: Draft;
  range: [Iso, Iso];
  count: { all: number };
  waiting: End | null;
}) {
  const fresh = waiting === 'to' && from === to && d.from === d.to;
  return (
    <div role="group" aria-label="Selected days" className="flex items-center gap-2 max-lg:w-full">
      {d.swap ? (
        <span className="px-1 text-body font-semibold text-ink">
          {d.offs.length === 1 ? fmtDay(d.offs[0]!) : `${d.offs.length} days off`}
        </span>
      ) : (
        <>
          <EndChip
            day={from}
            active={waiting === 'from'}
            label="Start"
            onClick={() => d.setWaiting(waiting === 'from' ? null : 'from')}
          />
          <ArrowRight aria-hidden className="h-4 w-4 shrink-0 text-muted" />
          <span className="sr-only">to</span>
          <EndChip
            day={fresh ? null : to}
            active={waiting === 'to'}
            label="End"
            onClick={() => d.setWaiting(waiting === 'to' ? null : 'to')}
          />
          <span aria-live="polite" className="whitespace-nowrap px-1 text-body text-muted">
            {plural(count.all, 'working day')}
          </span>
        </>
      )}
      <Button
        variant="ghost"
        aria-label="Clear selection"
        onClick={d.reset}
        className={cn(SOFT_ICON, 'max-lg:ml-auto')}
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  );
}

/** Right above the days picked: what to make of them — a vacation (one click), or a day off worked back another day. */
function ActionCard({ d, count }: { d: Draft; count: { all: number; taken: number; thisYear: number } }) {
  const { counting, leaveTypes, allowance, approval } = useTimeOff();
  if (d.swap) {
    return (
      <>
        {d.offs.map((off, i) => (
          <p key={off} className="flex flex-wrap items-center gap-1.5 text-body text-ink">
            <span className="font-semibold">{fmtDay(off)} off, work</span>
            {d.works[i] ? (
              <button
                type="button"
                onClick={() => d.pickWork(d.works[i]!)}
                className="rounded-full px-2.5 py-0.5 text-label font-semibold text-ink"
                style={{ backgroundColor: `color-mix(in srgb, ${SWAP} 18%, var(--bg-card))` }}
              >
                {fmtDay(d.works[i]!)} ×
              </button>
            ) : (
              <span className="rounded-full bg-hover px-2.5 py-0.5 text-label text-muted">
                pick a day
              </span>
            )}
          </p>
        ))}
        <Button
          variant="secondary"
          onClick={() => d.setSwap(false)}
          className={cn(SOFT_BTN, 'self-start')}
        >
          Back
        </Button>
      </>
    );
  }
  const over = count.thisYear > d.free;
  const single = d.from !== null && d.from === d.to;
  const typeName = d.leave === 'custom' ? (leaveTypes.find((t) => t.id === d.leaveTypeId)?.name ?? 'Leave') : LEAVE_NAME[d.leave];
  const holidays = d.from && d.to ? eachDay(d.from, d.to).filter((x) => counting.weekdays.includes(weekday(x) || 7) && counting.holidays.has(x)).length : 0;
  const asks = d.asks(d.leave);
  const left = d.free;
  const typeValue = d.leave === 'custom' ? `custom:${d.leaveTypeId ?? ''}` : d.leave;
  return (
    <>
      <p className="text-body text-ink">
        <span className="font-semibold">{plural(count.all, 'working day')}</span>
        {over && <span className="text-[var(--warning-text)]"> · only {d.free} left</span>}
      </p>
      {/* Ticket #1433, Dara's mock 3: what it is, and whether a single day is a half. Absent when nothing is set: the page then reads as before. */}
      <Segmented
        label="Type"
        value={typeValue}
        onChange={(v) => (v.startsWith('custom:') ? d.setLeave('custom', v.slice(7)) : d.setLeave(v as Leave))}
        options={[
          { value: 'vacation', label: 'Vacation' },
          { value: 'sick', label: 'Sick' },
          { value: 'unpaid', label: 'Unpaid' },
          ...leaveTypes.map((t) => ({ value: `custom:${t.id}`, label: t.name })),
        ]}
      />
      {single && (
        <Segmented
          label="Part of the day"
          value={d.half ?? 'full'}
          onChange={(v) => d.setHalf(v === 'full' ? undefined : (v as 'am' | 'pm'))}
          options={[{ value: 'full', label: 'Full day' }, { value: 'am', label: 'Morning' }, { value: 'pm', label: 'Afternoon' }]}
        />
      )}
      <p data-testid="counts-note" className="rounded-[var(--radius-control)] bg-hover px-2.5 py-1.5 text-label text-ink-secondary">
        {asks && d.leave === 'vacation' ? (
          <>
            <b className="font-semibold text-ink">Asks for {plural(count.taken, 'day')} of Vacation.</b> If approved: {left} → {left - count.thisYear} left. Until then it shows as requested and isn&apos;t counted.
          </>
        ) : asks ? (
          <>
            <b className="font-semibold text-ink">{typeName}: asks {approval.approverName ?? 'an admin'}.</b> Not counted against your days either way.
          </>
        ) : d.leave === 'vacation' ? (
          <>
            <b className="font-semibold text-ink">Counts {plural(count.taken, 'day')} of Vacation</b> out of {allowance} a year.
          </>
        ) : (
          <>
            <b className="font-semibold text-ink">{typeName}: not counted</b> against your days.
          </>
        )}
        {holidays > 0 && <> {plural(holidays, 'public holiday')} not counted.</>}
        {asks && approval.approverName && <> {approval.approverName.split(' ')[0]} gets an Inbox notice and an email.</>}
      </p>
      {asks && (
        <label className="flex flex-col gap-1 text-label font-semibold text-ink">
          <span>Note{approval.approverName ? ` to ${approval.approverName.split(' ')[0]}` : ''} <span className="font-normal text-muted">· optional</span></span>
          <input value={d.note} maxLength={500} onChange={(e) => d.setNote(e.target.value)} placeholder="Family trip, back on 4 Jan" className="h-9 rounded-[var(--radius-control)] border border-border-default bg-card px-2.5 text-body font-normal text-ink" />
        </label>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Button onClick={d.markVacation} disabled={count.all === 0 || over} className={SOFT_BTN}>
          {asks ? 'Send request' : d.leave === 'vacation' ? 'Mark as vacation' : `Mark as ${typeName.toLowerCase()}`}
        </Button>
        <Button
          variant="secondary"
          onClick={() => d.setSwap(true)}
          disabled={d.offs.length === 0}
          className={SOFT_BTN}
        >
          Day off
        </Button>
      </div>
    </>
  );
}
