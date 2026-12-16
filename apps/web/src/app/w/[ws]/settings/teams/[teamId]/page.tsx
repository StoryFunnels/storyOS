'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { Avatar } from '@/components/ui/avatar';
import { SettingsBox, SettingsPageBody } from '@/components/settings/settings-chrome';
import { AccessTree } from '@/components/access/access-tree';
import { SaveBar } from '@/components/access/save-bar';
import { StubBanner } from '@/components/access/stub-banner';
import { CopyAccessMenu } from '@/components/access/copy-access-menu';
import { teamsApi, usePeople, useTeamRows, useTeams, useTeamsMutation } from '@/lib/teams-api';
import { copyAccessFrom, pendingChanges, setDraftLevel } from '@/lib/teams-access-model';
import type { AccessDraft } from '@/lib/teams-access-model';

/** Ticket #1427, screen 3 (Dara's mock, ticket #1426): a team's members, plus the same space list as a person's. */
export default function TeamPage() {
  const { ws, teamId } = useParams<{ ws: string; teamId: string }>();
  const teams = useTeams(ws);
  const people = usePeople(ws);
  const rows = useTeamRows(ws, teamId);
  const [draft, setDraft] = useState<AccessDraft>(new Map());
  const save = useTeamsMutation(ws, (changes: ReturnType<typeof pendingChanges>) => teamsApi.saveTeam(teamId, changes));
  const members = useTeamsMutation(ws, (ids: string[]) => teamsApi.setTeamMembers(teamId, ids));

  if (teams.isPending || people.isPending || rows.isPending) return <p className="text-body text-muted">Loading…</p>;
  if (teams.isError || people.isError || rows.isError) return <p role="alert" className="text-body text-error">Could not load this team. Try again in a moment.</p>;
  const team = teams.data.find((t) => t.id === teamId);
  if (!team) return <p className="text-body text-muted">No team with that id. <Link className="underline" href={`/w/${ws}/settings/teams`}>Back to Teams</Link></p>;

  const memberRows = team.memberIds.flatMap((id) => people.data.find((p) => p.id === id) ?? []);
  const addable = people.data.filter((p) => !team.memberIds.includes(p.id));
  const spaceCount = rows.data.filter((r) => r.kind === 'space' && r.level !== null).length;
  const changes = pendingChanges(rows.data, draft);
  const onSave = () =>
    save.mutate(changes, {
      onSuccess: () => { setDraft(new Map()); toast.success(`Saved ${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`); },
      onError: () => toast.error('Could not save. Nothing changed.'),
    });

  return (
    <SettingsPageBody>
      <StubBanner />
      <div>
        <Link href={`/w/${ws}/settings/teams`} className="text-label text-muted hover:text-ink">Teams ›</Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-[12px] font-bold text-white" style={{ background: team.color }}>{team.name.slice(0, 2)}</span>
            <div>
              <h1 className="text-lg font-bold leading-[1.3] text-ink">{team.name}</h1>
              <p className="text-label text-muted">{memberRows.length} {memberRows.length === 1 ? 'person' : 'people'} · {spaceCount} {spaceCount === 1 ? 'space' : 'spaces'}</p>
            </div>
          </div>
          <CopyAccessMenu ws={ws} excludeTeamId={team.id} onPick={(from) => setDraft(copyAccessFrom(rows.data, from))} />
        </div>
      </div>
      <SettingsBox title="Members">
        <ul className="divide-y divide-border-default">
          {memberRows.map((p) => {
            const also = teams.data.filter((t) => t.id !== team.id && p.teamIds.includes(t.id));
            return (
              <li key={p.id} className="flex min-h-11 items-center gap-2.5 px-3.5 py-2">
                <Avatar userId={p.id} name={p.name} size={24} />
                <span className="min-w-0 flex-1 truncate text-body"><b className="font-semibold text-ink">{p.name}</b> <span className="text-muted">· {p.role === 'admin' ? 'Admin' : p.role === 'guest' ? 'Guest' : 'Member'}</span></span>
                {also.length > 0 && <span className="hidden text-label text-muted sm:inline">also in {also.map((t) => t.name).join(', ')}</span>}
                <button type="button" aria-label={`Remove ${p.name} from ${team.name}`} className="rounded p-1 text-faint hover:bg-hover hover:text-ink" onClick={() => members.mutate(team.memberIds.filter((id) => id !== p.id))}>
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </li>
            );
          })}
          {addable.length > 0 && (
            <li className="flex min-h-11 flex-wrap items-center gap-1.5 px-3.5 py-2">
              <span className="text-body font-semibold text-primary-text">＋ Add people</span>
              {addable.map((p) => (
                <button key={p.id} type="button" className="rounded-[var(--radius-control)] border border-border-default px-2 py-0.5 text-label text-ink hover:bg-hover" onClick={() => members.mutate([...team.memberIds, p.id])}>{p.name}</button>
              ))}
            </li>
          )}
        </ul>
      </SettingsBox>
      <SettingsBox title="What this team can open">
        <AccessTree rows={rows.data} draft={draft} whoLabel={team.name} onSet={(key, l) => setDraft((d) => setDraftLevel(d, rows.data, key, l))} onSameAsSpace={(row) => setDraft((d) => setDraftLevel(d, rows.data, row.key, 'same'))} />
      </SettingsBox>
      <p className="text-label text-muted"><b className="font-semibold">Database</b> means the database differs from its space.</p>
      <SaveBar count={changes.length} saving={save.isPending} onDiscard={() => setDraft(new Map())} onSave={onSave} />
    </SettingsPageBody>
  );
}
