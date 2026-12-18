'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ChevronRight, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { DialogTrigger } from '@/components/ui/dialog';
import { TeamNameDialog } from '@/components/access/team-name-dialog';
import { SettingsBox, SettingsPageBody, SettingsPageHeader } from '@/components/settings/settings-chrome';
import { EmptyState } from '@/components/ui/empty-state';
import { teamsApi, useTeams, useTeamsMutation } from '@/lib/teams-api';

/** Ticket #1427 — the list of teams; each opens the team page (screen 3). Ticket #1461 — and an admin makes a new one here. */
export default function TeamsPage() {
  const { ws } = useParams<{ ws: string }>();
  const router = useRouter();
  const teams = useTeams(ws);
  const create = useTeamsMutation(ws, (name: string) => teamsApi(ws).createTeam(name));
  return (
    <SettingsPageBody>
      <SettingsPageHeader
        title="Teams"
        lead="Share a space with a team once, instead of with each person."
        action={
          <TeamNameDialog
            title="New team"
            submitLabel="Create team"
            others={teams.data?.map((t) => t.name) ?? []}
            // The new team opens on its own page: a team with nobody in it does nothing yet, so the next step is adding people.
            onSubmit={async (name) => {
              const team = await create.mutateAsync(name);
              toast.success(`Created ${team.name}`);
              router.push(`/w/${ws}/settings/teams/${team.id}`);
            }}
          >
            <DialogTrigger asChild>
              <Button size="sm"><Plus className="h-[13px] w-[13px]" aria-hidden />New team</Button>
            </DialogTrigger>
          </TeamNameDialog>
        }
      />
      <SettingsBox>
        {teams.isPending && <p className="px-3.5 py-3 text-body text-muted">Loading…</p>}
        {teams.isError && <p role="alert" className="px-3.5 py-3 text-body text-error">Could not load teams. Try again in a moment.</p>}
        {teams.data?.length === 0 && <EmptyState variant="list" title="No teams yet. Until you add one, everyone sees what they see today." />}
        <ul className="divide-y divide-border-default">
          {teams.data?.map((t) => (
            <li key={t.id}>
              <Link href={`/w/${ws}/settings/teams/${t.id}`} className="flex min-h-11 items-center gap-2.5 px-3.5 py-2 hover:bg-hover">
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-[5px] text-[11px] font-bold text-white" style={{ background: t.color }}>{t.name.slice(0, 2)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-semibold text-ink">{t.name}</span>
                  <span className="block text-label text-muted">{t.memberIds.length} {t.memberIds.length === 1 ? 'person' : 'people'}</span>
                </span>
                <ChevronRight className="h-4 w-4 text-faint" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      </SettingsBox>
    </SettingsPageBody>
  );
}
