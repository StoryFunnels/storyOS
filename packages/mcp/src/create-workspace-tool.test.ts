import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';

/**
 * Ticket #1407 - a brand-new person starts from Claude. These run the tools the way a connected AI calls them, against a fake API that
 * records every request: what a ZERO-workspace caller is told, what create_workspace sends (and applies), what happens when the
 * template step fails after the workspace exists, and what an EMPTY workspace is told to do next.
 */
type Call = { method: string; path: string; params?: { path?: Record<string, string> }; body?: unknown };
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

function setup(opts: { workspaces: Array<{ id: string; name: string }>; databases?: unknown[]; applyFails?: boolean; createFails?: boolean }) {
  const calls: Call[] = [];
  const answer = (method: string) => async (path: string, init: Omit<Call, 'method' | 'path'> = {}) => {
    calls.push({ method, path, ...init });
    if (method === 'GET' && path === '/api/v1/workspaces') return { data: opts.workspaces };
    if (method === 'POST' && path === '/api/v1/workspaces') {
      if (opts.createFails) return { error: { error: { code: 'payment_required', message: 'You already have a workspace. Multiple workspaces are available on Enterprise.' } } };
      return { data: { id: 'ws-new', name: (init.body as { name: string }).name } };
    }
    if (path.endsWith('/templates/{slug}/apply')) {
      return opts.applyFails ? { error: { error: { code: 'not_found', message: 'Template not found' } } } : { data: { databases: [{ name: 'Content Calendar' }] } };
    }
    if (path === '/api/v1/workspaces/{ws}/databases') return { data: opts.databases ?? [] };
    return { data: [] };
  };
  const client = { GET: answer('GET'), POST: answer('POST'), PUT: answer('PUT'), DELETE: answer('DELETE'), PATCH: answer('PATCH') };
  const handlers = new Map<string, (a: unknown) => Promise<ToolResult>>();
  const descriptions = new Map<string, string>();
  registerTools(
    {
      registerTool: (n: string, c: { description?: string }, h: (a: unknown) => Promise<ToolResult>) => {
        handlers.set(n, h);
        descriptions.set(n, c.description ?? '');
      },
    } as unknown as McpServer,
    { client, baseUrl: '', token: '' } as never,
    { scope: 'admin', allowRunButton: true },
  );
  return { calls, call: (n: string, a: Record<string, unknown> = {}) => handlers.get(n)!(a), descriptions };
}

describe('ticket #1407 - a caller with zero workspaces is pointed at create_workspace', () => {
  it('get_started, list_workspaces and any workspace-addressed tool all say so, plainly', async () => {
    const { call } = setup({ workspaces: [] });
    for (const [label, res] of [
      ['get_started', await call('get_started')],
      ['list_workspaces', await call('list_workspaces')],
    ] as const) expect(res.content[0]!.text, label).toContain('create_workspace');
    // A write-ish tool that names a workspace the account does not have: the error is the instruction.
    const failed = await call('list_databases', { workspace: 'Anything' });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toContain('create_workspace');
  });

  it('a caller WITH workspaces is not told to create one', async () => {
    const { call } = setup({ workspaces: [{ id: 'ws-1', name: 'Pinewood' }] });
    expect((await call('get_started')).content[0]!.text).not.toContain('STATE:');
    expect((await call('list_workspaces')).content[0]!.text).not.toContain('no workspace yet');
  });
});

describe('ticket #1407 - create_workspace', () => {
  it('posts the name to the same endpoint as the web screen and says what to do next', async () => {
    const { calls, call } = setup({ workspaces: [] });
    const out = JSON.parse((await call('create_workspace', { name: 'Pinewood Studio' })).content[0]!.text);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([{ method: 'POST', path: '/api/v1/workspaces', body: { name: 'Pinewood Studio' } }]);
    // ticket #1442: the workspace is echoed through the allowlisted view, which always answers the Time off switch (off, for a new one).
    expect(out.workspace).toEqual({ id: 'ws-new', name: 'Pinewood Studio', settings: { time_off: false } });
    expect(out.next).toMatch(/apply_template/);
  });

  it('with a template, applies it to the NEW workspace', async () => {
    const { calls, call } = setup({ workspaces: [] });
    const out = JSON.parse((await call('create_workspace', { name: 'Pinewood Studio', template: 'content-calendar' })).content[0]!.text);
    const apply = calls.find((c) => c.path.endsWith('/templates/{slug}/apply'))!;
    expect(apply.params?.path).toEqual({ ws: 'ws-new', slug: 'content-calendar' });
    expect(out.applied_template).toBe('content-calendar');
  });

  it('when the template step fails the workspace still exists: it says so and tells the caller not to create a second', async () => {
    const { call } = setup({ workspaces: [], applyFails: true });
    const out = JSON.parse((await call('create_workspace', { name: 'Pinewood Studio', template: 'nope' })).content[0]!.text);
    expect(out.workspace.id).toBe('ws-new');
    expect(out.template_error).toContain('Template not found');
    expect(out.next).toContain('Do not call create_workspace again');
  });

  it('a plan-limit refusal reaches the caller as an error with the server text, and nothing is applied', async () => {
    const { calls, call } = setup({ workspaces: [{ id: 'ws-1', name: 'One' }], createFails: true });
    const res = await call('create_workspace', { name: 'Two', template: 'content-calendar' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Enterprise');
    expect(calls.some((c) => c.path.endsWith('/apply'))).toBe(false);
  });
});

describe('ticket #1407 - an empty workspace is told what to do next', () => {
  it('get_started on a workspace with no databases says: apply a template or build a database', async () => {
    const { call } = setup({ workspaces: [{ id: 'ws-1', name: 'Pinewood' }], databases: [] });
    const text = (await call('get_started', { workspace: 'Pinewood' })).content[0]!.text;
    expect(text).toContain('STATE: workspace "Pinewood" is empty');
    expect(text).toMatch(/list_templates then apply_template/);
    expect(text).toMatch(/create_database/);
  });

  it('a workspace that has databases gets no empty-state line', async () => {
    const { call } = setup({ workspaces: [{ id: 'ws-1', name: 'Pinewood' }], databases: [{ id: 'd1', name: 'Posts' }] });
    expect((await call('get_started', { workspace: 'Pinewood' })).content[0]!.text).not.toContain('STATE:');
  });

  it('the listed descriptions carry the pointers', () => {
    const { descriptions } = setup({ workspaces: [] });
    expect(descriptions.get('list_workspaces')).toContain('create_workspace');
    expect(descriptions.get('create_workspace')).toMatch(/list_templates/);
  });
});
