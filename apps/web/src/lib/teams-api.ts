'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GRANT_ROLE_ORDER } from '@/lib/access-model';
import type { GrantRole } from '@/lib/access-model';
import { rowKey } from '@/lib/teams-access-model';
import type { AccessChange, AccessRow } from '@/lib/teams-access-model';

/**
 * Ticket #1427 — the Teams access screens' reads and writes.
 *
 * !! STUB. Ticket #1425 (Marek's API) has not posted its endpoint shapes, so every function on `teamsApi` answers from an
 * in-memory Pinewood store. The screens read ONLY through the hooks below, and the hooks read ONLY through `teamsApi`, so
 * landing the real API is a change to the bodies in this one file. Do not merge with the stub still answering: the
 * `TEAMS_API_IS_STUB` flag is what the screens show a banner from, so it cannot be forgotten.
 *
 * Effective access (what a person gets and where it comes from) is the SERVER's rule; the stub below imitates the decided
 * model of ticket #1021 only far enough to draw the mocks: highest team level wins, a personal exception overrides (and may
 * lower), a database follows its space unless it carries its own entry, and "Everyone" spaces give the whole workspace a level.
 */
export const TEAMS_API_IS_STUB = true;

export interface TeamSummary { id: string; name: string; color: string; memberIds: string[] }
export interface PersonSummary { id: string; name: string; email: string; role: 'admin' | 'member' | 'guest'; teamIds: string[] }
export interface SpaceShape { id: string; name: string; databases: { id: string; name: string }[]; everyone: GrantRole | null }

interface Store {
  teams: TeamSummary[];
  people: PersonSummary[];
  spaces: SpaceShape[];
  /** team id → row key → level (an absent key on a database = follows its space). */
  teamLevels: Record<string, Record<string, GrantRole | null>>;
  /** person id → row key → level, `null` = an explicit "no access" exception. */
  exceptions: Record<string, Record<string, GrantRole | null>>;
  invites: Record<string, InviteDraft>;
}

export interface InviteDraft {
  id: string;
  email: string;
  sentLabel: string;
  role: 'admin' | 'member' | 'guest';
  teamIds: string[];
  exceptions: Record<string, GrantRole | null>;
}

const PEOPLE: PersonSummary[] = [
  { id: 'maya', name: 'Maya Chen', email: 'maya.chen@pinewood.example', role: 'admin', teamIds: ['studio'] },
  { id: 'dana', name: 'Dana Okafor', email: 'dana.okafor@pinewood.example', role: 'admin', teamIds: ['studio', 'cs'] },
  { id: 'omar', name: 'Omar Haddad', email: 'omar.haddad@pinewood.example', role: 'member', teamIds: ['studio', 'cs'] },
  { id: 'leah', name: 'Leah Brandt', email: 'leah.brandt@pinewood.example', role: 'member', teamIds: ['studio'] },
  { id: 'jonah', name: 'Jonah Whitfield', email: 'jonah.whitfield@pinewood.example', role: 'member', teamIds: ['cs'] },
  { id: 'rosa', name: 'Rosa Alvarez', email: 'rosa.alvarez@pinewood.example', role: 'guest', teamIds: [] },
];
const SPACES: SpaceShape[] = [
  { id: 'projects', name: 'Projects', everyone: null, databases: [{ id: 'projects-db', name: 'Projects' }, { id: 'tasks', name: 'Tasks' }] },
  { id: 'clients', name: 'Clients', everyone: null, databases: [{ id: 'clients-db', name: 'Clients' }, { id: 'quotes', name: 'Quotes' }] },
  { id: 'finance', name: 'Finance', everyone: null, databases: [{ id: 'invoices', name: 'Invoices' }, { id: 'expenses', name: 'Expenses' }] },
  { id: 'marketing', name: 'Marketing', everyone: null, databases: [{ id: 'posts', name: 'Posts' }, { id: 'campaigns', name: 'Campaigns' }] },
  { id: 'hiring', name: 'Hiring', everyone: 'viewer', databases: [{ id: 'candidates', name: 'Candidates' }] },
];
const k = rowKey;
const seenSpaces = new Set<string>();
const store: Store = {
  teams: [
    { id: 'studio', name: 'Studio', color: '#3d5296', memberIds: ['maya', 'dana', 'omar', 'leah'] },
    { id: 'cs', name: 'Client services', color: '#2d7a4f', memberIds: ['dana', 'omar', 'jonah'] },
    { id: 'fin', name: 'Finance', color: '#c9701f', memberIds: [] },
  ],
  people: PEOPLE,
  spaces: SPACES,
  teamLevels: {
    studio: { [k('space', 'projects')]: 'editor', [k('space', 'marketing')]: 'editor' },
    cs: { [k('space', 'clients')]: 'editor', [k('database', 'quotes')]: 'creator', [k('space', 'marketing')]: 'contributor', [k('database', 'campaigns')]: null },
    fin: { [k('space', 'finance')]: 'creator' },
  },
  exceptions: {
    omar: { [k('database', 'quotes')]: 'contributor', [k('space', 'marketing')]: 'commenter' },
    rosa: { [k('space', 'projects')]: 'commenter' },
    jonah: { [k('space', 'projects')]: 'editor' },
  },
  invites: {
    kim: { id: 'kim', email: 'kim@bluefern.example', sentLabel: 'Sent 14 Dec', role: 'guest', teamIds: ['cs'], exceptions: { [k('space', 'clients')]: 'commenter', [k('database', 'quotes')]: null } },
  },
};

const rankOf = (l: GrantRole) => GRANT_ROLE_ORDER.indexOf(l);
const best = (levels: GrantRole[]): GrantRole | null => (levels.length ? levels.reduce((a, b) => (rankOf(a) >= rankOf(b) ? a : b)) : null);
const teamName = (id: string) => store.teams.find((t) => t.id === id)?.name ?? id;

/** One person's rows (also an invite's: it has teams and exceptions the same way). */
function rowsFor(teamIds: string[], exceptions: Record<string, GrantRole | null>): AccessRow[] {
  const out: AccessRow[] = [];
  for (const space of store.spaces) {
    const sKey = k('space', space.id);
    const viaTeams = teamIds.flatMap((t) => (store.teamLevels[t]?.[sKey] ? [{ t, level: store.teamLevels[t]![sKey]! }] : []));
    const bestTeam = best(viaTeams.map((v) => v.level));
    const spaceLevel = (key: string, teamLevel: GrantRole | null, team: string | undefined, everyone: GrantRole | null) =>
      key in exceptions
        ? { level: exceptions[key] ?? null, source: 'exception' as const, viaTeam: undefined }
        : teamLevel
          ? { level: teamLevel, source: 'team' as const, viaTeam: team }
          : everyone
            ? { level: everyone, source: 'everyone' as const, viaTeam: undefined }
            : { level: null, source: null, viaTeam: undefined };
    const sp = spaceLevel(sKey, bestTeam, viaTeams.find((v) => v.level === bestTeam)?.t ? teamName(viaTeams.find((v) => v.level === bestTeam)!.t) : undefined, space.everyone);
    out.push({ key: sKey, kind: 'space', id: space.id, name: space.name, spaceId: space.id, locked: false, ...sp });
    for (const db of space.databases) {
      const dKey = k('database', db.id);
      const own = teamIds.flatMap((t) => (store.teamLevels[t] && dKey in store.teamLevels[t]! ? [{ t, level: store.teamLevels[t]![dKey] ?? null }] : []));
      const bestOwn = best(own.flatMap((v) => (v.level ? [v.level] : [])));
      const dbRow = dKey in exceptions
        ? { level: exceptions[dKey] ?? null, source: 'exception' as const, viaTeam: undefined }
        : own.length > 0
          ? { level: bestOwn, source: 'team' as const, viaTeam: teamName((own.find((v) => v.level === bestOwn) ?? own[0]!).t) }
          : sp;
      out.push({ key: dKey, kind: 'database', id: db.id, name: db.name, spaceId: space.id, locked: false, ...dbRow });
    }
  }
  return out;
}

const wait = <T,>(v: T): Promise<T> => new Promise((r) => setTimeout(() => r(structuredClone(v)), 40));

export const teamsApi = {
  teams: () => wait(store.teams),
  people: () => wait(store.people),
  spaces: () => wait(store.spaces),
  personRows: (id: string) => wait(rowsFor(store.people.find((p) => p.id === id)?.teamIds ?? [], store.exceptions[id] ?? {})),
  /** A team's own rows: what the TEAM is given; the source label says whether a database differs from its space. */
  teamRows: (teamId: string) =>
    wait(
      store.spaces.flatMap((space): AccessRow[] => {
        const lv = store.teamLevels[teamId] ?? {};
        const sLevel = lv[k('space', space.id)] ?? null;
        const base = { spaceId: space.id, locked: false } as const;
        return [
          { ...base, key: k('space', space.id), kind: 'space', id: space.id, name: space.name, level: sLevel ?? space.everyone, source: sLevel ? null : space.everyone ? 'everyone' : null },
          ...space.databases.map((db): AccessRow => {
            const dk = k('database', db.id);
            const has = dk in lv;
            return { ...base, key: dk, kind: 'database', id: db.id, name: db.name, level: has ? (lv[dk] ?? null) : (sLevel ?? space.everyone), source: has ? 'database' : sLevel ? 'follows' : space.everyone ? 'everyone' : null };
          }),
        ];
      }),
    ),
  inviteRows: (id: string) => wait(rowsFor(store.invites[id]?.teamIds ?? [], store.invites[id]?.exceptions ?? {})),
  invites: () => wait(Object.values(store.invites)),
  matrix: () =>
    wait({
      teams: store.teams,
      exceptionPeople: store.people.filter((p) => Object.keys(store.exceptions[p.id] ?? {}).length > 0),
      spaces: store.spaces,
      teamLevels: store.teamLevels,
      exceptions: store.exceptions,
    }),
  async savePerson(id: string, changes: AccessChange[]) {
    const ex = (store.exceptions[id] ??= {});
    for (const c of changes) {
      const key = k(c.kind, c.id);
      if (c.level === 'same') delete ex[key];
      else ex[key] = c.level; // the screen's "No access" (null) is an explicit exception, never a silent delete
    }
    return wait(true);
  },
  async saveTeam(teamId: string, changes: AccessChange[]) {
    const lv = (store.teamLevels[teamId] ??= {});
    for (const c of changes) {
      const key = k(c.kind, c.id);
      if (c.level === 'same') delete lv[key];
      else lv[key] = c.level;
    }
    return wait(true);
  },
  /** Upsert: a real invite has no entry here until its first edit (the API of ticket #1425 will own invites' teams and exceptions). */
  async saveInvite(id: string, email: string, draft: Omit<InviteDraft, 'id' | 'sentLabel' | 'email'>) {
    store.invites[id] = { id, email, sentLabel: store.invites[id]?.sentLabel ?? '', ...draft };
    return wait(true);
  },
  invite: (id: string) => wait(store.invites[id] ?? null),
  /** The Share dialog's state for ONE space: who has it through a team, and which people hold an exception. Keyed by any space id (a real one has no entries until someone shares it). */
  shareState: (spaceId: string) => {
    const key = k('space', spaceId);
    // What the server does when a space is created (ticket #1021, decision 2): the creator's team gets it at Can edit and nobody else does.
    // The stub imitates that once per space it has never seen, so a real space in the sandbox opens the way a new one will.
    if (!seenSpaces.has(spaceId) && !store.teams.some((t) => store.teamLevels[t.id]?.[key])) store.teamLevels['studio']![key] = 'editor';
    seenSpaces.add(spaceId);
    return wait({
      teams: store.teams.flatMap((t) => (store.teamLevels[t.id]?.[key] ? [{ team: t, level: store.teamLevels[t.id]![key]! }] : [])),
      people: store.people.flatMap((p) =>
        key in (store.exceptions[p.id] ?? {})
          ? [{ person: p, level: store.exceptions[p.id]![key] ?? null, teamHasAccess: p.teamIds.some((t) => store.teamLevels[t]?.[key]) }]
          : [],
      ),
      allTeams: store.teams,
      allPeople: store.people.filter((p) => p.role !== 'admin'),
      myTeamIds: ['studio'],
    });
  },
  async setSpaceTeamLevel(spaceId: string, teamId: string, level: GrantRole | null) {
    const lv = (store.teamLevels[teamId] ??= {});
    if (level === null) delete lv[k('space', spaceId)];
    else lv[k('space', spaceId)] = level;
    return wait(true);
  },
  async setSpaceException(spaceId: string, userId: string, level: GrantRole | null | 'remove') {
    const ex = (store.exceptions[userId] ??= {});
    if (level === 'remove') delete ex[k('space', spaceId)];
    else ex[k('space', spaceId)] = level;
    return wait(true);
  },
  async setTeamMembers(teamId: string, memberIds: string[]) {
    const t = store.teams.find((x) => x.id === teamId);
    if (t) t.memberIds = memberIds;
    for (const p of store.people) p.teamIds = store.teams.filter((x) => x.memberIds.includes(p.id)).map((x) => x.id);
    return wait(true);
  },
};

const KEY = (ws: string, ...rest: string[]) => ['teams-access', ws, ...rest] as const;

export const useTeams = (ws: string) => useQuery({ queryKey: KEY(ws, 'teams'), queryFn: teamsApi.teams });
export const usePeople = (ws: string) => useQuery({ queryKey: KEY(ws, 'people'), queryFn: teamsApi.people });
export const useSpaces = (ws: string) => useQuery({ queryKey: KEY(ws, 'spaces'), queryFn: teamsApi.spaces });
export const usePersonRows = (ws: string, id: string) => useQuery({ queryKey: KEY(ws, 'person', id), queryFn: () => teamsApi.personRows(id) });
export const useTeamRows = (ws: string, id: string) => useQuery({ queryKey: KEY(ws, 'team', id), queryFn: () => teamsApi.teamRows(id) });
export const useInviteDraft = (ws: string, id: string) => useQuery({ queryKey: KEY(ws, 'invite', id), queryFn: () => teamsApi.invite(id) });
export const useShareState = (ws: string, spaceId: string) => useQuery({ queryKey: KEY(ws, 'share', spaceId), queryFn: () => teamsApi.shareState(spaceId) });
export const useMatrix = (ws: string) => useQuery({ queryKey: KEY(ws, 'matrix'), queryFn: teamsApi.matrix });

/** Every write refreshes every teams-access read: one list of reads is cheaper than a wrong "fresh" one. */
export function useTeamsMutation<A>(ws: string, run: (arg: A) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: run, onSuccess: () => qc.invalidateQueries({ queryKey: KEY(ws) }) });
}
