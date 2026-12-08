import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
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
  people: [
    { user_id: 'u-anton', name: 'Anton', image: null, carried_over: 0, days_left: 21 },
    { user_id: 'u-ilya', name: 'Ilya', image: null, carried_over: 0, days_left: 23 },
    { user_id: 'u-ievgen', name: 'Ievgen', image: null, carried_over: 0, days_left: 24 },
  ],
  bookings: [
    { id: 'b-1', user_id: 'u-ilya', kind: 'vacation', start: '2026-12-28', end: '2026-12-31' },
    { id: 'b-2', user_id: 'u-anton', kind: 'swap', pairs: [{ off: '2026-12-11', work: '2026-12-12' }] },
  ],
};

function setup({ off = false, scope = 'write' as EffectiveScope['scope'] } = {}) {
  const calls: Call[] = [];
  const answer = (method: string) => async (path: string, init: Omit<Call, 'method' | 'path'> = {}) => {
    calls.push({ method, path, ...init });
    if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'JCM Developers', slug: 'jcm-developers' }] };
    if (off) return { error: { error: { code: 'time_off_not_enabled', message: 'Time off is not turned on for this workspace' } } };
    if (method === 'GET') return { data: CALENDAR };
    if (method === 'DELETE') return { data: undefined };
    return { data: { id: method === 'PUT' ? init.params?.path?.booking : 'b-new', user_id: 'u-anton', ...(init.body as object) } };
  };
  const client = { GET: answer('GET'), POST: answer('POST'), PUT: answer('PUT'), DELETE: answer('DELETE'), PATCH: answer('PATCH') };
  const handlers = new Map<string, (a: unknown) => Promise<ToolResult>>();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<ToolResult>) => handlers.set(n, h) } as unknown as McpServer,
    { client, baseUrl: '', token: '' } as never,
    { scope, allowRunButton: true, role: 'member' },
  );
  const run = (args: Record<string, unknown>) => handlers.get('time_off')!({ workspace: 'JCM Developers', ...args });
  const sent = () => calls.filter((c) => c.path.includes('/time-off'));
  return { handlers, run, sent };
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
        params: { path: { ws: 'ws-1' }, query: { year: Number(today.slice(0, 4)), from: today, to: iso(Date.parse(`${today}T00:00:00Z`) + 27 * 86_400_000) } },
      },
    ]);
    expect(out.away).toEqual([
      { person: 'Ilya', mine: false, booking: 'b-1', kind: 'vacation', start: '2026-12-28', end: '2026-12-31' },
      { person: 'Anton', mine: true, booking: 'b-2', kind: 'swap', pairs: [{ off: '2026-12-11', work: '2026-12-12' }] },
    ]);
  });

  it("quotes each person's days left as the server counts them (no recount here)", async () => {
    const out = json(await setup().run({ from: '2026-12-01', to: '2026-12-31' }));
    expect(out.days_left).toEqual({ Anton: 21, Ilya: 23, Ievgen: 24 });
    expect([out.from, out.to]).toEqual(['2026-12-01', '2026-12-31']);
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
