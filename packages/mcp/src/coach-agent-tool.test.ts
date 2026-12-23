import { describe, expect, it } from 'vitest';
import { registerTools, toolNotesSection } from './tools.js';
import type { Ctx } from './client.js';

/**
 * ticket #1516 - coach_agent (add or delete a coaching note) and the notes that ride along on get_agent_personality. The tools are thin
 * calls to the coaching-notes routes: the server decides who may coach an agent (its manager or an admin, never an agent) and what a note
 * may be, so the tool must send exactly what it was given and return the server's answer.
 */
const NOTES = '/api/v1/workspaces/{ws}/agents/{agent}/coaching-notes';
const NOTE = '/api/v1/workspaces/{ws}/agents/{agent}/coaching-notes/{note}';
const PERSONALITY = '/api/v1/workspaces/{ws}/agents/{agent}/personality';

type Handler = (a: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
function harness(scope: 'read' | 'write' | 'admin' = 'write', answers: Record<string, unknown> = {}) {
  const handlers = new Map<string, Handler>();
  const calls: Array<{ method: string; path: string; opts: unknown }> = [];
  const answer = (method: string, path: string, opts: unknown) => {
    calls.push({ method, path, opts });
    return Promise.resolve({ data: answers[`${method} ${path}`] ?? {} });
  };
  const client = {
    GET: async (path: string, opts: unknown) => (path === '/api/v1/workspaces' ? { data: [{ id: 'ws-1', name: 'Eng' }] } : answer('GET', path, opts)),
    POST: (path: string, opts: unknown) => answer('POST', path, opts),
    DELETE: (path: string, opts: unknown) => answer('DELETE', path, opts),
  };
  const notes = registerTools(
    { registerTool: (n: string, _c: never, h: never) => handlers.set(n, h as never) } as never,
    { client: client as never, baseUrl: 'http://t', token: 't' } as Ctx,
    { scope, allowRunButton: true },
  );
  return { handlers, calls, notes };
}

describe('ticket #1516 - coach_agent', () => {
  it('add posts the text and the run to the notes route and returns the saved note untouched', async () => {
    const saved = { id: 'n1', text: 'Lead with the decision.', run: { id: 'r1', number: 12 } };
    const { handlers, calls } = harness('write', { [`POST ${NOTES}`]: saved });
    const res = await handlers.get('coach_agent')!({ workspace: 'Eng', agent: '7', action: 'add', text: 'Lead with the decision.', run_id: 'r1' });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toEqual(saved);
    expect(calls).toEqual([{ method: 'POST', path: NOTES, opts: { params: { path: { ws: 'ws-1', agent: '7' } }, body: { text: 'Lead with the decision.', run_id: 'r1' } } }]);
  });

  it('add without a run sends no run_id key', async () => {
    const { handlers, calls } = harness();
    await handlers.get('coach_agent')!({ workspace: 'Eng', agent: '7', action: 'add', text: 'Short.' });
    expect((calls[0]!.opts as { body: unknown }).body).toEqual({ text: 'Short.' });
  });

  it('delete calls the note route with the note id and returns the answer', async () => {
    const { handlers, calls } = harness('write', { [`DELETE ${NOTE}`]: { deleted: true, id: 'n1', notes_count: 0 } });
    const res = await handlers.get('coach_agent')!({ workspace: 'Eng', agent: '7', action: 'delete', note_id: 'n1' });
    expect(JSON.parse(res.content[0]!.text)).toEqual({ deleted: true, id: 'n1', notes_count: 0 });
    expect(calls).toEqual([{ method: 'DELETE', path: NOTE, opts: { params: { path: { ws: 'ws-1', agent: '7', note: 'n1' } } } }]);
  });

  it('a call that mixes the two actions, or leaves out what the action needs, is refused before anything is sent', async () => {
    const { handlers, calls } = harness();
    const run = (a: Record<string, unknown>) => handlers.get('coach_agent')!({ workspace: 'Eng', agent: '7', ...a });
    for (const bad of [
      { action: 'add' },
      { action: 'add', text: '   ' },
      { action: 'add', text: 'x', note_id: 'n1' },
      { action: 'delete' },
      { action: 'delete', note_id: 'n1', text: 'x' },
      { action: 'delete', note_id: 'n1', run_id: 'r' },
    ]) {
      const res = await run(bad);
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("the server's 403 reaches the caller with the server's words", async () => {
    const handlers = new Map<string, Handler>();
    const client = {
      GET: async () => ({ data: [{ id: 'ws-1', name: 'Eng' }] }),
      POST: async () => ({ error: { error: { code: 'forbidden', message: 'Only a workspace admin or the person who manages this agent can add or delete its coaching notes.' } }, response: { status: 403 } }),
    };
    registerTools({ registerTool: (n: string, _c: never, h: never) => handlers.set(n, h as never) } as never, { client: client as never, baseUrl: 'http://t', token: 't' } as Ctx, { scope: 'write', allowRunButton: true });
    const res = await handlers.get('coach_agent')!({ workspace: 'Eng', agent: '7', action: 'add', text: 'x' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('person who manages this agent');
  });

  it('a read-scoped connection is not offered the tool; its full notes are in get_started, not in the listed description', () => {
    expect(harness('read').handlers.has('coach_agent')).toBe(false);
    const { handlers, notes } = harness('write');
    expect(handlers.has('coach_agent')).toBe(true);
    expect(notes.get('coach_agent')).toMatch(/NEVER changes the agent's scope, budget or approvals/);
    expect(toolNotesSection('coach_agent')).toContain('coach_agent');
  });
});

describe('ticket #1516 - get_agent_personality carries the coaching notes', () => {
  it('returns the personality untouched with the notes list added as coaching_notes', async () => {
    const personality = { agent_id: 'a', has_personality: false, coaching_notes_count: 1, prompt_block: { text: 'block' } };
    const { handlers, calls } = harness('read', { [`GET ${PERSONALITY}`]: personality, [`GET ${NOTES}`]: { data: [{ id: 'n1', text: 'T' }], total: 1 } });
    const res = await handlers.get('get_agent_personality')!({ workspace: 'Eng', agent: '7' });
    expect(JSON.parse(res.content[0]!.text)).toEqual({ ...personality, coaching_notes: [{ id: 'n1', text: 'T' }] });
    expect(calls.map((c) => c.path)).toEqual([PERSONALITY, NOTES]);
  });
});
