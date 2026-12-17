'use client';

import Link from 'next/link';
import { Lock, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { DialogClose } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useState } from 'react';
import { LevelMenu } from '@/components/access/level-menu';
import { teamsApi, useShareState, useTeamsMutation } from '@/lib/teams-api';
import type { GrantRole } from '@/lib/access-model';
import { levelWord } from '@/lib/teams-access-model';

/**
 * Ticket #1427, screen 1 (Dara's mock, ticket #1426): the Share dialog for a SPACE once a workspace has teams.
 * Teams with their level, "Share with a team", people who hold an EXCEPTION ("Add person", labelled as such, even when their
 * team has no access), and "Share wider" on a new space only its creator's team has. Admins are never listed: they can always
 * open every space (Otto's ruling on the mocks). It saves as it happens, like the dialog it sits in.
 */
export function TeamsShareBody({ ws, spaceId, spaceName }: { ws: string; spaceId: string; spaceName: string }) {
  const state = useShareState(ws, spaceId);
  const setTeam = useTeamsMutation(ws, (v: { teamId: string; level: GrantRole | null }) => teamsApi(ws).setSpaceTeamLevel(spaceId, v.teamId, v.level));
  const setPerson = useTeamsMutation(ws, (v: { userId: string; level: GrantRole | null | 'remove' }) => teamsApi(ws).setSpaceException(spaceId, v.userId, v.level));
  if (state.isPending) return <p role="status" className="text-body text-muted">Loading…</p>;
  if (state.isError) return <p role="alert" className="text-body text-error">Could not load who has access. Try again in a moment.</p>;
  const { teams, people, allTeams, allPeople, myTeamIds } = state.data;
  const shareable = allTeams.filter((t) => !teams.some((x) => x.team.id === t.id));
  const addable = allPeople.filter((p) => !people.some((x) => x.person.id === p.id));
  const onlyMine = teams.length > 0 && teams.every((t) => myTeamIds.includes(t.team.id)) && shareable.length > 0;

  const failed = (e?: unknown) => toast.error(apiErrorMessage(e, 'Could not save. Nothing changed.'));
  return (
    <div className="flex flex-col gap-3">
      {onlyMine && (
        <div className="flex items-start gap-2.5 rounded-[var(--radius-card)] border border-border-default bg-hover px-3 py-2.5">
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-body font-semibold text-ink">Only {teams.map((t) => t.team.name).join(', ')} can see this space.</p>
            <p className="text-label text-muted">New spaces start with your team. Share wider to give other teams access.</p>
          </div>
          <TeamPicker label="Share wider" teams={shareable} onPick={(t) => setTeam.mutate({ teamId: t.id, level: 'viewer' }, { onError: failed })} button />
        </div>
      )}
      <section aria-label="Teams">
        <h3 className="mb-1.5 text-label font-semibold text-ink-secondary">Teams</h3>
        <div className="rounded-[var(--radius-card)] border border-border-default bg-card">
          <ul className="divide-y divide-border-default">
            {teams.map(({ team, level }) => (
              <li key={team.id} className="flex min-h-11 items-center gap-2.5 px-3.5 py-2">
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-[5px] text-[11px] font-bold text-white" style={{ background: team.color }}>{team.name.slice(0, 2)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-semibold text-ink">{team.name}</span>
                  <span className="block text-label text-muted">{team.memberIds.length} {team.memberIds.length === 1 ? 'person' : 'people'}{myTeamIds.includes(team.id) ? ' · your team' : ''}</span>
                </span>
                <LevelMenu level={level} label={`${team.name} on ${spaceName}`} onChange={(l) => setTeam.mutate({ teamId: team.id, level: l }, { onError: failed })} />
              </li>
            ))}
            {shareable.length > 0 && (
              <li className="px-3.5 py-2"><TeamPicker label="Share with a team" teams={shareable} onPick={(t) => setTeam.mutate({ teamId: t.id, level: 'viewer' }, { onError: failed })} /></li>
            )}
          </ul>
        </div>
      </section>
      <section aria-label="People">
        <h3 className="mb-1.5 text-label font-semibold text-ink-secondary">People <span className="font-normal text-muted">· exceptions to their team’s level</span></h3>
        <div className="rounded-[var(--radius-card)] border border-border-default bg-card">
          <ul className="divide-y divide-border-default">
            {people.map(({ person, level, teamHasAccess, overridesTeams }) => {
              const teamNames = allTeams.filter((t) => person.teamIds.includes(t.id)).map((t) => t.name);
              return (
                <li key={person.id} className="flex min-h-11 flex-wrap items-center gap-2.5 px-3.5 py-2">
                  <Avatar userId={person.id} name={person.name} size={24} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-body font-semibold text-ink"><Link href={`/w/${ws}/settings/members/${person.id}`} className="underline-offset-2 hover:underline">{person.name}</Link>{person.role === 'guest' && <span className="font-normal text-muted"> · guest</span>}</span>
                    <span className="block text-label text-muted">{teamNames.length === 0 ? 'No team' : `${teamNames.join(', ')}${teamHasAccess ? '' : ' · team has no access'}`}</span>
                  </span>
                  {overridesTeams && <span className="shrink-0 rounded-full bg-warning/15 px-[7px] py-px text-[11px] text-warning-text">Exception</span>}
                  <LevelMenu
                    level={level}
                    label={`${person.name} on ${spaceName}`}
                    onChange={(l) => setPerson.mutate({ userId: person.id, level: l }, { onError: failed })}
                    onRemove={{ label: 'Remove exception', run: () => setPerson.mutate({ userId: person.id, level: 'remove' }, { onError: failed }) }}
                  />
                </li>
              );
            })}
            {addable.length > 0 && (
              <li className="px-3.5 py-2">
                <PersonPicker people={addable} onPick={(p) => setPerson.mutate({ userId: p.id, level: p.startLevel }, { onSuccess: () => toast.success(`${p.name} can open “${spaceName}” as an exception (${levelWord(p.startLevel)}). Change the level to raise or lower it.`), onError: failed })} />
              </li>
            )}
          </ul>
        </div>
      </section>
      <p className="text-label text-muted">Admins can always open every space.</p>
      <div className="flex items-center justify-between gap-2">
        <span className="text-label text-muted">Databases follow the space unless you change one.</span>
        <DialogClose asChild><Button type="button">Done</Button></DialogClose>
      </div>
    </div>
  );
}

function TeamPicker({ label, teams, onPick, button }: { label: string; teams: { id: string; name: string }[]; onPick: (t: { id: string; name: string }) => void; button?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {button ? <Button variant="secondary" type="button">{label}</Button> : <button type="button" className="inline-flex items-center gap-1 text-body font-semibold text-primary-text"><Plus className="h-3.5 w-3.5" aria-hidden />{label}</button>}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-1">
        {teams.map((t) => <button key={t.id} type="button" className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover" onClick={() => { setOpen(false); onPick(t); }}>{t.name}</button>)}
      </PopoverContent>
    </Popover>
  );
}

function PersonPicker<P extends { id: string; name: string }>({ people, onPick }: { people: P[]; onPick: (p: P) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><button type="button" className="inline-flex items-center gap-1 text-body font-semibold text-primary-text"><Plus className="h-3.5 w-3.5" aria-hidden />Add person</button></PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-1">
        {people.map((p) => <button key={p.id} type="button" className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover" onClick={() => { setOpen(false); onPick(p); }}>{p.name}</button>)}
      </PopoverContent>
    </Popover>
  );
}
