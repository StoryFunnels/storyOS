'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api';
import { entityGateView } from '@/components/quill/entity-gate';
import { combineEntityStates, entityState } from '@/lib/entity-state';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { DialogTrigger } from '@/components/ui/dialog';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { TeamNameDialog } from '@/components/access/team-name-dialog';
import { confirmDeleteTeam } from '@/lib/settings-confirmations';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SettingsBox, SettingsPageBody } from '@/components/settings/settings-chrome';
import { AccessTree } from '@/components/access/access-tree';
import { SaveBar } from '@/components/access/save-bar';
import { CopyAccessMenu } from '@/components/access/copy-access-menu';
import { teamsApi, useDeleteTeam, usePeople, useTeamRows, useTeams, useTeamsMutation } from '@/lib/teams-api';
import { copyAccessFrom, pendingChanges, setDraftLevel, teamGrantCount } from '@/lib/teams-access-model';
import type { AccessDraft } from '@/lib/teams-access-model';

/** Ticket #1427, screen 3 (Dara's mock, ticket #1426): a team's members, plus the same space list as a person's. */
export default function TeamPage() {
  const { ws, teamId } = useParams<{ ws: string; teamId: string }>();
  const router = useRouter();
  const confirm = useConfirm();
  const teams = useTeams(ws);
  const people = usePeople(ws);
  const rows = useTeamRows(ws, teamId);
  const [draft, setDraft] = useState<AccessDraft>(new Map());
  const [adding, setAdding] = useState(false);
  const save = useTeamsMutation(ws, (changes: ReturnType<typeof pendingChanges>) => teamsApi(ws).saveTeam(teamId, changes));
  const members = useTeamsMutation(ws, (ids: string[]) => teamsApi(ws).setTeamMembers(teamId, ids));
  const rename = useTeamsMutation(ws, (name: string) => teamsApi(ws).renameTeam(teamId, name));
  const remove = useDeleteTeam(ws);

  const blocked = entityGateView(combineEntityStates(entityState(teams), entityState(people), entityState(rows)), () => {
    void teams.refetch();
    void people.refetch();
    void rows.refetch();
  });
  if (blocked) return blocked;
  const team = teams.data?.find((t) => t.id === teamId);
  if (!team || !teams.data || !people.data || !rows.data) return entityGateView({ kind: 'gone' });

  const memberRows = team.memberIds.flatMap((id) => people.data.find((p) => p.id === id) ?? []);
  const addable = people.data.filter((p) => !team.memberIds.includes(p.id));
  const spaceCount = rows.data.filter((r) => r.kind === 'space' && r.level !== null).length;
  const changes = pendingChanges(rows.data, draft);
  const onSave = () =>
    save.mutate(changes, {
      onSuccess: () => { setDraft(new Map()); toast.success(`Saved ${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`); },
      onError: (e) => toast.error(apiErrorMessage(e, 'Could not save. Nothing changed.')),
    });

  const onDelete = async () => {
    // The confirm names who loses what, from the rows this page already holds; the server's own count comes back and is what the toast reports.
    if (!(await confirm(confirmDeleteTeam(team.name, memberRows.length, teamGrantCount(rows.data))))) return;
    try {
      const done = await remove.mutateAsync(teamId);
      toast.success(`Deleted ${team.name}${done.grants_removed ? ` and its ${done.grants_removed === 1 ? '1 grant' : `${done.grants_removed} grants`}` : ''}`);
      router.push(`/w/${ws}/settings/teams`);
    } catch (e) {
      toast.error(apiErrorMessage(e, 'Could not delete the team. Nothing changed.'));
    }
  };

  return (
    <SettingsPageBody>
      <div>
        <Link href={`/w/${ws}/settings/teams`} className="text-label text-muted hover:text-ink">Teams ›</Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-[12px] font-bold text-white" style={{ background: team.color }}>{team.name.slice(0, 2)}</span>
            <div>
              <h1 className="text-lg font-bold leading-[1.3] tracking-[-0.01em] text-ink">{team.name}</h1>
              <p className="text-label text-muted">{memberRows.length} {memberRows.length === 1 ? 'person' : 'people'} · {spaceCount} {spaceCount === 1 ? 'space' : 'spaces'}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <TeamNameDialog
              title="Rename team"
              submitLabel="Rename"
              initial={team.name}
              others={teams.data.filter((t) => t.id !== team.id).map((t) => t.name)}
              onSubmit={async (name) => { await rename.mutateAsync(name); toast.success(`Renamed to ${name}`); }}
            >
              <DialogTrigger asChild>
                <Button variant="secondary" size="sm"><Pencil className="h-[13px] w-[13px]" aria-hidden />Rename</Button>
              </DialogTrigger>
            </TeamNameDialog>
            <CopyAccessMenu ws={ws} excludeTeamId={team.id} onPick={(from) => setDraft(copyAccessFrom(rows.data, from))} />
            <Button variant="secondary" size="sm" onClick={() => void onDelete()}><Trash2 className="h-[13px] w-[13px]" aria-hidden />Delete</Button>
          </div>
        </div>
      </div>
      <SettingsBox title="Members">
        <ul className="divide-y divide-border-default">
          {memberRows.map((p) => {
            const also = teams.data.filter((t) => t.id !== team.id && p.teamIds.includes(t.id));
            return (
              <li key={p.id} className="flex min-h-11 items-center gap-2.5 px-3.5 py-2">
                <Avatar userId={p.id} name={p.name} size={24} />
                <span className="min-w-0 flex-1 truncate text-body">{p.role === 'admin' ? <b className="font-semibold text-ink">{p.name}</b> : <Link href={`/w/${ws}/settings/members/${p.id}`} className="underline-offset-2 hover:underline"><b className="font-semibold text-ink">{p.name}</b></Link>} <span className="text-muted">· {p.role === 'admin' ? 'Admin' : p.role === 'guest' ? 'Guest' : 'Member'}</span></span>
                {also.length > 0 && <span className="hidden text-label text-muted sm:inline">also in {also.map((t) => t.name).join(', ')}</span>}
                <button type="button" aria-label={`Remove ${p.name} from ${team.name}`} className="rounded p-1 text-faint hover:bg-hover hover:text-ink" onClick={() => members.mutate(team.memberIds.filter((id) => id !== p.id))}>
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </li>
            );
          })}
          {addable.length > 0 && (
            <li className="px-3.5 py-2">
              <Popover modal open={adding} onOpenChange={setAdding}>
                <PopoverTrigger asChild>
                  <button type="button" className="inline-flex items-center gap-1 text-body font-semibold text-primary-text"><Plus className="h-3.5 w-3.5" aria-hidden />Add people</button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-56 p-1">
                  {addable.map((p) => (
                    <button key={p.id} type="button" className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover" onClick={() => { setAdding(false); members.mutate([...team.memberIds, p.id]); }}>{p.name}</button>
                  ))}
                </PopoverContent>
              </Popover>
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
