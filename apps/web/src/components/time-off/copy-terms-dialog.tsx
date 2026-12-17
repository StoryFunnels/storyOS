// Time off (ticket #1433, Dara's mock 2): copy another person's Time off settings onto this one. Their days already used and
// booked are untouched; only the settings change. Extra days are personal and never copied.
'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import type { TimeOffTerms } from '@storyos/schemas';
import { apiErrorMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import { fetchTerms, useCopyTerms } from '@/lib/time-off-terms-api';
import { usePeople } from '@/lib/teams-api';
import { COPY_PARTS, COUNTRY_NAME, copyPatch, weekdaysWord, type CopyPart } from '@/lib/time-off-terms-model';
import { useQuery } from '@tanstack/react-query';

const YEAR = new Date().getFullYear();
const PART_LABEL: Record<CopyPart, string> = { holidays: 'Public holidays', allowance: 'Annual allowance', weekdays: 'Working days', carryOver: 'Carry over', approver: 'Approver' };
const partValue = (p: CopyPart, t: TimeOffTerms): string =>
  p === 'holidays' ? `${t.country ? COUNTRY_NAME[t.country] : 'No list'}${t.added_holidays.length ? ` + ${t.added_holidays.length} added` : ''}${t.removed_holidays.length ? `, ${t.removed_holidays.length} removed` : ''}`
  : p === 'allowance' ? `${t.allowance_days} days`
  : p === 'weekdays' ? weekdaysWord(t.working_weekdays)
  : p === 'approver' ? (t.approver_id ? 'Set' : 'None')
  : t.carry_over ? 'Yes' : 'No';

export function CopyTermsDialog({ ws, userId, name }: { ws: string; userId: string; name: string }) {
  const first = name.split(' ')[0]!;
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [parts, setParts] = useState<CopyPart[]>(COPY_PARTS);
  const people = usePeople(ws);
  const copy = useCopyTerms(ws);
  const source = useQuery({ queryKey: ['time-off-terms', ws, 'copy-source', from, YEAR], enabled: open && from !== '', queryFn: () => fetchTerms(ws, from, YEAR) });
  const others = (people.data ?? []).filter((p) => p.id !== userId);
  const t = source.data?.terms;

  const run = () => {
    if (!t) return;
    copy.mutate(
      { to: userId, patch: copyPatch(t, parts) },
      {
        onSuccess: () => {
          toast.success(`Copied ${source.data?.name.split(' ')[0]}'s settings to ${first}`);
          setOpen(false);
        },
        onError: (e) => toast.error(apiErrorMessage(e, 'Could not copy the settings. Nothing changed.')),
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button variant="secondary">Copy settings from…</Button></DialogTrigger>
      <DialogContent title={`Copy time off settings to ${first}`}>
        <p className="-mt-3 mb-4 text-label text-muted">Use this for people on the same deal.</p>
        <label className="text-label font-semibold text-ink">Copy from
          <Select className="mt-1.5 w-full" value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">Choose a person</option>
            {others.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </label>
        {t && (
          <>
            <p className="mb-1.5 mt-4 text-label font-semibold text-ink">What to copy</p>
            <ul className="divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default">
              {COPY_PARTS.map((p) => (
                <li key={p}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2.5 px-3 py-2 text-body">
                    <input type="checkbox" checked={parts.includes(p)} onChange={(e) => setParts(e.target.checked ? [...parts, p] : parts.filter((x) => x !== p))} />
                    <span className="flex-1 text-ink">{PART_LABEL[p]}</span>
                    <span className="text-label text-muted">{partValue(p, t)}</span>
                  </label>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-label text-muted">{first}&apos;s days already used and booked stay as they are. Only the settings change. Extra days are personal and are not copied.</p>
          </>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          <Button disabled={!t || parts.length === 0 || copy.isPending} onClick={run}>{copy.isPending ? 'Copying…' : 'Copy settings'}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
