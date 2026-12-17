// Time off (ticket #1404) — the calendar's weeks, marks and the cards pinned to them.
'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Bar, leaveColor, personColor, toneColor } from './marks';
import {
  TODAY,
  eachDay,
  fmtDay,
  fmtRange,
  fmtSpan,
  isWeekend,
  addDays,
  fmtMonth,
  weekday,
  span,
  without,
  workingDays,
  leaveOf,
  type Entry,
  type Iso,
  type SwapDay,
  type Vacation,
} from './model';
import { useTimeOff } from './time-off-data';

export const THIS_MONTH = `${TODAY.slice(0, 7)}-01`;
export const VAC = toneColor('vacation');
export const SWAP = toneColor('swap');
/** What a range is called on a bar: "Vacation", "Sick", "Unpaid", or the admin's own name for it; a half day says which half. */
export function leaveLabel(e: Vacation, custom: { id: string; name: string }[] = [], withHalf = true): string {
  const l = leaveOf(e);
  const name = l === 'custom' ? (custom.find((t) => t.id === e.leaveTypeId)?.name ?? 'Leave') : l === 'vacation' ? 'Vacation' : l === 'sick' ? 'Sick' : l === 'away' ? 'Away' : 'Unpaid';
  return e.half && withHalf ? `${name} · ${e.half === 'am' ? 'AM' : 'PM'}` : name;
}
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** The weekend shade: ink at low strength, so it reads in the light and the dark theme. */
const WEEKEND = 'color-mix(in srgb, var(--text-primary) 4%, transparent)';

// ---- what a picked day looks like --------------------------------------------------------------------------------

/** A picked day: a cap at either end of a range (or a lone day), the band between, `dashed` = a day worked; `badge` = pair number. */
export type Look = {
  tone: string;
  part: 'start' | 'mid' | 'end' | 'one';
  dashed?: boolean;
  badge?: number;
};
export type Looks = Partial<Record<Iso, Look>>;

export function rangeLooks(from: Iso, to: Iso, tone: string): Looks {
  const out: Looks = {};
  for (const d of eachDay(from, to))
    out[d] = { tone, part: from === to ? 'one' : d === from ? 'start' : d === to ? 'end' : 'mid' };
  return out;
}

/**
 * The selection behind one day, drawn as one soft capsule along the date row (the way a booking calendar draws a stay):
 * the first and last day are round caps around their date, the band between joins them, and where a week ends or starts
 * the band ends round too — no corner anywhere. A day worked being picked is a soft round cap of its own.
 */
function Piece({ look, rowStart, rowEnd }: { look: Look; rowStart: boolean; rowEnd: boolean }) {
  const { tone, part, dashed } = look;
  // Opaque, so the hairlines between days never cut through it: one unbroken capsule.
  const band = `color-mix(in srgb, ${tone} 20%, var(--bg-card))`;
  const cap = `color-mix(in srgb, ${tone} ${dashed ? 28 : 42}%, var(--bg-card))`;
  const fade =
    'pointer-events-none absolute animate-[quill-fade-in_150ms_ease-out] motion-reduce:animate-none';
  // The date sits at 8 px from the cell's left, 24 px wide: its cap is the 32 px circle around it, centred 20 px in.
  const left = part === 'start' ? '20px' : rowStart ? '4px' : '-1px';
  const right = part === 'end' ? 'calc(100% - 20px)' : rowEnd ? '4px' : '-1px';
  return (
    <>
      {part !== 'one' && !dashed && (
        <span
          aria-hidden
          className={cn(fade, 'top-1 h-8')}
          style={{
            left,
            right,
            backgroundColor: band,
            borderTopLeftRadius: rowStart && part !== 'start' ? 9999 : 0,
            borderBottomLeftRadius: rowStart && part !== 'start' ? 9999 : 0,
            borderTopRightRadius: rowEnd && part !== 'end' ? 9999 : 0,
            borderBottomRightRadius: rowEnd && part !== 'end' ? 9999 : 0,
          }}
        />
      )}
      {(part !== 'mid' || dashed) && (
        <span
          aria-hidden
          data-cap
          className={cn(fade, 'left-1 top-1 h-8 w-8 rounded-full')}
          style={{ backgroundColor: cap }}
        />
      )}
    </>
  );
}

// #1404: deliberate — 44 px buttons and 12/16 px radii instead of #1282's 28 px and #969's scale: a calendar picked by touch, and
// "soft" was Anton's call for this page (Anton, 2026-12-07); do not revert without the assignee. Needs Ievgen's ruling before release.
/** The soft button shape this page uses (12 px, a gentle press), on top of the shared Button. */
export const SOFT_BTN =
  'h-11 rounded-xl transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.97]';
/** An icon-only control: the same, round. */
export const SOFT_ICON =
  'h-11 w-11 rounded-full px-0 transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.94]';

/** Rounded corners of a month's block where it turns: a soft edge instead of a line. */
const MONTH_CORNER = 12;

/**
 * Weeks in a row, one after another — no month pages, so no blank cells. Each month is a block of its own tone with round
 * outer corners and a hairline gap to the next; the 1st says "1 JAN". The scroll box around the rows (and its snapping) is
 * the view's.
 */
export function WeekRows({
  weeks,
  row,
  entries,
  looks,
  onDayDown,
  onDayEnter,
  hot,
  onHot,
  onDayUp,
  onMark,
  dimGroup,
  picking,
}: {
  weeks: Iso[][];
  /** One week's height in px. */
  row: number;
  entries: Entry[];
  looks?: Looks;
  /** `mouse` = a mouse press that may become a drag; false for a tap, a pen or the keyboard. */
  onDayDown?: (d: Iso, mouse: boolean) => void;
  /** The day under the pointer; null when it rests on one of my marks. */
  onDayEnter?: (d: Iso | null) => void;
  /** The booking lit up on the calendar (both halves of a swap), and who sets it: a pointer on a mark here, or a row beside. */
  hot?: string | null;
  onHot?: (group: string | null) => void;
  onDayUp?: (d: Iso) => void;
  /** An own mark was clicked. Absent = marks let clicks through to the days under them. */
  onMark?: (e: Entry) => void;
  /** The booking being changed, drawn faded. */
  dimGroup?: string | null;
  picking?: boolean;
}) {
  const { me, people, holidayNames, counting } = useTimeOff();
  const mine = entries.filter((e) => e.person === me);
  const tags = swapTags(mine);
  const pointer = useRef<string | null>(null);
  // A day that already carries one of my marks never takes a second booking: a press on it opens that mark instead.
  const taken = (d: Iso) => ownAt(mine, d, dimGroup);
  const press = (d: Iso, mouse: boolean) => {
    const own = taken(d);
    if (!own) return onDayDown?.(d, mouse);
    if (!picking) onMark?.(own);
  };

  return weeks.map((days) => (
    <div
      key={days[0]}
      data-week={days[0]}
      className="relative grid snap-start grid-cols-7"
      style={{ height: row }}
    >
      {days.map((d) => {
        const look = looks?.[d];
        const cap = look && look.part !== 'mid' && !look.dashed;
        const away = people.filter(
          (p) =>
            p.id !== me &&
            entries.some(
              (e) =>
                e.person === p.id &&
                e.kind !== 'work' &&
                d >= span(e)[0] &&
                d <= span(e)[1] &&
                !isWeekend(d),
            ),
        );
        // A public holiday of mine, on a day I work: hatched, named, and never counted (ticket #1433). Absent unless an admin set one.
        const holiday = counting.weekdays.includes(weekday(d) || 7) ? holidayNames[d] : undefined;
        // Teammates' public holidays (ticket #1457): hatched chips with their initials, named on hover. An admin-added day reads "Day off".
        const off = isWeekend(d) ? [] : people.flatMap((p) => (p.id === me ? [] : p.holidays.filter((h) => h.date === d).map((h) => ({ who: p.name, what: h.name }))));
        const m = d.slice(0, 7);
        const odd = Number(d.slice(5, 7)) % 2 === 1;
        const mon = weekday(d) === 1;
        const sun = weekday(d) === 0;
        // Which sides of this day face another month: there the month's block stops short (a hairline gap) and turns round.
        const up = addDays(d, -7).slice(0, 7) !== m;
        const down = addDays(d, 7).slice(0, 7) !== m;
        const left = !mon && addDays(d, -1).slice(0, 7) !== m;
        const right = !sun && addDays(d, 1).slice(0, 7) !== m;
        const gap = (on: boolean) => (on ? 1.5 : 0);
        const round = (a: boolean, b: boolean) => (a && b ? MONTH_CORNER : 0);
        return (
          <button
            key={d}
            type="button"
            data-day={d}
            title={holiday ? `${holiday} · public holiday, not counted` : undefined}
            aria-label={`${fmtDay(d)}${holiday ? `, public holiday: ${holiday}` : ''}${off.length ? `, public holiday for: ${off.map((o) => `${o.who} (${o.what})`).join(', ')}` : ''}${away.length ? `, away: ${away.map((p) => p.name).join(', ')}` : ''}`}
            aria-pressed={Boolean(look)}
            onPointerDown={(e) => {
              pointer.current = e.pointerType;
              if (e.pointerType === 'mouse' && e.button === 0) press(d, true);
            }}
            // A tap acts on click, not on touch-down, so a swipe that starts on a day never picks it.
            onClick={() => (
              pointer.current === 'mouse' ? undefined : press(d, false),
              (pointer.current = null)
            )}
            onPointerEnter={() => onDayEnter?.(taken(d) ? null : d)}
            onPointerUp={() => !taken(d) && onDayUp?.(d)}
            className="group/day relative flex cursor-pointer flex-col items-start p-2 text-left focus-visible:z-[1]"
          >
            {/* The day's piece of its month's block: the month's tone, a hairline between days of one month, a gap and a
                round corner where it meets another month. Every other month a tone deeper, in both themes alike. */}
            <span
              aria-hidden
              data-bg
              className={cn(
                'pointer-events-none absolute border-[color-mix(in_srgb,var(--border-default)_70%,transparent)] transition-colors duration-150 ease-out',
                odd ? 'bg-[color-mix(in_srgb,var(--text-primary)_7%,var(--bg-card))]' : 'bg-card',
                !look && 'group-hover/day:bg-hover',
              )}
              style={{
                top: gap(up),
                bottom: gap(down),
                left: gap(left),
                right: gap(right),
                borderRightWidth: !sun && !right ? 1 : 0,
                borderBottomWidth: !down ? 1 : 0,
                borderTopLeftRadius: round(up, left || mon),
                borderTopRightRadius: round(up, right || sun),
                borderBottomLeftRadius: round(down, left || mon),
                borderBottomRightRadius: round(down, right || sun),
                boxShadow: isWeekend(d) ? `inset 0 0 0 999px ${WEEKEND}` : undefined,
              }}
            />
            {holiday && (
              <span
                aria-hidden
                data-holiday={d}
                className="pointer-events-none absolute"
                style={{
                  top: gap(up), bottom: gap(down), left: gap(left), right: gap(right),
                  backgroundImage: 'repeating-linear-gradient(135deg, color-mix(in srgb, var(--text-primary) 14%, transparent) 0 2px, transparent 2px 7px)',
                }}
              />
            )}
            {look && <Piece look={look} rowStart={mon} rowEnd={sun} />}
            <span className="relative z-[1] flex items-center gap-1.5 max-lg:gap-0.5">
              <span
                className={cn(
                  'relative flex h-6 min-w-6 items-center justify-center whitespace-nowrap rounded-full px-1 text-label tabular-nums',
                  d.endsWith('-01') && 'text-title max-lg:min-w-0 max-lg:text-label',
                  d === TODAY
                    ? 'bg-primary font-semibold text-[var(--text-on-dark)]'
                    : cap
                      ? 'font-bold text-ink'
                      : 'text-ink-secondary',
                  d.endsWith('-01') && !cap && d !== TODAY && 'font-bold text-ink',
                )}
              >
                {d.endsWith('-01') ? '1' : Number(d.slice(8))}
              </span>
              {d.endsWith('-01') && (
                <span className="text-title font-bold uppercase leading-none tracking-[0.04em] text-ink max-lg:text-micro max-lg:tracking-normal">
                  {fmtMonth(d)}
                </span>
              )}
            </span>
            {off.length > 0 && (
              <span data-testid="teammate-holidays" className="pointer-events-none absolute bottom-1 left-1.5 z-[1] flex max-w-[calc(100%-12px)] items-center gap-0.5 max-lg:left-1">
                {off.slice(0, 3).map((o) => (
                  <span
                    key={o.who}
                    title={`${o.who} · ${o.what}`}
                    className="flex h-4 min-w-4 items-center justify-center rounded-[4px] px-0.5 text-micro font-semibold leading-none text-ink-secondary"
                    style={{ backgroundImage: 'repeating-linear-gradient(135deg, color-mix(in srgb, var(--text-primary) 18%, transparent) 0 2px, transparent 2px 5px)', boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--text-primary) 14%, transparent)' }}
                  >
                    {o.who.split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase()}
                  </span>
                ))}
                {off.length > 3 && <span className="text-micro text-muted">+{off.length - 3}</span>}
              </span>
            )}
            {look?.badge !== undefined && (
              <span
                aria-hidden
                className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full text-micro font-bold text-[var(--bg-card)]"
                style={{ backgroundColor: look.tone }}
              >
                {look.badge}
              </span>
            )}
          </button>
        );
      })}
      <WeekMarks
        days={days}
        entries={entries}
        tags={tags}
        hot={hot}
        onHot={onHot}
        onMark={picking ? undefined : onMark}
        dimGroup={dimGroup}
      />
    </div>
  ));
}

// ---- marks -----------------------------------------------------------------------------------------------------

type WeekMark = { key: string; start: number; span: number; node: ReactNode };
type Seg = { start: number; end: number } | null;

/** The part of [from, to] that falls in this week, as columns 1–7. `weekdays` stops it at Friday. */
function segment(days: Iso[], from: Iso, to: Iso, weekdays: boolean): Seg {
  const a = from < days[0]! ? days[0]! : from;
  const end = weekdays ? days[4]! : days[6]!;
  const b = to > end ? end : to;
  return a > b ? null : { start: days.indexOf(a) + 1, end: days.indexOf(b) + 1 };
}

function MarkLayer({ marks, tight }: { marks: WeekMark[]; tight?: boolean }) {
  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-x-0 top-9 grid grid-flow-row-dense grid-cols-7',
        tight ? 'gap-y-0.5' : 'gap-y-1',
      )}
    >
      {marks.map((m) => (
        <div
          key={m.key}
          className="min-w-0 px-1.5"
          style={{ gridColumn: `${m.start} / span ${m.span}` }}
        >
          {m.node}
        </div>
      ))}
    </div>
  );
}

/** "Vacation · Mon 14 – Fri 18 Dec · 5 days", or for a swap "Swap" over "Fri 4 Dec off, work Sat 5 Dec". */
export function describe(e: Entry, entries: Entry[]): { title: string; sub: string } {
  if (e.kind === 'vacation')
    return {
      title: leaveLabel(e),
      sub: `${fmtSpan(e.from, e.to)} · ${plural(workingDays(e.from, e.to), 'day')}`,
    };
  return {
    title: 'Day off',
    sub: swapWords(entries.filter((x) => x.group === e.group)).join('; '),
  };
}
export const pairOf = (e: SwapDay, entries: Entry[]) =>
  e.pair ? (entries.find((x) => x.id === e.pair) as SwapDay | undefined) : undefined;
/** My mark on day `d`, if any (a vacation marks Mon–Fri only); `skipGroup` = the booking being changed. */
export const ownAt = (mine: Entry[], d: Iso, skipGroup?: string | null) =>
  mine.find(
    (e) =>
      e.group !== skipGroup &&
      (e.kind === 'vacation' ? d >= e.from && d <= e.to && !isWeekend(d) : e.day === d),
  );

const workWord = (d: Iso) => (d <= TODAY ? 'worked' : 'work');
/** A swap in plain words, one line per pair: "Fri 4 Dec off, work Sat 5 Dec" ("worked" once that day has passed). */
export function swapWords(list: Entry[]): string[] {
  const halves = list
    .filter((e): e is SwapDay => e.kind !== 'vacation')
    .sort((a, b) => (a.day < b.day ? -1 : 1));
  const out: string[] = [];
  const done = new Set<string>();
  for (const o of halves.filter((e) => e.kind === 'off')) {
    const w = pairOf(o, list);
    if (w) done.add(w.id);
    out.push(
      w ? `${fmtDay(o.day)} off, ${workWord(w.day)} ${fmtDay(w.day)}` : `${fmtDay(o.day)} off`,
    );
  }
  for (const w of halves)
    if (w.kind === 'work' && !done.has(w.id))
      out.push(`${workWord(w.day) === 'work' ? 'Work' : 'Worked'} ${fmtDay(w.day)}`);
  return out;
}
/** One letter per swap of mine, A, B, C… in date order: the same letter sits on both days of the pair and beside it in the list. */
export function swapTags(mine: Entry[]): Partial<Record<string, string>> {
  const first = new Map<string, Iso>();
  for (const e of mine)
    if (e.kind !== 'vacation' && (!first.has(e.group) || e.day < first.get(e.group)!))
      first.set(e.group, e.day);
  return Object.fromEntries(
    [...first]
      .sort((a, b) => (a[1] < b[1] ? -1 : 1))
      .map(([g], i) => [g, String.fromCharCode(65 + (i % 26))]),
  );
}
/** The pair's letter, drawn the same on both halves (on the filled day off and on the hollow day worked). */
export function SwapTag({ letter }: { letter?: string }) {
  if (!letter) return null;
  return (
    <span
      className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-card px-1 text-micro font-bold leading-none"
      style={{
        color: `color-mix(in srgb, ${SWAP} 70%, var(--text-primary))`,
        // A soft ring, not a frame: the letter's circle reads on a white row, a soft bar and a full one alike.
        boxShadow: `0 0 0 1px color-mix(in srgb, ${SWAP} 40%, transparent)`,
      }}
    >
      {letter}
    </span>
  );
}
/** One booking (all entries of a group) in words: `title` "Vacation" / "Swap", `detail` its days. */
export function bookingLabel(list: Entry[]): { title: string; detail: string } {
  const v = list.find((e) => e.kind === 'vacation');
  if (v?.kind === 'vacation') return { title: leaveLabel(v), detail: fmtRange(v.from, v.to) };
  return { title: 'Day off', detail: swapWords(list).join('; ') };
}
/** What a toast says: "Vacation 14–18 Dec marked", "Day off marked: Fri 4 Dec off, work Sat 5 Dec". */
export const said = (list: Entry[], verb: string) => {
  const b = bookingLabel(list);
  return list.some((e) => e.kind === 'vacation')
    ? `${b.title} ${b.detail} ${verb}`
    : `${b.title} ${verb}: ${b.detail}`;
};

/**
 * One week of marks: mine first, then my teammates'. A vacation is one bar Mon–Fri. Each half of a swap is a one-day bar — the day off filled, the
 * day worked hollow — carrying the pair's letter; pointing at either lights up both (and the row in the list beside).
 */
function WeekMarks({
  days,
  entries,
  tags,
  hot,
  onHot,
  onMark,
  dimGroup,
}: {
  days: Iso[];
  entries: Entry[];
  tags: Partial<Record<string, string>>;
  hot?: string | null;
  onHot?: (group: string | null) => void;
  onMark?: (e: Entry) => void;
  dimGroup?: string | null;
}) {
  const { me, people, leaveTypes } = useTimeOff();
  const col = (d: Iso) => days.indexOf(d) + 1;
  const clip = (from: Iso, to: Iso) => segment(days, from, to, true);
  const mine = entries.filter((e) => e.person === me);
  const hit = (e: Entry, day: Iso, node: ReactNode) => {
    const lit = hot === e.group;
    const cls = cn(
      'block w-full min-w-0 rounded-full text-left transition-[opacity,box-shadow] duration-150 ease-out',
      (dimGroup === e.group || (hot && !lit)) && 'bg-card',
      lit && 'ring-2 ring-offset-1 ring-offset-[var(--bg-card)]',
      lit && (e.kind === 'vacation' ? 'ring-[var(--c2)]' : 'ring-[var(--c5)]'),
    );
    // Faded on a solid card (the wrapper), so a dimmed bar never shows the grid lines through it.
    node = (
      <span
        className={cn('block', dimGroup === e.group ? 'opacity-40' : hot && !lit && 'opacity-50')}
      >
        {node}
      </span>
    );
    return onMark ? (
      <button
        key={e.id}
        type="button"
        data-mark={e.id}
        data-group={e.group}
        aria-label={`${describe(e, mine).title}, ${fmtDay(day)}`}
        className={cn(cls, 'pointer-events-auto cursor-pointer')}
        onPointerEnter={() => onHot?.(e.group)}
        onPointerLeave={() => onHot?.(null)}
        onClick={() => onMark(e)}
      >
        {node}
      </button>
    ) : (
      <span key={e.id} data-group={e.group} className={cls}>
        {node}
      </span>
    );
  };
  const marks: WeekMark[] = [];
  for (const e of mine) {
    if (e.kind === 'vacation') {
      const s = clip(e.from, e.to);
      if (!s) continue;
      // A narrow single-day bar keeps its name and carries the half at its end, so "Vacation" is not cut to "Vacatio…".
      const bar = (
        <Bar color={leaveColor(leaveOf(e))} pending={e.status === 'pending'} title={e.status === 'pending' ? `${leaveLabel(e, leaveTypes)}, waiting for approval` : undefined} end={e.half ? (e.half === 'am' ? 'AM' : 'PM') : undefined}>
          {leaveLabel(e, leaveTypes, false)}
        </Bar>
      );
      marks.push({
        key: e.id,
        start: s.start,
        span: s.end - s.start + 1,
        node: hit(e, days[s.start - 1]!, bar),
      });
    } else if (col(e.day) > 0) {
      const text = e.kind === 'off' ? 'Day off' : e.day <= TODAY ? 'Worked' : 'Work day';
      const bar = (
        <Bar
          color={SWAP}
          pending={e.status === 'pending'}
          outline={e.kind === 'work'}
          className="pr-1"
          end={<SwapTag letter={tags[e.group]} />}
        >
          {/* A phone's day is too narrow for words: there the bar keeps its fill (off) or outline (worked) and the letter. */}
          <span className="max-lg:hidden">{text}</span>
        </Bar>
      );
      marks.push({ key: e.id, start: col(e.day), span: 1, node: hit(e, e.day, bar) });
    }
  }
  // Teammates under my own marks, paler, with who and what: "Olena · Vacation", "Ilya · Day off". Days worked are not time away.
  for (const p of people) {
    if (p.id === me) continue;
    for (const e of entries) {
      if (e.person !== p.id || e.kind === 'work') continue;
      const [from, to] = span(e);
      const s = clip(from, to);
      if (!s) continue;
      const kind = e.kind === 'vacation' ? leaveLabel(e, leaveTypes) : 'Day off';
      marks.push({
        key: e.id,
        start: s.start,
        span: s.end - s.start + 1,
        node: (
          <span className={cn('block rounded-full', hot && 'bg-card')}>
            <Bar
              soft
              pending={e.status === 'pending'}
              color={personColor(people, me, p.id)}
              className={cn('h-5 font-medium transition-opacity', hot && 'opacity-50')}
              title={`${p.name} · ${kind}, ${fmtRange(from, to)}${e.status === 'pending' ? ' (waiting for approval)' : ''}`}
            >
              <span className="font-semibold">{p.name}</span> · {kind}
            </Bar>
          </span>
        ),
      });
    }
  }
  return <MarkLayer marks={marks} />;
}

// ---- cards pinned to the calendar ------------------------------------------------------------------------------

/**
 * A card pinned to something on the calendar (`anchor`, a selector inside `container`): just above it, or just below when
 * there is no room above — never over it, so the day or bar it belongs to stays in sight. Hidden while the anchor is not on
 * screen. `onClose` = it closes on Escape and on a press outside it.
 */
export function Pinned({
  container,
  within,
  anchor,
  label,
  onClose,
  className,
  children,
}: {
  container: RefObject<HTMLDivElement | null>;
  /** The area it should stay inside when choosing above or below (the visible weeks); the container when absent. */
  within?: RefObject<HTMLDivElement | null>;
  anchor: string;
  label: string;
  onClose?: () => void;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  // Every render: the range it follows can grow at any time. Settles at once, because an unchanged spot is not set again.
  useLayoutEffect(() => {
    const box = container.current?.getBoundingClientRect();
    const el = container.current?.querySelector<HTMLElement>(anchor)?.getBoundingClientRect();
    const me = ref.current;
    if (!box || !el || !me) return setAt((p) => (p === null ? p : null));
    const left = Math.round(
      Math.max(
        8,
        Math.min(
          el.left + el.width / 2 - box.left - me.offsetWidth / 2,
          box.width - me.offsetWidth - 8,
        ),
      ),
    );
    const area = (within ?? container).current?.getBoundingClientRect() ?? box;
    const fitsAbove = el.top - me.offsetHeight - 6 >= area.top;
    const fitsBelow = el.bottom + me.offsetHeight + 6 <= area.bottom;
    const top = Math.round(
      fitsAbove || !fitsBelow ? el.top - box.top - me.offsetHeight - 6 : el.bottom - box.top + 6,
    );
    setAt((p) => (p && p.left === left && p.top === top ? p : { left, top }));
  });
  useEffect(() => {
    if (!onClose) return;
    ref.current
      ?.querySelector<HTMLElement>('button:not(:disabled)')
      ?.focus({ preventScroll: true });
    const out = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('pointerdown', out);
    window.addEventListener('keydown', esc);
    return () => (
      window.removeEventListener('pointerdown', out),
      window.removeEventListener('keydown', esc)
    );
  }, [onClose]);
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      className={cn(
        'absolute z-[var(--z-popover)] flex w-80 max-w-full flex-col gap-3 rounded-2xl border border-[color-mix(in_srgb,var(--border-strong)_70%,transparent)] bg-card p-4 shadow-[0_12px_32px_-8px_rgb(0_0_0/0.22),0_2px_6px_rgb(0_0_0/0.06)] animate-[quill-fade-in_180ms_ease-out] motion-reduce:animate-none',
        className,
      )}
      style={at ?? { left: 0, top: 0, visibility: 'hidden' }}
    >
      {children}
    </div>
  );
}

/** What one of my marks is, in words, with "Change dates" and "Remove". Remove takes a day off with its day worked. */
export function MarkPopover({
  entry,
  entries,
  container,
  onChange,
  commit,
  onClose,
}: {
  entry: Entry;
  entries: Entry[];
  container: RefObject<HTMLDivElement | null>;
  onChange: () => void;
  commit: (next: Entry[], message: string) => void;
  onClose: () => void;
}) {
  const { me } = useTimeOff();
  const d = describe(entry, entries);
  const tag =
    entry.kind !== 'vacation'
      ? swapTags(entries.filter((e) => e.person === me))[entry.group]
      : undefined;
  const ids = entry.kind === 'vacation' || !entry.pair ? [entry.id] : [entry.id, entry.pair];
  return (
    <Pinned
      container={container}
      anchor={`[data-mark="${entry.id}"]`}
      label={d.title}
      onClose={onClose}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="mt-1.5 h-3 w-3 shrink-0 rounded-full"
          style={{ background: entry.kind === 'vacation' ? leaveColor(leaveOf(entry)) : SWAP }}
        />
        <div className="min-w-0 flex-1">
          <p className="text-title font-semibold text-ink">{d.title}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-body text-ink-secondary">
            {tag && <SwapTag letter={tag} />}
            {d.sub}
          </p>
          {entry.status === 'pending' && (
            <p data-testid="pending-note" className="mt-0.5 text-body text-ink-secondary">
              Pending: waiting for {entry.kind === 'vacation' && entry.approver ? entry.approver.name : 'an admin'}. It is not counted yet.
            </p>
          )}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Button variant="secondary" onClick={onChange} className={SOFT_BTN}>
          Change dates
        </Button>
        <Button
          variant="destructive"
          onClick={() => (
            commit(
              without(entries, ids),
              said(
                entries.filter((e) => ids.includes(e.id)),
                'removed',
              ),
            ),
            onClose()
          )}
          className={SOFT_BTN}
        >
          {entry.status === 'pending' ? 'Withdraw' : 'Remove'}
        </Button>
      </div>
    </Pinned>
  );
}
