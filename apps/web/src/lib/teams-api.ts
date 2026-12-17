'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useSession } from '@/lib/auth-client';
import { isGrantRole } from '@/lib/access-model';
import type { GrantRole } from '@/lib/access-model';
import { addPersonLevel, rowKey } from '@/lib/teams-access-model';
import type { AccessChange, AccessRow } from '@/lib/teams-access-model';

/**
 * Ticket #1427 — the Teams access screens' reads and writes, against the API of ticket #1425 (packages/schemas/src/teams.ts).
 *
 * Effective access (what a person gets, and from where) is the SERVER's rule: `GET /access/people/:user` answers it and the
 * screens only draw it. The web never recomputes it. What the web DOES derive, because the API has no field for it: a team's
 * colour (from its id: cosmetic, ticket #1425 decided against a column) and whether a database "follows its space" on a team's
 * page (a team grant on the database says it differs; none says it follows, unless the database is restricted, which a space
 * grant never opens: ADR-0023 §4).
 *
 * Response bodies are not typed in the generated SDK (the routes declare no response schema), so each is typed here from the
 * answer ticket #1425 posted, and read through `unwrap`.
 */

export interface TeamSummary { id: string; name: string; color: string; memberIds: string[] }
export interface PersonSummary { id: string; name: string; email: string; role: 'admin' | 'member' | 'guest'; teamIds: string[] }
export interface InviteDraft {
  id: string;
  email: string;
  sentLabel: string;
  role: 'admin' | 'member' | 'guest';
  teamIds: string[];
  exceptions: Record<string, GrantRole | null>;
}

// ── wire shapes (ticket #1425) ────────────────────────────────────────────────────────────────────────────────────────────
interface ApiTeam { id: string; name: string; member_ids: string[]; grants?: { id: string; space_id: string | null; database_id: string | null; role: GrantRole }[] }
type ApiSource = { kind: 'role' } | { kind: 'everyone' } | { kind: 'team'; team_id: string; team_name: string } | { kind: 'exception'; overrides_teams: boolean } | { kind: 'person' } | { kind: 'none' };
interface ApiAccess { level: GrantRole | 'admin' | 'none' | null; source: ApiSource }
interface ApiPerson {
  user_id: string;
  workspace_role: string;
  teams: { id: string; name: string }[];
  spaces: { space_id: string; name: string; restricted: boolean; access: ApiAccess; databases: { database_id: string; name: string; restricted: boolean; access: ApiAccess }[] }[];
}
interface ApiMatrix {
  teams: { id: string; name: string }[];
  spaces: { space_id: string; name: string; restricted: boolean; everyone_level?: GrantRole | null; teams: { team_id: string; role: GrantRole | null }[]; databases: { database_id: string; name: string; restricted: boolean; everyone_level?: GrantRole | null; teams: { team_id: string; role: GrantRole | null }[] }[] }[];
  exceptions: { grant_id: string; user_id: string; space_id: string | null; database_id: string | null; role: string; overrides_teams: boolean }[];
}
interface ApiGrant { id: string; user_id: string | null; team_id: string | null; space_id: string | null; database_id: string | null; record_id?: string | null; role: string; overrides_teams?: boolean }
interface ApiMember { user_id: string; role: string; user: { id: string; name: string; email: string | null } }
interface ApiInvite { id: string; email: string; role: string; created_at?: string; grants?: { space_id?: string; database_id?: string; record_id?: string; role: string; overrides_teams?: boolean }[]; teams?: string[] }

/** The one place a response body is read: the SDK types these routes' bodies as empty, so the shape is stated by the caller. */
async function unwrap<T>(call: Promise<{ data?: unknown; error?: unknown }>): Promise<T> {
  const { data, error } = await call;
  if (error) throw error;
  return data as T;
}
const P = (ws: string, extra: Record<string, string> = {}) => ({ params: { path: { ws, ...extra } } });

const PALETTE = ['#3d5296', '#2d7a4f', '#c9701f', '#8a4f9e', '#1f7a8c', '#a3414a', '#6b6f2a', '#4a5568'];
/** A team has no colour on the server; the same id always gets the same one. */
export const teamColor = (id: string): string => {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
};
const toTeam = (t: ApiTeam): TeamSummary => ({ id: t.id, name: t.name, color: teamColor(t.id), memberIds: t.member_ids });
/** The wire says `none` for an explicit "No access" exception (ticket #1425, Otto's ruling); the screens say `null`. */
const levelOf = (role: string | null | undefined): GrantRole | null => (role && isGrantRole(role) ? (role as GrantRole) : null);
const WIRE_NONE = 'none' as unknown as GrantRole;
/** Exceptions as the invite wire wants them: personal grants that override the person's teams (`none` = No access). */
export const exceptionGrants = (exceptions: Record<string, GrantRole | null>) =>
  Object.entries(exceptions).map(([key, level]) => {
    const [kind, rid] = key.split(':') as ['space' | 'database', string];
    return { ...(kind === 'space' ? { space_id: rid } : { database_id: rid }), role: level ?? WIRE_NONE, overrides_teams: true as const };
  });

function rowFromAccess(a: ApiAccess): Pick<AccessRow, 'level' | 'source' | 'viaTeam' | 'locked'> {
  if (a.level === 'admin') return { level: 'creator', source: 'role', viaTeam: undefined, locked: true };
  const level = levelOf(a.level);
  switch (a.source.kind) {
    case 'role': return { level, source: 'role', viaTeam: undefined, locked: false };
    case 'everyone': return { level, source: 'everyone', viaTeam: undefined, locked: false };
    case 'team': return { level, source: 'team', viaTeam: a.source.team_name, locked: false };
    // 'person' (a plain personal grant, ticket #1428) reads the same as before on screen; 'exception' is kept for the older shape.
    case 'person':
    case 'exception': return { level, source: 'exception', viaTeam: undefined, locked: false };
    default: return { level: null, source: null, viaTeam: undefined, locked: false };
  }
}

function personRowsOf(p: ApiPerson): AccessRow[] {
  return p.spaces.flatMap((s): AccessRow[] => [
    { key: rowKey('space', s.space_id), kind: 'space', id: s.space_id, name: s.name, spaceId: s.space_id, ...rowFromAccess(s.access) },
    ...s.databases.map((d): AccessRow => ({ key: rowKey('database', d.database_id), kind: 'database', id: d.database_id, name: d.name, spaceId: s.space_id, ...rowFromAccess(d.access) })),
  ]);
}

/** A team's rows: what the TEAM is given, with the source saying whether a database differs from its space. */
function teamRowsOf(team: ApiTeam, m: ApiMatrix): AccessRow[] {
  const grants = team.grants ?? [];
  return m.spaces.flatMap((s): AccessRow[] => {
    const sg = grants.find((g) => g.space_id === s.space_id);
    // An open space gives every member the baseline already (ADR-0023 §4): shown as "Everyone", not editable here.
    // The API names the open-space level itself (`everyone_level`); the web does not assume it.
    const open = !s.restricted && !sg && Boolean(s.everyone_level);
    const sLevel: GrantRole | null = sg ? sg.role : open ? (s.everyone_level ?? null) : null;
    return [
      { key: rowKey('space', s.space_id), kind: 'space', id: s.space_id, name: s.name, spaceId: s.space_id, level: sLevel, source: open ? 'everyone' : null, viaTeam: undefined, locked: open },
      ...s.databases.map((d): AccessRow => {
        const dg = grants.find((g) => g.database_id === d.database_id);
        const follows = !dg && !d.restricted;
        return {
          key: rowKey('database', d.database_id), kind: 'database', id: d.database_id, name: d.name, spaceId: s.space_id,
          level: dg ? dg.role : d.everyone_level ? d.everyone_level : follows ? sLevel : null,
          source: dg ? 'database' : d.everyone_level ? 'everyone' : follows ? (sg ? 'follows' : null) : null,
          viaTeam: undefined, locked: Boolean(d.everyone_level) && !dg,
        };
      }),
    ];
  });
}

const teamGrantBody = (changes: AccessChange[], current: AccessRow[]): { space_id?: string; database_id?: string; role: GrantRole }[] => {
  const next = new Map<string, GrantRole>();
  for (const r of current) if (r.level && !r.locked && r.source !== 'follows' && r.source !== 'everyone') next.set(r.key, r.level);
  for (const c of changes) {
    const key = rowKey(c.kind, c.id);
    if (c.level === 'same' || c.level === null) next.delete(key);
    else next.set(key, c.level);
  }
  return [...next].map(([key, role]) => {
    const [kind, id] = key.split(':') as ['space' | 'database', string];
    return kind === 'space' ? { space_id: id, role } : { database_id: id, role };
  });
};

export const teamsApi = (ws: string) => {
  const teams = async () => (await unwrap<{ data: ApiTeam[] }>(api.GET('/api/v1/workspaces/{ws}/teams', P(ws)))).data.map(toTeam);
  const members = () => unwrap<ApiMember[]>(api.GET('/api/v1/workspaces/{ws}/members', P(ws)));
  const matrixRaw = () => unwrap<ApiMatrix>(api.GET('/api/v1/workspaces/{ws}/access/matrix', P(ws)));
  const teamRaw = (id: string) => unwrap<ApiTeam>(api.GET('/api/v1/workspaces/{ws}/teams/{team}', P(ws, { team: id })));
  const person = (id: string) => unwrap<ApiPerson>(api.GET('/api/v1/workspaces/{ws}/access/people/{user}', P(ws, { user: id })));
  const grantsRaw = async () => (await unwrap<{ data: ApiGrant[] }>(api.GET('/api/v1/workspaces/{ws}/grants', P(ws)))).data;
  const invitesRaw = async () => {
    const rows = await unwrap<{ data: ApiInvite[] } | ApiInvite[]>(api.GET('/api/v1/workspaces/{ws}/invites', P(ws)));
    return Array.isArray(rows) ? rows : rows.data;
  };
  const people = async (): Promise<PersonSummary[]> => {
    const [ms, ts] = await Promise.all([members(), teams()]);
    return ms.map((m) => ({
      id: m.user_id, name: m.user.name, email: m.user.email ?? '',
      role: m.role === 'admin' || m.role === 'guest' ? m.role : 'member',
      teamIds: ts.filter((t) => t.memberIds.includes(m.user_id)).map((t) => t.id),
    }));
  };
  const rowsOfPerson = async (id: string) => personRowsOf(await person(id));
  const rowsOfTeam = async (id: string) => teamRowsOf(await teamRaw(id), await matrixRaw());

  return {
    teams,
    people,
    personRows: rowsOfPerson,
    teamRows: rowsOfTeam,
    async matrix() {
      const [m, ts, ps] = await Promise.all([matrixRaw(), teams(), people()]);
      const withException = new Set(m.exceptions.map((e) => e.user_id));
      return { teams: ts, exceptionPeople: ps.filter((p) => withException.has(p.id)), spaces: m.spaces };
    },
    /** Save one PERSON's page: their personal grants are replaced by exactly the list (so the current exceptions are sent too). */
    async savePerson(id: string, changes: AccessChange[]) {
      const current = await rowsOfPerson(id);
      const next = new Map<string, { role: GrantRole; overrides_teams: boolean }>();
      for (const r of current) if (r.source === 'exception' && !r.locked) next.set(r.key, { role: r.level ?? WIRE_NONE, overrides_teams: true });
      for (const c of changes) {
        const key = rowKey(c.kind, c.id);
        const row = current.find((r) => r.key === key);
        if (c.level === 'same') next.delete(key);
        // A level picked on a row a team gives is an explicit exception: it wins even when lower (ticket #1021, Otto's ruling).
        else next.set(key, { role: c.level ?? WIRE_NONE, overrides_teams: row?.source === 'team' || c.level === null || row?.source === 'exception' });
      }
      const grants = [...next].map(([key, v]) => {
        const [kind, rid] = key.split(':') as ['space' | 'database', string];
        return { ...(kind === 'space' ? { space_id: rid } : { database_id: rid }), role: v.role, overrides_teams: v.overrides_teams };
      });
      return unwrap(api.PUT('/api/v1/workspaces/{ws}/access/people/{user}', { ...P(ws, { user: id }), body: { grants } }));
    },
    /** Save one TEAM's page: its grants are replaced by exactly the list. */
    async saveTeam(teamId: string, changes: AccessChange[]) {
      const grants = teamGrantBody(changes, await rowsOfTeam(teamId));
      return unwrap(api.PUT('/api/v1/workspaces/{ws}/teams/{team}/access', { ...P(ws, { team: teamId }), body: { grants } }));
    },
    async invite(id: string): Promise<InviteDraft | null> {
      const inv = (await invitesRaw()).find((i) => i.id === id);
      if (!inv) return null;
      const exceptions: Record<string, GrantRole | null> = {};
      for (const g of inv.grants ?? []) {
        if (!g.overrides_teams || g.record_id) continue;
        if (g.space_id) exceptions[rowKey('space', g.space_id)] = levelOf(g.role);
        if (g.database_id) exceptions[rowKey('database', g.database_id)] = levelOf(g.role);
      }
      return { id: inv.id, email: inv.email, sentLabel: '', role: inv.role === 'admin' || inv.role === 'guest' ? inv.role : 'member', teamIds: inv.teams ?? [], exceptions };
    },
    /** Edit a PENDING invite: its role, teams and exceptions (applied when they accept). Its plain grants (not exceptions) are kept. */
    async saveInvite(id: string, _email: string, draft: Omit<InviteDraft, 'id' | 'email' | 'sentLabel'>) {
      const inv = (await invitesRaw()).find((i) => i.id === id);
      const kept = (inv?.grants ?? []).filter((g) => !g.overrides_teams || g.record_id);
      const exceptions = exceptionGrants(draft.exceptions);
      return unwrap(api.PATCH('/api/v1/workspaces/{ws}/invites/{invite}', {
        ...P(ws, { invite: id }),
        body: { role: draft.role, teams: draft.teamIds, grants: [...kept, ...exceptions] } as never,
      }));
    },
    /** The Share dialog's state for ONE space. */
    async shareState(spaceId: string, meId: string | undefined) {
      const [m, ts, ps, gs] = await Promise.all([matrixRaw(), teams(), people(), grantsRaw()]);
      const space = m.spaces.find((s) => s.space_id === spaceId);
      const given = new Map((space?.teams ?? []).flatMap((t) => (t.role ? [[t.team_id, t.role] as const] : [])));
      return {
        restricted: space?.restricted ?? false,
        teams: ts.flatMap((team) => (given.has(team.id) ? [{ team, level: given.get(team.id)! }] : [])),
        people: gs
          .filter((g) => g.user_id && g.space_id === spaceId && !g.record_id)
          .flatMap((g) => {
            const p = ps.find((x) => x.id === g.user_id);
            // A plain personal grant (made through the API or MCP) is listed too, so it can be seen and removed; only an override is an Exception.
            return p ? [{ person: p, level: levelOf(g.role), overridesTeams: Boolean(g.overrides_teams), teamHasAccess: p.teamIds.some((t) => given.has(t)) }] : [];
          }),
        allTeams: ts,
        // `startLevel`: what the person's teams already give here, so Add person never lowers them (ticket #1456).
        allPeople: ps.filter((p) => p.role !== 'admin').map((p) => ({ ...p, startLevel: addPersonLevel(p.teamIds.map((t) => given.get(t) ?? null)) })),
        myTeamIds: ts.filter((t) => meId && t.memberIds.includes(meId)).map((t) => t.id),
      };
    },
    async setSpaceTeamLevel(spaceId: string, teamId: string, level: GrantRole | null) {
      if (level) return unwrap(api.POST('/api/v1/workspaces/{ws}/teams/{team}/grants', { ...P(ws, { team: teamId }), body: { space_id: spaceId, role: level } }));
      const grant = (await teamRaw(teamId)).grants?.find((g) => g.space_id === spaceId);
      return grant ? unwrap(api.DELETE('/api/v1/workspaces/{ws}/teams/{team}/grants/{grant}', P(ws, { team: teamId, grant: grant.id }))) : true;
    },
    /** "Add person" on the Share dialog: a personal grant that overrides the person's teams (an exception, even when it lowers). */
    async setSpaceException(spaceId: string, userId: string, level: GrantRole | null | 'remove') {
      const existing = (await grantsRaw()).find((g) => g.user_id === userId && g.space_id === spaceId && !g.record_id);
      if (level === 'remove') return existing ? unwrap(api.DELETE('/api/v1/workspaces/{ws}/grants/{grant}', P(ws, { grant: existing.id }))) : true;
      return unwrap(api.POST('/api/v1/workspaces/{ws}/grants', { ...P(ws), body: { user_id: userId, space_id: spaceId, role: level ?? WIRE_NONE, overrides_teams: true } as never }));
    },
    /** Ticket #1461 — create, rename and delete a team (the API and MCP had them already). A create returns the new team's id. */
    async createTeam(name: string) {
      return toTeam(await unwrap<ApiTeam>(api.POST('/api/v1/workspaces/{ws}/teams', { ...P(ws), body: { name } as never })));
    },
    renameTeam: (teamId: string, name: string) =>
      unwrap(api.PATCH('/api/v1/workspaces/{ws}/teams/{team}', { ...P(ws, { team: teamId }), body: { name } as never })),
    deleteTeam: (teamId: string) => unwrap<{ deleted: boolean; grants_removed: number }>(api.DELETE('/api/v1/workspaces/{ws}/teams/{team}', P(ws, { team: teamId }))),
    setTeamMembers: (teamId: string, memberIds: string[]) =>
      unwrap(api.PUT('/api/v1/workspaces/{ws}/teams/{team}/members', { ...P(ws, { team: teamId }), body: { user_ids: memberIds } })),
  };
};

const KEY = (ws: string, ...rest: string[]) => ['teams-access', ws, ...rest] as const;

export const useTeams = (ws: string, enabled = true) => useQuery({ queryKey: KEY(ws, 'teams'), queryFn: teamsApi(ws).teams, enabled });
export const usePeople = (ws: string) => useQuery({ queryKey: KEY(ws, 'people'), queryFn: teamsApi(ws).people });
export const usePersonRows = (ws: string, id: string) => useQuery({ queryKey: KEY(ws, 'person', id), queryFn: () => teamsApi(ws).personRows(id) });
export const useTeamRows = (ws: string, id: string) => useQuery({ queryKey: KEY(ws, 'team', id), queryFn: () => teamsApi(ws).teamRows(id) });
export const useInviteDraft = (ws: string, id: string) => useQuery({ queryKey: KEY(ws, 'invite', id), queryFn: () => teamsApi(ws).invite(id) });
export const useShareState = (ws: string, spaceId: string) => {
  const meId = useSession().data?.user.id;
  return useQuery({ queryKey: KEY(ws, 'share', spaceId, meId ?? ''), queryFn: () => teamsApi(ws).shareState(spaceId, meId) });
};
export const useMatrix = (ws: string) => useQuery({ queryKey: KEY(ws, 'matrix'), queryFn: teamsApi(ws).matrix });

/** Every write refreshes every teams-access read: one list of reads is cheaper than a wrong "fresh" one. */
export function useTeamsMutation<A, R = unknown>(ws: string, run: (arg: A) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: run, onSuccess: () => qc.invalidateQueries({ queryKey: KEY(ws) }) });
}

/**
 * Ticket #1461 — deleting a team. Its own hook, not `useTeamsMutation`: that one refetches every teams-access read, and one of them is
 * THIS team's page rows, which now 404 (the page is still mounted for the moment it takes to navigate away). Every other read is
 * refreshed, that one is left alone, and the refetch is not awaited so the page leaves at once instead of drawing "gone" meanwhile.
 * (Dropping the query instead does not work: the mounted page re-creates it on its next render and asks for the team again.)
 */
export function useDeleteTeam(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (teamId: string) => teamsApi(ws).deleteTeam(teamId),
    onSuccess: (_done, teamId) => {
      void qc.invalidateQueries({ queryKey: KEY(ws), predicate: (q) => !(q.queryKey[2] === 'team' && q.queryKey[3] === teamId) });
    },
  });
}
