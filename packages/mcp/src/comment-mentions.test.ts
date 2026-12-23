import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
import { commentSegments, mentionAnswer } from './comment-body.js';

/**
 * Ticket #1481 - add_comment / update_comment carry a mention. Until now both sent the whole string as one text segment, so the
 * `[@Name](user:<id>)` syntax the docs describe was stored as literal characters and the person was never mentioned.
 */
const ID = 'u_8f2c1a9d';
const REC = '11111111-1111-4111-8111-111111111111';

describe('ticket #1481 - commentSegments', () => {
  it('turns [@Name](user:<id>) into a mention segment and keeps every other character, in order', () => {
    expect(commentSegments(`Hi [@Ada Lovelace](user:${ID}), can you look? Thanks.`)).toEqual([
      { type: 'text', text: 'Hi ' },
      { type: 'mention', user_id: ID },
      { type: 'text', text: ', can you look? Thanks.' },
    ]);
  });

  it('a body with no mention is still exactly one text segment (the old behaviour, unchanged)', () => {
    expect(commentSegments('plain note')).toEqual([{ type: 'text', text: 'plain note' }]);
    expect(commentSegments('')).toEqual([{ type: 'text', text: '' }]);
    expect(commentSegments('[a link](https://example.com) and [#Title](record:abcdefgh12)')).toEqual([
      { type: 'text', text: '[a link](https://example.com) and [#Title](record:abcdefgh12)' },
    ]);
  });

  it('reads several mentions, and a mention at the very start or end', () => {
    expect(commentSegments(`[@A B](user:${ID})[@C D](user:${ID}x)`)).toEqual([
      { type: 'mention', user_id: ID },
      { type: 'mention', user_id: `${ID}x` },
    ]);
  });

  it('does not read the syntax when it is quoted in a code span or a fenced block (a comment ABOUT the syntax stays a comment)', () => {
    const quoted = 'write `[@Full Name](user:<id>)` or `[@Ada](user:u_8f2c1a9d)` to mention';
    expect(commentSegments(quoted)).toEqual([{ type: 'text', text: quoted }]);
    const fenced = 'example:\n```\n[@Ada Lovelace](user:u_8f2c1a9d)\n```';
    expect(commentSegments(fenced)).toEqual([{ type: 'text', text: fenced }]);
  });

  it('does not read a placeholder or a too-short id as a person', () => {
    const t = 'like [@Name](user:<id>) or [@X](user:abc)';
    expect(commentSegments(t)).toEqual([{ type: 'text', text: t }]);
  });
});

describe('ticket #1481 - mentionAnswer is additive', () => {
  it('says nothing when the API said nothing', () => {
    expect(mentionAnswer({})).toEqual({});
    expect(mentionAnswer(null)).toEqual({});
    expect(mentionAnswer({ mentions: [], mention_warnings: [] })).toEqual({});
  });
  it('passes mentions through, and renames mention_warnings to warnings', () => {
    const mentions = [{ user_id: ID, name: 'Ada Lovelace', converted: true }];
    const warnings = [{ text: '@Ada', reason: 'not_matched', message: 'm' }];
    expect(mentionAnswer({ mentions, mention_warnings: warnings })).toEqual({ mentions, warnings });
  });
});

type Call = { method: string; path: string; body?: unknown };
function setup(reply: Record<string, unknown>) {
  const calls: Call[] = [];
  const answer = (method: string) => async (path: string, init: { body?: unknown } = {}) => {
    calls.push({ method, path, body: init.body });
    if (method === 'GET' && path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Pinewood' }] };
    if (method === 'GET' && path === '/api/v1/workspaces/{ws}/databases') return { data: [{ id: 'db-1', name: 'Tasks' }] };
    if (method === 'POST' || method === 'PATCH') return { data: reply };
    return { data: [] };
  };
  const client = { GET: answer('GET'), POST: answer('POST'), PUT: answer('PUT'), DELETE: answer('DELETE'), PATCH: answer('PATCH') };
  const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }> }>>();
  const descriptions = new Map<string, string>();
  registerTools(
    {
      registerTool: (n: string, c: { description?: string }, h: never) => {
        handlers.set(n, h);
        descriptions.set(n, c.description ?? '');
      },
    } as unknown as McpServer,
    { client, baseUrl: '', token: '' } as never,
    { scope: 'admin', allowRunButton: true },
  );
  return { calls, descriptions, call: async (n: string, a: Record<string, unknown>) => JSON.parse((await handlers.get(n)!(a)).content[0]!.text) };
}

describe('ticket #1481 - the tools', () => {
  it('add_comment sends the mention as a segment and relays what the API says about mentions', async () => {
    const mentions = [{ user_id: ID, name: 'Ada Lovelace', converted: false }];
    const { calls, call } = setup({ id: 'c-1', mentions });
    const out = await call('add_comment', { workspace: 'Pinewood', database: 'Tasks', record: REC, body: `Over to you [@Ada Lovelace](user:${ID})` });
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ body: [{ type: 'text', text: 'Over to you ' }, { type: 'mention', user_id: ID }] });
    expect(out).toEqual({ commented_on: REC, comment_id: 'c-1', mentions });
  });

  it('add_comment on a comment with nothing to say about mentions answers as before, plus the new comment id', async () => {
    const { calls, call } = setup({ id: 'c-2' });
    const out = await call('add_comment', { workspace: 'Pinewood', database: 'Tasks', record: REC, body: 'status: done' });
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ body: [{ type: 'text', text: 'status: done' }] });
    expect(out).toEqual({ commented_on: REC, comment_id: 'c-2' });
  });

  it('a typed @Name the API could not resolve comes back to the caller as `warnings`', async () => {
    const mention_warnings = [{ text: '@John', reason: 'not_matched', message: 'left as plain text' }];
    const { call } = setup({ id: 'c-3', mention_warnings });
    const out = await call('add_comment', { workspace: 'Pinewood', database: 'Tasks', record: REC, body: '@John please look' });
    expect(out.warnings).toEqual(mention_warnings);
    expect(out.mentions).toBeUndefined();
  });

  it('update_comment reads the mention syntax the same way and relays the same fields', async () => {
    const mentions = [{ user_id: ID, name: 'Ada Lovelace', converted: true }];
    const { calls, call } = setup({ id: 'c-1', edited_at: '2026-12-23T00:00:00.000Z', mentions });
    const out = await call('update_comment', { workspace: 'Pinewood', database: 'Tasks', record: REC, comment: 'c-1', body: `fixed, [@Ada Lovelace](user:${ID})` });
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ body: [{ type: 'text', text: 'fixed, ' }, { type: 'mention', user_id: ID }] });
    expect(out).toEqual({ id: 'c-1', text: `fixed, [@Ada Lovelace](user:${ID})`, edited_at: '2026-12-23T00:00:00.000Z', mentions });
  });

  it('both descriptions show the mention format with an example (ticket #1481 acceptance)', () => {
    const { descriptions } = setup({});
    for (const tool of ['add_comment', 'update_comment']) {
      expect(descriptions.get(tool), tool).toContain('[@Ada Lovelace](user:<id>)');
      expect(descriptions.get(tool), tool).toContain('warnings');
    }
    expect(descriptions.get('add_comment')).toContain('list_members');
  });
});
