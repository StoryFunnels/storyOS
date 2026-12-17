'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { teamsApi, usePeople, useTeams } from '@/lib/teams-api';
import type { AccessRow } from '@/lib/teams-access-model';

/** Ticket #1427 — "Copy access from…" a person or a team (Dara's mock): picks a source and hands its rows back; the page turns them into a DRAFT, so nothing is written until Save. */
export function CopyAccessMenu({ ws, excludePersonId, excludeTeamId, onPick }: { ws: string; excludePersonId?: string; excludeTeamId?: string; onPick: (from: AccessRow[]) => void }) {
  const [open, setOpen] = useState(false);
  const teams = useTeams(ws);
  const people = usePeople(ws);
  const choose = async (load: () => Promise<AccessRow[]>) => {
    setOpen(false);
    onPick(await load());
  };
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="secondary">Copy access from…</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 p-1">
        <p className="px-2 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wider text-faint">Teams</p>
        {(teams.data ?? []).filter((t) => t.id !== excludeTeamId).map((t) => (
          <button key={t.id} type="button" onClick={() => void choose(() => teamsApi(ws).teamRows(t.id))} className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover">{t.name}</button>
        ))}
        <p className="px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-faint">People</p>
        {(people.data ?? []).filter((p) => p.id !== excludePersonId && p.role !== 'admin').map((p) => (
          <button key={p.id} type="button" onClick={() => void choose(() => teamsApi(ws).personRows(p.id))} className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-label text-ink hover:bg-hover">{p.name}</button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
