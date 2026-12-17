'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api';
import { entityGateView } from '@/components/quill/entity-gate';
import { combineEntityStates, entityState } from '@/lib/entity-state';
import { Avatar } from '@/components/ui/avatar';
import { SettingsBox, SettingsPageBody } from '@/components/settings/settings-chrome';
import { AccessTree } from '@/components/access/access-tree';
import { SaveBar } from '@/components/access/save-bar';
import { CopyAccessMenu } from '@/components/access/copy-access-menu';
import { Tabs } from '@/components/ui/tabs';
import { CopyTermsDialog } from '@/components/time-off/copy-terms-dialog';
import { PersonTermsPanel } from '@/components/time-off/person-terms-panel';
import { useWorkspace } from '@/lib/queries';
import { teamsApi, usePeople, usePersonRows, useTeams, useTeamsMutation } from '@/lib/teams-api';
import { copyAccessFrom, pendingChanges, setDraftLevel } from '@/lib/teams-access-model';
import type { AccessDraft } from '@/lib/teams-access-model';

/** Ticket #1427, screen 2 (Dara's mock, ticket #1426): one person's access, one list, one Save. */
export default function PersonAccessPage() {
  const { ws, userId } = useParams<{ ws: string; userId: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const workspace = useWorkspace(ws);
  const timeOffOn = workspace.data?.settings?.time_off === true;
  const tab: 'access' | 'time-off' = timeOffOn && searchParams.get('tab') === 'time-off' ? 'time-off' : 'access';
  const people = usePeople(ws);
  const teams = useTeams(ws);
  const rows = usePersonRows(ws, userId);
  const [draft, setDraft] = useState<AccessDraft>(new Map());
  const save = useTeamsMutation(ws, (changes: ReturnType<typeof pendingChanges>) => teamsApi(ws).savePerson(userId, changes));

  const person = people.data?.find((p) => p.id === userId);
  const blocked = entityGateView(combineEntityStates(entityState(people), entityState(rows), entityState(teams)), () => {
    void people.refetch();
    void rows.refetch();
    void teams.refetch();
  });
  if (blocked) return blocked;
  if (!person || !rows.data || !teams.data) return entityGateView({ kind: 'gone' });

  const myTeams = teams.data.filter((t) => person.teamIds.includes(t.id));
  const changes = pendingChanges(rows.data, draft);
  const onSave = () =>
    save.mutate(changes, {
      onSuccess: () => {
        setDraft(new Map());
        toast.success(`Saved ${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`);
      },
      onError: (e) => toast.error(apiErrorMessage(e, 'Could not save. Nothing changed.')),
    });

  return (
    <SettingsPageBody>
      <div>
        <Link href={`/w/${ws}/settings/members`} className="text-label text-muted hover:text-ink">Members ›</Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Avatar userId={person.id} name={person.name} size={32} />
            <div>
              <h1 className="text-lg font-bold leading-[1.3] tracking-[-0.01em] text-ink">{person.name}</h1>
              <p className="text-label text-muted">
                {person.email} · {person.role === 'admin' ? 'Admin' : person.role === 'guest' ? 'Guest' : 'Member'}
                {myTeams.length > 0 && <> · Teams: {myTeams.map((t, i) => <span key={t.id}>{i > 0 && ', '}<b className="font-semibold text-ink">{t.name}</b></span>)}</>}
              </p>
            </div>
          </div>
          {tab === 'time-off' ? (
            <CopyTermsDialog ws={ws} userId={person.id} name={person.name} />
          ) : person.role !== 'admin' && (
            <CopyAccessMenu ws={ws} excludePersonId={person.id} onPick={(from) => setDraft(copyAccessFrom(rows.data, from))} />
          )}
        </div>
      </div>
      {timeOffOn && (
        <Tabs
          label="Person"
          idBase="person"
          className="px-0"
          value={tab}
          onChange={(v) => router.replace(v === 'access' ? `/w/${ws}/settings/members/${userId}` : `/w/${ws}/settings/members/${userId}?tab=time-off`)}
          options={[{ value: 'access', label: 'Access' }, { value: 'time-off', label: 'Time off' }]}
        />
      )}
      {tab === 'time-off' ? (
        <PersonTermsPanel ws={ws} userId={person.id} name={person.name} />
      ) : person.role === 'admin' ? (
        <SettingsBox>
          <p className="px-3.5 py-3 text-body text-muted">Admins can always open every space, so there is nothing to set for {person.name.split(' ')[0]}.</p>
        </SettingsBox>
      ) : (
        <>
          <SettingsBox title="Spaces and databases" aside="Highest level wins when two teams share a space">
            <AccessTree rows={rows.data} draft={draft} whoLabel={person.name} onSet={(key, l) => setDraft((d) => setDraftLevel(d, rows.data, key, l))} />
          </SettingsBox>
          <p className="flex flex-wrap gap-x-4 gap-y-1 text-label text-muted">
            <span><b className="font-semibold">via Team</b> from a team they are in</span>
            <span><b className="font-semibold">Exception</b> set for them only</span>
            <span><b className="font-semibold">Everyone</b> shared with the whole workspace</span>
          </p>
          <SaveBar count={changes.length} saving={save.isPending} onDiscard={() => setDraft(new Map())} onSave={onSave} />
        </>
      )}
    </SettingsPageBody>
  );
}
