'use client';

import { Database, Layers, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Segmented } from '@/components/ui/segmented';
import { LevelMenu } from '@/components/access/level-menu';
import { teamsApi, useInviteDraft, useTeams, useTeamsMutation } from '@/lib/teams-api';
import type { GrantRole } from '@/lib/access-model';
import { GRANT_ROLE_ORDER } from '@/lib/access-model';
import { formatDate } from '@/lib/format';
import { levelWord, nestRows } from '@/lib/teams-access-model';
import type { AccessRow } from '@/lib/teams-access-model';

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
  const teams = useTeams(ws);
  const teamRows = useQueries({ queries: (teams.data ?? []).map((t) => ({ queryKey: ['teams-access', ws, 'team', t.id], queryFn: () => teamsApi(ws).teamRows(t.id) })) });
  const save = useTeamsMutation(ws, (v: Parameters<ReturnType<typeof teamsApi>["saveInvite"]>[2]) => teamsApi(ws).saveInvite(invite.id, invite.email, v));
  const [role, setRole] = useState<Role | null>(null);
  const [teamIds, setTeamIds] = useState<string[] | null>(null);
  const [exceptions, setExceptions] = useState<Record<string, GrantRole | null> | null>(null);

  const sheet = 'max-w-lg max-h-[85dvh] overflow-y-auto max-md:top-auto max-md:bottom-0 max-md:left-0 max-md:max-h-[92dvh] max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:p-4 max-md:pt-7';
  if (saved.isPending || teams.isPending || teamRows.some((q) => q.isPending)) return <DialogContent title="Edit invite" className={sheet}><p role="status" className="text-body text-muted">Loading…</p></DialogContent>;
  if (saved.isError || teams.isError || teamRows.some((q) => q.isError)) return <DialogContent title="Edit invite" className={sheet}><p role="alert" className="text-body text-error">Could not load this invite. Try again in a moment.</p></DialogContent>;

  const curRole = role ?? ((saved.data?.role ?? invite.role ?? 'member') as Role);
  const curTeams = teamIds ?? saved.data?.teamIds ?? [];
  const curEx = exceptions ?? saved.data?.exceptions ?? {};
  const rowsByTeam = new Map(teams.data.map((t, i) => [t.id, teamRows[i]!.data!] as const));
  const allRows: AccessRow[] = [...rowsByTeam.values()][0] ?? [];
  const gives = (key: string): GrantRole | null => {
    // An OPEN space is everyone's already (source 'everyone'), not something the team gives: leaving it out keeps the line true.
    const levels = curTeams.flatMap((t) => {
      const r = rowsByTeam.get(t)?.find((x) => x.key === key);
      return r && r.source !== 'everyone' && r.level ? [r.level] : [];
    });
    return levels.length ? levels.reduce((a, b) => (GRANT_ROLE_ORDER.indexOf(a) >= GRANT_ROLE_ORDER.indexOf(b) ? a : b)) : null;
  };
  const givenText = curTeams.length === 0 ? '' : allRows.filter((r) => r.kind === 'space' && gives(r.key)).map((r) => `${r.name} · ${levelWord(gives(r.key))}`).join(', ');
  const chosen = teams.data.filter((t) => curTeams.includes(t.id));
  const free = teams.data.filter((t) => !curTeams.includes(t.id));
  const exRows = allRows.filter((r) => r.key in curEx);
  const addable = nestRows(allRows).flatMap((g) => [g.space, ...g.databases]).filter((r) => !(r.key in curEx));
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
        <div>
          <p className="mb-1.5 text-label font-semibold text-ink-secondary">Teams</p>
          <div className="flex min-h-8 flex-wrap items-center gap-1.5 rounded-[var(--radius-control)] border border-border-default bg-card px-2 py-1">
            {chosen.map((t) => (
              <span key={t.id} className="inline-flex h-6 items-center gap-1.5 rounded bg-hover px-2 text-label text-ink">
                <span className="h-3.5 w-3.5 rounded-[3px]" style={{ background: t.color }} aria-hidden />
                {t.name}
                <button type="button" aria-label={`Remove ${t.name}`} className="text-faint hover:text-ink" onClick={() => setTeamIds(curTeams.filter((x) => x !== t.id))}><X className="h-3 w-3" aria-hidden /></button>
              </span>
            ))}
            {free.length > 0 && <Picker label="Add a team…" items={free.map((t) => ({ id: t.id, name: t.name }))} onPick={(id) => setTeamIds([...curTeams, id])} />}
          </div>
          {givenText && <p className="mt-1.5 text-label text-muted">{chosen.map((t) => t.name).join(' and ')} gives: {givenText}.</p>}
        </div>
        <div>
          <p className="mb-1.5 text-label font-semibold text-ink-secondary">Exceptions</p>
          <div className="rounded-[var(--radius-card)] border border-border-default bg-card">
            <ul className="divide-y divide-border-default">
              {exRows.map((r) => {
                const g = gives(r.key);
                const Icon = r.kind === 'database' ? Database : Layers;
                return (
                  <li key={r.key} className="flex min-h-11 flex-wrap items-center gap-2.5 px-3.5 py-2">
                    <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 text-body"><b className="font-semibold text-ink">{r.name}</b>{r.kind === 'database' && <span className="text-muted"> in {allRows.find((x) => x.kind === 'space' && x.id === r.spaceId)?.name}</span>} <span className="text-muted">{g ? `· team gives ${levelWord(g)}` : '· team gives no access'}</span></span>
                    <span className="shrink-0 rounded-full bg-warning/15 px-[7px] py-px text-[11px] text-warning-text">Exception</span>
                    <LevelMenu
                      level={curEx[r.key] ?? null}
                      label={`${r.name} for ${invite.email}`}
                      onChange={(l) => setExceptions({ ...curEx, [r.key]: l })}
                      onRemove={{ label: 'Remove exception', run: () => { const n = { ...curEx }; delete n[r.key]; setExceptions(n); } }}
                    />
                  </li>
                );
              })}
              <li className="px-3.5 py-2"><Picker label="Add exception" plus items={addable.map((r) => ({ id: r.key, name: r.kind === 'database' ? `   ${r.name}` : r.name }))} onPick={(key) => setExceptions({ ...curEx, [key]: 'viewer' })} /></li>
            </ul>
          </div>
        </div>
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

function Picker({ label, items, onPick, plus }: { label: string; items: { id: string; name: string }[]; onPick: (id: string) => void; plus?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className={plus ? 'inline-flex items-center gap-1 text-body font-semibold text-primary-text' : 'px-1 text-label text-muted hover:text-ink'}>{plus && <Plus className="h-3.5 w-3.5" aria-hidden />}{label}</button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-64 w-56 overflow-y-auto p-1">
        {items.map((i) => <button key={i.id} type="button" className="w-full whitespace-pre rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover" onClick={() => { setOpen(false); onPick(i.id); }}>{i.name}</button>)}
      </PopoverContent>
    </Popover>
  );
}
