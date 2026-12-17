// Time off (ticket #1433, Dara's mock 1): one person's Time off terms and balance, set by an admin on one Save.
// The balance is the server's number; this panel only draws it and edits the terms through one PATCH of what changed.
'use client';

import { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import type { TimeOffCountry } from '@storyos/schemas';
import { apiErrorMessage } from '@/lib/api';
import { formatDayLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { SettingsBox, SettingsRow } from '@/components/settings/settings-chrome';
import { SaveBar } from '@/components/access/save-bar';
import { usePeople } from '@/lib/teams-api';
import { useWorkspace } from '@/lib/queries';
import { useHolidayPresets, usePersonBalance, usePersonTerms, useTermsMutations, useWorkspaceTerms } from '@/lib/time-off-terms-api';
import { COUNTRY_FLAG, COUNTRY_NAME, changeCount, draftOf, termsPatch, weekdaysWord, type TermsDraft } from '@/lib/time-off-terms-model';

const YEAR = new Date().getFullYear();
const WEEKDAY_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
/** "+3" / "−2", and a plain "0" for nothing (never "+0"). */
const signed = (n: number) => (n === 0 ? '0' : `${n > 0 ? '+' : '−'}${num(Math.abs(n))}`);
/** `2026-06-05` → "Jun 5" in the viewer's own order (the shared day label): a calendar day, so UTC keeps it from moving. */
const dayLabel = (iso: string) => formatDayLabel(new Date(`${iso}T00:00:00Z`), 'monthDay', { utc: true });

export function PersonTermsPanel({ ws, userId, name }: { ws: string; userId: string; name: string }) {
  const first = name.split(' ')[0]!;
  const terms = usePersonTerms(ws, userId, YEAR);
  const workspace = useWorkspaceTerms(ws);
  const presets = useHolidayPresets(ws);
  const balance = usePersonBalance(ws, userId, YEAR);
  const { save, addExtra, removeExtra } = useTermsMutations(ws, userId);
  const [edit, setEdit] = useState<TermsDraft | null>(null);
  // The approver row only means something while approvals are on (ticket #1436); the others can pick from every active person but this one.
  const approvalsOn = (useWorkspace(ws).data?.settings as Record<string, unknown> | undefined)?.['time_off_approvals'] === true;
  const people = usePeople(ws);

  const server = terms.data?.terms;
  const draft = edit ?? (server ? draftOf(server) : null);

  // The holiday list shown: the country's days for this year, minus the removed, plus the added (display only; the server counts).
  const days = useMemo(() => {
    if (!draft) return [];
    const preset = (presets.data ?? []).find((p) => p.country === draft.country);
    const fromPreset = (preset?.holidays ?? []).filter((h) => h.date.startsWith(String(YEAR))).map((h) => ({ date: h.date, name: h.name, state: draft.removed.includes(h.date) ? ('removed' as const) : ('preset' as const) }));
    const added = draft.added.filter((h) => h.date.startsWith(String(YEAR))).map((h) => ({ date: h.date, name: h.name ?? 'Added day', state: 'added' as const }));
    return [...fromPreset, ...added].sort((a, b) => a.date.localeCompare(b.date));
  }, [draft, presets.data]);

  if (terms.isPending || presets.isPending || balance.isPending) return <p className="text-body text-muted">Loading…</p>;
  if (terms.isError || !server || !draft || !terms.data) return <p role="alert" className="text-body text-error">Could not load Time off settings. Try again in a moment.</p>;

  const set = (patch: Partial<TermsDraft>) => setEdit({ ...draft, ...patch });
  const count = changeCount(server, draft);
  const countedHolidays = days.filter((d) => d.state !== 'removed' && workingDay(d.date, draft.weekdays)).length;
  const extraYear = terms.data.extra_days.filter((e) => e.year === YEAR);
  const extraTotal = extraYear.reduce((n, e) => n + e.days, 0);
  const carried = balance.data?.carried_over ?? 0;
  const left = balance.data?.days_left ?? server.allowance_days + carried + extraTotal;
  const taken = server.allowance_days + carried + extraTotal - left;
  // Ticket #1457: the server splits the year's vacation into used (before today) and booked (from today). Absent = not this viewer's to see.
  const split = balance.data?.used !== undefined && balance.data?.booked !== undefined ? { used: balance.data.used, booked: balance.data.booked } : null;
  const minus = (n: number) => (n === 0 ? '0' : `−${num(n)}`);
  const wsCountry = workspace.data?.terms.country;

  const onSave = () =>
    save.mutate(termsPatch(server, draft), {
      onSuccess: () => {
        setEdit(null);
        toast.success(`Saved ${count} ${count === 1 ? 'change' : 'changes'}`);
      },
      onError: (e) => toast.error(apiErrorMessage(e, 'Could not save. Nothing changed.')),
    });

  return (
    <>
      <SettingsBox title={`${YEAR} balance`} aside="Holidays are not counted">
        <dl className={cn('grid grid-cols-2', split ? 'sm:grid-cols-6' : 'sm:grid-cols-5')}>
          <Cell label="Allowance" value={num(server.allowance_days)} />
          <Cell label={`Carried over from ${YEAR - 1}`} value={signed(carried)} />
          <Cell label="Extra days" value={signed(extraTotal)} />
          {split ? (
            <>
              <Cell label="Used" value={minus(split.used)} />
              <Cell label="Booked" value={minus(split.booked)} />
            </>
          ) : (
            <Cell label="Taken & booked" value={minus(taken)} />
          )}
          <Cell label="Left" value={num(left)} tone={left < 0 ? 'warn' : 'good'} />
        </dl>
        <p className="border-t border-border-default px-3.5 py-2.5 text-label text-muted" data-testid="balance-explained">
          {num(server.allowance_days)} + {num(carried)} carried{extraTotal ? ` + ${num(extraTotal)} extra${extraYear[0]?.note ? ` (${extraYear.map((e) => e.note).filter(Boolean).join(', ')})` : ''}` : ''} {split ? <>− {num(split.used)} − {num(split.booked)}</> : <>− {num(taken)} taken</>} = {num(left)} days.
          {draft.country ? ` ${countedHolidays} public ${countedHolidays === 1 ? 'holiday' : 'holidays'} (${COUNTRY_NAME[draft.country]}) fall on working days and are not counted.` : ' No holiday list is set, so every working day counts.'}
        </p>
      </SettingsBox>

      <h2 className="mt-1 text-body font-semibold text-ink">Settings <span className="font-normal text-muted">· only admins can change these</span></h2>
      <SettingsBox>
        <SettingsRow
          title="Public holidays"
          description={`Shown on ${first}'s calendar row and never taken from their allowance. Workspace default: ${wsCountry ? COUNTRY_NAME[wsCountry] : 'none'}.`}
          inlineControls
        >
          <Select aria-label="Holiday list" size="sm" value={draft.country ?? ''} onChange={(e) => set({ country: (e.target.value || null) as TimeOffCountry | null, removed: [] })}>
            <option value="">None</option>
            {(presets.data ?? []).map((p) => <option key={p.country} value={p.country}>{COUNTRY_FLAG[p.country]} {COUNTRY_NAME[p.country]}</option>)}
          </Select>
        </SettingsRow>
        <div className="border-t border-border-default px-3.5 py-2.5">
          <p className="mb-2 text-label text-muted">
            {YEAR} · {countedHolidays} days on working days ·{' '}
            <AddDay onAdd={(date, name) => set({ added: [...draft.added.filter((a) => a.date !== date), { date, name: name || undefined }], removed: draft.removed.filter((r) => r !== date) })} />
          </p>
          {days.length === 0 ? (
            <p className="text-label text-muted">{draft.country ? 'This list has no days for this year.' : 'Pick a country to list its public holidays, or add days one by one.'}</p>
          ) : (
            <ul className="flex flex-wrap gap-1.5">
              {days.map((d) => (
                <li key={`${d.state}-${d.date}`} className={cn('inline-flex items-center gap-1 rounded-[var(--radius-control)] px-2 py-1 text-label', d.state === 'added' ? 'bg-warning/15 text-warning-text' : 'bg-hover text-ink-secondary', d.state === 'removed' && 'text-faint line-through')}>
                  {dayLabel(d.date)} · {d.name}{d.state === 'added' ? ' (added)' : ''}
                  <button
                    type="button"
                    aria-label={d.state === 'removed' ? `Put back ${d.name}` : `Remove ${d.name}`}
                    className="rounded p-0.5 hover:bg-active"
                    onClick={() =>
                      d.state === 'added'
                        ? set({ added: draft.added.filter((a) => a.date !== d.date) })
                        : set({ removed: d.state === 'removed' ? draft.removed.filter((r) => r !== d.date) : [...draft.removed, d.date] })
                    }
                  >
                    {d.state === 'removed' ? <Plus className="h-3 w-3" aria-hidden /> : <X className="h-3 w-3" aria-hidden />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <SettingsRow title="Annual allowance" description={`Working days per year. Workspace default is ${num(workspace.data?.terms.allowance_days ?? 24)}.`} inlineControls>
          <span className="flex items-center gap-2 text-label text-muted">
            <Input aria-label="Annual allowance in days" type="number" min={0} max={366} step={0.5} className="h-8 w-20 text-right" value={draft.allowance} onChange={(e) => set({ allowance: Number(e.target.value) })} /> days
          </span>
        </SettingsRow>
        <SettingsRow title="Extra days" description="One-off days on top of the allowance, with a reason." inlineControls>
          <span className="flex flex-wrap items-center justify-end gap-1.5">
            {extraYear.map((e) => (
              <span key={e.id} className="inline-flex items-center gap-1 rounded-[var(--radius-control)] bg-hover px-2 py-1 text-label text-ink-secondary">
                {signed(e.days)}{e.note ? ` · ${e.note}` : ''}
                <button type="button" aria-label={`Remove ${signed(e.days)} extra days`} className="rounded p-0.5 hover:bg-active" onClick={() => removeExtra.mutate(e.id, { onError: (err) => toast.error(apiErrorMessage(err, 'Could not remove')) })}><X className="h-3 w-3" aria-hidden /></button>
              </span>
            ))}
            <AddExtra onAdd={(days, note) => addExtra.mutate({ year: YEAR, days, note: note || undefined }, { onSuccess: () => toast.success('Extra days added'), onError: (err) => toast.error(apiErrorMessage(err, 'Could not add the days')) })} />
          </span>
        </SettingsRow>
        <SettingsRow title="Working days" description="Time off only counts on these days. Use for part-time." inlineControls>
          <span className="flex gap-1" role="group" aria-label="Working days">
            {WEEKDAY_LETTERS.map((l, i) => {
              const day = i + 1;
              const on = draft.weekdays.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={on}
                  aria-label={['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][i]}
                  className={cn('grid h-8 w-8 place-items-center rounded-[var(--radius-control)] border text-label font-semibold', on ? 'border-transparent bg-primary text-[var(--text-on-dark)]' : 'border-border-default text-muted hover:bg-hover')}
                  onClick={() => set({ weekdays: on ? draft.weekdays.filter((d) => d !== day) : [...draft.weekdays, day].sort((a, b) => a - b) })}
                >
                  {l}
                </button>
              );
            })}
          </span>
        </SettingsRow>
        {approvalsOn && (
          <SettingsRow title="Approver" description="Decides this person's time off. Nobody picked: it counts as soon as it is added.">
            <Select aria-label="Approver" size="sm" value={draft.approver ?? ''} onChange={(e) => set({ approver: e.target.value || null })}>
              <option value="">Nobody (auto-approved)</option>
              {(people.data ?? []).filter((p) => p.id !== userId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </SettingsRow>
        )}
        <SettingsRow title="Carry over" description="Days left on 31 Dec move to next year." inlineControls>
          <Switch aria-label="Carry over" checked={draft.carryOver} onCheckedChange={(v) => set({ carryOver: v })} />
        </SettingsRow>
      </SettingsBox>
      <p className="text-label text-muted">Working week: {weekdaysWord(draft.weekdays)}. {terms.data.is_default && count === 0 ? 'Nothing is set for this person, so they have the workspace default.' : ''}</p>
      <SaveBar count={draft.weekdays.length === 0 ? 0 : count} saving={save.isPending} onDiscard={() => setEdit(null)} onSave={onSave} />
      {draft.weekdays.length === 0 && <p role="alert" className="text-label text-error">Pick at least one working day.</p>}
    </>
  );
}

/** Is `iso` (a YYYY-MM-DD day) on one of the person's working weekdays (ISO 1 = Monday)? Display only: the server counts. */
function workingDay(iso: string, weekdays: number[]): boolean {
  const js = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return weekdays.includes(js === 0 ? 7 : js);
}

function Cell({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'warn' }) {
  return (
    <div className="border-b border-r border-border-default px-3.5 py-2.5 last:border-r-0 sm:border-b-0">
      <dt className="text-label text-muted">{label}</dt>
      <dd className={cn('mt-1 text-[22px] font-bold tabular-nums', tone === 'good' ? 'text-success-text' : tone === 'warn' ? 'text-warning-text' : 'text-ink')}>{value}</dd>
    </div>
  );
}

function AddDay({ onAdd }: { onAdd: (date: string, name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><button type="button" className="inline-flex items-center gap-0.5 font-semibold text-primary-text hover:underline"><Plus className="h-3 w-3" aria-hidden /> Add a day</button></PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-3">
        <div className="flex flex-col gap-2">
          <label className="text-label font-semibold text-ink">Date<Input type="date" className="mt-1" value={date} onChange={(e) => setDate(e.target.value)} /></label>
          <label className="text-label font-semibold text-ink">Name <span className="font-normal text-muted">· optional</span><Input className="mt-1" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Studio day" /></label>
          <Button disabled={!date} onClick={() => { onAdd(date, name.trim()); setDate(''); setName(''); setOpen(false); }}>Add day</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function AddExtra({ onAdd }: { onAdd: (days: number, note: string) => void }) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState('');
  const [note, setNote] = useState('');
  const n = Number(days);
  const valid = days !== '' && Number.isFinite(n) && n !== 0 && Number.isInteger(n * 2);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><button type="button" className="inline-flex items-center gap-0.5 text-label font-semibold text-primary-text hover:underline"><Plus className="h-3 w-3" aria-hidden /> Add</button></PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-3">
        <div className="flex flex-col gap-2">
          <label className="text-label font-semibold text-ink">Days <span className="font-normal text-muted">· negative takes days away</span><Input type="number" step={0.5} className="mt-1" value={days} onChange={(e) => setDays(e.target.value)} /></label>
          <label className="text-label font-semibold text-ink">Reason<Input className="mt-1" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Overtime, Oct" /></label>
          <Button disabled={!valid} onClick={() => { onAdd(n, note.trim()); setDays(''); setNote(''); setOpen(false); }}>Add days</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
