import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DEFAULT_COMMENTS_LIMIT, DEFAULT_RELATION_LIMIT, INCLUDED_DESCRIPTION_MAX_CHARS, registerTools } from './tools.js';
import type { Ctx } from './client.js';

/**
 * Ticket #1480 - reading is where the time goes: one issue took three calls, and a list returned everything (forty issues were 128,000
 * characters when only titles and states were wanted). This pins, over a fake Pinewood backlog:
 *  - get_record `include` adds the description and the newest comments in the same call, with the exact comment total and `truncated`;
 *  - query_records `fields` returns only what was named (an unknown name is an error that lists the valid ones), and the result is small;
 *  - a relation list longer than the limit is cut BY DEFAULT and says so with the exact total, and `relation_limit` 0 gives the old full list;
 *  - a caller who passes nothing new gets the shape they always got.
 * Access (what a guest may read through these calls) is pinned against the real API in apps/api/test/read-shape-access.test.ts.
 */
const WS = { id: 'ws-1', name: 'Pinewood' };
const DB_ROW = { id: 'db-1', name: 'Issues', apiSlug: 'issues', qualifiedSlug: 'general/issues', spaceSlug: 'general', identifierPrefix: 'ISSUE' };
const STATE_TODO = 'opt-todo';
const STATE_DONE = 'opt-done';
const DETAIL = {
  ...DB_ROW,
  my_access: 'creator',
  views: [],
  fields: [
    { id: 'f-name', apiName: 'name', displayName: 'Name', type: 'title' },
    { id: 'f-state', apiName: 'state', displayName: 'State', type: 'workflow', options: [{ id: STATE_TODO, label: 'Todo' }, { id: STATE_DONE, label: 'Done' }] },
    { id: 'f-notes', apiName: 'notes', displayName: 'Notes', type: 'text' },
    { id: 'f-sprint', apiName: 'sprint', displayName: 'Sprint', type: 'relation', relation: { target_database_id: 'db-2', target_database_name: 'Sprints' } },
  ],
};

const chips = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `lnk-${i}`, title: `Linked issue number ${i} with a title of a realistic length`, number: 1000 + i }));
const record = (n: number, links = 0) => ({
  id: `rec-${n}`,
  number: n,
  identifier: `ISSUE-${n}`,
  title: `Grinder issue ${n}`,
  database_id: 'db-1',
  values: { state: STATE_TODO, notes: 'x'.repeat(200), ...(links ? { sprint: chips(links) } : {}) },
});
const comment = (i: number) => ({
  id: `c-${i}`,
  body: [{ type: 'text', text: `comment ${i}` }],
  author: { id: 'u-1', name: 'Ada Lovelace' },
  source: 'human',
  agent_id: null,
  agent_name: null,
  edited_at: null,
  created_at: `2026-12-${String(30 - i).padStart(2, '0')}T10:00:00Z`,
});

type Call = { method: string; path: string };
interface World {
  records?: Array<ReturnType<typeof record>>;
  comments?: { data: ReturnType<typeof comment>[]; total?: number };
  commentsError?: string;
  document?: { content: unknown; version: number; updated_at: string | null };
}

function build(world: World = {}) {
  const calls: Call[] = [];
  const recs = world.records ?? [record(5201)];
  const GET = async (path: string) => {
    calls.push({ method: 'GET', path });
    if (path === '/api/v1/workspaces') return { data: [WS] };
    if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DB_ROW] };
    if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DETAIL };
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}') return { data: recs[0] };
    if (path === '/api/v1/workspaces/{ws}/records/by-identifier/{identifier}') return { data: recs[0] };
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/comments') {
      if (world.commentsError) return { error: { message: world.commentsError }, response: { status: 403 } };
      return { data: world.comments ?? { data: [] } };
    }
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/document') {
      return { data: { record_id: 'rec-5201', ...(world.document ?? { content: [], version: 0, updated_at: null }) } };
    }
    throw new Error(`unmocked GET ${path}`);
  };
  const POST = async (path: string) => {
    calls.push({ method: 'POST', path });
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/query') return { data: { data: recs, next_cursor: null, has_more: false } };
    throw new Error(`unmocked POST ${path}`);
  };
  const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>();
  const server = { registerTool: (name: string, _c: unknown, h: never) => handlers.set(name, h) } as unknown as McpServer;
  registerTools(server, { client: { GET, POST } as never, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
  const raw = async (name: string, args: unknown) => (await handlers.get(name)!(args)).content[0]!.text;
  const run = async (name: string, args: unknown) => {
    const res = await handlers.get(name)!(args);
    if (res.isError) throw new Error(res.content[0]!.text);
    return JSON.parse(res.content[0]!.text);
  };
  return { run, raw, calls };
}

const GET_5201 = { workspace: 'Pinewood', database: 'Issues', record: 'rec-5201' };

describe('ticket #1480 - get_record with nothing new is the record it always was', () => {
  it('returns the same keys, in the same order, with no new key, and reads neither the description nor the comments', async () => {
    const { run, calls } = build();
    const rec = await run('get_record', GET_5201);
    expect(Object.keys(rec)).toEqual(['id', 'number', 'identifier', 'title', 'database_id', 'values', 'url']);
    expect(rec.values.state).toBe('Todo');
    expect(calls.some((c) => c.path.endsWith('/comments') || c.path.endsWith('/document'))).toBe(false);
  });

  it('a record whose relation lists are within the limit has no relations_truncated and its full list', async () => {
    const { run } = build({ records: [record(5201, DEFAULT_RELATION_LIMIT)] });
    const rec = await run('get_record', GET_5201);
    expect(rec.values.sprint).toHaveLength(DEFAULT_RELATION_LIMIT);
    expect(rec).not.toHaveProperty('relations_truncated');
    expect(rec).not.toHaveProperty('relations_note');
  });
});

describe('ticket #1480 - get_record include', () => {
  it('include description returns it as get_record_description does, in the same call', async () => {
    const { run } = build({ document: { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Steps to reproduce' }] }], version: 3, updated_at: '2026-12-01T00:00:00Z' } });
    const rec = await run('get_record', { ...GET_5201, include: ['description'] });
    expect(rec.description).toMatchObject({ version: 3, updated_at: '2026-12-01T00:00:00Z' });
    expect(rec.description.content).toContain('Steps to reproduce');
    expect(rec).not.toHaveProperty('comments');
    // and it is the same text get_record_description gives
    const direct = await run('get_record_description', { workspace: 'Pinewood', database: 'Issues', record: 'rec-5201' });
    expect(rec.description.content).toBe(direct.content);
  });

  it('a description longer than the cap is cut, and says so with its real length', async () => {
    const long = 'a'.repeat(INCLUDED_DESCRIPTION_MAX_CHARS + 500);
    const { run } = build({ document: { content: [{ type: 'paragraph', content: [{ type: 'text', text: long }] }], version: 1, updated_at: null } });
    const rec = await run('get_record', { ...GET_5201, include: ['description'] });
    expect(rec.description.truncated).toBe(true);
    expect(rec.description.content.length).toBe(INCLUDED_DESCRIPTION_MAX_CHARS);
    expect(rec.description.total_chars).toBeGreaterThan(INCLUDED_DESCRIPTION_MAX_CHARS);
    expect(rec.description.note).toContain('get_record_description');
  });

  it('include comments returns the newest few with the exact total and truncated', async () => {
    const data = Array.from({ length: 8 }, (_, i) => comment(i));
    const { run } = build({ comments: { data, total: 8 } });
    const rec = await run('get_record', { ...GET_5201, include: ['comments'] });
    expect(rec.comments.total).toBe(8);
    expect(rec.comments.returned).toBe(DEFAULT_COMMENTS_LIMIT);
    expect(rec.comments.truncated).toBe(true);
    expect(rec.comments.items.map((c: { id: string }) => c.id)).toEqual(['c-0', 'c-1', 'c-2', 'c-3', 'c-4']); // newest first, as the API sent them
    expect(rec.comments.note).toContain('5 of 8');
    expect(rec).not.toHaveProperty('description');
  });

  it('a comment in the include has exactly the shape list_comments gives it', async () => {
    const data = [comment(0)];
    const { run } = build({ comments: { data, total: 1 } });
    const included = (await run('get_record', { ...GET_5201, include: ['comments'] })).comments.items[0];
    const listed = (await run('list_comments', { workspace: 'Pinewood', database: 'Issues', record: 'rec-5201' })).comments[0];
    expect(included).toEqual(listed);
  });

  it("the total is the API's count, not the page: a thread of 130 read through a page of 100 says 130", async () => {
    const data = Array.from({ length: 100 }, (_, i) => comment(i % 28));
    const { run } = build({ comments: { data, total: 130 } });
    const rec = await run('get_record', { ...GET_5201, include: ['comments'], comments_limit: 50 });
    expect(rec.comments.total).toBe(130);
    expect(rec.comments.returned).toBe(50);
    expect(rec.comments.truncated).toBe(true);
  });

  it('every comment fits: truncated is false and there is no note', async () => {
    const { run } = build({ comments: { data: [comment(0), comment(1)], total: 2 } });
    const rec = await run('get_record', { ...GET_5201, include: ['comments'] });
    expect(rec.comments).toMatchObject({ total: 2, returned: 2, truncated: false });
    expect(rec.comments).not.toHaveProperty('note');
  });

  it('both at once, and the identifier path takes them too', async () => {
    const { run, calls } = build({ comments: { data: [comment(0)], total: 1 }, document: { content: [], version: 0, updated_at: null } });
    const rec = await run('get_record', { workspace: 'Pinewood', identifier: 'ISSUE-5201', include: ['description', 'comments'] });
    expect(rec).toHaveProperty('description');
    expect(rec).toHaveProperty('comments');
    expect(calls.filter((c) => c.path.endsWith('/comments'))).toHaveLength(1);
    expect(calls.filter((c) => c.path.endsWith('/document'))).toHaveLength(1);
  });

  it('comments_limit without include comments is refused rather than ignored', async () => {
    const { run, calls } = build();
    await expect(run('get_record', { ...GET_5201, comments_limit: 3 })).rejects.toThrow(/comments_limit applies to include/);
    expect(calls.some((c) => c.path.endsWith('/records/{rec}'))).toBe(false);
  });

  it('a comments read the caller is refused comes back as `unavailable` beside the record, never as comment text', async () => {
    const { run } = build({ commentsError: 'forbidden' });
    const rec = await run('get_record', { ...GET_5201, include: ['comments'] });
    expect(rec.id).toBe('rec-5201');
    expect(rec.comments.unavailable).toContain('forbidden');
    expect(rec.comments).not.toHaveProperty('items');
  });
});

describe('ticket #1480 - a long relation list is cut by default and says so', () => {
  it('get_record cuts 44 links to the limit, in order, with the exact total and how to get the rest', async () => {
    const { run } = build({ records: [record(5201, 44)] });
    const rec = await run('get_record', GET_5201);
    expect(rec.values.sprint).toHaveLength(DEFAULT_RELATION_LIMIT);
    expect(rec.values.sprint.map((c: { id: string }) => c.id)).toEqual(chips(DEFAULT_RELATION_LIMIT).map((c) => c.id));
    expect(rec.relations_truncated).toEqual([{ field: 'sprint', shown: DEFAULT_RELATION_LIMIT, total: 44 }]);
    expect(rec.relations_note).toContain('relation_limit');
    expect(rec.relations_note).toContain('list_linked_records');
  });

  it('relation_limit raises the cut, and 0 is the old full list with no truncation keys at all', async () => {
    const { run } = build({ records: [record(5201, 44)] });
    const some = await run('get_record', { ...GET_5201, relation_limit: 25 });
    expect(some.values.sprint).toHaveLength(25);
    expect(some.relations_truncated).toEqual([{ field: 'sprint', shown: 25, total: 44 }]);
    const all = await run('get_record', { ...GET_5201, relation_limit: 0 });
    expect(all.values.sprint).toHaveLength(44);
    expect(all).not.toHaveProperty('relations_truncated');
    expect(all).not.toHaveProperty('relations_note');
  });

  it('one link past the limit is cut; exactly at the limit is not', async () => {
    const { run } = build({ records: [record(5201, DEFAULT_RELATION_LIMIT + 1)] });
    const rec = await run('get_record', GET_5201);
    expect(rec.values.sprint).toHaveLength(DEFAULT_RELATION_LIMIT);
    expect(rec.relations_truncated[0].total).toBe(DEFAULT_RELATION_LIMIT + 1);
  });
});

describe('ticket #1480 - query_records fields', () => {
  const many = Array.from({ length: 40 }, (_, i) => record(6000 + i, 15));

  it('returns only the named fields, plus id, number, identifier and title, and no url', async () => {
    const { run } = build({ records: [record(5201, 3)] });
    const res = await run('query_records', { workspace: 'Pinewood', database: 'Issues', fields: ['state'] });
    expect(Object.keys(res.records[0]).sort()).toEqual(['id', 'identifier', 'number', 'title', 'values']);
    expect(res.records[0].values).toEqual({ state: 'Todo' });
    expect(res.records[0].id).toBe('rec-5201');
    expect(res.records[0].number).toBe(5201);
  });

  it('accepts a display name or a field id, and `url` brings the link back', async () => {
    const { run } = build({ records: [record(5201, 3)] });
    const res = await run('query_records', { workspace: 'Pinewood', database: 'Issues', fields: ['State', 'f-notes', 'url', 'title', 'id'] });
    expect(Object.keys(res.records[0].values).sort()).toEqual(['notes', 'state']);
    expect(res.records[0].url).toContain('5201');
  });

  it('an unknown field is an error that names it and lists the valid ones, and no query is run', async () => {
    const { run, calls } = build();
    await expect(run('query_records', { workspace: 'Pinewood', database: 'Issues', fields: ['state', 'stat'] })).rejects.toThrow(
      /Unknown field in fields: "stat"\. Valid fields: name, state, notes, sprint/,
    );
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('without fields every field comes back, as before', async () => {
    const { run } = build({ records: [record(5201, 3)] });
    const res = await run('query_records', { workspace: 'Pinewood', database: 'Issues' });
    expect(Object.keys(res.records[0]).sort()).toEqual(['id', 'identifier', 'number', 'title', 'url', 'values']);
    expect(Object.keys(res.records[0].values).sort()).toEqual(['notes', 'sprint', 'state']);
    expect(res).not.toHaveProperty('relations_note');
  });

  it('forty heavily-linked issues: titles and states only is a small result, a fraction of the full one', async () => {
    const { raw } = build({ records: many });
    const full = await raw('query_records', { workspace: 'Pinewood', database: 'Issues', limit: 50, relation_limit: 0 });
    const lean = await raw('query_records', { workspace: 'Pinewood', database: 'Issues', limit: 50, fields: ['state'] });
    const dflt = await raw('query_records', { workspace: 'Pinewood', database: 'Issues', limit: 50 });
    expect(JSON.parse(full).records).toHaveLength(40);
    expect(JSON.parse(lean).records).toHaveLength(40);
    expect(lean.length).toBeLessThan(full.length / 10);
    expect(lean.length).toBeLessThan(15_000);
    // the default (relations cut, every field) is smaller than the old full result too
    expect(dflt.length).toBeLessThan(full.length);
  });

  it('a list cut by default says so once at the top and per record, and relation_limit 0 restores the old list', async () => {
    const { run } = build({ records: [record(5201, 44), record(5202, 2)] });
    const res = await run('query_records', { workspace: 'Pinewood', database: 'Issues' });
    expect(res.records[0].values.sprint).toHaveLength(DEFAULT_RELATION_LIMIT);
    expect(res.records[0].relations_truncated).toEqual([{ field: 'sprint', shown: DEFAULT_RELATION_LIMIT, total: 44 }]);
    expect(res.records[1]).not.toHaveProperty('relations_truncated');
    expect(res.relations_note).toContain('relation_limit');
    const all = await run('query_records', { workspace: 'Pinewood', database: 'Issues', relation_limit: 0 });
    expect(all.records[0].values.sprint).toHaveLength(44);
    expect(all).not.toHaveProperty('relations_note');
  });

  it('a field list that leaves the relation out drops its links entirely', async () => {
    const { raw } = build({ records: [record(5201, 44)] });
    const out = await raw('query_records', { workspace: 'Pinewood', database: 'Issues', fields: ['state'] });
    expect(out).not.toContain('lnk-');
    expect(out).not.toContain('relations_truncated');
  });
});

describe('ticket #1480 - list_comments keeps its shape unless the API cut the thread', () => {
  it('a whole thread has exactly record + comments', async () => {
    const { run } = build({ comments: { data: [comment(0), comment(1)], total: 2 } });
    const res = await run('list_comments', { workspace: 'Pinewood', database: 'Issues', record: 'rec-5201' });
    expect(Object.keys(res)).toEqual(['record', 'comments']);
  });

  it('a thread the API cut at its page says the total and that it is cut', async () => {
    const { run } = build({ comments: { data: [comment(0), comment(1)], total: 130 } });
    const res = await run('list_comments', { workspace: 'Pinewood', database: 'Issues', record: 'rec-5201' });
    expect(res.total).toBe(130);
    expect(res.truncated).toBe(true);
    expect(res.note).toContain('2 of 130');
  });
});
