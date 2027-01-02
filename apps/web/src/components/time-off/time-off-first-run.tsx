// Time off (ticket #1583, Dara's design) — the first-run setup an admin meets while Time off is still off: four short steps, and the last
// one turns it on. The answers are held until then (every Time off route refuses while the feature is off) and written together.
'use client';

import { useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import type { TimeOffCountry } from '@storyos/schemas';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { apiErrorMessage } from '@/lib/api';
import { useSidebarMutations } from '@/lib/queries';
import { usePeople } from '@/lib/teams-api';
import { applyFirstRunTerms } from '@/lib/time-off-terms-api';
import { COUNTRY_NAME } from '@/lib/time-off-terms-model';
import { FIRST_RUN_DEFAULT, allowanceValid, planOf, stepReady, stepSummary, type FirstRun } from './first-run-model';

const COUNTRIES = Object.keys(COUNTRY_NAME) as TimeOffCountry[];
const TITLES = ['How many days a year', 'Which public holidays', 'Does time off need approval', 'Turn it on'];

export function TimeOffFirstRun() {
  const { ws } = useParams<{ ws: string }>();
  const router = useRouter();
  const { updateWorkspace } = useSidebarMutations(ws);
  const people = (usePeople(ws).data ?? []).filter((p) => p.role !== 'guest');
  const [step, setStep] = useState(0);
  const [d, setD] = useState<FirstRun>(FIRST_RUN_DEFAULT);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<FirstRun>) => setD({ ...d, ...p });
  const approverName = people.find((p) => p.id === d.approverId)?.name ?? null;
  const next = (i: number) => (i === 0 && !allowanceValid(d.allowance) ? undefined : setStep(i));

  const turnOn = async () => {
    setBusy(true);
    const plan = planOf(d, people.map((p) => p.id));
    try {
      await updateWorkspace.mutateAsync(plan.workspace);
      await applyFirstRunTerms(ws, plan.terms, plan.approverFor, d.approverId);
      toast.success('Time off is on. Everyone can see it in the sidebar now.');
      router.push(`/w/${ws}/time-off`);
    } catch (e) {
      toast.error(apiErrorMessage(e, 'Could not finish the setup. The rest is unchanged.'));
      setBusy(false);
    }
  };

  const body = [
    <div key="0" className="flex flex-col gap-3">
      <span className="flex items-center gap-2 text-body text-muted">
        <Input aria-label="Days a year" type="number" min={0} max={366} step={0.5} className="w-24" value={Number.isNaN(d.allowance) ? '' : d.allowance} onChange={(e) => set({ allowance: e.target.value === '' ? Number.NaN : Number(e.target.value) })} />
        days for everyone
      </span>
      <span className="flex items-center gap-2 text-body text-ink">
        <Switch aria-label="Carry over unused days" checked={d.carryOver} onCheckedChange={(v) => set({ carryOver: v })} /> Carry over unused days
      </span>
      <p className="text-label text-muted">You can give one person a different number later, for part-time or extra days.</p>
      {!allowanceValid(d.allowance) && <p role="alert" className="text-label text-error">The allowance is a number of days, in halves at the most (24 or 24.5).</p>}
    </div>,
    <div key="1" className="flex flex-col gap-3">
      <div role="group" aria-label="Public holidays" className="flex flex-wrap gap-2">
        {[...COUNTRIES, null].map((c) => (
          <button key={c ?? 'none'} type="button" aria-pressed={d.countryChosen && d.country === c} onClick={() => set({ country: c, countryChosen: true })} className={cn('rounded-full border px-3 py-1 text-body', d.countryChosen && d.country === c ? 'border-ink bg-hover font-semibold text-ink' : 'border-border-default text-ink-secondary hover:bg-hover')}>
            {c ? COUNTRY_NAME[c] : 'None'}
          </button>
        ))}
      </div>
      <p className="text-label text-muted">{d.countryChosen ? 'They are not counted as days off. People in another country can have their own.' : 'Pick one, or None, to go on.'}</p>
    </div>,
    <div key="2" className="flex flex-col gap-3">
      <div role="group" aria-label="Approval" className="flex flex-wrap gap-2">
        {[[false, 'Not needed: it counts straight away'], [true, 'Yes, someone approves it']].map(([v, label]) => (
          <button key={String(v)} type="button" aria-pressed={d.approvals === v} onClick={() => set({ approvals: v as boolean })} className={cn('rounded-full border px-3 py-1 text-body', d.approvals === v ? 'border-ink bg-hover font-semibold text-ink' : 'border-border-default text-ink-secondary hover:bg-hover')}>{label as string}</button>
        ))}
      </div>
      {d.approvals && (
        <label className="flex flex-wrap items-center gap-2 text-body text-ink">
          Everyone's approver:
          <Select aria-label="Everyone's approver" size="sm" value={d.approverId ?? ''} onChange={(e) => set({ approverId: e.target.value || null })}>
            <option value="">Pick later</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
          <span className="text-label text-muted">You can change it per person after.</span>
        </label>
      )}
    </div>,
    <div key="3" className="flex flex-col gap-3">
      <p className="text-body text-ink">Everyone sees <b>Time off</b> in the sidebar and can take time off. Guests don't see it.</p>
      <div><Button onClick={() => void turnOn()} disabled={busy}>Turn on Time off</Button></div>
    </div>,
  ];

  return (
    <div className="mx-auto max-w-3xl px-4 pb-10 pt-4 sm:px-8">
      <h2 className="text-lg font-semibold text-ink">Set up Time off</h2>
      <p className="mb-4 text-body text-muted">Four short steps. Everything can be changed later in Setup.</p>
      <ol className="flex flex-col gap-3">
        {TITLES.map((title, i) => (
          <li key={title} aria-current={i === step ? 'step' : undefined} className={cn('flex gap-3 rounded-[var(--radius-card)] border bg-card p-4', i === step ? 'border-ink' : 'border-border-default')}>
            <span className={cn('flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-label font-semibold', i <= step ? 'bg-primary text-[var(--text-on-dark)]' : 'bg-hover text-muted')}>{i < step ? '✓' : i + 1}</span>
            <div className="min-w-0 flex-1">
              <p className="text-body font-semibold text-ink">{title}</p>
              {i === step ? (
                <div className="mt-2">
                  {body[i]}
                  {i < 3 && (
                    <div className="mt-3 flex gap-2">
                      <Button onClick={() => next(i + 1)} disabled={!stepReady(i, d)}>Next</Button>
                      {i > 0 && <Button variant="secondary" onClick={() => setStep(i - 1)}>Back</Button>}
                    </div>
                  )}
                  {i === 3 && <div className="mt-2"><Button variant="secondary" onClick={() => setStep(2)}>Back</Button></div>}
                </div>
              ) : i < step ? (
                <p className="text-body text-muted">{stepSummary(i, d, (c) => COUNTRY_NAME[c], approverName)} <button type="button" className="text-primary-text hover:underline" onClick={() => setStep(i)}>Change</button></p>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
