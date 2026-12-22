'use client';

import { useState } from 'react';
import { MenuSelect, type MenuOption } from '@/components/ui/menu-select';
import { timeOptions } from '@/lib/my-work-email';
import {
  DEFAULT_RECURRENCE_FORM,
  REPEAT_LABELS,
  WEEKDAY_LABELS,
  buildRecurrence,
  type RecurrenceFormState,
  type RecurrenceKind,
  type SourceRecurrence,
} from '@/lib/source-recurrence';

const KIND_OPTIONS: MenuOption[] = (Object.keys(REPEAT_LABELS) as RecurrenceKind[]).map((k) => ({ value: k, label: REPEAT_LABELS[k] }));
const DAY_OPTIONS: MenuOption[] = WEEKDAY_LABELS.map((label, i) => ({ value: String(i), label }));

/** Minutes past the hour, every five; a value outside the grid (a schedule set elsewhere) is kept so the menu can show it. */
function minuteOptions(current: number): MenuOption[] {
  const all = new Set<number>([...Array.from({ length: 12 }, (_, i) => i * 5), current]);
  return [...all].sort((a, b) => a - b).map((m) => ({ value: String(m), label: `:${String(m).padStart(2, '0')}` }));
}

/**
 * Ticket #1470 — the schedule picker (every hour / day / week, at a UTC wall-clock slot) as its own component, for a surface that is
 * not the Sources dialog. Settings draws no native select and no native time input (ruling on ticket #1191), so every choice is the
 * shared MenuSelect, with the half-hour list "Email me my work" already uses. The Sources dialog draws the same choice with native controls
 * (ScheduleFields in sources-dialog.tsx), to match the rest of that dialog.
 */
export function RecurrencePicker({ onChange }: { onChange: (recurrence: SourceRecurrence) => void }) {
  const [form, setForm] = useState<RecurrenceFormState>(DEFAULT_RECURRENCE_FORM);
  function update(patch: Partial<RecurrenceFormState>) {
    const next = { ...form, ...patch };
    setForm(next);
    onChange(buildRecurrence(next));
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <MenuSelect label="How often" value={form.kind} options={KIND_OPTIONS} onChange={(v) => update({ kind: v as RecurrenceKind })} align="start" className="h-9 min-w-[8rem]" />
      {form.kind === 'weekly' && (
        <>
          <span className="text-label text-muted">on</span>
          <MenuSelect label="Day of week" value={String(form.weekday)} options={DAY_OPTIONS} onChange={(v) => update({ weekday: Number(v) })} align="start" className="h-9 min-w-[7rem]" />
        </>
      )}
      {(form.kind === 'daily' || form.kind === 'weekly') && (
        <>
          <span className="text-label text-muted">at</span>
          <MenuSelect label="Time of day" value={form.timeOfDay} options={timeOptions(form.timeOfDay)} onChange={(v) => update({ timeOfDay: v })} align="start" className="h-9 min-w-[5rem]" />
          <span className="text-label text-muted">UTC</span>
        </>
      )}
      {form.kind === 'hourly' && (
        <>
          <span className="text-label text-muted">at minute</span>
          <MenuSelect label="Minute past the hour" value={String(form.minute)} options={minuteOptions(form.minute)} onChange={(v) => update({ minute: Number(v) })} align="start" className="h-9 min-w-[4.5rem]" />
        </>
      )}
    </div>
  );
}
