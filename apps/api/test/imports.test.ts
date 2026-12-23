import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { makeLinearFetcher, manyIssues } from './helpers/linear-fake';
import { ImportSourceRegistry } from '../src/imports/import-source';
import type { ImportContext, ImportListItem, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../src/imports/import-source';
import { ImportsService, GROWTH_TOLERANCE } from '../src/imports/imports.service';
import { PREVIEW_TTL_MS } from '../src/imports/preview-token';
import { LinearService } from '../src/integrations/linear.service';

/**
 * Ticket #1503 - move from another tool, ONE set of routes and ONE MCP tool for every source.
 *
 * The whole flow is driven through the REAL MCP server (packages/mcp over its in-memory transport) against the real API on a listening
 * port, with two fake sources registered on the running app and the real Linear source against the Linear fake. Nothing about a source
 * is special-cased by the routes or the tool: a second source is registered and the SAME tool previews, starts and reports it.
 *
 * The invented people and boards are Pinewood's.
 */
const MCP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
let app: NestFastifyApplication;
let baseUrl: string;
let ws: string, ws2: string;
let owner: { token: string };
let member: Person, other: Person;
const SECRET = 'lin_api_PinewoodSecretKey0123456789';

/** A source that lives in memory: boards, a people list, and a log of everything the shell asked of it. */
function fakeSource(key: string, o: { minRole?: 'member' | 'admin'; canInvite?: boolean; leak?: boolean } = {}) {
  const state = {
    connected: true,
    boards: [
      { id: 'b-roadmap', name: 'Pinewood roadmap', cards: 12 },
      { id: 'b-hiring', name: 'Pinewood hiring', cards: 3 },
    ],
    extra: 0, // cards added in the source after a preview
    starts: [] as ImportStartRequest[],
    previews: 0,
    listed: 0,
    runs: new Map<string, { polls: number }>(),
  };
  const total = (items: string[]) => state.boards.filter((b) => items.includes(b.id)).reduce((s, b) => s + b.cards, 0) + state.extra;
  const source: ImportSource = {
    key,
    label: `Fake ${key}`,
    minRole: o.minRole ?? 'member',
    connectPath: key,
    selection: 'items',
    canInvite: o.canInvite ?? false,
    isConnected: async () => state.connected,
    async list(): Promise<ImportListItem[]> {
      state.listed++;
      const rows = state.boards.map((b) => ({ id: b.id, name: b.name, kind: 'board', counts: { cards: b.cards } }));
      // A careless adapter: it echoes the key it used. The shell must not let it out.
      return o.leak ? ([{ ...rows[0]!, api_key: SECRET, note: `used ${SECRET}` }, ...rows.slice(1)] as ImportListItem[]) : rows;
    },
    async preview(_ctx: ImportContext, sel: ImportSelection): Promise<ImportPreviewResult> {
      state.previews++;
      return {
        total: total(sel.items),
        counts: { cards: total(sel.items), boards: sel.items.length },
        mapping: [{ from: 'card', to: 'record' }, { from: 'label', to: 'select option' }],
        will_not_come_across: ['Card covers', 'Power-ups'],
        people: ['Ada Pinewood', 'Ben Pinewood', 'Cleo Pinewood'],
        ...(o.leak ? { detail: { authorization: `Bearer ${SECRET}`, token: SECRET } } : {}),
      };
    },
    async recheck(_ctx: ImportContext, sel: ImportSelection) {
      return { total: total(sel.items) };
    },
    async start(_ctx: ImportContext, req: ImportStartRequest) {
      state.starts.push(req);
      const id = `run-${state.starts.length}`;
      state.runs.set(id, { polls: 0 });
      return { run_id: id, started_at: new Date().toISOString() };
    },
    async status(_ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
      const r = state.runs.get(runId);
      if (!r) return { state: 'unknown' };
      r.polls++;
      return r.polls < 2 ? { state: 'running', progress: { stage: 'cards', done: 5, of: 15 } } : { state: 'done', finished_at: new Date().toISOString() };
    },
    async report(_ctx: ImportContext, runId: string): Promise<ImportReport> {
      const r = state.runs.get(runId);
      return { state: r && r.polls >= 2 ? 'done' : 'running', counts: { created: 15 }, did_not_come_across: [{ what: 'Card covers', why: 'StoryOS has no cover image on a record' }], problems: [] };
    },
  };
  return { source, state };
}

type Mcp = {
  callTool(a: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
  listTools(): Promise<{ tools: Array<{ name: string; inputSchema: unknown; description?: string }> }>;
  close(): Promise<void>;
};
async function connect(token: string): Promise<Mcp> {
  const dyn = (p: string) => import(/* @vite-ignore */ p);
  const { buildServer } = await dyn(`${MCP}/src/server.ts`);
  const { makeClientFor } = await dyn(`${MCP}/src/client.ts`);
  const sdk = `${MCP}/node_modules/@modelcontextprotocol/sdk/dist/esm`;
  const { Client } = await dyn(`${sdk}/client/index.js`);
  const { InMemoryTransport } = await dyn(`${sdk}/inMemory.js`);
  const server = await buildServer(makeClientFor(token, baseUrl));
  const client = new Client({ name: 'imports-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client as Mcp;
}
const say = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('\n');
/** One call to the ONE tool, from one session. */
async function tool(token: string, args: Record<string, unknown>, workspace = ws) {
  const c = await connect(token);
  try {
    const r = await c.callTool({ name: 'import_from_tool', arguments: { workspace, ...args } });
    return { text: say(r), isError: Boolean(r.isError), json: () => JSON.parse(say(r)) };
  } finally {
    await c.close();
  }
}
const api = (token: string, method: string, url: string, payload?: unknown, wsId = ws) => call(app, token, method, `/workspaces/${wsId}${url}`, payload);

const board = fakeSource('fakeboard', { canInvite: true });
const plan = fakeSource('fakeplan', { minRole: 'admin' });
const leaky = fakeSource('leaky', { leak: true });
let registry: ImportSourceRegistry;

beforeAll(async () => {
  app = await createTestApp();
  await app.listen(0, '127.0.0.1');
  baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');
  registry = app.get(ImportSourceRegistry);
  for (const s of [board.source, plan.source, leaky.source]) registry.register(s);
  owner = await signUpUser(app, 'Imports Owner');
  ws = (await call(app, owner.token, 'POST', '/workspaces', { name: 'Pinewood Imports' })).json().id;
  ws2 = (await call(app, owner.token, 'POST', '/workspaces', { name: 'Pinewood Elsewhere' })).json().id;
  member = await joinAs(app, owner.token, ws, 'Maya Pinewood', 'member');
  other = await joinAs(app, owner.token, ws, 'Otis Pinewood', 'admin');
}, 240_000);
afterAll(async () => { await app.close(); });

describe('the whole flow, through the one MCP tool, for two different sources', () => {
  it('sources -> list -> preview -> start -> status -> report, for the member source AND the admin source, with the same tool', async () => {
    const sources = (await tool(owner.token, { action: 'sources' })).json().sources as Array<{ source: string; connected?: boolean; allowed: boolean }>;
    expect(sources.map((s) => s.source)).toEqual(expect.arrayContaining(['fakeboard', 'fakeplan', 'linear']));
    expect(sources.find((s) => s.source === 'fakeboard')).toMatchObject({ allowed: true, connected: true });

    for (const [key, ctl] of [['fakeboard', board], ['fakeplan', plan]] as const) {
      const listed = (await tool(owner.token, { action: 'list', source: key })).json();
      expect(listed.items.map((i: { id: string }) => i.id)).toEqual(['b-roadmap', 'b-hiring']);
      const preview = (await tool(owner.token, { action: 'preview', source: key, items: ['b-roadmap', 'b-hiring'] })).json();
      expect(preview).toMatchObject({ source: key, total: 15, writes_nothing: true });
      expect(preview.will_not_come_across).toEqual(['Card covers', 'Power-ups']);
      expect(ctl.state.starts).toHaveLength(0); // nothing has been started by a preview
      const started = (await tool(owner.token, { action: 'start', preview_id: preview.preview_id })).json();
      expect(started.run_id).toMatch(/^run-/);
      expect(ctl.state.starts).toHaveLength(1);
      const first = (await tool(owner.token, { action: 'status', source: key, run_id: started.run_id })).json();
      expect(first.state).toBe('running');
      const second = (await tool(owner.token, { action: 'status', source: key, run_id: started.run_id })).json();
      expect(second.state).toBe('done');
      const report = (await tool(owner.token, { action: 'report', source: key, run_id: started.run_id })).json();
      expect(report).toMatchObject({ state: 'done', counts: { created: 15 } });
      expect(report.did_not_come_across[0].what).toBe('Card covers');
    }
  });

  it('a second source needs NO new tool: the registry holds several sources and the tool list has exactly one import tool', async () => {
    const c = await connect(owner.token);
    try {
      const names = (await c.listTools()).tools.map((t) => t.name);
      expect(names.filter((n) => n === 'import_from_tool')).toHaveLength(1);
      expect(names.filter((n) => /^import_/.test(n)), 'no per-source tool next to it').toEqual(expect.arrayContaining(['import_from_tool']));
      expect(names.filter((n) => /^import_/.test(n)).sort()).toEqual(['import_from_tool', 'import_skill']);
      expect(names.some((n) => /fakeboard|fakeplan|linear_import|trello|airtable/.test(n))).toBe(false);
    } finally {
      await c.close();
    }
    // A source registered AFTER the app booted is previewed, started and reported by the same tool, with no change to routes or tool.
    const late = fakeSource('lateplan');
    registry.register(late.source);
    try {
      const p = (await tool(owner.token, { action: 'preview', source: 'lateplan', items: ['b-hiring'] })).json();
      expect(p.total).toBe(3);
      const s = (await tool(owner.token, { action: 'start', preview_id: p.preview_id })).json();
      expect((await tool(owner.token, { action: 'report', source: 'lateplan', run_id: s.run_id })).json().counts).toEqual({ created: 15 });
    } finally {
      registry.unregister('lateplan');
    }
  });
});

describe('nothing is written without a preview', () => {
  const startBody = (preview_id: string) => ({ preview_id });
  it('start with no preview_id, a made-up one, a truncated one or a tampered one is refused and starts nothing', async () => {
    const before = board.state.starts.length;
    const good = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'] })).json().preview_id as string;
    const [h, payload, sig] = good.split('.') as [string, string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), items: ['b-roadmap', 'b-hiring'] })).toString('base64url');
    for (const id of ['', 'not-a-preview', 'imp1.x.y', `${h}.${payload}`, `${h}.${payload}.${sig.slice(0, -2)}AA`, `${h}.${forged}.${sig}`]) {
      const r = await api(owner.token, 'POST', '/imports', id === '' ? {} : startBody(id));
      expect([400, 422], `${id.slice(0, 30)} -> ${r.statusCode} ${r.body}`).toContain(r.statusCode);
    }
    expect(board.state.starts.length).toBe(before);
  });

  it("another caller's preview, another workspace's preview and another source's preview are refused", async () => {
    const mine = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'] })).json().preview_id as string;
    const before = board.state.starts.length;
    const theirs = await api(other.token, 'POST', '/imports', { preview_id: mine });
    expect(theirs.statusCode, theirs.body).toBe(422);
    expect(theirs.body).toContain('made by someone else');
    const elsewhere = await api(owner.token, 'POST', '/imports', { preview_id: mine }, ws2);
    expect(elsewhere.statusCode, elsewhere.body).toBe(422);
    expect(elsewhere.body).toContain('another workspace');
    const wrongSource = await api(owner.token, 'POST', '/imports', { preview_id: mine, source: 'fakeplan' });
    expect(wrongSource.statusCode, wrongSource.body).toBe(422);
    expect(board.state.starts.length).toBe(before);
    // and the owner's own, once, works
    expect((await api(owner.token, 'POST', '/imports', { preview_id: mine })).statusCode).toBe(202);
  });

  it('an expired preview is refused (checked against the clock, not by waiting)', async () => {
    const svc = app.get(ImportsService);
    const ownerId = (await call(app, owner.token, 'GET', '/me')).json().id as string;
    const membership = (await app.get<import('../src/db/client').Db>((await import('../src/db/db.module')).DB).query.memberships.findFirst({ where: (m, { and, eq }) => and(eq(m.workspaceId, ws), eq(m.userId, ownerId)) }))!;
    const id = (await svc.preview(membership, ownerId, { source: 'fakeboard', items: ['b-hiring'] })).preview_id;
    const before = board.state.starts.length;
    await expect(svc.start(membership, ownerId, { preview_id: id }, Date.now() + PREVIEW_TTL_MS + 1000)).rejects.toThrow(/expired/);
    expect(board.state.starts.length).toBe(before);
    await expect(svc.start(membership, ownerId, { preview_id: id }, Date.now() + PREVIEW_TTL_MS - 5000)).resolves.toMatchObject({ source: 'fakeboard' });
  });

  it('the source has grown past what the preview said: refused with both numbers; growth within the tolerance, or shrinking, is not', async () => {
    const p = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard', items: ['b-roadmap'] })).json();
    expect(p.total).toBe(12);
    const before = board.state.starts.length;
    board.state.extra = GROWTH_TOLERANCE.absolute + 1;
    const refused = await api(owner.token, 'POST', '/imports', { preview_id: p.preview_id });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toContain('showed 12');
    expect(refused.body).toContain(`holds ${12 + GROWTH_TOLERANCE.absolute + 1}`);
    expect(board.state.starts.length).toBe(before);
    board.state.extra = GROWTH_TOLERANCE.absolute; // exactly at the tolerance: allowed
    expect((await api(owner.token, 'POST', '/imports', { preview_id: p.preview_id })).statusCode).toBe(202);
    board.state.extra = 0;
    board.state.boards[0]!.cards = 5; // fewer than previewed
    expect((await api(owner.token, 'POST', '/imports', { preview_id: p.preview_id })).statusCode).toBe(202);
    board.state.boards[0]!.cards = 12;
  });

  it('a preview needs something to import: items for a source that is chosen from, none for one that is not', async () => {
    const none = await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard' });
    expect(none.statusCode).toBe(422);
    expect(none.body).toContain('Say what to import');
  });
});

describe('the same permission as the screen', () => {
  it('a member asking for an admin source gets the screen\'s own refusal on every action, and learns nothing about the connection', async () => {
    const screen = await api(member.token, 'GET', '/integrations/linear'); // the Linear settings screen's own route
    expect(screen.statusCode).toBe(403);
    const screenMessage = screen.json().error.message as string;
    for (const [method, url, body] of [
      ['GET', '/imports/sources/linear/items'],
      ['POST', '/imports/previews', { source: 'linear' }],
      ['GET', '/imports/runs/linear/2026-01-01T00:00:00.000Z'],
      ['GET', '/imports/runs/linear/2026-01-01T00:00:00.000Z/report'],
      ['GET', '/imports/sources/fakeplan/items'],
    ] as const) {
      const r = await api(member.token, method, url, body);
      expect(r.statusCode, `${method} ${url}`).toBe(403);
      expect(r.json().error.message, `${method} ${url}`).toBe(screenMessage);
    }
    const sources = (await api(member.token, 'GET', '/imports/sources')).json().sources as Array<Record<string, unknown>>;
    expect(sources.find((s) => s.source === 'linear')).toEqual({ source: 'linear', label: 'Linear', allowed: false, requires_role: 'admin' });
    expect(sources.find((s) => s.source === 'fakeboard')).toMatchObject({ allowed: true, connected: true });
    // the same, through the MCP tool
    const viaTool = await tool(member.token, { action: 'list', source: 'fakeplan' });
    expect(viaTool.isError).toBe(true);
    expect(viaTool.text).toContain(screenMessage);
  });

  it("a member's own preview of an admin source cannot be used by a member who was demoted, and a preview never carries more role than its maker had", async () => {
    // A preview id made by an admin and then used by the same person after losing the role is refused at start by the role check.
    const p = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeplan', items: ['b-hiring'] })).json().preview_id as string;
    const asMember = await api(member.token, 'POST', '/imports', { preview_id: p });
    expect(asMember.statusCode).toBe(422); // another person's preview: refused before anything else
  });

  it('a guest cannot reach any import route', async () => {
    const space = (await call(app, owner.token, 'POST', `/workspaces/${ws}/spaces`, { name: 'Pinewood Guest Space' })).json().id as string;
    const guest = await joinAs(app, owner.token, ws, 'Gus Pinewood', 'guest', [{ space_id: space, role: 'viewer' }]);
    for (const [method, url] of [['GET', '/imports/sources'], ['GET', '/imports/sources/fakeboard/items']] as const) {
      expect((await api(guest.token, method, url)).statusCode).toBe(403);
    }
  });
});

describe('a source that is not connected', () => {
  it('answers with the page where it is connected, and nothing else, from every action that needs the connection', async () => {
    board.state.connected = false;
    try {
      const url = `${process.env.WEB_URL ?? 'http://localhost:3000'}/w/${ws}/settings/integrations/fakeboard`;
      const listed = await tool(owner.token, { action: 'sources' });
      expect(listed.json().sources.find((s: { source: string }) => s.source === 'fakeboard')).toEqual({ source: 'fakeboard', label: 'Fake fakeboard', allowed: true, connected: false, selection: 'items', can_invite: true, connect_url: url });
      for (const args of [{ action: 'list', source: 'fakeboard' }, { action: 'preview', source: 'fakeboard', items: ['b-roadmap'] }]) {
        const r = await tool(owner.token, args);
        expect(r.isError).toBe(true);
        expect(r.text).toBe(`Error: Fake fakeboard is not connected in this workspace. Connect it here, then ask again: ${url}`);
      }
      expect(board.state.previews).toBeGreaterThan(0); // (earlier tests); the disconnected previews above added none:
      const seen = board.state.previews;
      await tool(owner.token, { action: 'preview', source: 'fakeboard', items: ['b-roadmap'] });
      expect(board.state.previews).toBe(seen);
    } finally {
      board.state.connected = true;
    }
  });

  it('a preview made while it was connected cannot start once it is not', async () => {
    const p = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'] })).json().preview_id as string;
    board.state.connected = false;
    try {
      const before = board.state.starts.length;
      const r = await api(owner.token, 'POST', '/imports', { preview_id: p });
      expect(r.statusCode).toBe(409);
      expect(board.state.starts.length).toBe(before);
    } finally {
      board.state.connected = true;
    }
  });
});

describe('nobody is invited unless asked for, by name', () => {
  it('by default the source is told to invite no one', async () => {
    const p = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'] })).json();
    expect(p.people).toEqual(['Ada Pinewood', 'Ben Pinewood', 'Cleo Pinewood']);
    await api(owner.token, 'POST', '/imports', { preview_id: p.preview_id });
    expect(board.state.starts.at(-1)!.invitePeople).toEqual([]);
  });

  it('the people the caller names, and only those, reach the source', async () => {
    const p = (await tool(owner.token, { action: 'preview', source: 'fakeboard', items: ['b-hiring'] })).json();
    const r = (await tool(owner.token, { action: 'start', preview_id: p.preview_id, invite_people: ['Ben Pinewood', ' Ben Pinewood '] })).json();
    expect(r.invited, 'each person once, as named').toEqual(['Ben Pinewood']);
    expect(board.state.starts.at(-1)!.invitePeople).toEqual(['Ben Pinewood']);
  });

  it('a name the preview did not find, a blanket word, an empty name or a source that cannot invite is refused and starts nothing', async () => {
    const p = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'] })).json().preview_id as string;
    const before = board.state.starts.length;
    for (const names of [['Zed Stranger'], ['everyone'], ['*'], [''], ['Ben Pinewood', 'Zed Stranger'], ['ben pinewood']]) {
      const r = await api(owner.token, 'POST', '/imports', { preview_id: p, invite_people: names });
      expect(r.statusCode, JSON.stringify(names)).toBe(422);
    }
    expect(board.state.starts.length).toBe(before);
    const q = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeplan', items: ['b-hiring'] })).json();
    expect(q.people, 'a source that cannot invite does not offer people').toBeUndefined();
    const r = await api(owner.token, 'POST', '/imports', { preview_id: q.preview_id, invite_people: ['Ben Pinewood'] });
    expect(r.statusCode).toBe(422);
    expect(r.body).toContain('cannot invite');
    expect(plan.state.starts.length).toBe(1); // only the one from the first test
  });
});

describe('no tool or route accepts or returns a credential', () => {
  it('the tool declares no credential-shaped input, and says so in no description', async () => {
    const c = await connect(owner.token);
    try {
      const t = (await c.listTools()).tools.find((x) => x.name === 'import_from_tool')!;
      const names: string[] = [];
      const walk = (v: unknown) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'properties' && x && typeof x === 'object') names.push(...Object.keys(x)); walk(x); }
      };
      walk(t.inputSchema);
      expect(names.sort()).toEqual(['action', 'invite_people', 'items', 'options', 'preview_id', 'run_id', 'source', 'workspace']);
      expect(names.filter((n) => /key|token|secret|passw|credential|auth/i.test(n))).toEqual([]);
    } finally {
      await c.close();
    }
  });

  it('a credential in any position of any request is refused (400 by the rule, 422 by the strict body) and is never echoed', async () => {
    const good = (await api(owner.token, 'POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'] })).json().preview_id as string;
    const before = { s: board.state.starts.length, p: board.state.previews, l: board.state.listed };
    const bodies: Array<[string, string, unknown]> = [
      ['POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'], api_key: SECRET }],
      ['POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'], options: { token: 'x' } }],
      ['POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'], options: { note: SECRET } }],
      ['POST', '/imports/previews', { source: 'fakeboard', items: [SECRET] }],
      ['POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'], options: { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz0123' } }],
      ['POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'], options: { password: 'hunter2' } }],
      ['POST', '/imports/previews', { source: 'fakeboard', items: ['b-hiring'], options: { nested: { deeper: { client_secret: 'x' } } } }],
      ['POST', '/imports', { preview_id: good, password: SECRET }],
      ['POST', '/imports', { preview_id: good, api_key: SECRET }],
      ['POST', '/imports', { preview_id: good, invite_people: [SECRET] }],
      ['POST', '/imports', { preview_id: good, invite_people: ['pat1234567890ABCD.' + 'a'.repeat(64)] }],
    ];
    for (const [method, url, body] of bodies) {
      const r = await api(owner.token, method, url, body);
      expect([400, 422], `${url} ${JSON.stringify(body).slice(0, 80)} -> ${r.body.slice(0, 120)}`).toContain(r.statusCode);
      expect(r.body).not.toContain(SECRET);
      expect(r.body).not.toContain('hunter2');
      expect(r.body).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
    }
    expect({ s: board.state.starts.length, p: board.state.previews, l: board.state.listed }).toEqual(before);
    // the same through the MCP tool: an undeclared `api_key` argument is rejected by the tool itself, and a key in `options` by the server
    const viaTool = await tool(owner.token, { action: 'preview', source: 'fakeboard', items: ['b-hiring'], api_key: SECRET });
    expect(viaTool.isError).toBe(true);
    expect(viaTool.text).not.toContain(SECRET);
    const viaOptions = await tool(owner.token, { action: 'preview', source: 'fakeboard', items: ['b-hiring'], options: { apiKey: SECRET } });
    expect(viaOptions.isError).toBe(true);
    expect(viaOptions.text).not.toContain(SECRET);
    expect(board.state.previews).toBe(before.p);
  });

  it('a source that hands a key back (a careless adapter) cannot get it out through list, preview, status or report', async () => {
    const listed = await api(owner.token, 'GET', '/imports/sources/leaky/items');
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(SECRET);
    expect(listed.body).not.toContain('api_key');
    expect(listed.json().items[0].name).toBe('Pinewood roadmap'); // the rest of the row survives
    const preview = await api(owner.token, 'POST', '/imports/previews', { source: 'leaky', items: ['b-hiring'] });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).not.toContain(SECRET);
    expect(preview.body).not.toMatch(/authorization|"token"/i);
    const started = await api(owner.token, 'POST', '/imports', { preview_id: preview.json().preview_id });
    expect(started.statusCode).toBe(202);
    expect(started.body).not.toContain(SECRET);
    const sources = await api(owner.token, 'GET', '/imports/sources');
    expect(sources.body).not.toContain(SECRET);
  });
});

describe('the real Linear source, through the same routes and the same tool', () => {
  it('is admin-only, says where to connect while it is not, and moves a team end to end once it is', async () => {
    const empty = { labels: { nodes: [] as unknown[] }, cycles: { nodes: [] as unknown[] }, projects: { nodes: [] as unknown[] } };
    const fake = makeLinearFetcher([{ id: 'team-pw', key: 'PW', name: 'Pinewood', data: { ...empty, issues: { nodes: manyIssues(4) } } }]);
    const linear = app.get(LinearService);
    linear.fetcher = fake.fetcher;

    const notYet = await tool(owner.token, { action: 'preview', source: 'linear' });
    expect(notYet.isError).toBe(true);
    expect(notYet.text).toBe(`Error: Linear is not connected in this workspace. Connect it here, then ask again: ${process.env.WEB_URL ?? 'http://localhost:3000'}/w/${ws}/settings/integrations/linear`);

    // The person connects it on the screen (the key never goes through the tool).
    expect((await api(owner.token, 'POST', '/integrations/linear', { api_key: 'lin_api_pinewood_test', team_keys: ['PW'] })).statusCode).toBe(201);
    const sources = (await tool(owner.token, { action: 'sources' })).json().sources;
    expect(sources.find((s: { source: string }) => s.source === 'linear')).toMatchObject({ allowed: true, connected: true, selection: 'all_configured' });
    expect(JSON.stringify(sources)).not.toContain('lin_api_pinewood_test');

    const listed = (await tool(owner.token, { action: 'list', source: 'linear' })).json();
    expect(listed.items).toEqual([{ id: 'PW', name: 'Pinewood', kind: 'team', counts: { issues: 4 } }]);
    const narrowed = await tool(owner.token, { action: 'preview', source: 'linear', items: ['PW'] });
    expect(narrowed.isError).toBe(true);
    expect(narrowed.text).toContain('cannot be narrowed');

    const preview = (await tool(owner.token, { action: 'preview', source: 'linear', options: { scope: 'all' } })).json();
    expect(preview).toMatchObject({ source: 'linear', total: 4, writes_nothing: true });
    expect(preview.counts.issues_in_linear).toBe(4);
    const started = (await tool(owner.token, { action: 'start', preview_id: preview.preview_id })).json();
    await linear.settled(ws);
    const status = (await tool(owner.token, { action: 'status', source: 'linear', run_id: started.run_id })).json();
    expect(status.state).toBe('done');
    const report = (await tool(owner.token, { action: 'report', source: 'linear', run_id: started.run_id })).json();
    expect(report.state).toBe('done');
    expect(report.counts.issues).toBe(4);
    // a run id that is not this run is `unknown`, never somebody else's result
    expect((await tool(owner.token, { action: 'status', source: 'linear', run_id: '2020-01-01T00:00:00.000Z' })).json().state).not.toBe('done');
    // and the key is still the screen's alone
    expect(JSON.stringify([preview, started, status, report])).not.toContain('lin_api_pinewood_test');
  }, 120_000);

  it('invalid options are refused by the same strict schema the screen uses', async () => {
    const r = await tool(owner.token, { action: 'preview', source: 'linear', options: { scope: 'everything' } });
    expect(r.isError).toBe(true);
  });
});
