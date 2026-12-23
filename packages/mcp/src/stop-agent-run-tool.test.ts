import { describe, expect, it } from 'vitest';
import { registerTools } from './tools.js';
import type { Ctx } from './client.js';

/**
 * ticket #1498 - stop_agent_run. The tool is a thin call to POST /agent-runs/{run}/stop: the server decides who may stop a run (record
 * editors, the agent's manager, admins; never a guest) and what the caller may be told, so the tool must return the server's answer
 * untouched - including `changed: false` for a run that was already over, which is a normal answer and not an error.
 */
const STOP = '/api/v1/workspaces/{ws}/agent-runs/{run}/stop';

function harness(post: (path: string, opts: { params: unknown }) => Promise<unknown>, scope: 'read' | 'write' | 'admin' = 'write') {
  const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>();
  const posts: Array<{ path: string; params: unknown }> = [];
  const client = {
    GET: async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      throw new Error(`unexpected GET ${path}`);
    },
    POST: async (path: string, opts: { params: unknown }) => {
      posts.push({ path, params: opts.params });
      return post(path, opts);
    },
  };
  registerTools(
    { registerTool: (n: string, _c: never, h: never) => handlers.set(n, h as never) } as never,
    { client: client as never, baseUrl: 'http://t', token: 't' } as Ctx,
    { scope, allowRunButton: true },
  );
  return { handlers, posts };
}

describe('ticket #1498 - stop_agent_run', () => {
  it('posts to the stop route for the run and returns the answer untouched, the summary included', async () => {
    const body = { changed: true, action: 'stopping', state: 'canceled', already_changed: { total: 2, visibility: 'limited', items: [] } };
    const { handlers, posts } = harness(async () => ({ data: body }));
    const res = await handlers.get('stop_agent_run')!({ workspace: 'Eng', run: '12' });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toEqual(body);
    expect(posts).toEqual([{ path: STOP, params: { path: { ws: 'ws-1', run: '12' } } }]);
  });

  it('an already-finished run comes back as an ordinary answer (changed: false), not an error', async () => {
    const { handlers } = harness(async () => ({ data: { changed: false, action: null, state: 'done' } }));
    const res = await handlers.get('stop_agent_run')!({ workspace: 'Eng', run: 'r' });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ changed: false, state: 'done' });
  });

  it("the server's 404 and 403 reach the caller as errors, with the server's words", async () => {
    const { handlers } = harness(async () => ({ error: { error: { code: 'not_found', message: 'Run not found' } }, response: { status: 404 } }));
    const res = await handlers.get('stop_agent_run')!({ workspace: 'Eng', run: 'nope' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Run not found');
  });

  it('a read-scoped connection is not offered the tool', () => {
    const { handlers } = harness(async () => ({ data: {} }), 'read');
    expect(handlers.has('stop_agent_run')).toBe(false);
  });
});
