'use client';

import { Database, Layers, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { LevelMenu } from '@/components/access/level-menu';
import { teamsApi, useTeams } from '@/lib/teams-api';
import type { GrantRole } from '@/lib/access-model';
import { GRANT_ROLE_ORDER } from '@/lib/access-model';
import { levelWord, nestRows } from '@/lib/teams-access-model';
import type { AccessRow } from '@/lib/teams-access-model';

export type Exceptions = Record<string, GrantRole | null>;

/**
 * Ticket #1456 — the Teams and Exceptions part of an invite, ONE control for both dialogs that hold an invite: the one that SENDS it
 * (Members, Invite) and the one that EDITS a pending one (ticket #1427, screen 5). Dara's mock draws them the same; two copies drifted
 * once already (the send dialog had no team picker at all), so this is the only place either is drawn.
 *
 * "Client services gives: …" is what the chosen teams give, shown so the admin sees what an exception changes. While the API of ticket
 * #1425 is stubbed it is derived from each team's own rows (see teams-api); the server decides what a person effectively gets.
 * Renders nothing in a workspace with no teams (nothing to pick, nothing for an exception to differ from).
 */
export function TeamsExceptionsFields({ ws, subject, teamIds, onTeamIds, exceptions, onExceptions }: { ws: string; subject: string; teamIds: string[]; onTeamIds: (ids: string[]) => void; exceptions: Exceptions; onExceptions: (next: Exceptions) => void }) {
  const teams = useTeams(ws);
  const teamRows = useQueries({ queries: (teams.data ?? []).map((t) => ({ queryKey: ['teams-access', ws, 'team', t.id], queryFn: () => teamsApi(ws).teamRows(t.id) })) });
  if (teams.isPending || teamRows.some((q) => q.isPending)) return <p role="status" className="text-label text-muted">Loading teams…</p>;
  if (teams.isError || teamRows.some((q) => q.isError)) return <p role="alert" className="text-label text-error">Could not load teams. Try again in a moment.</p>;
  if (teams.data.length === 0) return null;

  const rowsByTeam = new Map(teams.data.map((t, i) => [t.id, teamRows[i]!.data!] as const));
  const allRows: AccessRow[] = [...rowsByTeam.values()][0] ?? [];
  const gives = (key: string): GrantRole | null => {
    // An OPEN space is everyone's already (source 'everyone'), not something the team gives: leaving it out keeps the line true.
    const levels = teamIds.flatMap((t) => {
      const r = rowsByTeam.get(t)?.find((x) => x.key === key);
      return r && r.source !== 'everyone' && r.level ? [r.level] : [];
    });
    return levels.length ? levels.reduce((a, b) => (GRANT_ROLE_ORDER.indexOf(a) >= GRANT_ROLE_ORDER.indexOf(b) ? a : b)) : null;
  };
  const givenText = teamIds.length === 0 ? '' : allRows.filter((r) => r.kind === 'space' && gives(r.key)).map((r) => `${r.name} · ${levelWord(gives(r.key))}`).join(', ');
  const chosen = teams.data.filter((t) => teamIds.includes(t.id));
  const free = teams.data.filter((t) => !teamIds.includes(t.id));
  const exRows = allRows.filter((r) => r.key in exceptions);
  const addable = nestRows(allRows).flatMap((g) => [g.space, ...g.databases]).filter((r) => !(r.key in exceptions));

  return (
    <>
      <div>
        <p className="mb-1.5 text-label font-semibold text-ink-secondary">Teams</p>
        <div className="flex min-h-8 flex-wrap items-center gap-1.5 rounded-[var(--radius-control)] border border-border-default bg-card px-2 py-1">
          {chosen.map((t) => (
            <span key={t.id} className="inline-flex h-6 items-center gap-1.5 rounded bg-hover px-2 text-label text-ink">
              <span className="h-3.5 w-3.5 rounded-[3px]" style={{ background: t.color }} aria-hidden />
              {t.name}
              <button type="button" aria-label={`Remove ${t.name}`} className="text-faint hover:text-ink" onClick={() => onTeamIds(teamIds.filter((x) => x !== t.id))}><X className="h-3 w-3" aria-hidden /></button>
            </span>
          ))}
          {free.length > 0 && <Picker label="Add a team…" items={free.map((t) => ({ id: t.id, name: t.name }))} onPick={(id) => onTeamIds([...teamIds, id])} />}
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
                    level={exceptions[r.key] ?? null}
                    label={`${r.name} for ${subject}`}
                    onChange={(l) => onExceptions({ ...exceptions, [r.key]: l })}
                    onRemove={{ label: 'Remove exception', run: () => { const n = { ...exceptions }; delete n[r.key]; onExceptions(n); } }}
                  />
                </li>
              );
            })}
            {/* Starts at what the teams already give (never lower than they would): an exception can raise or lower from there, ticket #1456. */}
            <li className="px-3.5 py-2"><Picker label="Add exception" plus items={addable.map((r) => ({ id: r.key, name: r.kind === 'database' ? `   ${r.name}` : r.name }))} onPick={(key) => onExceptions({ ...exceptions, [key]: gives(key) ?? 'viewer' })} /></li>
          </ul>
        </div>
      </div>
    </>
  );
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
