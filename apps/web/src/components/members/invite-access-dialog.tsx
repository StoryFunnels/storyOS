'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent } from '@/components/ui/dialog';
import { Segmented } from '@/components/ui/segmented';
import { TeamsExceptionsFields } from '@/components/members/teams-exceptions-fields';
import type { Exceptions } from '@/components/members/teams-exceptions-fields';
import { teamsApi, useInviteDraft, useTeamsMutation } from '@/lib/teams-api';
import { formatDate } from '@/lib/format';

type Role = 'admin' | 'member' | 'guest';

/**
 * Ticket #1427, screen 5 (Dara's mock, ticket #1426): a pending invite's teams and exceptions, editable until it is accepted
 * ("nothing applies until they accept"). Opened from "Edit invite" on a pending row of Members.
 *
 * The line "Client services gives: …" is what the chosen teams give, shown so the admin sees what an exception changes. While the
 * API of ticket #1425 is stubbed it is derived here from each team's own rows; the real API should answer it (a rule worth one
 * place, the server's).
 */
export function InviteAccessDialog({ ws, invite, open, onOpenChange, onRevoke }: { ws: string; invite: { id: string; email: string; role?: string; created_at?: string }; open: boolean; onOpenChange: (o: boolean) => void; onRevoke: () => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && <Body ws={ws} invite={invite} onRevoke={onRevoke} />}
    </Dialog>
  );
}

function Body({ ws, invite, onRevoke }: { ws: string; invite: { id: string; email: string; role?: string; created_at?: string }; onRevoke: () => void }) {
  const saved = useInviteDraft(ws, invite.id);
  const save = useTeamsMutation(ws, (v: Parameters<ReturnType<typeof teamsApi>["saveInvite"]>[2]) => teamsApi(ws).saveInvite(invite.id, invite.email, v));
  const [role, setRole] = useState<Role | null>(null);
  const [teamIds, setTeamIds] = useState<string[] | null>(null);
  const [exceptions, setExceptions] = useState<Exceptions | null>(null);

  const sheet = 'max-w-lg max-h-[85dvh] overflow-y-auto max-md:top-auto max-md:bottom-0 max-md:left-0 max-md:max-h-[92dvh] max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:p-4 max-md:pt-7';
  if (saved.isPending) return <DialogContent title="Edit invite" className={sheet}><p role="status" className="text-body text-muted">Loading…</p></DialogContent>;
  if (saved.isError) return <DialogContent title="Edit invite" className={sheet}><p role="alert" className="text-body text-error">Could not load this invite. Try again in a moment.</p></DialogContent>;

  const curRole = role ?? ((saved.data?.role ?? invite.role ?? 'member') as Role);
  const curTeams = teamIds ?? saved.data?.teamIds ?? [];
  const curEx = exceptions ?? saved.data?.exceptions ?? {};
  const dirty = role !== null || teamIds !== null || exceptions !== null;

  return (
    <DialogContent title="Edit invite" className={sheet} unsaved={dirty}>
      <p className="-mt-2 mb-3 text-label text-muted">{sentLabel(invite.created_at, saved.data?.sentLabel)}nothing applies until they accept</p>
      <div className="mt-3 flex flex-col gap-3">
        <div>
          <p className="mb-1.5 text-label font-semibold text-ink-secondary">Email</p>
          <p className="flex h-8 items-center rounded-[var(--radius-control)] border border-border-default bg-card px-2.5 text-body text-ink">{invite.email}</p>
        </div>
        <div>
          <p className="mb-1.5 text-label font-semibold text-ink-secondary">Role</p>
          <Segmented<Role> label="Role" value={curRole} onChange={setRole} options={[{ value: 'admin', label: 'Admin' }, { value: 'member', label: 'Member' }, { value: 'guest', label: 'Guest' }]} />
          {curRole === 'guest' && <p className="mt-1.5 text-label text-muted">Guests only see what is shared with their teams or with them.</p>}
        </div>
        <TeamsExceptionsFields ws={ws} subject={invite.email} teamIds={curTeams} onTeamIds={setTeamIds} exceptions={curEx} onExceptions={setExceptions} />
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <DialogClose asChild><Button type="button" variant="ghost" className="text-error" onClick={onRevoke}>Revoke invite</Button></DialogClose>
        <span className="flex gap-2">
          <DialogClose asChild><Button type="button" variant="secondary">Cancel</Button></DialogClose>
          <Button
            type="button"
            disabled={save.isPending}
            onClick={() => save.mutate({ role: curRole, teamIds: curTeams, exceptions: curEx }, { onSuccess: () => toast.success('Invite saved. It applies when they accept.'), onError: (e) => toast.error(apiErrorMessage(e, 'Could not save. Nothing changed.')) })}
          >
            {save.isPending ? 'Saving…' : 'Save invite'}
          </Button>
        </span>
      </div>
    </DialogContent>
  );
}

/** "Sent 14 Dec · " from the invite's own date (the stub's label only when the real one is missing). */
function sentLabel(createdAt: string | undefined, fallback: string | undefined): string {
  if (createdAt) return `Sent ${formatDate(createdAt)} · `;
  return fallback ? `${fallback} · ` : '';
}
