import { describe, expect, it } from 'vitest';
import { pickGrantRole } from '../src/access/grant-resolution';
import type { GrantRow } from '../src/access/grant-resolution';

/** Ticket #1425 / ADR-0019 — the arithmetic, pinned case by case. Every row is a plain object; nothing here touches a database. */
const SPACE = 's1';
const DB = 'd1';
let n = 0;
const g = (over: Partial<GrantRow>): GrantRow => ({
  id: `g${n++}`,
  workspaceId: 'w',
  userId: 'u',
  teamId: null,
  spaceId: null,
  databaseId: null,
  recordId: null,
  role: 'viewer',
  overridesTeams: false,
  createdBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});
const team = (over: Partial<GrantRow>) => g({ userId: null, teamId: 't1', ...over });
const exception = (over: Partial<GrantRow>) => g({ overridesTeams: true, ...over });
const pick = (grants: GrantRow[], sticky = false) => pickGrantRole(grants, { databaseId: DB, spaceId: SPACE, sticky })?.role ?? null;

describe('pickGrantRole', () => {
  it('no candidates: null (a grant on another space or database is not a candidate)', () => {
    expect(pick([])).toBeNull();
    expect(pick([g({ spaceId: 'other', role: 'editor' })])).toBeNull();
  });

  it('no exception: the MAX over personal and team grants', () => {
    expect(pick([team({ spaceId: SPACE, role: 'editor' }), g({ spaceId: SPACE, role: 'viewer' })])).toBe('editor');
    expect(pick([team({ spaceId: SPACE, role: 'viewer' }), g({ spaceId: SPACE, role: 'commenter' })])).toBe('commenter');
    expect(pick([team({ spaceId: SPACE, role: 'viewer' }), team({ teamId: 't2', spaceId: SPACE, role: 'contributor' })])).toBe('contributor');
  });

  it('a sticky restriction ignores the space grant; only a grant on the database opens it', () => {
    expect(pick([team({ spaceId: SPACE, role: 'editor' })], true)).toBeNull();
    expect(pick([team({ spaceId: SPACE, role: 'editor' }), team({ databaseId: DB, role: 'viewer' })], true)).toBe('viewer');
  });

  it('an explicit exception LOWERS a team grant for that person', () => {
    expect(pick([team({ spaceId: SPACE, role: 'editor' }), exception({ spaceId: SPACE, role: 'viewer' })])).toBe('viewer');
  });

  it('WITHOUT the flag, the same personal viewer grant does not lower anything (what a filter must KEEP)', () => {
    expect(pick([team({ spaceId: SPACE, role: 'editor' }), g({ spaceId: SPACE, role: 'viewer' })])).toBe('editor');
  });

  it('an exception also beats a team grant on the more specific scope', () => {
    expect(pick([exception({ spaceId: SPACE, role: 'viewer' }), team({ databaseId: DB, role: 'editor' })])).toBe('viewer');
  });

  it('only a plain personal grant on the database raises an exception on the space', () => {
    expect(pick([exception({ spaceId: SPACE, role: 'viewer' }), g({ databaseId: DB, role: 'editor' })])).toBe('editor');
    expect(pick([exception({ spaceId: SPACE, role: 'viewer' }), g({ databaseId: DB, role: 'commenter' }), team({ databaseId: DB, role: 'creator' })])).toBe('commenter');
  });

  it('an exception on the database wins over everything else', () => {
    expect(pick([exception({ databaseId: DB, role: 'commenter' }), g({ spaceId: SPACE, role: 'editor' }), team({ databaseId: DB, role: 'editor' })])).toBe('commenter');
  });

  it('an exception can add access the teams do not give (a personal grant with no team behind it)', () => {
    expect(pick([exception({ spaceId: SPACE, role: 'editor' })])).toBe('editor');
  });

  it('reports the deciding grant and the others', () => {
    const t = team({ spaceId: SPACE, role: 'viewer' });
    const p = g({ spaceId: SPACE, role: 'editor' });
    const out = pickGrantRole([t, p], { databaseId: DB, spaceId: SPACE })!;
    expect(out.grant).toBe(p);
    expect(out.others).toEqual([t]);
  });
});
