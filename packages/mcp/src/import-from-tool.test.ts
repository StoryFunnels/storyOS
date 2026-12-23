import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import { registerTools, toolNotesSection } from './tools.js';
import { TOOL_MIN_ROLE } from './role-gates.generated.js';
import { TOOL_SCOPE } from './tools.js';
import type { EffectiveScope } from './client.js';

/**
 * Ticket #1503 - import_from_tool: ONE tool for every source, called the way a connected AI calls it, against a fake API that records
 * every request. What it must do: map each action to its own route and nothing else; ask for what an action needs before any request;
 * never declare an input that could carry a key or a password; and stay small (ticket #1262's description budget).
 */
type Call = { method: string; path: string; params?: { path?: Record<string, string> }; body?: unknown };
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

function setup(scope: EffectiveScope['scope'] = 'write') {
  const calls: Call[] = [];
  const answer = (method: string) => async (path: string, init: Omit<Call, 'method' | 'path'> = {}) => {
    calls.push({ method, path, ...init });
    if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Pinewood', slug: 'pinewood' }] };
    return { data: { ok: true } };
  };
  const client = { GET: answer('GET'), POST: answer('POST'), PUT: answer('PUT'), DELETE: answer('DELETE'), PATCH: answer('PATCH') };
  const handlers = new Map<string, (a: unknown) => Promise<ToolResult>>();
  const configs = new Map<string, { description?: string; inputSchema?: Record<string, z.ZodTypeAny> }>();
  registerTools(
    { registerTool: (n: string, c: never, h: (a: unknown) => Promise<ToolResult>) => (handlers.set(n, h), configs.set(n, c)) } as unknown as McpServer,
    { client, baseUrl: '', token: '' } as never,
    { scope, allowRunButton: true, role: 'admin' },
  );
  const run = (args: Record<string, unknown>) => handlers.get('import_from_tool')!({ workspace: 'Pinewood', ...args });
  const api = () => calls.filter((c) => c.path !== '/api/v1/workspaces');
  return { run, calls, api, configs, handlers };
}

describe('ticket #1503 - the import tool: one tool, six actions, six routes', () => {
  it('each action reaches exactly its own route, with what the API takes', async () => {
    const t = setup();
    await t.run({ action: 'sources' });
    await t.run({ action: 'list', source: 'linear' });
    await t.run({ action: 'preview', source: 'linear', options: { scope: 'all' } });
    await t.run({ action: 'preview', source: 'airtable', items: ['appPinewood'] });
    await t.run({ action: 'start', preview_id: 'imp1.a.b', invite_people: ['Ada Pinewood'] });
    await t.run({ action: 'status', source: 'linear', run_id: 'r1' });
    await t.run({ action: 'report', source: 'linear', run_id: 'r1' });
    expect(t.api().map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v1/workspaces/{ws}/imports/sources',
      'GET /api/v1/workspaces/{ws}/imports/sources/{source}/items',
      'POST /api/v1/workspaces/{ws}/imports/previews',
      'POST /api/v1/workspaces/{ws}/imports/previews',
      'POST /api/v1/workspaces/{ws}/imports',
      'GET /api/v1/workspaces/{ws}/imports/runs/{source}/{run}',
      'GET /api/v1/workspaces/{ws}/imports/runs/{source}/{run}/report',
    ]);
    expect(t.api()[2]!.body).toEqual({ source: 'linear', options: { scope: 'all' } }); // no items key for a source that takes none
    expect(t.api()[3]!.body).toEqual({ source: 'airtable', items: ['appPinewood'] });
    expect(t.api()[4]!.body).toEqual({ preview_id: 'imp1.a.b', invite_people: ['Ada Pinewood'] });
    expect(t.api()[5]!.params?.path).toEqual({ ws: 'ws-1', source: 'linear', run: 'r1' });
  });

  it('a start with no invite_people sends none: nobody is invited by default', async () => {
    const t = setup();
    await t.run({ action: 'start', preview_id: 'imp1.a.b' });
    expect(t.api()[0]!.body).toEqual({ preview_id: 'imp1.a.b' });
    await t.run({ action: 'start', preview_id: 'imp1.a.b', invite_people: [] });
    expect(t.api()[1]!.body).toEqual({ preview_id: 'imp1.a.b' });
  });

  it('asks for what an action needs BEFORE any request: a start with no preview_id never reaches the API', async () => {
    const t = setup();
    const start = await t.run({ action: 'start' });
    expect(start.isError).toBe(true);
    expect(start.content[0]!.text).toContain('preview_id');
    for (const action of ['list', 'preview', 'status', 'report']) {
      const r = await t.run({ action });
      expect(r.isError, action).toBe(true);
      expect(r.content[0]!.text).toContain('source');
    }
    const noRun = await t.run({ action: 'status', source: 'linear' });
    expect(noRun.isError).toBe(true);
    expect(noRun.content[0]!.text).toContain('run_id');
    expect(t.api()).toEqual([]);
  });

  it('declares no input that could carry a key, token or password, and no description invites one', () => {
    const { configs } = setup();
    const cfg = configs.get('import_from_tool')!;
    const shape = (cfg.inputSchema as unknown as z.ZodObject<Record<string, z.ZodTypeAny>>).shape;
    const names = Object.keys(shape);
    expect(names.sort()).toEqual(['action', 'invite_people', 'items', 'options', 'preview_id', 'run_id', 'source', 'workspace']);
    expect(names.filter((n) => /key|token|secret|passw|credential|auth|cookie/i.test(n))).toEqual([]);
    // `options` is a bag of plain values, and the one place a key could be smuggled: it must stay scalar-valued (no nested objects).
    const options = shape['options']!;
    expect(options.safeParse({ k: { nested: 'x' } }).success).toBe(false);
    expect(options.safeParse({ scope: 'all', include_history: true, n: 3 }).success).toBe(true);
  });

  it('is one small listed lead, with the long help in TOOL NOTES', async () => {
    const t = setup();
    const listed = t.configs.get('import_from_tool')!.description!;
    expect(listed.length).toBeLessThan(260);
    expect(listed).toContain(`get_started section "${toolNotesSection('import_from_tool')}"`);
    const notes = await t.handlers.get('get_started')!({ section: toolNotesSection('import_from_tool') });
    const text = notes.content[0]!.text;
    for (const word of ['sources', 'list', 'preview', 'start', 'status', 'report', 'connect', 'No key, token or password']) expect(text, word).toContain(word);
  });

  it('is a write tool (start writes records) and needs a member', () => {
    expect(TOOL_SCOPE['import_from_tool']).toBe('write');
    expect(TOOL_MIN_ROLE['import_from_tool']).toBe('member');
    expect(setup('read').handlers.has('import_from_tool')).toBe(false);
  });
});
