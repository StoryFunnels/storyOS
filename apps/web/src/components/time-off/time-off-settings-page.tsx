// Time off settings (ticket #1444, Dara's mock 6): the workspace default holidays and allowance, and the approvals switches.
// One Save bar. Turning approvals OFF while requests wait is confirmed with their count: the server refuses it otherwise.
'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { SettingsBox, SettingsPageBody, SettingsRow } from '@/components/settings/settings-chrome';
import { AdminsOnly } from '@/components/settings/admins-only';
import { SaveBar } from '@/components/access/save-bar';
import { apiErrorMessage } from '@/lib/api';
import { pendingCountOf } from '@/lib/time-off-approvals-api';
import { useSidebarMutations, useWorkspace } from '@/lib/queries';
import { useHolidayPresets, useLeaveTypeMutations, useLeaveTypes, useTermsList, useTermsMutations, useWorkspaceTerms, useWorkspaceTermsMutation } from '@/lib/time-off-terms-api';
import { usePeople } from '@/lib/teams-api';
import { approverChoices } from './approver-model';
import { COUNTRY_FLAG, COUNTRY_NAME } from '@/lib/time-off-terms-model';
import type { TimeOffCountry, TimeOffTermsPatch } from '@storyos/schemas';
import { useIntegrationFacts } from '@/components/connections/use-connections';
import { WHOS_OUT_DEFAULT_ZONE, timeZoneOptions, whosOutDestination, withCurrentZone } from '@/lib/time-off-whos-out';

interface Draft {
  country: TimeOffCountry | null;
  allowance: number;
  carryOver: boolean;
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
  const roster = usePeople(ws).data ?? [];
  const timeOffOn = workspace.data?.settings?.time_off === true;
  const [turnOff, setTurnOff] = useState(false);
  const slack = useIntegrationFacts(ws, 'slack');
  const destination = whosOutDestination(slack.data);

  const settings = workspace.data?.settings as Record<string, unknown> | undefined;
  const server: Draft | null = terms.data
    ? { country: terms.data.terms.country, allowance: terms.data.terms.allowance_days, carryOver: terms.data.terms.carry_over, approvals: settings?.['time_off_approvals'] === true, sickExempt: settings?.['time_off_sick_exempt'] !== false, whosOut: settings?.['time_off_whos_out'] === true, timezone: typeof settings?.['time_off_timezone'] === 'string' ? (settings['time_off_timezone'] as string) : WHOS_OUT_DEFAULT_ZONE }
    : null;
  if (workspace.isPending || terms.isPending || presets.isPending) return <p className="p-6 text-body text-muted">Loading…</p>;
  if (!server) return <p role="alert" className="p-6 text-body text-error">Could not load Time off settings. Try again in a moment.</p>;
  const draft = edit ?? server;
  const set = (p: Partial<Draft>) => setEdit({ ...draft, ...p });

  const changes: string[] = [];
  if (draft.country !== server.country) changes.push(`Default public holidays: ${draft.country ? COUNTRY_NAME[draft.country] : 'none'}`);
  if (draft.allowance !== server.allowance) changes.push(`Default annual allowance: ${draft.allowance}`);
  if (draft.carryOver !== server.carryOver) changes.push(`Carry over unused days: ${draft.carryOver ? 'on' : 'off'}`);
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
        ...(draft.carryOver !== server.carryOver ? { carry_over: draft.carryOver } : {}),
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
    <div className="mx-auto max-w-5xl px-4 pb-10 pt-4 sm:px-8">
      <p className="mb-3 text-label text-muted">For the whole workspace · admins only</p>
      <SettingsPageBody>
        <section aria-labelledby="days-heading" className="flex flex-col gap-2">
          <h2 id="days-heading" className="text-label font-semibold text-ink">Days off</h2>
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
          <SettingsRow title="Carry over unused days" description="Days left on 31 Dec move to next year, for anyone without their own choice." inlineControls>
            <Switch aria-label="Carry over unused days" checked={draft.carryOver} onCheckedChange={(v) => set({ carryOver: v })} />
          </SettingsRow>
        </SettingsBox>
        <KindsOfLeave ws={ws} />
        </section>

        <section aria-labelledby="approvals-heading" className="flex flex-col gap-2">
          <h2 id="approvals-heading" className="text-label font-semibold text-ink">Approvals</h2>
          <SettingsBox>
            <SettingsRow title="Bookings need approval" description="New and changed time off waits for the person's approver. Off: it counts as soon as it's added, as today." inlineControls>
              <Switch aria-label="Bookings need approval" checked={draft.approvals} onCheckedChange={(v) => set({ approvals: v })} />
            </SettingsRow>
            <SettingsRow title="Sick leave skips approval" description="Sick days are rarely asked in advance." inlineControls>
              <Switch aria-label="Sick leave skips approval" checked={draft.sickExempt} onCheckedChange={(v) => set({ sickExempt: v })} />
            </SettingsRow>
          </SettingsBox>
          <p className="text-label text-muted">Admins can approve anyone's time off, but nobody approves their own. Cancelling never needs approval.</p>
        </section>

        <section aria-labelledby="who-heading" className="flex flex-col gap-2">
          <h2 id="who-heading" className="text-label font-semibold text-ink">Who approves whom</h2>
          <p className="text-label text-muted">
            {people.data ? `${withApprover.length} ${withApprover.length === 1 ? 'person has' : 'people have'} an approver${without.length ? `; ${without.length <= 2 ? without.map((p) => p.name).join(' and ') : `${without.length} people`} ${without.length === 1 ? 'has none and is' : 'have none and are'} auto-approved` : ''}.` : ''} A change saves as you pick it.
          </p>
          <ul className="divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default bg-card">
            {all.map((p) => (
              <ApproverRow key={p.user_id} ws={ws} person={p} roster={roster} nameOf={nameOf} />
            ))}
          </ul>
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

      {confirm !== null && (
        <div role="group" aria-label="Turn approvals off?" className="mt-4 rounded-[var(--radius-card)] border border-border-default bg-card p-4">
          <p className="text-body font-semibold text-ink">Turn approvals off?</p>
          <p className="mt-1 text-body text-ink-secondary">
            {confirm} {confirm === 1 ? 'request is' : 'requests are'} waiting. Turning approvals off approves {confirm === 1 ? 'it' : 'all of them'}, and {confirm === 1 ? 'it counts' : 'they count'} from now on.
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirm(null)}>Keep approvals on</Button>
            <Button onClick={() => void run(confirm ?? 0)}>Approve {confirm} and turn off</Button>
          </div>
        </div>
      )}

      <section aria-labelledby="on-heading" className="mt-6 flex flex-col gap-2">
        <h2 id="on-heading" className="text-label font-semibold text-ink">Time off</h2>
        <SettingsBox>
          <SettingsRow title="Time off is on" description="Turning it off hides the pages and the sidebar entry for everyone. Nothing is deleted." inlineControls>
            <Switch aria-label="Time off is on" checked={timeOffOn} onCheckedChange={(v) => (v ? updateWorkspace.mutate({ time_off: true }) : setTurnOff(true))} />
          </SettingsRow>
        </SettingsBox>
        {turnOff && (
          <div role="group" aria-label="Turn Time off off?" className="rounded-[var(--radius-card)] border border-border-default bg-card p-4">
            <p className="text-body text-ink-secondary">Everyone loses the Time off pages until you turn it on again. Bookings and balances are kept.</p>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setTurnOff(false)}>Keep it on</Button>
              <Button variant="destructive" onClick={() => updateWorkspace.mutate({ time_off: false }, { onSuccess: () => setTurnOff(false), onError: (e) => toast.error(apiErrorMessage(e, 'Could not turn it off')) })}>Turn Time off off</Button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

type TermsRow = NonNullable<ReturnType<typeof useTermsList>['data']>['people'][number];

/** One person in Who approves whom: the approver saves on the pick, "Own terms" opens their own page (allowance, working days, extra days, holidays, carry over). */
function ApproverRow({ ws, person, roster, nameOf }: { ws: string; person: TermsRow; roster: { id: string; name: string; role: 'admin' | 'member' | 'guest' }[]; nameOf: (id: string | null) => string }) {
  const { save } = useTermsMutations(ws, person.user_id);
  const current = person.terms.approver_id ?? null;
  const { options, legacy } = approverChoices(roster, person.user_id, current);
  return (
    <li className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
      <span className="min-w-0 flex-1 basis-40 text-body font-medium text-ink">{person.name}</span>
      <span className="flex flex-col gap-0.5">
        <Select
          aria-label={`Approver for ${person.name}`}
          aria-invalid={legacy ? true : undefined}
          size="sm"
          value={current ?? ''}
          disabled={save.isPending}
          onChange={(e) => save.mutate({ approver_id: e.target.value || null }, { onSuccess: () => toast.success(`${person.name.split(' ')[0]}'s approver saved`), onError: (err) => toast.error(apiErrorMessage(err, 'Could not save the approver')) })}
        >
          <option value="">Nobody (auto-approved)</option>
          {legacy && <option value={legacy.id}>{nameOf(legacy.id)} (guest)</option>}
          {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </Select>
        {legacy && <span role="alert" className="text-label font-medium text-error">Guests can't open Time off, so an admin has to answer these requests. Choose a member instead.</span>}
      </span>
      <Link href={`/w/${ws}/settings/members/${person.user_id}`} className="text-body font-semibold text-primary-text hover:underline">Own terms</Link>
    </li>
  );
}

const BUILT_IN_KINDS = ['Vacation', 'Sick', 'Unpaid', 'Swap a day'];

/** Kinds of leave: the four built in, and the ones an admin names (tracked and shown, never counted against the days). Adds and removes on the spot. */
function KindsOfLeave({ ws }: { ws: string }) {
  const types = useLeaveTypes(ws);
  const { create, remove, rename } = useLeaveTypeMutations(ws);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const custom = types.data?.custom ?? [];
  const add = () => {
    const n = name.trim();
    if (!n) return;
    create.mutate(n, { onSuccess: () => { setName(''); setAdding(false); toast.success(`${n} added`); }, onError: (e) => toast.error(apiErrorMessage(e, 'Could not add the kind of leave')) });
  };
  return (
    <div className="rounded-[var(--radius-card)] border border-border-default bg-card px-4 py-3">
      <p className="text-body font-semibold text-ink">Kinds of leave</p>
      <p className="text-label text-muted">What people can pick. Your own kinds are shown on the calendar and never use up the days. Click a name to rename it.</p>
      <ul className="mt-2 flex flex-wrap gap-2" aria-label="Kinds of leave">
        {BUILT_IN_KINDS.map((k) => <li key={k} className="rounded-full border border-border-default bg-surface px-3 py-1 text-body text-ink">{k}</li>)}
        {custom.map((c) =>
          editing?.id === c.id ? (
            <li key={c.id} className="flex items-center gap-1">
              <Input aria-label={`New name for ${c.name}`} className="w-44" maxLength={60} autoFocus value={editing.name} onChange={(e) => setEditing({ id: c.id, name: e.target.value })}
                onKeyDown={(e) => { if (e.key === 'Escape') setEditing(null); if (e.key === 'Enter' && editing.name.trim()) rename.mutate({ id: c.id, name: editing.name.trim() }, { onSuccess: () => { setEditing(null); toast.success('Renamed'); }, onError: (err) => toast.error(apiErrorMessage(err, 'Could not rename it')) }); }} />
              <Button disabled={!editing.name.trim() || rename.isPending} onClick={() => rename.mutate({ id: c.id, name: editing.name.trim() }, { onSuccess: () => { setEditing(null); toast.success('Renamed'); }, onError: (err) => toast.error(apiErrorMessage(err, 'Could not rename it')) })}>Save</Button>
              <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
            </li>
          ) : (
            <li key={c.id} className="flex items-center gap-1 rounded-full border border-border-default bg-surface py-1 pl-3 pr-1 text-body text-ink">
              <button type="button" aria-label={`Rename ${c.name}`} className="hover:underline" onClick={() => setEditing({ id: c.id, name: c.name })}>{c.name}</button>
              <button type="button" aria-label={`Remove ${c.name}`} disabled={remove.isPending} className="rounded-full px-1.5 text-muted hover:text-ink" onClick={() => remove.mutate(c.id, { onSuccess: () => toast.success(`${c.name} removed`), onError: (e) => toast.error(apiErrorMessage(e, 'Could not remove it. A kind that bookings use stays.')) })}>×</button>
            </li>
          ),
        )}
      </ul>
      {adding ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input aria-label="Name of the new kind" className="w-56" maxLength={60} autoFocus value={name} placeholder="Training day" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <Button onClick={add} disabled={!name.trim() || create.isPending}>Add kind</Button>
          <Button variant="secondary" onClick={() => { setAdding(false); setName(''); }}>Cancel</Button>
        </div>
      ) : (
        <Button variant="secondary" className="mt-3" onClick={() => setAdding(true)}>Add a kind</Button>
      )}
    </div>
  );
}
