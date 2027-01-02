// Time off terms (ticket #1433): the one file that talks to ticket #1432's terms routes. Admin writes; a member reads their own.
'use client';

import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TimeOffCalendar, TimeOffTermsList, TimeOffLeaveTypes, TimeOffExtraDayInput, TimeOffHolidayPreset, TimeOffPersonTerms, TimeOffTermsPatch, TimeOffWorkspaceTerms } from '@storyos/schemas';
import { api, apiErrorMessage } from '@/lib/api';

const BASE = '/api/v1/workspaces/{ws}/time-off';
const KEY = (ws: string, ...rest: unknown[]) => ['time-off-terms', ws, ...rest];

async function read<T>(call: Promise<{ data?: unknown; error?: unknown; response: Response }>, fallback: string): Promise<T> {
  const { data, error } = await call;
  if (error) throw new Error(apiErrorMessage(error, fallback));
  return data as T;
}

export const usePersonTerms = (ws: string, userId: string, year: number) =>
  useQuery({
    queryKey: KEY(ws, 'person', userId, year),
    queryFn: () => read<TimeOffPersonTerms>(api.GET(`${BASE}/terms/{user}` as never, { params: { path: { ws, user: userId }, query: { year } } } as never) as never, 'Could not load Time off settings'),
  });

export const useWorkspaceTerms = (ws: string) =>
  useQuery({ queryKey: KEY(ws, 'workspace'), queryFn: () => read<TimeOffWorkspaceTerms>(api.GET(`${BASE}/workspace-terms` as never, { params: { path: { ws } } } as never) as never, 'Could not load the workspace default') });

export const useHolidayPresets = (ws: string) =>
  useQuery({ queryKey: KEY(ws, 'presets'), staleTime: 60 * 60 * 1000, queryFn: () => read<TimeOffHolidayPreset[]>(api.GET(`${BASE}/holiday-presets` as never, { params: { path: { ws } } } as never) as never, 'Could not load the holiday lists') });

/** Ticket #1457: the viewer's own calendar day, what splits `used` (before it) from `booked` (from it on). */
const localToday = () => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };

/** The server's own balance for one person and year (GET /time-off): carried over, used, booked and days left. Never recomputed here. */
export const usePersonBalance = (ws: string, userId: string, year: number) =>
  useQuery({
    queryKey: KEY(ws, 'balance', userId, year),
    queryFn: async () => {
      const cal = await read<TimeOffCalendar>(api.GET(BASE as never, { params: { path: { ws }, query: { year, from: `${year}-01-01`, to: `${year}-01-01`, today: localToday() } } } as never) as never, 'Could not load the balance');
      return cal.people.find((p) => p.user_id === userId) ?? null;
    },
  });

export function useTermsMutations(ws: string, userId: string) {
  const qc = useQueryClient();
  const done = () => Promise.all([qc.invalidateQueries({ queryKey: KEY(ws) }), qc.invalidateQueries({ queryKey: ['time-off', ws] })]);
  const save = useMutation({
    mutationFn: (patch: TimeOffTermsPatch) => read(api.PATCH(`${BASE}/terms/{user}` as never, { params: { path: { ws, user: userId } }, body: patch } as never) as never, 'Could not save'),
    onSuccess: done,
  });
  const addExtra = useMutation({
    mutationFn: (body: TimeOffExtraDayInput) => read(api.POST(`${BASE}/extra-days/{user}` as never, { params: { path: { ws, user: userId } }, body } as never) as never, 'Could not add the days'),
    onSuccess: done,
  });
  const removeExtra = useMutation({
    mutationFn: (id: string) => read(api.DELETE(`${BASE}/extra-days/{user}/{id}` as never, { params: { path: { ws, user: userId, id } } } as never) as never, 'Could not remove the days'),
    onSuccess: done,
  });
  return { save, addExtra, removeExtra };
}

/** Copy settings: read `from`'s terms and PATCH them onto `to` (the caller builds the patch with copyPatch). */
export function useCopyTerms(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ to, patch }: { to: string; patch: TimeOffTermsPatch }) => read(api.PATCH(`${BASE}/terms/{user}` as never, { params: { path: { ws, user: to } }, body: patch } as never) as never, 'Could not copy the settings'),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: KEY(ws) }), qc.invalidateQueries({ queryKey: ['time-off', ws] })]),
  });
}
export async function fetchTerms(ws: string, userId: string, year: number): Promise<TimeOffPersonTerms> {
  return read<TimeOffPersonTerms>(api.GET(`${BASE}/terms/{user}` as never, { params: { path: { ws, user: userId }, query: { year } } } as never) as never, 'Could not load that person\'s settings');
}

/** The admin-named leave types (Vacation, Sick, Unpaid are built in). */
export const useLeaveTypes = (ws: string) =>
  useQuery({ queryKey: KEY(ws, 'leave-types'), queryFn: () => read<TimeOffLeaveTypes>(api.GET(`${BASE}/leave-types` as never, { params: { path: { ws } } } as never) as never, 'Could not load the leave types') });

/** A person's own terms with their holidays for each of `years` (the calendar spans New Year, so more than one). */
export function usePersonTermsYears(ws: string, userId: string, years: number[]) {
  return useQueries({
    queries: years.map((year) => ({
      queryKey: KEY(ws, 'person', userId, year),
      queryFn: () => read<TimeOffPersonTerms>(api.GET(`${BASE}/terms/{user}` as never, { params: { path: { ws, user: userId }, query: { year } } } as never) as never, 'Could not load your Time off terms'),
    })),
  });
}

/** Everyone's terms at once (admin): the workspace default and each person's, with their approver (ticket #1444's "who approves whom"). */
export const useTermsList = (ws: string, enabled = true) =>
  useQuery({
    queryKey: KEY(ws, 'list'),
    enabled,
    queryFn: () => read<TimeOffTermsList>(api.GET(`${BASE}/terms` as never, { params: { path: { ws }, query: { year: new Date().getFullYear() } } } as never) as never, 'Could not load who approves whom'),
  });

/** The workspace default (admin): the same body as a person's terms. */
export function useWorkspaceTermsMutation(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: TimeOffTermsPatch) => read(api.PATCH(`${BASE}/workspace-terms` as never, { params: { path: { ws } }, body: patch } as never) as never, 'Could not save the workspace default'),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: KEY(ws) }), qc.invalidateQueries({ queryKey: ['time-off', ws] })]),
  });
}

/** Ticket #1583: name a new kind of leave, or delete one no booking uses (the server refuses the rest and says so). */
export function useLeaveTypeMutations(ws: string) {
  const qc = useQueryClient();
  const done = () => Promise.all([qc.invalidateQueries({ queryKey: KEY(ws, 'leave-types') }), qc.invalidateQueries({ queryKey: ['time-off', ws] })]);
  const create = useMutation({
    mutationFn: (name: string) => read(api.POST(`${BASE}/leave-types` as never, { params: { path: { ws } }, body: { name } } as never) as never, 'Could not add the kind of leave'),
    onSuccess: done,
  });
  const remove = useMutation({
    mutationFn: (id: string) => read(api.DELETE(`${BASE}/leave-types/{type}` as never, { params: { path: { ws, type: id } } } as never) as never, 'Could not remove the kind of leave'),
    onSuccess: done,
  });
  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => read(api.PATCH(`${BASE}/leave-types/{type}` as never, { params: { path: { ws, type: id } }, body: { name } } as never) as never, 'Could not rename the kind of leave'),
    onSuccess: done,
  });
  return { create, remove, rename };
}

/** Ticket #1583 (first-run setup): write the workspace default, then give each person `approverId` as their approver. One call per person; stops at the first refusal. */
export async function applyFirstRunTerms(ws: string, terms: TimeOffTermsPatch, approverFor: string[], approverId: string | null): Promise<void> {
  await read(api.PATCH(`${BASE}/workspace-terms` as never, { params: { path: { ws } }, body: terms } as never) as never, 'Could not save the workspace default');
  for (const user of approverFor)
    await read(api.PATCH(`${BASE}/terms/{user}` as never, { params: { path: { ws, user } }, body: { approver_id: approverId } } as never) as never, 'Could not set the approver');
}
