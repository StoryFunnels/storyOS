import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
import { TOOL_MIN_ROLE } from './role-gates.generated.js';
import type { EffectiveScope } from './client.js';

/**
 * Time off (ticket #1405) — the time_off tool, called the way a connected AI calls it, against a fake API that records every
 * request. What it must do: read who is away (default: the next four weeks) with each person's days left as the SERVER counts
 * them; mark, change and remove only through the caller's own bookings (the API refuses anyone else's); and say plainly when the
 * workspace has Time off switched off.
 */
type Call = { method: string; path: string; params?: { path?: Record<string, string>; query?: Record<string, unknown> }; body?: unknown };
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const CALENDAR = {
  me: 'u-anton',
  requires_approval: { vacation: false, sick: false, unpaid: false, custom: false, swap: false },
  approver_name: null,
  people: [
    { user_id: 'u-anton', name: 'Anton', image: null, carried_over: 0, days_left: 21, holidays: [], used: 2, booked: 1 },
    // Ticket #1455: a plain member's calendar carries no balance for a teammate (the server leaves them out). Ticket #1460: a teammate's
    // leave kind is the real one (the server no longer sends "away").
    { user_id: 'u-ilya', name: 'Ilya', image: null, holidays: [{ date: '2026-12-25', name: 'Christmas Day' }] },
    { user_id: 'u-ievgen', name: 'Ievgen', image: null, holidays: [] },
  ],
  bookings: [
    { id: 'b-1', user_id: 'u-ilya', kind: 'vacation', start: '2026-12-28', end: '2026-12-31' },
    { id: 'b-2', user_id: 'u-anton', kind: 'swap', pairs: [{ off: '2026-12-11', work: '2026-12-12' }] },
    { id: 'b-3', user_id: 'u-ievgen', kind: 'sick', start: '2026-12-14', end: '2026-12-15' },
  ],
};
/** What the same server sends an ADMIN: every entry carries its balance (the kinds are the real ones for everyone). */
const ADMIN_CALENDAR = {
  ...CALENDAR,
  me: 'u-ievgen',
  people: [
    { user_id: 'u-anton', name: 'Anton', image: null, carried_over: 0, days_left: 21, holidays: [], used: 2, booked: 1 },
    { user_id: 'u-ilya', name: 'Ilya', image: null, carried_over: 3, days_left: 23, holidays: [{ date: '2026-12-25', name: 'Christmas Day' }], used: 1, booked: 0 },
    { user_id: 'u-ievgen', name: 'Ievgen', image: null, carried_over: 0, days_left: 24, holidays: [], used: 0, booked: 0 },
  ],
  bookings: [...CALENDAR.bookings.slice(0, 2), { id: 'b-3', user_id: 'u-ievgen', kind: 'sick', start: '2026-12-14', end: '2026-12-15' }],
};

function setup({ off = false, scope = 'write' as EffectiveScope['scope'], role = 'member' as 'member' | 'admin', refusePatch = false, calendar = CALENDAR as unknown, requests = undefined as unknown } = {}) {
  const calls: Call[] = [];
  const answer = (method: string) => async (path: string, init: Omit<Call, 'method' | 'path'> = {}) => {
    calls.push({ method, path, ...init });
    if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'JCM Developers', slug: 'jcm-developers' }] };
    if (method === 'PATCH') {
      return refusePatch
        ? { error: { error: { code: 'forbidden', message: 'Requires admin role' } } }
        : { data: { id: 'ws-1', name: 'JCM Developers', settings: init.body } };
    }
    if (off) return { error: { error: { code: 'time_off_not_enabled', message: 'Time off is not turned on for this workspace' } } };
    if (method === 'GET' && path.endsWith('/time-off/requests')) return { data: requests };
    if (method === 'GET') return { data: calendar };
    if (method === 'DELETE') return { data: undefined };
    return { data: { id: method === 'PUT' ? init.params?.path?.booking : 'b-new', user_id: 'u-anton', ...(init.body as object) } };
  };
  const client = { GET: answer('GET'), POST: answer('POST'), PUT: answer('PUT'), DELETE: answer('DELETE'), PATCH: answer('PATCH') };
  const handlers = new Map<string, (a: unknown) => Promise<ToolResult>>();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<ToolResult>) => handlers.set(n, h) } as unknown as McpServer,
    { client, baseUrl: '', token: '' } as never,
    { scope, allowRunButton: true, role },
  );
  const run = (args: Record<string, unknown>) => handlers.get('time_off')!({ workspace: 'JCM Developers', ...args });
  const sent = () => calls.filter((c) => c.path.includes('/time-off'));
  const patches = () => calls.filter((c) => c.method === 'PATCH');
  return { handlers, run, sent, patches };
}
const json = (r: ToolResult) => JSON.parse(r.content[0]!.text);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe('time_off: who is away', () => {
  it('by default reads the next four weeks, for this year, and names people instead of ids', async () => {
    const { run, sent } = setup();
    const out = json(await run({}));
    const today = iso(Date.now());
    expect(sent()).toEqual([
      {
        method: 'GET',
        path: '/api/v1/workspaces/{ws}/time-off',
        params: { path: { ws: 'ws-1' }, query: { year: Number(today.slice(0, 4)), from: today, today, to: iso(Date.parse(`${today}T00:00:00Z`) + 27 * 86_400_000) } },
      },
    ]);
    expect(out.away).toEqual([
      { person: 'Ilya', mine: false, booking: 'b-1', kind: 'vacation', start: '2026-12-28', end: '2026-12-31' },
      { person: 'Anton', mine: true, booking: 'b-2', kind: 'swap', pairs: [{ off: '2026-12-11', work: '2026-12-12' }] },
      { person: 'Ievgen', mine: false, booking: 'b-3', kind: 'sick', start: '2026-12-14', end: '2026-12-15' },
    ]);
  });

  it("quotes each person's days left as the server counts them (no recount here)", async () => {
    const out = json(await setup().run({ from: '2026-12-01', to: '2026-12-31' }));
    // A member's calendar: only their OWN balance (ticket #1455). An absent teammate is "not yours to know", never 0.
    expect(out.days_left).toEqual({ Anton: 21 });
    expect([out.from, out.to]).toEqual(['2026-12-01', '2026-12-31']);
  });

  it("an admin's list quotes everyone's days left and days used and booked, and a member's has no number of a teammate's anywhere", async () => {
    const admin = json(await setup({ role: 'admin', calendar: ADMIN_CALENDAR }).run({ from: '2026-12-01', to: '2026-12-31' }));
    expect(admin.days_left).toEqual({ Anton: 21, Ilya: 23, Ievgen: 24 });
    expect(admin.days).toEqual({ Anton: { used: 2, booked: 1 }, Ilya: { used: 1, booked: 0 }, Ievgen: { used: 0, booked: 0 } });
    const member = json(await setup().run({ from: '2026-12-01', to: '2026-12-31' }));
    expect(Object.keys(member.days_left)).toEqual(['Anton']);
    expect(Object.keys(member.days)).toEqual(['Anton']);
    expect(JSON.stringify(member)).not.toContain('Ilya": 23');
    expect(JSON.stringify(member)).not.toContain('"carried_over"');
  });

  it('a teammate\'s leave reaches the AI with its real kind, for a member and an admin alike (ticket #1460)', async () => {
    const asMember = json(await setup().run({ from: '2026-12-01', to: '2026-12-31' }));
    expect(asMember.away.find((a: { booking: string }) => a.booking === 'b-3')).toMatchObject({ person: 'Ievgen', kind: 'sick', start: '2026-12-14', end: '2026-12-15' });
    expect(asMember.away.some((a: { kind: string }) => a.kind === 'away')).toBe(false);
    // Opening the kind opened nothing else: a member's list still holds no teammate's number.
    expect(Object.keys(asMember.days_left)).toEqual(['Anton']);
    const asAdmin = json(await setup({ role: 'admin', calendar: ADMIN_CALENDAR }).run({ from: '2026-12-01', to: '2026-12-31' }));
    expect(asAdmin.away.find((a: { booking: string }) => a.booking === 'b-3')).toMatchObject({ kind: 'sick' });
  });

  it('time_off_requests hands the approver the server\'s list as it is: the requester\'s days_left rides inside the request', async () => {
    const reply = { mine: [], waiting_for_me: [{ id: 'r-1', user_id: 'u-ilya', name: 'Ilya', kind: 'vacation', start: '2027-01-04', end: '2027-01-05', as: 'approver', days_left: 23 }] };
    const res = await setup({ requests: reply }).handlers.get('time_off_requests')!({ workspace: 'JCM Developers' });
    expect(json(res)).toEqual(reply);
  });

  it("shows teammates' holidays by name, and used and booked only where the server sent them (a member's teammates carry none)", async () => {
    const out = json(await setup().run({ from: '2026-12-01', to: '2026-12-31' }));
    expect(out.holidays).toEqual({ Ilya: [{ date: '2026-12-25', name: 'Christmas Day' }] });
    expect(out.days).toEqual({ Anton: { used: 2, booked: 1 } });
  });

  it('says plainly that Time off is off in the workspace, and is marked as an error', async () => {
    const res = await setup({ off: true }).run({});
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe('Error: Time off is not turned on for this workspace');
  });
});

describe('time_off: my own days', () => {
  it('marks a vacation (one day when only start is given) and a swap, through the create route', async () => {
    const { run, sent } = setup();
    expect(json(await run({ action: 'mark', start: '2027-01-11', end: '2027-01-15' })).marked).toMatchObject({ id: 'b-new', kind: 'vacation' });
    await run({ action: 'mark', start: '2026-12-18' });
    await run({ action: 'mark', pairs: [{ off: '2027-02-05', work: '2027-02-06' }] });
    expect(sent().map((c) => [c.method, c.path, c.body])).toEqual([
      ['POST', '/api/v1/workspaces/{ws}/time-off/bookings', { kind: 'vacation', start: '2027-01-11', end: '2027-01-15' }],
      ['POST', '/api/v1/workspaces/{ws}/time-off/bookings', { kind: 'vacation', start: '2026-12-18', end: '2026-12-18' }],
      ['POST', '/api/v1/workspaces/{ws}/time-off/bookings', { kind: 'swap', pairs: [{ off: '2027-02-05', work: '2027-02-06' }] }],
    ]);
  });

  it('changes and removes a booking by its id (the API answers 404 for anyone else’s)', async () => {
    const { run, sent } = setup();
    expect(json(await run({ action: 'change', booking: 'b-2', start: '2026-12-21', end: '2026-12-22' })).changed).toMatchObject({ id: 'b-2' });
    expect(json(await run({ action: 'remove', booking: 'b-2' }))).toEqual({ removed: 'b-2' });
    expect(sent().map((c) => [c.method, c.path, c.params?.path?.booking])).toEqual([
      ['PUT', '/api/v1/workspaces/{ws}/time-off/bookings/{booking}', 'b-2'],
      ['DELETE', '/api/v1/workspaces/{ws}/time-off/bookings/{booking}', 'b-2'],
    ]);
  });

  it('refuses an incomplete write before sending anything', async () => {
    const { run, sent } = setup();
    for (const args of [
      { action: 'mark' },
      { action: 'remove' },
      { action: 'change', start: '2027-01-11' },
      { action: 'mark', start: '2027-01-11', pairs: [{ off: '2027-01-12', work: '2027-01-16' }] },
      { action: 'mark', start: '11 Jan' },
      { from: 'next week' },
    ]) {
      const res = await run(args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    expect(sent()).toEqual([]);
  });
});

describe('time_off: who is offered it', () => {
  it('a write-scoped connection gets it; a read-scoped one does not (it writes your days)', () => {
    expect(setup().handlers.has('time_off')).toBe(true);
    expect(setup({ scope: 'read' }).handlers.has('time_off')).toBe(false);
  });
});

/**
 * Ticket #1422 — an admin switches Time off on or off from an AI in one call: `update_workspace` with `time_off`. Not an action on
 * time_off itself: a tool's role gate is derived from every route its block calls (#1081), so a PATCH /workspaces inside time_off
 * would make the whole tool admin-only and take list and mark away from members.
 */
describe('switching Time off on or off from an AI (ticket #1422)', () => {
  const update = (h: Map<string, (a: unknown) => Promise<ToolResult>>, args: Record<string, unknown>) =>
    h.get('update_workspace')!({ workspace: 'JCM Developers', ...args });

  it('an admin turns it on, then off, with one update_workspace call each that sends only the switch', async () => {
    const { handlers, patches } = setup({ role: 'admin', scope: 'admin' });
    const on = await update(handlers, { time_off: true });
    expect(on.isError).toBeFalsy();
    expect(json(on).settings).toEqual({ time_off: true });
    expect(json(on).next).toMatch(/Time off/);
    await update(handlers, { time_off: false });
    expect(patches().map((c) => [c.path, c.params?.path, c.body])).toEqual([
      ['/api/v1/workspaces/{ws}', { ws: 'ws-1' }, { time_off: true }],
      ['/api/v1/workspaces/{ws}', { ws: 'ws-1' }, { time_off: false }],
    ]);
  });

  it("the API's refusal comes back as an error result, and nothing else is sent", async () => {
    const { handlers, patches } = setup({ role: 'admin', scope: 'admin', refusePatch: true });
    const res = await update(handlers, { time_off: true });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe('Error: Requires admin role');
    expect(patches()).toHaveLength(1);
  });

  it('time_off stays a member tool and says where the switch is; update_workspace stays an admin one', () => {
    expect(TOOL_MIN_ROLE['time_off']).toBe('member');
    expect(TOOL_MIN_ROLE['update_workspace']).toBe('admin');
    expect(setup().handlers.has('update_workspace')).toBe(false);
  });
});

/**
 * Ticket #1436 - approvals. `time_off` says when a booking is a REQUEST ("requested, waiting for Dana") and shows each booking's status
 * in the list; the approver's queue, approve and decline are the separate `time_off_requests` tool (its own role gate, ticket #1422's
 * lesson: a tool's gate is derived from every route its block calls). The API is faked and records every request.
 */
describe('time off approvals (ticket #1436)', () => {
  const PENDING = { id: 'b-9', user_id: 'u-anton', kind: 'vacation', start: '2027-01-13', end: '2027-01-15', status: 'pending', approver: { user_id: 'u-dana', name: 'Dana' } };
  function approvals(opts: { pending?: boolean } = {}) {
    const calls: Call[] = [];
    const reply = (method: string) => async (path: string, init: Omit<Call, 'method' | 'path'> = {}) => {
      calls.push({ method, path, ...init });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'JCM Developers', slug: 'jcm-developers' }] };
      if (path.endsWith('/time-off/requests')) return { data: { mine: [PENDING], waiting_for_me: [{ id: 'b-7', name: 'Omar', status: 'pending', as: 'approver' }] } };
      if (path.endsWith('/approve') || path.endsWith('/decline')) {
        return { data: { id: init.params?.path?.booking, status: path.endsWith('/approve') ? 'approved' : 'declined', note: (init.body as { note?: string }).note ?? null } };
      }
      if (method === 'GET') {
        return {
          data: {
            ...CALENDAR,
            people: [{ ...CALENDAR.people[0]!, requested: 3 }, ...CALENDAR.people.slice(1)],
            requires_approval: { vacation: true, sick: false, unpaid: true, custom: true, swap: true },
            approver_name: 'Dana',
            // Someone else's pending booking: the API sends it without an approver, and the list must not invent one.
            bookings: [...CALENDAR.bookings, { ...PENDING, request_note: 'Wedding' }, { id: 'b-8', user_id: 'u-ilya', kind: 'vacation', start: '2027-02-01', end: '2027-02-02', status: 'pending' }],
          },
        };
      }
      return { data: { id: 'b-9', user_id: 'u-anton', ...(init.body as object), ...(opts.pending === false ? {} : { status: 'pending', approver: { user_id: 'u-dana', name: 'Dana' } }) } };
    };
    const client = { GET: reply('GET'), POST: reply('POST'), PUT: reply('PUT'), DELETE: reply('DELETE'), PATCH: reply('PATCH') };
    const handlers = new Map<string, (a: unknown) => Promise<ToolResult>>();
    registerTools(
      { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<ToolResult>) => handlers.set(n, h) } as unknown as McpServer,
      { client, baseUrl: '', token: '' } as never,
      { scope: 'write', allowRunButton: true, role: 'member' },
    );
    return { calls, run: (tool: string, args: Record<string, unknown>) => handlers.get(tool)!({ workspace: 'JCM Developers', ...args }), handlers };
  }

  it('time_off list shows a waiting booking with its status and who it waits for, and the days asked for apart from days_left', async () => {
    const out = json(await approvals().run('time_off', { from: '2027-01-01', to: '2027-01-31' }));
    const waiting = out.away.find((a: { booking: string }) => a.booking === 'b-9');
    expect(waiting).toMatchObject({ status: 'pending', waiting_for: 'Dana' });
    expect(out.away.find((a: { booking: string }) => a.booking === 'b-1')).not.toHaveProperty('status');
    expect(waiting).toMatchObject({ request_note: 'Wedding' });
    const theirs = out.away.find((a: { booking: string }) => a.booking === 'b-8');
    expect(theirs).toMatchObject({ status: 'pending', mine: false });
    expect(theirs, 'a teammate\'s request never says who decides it').not.toHaveProperty('waiting_for');
    expect(out).toMatchObject({ requires_approval: ['vacation', 'unpaid', 'custom', 'swap'], approver_name: 'Dana' });
    expect(out.requested).toEqual({ Anton: 3 });
    expect(out.days_left.Anton).toBe(21);
  });

  it('time_off mark and change say it is a request and who it waits for; an approved booking carries no such note', async () => {
    const a = approvals();
    expect(json(await a.run('time_off', { action: 'mark', start: '2027-01-13', end: '2027-01-15' })).note).toBe('requested, waiting for Dana');
    expect(json(await a.run('time_off', { action: 'change', booking: 'b-9', start: '2027-01-14' })).note).toBe('requested, waiting for Dana');
    expect(json(await approvals({ pending: false }).run('time_off', { action: 'mark', start: '2027-01-13' }))).not.toHaveProperty('note');
    const withNote = approvals();
    await withNote.run('time_off', { action: 'mark', start: '2027-01-13', request_note: 'Wedding' });
    await withNote.run('time_off', { action: 'mark', start: '2027-01-20' });
    const posts = withNote.calls.filter((c) => c.method === 'POST').map((c) => c.body as Record<string, unknown>);
    expect(posts[0]).toMatchObject({ kind: 'vacation', request_note: 'Wedding' });
    expect(posts[1], 'no note sent when none given').not.toHaveProperty('request_note');
  });

  it('time_off_requests lists the queue, approves and declines with an optional note, through the decision routes', async () => {
    const { run, calls } = approvals();
    expect(json(await run('time_off_requests', {})).waiting_for_me).toEqual([expect.objectContaining({ id: 'b-7', as: 'approver' })]);
    expect(json(await run('time_off_requests', { action: 'approve', booking: 'b-7' }))).toMatchObject({ id: 'b-7', status: 'approved' });
    expect(json(await run('time_off_requests', { action: 'decline', booking: 'b-7', note: 'Release week' }))).toMatchObject({ status: 'declined', note: 'Release week' });
    expect(calls.filter((c) => c.path.includes('/time-off/requests')).map((c) => [c.method, c.path, c.params?.path?.booking, c.body])).toEqual([
      ['GET', '/api/v1/workspaces/{ws}/time-off/requests', undefined, undefined],
      ['POST', '/api/v1/workspaces/{ws}/time-off/requests/{booking}/approve', 'b-7', {}],
      ['POST', '/api/v1/workspaces/{ws}/time-off/requests/{booking}/decline', 'b-7', { note: 'Release week' }],
    ]);
  });

  it('time_off_requests refuses a decision without a request id before sending anything', async () => {
    const { run, calls } = approvals();
    for (const action of ['approve', 'decline']) expect((await run('time_off_requests', { action })).isError, action).toBe(true);
    expect(calls.filter((c) => c.path.includes('/time-off/requests'))).toEqual([]);
  });

  it('is a tool of its own with its own gate: members (approvers are members) reach it; a read-only connection does not', () => {
    expect(TOOL_MIN_ROLE['time_off_requests']).toBe('member');
    expect(TOOL_MIN_ROLE['time_off']).toBe('member');
    expect(approvals().handlers.has('time_off_requests')).toBe(true);
    expect(setup({ scope: 'read' }).handlers.has('time_off_requests')).toBe(false);
  });

  it('an admin switches approvals and the sick-leave exemption with update_workspace, each sending only its own key', async () => {
    const { handlers, patches } = setup({ role: 'admin', scope: 'admin' });
    const update = (args: Record<string, unknown>) => handlers.get('update_workspace')!({ workspace: 'JCM Developers', ...args });
    expect((await update({ time_off_approvals: true })).isError).toBeFalsy();
    await update({ time_off_sick_exempt: false });
    await update({ time_off_approvals: false, approve_pending_count: 3 });
    expect(patches().map((c) => c.body)).toEqual([{ time_off_approvals: true }, { time_off_sick_exempt: false }, { time_off_approvals: false, approve_pending_count: 3 }]);
  });
});
