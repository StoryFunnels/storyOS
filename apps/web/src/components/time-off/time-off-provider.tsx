// Time off (ticket #1583) — the one place the page's context is built from a read of the calendar: my own terms for the years
// around today, the named leave types, and what my approver asks for. Every Time off page reads it through useTimeOff().
'use client';

import { useMemo, type ReactNode } from 'react';
import type { TimeOffCalendar } from '@storyos/schemas';
import { YEAR } from './model';
import { useLeaveTypes, usePersonTermsYears } from '@/lib/time-off-terms-api';
import { DEFAULT_TERMS_CONTEXT, NO_APPROVAL, TimeOffContext, type TimeOffContextValue, peopleOf } from './time-off-data';

export function TimeOffProvider({ ws, data, children }: { ws: string; data: TimeOffCalendar; children: ReactNode }) {
  const people = useMemo(() => peopleOf(data), [data]);
  const years = [YEAR - 1, YEAR, YEAR + 1];
  const mine = usePersonTermsYears(ws, data.me, years);
  const types = useLeaveTypes(ws);
  const approval = useMemo(() => ({ requires: data.requires_approval ?? NO_APPROVAL.requires, approverName: data.approver_name ?? null }), [data.requires_approval, data.approver_name]);
  const mineKey = mine.map((q) => q.dataUpdatedAt).join(',');
  const ctx = useMemo<TimeOffContextValue>(() => {
    const ok = mine.map((q) => q.data).filter((d): d is NonNullable<typeof d> => Boolean(d));
    const own = ok.find((_, i) => years[i] === YEAR) ?? ok[0];
    if (!own) return { me: data.me, people, ...DEFAULT_TERMS_CONTEXT, leaveTypes: types.data?.custom ?? [], approval };
    const t = own.terms;
    const holidays = new Set(ok.flatMap((d) => (d.holidays ?? []).map((h) => h.date)));
    const holidayNames = Object.fromEntries(ok.flatMap((d) => (d.holidays ?? []).map((h) => [h.date, h.name] as const)));
    const extra = own.extra_days.filter((e) => e.year === YEAR);
    return {
      me: data.me, people,
      counting: { weekdays: t.working_weekdays, holidays },
      allowance: t.allowance_days + extra.reduce((n, e) => n + e.days, 0),
      terms: t, extraDays: extra, leaveTypes: types.data?.custom ?? [], holidayNames, isDefault: own.is_default,
      approval,
    };
  }, [data.me, people, mineKey, types.data, approval]);
  return <TimeOffContext.Provider value={ctx}>{children}</TimeOffContext.Provider>;
}
