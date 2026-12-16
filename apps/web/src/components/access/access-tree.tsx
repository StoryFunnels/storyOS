'use client';

import { Database, Layers } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LevelMenu } from '@/components/access/level-menu';
import { nestRows, shownLevel, sourceWord } from '@/lib/teams-access-model';
import type { AccessDraft, AccessRow, DraftLevel } from '@/lib/teams-access-model';
import type { GrantRole } from '@/lib/access-model';

/**
 * Ticket #1427 — one list of every space with its databases nested, a level per row and a small label for where the level
 * comes from (Dara's mock, ticket #1426). The person page and the team page both draw THIS; they differ in the rows they
 * pass and the label words, never in how a row looks.
 */
export function SourcePill({ row, shown }: { row: AccessRow; shown: GrantRole | null }) {
  const word = sourceWord(row);
  if (!word || (shown === null && row.source !== 'exception')) return null;
  return (
    <span
      className={cn(
        'shrink-0 whitespace-nowrap rounded-full px-[7px] py-px text-[11px]',
        row.source === 'exception' ? 'bg-warning/15 text-warning-text' : row.source === 'everyone' || row.source === 'role' || row.source === 'database' ? 'bg-primary/10 text-primary-text' : 'bg-hover text-muted',
      )}
    >
      {word}
    </span>
  );
}

export function AccessTree({
  rows,
  draft,
  onSet,
  onSameAsSpace,
  whoLabel,
}: {
  rows: readonly AccessRow[];
  draft: AccessDraft;
  onSet: (key: string, level: DraftLevel) => void;
  /** A database row's "Same as space"; omit where the screen has no such thing. */
  onSameAsSpace?: (row: AccessRow) => void;
  /** Who the levels are for ("Omar Haddad", "Client services"), in each menu's accessible name. */
  whoLabel: string;
}) {
  return (
    <ul className="divide-y divide-border-default">
      {nestRows(rows).map(({ space, databases }) => (
        <li key={space.key}>
          <Row row={space} rows={rows} draft={draft} onSet={onSet} whoLabel={whoLabel} />
          {databases.map((db) => (
            <Row key={db.key} row={db} rows={rows} draft={draft} onSet={onSet} onSameAsSpace={onSameAsSpace} whoLabel={whoLabel} nested />
          ))}
        </li>
      ))}
    </ul>
  );
}

function Row({ row, rows, draft, onSet, onSameAsSpace, whoLabel, nested }: { row: AccessRow; rows: readonly AccessRow[]; draft: AccessDraft; onSet: (key: string, level: DraftLevel) => void; onSameAsSpace?: (row: AccessRow) => void; whoLabel: string; nested?: boolean }) {
  const shown = shownLevel(row, draft, rows);
  const edited = draft.has(row.key);
  const Icon = nested ? Database : Layers;
  return (
    <div className={cn('flex min-h-11 flex-wrap items-center gap-2.5 border-border-default px-3.5 py-2', nested && 'border-t pl-11', edited && 'bg-accent-soft/40')}>
      <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
      <span className={cn('min-w-0 flex-1 truncate text-body text-ink', nested ? 'font-medium' : 'font-semibold')}>{row.name}</span>
      {/* An edited row's source is now "Exception": the admin's pick is a personal one until it is saved. */}
      <SourcePill row={edited ? { ...row, source: 'exception' } : row} shown={shown} />
      <LevelMenu
        level={shown}
        onChange={(l) => onSet(row.key, l)}
        label={`${row.name} for ${whoLabel}`}
        disabled={row.locked}
        sameAsSpace={nested && onSameAsSpace ? () => onSameAsSpace(row) : undefined}
      />
    </div>
  );
}
