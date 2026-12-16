'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api';
import { Avatar } from '@/components/ui/avatar';
import { EmptyState } from '@/components/ui/empty-state';
import { Segmented } from '@/components/ui/segmented';
import { SettingsBox, SettingsPageBody, SettingsPageHeader } from '@/components/settings/settings-chrome';
import { LevelMenu } from '@/components/access/level-menu';
import { SaveBar } from '@/components/access/save-bar';
import { teamsApi, useMatrix, useTeamsMutation } from '@/lib/teams-api';
import { levelWord, matrixColumns, nestRows, pendingChanges, setDraftLevel, shownLevel } from '@/lib/teams-access-model';
import type { AccessDraft, AccessRow, DraftLevel } from '@/lib/teams-access-model';

/**
 * Ticket #1427, screen 4 (Dara's mock, ticket #1426): spaces and databases down the side, teams (and the people who carry
 * exceptions) across, a level in each cell. Every column is its own draft, so one Save writes each column once. A person's
 * cell with no exception of their own says "team": they follow their teams there.
 */
type Column = { id: string; kind: 'team' | 'person'; name: string; color?: string; rows: AccessRow[] };

export default function AccessMatrixPage() {
  const { ws } = useParams<{ ws: string }>();
  const matrix = useMatrix(ws);
  const [mode, setMode] = useState<'teams' | 'people'>('teams');
  const [drafts, setDrafts] = useState<Record<string, AccessDraft>>({});

  const teamIds = matrix.data?.teams.map((t) => t.id) ?? [];
  const people = (matrix.data?.exceptionPeople ?? []);
  const personIds = people.map((p) => p.id);
  const teamQs = useQueries({ queries: teamIds.map((id) => ({ queryKey: ['teams-access', ws, 'team', id], queryFn: () => teamsApi(ws).teamRows(id) })) });
  const personQs = useQueries({ queries: personIds.map((id) => ({ queryKey: ['teams-access', ws, 'person', id], queryFn: () => teamsApi(ws).personRows(id) })) });
  const save = useTeamsMutation(ws, async (all: { col: Column; changes: ReturnType<typeof pendingChanges> }[]) => {
    for (const { col, changes } of all) await (col.kind === 'team' ? teamsApi(ws).saveTeam(col.id, changes) : teamsApi(ws).savePerson(col.id, changes));
  });

  if (matrix.isPending || teamQs.some((q) => q.isPending) || personQs.some((q) => q.isPending)) return <p className="text-body text-muted">Loading…</p>;
  if (matrix.isError || teamQs.some((q) => q.isError) || personQs.some((q) => q.isError)) return <p role="alert" className="text-body text-error">Could not load the access matrix. Try again in a moment.</p>;

  const teamCols: Column[] = matrix.data.teams.map((t, i) => ({ id: t.id, kind: 'team' as const, name: t.name, color: t.color, rows: teamQs[i]!.data! }));
  const personCols: Column[] = people.map((p, i) => ({ id: p.id, kind: 'person' as const, name: p.name, rows: personQs[i]!.data! }));
  // People view: only the people with an exception. Teams view: the teams, then those people.
  const columns: Column[] = matrixColumns(mode, teamCols, personCols);
  const lead = (columns[0] ?? teamCols[0])?.rows ?? [];
  const entries = columns.map((col) => ({ col, changes: pendingChanges(col.rows, drafts[col.id] ?? new Map()) })).filter((e) => e.changes.length > 0);
  const total = entries.reduce((n, e) => n + e.changes.length, 0);
  const first = entries[0]?.changes[0];
  const summary = total === 1 && first ? `1 change · ${lead.find((r) => r.id === first.id && r.kind === first.kind)?.name} for ${entries[0]!.col.name}: ${levelWord(first.level === 'same' ? null : first.level)}` : undefined;

  const set = (col: Column, key: string, level: DraftLevel) => setDrafts((d) => ({ ...d, [col.id]: setDraftLevel(d[col.id] ?? new Map(), col.rows, key, level) }));
  const onSave = () =>
    save.mutate(entries, {
      onSuccess: () => { setDrafts({}); toast.success(`Saved ${total} ${total === 1 ? 'change' : 'changes'}`); },
      onError: (e) => toast.error(apiErrorMessage(e, 'Could not save. Nothing changed.')),
    });

  return (
    <SettingsPageBody>
      <SettingsPageHeader
        title="Access"
        lead="Every space and database against every team. Click a cell to change it."
        action={<Segmented label="Columns" value={mode} onChange={setMode} options={[{ value: 'teams', label: 'Teams' }, { value: 'people', label: 'People' }]} />}
      />
      <SettingsBox>
        {columns.length === 0 ? <EmptyState variant="list" title="No one has an exception yet. Set one from a person's page." /> : null}
        <div className="overflow-x-auto" hidden={columns.length === 0}>
          <table className="w-full border-separate border-spacing-0 text-label">
            <thead>
              <tr>
                <th className="sticky left-0 z-10 border-b border-border-default bg-card px-3 py-2 text-left font-semibold text-ink-secondary">Space / database</th>
                {columns.map((c) => (
                  <th key={c.id} className={`min-w-[110px] border-b border-border-default bg-card px-2 py-2 align-bottom font-semibold ${c.kind === 'person' ? 'text-warning-text' : 'text-ink-secondary'}`}>
                    <div className="flex flex-col items-center gap-1">
                      {c.kind === 'team' ? <span className="grid h-6 w-6 place-items-center rounded-[5px] text-[11px] font-bold text-white" style={{ background: c.color }}>{c.name.slice(0, 2)}</span> : <Avatar userId={c.id} name={c.name} size={24} />}
                      {c.kind === 'person' ? (
                        <Link href={`/w/${ws}/settings/members/${c.id}`} className="max-w-[104px] text-center leading-tight underline-offset-2 hover:underline">{c.name.split(' ')[0]}</Link>
                      ) : (
                        <span className="max-w-[104px] text-center leading-tight">{c.name}</span>
                      )}
                      {c.kind === 'person' && <span className="text-[10px] font-normal">exception</span>}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {nestRows(lead).flatMap(({ space, databases }) => [space, ...databases]).map((r) => (
                <tr key={r.key}>
                  <td className={`sticky left-0 z-10 whitespace-nowrap border-b border-border-default bg-card px-3 py-1.5 ${r.kind === 'database' ? 'pl-7 text-ink-secondary' : 'font-semibold text-ink'}`}>{r.kind === 'database' ? '▤ ' : '▣ '}{r.name}</td>
                  {columns.map((c) => {
                    const row = c.rows.find((x) => x.key === r.key)!;
                    const draft = drafts[c.id] ?? new Map();
                    const inherits = c.kind === 'person' && row.source !== 'exception' && !draft.has(row.key);
                    return (
                      <td key={c.id} className="border-b border-border-default px-1.5 py-1 text-center">
                        {inherits ? (
                          <span className="italic text-faint">team</span>
                        ) : c.kind === 'team' && row.source === 'everyone' ? (
                          // An OPEN space is every member's already, at their role baseline: no team grants it, so it is shown, tagged, and not editable here.
                          <span className="inline-flex flex-col items-center leading-tight text-muted" data-testid="matrix-everyone-cell">
                            <span className="text-label text-ink-secondary">{levelWord(row.level)}</span>
                            <span className="text-[10px] uppercase tracking-wide text-faint">Everyone</span>
                          </span>
                        ) : (
                          <LevelMenu variant="cell" level={shownLevel(row, draft, c.rows)} label={`${r.name} for ${c.name}`} onChange={(l) => set(c, row.key, l)} sameAsSpace={r.kind === 'database' && c.kind === 'team' ? () => set(c, row.key, 'same') : undefined} />
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SettingsBox>
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-label text-muted">
        <span><span className="text-faint">—</span> no access</span>
        <span><i>team</i> follows their teams here (none = no access)</span>
        <span className="text-warning-text">Orange columns are people with an exception</span>
      </p>
      <SaveBar count={total} summary={summary} saving={save.isPending} onDiscard={() => setDrafts({})} onSave={onSave} />
    </SettingsPageBody>
  );
}
