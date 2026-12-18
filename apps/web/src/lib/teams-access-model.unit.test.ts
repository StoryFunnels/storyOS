import { describe, expect, it } from 'vitest';
import { addPersonLevel, copyAccessFrom, matrixColumns, nestRows, pendingChanges, rowKey, setDraftLevel, shownLevel, teamGrantCount, teamNameProblem } from './teams-access-model';
import type { AccessDraft, AccessRow, DraftLevel } from './teams-access-model';

const row = (kind: AccessRow['kind'], id: string, over: Partial<AccessRow> = {}): AccessRow => ({
  key: rowKey(kind, id), kind, id, name: id, spaceId: kind === 'space' ? id : 'studio', level: null, source: null, locked: false, ...over,
});
const rows: AccessRow[] = [
  row('space', 'studio', { name: 'Studio', level: 'editor', source: 'team', viaTeam: 'Group' }),
  row('database', 'jobs', { name: 'Jobs', level: 'editor', source: 'team', viaTeam: 'Group' }),
  row('database', 'clients', { name: 'Clients', level: null }),
  row('space', 'general', { name: 'General', level: 'viewer', source: 'exception' }),
  row('space', 'admin-only', { name: 'Admin only', level: 'creator', source: 'role', locked: true }),
];
const none: AccessDraft = new Map();

describe('shownLevel', () => {
  it('shows the saved level until the admin edits the row, and a draft of "no access" is not the saved level', () => {
    expect(shownLevel(rows[0]!, none)).toBe('editor');
    expect(shownLevel(rows[0]!, new Map([[rows[0]!.key, 'viewer' as const]]))).toBe('viewer');
    expect(shownLevel(rows[0]!, new Map([[rows[0]!.key, null]]))).toBeNull();
  });
});

describe('pendingChanges', () => {
  it('sends nothing for an untouched draft', () => {
    expect(pendingChanges(rows, none)).toEqual([]);
  });
  it('sends only the rows whose level really differs, including removing an exception', () => {
    const draft = new Map<string, DraftLevel>([
      [rowKey('space', 'general'), null],
      [rowKey('database', 'clients'), 'viewer'],
      [rowKey('database', 'jobs'), 'editor'],
    ]);
    expect(pendingChanges(rows, draft)).toEqual([
      { kind: 'database', id: 'clients', level: 'viewer' },
      { kind: 'space', id: 'general', level: null },
    ]);
  });
  it('never sends a locked row, whatever the draft says', () => {
    expect(pendingChanges(rows, new Map([[rowKey('space', 'admin-only'), 'viewer' as const]]))).toEqual([]);
  });
});

describe('setDraftLevel', () => {
  it('picking the saved level again drops the edit; a locked row cannot be edited', () => {
    const edited = setDraftLevel(none, rows, rowKey('space', 'studio'), 'viewer');
    expect(edited.size).toBe(1);
    expect(setDraftLevel(edited, rows, rowKey('space', 'studio'), 'editor').size).toBe(0);
    expect(setDraftLevel(none, rows, rowKey('space', 'admin-only'), 'viewer')).toBe(none);
  });
  it('is one Save for six spaces: six edits become six changes', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => row('space', id));
    let draft: AccessDraft = none;
    for (const r of six) draft = setDraftLevel(draft, six, r.key, 'editor');
    expect(pendingChanges(six, draft)).toHaveLength(6);
  });
});

describe('copyAccessFrom', () => {
  it('makes the rows match the source, sends no-access for what the source does not reach, and leaves locked rows alone', () => {
    const source: AccessRow[] = [row('space', 'general', { level: 'editor' }), row('space', 'studio', { level: 'editor' })];
    const draft = copyAccessFrom(rows, source);
    expect(pendingChanges(rows, draft)).toEqual([
      { kind: 'database', id: 'jobs', level: null },
      { kind: 'space', id: 'general', level: 'editor' },
    ]);
  });
});

describe('nestRows', () => {
  it('puts each space first with its databases under it, in the order the server listed them (never re-sorted)', () => {
    expect(nestRows(rows).map((g) => [g.space.id, g.databases.map((d) => d.id)])).toEqual([
      ['studio', ['jobs', 'clients']],
      ['general', []],
      ['admin-only', []],
    ]);
  });
});

describe('a database that follows its space', () => {
  const sp = row('space', 'm', { level: 'contributor', source: 'team' });
  const follows = row('database', 'posts', { spaceId: 'm', level: 'contributor', source: 'follows' });
  const own = row('database', 'camps', { spaceId: 'm', level: null, source: 'database' });
  const all = [sp, follows, own];
  it('"same as space" on a row that already follows is no change, and on an override it removes the override', () => {
    expect(pendingChanges(all, new Map([[follows.key, 'same' as const]]))).toEqual([]);
    expect(pendingChanges(all, new Map([[own.key, 'same' as const]]))).toEqual([{ kind: 'database', id: 'camps', level: 'same' }]);
  });
  it('shows the space\'s level while the draft says same-as-space, and "no access" is a real, different state', () => {
    expect(shownLevel(own, new Map([[own.key, 'same' as const]]), all)).toBe('contributor');
    expect(shownLevel(follows, new Map([[follows.key, null]]), all)).toBeNull();
    expect(pendingChanges(all, new Map([[follows.key, null]]))).toEqual([{ kind: 'database', id: 'posts', level: null }]);
  });
  it('picking a level a following row already shows still makes it its own override (it stops following)', () => {
    expect(pendingChanges(all, new Map([[follows.key, 'contributor' as const]]))).toEqual([{ kind: 'database', id: 'posts', level: 'contributor' }]);
  });
});

describe('matrixColumns (ticket #1427: the People tab crashed on an inverted fetch)', () => {
  const teams = ['Studio', 'Finance'];
  const people = ['Omar'];
  it('People view with one exception person has exactly that person', () => {
    expect(matrixColumns('people', teams, people)).toEqual(['Omar']);
  });
  it('People view with nobody on exception is empty, not a crash', () => {
    expect(matrixColumns('people', teams, [])).toEqual([]);
  });
  it('Teams view keeps the teams and then the exception people', () => {
    expect(matrixColumns('teams', teams, people)).toEqual(['Studio', 'Finance', 'Omar']);
  });
});

describe('addPersonLevel (ticket #1456): Add person never lowers someone', () => {
  it('starts at the highest level their teams already give', () => {
    expect(addPersonLevel(['editor', 'viewer'])).toBe('editor');
    expect(addPersonLevel([null, 'creator', 'commenter'])).toBe('creator');
  });
  it('starts at view when no team gives access (or they have no team)', () => {
    expect(addPersonLevel([])).toBe('viewer');
    expect(addPersonLevel([null, null])).toBe('viewer');
  });
});

describe('teamGrantCount (ticket #1461)', () => {
  it("counts only the team's own grants: not an open space, a database that follows its space, or an empty row", () => {
    const team: AccessRow[] = [
      row('space', 'studio', { level: 'editor', source: null }),
      row('database', 'jobs', { level: 'viewer', source: 'database' }),
      row('database', 'clients', { level: 'editor', source: 'follows' }),
      row('space', 'open', { level: 'viewer', source: 'everyone', locked: true }),
      row('space', 'none', { level: null }),
    ];
    expect(teamGrantCount(team)).toBe(2);
    expect(teamGrantCount([])).toBe(0);
  });
});

describe('teamNameProblem (ticket #1461)', () => {
  it('accepts a name, refuses blank, over 80, and another team\'s name in any case', () => {
    expect(teamNameProblem('Design', ['Ops'])).toBeNull();
    expect(teamNameProblem('   ', [])).toBe('Give the team a name.');
    expect(teamNameProblem('x'.repeat(80), [])).toBeNull();
    expect(teamNameProblem('x'.repeat(81), [])).toContain('at most 80');
    expect(teamNameProblem(' design ', ['Design'])).toBe('A team with that name already exists.');
  });

  it("renaming a team to its own name is not a clash: the caller leaves the team itself out of `others`", () => {
    expect(teamNameProblem('Design', [])).toBeNull();
  });
});
