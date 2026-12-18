// Time off settings (ticket #1444, Dara's mock 6): the workspace default holidays and allowance, and the approvals switches.
// One Save bar. Turning approvals OFF while requests wait is confirmed with their count: the server refuses it otherwise.
'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { SettingsBox, SettingsPageBody, SettingsPageHeader, SettingsRow } from '@/components/settings/settings-chrome';
import { AdminsOnly } from '@/components/settings/admins-only';
import { SaveBar } from '@/components/access/save-bar';
import { apiErrorMessage } from '@/lib/api';
import { pendingCountOf } from '@/lib/time-off-approvals-api';
import { useSidebarMutations, useWorkspace } from '@/lib/queries';
import { useHolidayPresets, useTermsList, useWorkspaceTerms, useWorkspaceTermsMutation } from '@/lib/time-off-terms-api';
import { COUNTRY_FLAG, COUNTRY_NAME } from '@/lib/time-off-terms-model';
import type { TimeOffCountry, TimeOffTermsPatch } from '@storyos/schemas';
import { useIntegrationFacts } from '@/components/connections/use-connections';
import { WHOS_OUT_DEFAULT_ZONE, timeZoneOptions, whosOutDestination, withCurrentZone } from '@/lib/time-off-whos-out';

interface Draft {
  country: TimeOffCountry | null;
  allowance: number;
  approvals: boolean;
  sickExempt: boolean;
  whosOut: boolean;
  timezone: string;
}

export function TimeOffSettingsPage() {
  return (
    <AdminsOnly title="Time off settings">
      <Settings />
    </AdminsOnly>
  );
}

function Settings() {
  const { ws } = useParams<{ ws: string }>();
  const workspace = useWorkspace(ws);
  const terms = useWorkspaceTerms(ws);
  const presets = useHolidayPresets(ws);
  const people = useTermsList(ws);
  const { updateWorkspace } = useSidebarMutations(ws);
  const saveTerms = useWorkspaceTermsMutation(ws);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState<number | null>(null);
  const [whoOpen, setWhoOpen] = useState(false);
  const slack = useIntegrationFacts(ws, 'slack');
  const destination = whosOutDestination(slack.data);

  const settings = workspace.data?.settings as Record<string, unknown> | undefined;
  const server: Draft | null = terms.data
    ? { country: terms.data.terms.country, allowance: terms.data.terms.allowance_days, approvals: settings?.['time_off_approvals'] === true, sickExempt: settings?.['time_off_sick_exempt'] !== false, whosOut: settings?.['time_off_whos_out'] === true, timezone: typeof settings?.['time_off_timezone'] === 'string' ? (settings['time_off_timezone'] as string) : WHOS_OUT_DEFAULT_ZONE }
    : null;
  if (workspace.isPending || terms.isPending || presets.isPending) return <p className="p-6 text-body text-muted">Loading…</p>;
  if (!server) return <p role="alert" className="p-6 text-body text-error">Could not load Time off settings. Try again in a moment.</p>;
  const draft = edit ?? server;
  const set = (p: Partial<Draft>) => setEdit({ ...draft, ...p });

  const changes: string[] = [];
  if (draft.country !== server.country) changes.push(`Default public holidays: ${draft.country ? COUNTRY_NAME[draft.country] : 'none'}`);
  if (draft.allowance !== server.allowance) changes.push(`Default annual allowance: ${draft.allowance}`);
  if (draft.approvals !== server.approvals) changes.push(`Bookings need approval: ${draft.approvals ? 'on' : 'off'}`);
  if (draft.sickExempt !== server.sickExempt) changes.push(`Sick leave skips approval: ${draft.sickExempt ? 'on' : 'off'}`);
  if (draft.whosOut !== server.whosOut) changes.push(`Say who is out each morning: ${draft.whosOut ? 'on' : 'off'}`);
  if (draft.timezone !== server.timezone) changes.push(`Who's-out time zone: ${draft.timezone}`);
  const valid = Number.isFinite(draft.allowance) && draft.allowance >= 0 && draft.allowance <= 366 && Number.isInteger(draft.allowance * 2);
  const summary = changes.length === 1 ? `1 change · ${changes[0]}` : `${changes.length} changes`;

  const all = people.data?.people ?? [];
  const withApprover = all.filter((p) => p.terms.approver_id);
  const without = all.filter((p) => !p.terms.approver_id);
  const nameOf = (id: string | null) => all.find((p) => p.user_id === id)?.name ?? 'Someone';

  const run = async (approvePending?: number) => {
    try {
      const termsPatch: TimeOffTermsPatch = {
        ...(draft.country !== server.country ? { country: draft.country } : {}),
        ...(draft.allowance !== server.allowance ? { allowance_days: draft.allowance } : {}),
      };
      if (Object.keys(termsPatch).length) await saveTerms.mutateAsync(termsPatch);
      if (draft.approvals !== server.approvals || draft.sickExempt !== server.sickExempt || draft.whosOut !== server.whosOut || draft.timezone !== server.timezone) {
        await updateWorkspace.mutateAsync({
          ...(draft.whosOut !== server.whosOut ? { time_off_whos_out: draft.whosOut } : {}),
          ...(draft.timezone !== server.timezone ? { time_off_timezone: draft.timezone } : {}),
          ...(draft.approvals !== server.approvals ? { time_off_approvals: draft.approvals } : {}),
          ...(draft.sickExempt !== server.sickExempt ? { time_off_sick_exempt: draft.sickExempt } : {}),
          ...(approvePending !== undefined ? { approve_pending_count: approvePending } : {}),
        });
      }
      setEdit(null);
      setConfirm(null);
      toast.success('Time off settings saved');
    } catch (e) {
      const n = pendingCountOf(e);
      if (n !== null) return setConfirm(n);
      toast.error(apiErrorMessage(e, 'Could not save — nothing else changed'));
    }
  };

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-8">
      <p className="mb-2 text-label text-muted">
        <Link href={`/w/${ws}/time-off`} className="hover:underline">Time off</Link> ›
      </p>
      <SettingsPageHeader title="Time off settings" lead="For the whole workspace · admins only" />
      <SettingsPageBody>
        <SettingsBox>
          <SettingsRow title="Default public holidays" description="New people start with this calendar. Change it per person on their Time off tab.">
            <Select aria-label="Default public holidays" size="sm" value={draft.country ?? ''} onChange={(e) => set({ country: (e.target.value || null) as TimeOffCountry | null })}>
              <option value="">None</option>
              {(presets.data ?? []).map((p) => <option key={p.country} value={p.country}>{COUNTRY_FLAG[p.country]} {COUNTRY_NAME[p.country]}</option>)}
            </Select>
          </SettingsRow>
          <SettingsRow title="Default annual allowance" description="Days a year for anyone who has not been given their own.">
            <span className="flex items-center gap-2 text-body text-muted">
              <Input aria-label="Default annual allowance" type="number" min={0} max={366} step={0.5} className="w-20" value={Number.isNaN(draft.allowance) ? '' : draft.allowance} onChange={(e) => set({ allowance: e.target.value === '' ? Number.NaN : Number(e.target.value) })} />
              days
            </span>
          </SettingsRow>
        </SettingsBox>

        <section aria-labelledby="approvals-heading" className="flex flex-col gap-2">
          <h2 id="approvals-heading" className="text-label font-semibold text-ink">Approvals</h2>
          <SettingsBox>
            <SettingsRow title="Bookings need approval" description="New and changed time off waits for the person's approver. Off: it counts as soon as it's added, as today." inlineControls>
              <Switch aria-label="Bookings need approval" checked={draft.approvals} onCheckedChange={(v) => set({ approvals: v })} />
            </SettingsRow>
            <SettingsRow title="Sick leave skips approval" description="Sick days are rarely asked in advance." inlineControls>
              <Switch aria-label="Sick leave skips approval" checked={draft.sickExempt} onCheckedChange={(v) => set({ sickExempt: v })} />
            </SettingsRow>
            <SettingsRow
              title="Approvers"
              description={
                people.data
                  ? `Set on each person's Time off tab. ${withApprover.length} ${withApprover.length === 1 ? 'person has' : 'people have'} one${without.length ? `; ${without.length <= 2 ? without.map((p) => p.name).join(' and ') : `${without.length} people`} ${without.length === 1 ? 'has none and is' : 'have none and are'} auto-approved` : ''}.`
                  : "Set on each person's Time off tab."
              }
            >
              <Button variant="ghost" onClick={() => setWhoOpen(true)}>See who approves whom</Button>
            </SettingsRow>
          </SettingsBox>
          <p className="text-label text-muted">Admins can approve anyone's time off, but nobody approves their own. Cancelling never needs approval.</p>
        </section>

        <section aria-labelledby="whosout-heading" className="flex flex-col gap-2">
          <h2 id="whosout-heading" className="text-label font-semibold text-ink">Who's out</h2>
          <SettingsBox>
            <SettingsRow title="Say who is out each morning" description="On working days at 08:00, only when someone is out. Approved time off only." inlineControls>
              <Switch aria-label="Say who is out each morning" checked={draft.whosOut} onCheckedChange={(v) => set({ whosOut: v })} />
            </SettingsRow>
            <SettingsRow title="Time zone" description="Decides when 08:00 is, and which day is today.">
              <Select aria-label="Time zone" size="sm" value={draft.timezone} onChange={(e) => set({ timezone: e.target.value })}>
                {withCurrentZone(timeZoneOptions(), draft.timezone).map((z) => <option key={z} value={z}>{z}</option>)}
              </Select>
            </SettingsRow>
            <SettingsRow
              title="Where it posts"
              description={destination.text}
            >
              <Link href={`/w/${ws}/settings/integrations/slack`} className="text-body font-semibold text-primary-text">{destination.where === 'slack' ? 'Slack settings' : 'Connect Slack'}</Link>
            </SettingsRow>
          </SettingsBox>
        </section>
      </SettingsPageBody>
      <SaveBar count={valid ? changes.length : 0} summary={summary} saving={saveTerms.isPending || updateWorkspace.isPending} onDiscard={() => setEdit(null)} onSave={() => void run()} />
      {!valid && <p role="alert" className="mt-2 text-label text-error">The allowance is a number of days, in halves at the most (24 or 24.5).</p>}

      <Dialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent title="Turn approvals off?">
          <p className="text-body text-ink-secondary">
            {confirm} {confirm === 1 ? 'request is' : 'requests are'} waiting. Turning approvals off approves {confirm === 1 ? 'it' : 'all of them'}, and {confirm === 1 ? 'it counts' : 'they count'} from now on.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirm(null)}>Keep approvals on</Button>
            <Button onClick={() => void run(confirm ?? 0)}>Approve {confirm} and turn off</Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={whoOpen} onOpenChange={setWhoOpen}>
        <DialogContent title="Who approves whom">
          <ul className="flex max-h-80 flex-col divide-y divide-border-default overflow-y-auto text-body">
            {all.map((p) => (
              <li key={p.user_id} className="flex items-center justify-between gap-3 py-2">
                <span className="font-medium text-ink">{p.name}</span>
                <span className={p.terms.approver_id ? 'text-ink-secondary' : 'text-muted'}>{p.terms.approver_id ? nameOf(p.terms.approver_id) : 'Nobody: auto-approved'}</span>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex justify-end"><Button variant="secondary" onClick={() => setWhoOpen(false)}>Close</Button></div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
