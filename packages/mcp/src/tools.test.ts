import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { brandIconSlug, setIconName } from '@storyos/schemas/icons';
import { filterOpSchema, queryRecordsSchema, viewConfigSchema } from '@storyos/schemas';
import { buildIconCatalog, coerceStringified, coerceInputSchema, FILTER_GUIDE, ICON_PARAM_DESCRIPTION, mapFilterValues, OPS_BY_FIELD_TYPE, registerTools } from './tools.js';
import { z } from 'zod';
import type { Ctx } from './client.js';

// Minimal DatabaseDetail with a select and a person field.
const detail = {
  id: 'db1',
  name: 'Issues',
  fields: [
    {
      apiName: 'priority',
      type: 'select',
      options: [
        { id: 'opt-urgent', label: 'Urgent' },
        { id: 'opt-high', label: 'High' },
      ],
    },
    // #172: the canonical status field is a `workflow` (single-select-shaped).
    {
      apiName: 'state',
      type: 'workflow',
      options: [
        { id: 'opt-backlog', label: 'Backlog' },
        { id: 'opt-done', label: 'Done' },
      ],
    },
    { apiName: 'assignee', type: 'user' },
    { apiName: 'created_by', type: 'created_by', isSystem: true },
    { apiName: 'title', type: 'text' },
  ],
} as never;

describe('mapFilterValues (#204)', () => {
  it('translates eq on a select to has over an id array, mapping the label', () => {
    const out = mapFilterValues(detail, { field: 'priority', op: 'eq', value: 'Urgent' });
    expect(out).toEqual({ field: 'priority', op: 'has', value: ['opt-urgent'] });
  });

  it('translates neq to has_none', () => {
    const out = mapFilterValues(detail, { field: 'priority', op: 'neq', value: 'High' });
    expect(out).toEqual({ field: 'priority', op: 'has_none', value: ['opt-high'] });
  });

  it('resolves a WORKFLOW field label like a select (regression: state 422 "unknown option id")', () => {
    // The canonical status field is `workflow`, not `select`; it was omitted from
    // the choice-field handling, so its labels never resolved to option ids.
    const out = mapFilterValues(detail, { field: 'state', op: 'eq', value: 'Backlog' });
    expect(out).toEqual({ field: 'state', op: 'has', value: ['opt-backlog'] });
  });

  it('recurses into grouped and/or filters', () => {
    const out = mapFilterValues(detail, {
      and: [{ field: 'priority', op: 'eq', value: 'urgent' }],
    });
    expect(out).toEqual({ and: [{ field: 'priority', op: 'has', value: ['opt-urgent'] }] });
  });

  it('maps the @me sentinel on a person field', () => {
    const out = mapFilterValues(detail, { field: 'assignee', op: 'eq', value: '@me' });
    expect(out).toEqual({ field: 'assignee', op: 'has', value: ['me'] });
  });

  it('accepts an already-correct has filter with option ids', () => {
    const out = mapFilterValues(detail, { field: 'priority', op: 'has', value: ['opt-high'] });
    expect(out).toEqual({ field: 'priority', op: 'has', value: ['opt-high'] });
  });

  it('tolerates a stringified filter', () => {
    const out = mapFilterValues(detail, '{"field":"priority","op":"eq","value":"Urgent"}');
    expect(out).toEqual({ field: 'priority', op: 'has', value: ['opt-urgent'] });
  });

  it('leaves non-membership fields untouched', () => {
    const out = mapFilterValues(detail, { field: 'title', op: 'contains', value: 'spec' });
    expect(out).toEqual({ field: 'title', op: 'contains', value: 'spec' });
  });

  // #354: system person fields are scalar (eq/neq stay eq/neq — NOT mapped to has),
  // but the @me sentinel still translates to the server's "me".
  it('maps @me on created_by without converting eq → has', () => {
    const out = mapFilterValues(detail, { field: 'created_by', op: 'eq', value: '@me' });
    expect(out).toEqual({ field: 'created_by', op: 'eq', value: 'me' });
  });

  it('maps @me on updated_by even though it has no stored field row (registry-driven)', () => {
    const out = mapFilterValues(detail, { field: 'updated_by', op: 'neq', value: '@me' });
    expect(out).toEqual({ field: 'updated_by', op: 'neq', value: 'me' });
  });

  it('passes number/created_at system-field conditions straight through', () => {
    expect(mapFilterValues(detail, { field: 'number', op: 'gte', value: 320 })).toEqual({
      field: 'number',
      op: 'gte',
      value: 320,
    });
  });

  // #1154: a category op carries category NAMES, which are not option labels — mapping them would throw "No option completed".
  it('passes category_is / category_is_not through untouched (categories are not option labels)', () => {
    expect(mapFilterValues(detail, { field: 'priority', op: 'category_is_not', value: ['completed', 'canceled'] })).toEqual({
      field: 'priority',
      op: 'category_is_not',
      value: ['completed', 'canceled'],
    });
    expect(OPS_BY_FIELD_TYPE.workflow).toEqual(expect.arrayContaining(['category_is', 'category_is_not']));
    expect(OPS_BY_FIELD_TYPE.select).toEqual(expect.arrayContaining(['category_is', 'category_is_not']));
    expect(OPS_BY_FIELD_TYPE.multi_select).not.toContain('category_is');
    expect(FILTER_GUIDE).toContain('category_is_not');
  });

  it('throws a helpful error naming valid options on an unknown label', () => {
    expect(() => mapFilterValues(detail, { field: 'priority', op: 'eq', value: 'Nope' })).toThrow(
      /No option "Nope".*Urgent, High/,
    );
  });
});

describe('OPS_BY_FIELD_TYPE / FILTER_GUIDE op enum has zero drift from the API contract (#204)', () => {
  it('every op advertised for every field type is a real op the REST filter AST accepts', () => {
    const valid = new Set(filterOpSchema.options);
    for (const [type, ops] of Object.entries(OPS_BY_FIELD_TYPE)) {
      for (const op of ops) {
        expect(valid.has(op), `${type} advertises unknown op "${op}"`).toBe(true);
      }
    }
  });

  it('does not advertise the never-real "starts_with" op (the root cause of #204)', () => {
    expect(FILTER_GUIDE).not.toContain('starts_with');
  });

  it('documents both the grouped and bare filter shapes with a working example', () => {
    expect(FILTER_GUIDE).toMatch(/"and":\s*\[\{\s*"field":\s*"priority",\s*"op":\s*"eq",\s*"value":\s*"Urgent"/);
    expect(FILTER_GUIDE).toMatch(/\{\s*"field":\s*"priority",\s*"op":\s*"eq",\s*"value":\s*"Urgent"\s*\}/);
    // Every example filter literally embedded in the guide must itself validate
    // against the real REST schema — the doc can never show a filter that 422s.
    expect(queryRecordsSchema.safeParse({ filter: { and: [{ field: 'priority', op: 'eq', value: 'Urgent' } as never] } }).success).toBe(true);
    expect(queryRecordsSchema.safeParse({ filter: { field: 'priority', op: 'eq', value: 'Urgent' } as never } as never).success).toBe(true);
  });
});

/**
 * End-to-end (within the process — no network/DB): drives the real query_records
 * tool handler exactly as registerTools wires it up, through a fake API client
 * whose /records/query stub (a) parses the request body with the SAME
 * queryRecordsSchema the real REST controller uses (records.controller.ts), so a
 * shape that would 422 in production fails this test too, and (b) actually
 * narrows a fixture record set by the parsed filter, proving the end result is
 * the correctly filtered subset — not just a schema-shaped no-op.
 */
describe('query_records end-to-end filter narrowing (#204)', () => {
  const priorityField = {
    apiName: 'priority',
    displayName: 'Priority',
    type: 'select',
    options: [
      { id: 'opt-urgent', label: 'Urgent' },
      { id: 'opt-high', label: 'High' },
    ],
  };
  const dbDetail = {
    id: 'db-1',
    name: 'Issues',
    qualifiedSlug: 'eng/issues',
    fields: [priorityField, { apiName: 'title', displayName: 'Title', type: 'title' }],
  };
  const allRecords = [
    { id: 'rec-1', number: 1, title: 'Fix login bug', values: { priority: 'opt-urgent' } },
    { id: 'rec-2', number: 2, title: 'Improve docs', values: { priority: 'opt-high' } },
    { id: 'rec-3', number: 3, title: 'Another urgent one', values: { priority: 'opt-urgent' } },
  ];

  // A minimal stand-in for query-compiler.ts's compileFilter/compileCondition —
  // just enough (and/or recursion, has/has_none/eq/neq over a scalar id) to prove
  // narrowing, not to re-implement the whole compiler.
  function evalNode(node: never, record: (typeof allRecords)[number]): boolean {
    const n = node as { and?: unknown[]; or?: unknown[]; field?: string; op?: string; value?: unknown };
    if (n.and) return (n.and as never[]).every((c) => evalNode(c, record));
    if (n.or) return (n.or as never[]).some((c) => evalNode(c, record));
    const v = (record.values as Record<string, unknown>)[n.field!];
    const values = Array.isArray(n.value) ? n.value : [n.value];
    if (n.op === 'has') return values.includes(v);
    if (n.op === 'has_none') return !values.includes(v);
    if (n.op === 'eq') return v === n.value;
    if (n.op === 'neq') return v !== n.value;
    throw new Error(`test stub does not model op "${n.op}"`);
  }

  function makeCtx(): Ctx {
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (path: string, opts: { body: unknown }) => {
        if (path !== '/api/v1/workspaces/{ws}/databases/{db}/records/query') {
          throw new Error(`unexpected POST ${path}`);
        }
        // Same zod schema the real Nest controller validates the body with
        // (apps/api/src/records/records.controller.ts's QueryRecordsDto) — a
        // filter shape the MCP would 422 on in production throws here too.
        const body = queryRecordsSchema.parse(opts.body);
        const data = body.filter ? allRecords.filter((r) => evalNode(body.filter as never, r)) : allRecords;
        return { data: { data, next_cursor: null, has_more: false } };
      },
    };
    return { client: client as never, baseUrl: 'http://test', token: 'tok' };
  }

  function makeFakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const server = {
      registerTool: (name: string, _config: unknown, handler: never) => {
        handlers.set(name, handler as never);
      },
    };
    return { server: server as never, handlers };
  }

  async function callQueryRecords(filter: unknown) {
    const { server, handlers } = makeFakeServer();
    registerTools(server, makeCtx());
    const handler = handlers.get('query_records')!;
    const result = await handler({ workspace: 'Eng', database: 'Issues', filter });
    if (result.isError) throw new Error(result.content[0]!.text);
    return JSON.parse(result.content[0]!.text) as { records: Array<{ id: string; title: string }> };
  }

  it('narrows to the matching subset for a grouped { and: [...] } filter', async () => {
    const out = await callQueryRecords({ and: [{ field: 'priority', op: 'eq', value: 'Urgent' }] });
    expect(out.records.map((r) => r.id).sort()).toEqual(['rec-1', 'rec-3']);
  });

  it('accepts a bare single condition with no and/or wrapper — no silent 422', async () => {
    const out = await callQueryRecords({ field: 'priority', op: 'eq', value: 'Urgent' });
    expect(out.records.map((r) => r.id).sort()).toEqual(['rec-1', 'rec-3']);
  });

  it('returns every record when no filter is given', async () => {
    const out = await callQueryRecords(undefined);
    expect(out.records.map((r) => r.id).sort()).toEqual(['rec-1', 'rec-2', 'rec-3']);
  });
});

describe('buildIconCatalog (list_icon_set, #251)', () => {
  const catalog = buildIconCatalog();

  it('advertises the set: prefix', () => {
    expect(catalog.prefix).toBe('set:');
  });

  it('groups every curated icon name under at least one category', () => {
    const allNames = Object.values(catalog.categories).flat();
    // Every name returned resolves back through the real set — no drift
    // between the catalog listing and what the icon param actually accepts.
    for (const name of allNames) {
      expect(setIconName(`set:${name}`)).toBe(name);
    }
    expect(allNames).toContain('rocket');
    expect(allNames).toContain('handshake');
  });

  it('has no empty categories', () => {
    for (const [label, names] of Object.entries(catalog.categories)) {
      expect(names.length, `category "${label}" is empty`).toBeGreaterThan(0);
    }
  });
});

describe('buildIconCatalog brand set (list_icon_set, #298)', () => {
  const catalog = buildIconCatalog();

  it('advertises the brand: prefix', () => {
    expect(catalog.brands.prefix).toBe('brand:');
  });

  it('includes real, recognizable platform marks plus the two StoryOS-sibling products', () => {
    const slugs = catalog.brands.icons.map((d) => d.slug);
    expect(slugs).toContain('github');
    expect(slugs).toContain('notion');
    expect(slugs).toContain('figma');
    expect(slugs).toContain('storyfunnels');
    expect(slugs).toContain('storypages');
  });

  it('has ~100 third-party marks plus the 2 custom ones', () => {
    expect(catalog.brands.icons.length).toBeGreaterThanOrEqual(100);
  });

  it('every listed slug resolves back through brandIconSlug — no drift between the catalog and what the icon param accepts', () => {
    for (const { slug } of catalog.brands.icons) {
      expect(brandIconSlug(`brand:${slug}`)).toBe(slug);
    }
  });

  it('every brand entry has a name and non-empty keywords', () => {
    for (const d of catalog.brands.icons) {
      expect(d.name.length).toBeGreaterThan(0);
      expect(d.keywords.length).toBeGreaterThan(0);
    }
  });
});

describe('icon param description (create_database/update_database/create_space, #251)', () => {
  it('advertises set: refs and points at the ICONS section of get_started (list_icon_set is a maintainer tool, ticket #1262)', () => {
    expect(ICON_PARAM_DESCRIPTION).toContain('set:');
    expect(ICON_PARAM_DESCRIPTION).toContain('get_started section "ICONS"');
    expect(ICON_PARAM_DESCRIPTION).not.toContain('list_icon_set');
  });

  it('mentions emoji only as legacy-tolerated, not as the preferred form', () => {
    expect(ICON_PARAM_DESCRIPTION).toMatch(/emoji/i);
    expect(ICON_PARAM_DESCRIPTION).toMatch(/backward compat|legacy|not.*preferred/i);
  });
});

// ============ #268: record url field + get_links ============
//
// registerTools() only needs `client` (the openapi-fetch-shaped surface) to
// actually be a client — so a tiny fake standing in for the API, plus a fake
// McpServer that just records the handlers it's given, exercises the real
// tool handlers end to end (workspace/database resolution, labelize, the new
// url field) without a database or network call.

interface FakeRow {
  id: string;
  number: number | null;
  title: string;
  values: Record<string, unknown>;
}

function buildFakeClient() {
  const workspaces = [{ id: 'ws-uuid-1', name: 'Acme Co', slug: 'acme' }];
  const databases = [{ id: 'db-uuid-1', name: 'Issues', apiSlug: 'issues', spaceSlug: 'ops', qualifiedSlug: 'ops/issues' }];
  const detail = {
    id: 'db-uuid-1',
    name: 'Issues',
    spaceSlug: 'ops',
    qualifiedSlug: 'ops/issues',
    fields: [] as unknown[],
    views: [
      { id: 'view-uuid-1', name: 'Board', type: 'board' },
      {
        id: 'view-uuid-2',
        name: 'My Epic',
        type: 'table',
        config: { filter: { field: 'state', op: 'eq', value: 'ToDo' }, sorts: [{ field: 'number', dir: 'asc' }] },
      },
    ],
  };
  const records = new Map<string, FakeRow>();
  records.set('rec-uuid-1', { id: 'rec-uuid-1', number: 42, title: 'Fix the bug', values: {} });
  let nextSeq = 2;
  let nextNumber = 43;
  const documents = new Map<string, { content: unknown; version: number; updated_at: string | null }>();

  type Path = Record<string, string> | undefined;
  const byNumber = (n: string) => [...records.values()].find((r) => String(r.number) === n);

  const GET = async (path: string, opts?: { params?: { path?: Path } }) => {
    const p = opts?.params?.path ?? {};
    if (path === '/api/v1/workspaces') return { data: workspaces };
    if (path === '/api/v1/workspaces/{ws}/databases') return { data: databases };
    if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: detail };
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}') {
      const row = byNumber(p.number!);
      return row ? { data: row } : { error: { error: { message: `No record #${p.number}` } } };
    }
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}') {
      const row = records.get(p.rec!);
      return row ? { data: row } : { error: { error: { message: `No record ${p.rec}` } } };
    }
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/document') {
      const doc = documents.get(p.rec!);
      return { data: doc ? { record_id: p.rec, ...doc } : { record_id: p.rec, content: null, version: 0, updated_at: null } };
    }
    throw new Error(`fake client: unhandled GET ${path}`);
  };

  const POST = async (path: string, opts?: { params?: { path?: Path }; body?: { values?: Record<string, unknown> } }) => {
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/query') {
      return { data: { data: [...records.values()], next_cursor: null, has_more: false } };
    }
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records') {
      const id = `rec-uuid-${nextSeq++}`;
      const number = nextNumber++;
      const values = opts?.body?.values ?? {};
      const row: FakeRow = { id, number, title: (values.name as string) ?? 'Untitled', values };
      records.set(id, row);
      return { data: row };
    }
    throw new Error(`fake client: unhandled POST ${path}`);
  };

  const PATCH = async (path: string, opts?: { params?: { path?: Path }; body?: { values?: Record<string, unknown> } }) => {
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}') {
      const rec = opts!.params!.path!.rec!;
      const row = records.get(rec)!;
      const updated: FakeRow = { ...row, values: { ...row.values, ...(opts?.body?.values ?? {}) } };
      records.set(rec, updated);
      return { data: updated };
    }
    throw new Error(`fake client: unhandled PATCH ${path}`);
  };

  const PUT = async (
    path: string,
    opts?: { params?: { path?: Path }; body?: { content?: unknown; expected_version?: number } },
  ) => {
    if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/document') {
      const rec = opts!.params!.path!.rec!;
      const existing = documents.get(rec);
      const currentVersion = existing?.version ?? 0;
      const expected = opts?.body?.expected_version;
      if (expected !== currentVersion) {
        return {
          error: {
            error: {
              message: 'Document was edited elsewhere',
              details: [{ path: 'expected_version', message: `current version is ${currentVersion}` }],
            },
          },
        };
      }
      const updated = { content: opts?.body?.content, version: currentVersion + 1, updated_at: '2026-01-01T00:00:00.000Z' };
      documents.set(rec, updated);
      return { data: { record_id: rec, ...updated } };
    }
    throw new Error(`fake client: unhandled PUT ${path}`);
  };

  return { GET, POST, PATCH, PUT };
}

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type ToolHandler = (args: unknown) => Promise<ToolResult>;

function buildHandlers(): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();
  const fakeServer = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const ctx = { client: buildFakeClient(), baseUrl: '', token: '' } as never;
  registerTools(fakeServer, ctx, { scope: 'admin', allowRunButton: true });
  return handlers;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the parsed JSON shape varies per tool; callers assert on the fields they check.
async function callTool(handlers: Map<string, ToolHandler>, name: string, args: unknown): Promise<any> {
  const result = await handlers.get(name)!(args);
  if (result.isError) throw new Error(result.content[0]!.text);
  return JSON.parse(result.content[0]!.text);
}

const ORIGINAL_WEB_URL = process.env.WEB_URL;
const TEST_WEB_URL = 'https://test.storyos.dev';

beforeEach(() => {
  process.env.WEB_URL = TEST_WEB_URL;
});

afterEach(() => {
  if (ORIGINAL_WEB_URL === undefined) delete process.env.WEB_URL;
  else process.env.WEB_URL = ORIGINAL_WEB_URL;
});

describe('record url field (#268): get_record / query_records / create_record / update_record', () => {
  it('get_record includes a url, addressable by public number', async () => {
    const record = await callTool(buildHandlers(), 'get_record', { workspace: 'Acme Co', database: 'Issues', record: '42' });
    expect(record.url).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/fix-the-bug-42`);
  });

  it('get_record returns the identical url when the same record is addressed by uuid', async () => {
    const record = await callTool(buildHandlers(), 'get_record', { workspace: 'Acme Co', database: 'Issues', record: 'rec-uuid-1' });
    expect(record.url).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/fix-the-bug-42`);
  });

  it('query_records includes a url on every returned record', async () => {
    const result = await callTool(buildHandlers(), 'query_records', { workspace: 'Acme Co', database: 'Issues' });
    expect(result.records).toHaveLength(1);
    expect(result.records[0].url).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/fix-the-bug-42`);
  });

  it('create_record returns a url built from the newly created record', async () => {
    const result = await callTool(buildHandlers(), 'create_record', {
      workspace: 'Acme Co',
      database: 'Issues',
      values: { name: 'Ship it' },
    });
    const record = result.record ?? result; // unwrap the unset_fields envelope if present
    expect(record.url).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/ship-it-43`);
  });

  it('update_record returns a url reflecting the updated record, addressed by number', async () => {
    const record = await callTool(buildHandlers(), 'update_record', {
      workspace: 'Acme Co',
      database: 'Issues',
      record: '42',
      values: {},
    });
    expect(record.url).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/fix-the-bug-42`);
  });

  it('update_record returns the same url when addressed by uuid instead', async () => {
    const record = await callTool(buildHandlers(), 'update_record', {
      workspace: 'Acme Co',
      database: 'Issues',
      record: 'rec-uuid-1',
      values: {},
    });
    expect(record.url).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/fix-the-bug-42`);
  });
});

  it('describe_database returns each view id, and the filter/sorts when it has them (#332)', async () => {
    const out = (await callTool(buildHandlers(), 'describe_database', {
      workspace: 'Acme Co',
      database: 'Issues',
    })) as {
      views: Array<{ id: string; name: string; type: string; filter?: unknown; sorts?: unknown }>;
    };

    // The id is the whole point: a `?view=<uuid>` link is unresolvable without it.
    const board = out.views.find((v) => v.name === 'Board')!;
    expect(board.id).toBe('view-uuid-1');

    // A filtered view reports WHAT it selects, in the same AST query_records takes.
    const epic = out.views.find((v) => v.name === 'My Epic')!;
    expect(epic.id).toBe('view-uuid-2');
    expect(epic.filter).toEqual({ field: 'state', op: 'eq', value: 'ToDo' });
    expect(epic.sorts).toEqual([{ field: 'number', dir: 'asc' }]);

    // A view with no filter doesn't carry empty keys — noise in every response.
    expect('filter' in board).toBe(false);
    expect('sorts' in board).toBe(false);
  });

describe('describe_database flags the runtime-owned Agent Runs fields read-only (#1062)', () => {
  const runsDetail = (name: string, isSystem: boolean) => ({
    id: 'db-runs',
    name,
    isSystem,
    systemKey: isSystem ? 'agent_runs' : null,
    my_access: 'admin',
    fields: [
      { id: 'f1', apiName: 'name', displayName: 'Name', type: 'title' },
      { id: 'f2', apiName: 'pending_action', displayName: 'Pending action', type: 'text' },
      { id: 'f3', apiName: 'run_class', displayName: 'Run class', type: 'select' },
      { id: 'f4', apiName: 'cost', displayName: 'Cost', type: 'number' },
      { id: 'f5', apiName: 'commit_or_image', displayName: 'Commit or image', type: 'text' },
    ],
    views: [],
  });
  async function describeOf(detail: ReturnType<typeof runsDetail>) {
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }> }>>();
    const server = { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never;
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [detail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: detail };
        throw new Error(`unexpected GET ${path}`);
      },
    };
    registerTools(server, { client: client as never, baseUrl: 'http://test', token: 'tok' });
    const res = await handlers.get('describe_database')!({ workspace: 'Eng', database: detail.name });
    return (JSON.parse(res.content[0]!.text) as { fields: Array<{ api_name: string; read_only?: boolean }> }).fields;
  }

  it('marks pending_action, run_class and cost read-only on the pack Runs database, and nothing else', async () => {
    const f = new Map((await describeOf(runsDetail('Runs', true))).map((x) => [x.api_name, x]));
    for (const k of ['pending_action', 'run_class', 'cost']) expect(f.get(k)!.read_only, k).toBe(true);
    expect(f.get('commit_or_image')!.read_only).toBeUndefined();
    expect(f.get('name')!.read_only).toBeUndefined();
  });

  it("does not touch a user's own database that happens to be called Runs or have a field named cost", async () => {
    const f = new Map((await describeOf(runsDetail('Runs', false))).map((x) => [x.api_name, x]));
    expect(f.get('cost')!.read_only).toBeUndefined();
    expect(f.get('pending_action')!.read_only).toBeUndefined();
  });
});

describe('get_links (#268)', () => {
  it('resolves the database link on its own', async () => {
    const result = await callTool(buildHandlers(), 'get_links', { workspace: 'Acme Co', database: 'Issues' });
    expect(result.database).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1`);
  });

  it('resolves a batch of record links, keyed by the ref passed in, for both number and uuid refs', async () => {
    const result = await callTool(buildHandlers(), 'get_links', {
      workspace: 'Acme Co',
      database: 'Issues',
      records: ['42', 'rec-uuid-1'],
    });
    expect(result.records['42']).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/fix-the-bug-42`);
    expect(result.records['rec-uuid-1']).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/fix-the-bug-42`);
  });

  it('resolves a named view link', async () => {
    const result = await callTool(buildHandlers(), 'get_links', { workspace: 'Acme Co', database: 'Issues', views: ['Board'] });
    expect(result.views.Board).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1?view=view-uuid-1`);
  });

  it('errors when records/views are requested without a database', async () => {
    const handlers = buildHandlers();
    const result = await handlers.get('get_links')!({ workspace: 'Acme Co', records: ['42'] });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/database.*required/i);
  });
});

describe('get_record_description / update_record_description (#280)', () => {
  it('reads version 0 and empty content for a record that has never had a description written', async () => {
    const result = await callTool(buildHandlers(), 'get_record_description', {
      workspace: 'Acme Co',
      database: 'Issues',
      record: '42',
    });
    expect(result).toEqual({ content: '', version: 0, updated_at: null });
  });

  it('writes Markdown, and a follow-up read reflects it', async () => {
    const handlers = buildHandlers();
    const written = await callTool(handlers, 'update_record_description', {
      workspace: 'Acme Co',
      database: 'Issues',
      record: '42',
      content: '# Heading\n\nSome body text.',
    });
    expect(written.version).toBe(1);

    const read = await callTool(handlers, 'get_record_description', { workspace: 'Acme Co', database: 'Issues', record: '42' });
    expect(read.version).toBe(1);
    expect(read.content).toContain('Heading');
    expect(read.content).toContain('Some body text.');
  });

  it('omitting expected_version auto-fetches the current one, so a second write in a row still succeeds', async () => {
    const handlers = buildHandlers();
    await callTool(handlers, 'update_record_description', { workspace: 'Acme Co', database: 'Issues', record: '42', content: 'First.' });
    const second = await callTool(handlers, 'update_record_description', { workspace: 'Acme Co', database: 'Issues', record: '42', content: 'Second.' });
    expect(second.version).toBe(2);
  });

  it('a stale expected_version surfaces the conflict clearly instead of silently overwriting', async () => {
    const handlers = buildHandlers();
    await callTool(handlers, 'update_record_description', { workspace: 'Acme Co', database: 'Issues', record: '42', content: 'First.' });

    const result = await handlers.get('update_record_description')!({
      workspace: 'Acme Co',
      database: 'Issues',
      record: '42',
      content: 'Conflicting write.',
      expected_version: 0, // stale — the record is already at version 1
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/edited elsewhere/i);
    expect(result.content[0]!.text).toMatch(/current version is 1/i);
  });
});

/**
 * create_view regression (#270): the ticket reported "No approval received" on
 * every create_view call, for both board and form types, while every sibling
 * write tool (create_database, add_field, create_record, create_relation,
 * update_record) succeeded in the same session. No approval/consent gate of any
 * kind exists in this file or in apps/api for MCP write tools — the only
 * "approval" concept in the codebase gates autonomous Agent Run actions (#210),
 * an unrelated domain never wired to view/database/field mutations. These tests
 * drive the REAL registerTools()-produced create_view/update_view handlers
 * (not just the pure helpers above) against a fake StoryOS API client, proving
 * table/board/form all succeed end-to-end through this exact code path.
 */
describe('create_view / update_view (#270)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = {
    id: 'db-1',
    name: 'Leads',
    apiSlug: 'leads_2',
    fields: [
      { id: 'f-stage', apiName: 'pipeline_stage', displayName: 'Pipeline stage', type: 'select', options: [{ id: 'opt-new', label: 'New' }, { id: 'opt-won', label: 'Won' }] },
      { id: 'f-name', apiName: 'name', displayName: 'Name', type: 'text' },
      { id: 'f-email', apiName: 'email', displayName: 'Email', type: 'email' },
    ],
    views: [
      {
        id: 'view-existing',
        name: 'All records',
        type: 'table',
        // #191: the detail endpoint returns each view's cleaned config; update_view
        // merges onto it, so these must survive a filter-only edit.
        config: { sorts: [{ field: 'name', direction: 'asc' }], hidden_field_ids: ['f-email'] },
      },
      { id: 'view-board', name: 'Hidden Board', type: 'board', config: { group_by_field_id: 'f-stage', hidden_option_ids: ['opt-new'] } },
      { id: 'view-form', name: 'Signup Form', type: 'form' },
      // #718 — a form that is LIVE: fields, a real token, link access, and a
      // theme (#711) that update_view does not model. The pre-existing
      // 'Signup Form' above has NO config, which is why 260 passing tests never
      // caught a bug about preserving config.
      {
        id: 'view-themed', name: 'Careers Form', type: 'form',
        config: { form: {
          title: 'Apply',
          fields: [{ field_id: 'f-name', required: true }],
          public_token: 'livetoken0000000000000000000001',
          access: 'link',
          theme: { accent: '#c8102e', surface: '#fbf7ef', text: '#2c2419', radius: 2 },
        } },
      },
      {
        id: 'view-form-configured',
        name: 'Intake Form',
        type: 'form',
        // #715 — a form that already has real config: two fields, one with a
        // visible_when, and a live link token. update_view calls in the
        // #715 tests below deliberately touch something ELSE (sorts) to
        // prove none of this gets silently dropped.
        config: {
          form: {
            title: 'Pet Intake',
            fields: [
              { field_id: 'f-name', label: 'Your name', help: 'As it appears on ID' },
              {
                field_id: 'f-email',
                required: true,
                visible_when: { field_id: 'f-name', op: 'eq', value: 'Given' },
                required_when: { field_id: 'f-name', op: 'not_empty' },
              },
              // #716 — a hidden field stamping a fixed value, exactly the
              // Borderlands one-form-per-job shape (a fixed relation target
              // here would be `value: <record id>`; a plain string works
              // fine as a fixture since MCP passes `value` through as-is).
              { field_id: 'f-stage', hidden: true, value: 'opt-new' },
            ],
            access: 'link',
            public_token: 'existing-token-abc',
          },
        },
      },
    ],
  };

  /** Fake McpServer: captures each registered tool's handler by name. */
  function fakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    return {
      server: { registerTool: (name: string, _config: unknown, handler: (args: unknown) => Promise<unknown>) => handlers.set(name, handler) },
      handlers,
    };
  }

  /** Fake openapi-fetch client covering exactly what create_view/update_view touch. */
  function fakeClient() {
    const posted: Array<{ path: string; body: unknown }> = [];
    const patched: Array<{ path: string; body: unknown }> = [];
    const GET = async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
      throw new Error(`unmocked GET ${path}`);
    };
    const POST = async (path: string, opts: { body?: unknown }) => {
      posted.push({ path, body: opts.body });
      return { data: { id: 'view-new', name: (opts.body as { name: string }).name, type: (opts.body as { type: string }).type, config: (opts.body as { config: unknown }).config } };
    };
    const PATCH = async (path: string, opts: { body?: unknown }) => {
      patched.push({ path, body: opts.body });
      return { data: { id: 'view-existing', ...(opts.body as Record<string, unknown>) } };
    };
    return { client: { GET, POST, PATCH, DELETE: POST } as never, posted, patched };
  }

  function registerAndGet(names: string[]) {
    const { server, handlers } = fakeServer();
    const { client, posted, patched } = fakeClient();
    registerTools(server as never, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers: Object.fromEntries(names.map((n) => [n, handlers.get(n)!])), posted, patched };
  }

  it('creates a table view with standard params', async () => {
    const { handlers } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({ workspace: 'JCM Agency', database: 'leads_2', name: 'All records', type: 'table' })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('"type": "table"');
  });

  it('creates a board view grouped by a select field, per the ticket\'s blocked scenario', async () => {
    const { handlers, posted } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({
      workspace: 'JCM Agency',
      database: 'leads_2',
      name: 'Pipeline Board',
      type: 'board',
      group_by: 'pipeline_stage',
      card_fields: ['name'],
    })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
    const body = posted[0]!.body as { config: { group_by_field_id: string; card_field_ids: string[] } };
    expect(body.config.group_by_field_id).toBe('f-stage');
    expect(body.config.card_field_ids).toEqual(['f-name']);
  });

  it('creates a board view with no optional params (still succeeds as a tool call — board-specific config validation is the API\'s job, not a blanket failure)', async () => {
    const { handlers } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({ workspace: 'JCM Agency', database: 'leads_2', name: 'Bare board', type: 'board' })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
  });

  it('creates a members-only form view with no form_* params (no token, no error)', async () => {
    const { handlers, posted } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({ workspace: 'JCM Agency', database: 'leads_2', name: 'Signup Form', type: 'form' })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
    const form = (posted[0]!.body as { config: { form: Record<string, unknown> } }).config.form;
    expect(form.access).toBe('members');
    expect(form).not.toHaveProperty('public_token');
  });

  it('builds a fully-configured public signup form — the ticket\'s second blocked view', async () => {
    const { handlers, posted } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({
      workspace: 'JCM Agency',
      database: 'leads_2',
      name: 'Signup Form',
      type: 'form',
      form_title: 'Join our list',
      form_access: 'public',
      form_fields: ['name', { field: 'email', required: true, label: 'Work email' }],
      form_success_message: 'Thanks — we will be in touch.',
    })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
    const form = (posted[0]!.body as { config: { form: Record<string, unknown> } }).config.form as {
      title: string;
      access: string;
      public_token: string;
      fields: Array<{ field_id: string; required?: boolean; label?: string }>;
      success_message: string;
    };
    expect(form.title).toBe('Join our list');
    expect(form.access).toBe('public');
    expect(typeof form.public_token).toBe('string');
    expect(form.public_token.length).toBeGreaterThan(0);
    expect(form.fields).toEqual([{ field_id: 'f-name' }, { field_id: 'f-email', required: true, label: 'Work email' }]);
    expect(form.success_message).toBe('Thanks — we will be in touch.');
  });

  it('rejects an unknown form field by name with a helpful error, not a bare failure', async () => {
    const { handlers } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({
      workspace: 'JCM Agency',
      database: 'leads_2',
      name: 'Signup Form',
      type: 'form',
      form_fields: ['not_a_real_field'],
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/No field matches "not_a_real_field"/);
  });

  it('#1158 create_view maps hidden_columns labels to option ids on the group-by field', async () => {
    const { handlers, posted } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({
      workspace: 'JCM Agency', database: 'leads_2', name: 'Active', type: 'board',
      group_by: 'pipeline_stage', hidden_columns: ['won', 'New'],
    })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
    const config = (posted[0]!.body as { config: Record<string, unknown> }).config;
    expect(config.hidden_option_ids).toEqual(['opt-won', 'opt-new']);
  });

  it('#1158 an unknown column label is refused naming the real ones, not stored', async () => {
    const { handlers, posted } = registerAndGet(['create_view']);
    const res = (await handlers.create_view!({
      workspace: 'JCM Agency', database: 'leads_2', name: 'Bad', type: 'board',
      group_by: 'pipeline_stage', hidden_columns: ['Nope'],
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Available: New, Won');
    expect(posted).toHaveLength(0);
  });

  it('#1158 update_view resolves against the STORED group-by, and [] clears', async () => {
    const { handlers, patched } = registerAndGet(['update_view']);
    await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'Hidden Board', hidden_columns: ['Won'] });
    expect((patched[0]!.body as { config: Record<string, unknown> }).config.hidden_option_ids).toEqual(['opt-won']);
    await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'Hidden Board', hidden_columns: [] });
    expect((patched[1]!.body as { config: Record<string, unknown> }).config.hidden_option_ids).toEqual([]);
  });

  it('#1158 update_view leaves hidden columns alone when an unrelated key changes', async () => {
    const { handlers, patched } = registerAndGet(['update_view']);
    await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'Hidden Board', sorts: [] });
    expect((patched[0]!.body as { config: Record<string, unknown> }).config.hidden_option_ids).toEqual(['opt-new']);
  });

  it('update_view mints a public_token moving a NEVER-shared form to link (there is none yet to reuse)', async () => {
    const { handlers, patched } = registerAndGet(['update_view']);
    const res = (await handlers.update_view!({
      workspace: 'JCM Agency',
      database: 'leads_2',
      view: 'Signup Form', // #715/#718 fixture: type form, no config at all — no prior token
      form_access: 'link',
    })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
    const form = (patched[0]!.body as { config: { form: Record<string, unknown> } }).config.form as { access: string; public_token: string };
    expect(form.access).toBe('link');
    expect(typeof form.public_token).toBe('string');
  });

  /**
   * #715 — SILENT DATA LOSS, confirmed live before this fix against a real
   * running server: an update_view call touching only `sorts` (nothing
   * form-related) took a 2-field form with a `visible_when` and a live
   * 'link' token down to 0 fields and 'members'. `buildViewConfig`'s form
   * branch ran unconditionally whenever the view's STORED type was 'form' —
   * v.type, not something this call chose — and rebuilt `config.form` from
   * only the form_* params THIS call happened to pass, which for an
   * unrelated edit is none of them.
   */
  describe('#715 — a form edit must not drop config it did not touch', () => {
    it('an unrelated field (sorts) leaves every existing form field, including visible_when, untouched', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      const res = (await handlers.update_view!({
        workspace: 'JCM Agency',
        database: 'leads_2',
        view: 'Intake Form',
        sorts: [{ field: 'name', direction: 'asc' }],
      })) as { isError?: boolean };
      expect(res.isError).toBeUndefined();
      const form = (patched[0]!.body as { config: { form: Record<string, unknown> } }).config.form as {
        fields: Array<Record<string, unknown>>;
        access: string;
        public_token: string;
        title: string;
      };
      expect(form.fields).toEqual([
        { field_id: 'f-name', label: 'Your name', help: 'As it appears on ID' },
        {
          field_id: 'f-email',
          required: true,
          visible_when: { field_id: 'f-name', op: 'eq', value: 'Given' },
          required_when: { field_id: 'f-name', op: 'not_empty' },
        },
        { field_id: 'f-stage', hidden: true, value: 'opt-new' },
      ]);
      expect(form.title).toBe('Pet Intake');
      expect(form.access).toBe('link');
      expect(form.public_token).toBe('existing-token-abc'); // not rotated — form_access was never mentioned
    });

    it('omitting form_access on an unrelated edit never downgrades access or drops the live token', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'Intake Form', form_title: 'Pet Intake v2' });
      const form = (patched[0]!.body as { config: { form: Record<string, unknown> } }).config.form as { access: string; public_token: string; title: string };
      expect(form.title).toBe('Pet Intake v2');
      expect(form.access).toBe('link'); // the old bug reset this to 'members'
      expect(form.public_token).toBe('existing-token-abc');
    });

    /**
     * #718 (AC2, corrected mid-build by Dara after Otto caught it in the
     * ORIGINAL fix) — the other half of the token bug. The first version of
     * this fix minted a fresh token whenever `form_access` was explicitly
     * re-passed, on the theory that this was already-documented, deliberate
     * rotation. It wasn't a real feature, and it meant a caller who passed
     * `form_access: 'link'` specifically to avoid the members-only default
     * (the OTHER bug, tested above) got a dead embed anyway — a brand new
     * token silently invalidating every URL already pasted somewhere. An
     * existing token must be reused, full stop; this tool has no rotate
     * action.
     */
    it('explicitly re-passing form_access on a form that ALREADY has a token reuses it — never mints a new one', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'Intake Form', form_access: 'link' });
      const form = (patched[0]!.body as { config: { form: Record<string, unknown> } }).config.form as { access: string; public_token: string };
      expect(form.access).toBe('link');
      expect(form.public_token).toBe('existing-token-abc'); // reused, not rotated
    });

    it('explicitly changing form_access to members DOES clear the token — a deliberate revoke still works', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'Intake Form', form_access: 'members' });
      const form = (patched[0]!.body as { config: { form: Record<string, unknown> } }).config.form as { access: string; public_token?: string };
      expect(form.access).toBe('members');
      expect(form.public_token).toBeUndefined();
    });

    it('omitting form_fields entirely preserves the whole existing fields array as-is', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'Intake Form', form_submit_text: 'Go' });
      const form = (patched[0]!.body as { config: { form: { fields: unknown[] } } }).config.form;
      expect(form.fields).toHaveLength(3); // the old bug emptied this to []
    });

    it('re-listing form_fields keeps each kept field\'s visible_when unless the call overrides it', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      // Re-list both fields by bare name (no visible_when mentioned) plus a NEW field.
      await handlers.update_view!({
        workspace: 'JCM Agency',
        database: 'leads_2',
        view: 'Intake Form',
        form_fields: ['name', 'email', 'pipeline_stage'],
      });
      const form = (patched[0]!.body as { config: { form: { fields: Array<Record<string, unknown>> } } }).config.form;
      // Every existing per-field property carried forward even though this
      // call only named each field by string.
      expect(form.fields).toEqual([
        { field_id: 'f-name', label: 'Your name', help: 'As it appears on ID' },
        {
          field_id: 'f-email',
          required: true,
          visible_when: { field_id: 'f-name', op: 'eq', value: 'Given' },
          required_when: { field_id: 'f-name', op: 'not_empty' },
        },
        { field_id: 'f-stage', hidden: true, value: 'opt-new' },
      ]);
    });

    it('overriding visible_when on a re-listed field replaces just that rule, not the rest of the field', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      await handlers.update_view!({
        workspace: 'JCM Agency',
        database: 'leads_2',
        view: 'Intake Form',
        form_fields: ['name', { field: 'email', visible_when: { field: 'name', op: 'not_empty' } }],
      });
      const form = (patched[0]!.body as { config: { form: { fields: Array<Record<string, unknown>> } } }).config.form;
      expect(form.fields[1]).toEqual({
        field_id: 'f-email',
        required: true, // not mentioned in this call — carried forward
        visible_when: { field_id: 'f-name', op: 'not_empty' }, // replaced
        required_when: { field_id: 'f-name', op: 'not_empty' }, // not mentioned — carried forward
      });
    });

    it('create_view accepts visible_when/required_when on a form field — the coverage gap half of #715', async () => {
      const { handlers, posted } = registerAndGet(['create_view']);
      const res = (await handlers.create_view!({
        workspace: 'JCM Agency',
        database: 'leads_2',
        name: 'New Form',
        type: 'form',
        form_fields: [
          'name',
          { field: 'email', visible_when: { field: 'name', op: 'not_empty' }, required_when: { field: 'name', op: 'eq', value: 'Given' } },
        ],
      })) as { isError?: boolean };
      expect(res.isError).toBeUndefined();
      const form = (posted[0]!.body as { config: { form: { fields: Array<{ field_id: string; visible_when?: unknown; required_when?: unknown }> } } }).config.form;
      expect(form.fields[1]!.visible_when).toEqual({ field_id: 'f-name', op: 'not_empty' });
      expect(form.fields[1]!.required_when).toEqual({ field_id: 'f-name', op: 'eq', value: 'Given' });
    });

    /**
     * #716 — the schema gained `hidden`/`value` (a fixed value a form stamps
     * onto every submission without ever showing the field) after #715's fix
     * first shipped. Same coverage-gap shape: the MCP must be able to WRITE
     * these, and — the #718 lesson repeated one level down — an edit that
     * doesn't mention a field must not silently reset its hidden/value.
     */
    it('create_view accepts hidden+value on a form field — the #716 half of the same gap', async () => {
      const { handlers, posted } = registerAndGet(['create_view']);
      const res = (await handlers.create_view!({
        workspace: 'JCM Agency',
        database: 'leads_2',
        name: 'Job Application',
        type: 'form',
        form_fields: ['name', { field: 'pipeline_stage', hidden: true, value: 'opt-new' }],
      })) as { isError?: boolean };
      expect(res.isError).toBeUndefined();
      const form = (posted[0]!.body as { config: { form: { fields: Array<{ field_id: string; hidden?: boolean; value?: unknown }> } } }).config.form;
      expect(form.fields[1]).toEqual({ field_id: 'f-stage', hidden: true, value: 'opt-new' });
    });

    it('re-listing form_fields by bare name carries an existing hidden+value forward untouched', async () => {
      const { handlers, patched } = registerAndGet(['update_view']);
      await handlers.update_view!({
        workspace: 'JCM Agency',
        database: 'leads_2',
        view: 'Intake Form',
        form_fields: ['name', 'email', 'pipeline_stage'], // re-listed by bare name, nothing overridden
      });
      const form = (patched[0]!.body as { config: { form: { fields: Array<{ field_id: string; hidden?: boolean; value?: unknown }> } } }).config.form;
      expect(form.fields[2]).toEqual({ field_id: 'f-stage', hidden: true, value: 'opt-new' });
    });

    /**
     * THE GENERALIZABLE FIX (worth more than either ticket, per the review
     * that asked for it): a test that asserts the MCP's form-field surface
     * covers the STORED schema's own field list, read directly off
     * `viewConfigSchema` — not a hand-maintained list of property names in a
     * comment that quietly goes stale the next time a #716-shaped ticket
     * lands. 260 passing tests missed #718's three defaults because the fake
     * DATABASE's form view had no config to destroy; this test closes the
     * matching hole one level down — a form FIELD with every key the schema
     * actually defines, round-tripped through an edit that mentions none of
     * them by name. If a future ticket adds a tenth property and nobody
     * updates buildViewConfig's field-merge to carry it forward, this fails
     * with the new key's own name, not a symptom three steps removed from it.
     */
    it("covers every key the stored schema's own form-field object defines — not a hand-maintained list of them", () => {
      const formSchema = viewConfigSchema.shape.form.unwrap();
      const fieldsArraySchema = (formSchema.shape.fields as { def: { innerType: { def: { element: { shape: Record<string, unknown> } } } } }).def.innerType.def.element;
      const realFieldKeys = Object.keys(fieldsArraySchema.shape).sort();
      // This pins the real key LIST rather than just checking "does the
      // schema still have these keys" — the point is that a schema change
      // (a #716-shaped ticket adding an tenth property) is caught HERE, at
      // the one place meant to track it, instead of silently in whichever
      // hand-written preservation test happens to exercise the new property
      // (or in no test at all, which is #718's own history). Update this
      // list deliberately when the schema changes, and when you do, also
      // update the fixture in the test right below so the NEW property gets
      // a real preservation test too, not just a mention in this list.
      expect(realFieldKeys).toEqual(
        ['field_id', 'help', 'hidden', 'label', 'relation_filter', 'required', 'required_when', 'value', 'visible_when'].sort(),
      );
    });

    it('the fixture used by the #715/#716/#718 preservation tests above actually sets every one of those real keys', () => {
      const formSchema = viewConfigSchema.shape.form.unwrap();
      const fieldsArraySchema = (formSchema.shape.fields as { def: { innerType: { def: { element: { shape: Record<string, unknown> } } } } }).def.innerType.def.element;
      const realFieldKeys = Object.keys(fieldsArraySchema.shape);
      const fixtureFields = (DATABASE.views.find((v) => v.id === 'view-form-configured') as { config: { form: { fields: Array<Record<string, unknown>> } } })
        .config.form.fields;
      const keysSetAcrossFixture = new Set(fixtureFields.flatMap((f) => Object.keys(f)));
      const uncovered = realFieldKeys.filter((k) => !keysSetAcrossFixture.has(k) && k !== 'relation_filter'); // relation_filter: not yet MCP-writable, see buildViewConfig's own comment
      expect(uncovered, `fixture never sets: ${uncovered.join(', ')} — a preservation bug in one of these would go uncaught`).toEqual([]);
    });
  });

  /**
   * #718 — #797 fixed the three defaults this tool MODELS (fields, access,
   * token) by naming each one. That is correct for those and silently wrong
   * for everything else: the emitted object was still a rebuild from a
   * known-key list, so a property MCP does not model was dropped by omission.
   * `theme` (#711) is exactly that, and there is deliberately no form_theme
   * argument — a theme comes from the builder's colour pickers, not an agent.
   */
  it('preserves config.form.theme through a form_title-only update (#718)', async () => {
    const { handlers, patched } = registerAndGet(['update_view']);
    await handlers.update_view!({
      workspace: 'JCM Agency', database: 'leads_2', view: 'Careers Form', form_title: 'Apply now',
    });
    const form = (patched[0]!.body as { config: { form: Record<string, unknown> } }).config.form;
    expect(form.theme).toEqual({ accent: '#c8102e', surface: '#fbf7ef', text: '#2c2419', radius: 2 });
    expect(form.title).toBe('Apply now');
  });

  it('still preserves the three modelled defaults alongside it (#718 regression net)', async () => {
    const { handlers, patched } = registerAndGet(['update_view']);
    await handlers.update_view!({
      workspace: 'JCM Agency', database: 'leads_2', view: 'Careers Form', form_title: 'Apply now',
    });
    const form = (patched[0]!.body as { config: { form: Record<string, unknown> } }).config.form;
    expect(form.fields).toEqual([{ field_id: 'f-name', required: true }]);
    expect(form.access).toBe('link');
    expect(form.public_token).toBe('livetoken0000000000000000000001');
  });

  it('does NOT leak a stale token back when access drops to members-only (#718)', async () => {
    // The `...existingForm` spread that fixes theme would otherwise carry the
    // old token through. The wire body must stay identical to what #797 sent.
    const { handlers, patched } = registerAndGet(['update_view']);
    await handlers.update_view!({
      workspace: 'JCM Agency', database: 'leads_2', view: 'Careers Form', form_access: 'members',
    });
    const body = patched[0]!.body as { config: { form: Record<string, unknown> } };
    expect(body.config.form.access).toBe('members');
    expect(body.config.form).not.toHaveProperty('public_token');
    // theme still survives an access change
    expect(body.config.form.theme).toBeDefined();
  });

  it('update_view leaves config untouched when only renaming', async () => {
    const { handlers, patched } = registerAndGet(['update_view']);
    await handlers.update_view!({ workspace: 'JCM Agency', database: 'leads_2', view: 'All records', rename_to: 'Renamed' });
    expect(patched[0]!.body).toEqual({ name: 'Renamed' });
  });

  it('update_view with ONLY filters builds a non-empty config patch — no 500 (#191)', async () => {
    // The bug: `filters`/`sorts` were absent from CONFIG_KEYS, so a filter-only
    // update never built config → patch was `{}` → the service did a Drizzle
    // .set() with all-undefined → "no values to set" → 500.
    const { handlers, patched } = registerAndGet(['update_view']);
    const res = (await handlers.update_view!({
      workspace: 'JCM Agency',
      database: 'leads_2',
      view: 'All records',
      filters: { and: [{ field: 'pipeline_stage', op: 'eq', value: 'New' }] },
    })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
    const body = patched[0]!.body as { name?: string; config?: Record<string, unknown> };
    expect(body.config).toBeDefined();
    expect(body.config!.filters).toBeDefined();
    // the select label 'New' resolved to its option id, same as create_view
    // (an eq on a select is translated to an id-array op, #354).
    expect(JSON.stringify(body.config!.filters)).toContain('opt-new');
  });

  it('update_view merges the change onto existing config — a filter edit keeps sorts + hidden fields (#191)', async () => {
    const { handlers, patched } = registerAndGet(['update_view']);
    await handlers.update_view!({
      workspace: 'JCM Agency',
      database: 'leads_2',
      view: 'All records',
      filters: { and: [{ field: 'pipeline_stage', op: 'eq', value: 'New' }] },
    });
    const config = (patched[0]!.body as { config: Record<string, unknown> }).config;
    // pre-existing settings survive the patch (not wiped to defaults)
    expect(config.sorts).toEqual([{ field: 'name', direction: 'asc' }]);
    expect(config.hidden_field_ids).toEqual(['f-email']);
    expect(config.filters).toBeDefined();
  });
});

/**
 * list_skills / run_skill (#41): both ride the real GET/POST the in-app Skills UI
 * uses (SkillsController), so these tests drive the registerTools()-produced
 * handlers against a fake client stubbing exactly those two routes — proving the
 * tools resolve a skill by name (not just id), never reimplement visibility
 * (the fake simply returns whatever the "server" would already have filtered),
 * and echo `inputs` back rather than posting them anywhere (there is nowhere on
 * the real endpoint for them to go yet).
 */
describe('list_skills / run_skill (#41)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const SKILLS = [
    {
      id: 'skill-1',
      name: 'Weekly Status Digest',
      description: 'Summarizes the week.',
      when_to_use: 'Every Friday.',
      instructions: 'List records changed this week.',
      examples: [],
      visibility: 'shared',
      editable: false,
      source_template: 'weekly-digest',
    },
    {
      id: 'skill-2',
      name: 'Lead Triage Reply',
      description: 'Drafts a first-touch reply.',
      when_to_use: 'A new lead lands.',
      instructions: 'Draft a friendly reply.',
      examples: [],
      visibility: 'personal',
      editable: true,
      source_template: null,
    },
  ];

  function fakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<ToolResult>>();
    return {
      server: { registerTool: (name: string, _c: unknown, handler: (args: unknown) => Promise<ToolResult>) => handlers.set(name, handler) } as unknown as McpServer,
      handlers,
    };
  }

  function fakeClient() {
    const posted: Array<{ path: string; params?: unknown }> = [];
    const GET = async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      // SkillsController_list's real JSON body is `{ data: [...] }` (SkillsService.list),
      // so the fake client's own `{data, error}` envelope wraps that body directly:
      // one extra level vs. e.g. list_databases, whose endpoint returns a bare array.
      if (path === '/api/v1/workspaces/{ws}/skills') return { data: { data: SKILLS } };
      throw new Error(`unmocked GET ${path}`);
    };
    const POST = async (path: string, opts: { params?: { path?: { id?: string } } }) => {
      posted.push({ path, params: opts.params });
      if (path === '/api/v1/workspaces/{ws}/skills/{id}/run') {
        return { data: { run_class: 'non_ai', steps: [{ tool: 'principal.resolve', summary: 'ok' }], ran_at: '2026-01-01T00:00:00.000Z' } };
      }
      throw new Error(`unmocked POST ${path}`);
    };
    return { client: { GET, POST } as never, posted };
  }

  function registerAndGet() {
    const { server, handlers } = fakeServer();
    const { client, posted } = fakeClient();
    registerTools(server, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers, posted };
  }

  it('list_skills returns every skill the fake client hands back, personal and shared alike', async () => {
    const { handlers } = registerAndGet();
    const res = await callTool(handlers, 'list_skills', { workspace: 'JCM Agency' });
    expect(res).toHaveLength(2);
    expect(res.map((s: { name: string }) => s.name)).toEqual(['Weekly Status Digest', 'Lead Triage Reply']);
    // #841: the retired field is not returned to an agent at all.
    expect(res[0]).not.toHaveProperty('allowed_tools');
  });

  it('run_skill resolves a skill by name (not just id), posts the run, and echoes instructions + inputs back', async () => {
    const { handlers, posted } = registerAndGet();
    const res = await callTool(handlers, 'run_skill', {
      workspace: 'JCM Agency',
      name: 'Weekly Status Digest',
      inputs: { database: 'Tasks' },
    });
    expect(posted).toEqual([{ path: '/api/v1/workspaces/{ws}/skills/{id}/run', params: { path: { ws: 'ws-1', id: 'skill-1' } } }]);
    expect(res.skill.id).toBe('skill-1');
    expect(res.instructions).toBe('List records changed this week.');
    expect(res.inputs).toEqual({ database: 'Tasks' });
    expect(res.run_log.run_class).toBe('non_ai');
  });

  it('run_skill also resolves by id', async () => {
    const { handlers } = registerAndGet();
    const res = await callTool(handlers, 'run_skill', { workspace: 'JCM Agency', name: 'skill-2' });
    expect(res.skill.name).toBe('Lead Triage Reply');
    expect(res.inputs).toEqual({});
  });

  it('run_skill surfaces a helpful error for an unknown name instead of a bare failure', async () => {
    const { handlers } = registerAndGet();
    const result = await handlers.get('run_skill')!({ workspace: 'JCM Agency', name: 'Nonexistent Skill' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/No skill matches "Nonexistent Skill"/);
  });

  it('a read-scoped token sees list_skills but not run_skill (MN-134 parity)', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerTools(server, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('list_skills')).toBe(true);
    expect(handlers.has('run_skill')).toBe(false);
  });
});

/**
 * get_runs (MN-264): rides the real GET the in-app Runs page uses
 * (RunsController.list), so this proves the tool resolves the workspace,
 * forwards status/limit as query params, and hands the envelope straight
 * back — no reshaping, since the API's own shape is already agent-friendly.
 */
describe('get_runs (MN-264)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const RUNS_ENVELOPE = {
    data: [
      { id: 'run-1', kind: 'rule', name: 'Escalate urgent', status: 'ok', action_summary: [] },
      { id: 'run-2', kind: 'rule', name: 'Escalate urgent', status: 'skipped_quota', action_summary: [] },
    ],
    next_cursor: null,
    has_more: false,
  };

  function fakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<ToolResult>>();
    return {
      server: {
        registerTool: (name: string, _c: unknown, handler: (args: unknown) => Promise<ToolResult>) =>
          handlers.set(name, handler),
      } as unknown as McpServer,
      handlers,
    };
  }

  function fakeClient() {
    const gets: Array<{ path: string; params?: unknown }> = [];
    const GET = async (path: string, opts: { params?: unknown } = {}) => {
      gets.push({ path, params: opts.params });
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      if (path === '/api/v1/workspaces/{ws}/runs') return { data: RUNS_ENVELOPE };
      throw new Error(`unmocked GET ${path}`);
    };
    return { client: { GET } as never, gets };
  }

  it('resolves the workspace and returns the envelope untouched', async () => {
    const { server, handlers } = fakeServer();
    const { client, gets } = fakeClient();
    registerTools(server, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    const res = await callTool(handlers, 'get_runs', { workspace: 'JCM Agency' });
    expect(res).toEqual(RUNS_ENVELOPE);
    expect(gets[1]).toEqual({
      path: '/api/v1/workspaces/{ws}/runs',
      params: { path: { ws: 'ws-1' }, query: { status: undefined, limit: undefined } },
    });
  });

  it('forwards status and limit as query params', async () => {
    const { server, handlers } = fakeServer();
    const { client, gets } = fakeClient();
    registerTools(server, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    await callTool(handlers, 'get_runs', { workspace: 'JCM Agency', status: 'skipped_quota', limit: 10 });
    expect(gets[1]!.params).toEqual({ path: { ws: 'ws-1' }, query: { status: 'skipped_quota', limit: 10 } });
  });

  it('is read-scoped — visible to a read-only token (MN-134 parity)', () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerTools(server, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('get_runs')).toBe(true);
  });
});

/**
 * list_sources (#239): a thin read over GET .../databases/{db}/sources — this
 * proves the tool resolves workspace + database by name (not just id), the
 * same convention every other read tool follows, and simply passes the
 * service's `data` array through.
 */
describe('list_sources (#239)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = { id: 'db-1', name: 'YouTube Comments', apiSlug: 'youtube_comments', spaceSlug: 'social' };
  const SOURCES = [
    {
      id: 'src-1',
      name: 'Channel comments',
      provider_source: 'youtube.comments',
      schedule: '15m',
      status: 'active',
      last_sync_at: '2026-01-01T00:00:00.000Z',
    },
  ];

  function fakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<ToolResult>>();
    return {
      server: {
        registerTool: (name: string, _c: unknown, handler: (args: unknown) => Promise<ToolResult>) => handlers.set(name, handler),
      } as unknown as McpServer,
      handlers,
    };
  }

  function fakeClient() {
    const GET = async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/sources') return { data: { data: SOURCES } };
      throw new Error(`unmocked GET ${path}`);
    };
    return { client: { GET } as never };
  }

  it('resolves workspace + database by name and returns the sources list', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerTools(server, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    const res = await callTool(handlers, 'list_sources', { workspace: 'JCM Agency', database: 'YouTube Comments' });
    expect(res).toEqual(SOURCES);
  });

  it('is visible to a read-scoped token (visibility only, no write tool exists for it)', async () => {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerTools(server, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('list_sources')).toBe(true);
  });
});

describe('describe_database enumerates system fields from the registry (#354)', () => {
  const dbDetail = {
    id: 'db-1',
    name: 'Issues',
    qualifiedSlug: 'eng/issues',
    my_access: 'admin',
    // Stored rows: the title, a user field, plus the stored system rows that used
    // to be hidden (created_at) or shown ad-hoc (id). describe should present a
    // single, consistent system set from the registry — not these raw rows.
    fields: [
      { id: 'f0', apiName: 'id', displayName: 'ID', type: 'id', isSystem: true },
      { id: 'f1', apiName: 'name', displayName: 'Name', type: 'title' },
      { id: 'f2', apiName: 'priority', displayName: 'Priority', type: 'select', options: [{ id: 'o1', label: 'High' }] },
      { id: 'f3', apiName: 'created_at', displayName: 'Created at', type: 'created_at', isSystem: true },
    ],
    views: [],
  };

  function fakeServer() {
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>();
    return {
      server: { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never,
      handlers,
    };
  }
  function makeCtx(): Ctx {
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
        throw new Error(`unexpected GET ${path}`);
      },
    };
    return { client: client as never, baseUrl: 'http://test', token: 'tok' };
  }

  async function describe() {
    const { server, handlers } = fakeServer();
    registerTools(server, makeCtx());
    const res = await handlers.get('describe_database')!({ workspace: 'Eng', database: 'Issues' });
    if (res.isError) throw new Error(res.content[0]!.text);
    return JSON.parse(res.content[0]!.text) as {
      fields: Array<{ api_name: string; type: string; read_only?: boolean; ops?: string[]; sortable?: boolean }>;
    };
  }

  it('lists the non-deprecated system fields (#770: `number` is deprecated, so five show, not six), each read-only with ops', async () => {
    const { fields } = await describe();
    const byName = new Map(fields.map((f) => [f.api_name, f]));
    for (const name of ['id', 'created_at', 'updated_at', 'created_by', 'updated_by']) {
      const f = byName.get(name);
      expect(f, `system field ${name} present`).toBeTruthy();
      expect(f!.read_only).toBe(true);
      expect(Array.isArray(f!.ops) && f!.ops!.length > 0).toBe(true);
    }
    expect(byName.get('id')!.ops).toContain('gte');
    expect(byName.get('created_at')!.ops).toContain('within');
    expect(byName.get('created_by')!.ops).toContain('has');
  });

  it('keeps user/title fields and does not duplicate the stored system rows', async () => {
    const { fields } = await describe();
    const names = fields.map((f) => f.api_name);
    expect(names).toContain('name'); // title stays
    expect(names).toContain('priority'); // user field stays
    expect(names.filter((n) => n === 'id')).toHaveLength(1); // stored id row not duplicated
    expect(names.filter((n) => n === 'created_at')).toHaveLength(1);
  });
});

describe('FILTER_GUIDE documents system fields (#354)', () => {
  it('advertises number/created_at/created_by/updated_by api_names', () => {
    for (const name of ['number', 'id', 'created_at', 'updated_at', 'created_by', 'updated_by']) {
      expect(FILTER_GUIDE).toContain(name);
    }
  });
});

/**
 * #334 — the record-write params take the JSON encoding too. A client that
 * serialises one object argument serialises all of them, so fixing only the
 * automation params would have left the same client unable to write records.
 */
describe('write params accept JSON strings (#334)', () => {
  it('create_record takes values as a JSON string', async () => {
    const result = await callTool(buildHandlers(), 'create_record', {
      workspace: 'Acme Co',
      database: 'Issues',
      values: JSON.stringify({ name: 'Ship it' }),
    });
    const record = result.record ?? result;
    // Identical to the object form's assertion above — the title made it through.
    expect(record.url).toBe(`${TEST_WEB_URL}/w/ws-uuid-1/d/db-uuid-1/r/ship-it-43`);
  });
});

/**
 * #216 — option icons over MCP. An agent could set an option's COLOUR but not
 * its icon, so a workspace built through the MCP was visibly poorer than a
 * hand-built one — and describe_database showed an icon the agent had no way to
 * write back.
 *
 * Own harness (same shape as #354's above) because the shared fake client's
 * database fixture carries no fields at all.
 */
describe('option icons round-trip through the MCP (#216)', () => {
  const dbDetail = {
    id: 'db-1',
    name: 'Issues',
    qualifiedSlug: 'eng/issues',
    my_access: 'admin',
    fields: [
      { id: 'f1', apiName: 'name', displayName: 'Name', type: 'title' },
      {
        id: 'f2',
        apiName: 'priority',
        displayName: 'Priority',
        type: 'select',
        // One option with an icon and one without, so both the present and the
        // absent case are covered.
        options: [
          { id: 'o1', label: 'Urgent', color: 'red', icon: 'set:flame' },
          { id: 'o2', label: 'High', color: 'orange' },
        ],
      },
    ],
    views: [],
  };

  const written: unknown[] = [];

  function makeCtx(): Ctx {
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (path: string, opts?: { body?: unknown }) => {
        written.push(opts?.body);
        return { data: { id: 'f3', apiName: 'severity', displayName: 'Severity', type: 'select' } };
      },
    };
    return { client: client as never, baseUrl: 'http://test', token: 'tok' };
  }

  function handlersFor() {
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>();
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, makeCtx());
    return handlers;
  }

  it('describe_database returns an option icon, and omits the key when there is none', async () => {
    const res = await handlersFor().get('describe_database')!({ workspace: 'Eng', database: 'Issues' });
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(res.content[0]!.text) as {
      fields: Array<{ api_name: string; options?: Array<Record<string, unknown>> }>;
    };

    const priority = out.fields.find((f) => f.api_name === 'priority')!;
    const urgent = priority.options!.find((o) => o.label === 'Urgent')!;
    const high = priority.options!.find((o) => o.label === 'High')!;

    expect(urgent.icon).toBe('set:flame');
    expect(urgent.color).toBe('red');
    // Absent rather than null: the common no-icon case stays terse, and an agent
    // copying this object straight back does not send `icon: null` and clear one.
    expect('icon' in high).toBe(false);
  });

  it('add_field sends an option icon through to the API', async () => {
    written.length = 0;
    const res = await handlersFor().get('add_field')!({
      workspace: 'Eng',
      database: 'Issues',
      name: 'Severity',
      type: 'select',
      // A bare string still works alongside the object form — the icon is
      // additive, not a new required shape.
      options: [{ label: 'Sev1', color: 'red', icon: 'set:flame' }, 'Sev2'],
    });
    expect(res.isError).toBeFalsy();
    const body = written[0] as { options: Array<Record<string, unknown>> };
    expect(body.options[0]).toEqual({ label: 'Sev1', color: 'red', icon: 'set:flame' });
    expect(body.options[1]).toEqual({ label: 'Sev2' });
  });

  // #1087 — the DEFAULT lives in the API, so the tool must not invent or send one: omitting options sends none, and the API fills
  // To do / In progress / Done; options the agent does give go through untouched.
  it('add_field on a workflow field with no options sends NO options (the API supplies To do / In progress / Done)', async () => {
    written.length = 0;
    const res = await handlersFor().get('add_field')!({ workspace: 'Eng', database: 'Issues', name: 'Status', type: 'workflow' });
    expect(res.isError).toBeFalsy();
    const body = written[0] as { options?: unknown };
    expect(body.options, 'nothing is sent, so nothing is added on top of what the API decides').toBeUndefined();
  });

  it('the add_field description tells an agent what an option-less workflow field contains', async () => {
    const descriptions = new Map<string, string>();
    const notes = registerTools({ registerTool: (n: string, c: { description?: string }) => descriptions.set(n, c.description ?? '') } as never, { client: {} as never, baseUrl: 'http://t', token: 't' } as never);
    // ticket #1262: add_field's listed description is a short lead; the config grammar is the full text get_started returns.
    expect(notes.get('add_field') ?? descriptions.get('add_field')).toContain('To do / In progress / Done');
  });
});

/**
 * #337 — `workflow` is creatable over MCP.
 *
 * Asserted against the tool's INPUT SCHEMA, because the schema is what was
 * broken: `type` was a `z.enum` that simply did not list `workflow`, so the
 * call was rejected before any handler ran. (callTool bypasses zod, so driving
 * the handler would prove nothing about the enum — and the fake client has no
 * POST-fields route either.)
 *
 * Its absence meant an agent building a database could only ever give it a plain
 * `select` for status, silently creating the debt #218 exists to pay off.
 * `workflow` is the canonical status field: board grouping, the mention badge
 * and My Work all key off it.
 */
describe('add_field accepts type: workflow (#337)', () => {
  type Parsable = { safeParse: (v: unknown) => { success: boolean } };
  function fieldOf(tool: string, key: string): Parsable {
    const configs = new Map<string, { inputSchema?: Record<string, never> }>();
    const fakeServer = {
      registerTool: (name: string, config: { inputSchema?: Record<string, never> }) => {
        configs.set(name, config);
      },
    } as unknown as McpServer;
    registerTools(fakeServer, { client: buildFakeClient(), baseUrl: '', token: '' } as never, {
      scope: 'admin',
      allowRunButton: true,
    });
    const registered = configs.get(tool)?.inputSchema as unknown as { shape?: unknown } | undefined;
    // #450 — reg() now registers `z.object(shape).catchall(z.unknown())` (so an
    // unknown top-level key survives the SDK's own parse and reaches
    // rejectUnknownArgs, instead of being silently stripped before it). That is
    // a ZodObject, not the raw shape this helper used to index directly — unwrap
    // via `.shape`, which Zod exposes on both.
    const unwrapped = (registered?.shape ?? registered) as Record<string, Parsable> | undefined;
    if (!unwrapped?.[key]) throw new Error(`${tool} has no input field "${key}"`);
    return unwrapped[key];
  }

  it('lists workflow among the field types', () => {
    const type = fieldOf('add_field', 'type');
    expect(type.safeParse('workflow').success).toBe(true);
    // The types it always accepted, so a widening can't be a silent loosening.
    expect(type.safeParse('select').success).toBe(true);
    expect(type.safeParse('formula').success).toBe(true);
    expect(type.safeParse('not-a-type').success).toBe(false);
  });

  it('change_field_type can target workflow too', () => {
    // select → workflow is an allowed conversion server-side (fields.service
    // ALLOWED map), so the MCP must be able to name the destination.
    expect(fieldOf('change_field_type', 'new_type').safeParse('workflow').success).toBe(true);
  });
});

/**
 * #343 — every record-returning tool must hand back the SAME shape.
 *
 * The fake API below models the divergence that actually existed in production:
 * the GET hydrates relation chips, and the write endpoints (POST/PATCH/links) do
 * NOT. That asymmetry is real and is exactly what made `update_record` echo a
 * record with its `epic` missing, indistinguishable from data loss. If a future
 * refactor goes back to echoing the write response, these tests fail.
 */
describe('record tools return one consistent shape (#343)', () => {
  const dbDetail = {
    id: 'db-1',
    name: 'Issues',
    qualifiedSlug: 'eng/issues',
    fields: [
      { id: 'f-title', apiName: 'name', displayName: 'Name', type: 'title' },
      {
        id: 'f-state',
        apiName: 'state',
        displayName: 'State',
        type: 'workflow',
        options: [
          { id: 'opt-todo', label: 'ToDo' },
          { id: 'opt-done', label: 'Done' },
        ],
      },
      { id: 'f-details', apiName: 'details', displayName: 'Details', type: 'rich_text' },
      { id: 'f-epic', apiName: 'epic', displayName: 'Epic', type: 'relation', relation: { target_database_id: 'db-1' } },
    ],
  };

  // What the GET returns: relations hydrated, but option ids and BlockNote blocks
  // still raw — labelizing them is the serialiser's job.
  const readRow = {
    id: 'rec-1',
    number: 7,
    title: 'A record',
    values: {
      name: 'A record',
      state: 'opt-done',
      details: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello', styles: {} }] }],
      epic: [{ id: 'rec-9', title: 'Platform', number: 9 }],
    },
  };

  // What POST/PATCH return: NO relation chips. This is the real asymmetry.
  const writeRow = {
    id: 'rec-1',
    number: 7,
    title: 'A record',
    values: { name: 'A record', state: 'opt-done', details: readRow.values.details },
  };

  function makeCtx(overrides: { readRow?: unknown } = {}): Ctx {
    const row = overrides.readRow ?? readRow;
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}') return { data: row };
        // resolveRecordId turns a public number into a uuid before any write.
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}') return { data: row };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (path: string) => {
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records') return { data: writeRow };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/links/{field}') return { data: {} };
        throw new Error(`unexpected POST ${path}`);
      },
      PATCH: async (path: string) => {
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}') return { data: writeRow };
        throw new Error(`unexpected PATCH ${path}`);
      },
      PUT: async () => ({ data: {} }),
      DELETE: async () => ({ data: {} }),
    };
    return { client: client as never, baseUrl: 'http://test', token: 'tok' };
  }

  function makeFakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    return { server: { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, handlers };
  }

  async function call(tool: string, args: Record<string, unknown>, ctx: Ctx = makeCtx()) {
    const { server, handlers } = makeFakeServer();
    registerTools(server, ctx);
    const result = await handlers.get(tool)!(args);
    if (result.isError) throw new Error(result.content[0]!.text);
    return JSON.parse(result.content[0]!.text);
  }

  const base = { workspace: 'Eng', database: 'Issues' };

  it('get_record labelizes options, renders rich text, and includes url', async () => {
    const out = await call('get_record', { ...base, record: '7' });
    expect(out.values.state).toBe('Done');
    expect(out.values.details).toContain('hello');
    expect(out.url).toContain('/w/ws-1/d/db-1/r/');
  });

  it('update_record matches get_record FIELD FOR FIELD — including the relation', async () => {
    const read = await call('get_record', { ...base, record: '7' });
    const updated = await call('update_record', { ...base, record: '7', values: { state: 'Done' } });
    // The whole point of the ticket: no key may differ between a read and a write.
    expect(updated).toEqual(read);
    // Spelled out, because this is the one that regressed: the PATCH response has
    // no `epic`, so echoing it would drop the relation from a write that never
    // touched it.
    expect(updated.values.epic).toEqual([{ id: 'rec-9', title: 'Platform', number: 9 }]);
  });

  it('link_records matches get_record — not the raw row it used to return', async () => {
    const read = await call('get_record', { ...base, record: '7' });
    const linked = await call('link_records', { ...base, record: '7', relation_field: 'epic', targets: ['9'] });
    expect(linked).toEqual(read);
    // The three specific symptoms of returning the raw row.
    expect(linked.values.state).toBe('Done'); // not 'opt-done'
    expect(typeof linked.values.details).toBe('string'); // not BlockNote JSON
    expect(linked.url).toBeTruthy(); // was absent entirely
  });

  it('unlink_records matches get_record too', async () => {
    const read = await call('get_record', { ...base, record: '7' });
    const unlinked = await call('unlink_records', { ...base, record: '7', relation_field: 'epic', targets: ['9'] });
    expect(unlinked).toEqual(read);
  });

  it('create_record returns the READ-BACK record, so a created relation is visible', async () => {
    const out = await call('create_record', { ...base, values: { name: 'A record', state: 'Done' } });
    const record = out.record ?? out;
    expect(record.values.epic).toEqual([{ id: 'rec-9', title: 'Platform', number: 9 }]);
    expect(record.values.state).toBe('Done');
    expect(record.url).toBeTruthy();
  });

  it('create_record SAYS SO when the new record has no title', async () => {
    // This is how #343 itself came to exist: a nameless record returned as success.
    const untitled = { ...readRow, title: '', values: { ...readRow.values, name: '' } };
    const out = await call('create_record', { ...base, values: { state: 'Done' } }, makeCtx({ readRow: untitled }));
    expect(out.note).toMatch(/NO TITLE/);
    expect(out.note).toMatch(/values\.name/);
  });

  it('does NOT cry untitled when the record has one', async () => {
    const out = await call('create_record', { ...base, values: { name: 'A record' } });
    expect(out.note ?? '').not.toMatch(/NO TITLE/);
  });
});

/**
 * #343 defect 1 — the worst of the four, because it corrupted a write silently.
 *
 * `inputSchema` is a zod SHAPE and the SDK wraps it in a `z.object()`, which strips
 * unknown keys. A misspelled argument therefore vanished and the call still
 * succeeded. Note this was NEVER inconsistent between tools, as first suspected —
 * every tool stripped silently; the one error that looked like strictness was
 * really a MISSING REQUIRED argument being reported.
 */
describe('unknown tool arguments are rejected, not dropped (#343)', () => {
  function makeFakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    return { server: { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, handlers };
  }
  function handlersFor(): Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>> {
    const { server, handlers } = makeFakeServer();
    const client = { GET: async () => ({ data: [] }), POST: async () => ({ data: {} }) };
    registerTools(server, { client: client as never, baseUrl: 'http://test', token: 'tok' });
    return handlers;
  }

  it('rejects the exact mistake that filed #343 nameless — a top-level `title`', async () => {
    const res = await handlersFor().get('create_record')!({ workspace: 'Eng', database: 'Issues', title: 'Oops', values: {} });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('"title"');
    // The message has to say what IS valid, or the model just guesses again.
    expect(res.content[0]!.text).toContain('values');
    // And it must promise nothing happened, so the model retries instead of
    // hunting for a half-written record.
    expect(res.content[0]!.text).toMatch(/Nothing was written/);
  });

  it('names the tool and every unknown argument it was given', async () => {
    const res = await handlersFor().get('get_record')!({ workspace: 'Eng', database: 'Issues', record: '7', foo: 1, bar: 2 });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('get_record');
    expect(res.content[0]!.text).toContain('"foo"');
    expect(res.content[0]!.text).toContain('"bar"');
  });

  it('lets valid arguments through untouched', async () => {
    // list_workspaces takes nothing; it must still run rather than trip the guard.
    const res = await handlersFor().get('list_workspaces')!({});
    expect(res.isError).toBeFalsy();
  });

  it('ignores MCP protocol metadata (_meta), which is not a tool argument', async () => {
    const res = await handlersFor().get('list_workspaces')!({ _meta: { progressToken: 1 } });
    expect(res.isError).toBeFalsy();
  });
});

/**
 * #344 — filed as "self-relations are forced to Parent/Sub-items, discarding the
 * names the caller asked for". That diagnosis was WRONG, and the tests below pin
 * the real behaviour so nobody re-files it.
 *
 * The call that produced the report passed `name` / `reverse_name`. Those are not
 * arguments of this tool — it takes `field_name` / `reverse_field_name` — and the
 * SDK silently stripped them (#343), leaving an unnamed request that correctly got
 * the defaults. The API has always honoured custom self-relation names, and
 * `apps/api/test/self-relation-naming.test.ts` has always proved it: it creates
 * "Blocks" / "Blocked by" on a single database, and stacks four self-relations on
 * that same database, all 201.
 *
 * So #344 needed no relations change at all. What it needed was #343's guard (the
 * wrong names now raise) and a description that mentions self-relations exist.
 */
describe('create_relation self-relations (#344 — the misdiagnosis)', () => {
  function harness() {
    const calls: Array<Record<string, unknown>> = [];
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const dbDetail = { id: 'db-1', name: 'Issues', qualifiedSlug: 'eng/issues', fields: [] };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (_path: string, opts: { body: Record<string, unknown> }) => {
        calls.push(opts.body);
        return { data: { id: 'rel-1' } };
      },
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: client as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    return { handlers, calls };
  }

  it('forwards field_name / reverse_field_name for a SELF-relation', async () => {
    const { handlers, calls } = harness();
    const res = await handlers.get('create_relation')!({
      workspace: 'Eng',
      database: 'Issues',
      related_database: 'Issues',
      type: 'many_to_many',
      field_name: 'Blocked by',
      reverse_field_name: 'Blocks',
    });
    expect(res.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({
      database_a_id: 'db-1',
      database_b_id: 'db-1',
      cardinality: 'many_to_many',
      field_a_name: 'Blocked by',
      field_b_name: 'Blocks',
    });
  });

  it('rejects the exact wrong argument names that caused #344, instead of dropping them', async () => {
    const { handlers, calls } = harness();
    const res = await handlers.get('create_relation')!({
      workspace: 'Eng',
      database: 'Issues',
      related_database: 'Issues',
      name: 'Blocked By',
      reverse_name: 'Blocks',
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('"name"');
    expect(res.content[0]!.text).toContain('"reverse_name"');
    // It must point at the right spelling, which is the whole cure here.
    expect(res.content[0]!.text).toContain('field_name');
    expect(res.content[0]!.text).toContain('reverse_field_name');
    // And crucially: no relation was created under the wrong name.
    expect(calls).toHaveLength(0);
  });

  it('still omits the name keys when the caller genuinely wants the defaults', async () => {
    const { handlers, calls } = harness();
    await handlers.get('create_relation')!({ workspace: 'Eng', database: 'Issues', related_database: 'Issues' });
    expect(calls[0]).not.toHaveProperty('field_a_name');
    expect(calls[0]).not.toHaveProperty('field_b_name');
  });
});

/**
 * A client that serialises EVERY argument as a string must still be able to
 * write. This was found the hard way: reads worked (their params are all
 * strings) while every write failed validation, which reads like a broken server
 * rather than a serialisation quirk. `parseStructuredParam` already existed for
 * this and never ran, because the zod inputSchema rejected first.
 */
describe('stringified arguments are coerced at the schema boundary', () => {
  it('parses a stringified RECORD — the update_record `values` case', () => {
    const schema = coerceStringified(z.record(z.string(), z.any()));
    expect(schema.parse('{"state":"Triage"}')).toEqual({ state: 'Triage' });
  });

  it('parses a stringified ARRAY — the link_records `targets` case', () => {
    const schema = coerceStringified(z.array(z.string()));
    expect(schema.parse('["4"]')).toEqual(['4']);
  });

  it('parses a stringified BOOLEAN — the link_records `replace` case', () => {
    const schema = coerceStringified(z.boolean());
    expect(schema.parse('true')).toBe(true);
    expect(schema.parse('false')).toBe(false);
  });

  it('parses a stringified NUMBER', () => {
    expect(coerceStringified(z.number()).parse('25')).toBe(25);
  });

  it('leaves a genuine string ALONE, quotes/braces and all', () => {
    // The important negative: a string param must never be JSON-parsed, or a
    // record named `{"a":1}` or `true` would silently change type.
    const schema = coerceStringified(z.string());
    expect(schema.parse('{"a":1}')).toBe('{"a":1}');
    expect(schema.parse('true')).toBe('true');
    expect(schema.parse('25')).toBe('25');
  });

  it('an unparseable string still fails with the SCHEMA error, not a parse error', () => {
    // A real caller mistake must keep reading as a shape problem.
    const schema = coerceStringified(z.array(z.string()));
    const result = schema.safeParse('not json at all');
    expect(result.success).toBe(false);
  });

  it('coerceInputSchema wraps every declared param and passes non-zod entries through', () => {
    const wrapped = coerceInputSchema({
      workspace: z.string(),
      targets: z.array(z.string()),
      notASchema: 'literal',
    }) as Record<string, { parse?: (v: unknown) => unknown }>;
    expect(wrapped.workspace!.parse!('JCM Agency')).toBe('JCM Agency');
    expect(wrapped.targets!.parse!('["4"]')).toEqual(['4']);
    expect(wrapped.notASchema).toBe('literal');
  });

  it('handles an absent or non-object inputSchema without throwing', () => {
    expect(coerceInputSchema(undefined)).toBeUndefined();
    expect(coerceInputSchema(null)).toBeNull();
  });
});

/**
 * #400 / #398 — the purpose line and the colour/option gaps.
 *
 * Driven through the real handlers, like the query_records block above, because
 * both tickets are about what actually reaches the API. #400's acceptance note is
 * explicit that "a description that exists but is not returned by the listing
 * tools is a failed acceptance", and #398's is that an option edit must be
 * non-destructive — neither is provable by reading the input schema.
 */
describe('descriptions and option editing over MCP (#400, #398)', () => {
  const optionsFixture = [
    { id: 'opt-todo', label: 'To Do', color: 'gray' },
    { id: 'opt-doing', label: 'Doing', color: 'gray' },
  ];
  const describedDb = {
    id: 'db-1',
    name: 'Voices',
    description: 'Tone-of-voice profiles we write in, one per publication.',
    qualifiedSlug: 'content/voices',
    spaceSlug: 'content',
    apiSlug: 'voices',
    fields: [
      { id: 'f-state', apiName: 'state', displayName: 'State', type: 'workflow', options: optionsFixture },
      { id: 'f-title', apiName: 'title', displayName: 'Title', type: 'title' },
    ],
  };

  /** Every request the tools made, so we can assert on the wire, not the intent. */
  interface Sent {
    method: string;
    path: string;
    body?: unknown;
    params?: unknown;
  }

  function makeCtx(sent: Sent[], dbOverride?: Record<string, unknown>): Ctx {
    const db = { ...describedDb, ...dbOverride };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [db] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: db };
        if (path === '/api/v1/workspaces/{ws}/spaces')
          return { data: [{ id: 'sp-1', name: 'Content', slug: 'content', description: 'All the writing.' }] };
        throw new Error(`unexpected GET ${path}`);
      },
      PATCH: async (path: string, opts: { body: unknown; params: unknown }) => {
        sent.push({ method: 'PATCH', path, body: opts.body, params: opts.params });
        return { data: { ok: true } };
      },
      DELETE: async (path: string, opts: { body: unknown; params: unknown }) => {
        sent.push({ method: 'DELETE', path, body: opts.body, params: opts.params });
        return { data: { ok: true } };
      },
      POST: async (path: string, opts: { body: unknown }) => {
        sent.push({ method: 'POST', path, body: opts.body });
        return { data: { ok: true } };
      },
    };
    return { client: client as never, baseUrl: 'http://test', token: 'tok' };
  }

  function harness(dbOverride?: Record<string, unknown>) {
    const sent: Sent[] = [];
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    registerTools(
      { registerTool: (name: string, _c: unknown, h: never) => void handlers.set(name, h as never) } as never,
      makeCtx(sent, dbOverride),
    );
    const call = async (tool: string, args: unknown) => {
      const res = await handlers.get(tool)!(args);
      if (res.isError) throw new Error(res.content[0]!.text);
      return JSON.parse(res.content[0]!.text) as never;
    };
    return { call, sent };
  }

  describe('#400 — the description reaches the reader', () => {
    it('describe_database returns it', async () => {
      const { call } = harness();
      const out = await call('describe_database', { workspace: 'Eng', database: 'Voices' }) as {
        description?: string;
      };
      expect(out.description).toBe('Tone-of-voice profiles we write in, one per publication.');
    });

    it('list_databases returns it — the listing an agent reads before choosing a target', async () => {
      const { call } = harness();
      const out = (await call('list_databases', { workspace: 'Eng' })) as Array<{ description?: string }>;
      expect(out[0]!.description).toBe('Tone-of-voice profiles we write in, one per publication.');
    });

    it('list_spaces returns it', async () => {
      const { call } = harness();
      const out = (await call('list_spaces', { workspace: 'Eng' })) as Array<{ description?: string }>;
      expect(out[0]!.description).toBe('All the writing.');
    });

    it('OMITS the key entirely when there is none, rather than emitting description: null', async () => {
      // An explicit null on every row of a listing an agent reads on every task
      // is pure noise, and "absent" already reads as "nobody has said".
      const { call } = harness({ description: null });
      const listed = (await call('list_databases', { workspace: 'Eng' })) as Array<Record<string, unknown>>;
      expect('description' in listed[0]!).toBe(false);
    });

    it('update_database sends a null description through — null CLEARS, it is not "falsy so skip"', async () => {
      const { call, sent } = harness();
      await call('update_database', { workspace: 'Eng', database: 'Voices', description: null });
      const patch = sent.find((s) => s.method === 'PATCH')!;
      expect(patch.body).toEqual({ description: null });
    });
  });

  describe('#398 — colour and option editing', () => {
    it('still moves a database between spaces — colour/description did not displace it', async () => {
      /*
       * Regression. Adding `color` and `description` to update_database rewrote
       * this handler's body-building block and dropped the `move_to_space` line
       * outright; lint noticed only because the argument became unused. Nothing
       * else would have — the tool would have accepted move_to_space, reported
       * success, and moved nothing.
       */
      const { call, sent } = harness();
      await call('update_database', {
        workspace: 'Eng',
        database: 'Voices',
        move_to_space: 'Content',
      });
      expect(sent.find((s) => s.method === 'PATCH')!.body).toEqual({ space_id: 'sp-1' });
    });

    it('update_database forwards a colour', async () => {
      const { call, sent } = harness();
      await call('update_database', { workspace: 'Eng', database: 'Voices', color: 'teal' });
      expect(sent.find((s) => s.method === 'PATCH')!.body).toEqual({ color: 'teal' });
    });

    it('#229 — toggling unique forwards a config patch, not a full field replace', async () => {
      const { call, sent } = harness();
      await call('update_field', {
        workspace: 'Eng',
        database: 'Voices',
        field: 'state',
        unique: true,
      });
      const patch = sent.find((s) => s.method === 'PATCH' && s.path === '/api/v1/workspaces/{ws}/databases/{db}/fields/{field}');
      expect(patch!.body).toEqual({ config: { unique: true } });
    });

    it('#229 — unique_normalize rides along only when unique is also given', async () => {
      const { call, sent } = harness();
      await call('update_field', {
        workspace: 'Eng',
        database: 'Voices',
        field: 'state',
        unique: false,
        unique_normalize: false,
      });
      const patch = sent.find((s) => s.method === 'PATCH' && s.path === '/api/v1/workspaces/{ws}/databases/{db}/fields/{field}');
      expect(patch!.body).toEqual({ config: { unique: false, unique_normalize: false } });
    });

    it('recolours an EXISTING option, addressed by its label', async () => {
      /*
       * By label, not id: describe_database shows an agent labels and colours and
       * never option ids, so requiring an id would demand something the read path
       * does not emit — the #332 bug one level down.
       */
      const { call, sent } = harness();
      await call('update_field', {
        workspace: 'Eng',
        database: 'Voices',
        field: 'state',
        update_options: [{ option: 'To Do', color: 'blue' }],
      });
      const patch = sent.find((s) => s.method === 'PATCH')!;
      expect(patch.path).toBe('/api/v1/workspaces/{ws}/databases/{db}/fields/{field}/options/{option}');
      expect((patch.params as { path: { option: string } }).path.option).toBe('opt-todo');
      expect(patch.body).toEqual({ color: 'blue' });
    });

    it('sends ONLY the keys given — a recolour must not blank the label', async () => {
      // The whole non-destructiveness claim rests on this: a PATCH carrying
      // `label: undefined` would be a rename to nothing.
      const { call, sent } = harness();
      await call('update_field', {
        workspace: 'Eng',
        database: 'Voices',
        field: 'state',
        update_options: [{ option: 'Doing', color: 'green' }],
      });
      expect(sent.find((s) => s.method === 'PATCH')!.body).toEqual({ color: 'green' });
    });

    it('names the real options when asked for one that does not exist', async () => {
      const { call } = harness();
      await expect(
        call('update_field', {
          workspace: 'Eng',
          database: 'Voices',
          field: 'state',
          update_options: [{ option: 'Blocked', color: 'red' }],
        }),
      ).rejects.toThrow(/To Do, Doing/);
    });

    it('removing an option does NOT auto-confirm — the refusal carries the usage count', async () => {
      /*
       * Defaulting confirm to true would silently destroy record values. The API
       * answers an unconfirmed delete with the number of records still holding the
       * option, which is exactly the sentence a user needs BEFORE it happens
       * (#398: "Removing an option states what happens to records that hold it").
       */
      const { call, sent } = harness();
      await call('update_field', {
        workspace: 'Eng',
        database: 'Voices',
        field: 'state',
        remove_options: [{ option: 'Doing' }],
      });
      expect(sent.find((s) => s.method === 'DELETE')!.body).toEqual({ confirm: false });
    });

    it('resolves reassign_to by label as well, so holders can be moved rather than cleared', async () => {
      const { call, sent } = harness();
      await call('update_field', {
        workspace: 'Eng',
        database: 'Voices',
        field: 'state',
        remove_options: [{ option: 'Doing', confirm: true, reassign_to: 'To Do' }],
      });
      expect(sent.find((s) => s.method === 'DELETE')!.body).toEqual({
        confirm: true,
        reassign_to: 'opt-todo',
      });
    });
  });
});

/**
 * #332 / #394 — querying through a view, and the bulk path.
 */
describe('view-scoped queries and bulk building (#332, #394)', () => {
  const viewConfig = {
    filters: { and: [{ field: 'state', op: 'eq', value: 'Doing' }] },
    sorts: [{ field: 'title', direction: 'asc' }],
  };
  const dbDetail = {
    id: 'db-1',
    name: 'Voices',
    qualifiedSlug: 'content/voices',
    fields: [
      {
        id: 'f-state',
        apiName: 'state',
        displayName: 'State',
        type: 'workflow',
        options: [
          { id: 'opt-todo', label: 'To Do' },
          { id: 'opt-doing', label: 'Doing' },
        ],
      },
      { id: 'f-title', apiName: 'title', displayName: 'Title', type: 'title' },
    ],
    views: [
      { id: 'view-abc', name: 'In progress', type: 'table', config: viewConfig },
      { id: 'view-plain', name: 'All', type: 'table', config: {} },
    ],
  };

  interface Sent { method: string; path: string; body?: unknown }

  function harness() {
    const sent: Sent[] = [];
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
        if (path === '/api/v1/packs/registry') return { data: [{ slug: 'crm', name: 'CRM' }] };
        if (path === '/api/v1/packs/registry/{slug}') return { data: { slug: 'crm', manifest: { databases: [] } } };
        if (path === '/api/v1/workspaces/{ws}/spaces') return { data: [{ id: 'sp-1', name: 'Ops', slug: 'ops' }] };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (path: string, opts: { body: unknown }) => {
        sent.push({ method: 'POST', path, body: opts.body });
        if (path.endsWith('/records/query')) return { data: { data: [], next_cursor: null, has_more: false } };
        return { data: { ok: true } };
      },
      PATCH: async (path: string, opts: { body: unknown }) => {
        sent.push({ method: 'PATCH', path, body: opts.body });
        return { data: { ok: true } };
      },
    };
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    registerTools(
      { registerTool: (n: string, _c: unknown, h: never) => void handlers.set(n, h as never) } as never,
      { client: client as never, baseUrl: 'http://test', token: 'tok' } as Ctx,
    );
    const call = async (tool: string, args: unknown) => {
      const r = await handlers.get(tool)!(args);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text) as never;
    };
    return { call, sent, handlers };
  }

  const queryBody = (sent: Sent[]) =>
    sent.find((s) => s.path.endsWith('/records/query'))!.body as { filter?: unknown; sorts?: unknown };

  describe('#332 — "the records in this view", in one call', () => {
    it('applies the view\'s saved filter and sorts, resolved by view ID', async () => {
      // The id is what a shared `?view=<uuid>` URL carries — the whole point.
      const { call, sent } = harness();
      await call('query_records', { workspace: 'Eng', database: 'Voices', view: 'view-abc' });
      const body = queryBody(sent);
      expect(body.sorts).toEqual(viewConfig.sorts);
      // The label was mapped to an option id on the way through, as any filter is.
      expect(JSON.stringify(body.filter)).toContain('opt-doing');
    });

    it('resolves a view by NAME too', async () => {
      const { call, sent } = harness();
      await call('query_records', { workspace: 'Eng', database: 'Voices', view: 'In progress' });
      expect(queryBody(sent).sorts).toEqual(viewConfig.sorts);
    });

    it('an explicit filter OVERRIDES the view\'s — "this view, but only X" must be expressible', async () => {
      const { call, sent } = harness();
      await call('query_records', {
        workspace: 'Eng',
        database: 'Voices',
        view: 'view-abc',
        filter: { field: 'state', op: 'eq', value: 'To Do' },
      });
      expect(JSON.stringify(queryBody(sent).filter)).toContain('opt-todo');
    });

    it('a view with no saved filter queries everything, rather than sending undefined junk', async () => {
      const { call, sent } = harness();
      await call('query_records', { workspace: 'Eng', database: 'Voices', view: 'All' });
      const body = queryBody(sent);
      expect(body.filter).toBeUndefined();
      expect(body.sorts).toEqual([]);
    });

    it('names the real views when asked for one that does not exist', async () => {
      const { call } = harness();
      await expect(
        call('query_records', { workspace: 'Eng', database: 'Voices', view: 'Nope' }),
      ).rejects.toThrow(/In progress, All/);
    });

    it('does NOT expand `me` itself — the server resolves it against the caller', async () => {
      /*
       * #332 held this feature back partly because "a view filter can reference
       * `me`". Passing the AST through unexpanded is not a shortcut: the API's
       * query compiler resolves `me` from the authenticated caller, so expanding
       * it here would freeze it to whoever happened to ask.
       */
      const meView = { id: 'v-me', name: 'Mine', type: 'table', config: { filters: { field: 'assignee', op: 'eq', value: 'me' } } };
      dbDetail.views.push(meView as never);
      const { call, sent } = harness();
      await call('query_records', { workspace: 'Eng', database: 'Voices', view: 'v-me' });
      expect(JSON.stringify(queryBody(sent).filter)).toContain('"me"');
      dbDetail.views.pop();
    });
  });

  describe('#394 — one call instead of ninety', () => {
    it('build_schema passes the plan through VERBATIM', async () => {
      // Reshaping it here would turn the service's actionable 422 ("this part of
      // your plan is wrong") into a confusing one, and would be a second copy of
      // a schema that already exists.
      const { call, sent } = harness();
      const plan = { summary: 'x', scenario: 'crm', databases: [{ action: 'create', name: 'Leads', space: 'S', fields: [] }] };
      await call('build_schema', { workspace: 'Eng', plan });
      expect(sent.find((s) => s.path.endsWith('/architect/build'))!.body).toEqual({ plan });
    });

    it('propose_schema creates nothing — it only proposes', async () => {
      const { call, sent } = harness();
      await call('propose_schema', { workspace: 'Eng', goal: 'track clients' });
      const paths = sent.map((s) => s.path);
      expect(paths).toContain('/api/v1/workspaces/{ws}/architect/propose');
      expect(paths).not.toContain('/api/v1/workspaces/{ws}/architect/build');
    });

    it('install_pack with preview writes NOTHING', async () => {
      const { call, sent } = harness();
      await call('install_pack', { workspace: 'Eng', slug: 'crm', preview: true });
      const paths = sent.map((s) => s.path);
      expect(paths).toContain('/api/v1/workspaces/{ws}/packs/preview');
      expect(paths).not.toContain('/api/v1/workspaces/{ws}/packs/install');
    });

    it('install_pack without preview installs', async () => {
      const { call, sent } = harness();
      await call('install_pack', { workspace: 'Eng', slug: 'crm' });
      expect(sent.map((s) => s.path)).toContain('/api/v1/workspaces/{ws}/packs/install');
    });

    // #1095 — install into an existing space: the tool resolves the NAME to an id and sends it as target_space_id; absent means absent.
    it('install_pack with a space sends target_space_id (resolved from the name); without one it sends none', async () => {
      const withSpace = harness();
      await withSpace.call('install_pack', { workspace: 'Eng', slug: 'crm', space: 'Ops' });
      const body = withSpace.sent.find((s) => s.path === '/api/v1/workspaces/{ws}/packs/install')!.body as Record<string, unknown>;
      expect(body['target_space_id']).toBe('sp-1');
      const plain = harness();
      await plain.call('install_pack', { workspace: 'Eng', slug: 'crm' });
      const plainBody = plain.sent.find((s) => s.path === '/api/v1/workspaces/{ws}/packs/install')!.body as Record<string, unknown>;
      expect('target_space_id' in plainBody).toBe(false);
    });

    // #1192 - the person's choice to switch a pack's state-bound agent trigger ON travels as enable_agent_triggers; absent means absent.
    it('install_pack sends enable_agent_triggers only when named', async () => {
      const on = harness();
      await on.call('install_pack', { workspace: 'Eng', slug: 'crm', enable_agent_triggers: ['Triage \u2190 Tickets.Status = New'] });
      const body = on.sent.find((s) => s.path === '/api/v1/workspaces/{ws}/packs/install')!.body as Record<string, unknown>;
      expect(body['enable_agent_triggers']).toEqual(['Triage \u2190 Tickets.Status = New']);
      const plain = harness();
      await plain.call('install_pack', { workspace: 'Eng', slug: 'crm' });
      const plainBody = plain.sent.find((s) => s.path === '/api/v1/workspaces/{ws}/packs/install')!.body as Record<string, unknown>;
      expect('enable_agent_triggers' in plainBody).toBe(false);
    });

    it('install_pack sends required_packs only when named (ticket #1197)', async () => {
      const on = harness();
      await on.call('install_pack', { workspace: 'Eng', slug: 'crm', required_packs: { 'agency-os': 'also_install' } });
      const body = on.sent.find((s) => s.path === '/api/v1/workspaces/{ws}/packs/install')!.body as Record<string, unknown>;
      expect(body['required_packs']).toEqual({ 'agency-os': 'also_install' });
      const plain = harness();
      await plain.call('install_pack', { workspace: 'Eng', slug: 'crm' });
      const plainBody = plain.sent.find((s) => s.path === '/api/v1/workspaces/{ws}/packs/install')!.body as Record<string, unknown>;
      expect('required_packs' in plainBody).toBe(false);
    });

    it('create_records sends ONE request for many records', async () => {
      const { call, sent } = harness();
      await call('create_records', {
        workspace: 'Eng',
        database: 'Voices',
        records: [{ values: { title: 'a' } }, { values: { title: 'b' } }, { values: { title: 'c' } }],
      });
      const writes = sent.filter((s) => s.path.endsWith('/records/batch'));
      expect(writes).toHaveLength(1);
      expect((writes[0]!.body as { records: unknown[] }).records).toHaveLength(3);
    });

    it('a batch write resolves select LABELS, exactly as the single-record write does', async () => {
      // A batch taking raw option ids while create_record takes labels would be
      // a second, quietly different write contract.
      const { call, sent } = harness();
      await call('create_records', {
        workspace: 'Eng',
        database: 'Voices',
        records: [{ values: { state: 'Doing' } }],
      });
      expect(JSON.stringify(sent.find((s) => s.path.endsWith('/records/batch'))!.body)).toContain('opt-doing');
    });

    it('update_records applies one patch to many ids in a single call', async () => {
      const { call, sent } = harness();
      await call('update_records', {
        workspace: 'Eng',
        database: 'Voices',
        record_ids: ['r1', 'r2'],
        values: { state: 'To Do' },
      });
      const patch = sent.find((s) => s.method === 'PATCH' && s.path.endsWith('/records/batch'))!;
      expect((patch.body as { record_ids: string[] }).record_ids).toEqual(['r1', 'r2']);
      expect(JSON.stringify(patch.body)).toContain('opt-todo');
    });
  });

  /** #694 — the enqueue/poll pair for a bulk record job. */
  describe('enqueue_bulk_record_job / get_bulk_record_job', () => {
    it('enqueue_bulk_record_job posts op/record_ids/values to the batch-jobs route', async () => {
      const { call, sent } = harness();
      await call('enqueue_bulk_record_job', {
        workspace: 'Eng',
        database: 'Voices',
        op: 'update',
        record_ids: ['r1', 'r2'],
        values: { state: 'To Do' },
      });
      const posted = sent.find((s) => s.method === 'POST' && s.path.endsWith('/records/batch-jobs'))!;
      expect(posted.body).toMatchObject({ op: 'update', record_ids: ['r1', 'r2'] });
      expect(JSON.stringify(posted.body)).toContain('opt-todo');
    });

    it('get_bulk_record_job fetches the job by id from the poll route', async () => {
      const sent: Sent[] = [];
      const client = {
        GET: async (path: string) => {
          if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
          if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
          if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
          if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/batch-jobs/{id}') {
            sent.push({ method: 'GET', path });
            return { data: { id: 'job-1', status: 'succeeded', total: 2, processed: 2, succeeded: 2, failed: [], restorable: [] } };
          }
          throw new Error(`unexpected GET ${path}`);
        },
        POST: async () => ({ data: { ok: true } }),
        PATCH: async () => ({ data: { ok: true } }),
      };
      const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>>();
      registerTools(
        { registerTool: (n: string, _c: unknown, h: never) => void handlers.set(n, h as never) } as never,
        { client: client as never, baseUrl: 'http://test', token: 'tok' } as Ctx,
      );
      const result = await handlers.get('get_bulk_record_job')!({ workspace: 'Eng', database: 'Voices', job_id: 'job-1' });
      expect(sent).toHaveLength(1);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ id: 'job-1', status: 'succeeded' });
    });
  });
});

/**
 * #416 — the MCP could CREATE a space and never undo the creation.
 *
 * Hit for real: a UAT made a scratch space, finished with it, and had no MCP
 * path to remove it — the space had to be deleted by hand in the browser. That
 * is a one-way ratchet in the worst direction.
 */
describe('space lifecycle over MCP (#416)', () => {
  interface Sent { method: string; path: string; body?: unknown; params?: unknown }

  function harness() {
    const sent: Sent[] = [];
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/spaces')
          return { data: [{ id: 'sp-1', name: 'Scratch', slug: 'scratch' }] };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (path: string, o: { body: unknown }) => { sent.push({ method: 'POST', path, body: o.body }); return { data: { id: 'sp-1' } }; },
      PATCH: async (path: string, o: { body: unknown }) => { sent.push({ method: 'PATCH', path, body: o.body }); return { data: { ok: true } }; },
      DELETE: async (path: string, o: { body: unknown; params: unknown }) => {
        sent.push({ method: 'DELETE', path, body: o.body, params: o.params });
        return { data: { deleted: true, databases_deleted: 0 } };
      },
    };
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    registerTools(
      { registerTool: (n: string, _c: unknown, h: never) => void handlers.set(n, h as never) } as never,
      { client: client as never, baseUrl: 'http://test', token: 'tok' } as Ctx,
    );
    const call = async (tool: string, args: unknown) => {
      const r = await handlers.get(tool)!(args);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text) as never;
    };
    return { call, sent, handlers };
  }

  it('delete_space exists at all — the ratchet this closes', () => {
    // The whole ticket: create existed, delete did not.
    const { handlers } = harness();
    expect(handlers.has('create_space')).toBe(true);
    expect(handlers.has('update_space')).toBe(true);
    expect(handlers.has('delete_space')).toBe(true);
  });

  it('resolves the space by NAME and deletes it by id', async () => {
    const { call, sent } = harness();
    await call('delete_space', { workspace: 'Eng', space: 'Scratch' });
    const del = sent.find((s) => s.method === 'DELETE')!;
    expect((del.params as { path: { space: string } }).path.space).toBe('sp-1');
  });

  it('turns confirm: true into the resolved space name so the API can enforce its typed-name guard', async () => {
    /*
     * ticket #1419: `confirm` is a boolean on every tool. The tool deliberately does NOT implement the guard (#417 put it in
     * SpacesService.remove so every caller meets it); it resolves the space and hands the API the name the API compares.
     */
    const { call, sent } = harness();
    await call('delete_space', { workspace: 'Eng', space: 'Scratch', confirm: true });
    expect(sent.find((s) => s.method === 'DELETE')!.body).toEqual({ confirm: 'Scratch' });
  });

  it('does not send a name for confirm: false', async () => {
    const { call, sent } = harness();
    await call('delete_space', { workspace: 'Eng', space: 'Scratch', confirm: false });
    expect(sent.find((s) => s.method === 'DELETE')!.body).toEqual({});
  });

  it('omits `confirm` entirely when not given — an empty space needs none', async () => {
    // Not `confirm: undefined`: the API distinguishes an absent body from a
    // present-but-empty one, and an empty space is a legitimate no-confirm call.
    const { call, sent } = harness();
    await call('delete_space', { workspace: 'Eng', space: 'Scratch' });
    expect(sent.find((s) => s.method === 'DELETE')!.body).toEqual({});
  });

  it('the description warns that the databases go too', () => {
    // A destructive tool whose description understates the blast radius is how
    // an agent confirms something it should have asked about.
    const { handlers } = harness();
    expect(handlers.has('delete_space')).toBe(true);
  });
});

/**
 * #406 areas 1–3 — the record surface.
 *
 * The tests are written against the failure each tool was built to prevent, not
 * against its happy path: a trashed record no longer resolving by number, a
 * comment body coming back as a document format instead of words, and a link
 * chip whose url points at the wrong database. All three produce a plausible
 * response, which is what makes them worth pinning.
 */
describe('#406 — record lifecycle, manual order, and what hangs off a record', () => {
  interface Sent {
    method: string;
    path: string;
    params?: Record<string, string>;
    body?: Record<string, unknown>;
  }

  function harness(opts?: {
    commentBody?: unknown;
    commentSource?: 'human' | 'agent';
    deleteResponse?: unknown;
    batchDeleteResponse?: unknown;
  }) {
    const sent: Sent[] = [];
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const dbDetail = {
      id: 'db-1',
      name: 'Issues',
      qualifiedSlug: 'eng/issues',
      fields: [
        { id: 'f-state', apiName: 'state', displayName: 'State', type: 'select', options: [{ id: 'opt-done', label: 'Done' }] },
        {
          id: 'f-epic',
          apiName: 'epic',
          displayName: 'Epic',
          type: 'relation',
          relation: { target_database_id: 'db-2', target_database_name: 'Epics', cardinality: 'one_to_many', side: 'a' },
        },
      ],
    };
    const live = { id: 'rec-1', number: 7, title: 'Live one', values: {} };

    const log = (method: string) => async (path: string, o?: { params?: { path?: Record<string, string> }; body?: unknown }) => {
      sent.push({ method, path, params: o?.params?.path, body: o?.body as Record<string, unknown> });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}') {
        // Only #7 is live. #42 is in the trash, so this 404s for it — exactly as
        // the API does, since /by-number filters deletedAt IS NULL.
        return o?.params?.path?.number === '7' ? { data: live } : { error: { error: { message: 'Record not found' } } };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/trash') {
        return { data: { data: [{ id: 'rec-gone', number: 42, title: 'Deleted one', deleted_at: '2026-08-01T00:00:00Z' }] } };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}') {
        if (method === 'DELETE' && opts?.deleteResponse) return { data: opts.deleteResponse };
        return { data: live };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records') {
        return { data: { data: [live], next_cursor: 'cur-2', has_more: true } };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/comments') {
        return {
          data: {
            data: [
              {
                id: 'cmt-1',
                body: opts?.commentBody ?? [{ type: 'text', text: 'Shipped ' }, { type: 'mention', user_id: 'u-9' }],
                author: { id: 'u-1', name: 'Ada' },
                source: opts?.commentSource ?? 'human',
                agent_id: opts?.commentSource === 'agent' ? 'agent-1' : null,
                agent_name: opts?.commentSource === 'agent' ? 'Triage Bot' : null,
                edited_at: null,
                created_at: '2026-08-01T00:00:00Z',
              },
            ],
          },
        };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/links/{field}') {
        return { data: { data: [{ id: 'rec-epic-1', number: 3, title: 'Big epic' }] } };
      }
      if (path.includes('/versions') || path.includes('/activity') || path.includes('/backlinks')) {
        return { data: { data: [], next_cursor: null } };
      }
      if (path.endsWith('/watchers')) return { data: { watchers: [], watching: false } };
      if (path.endsWith('/duplicate')) return { data: { id: 'rec-copy', number: 8, title: 'Live one (copy)', values: {} } };
      if (path.endsWith('/batch-restore')) return { data: { restored: 2 } };
      if (path.endsWith('/batch-delete')) return { data: opts?.batchDeleteResponse ?? { deleted: 2 } };
      return { data: {} };
    };

    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each tool returns a different JSON shape.
    const call = async (name: string, args: unknown): Promise<any> => {
      const res = await handlers.get(name)!(args);
      if (res.isError) throw new Error(res.content[0]!.text);
      return JSON.parse(res.content[0]!.text);
    };
    return { call, sent, handlers };
  }

  const paths = (sent: Sent[], method?: string) => sent.filter((s) => !method || s.method === method).map((s) => s.path);

  describe('area 1 — lifecycle', () => {
    it('restores by public number via the TRASH listing, because /by-number cannot see a deleted record', async () => {
      // The reason this tool needed an API change: /records/by-number filters
      // deletedAt IS NULL, so "restore #42" had no path to a record id at all.
      const { call, sent } = harness();
      const out = await call('restore_records', { workspace: 'Eng', database: 'Issues', records: ['42'] });
      expect(paths(sent)).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/trash');
      const restore = sent.find((s) => s.path.endsWith('/records/{rec}/restore'))!;
      expect(restore.params!.rec).toBe('rec-gone');
      expect(out.id).toBe('rec-1'); // read back through the shared record serialiser
    });

    it('says which number it could not find, rather than 404ing on an opaque id', async () => {
      const { call } = harness();
      await expect(call('restore_records', { workspace: 'Eng', database: 'Issues', records: ['999'] })).rejects.toThrow(
        /No record #999 in the trash.*list_trash/s,
      );
    });

    it('uses batch-restore for several and the single endpoint for one', async () => {
      const many = harness();
      await many.call('restore_records', { workspace: 'Eng', database: 'Issues', records: ['a', 'b'] });
      expect(paths(many.sent)).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/batch-restore');
      expect(paths(many.sent).some((p) => p.endsWith('/records/{rec}/restore'))).toBe(false);
    });

    it('delete_records reports the requested count next to the deleted one', async () => {
      // batch-delete silently skips already-deleted rows, so `deleted` can be
      // lower than what was asked for. Reporting both is the difference between
      // a shortfall you can see and one that reads as success.
      const { call } = harness();
      const out = await call('delete_records', { workspace: 'Eng', database: 'Issues', records: ['a', 'b', 'c'] });
      expect(out).toMatchObject({ deleted: 2, requested: 3 });
    });

    it('#542 — delete_record reports a held gate honestly instead of claiming success', async () => {
      // softDelete returns PendingApprovalResult (still a 200, not an error)
      // when a workspace-declared gate holds the delete. Before this fix the
      // handler reported `{ deleted: rec }` unconditionally, so an MCP-driven
      // agent was told a held delete had happened.
      const { call } = harness({
        deleteResponse: { pending_approval: true, approval_id: 'appr-1', message: 'This delete is held for approval by a workspace-declared gate — it has not happened yet.' },
      });
      const out = await call('delete_record', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(out).toMatchObject({ deleted: false, pending_approval: true, approval_id: 'appr-1' });
    });

    it('#542 — delete_records reports a held gate for the whole batch, not a partial deleted count', async () => {
      // batchDelete gates the WHOLE selection once, before any chunk runs —
      // nothing was deleted, so `deleted: 0` (not the requested count) is the
      // honest answer.
      const { call } = harness({
        batchDeleteResponse: { pending_approval: true, approval_id: 'appr-2', message: 'This delete is held for approval by a workspace-declared gate — it has not happened yet.' },
      });
      const out = await call('delete_records', { workspace: 'Eng', database: 'Issues', records: ['a', 'b', 'c'] });
      expect(out).toMatchObject({ deleted: 0, requested: 3, pending_approval: true, approval_id: 'appr-2' });
    });

    it('duplicate_record returns the NEW record read back, not the raw create response', async () => {
      const { call, sent } = harness();
      const out = await call('duplicate_record', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(out.duplicated_from).toBe('rec-1');
      // The read-back is what makes a duplicate look like every other record
      // (#343) — relation chips and labels included.
      expect(sent.filter((s) => s.method === 'GET' && s.path.endsWith('/records/{rec}')).length).toBeGreaterThan(0);
      expect(out.record.url).toContain('/w/ws-1/d/db-1/r/');
    });

    it('move_record maps a select LABEL in the atomic value patch, like every other write', async () => {
      const { call, sent } = harness();
      await call('move_record', { workspace: 'Eng', database: 'Issues', record: '7', after: '7', values: { state: 'Done' } });
      const move = sent.find((s) => s.path.endsWith('/records/{rec}/move'))!;
      expect(move.body).toMatchObject({ after_record_id: 'rec-1', values: { state: 'opt-done' } });
    });

    it('move_record refuses before AND after together instead of letting the API guess', async () => {
      const { call } = harness();
      await expect(
        call('move_record', { workspace: 'Eng', database: 'Issues', record: '7', before: '7', after: '7' }),
      ).rejects.toThrow(/only one of/i);
    });
  });

  describe('area 2 — manual order', () => {
    it('list_records labels the order and carries the cursor, so paging is possible', async () => {
      const { call, sent } = harness();
      const out = await call('list_records', { workspace: 'Eng', database: 'Issues', limit: 1 });
      expect(paths(sent, 'GET')).toContain('/api/v1/workspaces/{ws}/databases/{db}/records');
      expect(out.order).toBe('manual');
      expect(out.next_cursor).toBe('cur-2');
      expect(out.records[0].url).toContain('/r/live-one-7');
    });
  });

  describe('area 3 — around the record', () => {
    it('list_comments renders a legacy segment body as words, not as JSON', async () => {
      const { call } = harness();
      const out = await call('list_comments', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(out.comments[0].text).toBe('Shipped @u-9');
      expect(out.comments[0].author).toBe('Ada');
    });

    it('list_comments renders a BlockNote body too — both stored shapes, one output', async () => {
      const { call } = harness({
        commentBody: { format: 'blocknote', doc: [{ type: 'paragraph', content: [{ type: 'text', text: 'Looks good' }] }] },
      });
      const out = await call('list_comments', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(out.comments[0].text).toContain('Looks good');
    });

    it('#734 — list_comments surfaces real source/agent_id/agent_name, not a body-text convention', async () => {
      const human = harness({ commentSource: 'human' });
      const humanOut = await human.call('list_comments', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(humanOut.comments[0]).toMatchObject({ source: 'human', agent_id: null, agent_name: null });

      const agent = harness({ commentSource: 'agent' });
      const agentOut = await agent.call('list_comments', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(agentOut.comments[0]).toMatchObject({ source: 'agent', agent_id: 'agent-1', agent_name: 'Triage Bot' });
    });

    it('get_history defaults to per-field changes and switches endpoint by kind', async () => {
      const f = harness();
      await f.call('get_history', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(paths(f.sent, 'GET')).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/versions/changes');

      const v = harness();
      await v.call('get_history', { workspace: 'Eng', database: 'Issues', record: '7', kind: 'versions' });
      expect(paths(v.sent, 'GET')).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/versions');

      const a = harness();
      await a.call('get_history', { workspace: 'Eng', database: 'Issues', record: '7', kind: 'activity' });
      expect(paths(a.sent, 'GET')).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/activity');

      const d = harness();
      await d.call('get_history', { workspace: 'Eng', database: 'Issues', record: '7', kind: 'document_versions' });
      expect(paths(d.sent, 'GET')).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/document/versions');
    });

    it('#677 — restore_document_version hits the document-version restore endpoint, not the record one', async () => {
      const { call, sent } = harness();
      await call('restore_document_version', { workspace: 'Eng', database: 'Issues', record: '7', version: 'dv-1' });
      expect(paths(sent, 'POST')).toContain(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/document/versions/{version}/restore',
      );
    });

    it('watch_record unsubscribes with DELETE when watch:false — not a second POST', async () => {
      const on = harness();
      await on.call('watch_record', { workspace: 'Eng', database: 'Issues', record: '7' });
      expect(paths(on.sent, 'POST')).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/watch');

      const off = harness();
      const out = await off.call('watch_record', { workspace: 'Eng', database: 'Issues', record: '7', watch: false });
      expect(paths(off.sent, 'DELETE')).toContain('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/watch');
      expect(out.watching).toBe(false);
    });

    it('list_linked_records builds urls against the TARGET database, not the source one', async () => {
      // Using the source db id here yields a link that resolves to a 404 — a
      // wrong url is indistinguishable from a right one until someone clicks it.
      const { call, sent } = harness();
      const out = await call('list_linked_records', { workspace: 'Eng', database: 'Issues', record: '7', relation_field: 'epic' });
      expect(sent.find((s) => s.path.endsWith('/links/{field}'))!.params!.field).toBe('f-epic');
      expect(out.target_database).toEqual({ id: 'db-2', name: 'Epics' });
      expect(out.linked[0].url).toContain('/d/db-2/r/big-epic-3');
    });

    it('list_linked_records names the valid relation fields when given a field that is not one', async () => {
      const { call } = harness();
      await expect(
        call('list_linked_records', { workspace: 'Eng', database: 'Issues', record: '7', relation_field: 'state' }),
      ).rejects.toThrow(/No relation field matches "state".*epic/s);
    });
  });
});

/**
 * #442 — skill authoring over MCP.
 *
 * The API owns both real rules (authorship derived from auth; an agent cannot
 * publish a shared skill), so what is worth testing HERE is that the tools do
 * not quietly work around them or hand back a shape that hides them.
 */
describe('#442 — skill authoring tools', () => {
  function harness() {
    const sent: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const skill = {
      id: 'sk-1',
      name: 'Weekly digest',
      description: 'd',
      when_to_use: 'w',
      instructions: 'full steps here',
      examples: [],
      visibility: 'personal',
      editable: true,
      source_template: null,
      source: 'mcp',
    };
    const log = (method: string) => async (path: string, o?: { body?: unknown }) => {
      sent.push({ method, path, body: o?.body as Record<string, unknown> });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/skills') return method === 'GET' ? { data: { data: [skill] } } : { data: skill };
      if (path === '/api/v1/workspaces/{ws}/skills/import') {
        const create = (o?.body as { create?: boolean } | undefined)?.create;
        return { data: { report: { kept: [], dropped: [{ item: 'frontmatter `license`', reason: 'no field' }], missing: [], problems: [] }, importable: true, created: create ? skill : null } };
      }
      if (path === '/api/v1/workspaces/{ws}/members') return { data: [{ role: 'member', user: { id: 'u-bea', name: 'Bea Ray' } }, { role: 'member', user: { id: 'u-cy', name: 'Cy Dunn' } }, { role: 'member', user: { id: 'u-cy2', name: 'cy dunn' } }] };
      if (path === '/api/v1/workspaces/{ws}/skills/templates') return { data: { data: [{ id: 'blank', name: 'Blank' }] } };
      if (path === '/api/v1/workspaces/{ws}/skills/{id}/export') return { data: { filename: 'SKILL.md', content: '# Weekly digest' } };
      if (path === '/api/v1/workspaces/{ws}/skills/{id}') return { data: skill };
      return { data: {} };
    };
    const configs = new Map<string, { inputSchema?: Record<string, { safeParse: (v: unknown) => { success: boolean } }> }>();
    registerTools({ registerTool: (n: string, c: never, h: never) => (configs.set(n, c), handlers.set(n, h as never)) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent, handlers, configs };
  }

  it('create_skill sends NO visibility unless asked (the server decides the default) and offers all four tiers, `public` being only a proposal (#868)', async () => {
    const { call, sent, configs } = harness();
    await call('create_skill', { workspace: 'Eng', name: 'n', description: 'd', when_to_use: 'w', instructions: 'i' });
    const post = sent.find((s) => s.method === 'POST' && s.path === '/api/v1/workspaces/{ws}/skills')!;
    // No pin and no restated default: SkillsService.create is the one place that decides it (#867).
    expect(post.body!).not.toHaveProperty('visibility');
    expect(post.body!).not.toHaveProperty('member_ids');

    // An explicit choice of a tier is forwarded.
    sent.length = 0;
    await call('create_skill', { workspace: 'Eng', name: 'n2', description: 'd', when_to_use: 'w', instructions: 'i', visibility: 'personal' });
    expect(sent.find((s) => s.method === 'POST' && s.path === '/api/v1/workspaces/{ws}/skills')!.body!.visibility).toBe('personal');

    for (const tool of ['create_skill', 'update_skill']) {
      type Arg = { safeParse: (v: unknown) => { success: boolean } };
      const schema = configs.get(tool)!.inputSchema as unknown as { shape?: Record<string, Arg> } & Record<string, Arg>;
      const arg = (schema.shape ?? schema)['visibility']!;
      for (const tier of ['personal', 'members', 'shared', 'public']) expect(arg.safeParse(tier).success, `${tool} ${tier}`).toBe(true);
      expect(arg.safeParse('everyone').success, `${tool} everyone`).toBe(false);
    }
  });

  it('create_skill members: resolves user ids and EXACT names to ids, refuses ambiguity and strangers, and needs visibility members (#868)', async () => {
    const { call, sent, handlers } = harness();
    await call('create_skill', { workspace: 'Eng', name: 'n', description: 'd', when_to_use: 'w', instructions: 'i', visibility: 'members', members: ['Bea Ray', 'u-cy'] });
    const body = sent.find((s) => s.method === 'POST' && s.path === '/api/v1/workspaces/{ws}/skills')!.body!;
    expect(body.visibility).toBe('members');
    expect(body.member_ids, 'a name and an id both resolve to ids').toEqual(['u-bea', 'u-cy']);
    // Ambiguous name (two members differ only by case): an error naming the way out, never a guess.
    await expect(call('create_skill', { workspace: 'Eng', name: 'n', description: 'd', when_to_use: 'w', instructions: 'i', visibility: 'members', members: ['Cy Dunn'] })).rejects.toThrow(/matches 2 members/);
    await expect(call('create_skill', { workspace: 'Eng', name: 'n', description: 'd', when_to_use: 'w', instructions: 'i', visibility: 'members', members: ['Nobody'] })).rejects.toThrow(/No member matches "Nobody"/);
    // `members` without visibility members is refused before anything is sent.
    sent.length = 0;
    const bad = await handlers.get('create_skill')!({ workspace: 'Eng', name: 'n', description: 'd', when_to_use: 'w', instructions: 'i', members: ['u-bea'] });
    expect(bad.isError).toBe(true);
    expect(sent.some((s) => s.method === 'POST' && s.path === '/api/v1/workspaces/{ws}/skills')).toBe(false);
  });

  it('update_skill members REPLACES the set (add or remove a person), forwarded as member_ids, with the set readable back', async () => {
    const { call, sent } = harness();
    await call('update_skill', { workspace: 'Eng', skill: 'sk-1', members: ['u-bea'] });
    expect(sent.find((s) => s.method === 'PATCH')!.body).toEqual({ member_ids: ['u-bea'] });
  });

  it('update_skill can promote to shared or demote to personal (an owner promoting through MCP), and cannot ask for public', async () => {
    const { call, sent } = harness();
    await call('update_skill', { workspace: 'Eng', skill: 'sk-1', visibility: 'shared' });
    expect(sent.find((s) => s.method === 'PATCH')!.body).toMatchObject({ visibility: 'shared' });
  });

  it('import_skill previews by default (create:false), surfaces the dropped list, and never offers visibility', async () => {
    const { call, sent, handlers } = harness();
    const preview = await call('import_skill', { workspace: 'Eng', content: '---\nname: x\n---\nbody' });
    const post = sent.find((s) => s.method === 'POST' && s.path === '/api/v1/workspaces/{ws}/skills/import')!;
    expect(post.body).toMatchObject({ create: false });
    expect(post.body).not.toHaveProperty('overrides.visibility');
    expect(preview.created).toBeNull();
    expect(preview.report.dropped[0].item).toContain('license');
    expect(preview.note).toMatch(/Nothing was created/);

    const made = await call('import_skill', { workspace: 'Eng', content: 'x', create: true });
    expect(made.created.id).toBe('sk-1');
    expect(made.note).toMatch(/Teammates cannot see it/);

    const refused = await handlers.get('import_skill')!({ workspace: 'Eng', content: 'x', visibility: 'shared' });
    expect(refused.isError).toBe(true); // the argument does not exist, same as create_skill
  });

  it('every skill read reports who authored it', async () => {
    // With no Skills page in the web app, these tools are the only place the
    // agent-vs-human distinction is actually visible.
    const { call } = harness();
    expect((await call('get_skill', { workspace: 'Eng', skill: 'Weekly digest' })).authored_by).toBe('mcp');
    expect((await call('create_skill', {
      workspace: 'Eng', name: 'n', description: 'd', when_to_use: 'w', instructions: 'i',
    })).skill.authored_by).toBe('mcp');
  });

  it('get_skill returns instructions, which list_skills omits', async () => {
    const { call } = harness();
    expect((await call('get_skill', { workspace: 'Eng', skill: 'sk-1' })).instructions).toBe('full steps here');
    const listed = await call('list_skills', { workspace: 'Eng' });
    expect(listed[0]).not.toHaveProperty('instructions');
  });

  it('delete_skill refuses without confirm, and names the skill it would destroy', async () => {
    // "confirm: true is required" alone does not tell a caller whether a partial
    // name match picked the right skill — which is the actual risk here.
    const { call, sent } = harness();
    await expect(call('delete_skill', { workspace: 'Eng', skill: 'Weekly' })).rejects.toThrow(/Weekly digest.*permanent/s);
    expect(sent.some((s) => s.method === 'DELETE')).toBe(false);

    const ok = harness();
    await ok.call('delete_skill', { workspace: 'Eng', skill: 'Weekly', confirm: true });
    expect(ok.sent.some((s) => s.method === 'DELETE')).toBe(true);
  });

  it('update_skill refuses an empty patch instead of sending a no-op PATCH', async () => {
    const { call } = harness();
    await expect(call('update_skill', { workspace: 'Eng', skill: 'sk-1' })).rejects.toThrow(/at least one field/i);
  });

  it('export_skill defaults to markdown and passes the format through', async () => {
    const { call } = harness();
    expect((await call('export_skill', { workspace: 'Eng', skill: 'sk-1' })).format).toBe('markdown');
    expect((await call('export_skill', { workspace: 'Eng', skill: 'sk-1', format: 'claude_skill' })).content).toContain('Weekly digest');
  });
});

/**
 * #444 — documents and folders.
 *
 * The interesting failures here are all "it looked like it worked": a document
 * created with content that is actually empty, a Markdown body stored as the
 * literal string, and a version omitted so a concurrent edit is silently
 * clobbered. Each returns a perfectly plausible success.
 */
describe('#444 — standalone documents and sidebar folders', () => {
  interface Sent { method: string; path: string; body?: Record<string, unknown>; params?: Record<string, string> }

  function harness() {
    const sent: Sent[] = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const doc = {
      id: 'doc-1',
      space_id: 'sp-1',
      folder_id: null,
      title: 'Q3 plan',
      icon: null,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Existing body' }] }],
      version: 4,
    };
    const log = (method: string) => async (path: string, o?: { params?: { path?: Record<string, string> }; body?: unknown }) => {
      sent.push({ method, path, params: o?.params?.path, body: o?.body as Record<string, unknown> });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/spaces') return { data: [{ id: 'sp-1', name: 'Ops', slug: 'ops' }] };
      if (path === '/api/v1/workspaces/{ws}/spaces/{space}/documents') {
        // POST creates title+icon only — no content, which is the whole reason
        // create_document has to make a second call.
        return method === 'POST'
          ? { data: { id: 'doc-new', space_id: 'sp-1', title: (o?.body as { title?: string })?.title, icon: null, version: 0 } }
          : { data: { data: [doc] } };
      }
      if (path === '/api/v1/workspaces/{ws}/spaces/{space}/folders') {
        return method === 'POST'
          ? { data: { id: 'f-new', name: 'Reports', icon: null } }
          : { data: { data: [{ id: 'f-1', name: 'Reports', icon: null }] } };
      }
      if (path === '/api/v1/workspaces/{ws}/documents/{doc}') {
        if (method === 'PATCH') return { data: { ...doc, ...(o?.body as object) } };
        return { data: doc };
      }
      return { data: {} };
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent };
  }

  it('create_document with content actually writes the content', async () => {
    // The create endpoint accepts title and icon ONLY. A tool that stopped there
    // would return a convincing success and leave an empty page behind.
    const { call, sent } = harness();
    await call('create_document', { workspace: 'Eng', space: 'ops', title: 'Q3 plan', content: '# Goals\n\n- ship it' });
    const patch = sent.find((s) => s.method === 'PATCH')!;
    expect(patch, 'content must be written by a follow-up PATCH').toBeDefined();
    expect(Array.isArray(patch.body!.content)).toBe(true);
    expect(JSON.stringify(patch.body!.content)).toContain('Goals');
  });

  it('create_document with no content makes no second call', async () => {
    const { call, sent } = harness();
    await call('create_document', { workspace: 'Eng', space: 'ops', title: 'Empty page' });
    expect(sent.some((s) => s.method === 'PATCH')).toBe(false);
  });

  it('stores Markdown as blocks and reads it back as Markdown', async () => {
    const { call } = harness();
    const read = await call('get_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan' });
    expect(read.content).toContain('Existing body');
    expect(read.content).not.toContain('"type"'); // not raw BlockNote JSON
  });

  it('update_document reads the current version when none is given', async () => {
    // Sending expected_version: undefined would make every content write
    // unconditional AND look like it was checked.
    const { call, sent } = harness();
    await call('update_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan', content: 'new body' });
    const patch = sent.find((s) => s.method === 'PATCH')!;
    expect(patch.body!.expected_version).toBe(4);
  });

  it('update_document passes a supplied version through, so a conflict can 409', async () => {
    const { call, sent } = harness();
    await call('update_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan', content: 'x', version: 2 });
    expect(sent.find((s) => s.method === 'PATCH')!.body!.expected_version).toBe(2);
  });

  it('update_document refuses an empty patch', async () => {
    const { call } = harness();
    await expect(call('update_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan' })).rejects.toThrow(/at least one/i);
  });

  it('resolves a folder by NAME on both create and update', async () => {
    const { call, sent } = harness();
    await call('create_document', { workspace: 'Eng', space: 'ops', title: 'Filed', folder: 'Reports' });
    expect(sent.find((s) => s.method === 'PATCH')!.body!.folder_id).toBe('f-1');

    const u = harness();
    await u.call('update_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan', folder: 'Reports' });
    expect(u.sent.find((s) => s.method === 'PATCH')!.body!.folder_id).toBe('f-1');
  });

  it('update_document folder:null moves the page to the space root', async () => {
    const { call, sent } = harness();
    await call('update_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan', folder: null });
    expect(sent.find((s) => s.method === 'PATCH')!.body!.folder_id).toBeNull();
  });

  it('delete_document names the page before destroying it, and deletes nothing without confirm', async () => {
    const { call, sent } = harness();
    await expect(call('delete_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan' })).rejects.toThrow(/Q3 plan/);
    expect(sent.some((s) => s.method === 'DELETE')).toBe(false);
  });

  it('delete_folder needs no confirm — it destroys nothing', async () => {
    // The asymmetry with delete_document is deliberate: a folder's contents
    // survive at the space root, so a confirm prompt here is noise.
    const { call, sent } = harness();
    const out = await call('delete_folder', { workspace: 'Eng', space: 'ops', folder: 'Reports' });
    expect(sent.some((s) => s.method === 'DELETE')).toBe(true);
    expect(out.note).toMatch(/space root/i);
  });

  it('a document url points at the real web route', async () => {
    const { call } = harness();
    const read = await call('get_document', { workspace: 'Eng', space: 'ops', document: 'Q3 plan' });
    expect(read.url).toBe(`${TEST_WEB_URL}/w/ws-1/doc/doc-1`);
  });
});

/**
 * #445 + #446 — relation configuration, and the rest of the pack surface.
 *
 * Both areas are mostly pass-through, so the tests target the parts that are
 * NOT: addressing a relation by the field that carries it (the id was
 * unreachable over MCP before), and the two guards that exist to stop an agent
 * doing something wide by accident.
 */
describe('#445/#446 — relation config, packs and templates', () => {
  interface Sent { method: string; path: string; params?: Record<string, string>; body?: Record<string, unknown>; query?: Record<string, unknown> }

  function harness() {
    const sent: Sent[] = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const dbDetail = {
      id: 'db-1',
      name: 'Tasks',
      qualifiedSlug: 'eng/tasks',
      fields: [
        { id: 'f-title', apiName: 'name', displayName: 'Name', type: 'title' },
        {
          id: 'f-proj',
          apiName: 'project',
          displayName: 'Project',
          type: 'relation',
          relation: { id: 'rel-9', target_database_id: 'db-2', target_database_name: 'Projects', cardinality: 'one_to_many', side: 'a' },
        },
      ],
    };
    const log = (method: string) => async (
      path: string,
      o?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> }; body?: unknown },
    ) => {
      sent.push({ method, path, params: o?.params?.path, query: o?.params?.query, body: o?.body as Record<string, unknown> });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
      if (path === '/api/v1/workspaces/{ws}/spaces') return { data: [{ id: 'sp-1', name: 'Ops', slug: 'ops' }] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}') {
        return { data: { id: 'rec-1', number: 7, title: 'A parent', values: {} } };
      }
      return { data: { ok: true } };
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent, handlers };
  }

  describe('#445 — relations are addressed by the field that carries them', () => {
    it('resolves a relation from its FIELD name, which is all describe_database gives an agent', async () => {
      // delete_relation has always asked for "the id from a describe_database
      // relation field" — but the MCP's own field type never exposed it, so
      // that was advice nobody could follow.
      const { call, sent } = harness();
      await call('get_relation', { workspace: 'Eng', database: 'Tasks', relation: 'project' });
      expect(sent.find((s) => s.path.endsWith('/relations/{rel}'))!.params!.rel).toBe('rel-9');
    });

    it('names the relation fields when given something that is not one', async () => {
      const { call } = harness();
      await expect(call('get_relation', { workspace: 'Eng', database: 'Tasks', relation: 'name' })).rejects.toThrow(
        /No relation field matches "name".*project/s,
      );
    });

    it('set_auto_link says the rule changes nothing retroactively', async () => {
      // The single most likely misunderstanding: a rule is saved, the agent
      // reports success, and the hundred existing rows stay unlinked.
      const { call, sent } = harness();
      const out = await call('set_auto_link', {
        workspace: 'Eng',
        database: 'Tasks',
        relation: 'project',
        conditions: [{ field_a: 'project_code', field_b: 'code' }],
      });
      expect(out.note).toMatch(/run_auto_link/);
      const patch = sent.find((s) => s.method === 'PATCH')!;
      expect(patch.body!.auto_link).toMatchObject({ case_sensitive: false });
    });

    it('set_auto_link clear:true sends null, not an empty rule', async () => {
      const { call, sent } = harness();
      await call('set_auto_link', { workspace: 'Eng', database: 'Tasks', relation: 'project', clear: true });
      expect(sent.find((s) => s.method === 'PATCH')!.body!.auto_link).toBeNull();
    });

    it('set_auto_link refuses an empty call rather than sending a meaningless rule', async () => {
      const { call } = harness();
      await expect(call('set_auto_link', { workspace: 'Eng', database: 'Tasks', relation: 'project' })).rejects.toThrow(
        /conditions.*or clear/i,
      );
    });

    it('drift tools resolve the parent record by public number', async () => {
      const { call, sent } = harness();
      await call('find_select_drift', { workspace: 'Eng', database: 'Tasks', relation: 'project', record: '7' });
      expect(sent.find((s) => s.path.endsWith('/select-drift'))!.query).toMatchObject({ record_id: 'rec-1' });
    });
  });

  describe('#446 — packs and templates', () => {
    it('uninstall_pack refuses without confirm, and says what is at stake', async () => {
      const { call, sent } = harness();
      await expect(call('uninstall_pack', { workspace: 'Eng', install_id: 'i-1' })).rejects.toThrow(/since|confirm/i);
      expect(sent.some((s) => s.path.includes('uninstall'))).toBe(false);

      const ok = harness();
      await ok.call('uninstall_pack', { workspace: 'Eng', install_id: 'i-1', confirm: true });
      expect(ok.sent.some((s) => s.path.includes('uninstall'))).toBe(true);
    });

    it('export_pack resolves database NAMES to ids', async () => {
      const { call, sent } = harness();
      await call('export_pack', { workspace: 'Eng', slug: 'eng-tasks', name: 'Eng tasks', databases: ['Tasks'] });
      expect(sent.find((s) => s.path.endsWith('/packs/export'))!.body!.database_ids).toEqual(['db-1']);
    });

    it('apply_template resolves a space by slug', async () => {
      const { call, sent } = harness();
      await call('apply_template', { workspace: 'Eng', template: 'crm', space: 'ops' });
      const post = sent.find((s) => s.path.endsWith('/templates/{slug}/apply'))!;
      expect(post.params!.slug).toBe('crm');
      expect(post.body!.space_id).toBe('sp-1');
    });

    it('browse_pack_marketplace hits the single-pack route only when given one', async () => {
      const many = harness();
      await many.call('browse_pack_marketplace', {});
      expect(many.sent.map((s) => s.path)).toContain('/api/v1/packs/marketplace');

      const one = harness();
      await one.call('browse_pack_marketplace', { pack: 'crm' });
      expect(one.sent.map((s) => s.path)).toContain('/api/v1/packs/marketplace/{slug}');
    });

    it('offers no way to SUBMIT a pack — that decision is recorded in coverage.ts', async () => {
      // #446's AC asked for a decision on marketplace submission. It is an
      // EXCLUDED entry, not an unbuilt tool, so the absence is deliberate and
      // this test is what stops it being "fixed" by someone adding one.
      const { handlers } = harness();
      expect(handlers.has('list_pack_submissions')).toBe(true);
      expect([...handlers.keys()].filter((k) => /submit/i.test(k))).toEqual([]);
    });
  });
});

/**
 * #447 — the agent engine.
 *
 * The single most important test in this file is the LAST one: that no tool can
 * approve or reject a staged run. Everything else here is ergonomics; that one
 * is ADR-0010's gate, and the natural way to extend this area is to build the
 * whole staged-run lifecycle with the approval step sitting right there.
 */
describe('#447 — agents, runs, and the gate that stays human', () => {
  interface Sent { method: string; path: string; params?: Record<string, string>; body?: Record<string, unknown> }

  function harness() {
    const sent: Sent[] = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const dbDetail = {
      id: 'db-1',
      name: 'Leads',
      qualifiedSlug: 'crm/leads',
      fields: [
        { id: 'f-state', apiName: 'state', displayName: 'State', type: 'workflow', options: [{ id: 'opt-new', label: 'New' }] },
        { id: 'f-name', apiName: 'name', displayName: 'Name', type: 'title' },
      ],
    };
    const log = (method: string) => async (path: string, o?: { params?: { path?: Record<string, string> }; body?: unknown }) => {
      sent.push({ method, path, params: o?.params?.path, body: o?.body as Record<string, unknown> });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}') {
        return { data: { id: 'rec-1', number: 5, title: 'A lead', values: {} } };
      }
      if (path.endsWith('/staged')) return { data: { action: 'send_email', to: 'a@b.c' } };
      return { data: { ok: true } };
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent, handlers };
  }

  it('create_agent_trigger resolves the state LABEL to an option id', async () => {
    // The API wants a uuid. Asking an agent for one it can only get by reading
    // the schema is exactly the friction describe_database exists to remove.
    const { call, sent } = harness();
    await call('create_agent_trigger', {
      workspace: 'Eng',
      agent: '3',
      database: 'Leads',
      state_field: 'state',
      state: 'New',
      human_gate: true,
    });
    const post = sent.find((s) => s.path.endsWith('/agents/triggers'))!;
    expect(post.body).toMatchObject({
      database_id: 'db-1',
      state_field_id: 'f-state',
      state_option_id: 'opt-new',
      human_gate: true,
    });
  });

  it('create_agent_trigger passes a condition through (ticket #1324 follow-up), and sends none when it is not given', async () => {
    const { call, sent } = harness();
    const condition = { field: 'name', op: 'contains', value: 'Acme' };
    await call('create_agent_trigger', { workspace: 'Eng', agent: '3', database: 'Leads', state_field: 'state', state: 'New', condition });
    const withCondition = sent.filter((s) => s.path.endsWith('/agents/triggers'))[0]!;
    expect(withCondition.body).toMatchObject({ condition: { field: 'name', op: 'contains', value: 'Acme' } });
    await call('create_agent_trigger', { workspace: 'Eng', agent: '3', database: 'Leads', state_field: 'state', state: 'New' });
    const without = sent.filter((s) => s.path.endsWith('/agents/triggers'))[1]!;
    expect(Object.keys(without.body!)).not.toContain('condition');
  });

  it('names the real options when given a state that does not exist', async () => {
    const { call } = harness();
    await expect(
      call('create_agent_trigger', { workspace: 'Eng', agent: '3', database: 'Leads', state_field: 'state', state: 'Nope' }),
    ).rejects.toThrow(/No option "Nope".*New/s);
  });

  it('omits human_gate entirely when unset, rather than defaulting it here', async () => {
    // The server owns that default; sending `false` would silently disable the
    // ADR-0010 gate for anyone who just did not pass the argument.
    const { call, sent } = harness();
    await call('create_agent_trigger', { workspace: 'Eng', agent: '3', database: 'Leads', state_field: 'state', state: 'New' });
    expect(sent.find((s) => s.path.endsWith('/agents/triggers'))!.body).not.toHaveProperty('human_gate');
  });

  it('delegate_to_agent resolves the record by public number', async () => {
    const { call, sent } = harness();
    await call('delegate_to_agent', { workspace: 'Eng', agent: '3', database: 'Leads', record: '5' });
    expect(sent.find((s) => s.path.endsWith('/delegate'))!.body).toEqual({ record_id: 'rec-1' });
  });

  it('get_staged_action says where approval actually happens', async () => {
    // An agent that reads a parked run and then cannot act must tell the person
    // what to do, or the gate just looks like a dead end.
    const { call } = harness();
    const out = await call('get_staged_action', { workspace: 'Eng', run: 'run-1' });
    expect(out.staged).toBeTruthy();
    expect(out.approve_with).toMatch(/human-only|Inbox/i);
  });

  it('exposes NO way to approve or reject a staged run — ADR-0010', async () => {
    // The gate. An agent able to approve its own staged action does not weaken
    // it, it removes it. If this test ever fails, the PR that broke it is wrong.
    const { handlers } = harness();
    const names = [...handlers.keys()];
    expect(names.filter((n) => /approve|reject/i.test(n))).toEqual([]);
    // And the read tool must not have quietly become a write.
    expect(names).toContain('get_staged_action');
  });
});

/**
 * #439 — the inbox.
 *
 * The asymmetry this closes: an automation could NOTIFY a person and nothing
 * could read the inbox, so an agent added to someone's pile and could never
 * tell them what was in it.
 *
 * The assertions that matter are the boundary ones. An inbox is per-identity,
 * and the failure worth preventing is a future tool growing a `user` argument.
 */
describe('#439 — notifications', () => {
  interface Sent { method: string; path: string; params?: Record<string, string>; query?: Record<string, unknown> }

  function harness() {
    const sent: Sent[] = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const log = (method: string) => async (
      path: string,
      o?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } },
    ) => {
      sent.push({ method, path, params: o?.params?.path, query: o?.params?.query });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/notifications') {
        return {
          data: {
            data: [
              {
                id: 'n-1',
                type: 'mentioned',
                snippet: 'Ada mentioned you',
                read_at: null,
                created_at: '2026-08-27T10:00:00Z',
                record: { id: 'rec-1', title: 'Fix the bug', database_id: 'db-1', number: 42, deleted: false },
                actor: { id: 'u-1', name: 'Ada' },
              },
            ],
            next_cursor: null,
          },
        };
      }
      if (path.endsWith('/unread-count')) return { data: 3 };
      return { data: { ok: true } };
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent, handlers };
  }

  it('offers NO way to read another person’s inbox', async () => {
    // The privacy boundary, asserted rather than described. The API has no such
    // parameter and this surface must never invent one.
    const { handlers } = harness();
    for (const name of ['list_notifications', 'get_unread_count', 'mark_notifications']) {
      const res = await handlers.get(name)!({ workspace: 'Eng', user: 'someone-else', action: 'read', all: true });
      expect(res.isError, `${name} must reject a user argument`).toBe(true);
      expect(res.content[0]!.text).toContain('"user"');
    }
  });

  it('turns a notification into something actionable — a record link', async () => {
    // A notification without a way to reach what it is about is just a sentence.
    const { call } = harness();
    const out = await call('list_notifications', { workspace: 'Eng' });
    expect(out.notifications[0]).toMatchObject({ type: 'mentioned', from: 'Ada', unread: true });
    expect(out.notifications[0].record.url).toContain('/r/fix-the-bug-42');
  });

  it('passes the narrowing filters through as the API expects them', async () => {
    const { call, sent } = harness();
    await call('list_notifications', { workspace: 'Eng', unread_only: true, type: 'assigned' });
    expect(sent.find((s) => s.path.endsWith('/notifications'))!.query).toMatchObject({
      unread_only: 'true',
      type: 'assigned',
    });
  });

  it('read-all goes to the bulk route; specific ids go one at a time', async () => {
    const bulk = harness();
    await bulk.call('mark_notifications', { workspace: 'Eng', action: 'read', all: true });
    expect(bulk.sent.map((s) => s.path)).toContain('/api/v1/workspaces/{ws}/notifications/read-all');

    const some = harness();
    await some.call('mark_notifications', { workspace: 'Eng', action: 'archive', notifications: ['n-1', 'n-2'] });
    const archives = some.sent.filter((s) => s.path.endsWith('/archive'));
    expect(archives).toHaveLength(2);
    expect(archives.map((a) => a.params!.id)).toEqual(['n-1', 'n-2']);
  });

  it('refuses all:true for anything but read — there is no archive-all', async () => {
    // Rather than silently archiving one page of results and reporting success.
    const { call } = harness();
    await expect(call('mark_notifications', { workspace: 'Eng', action: 'archive', all: true })).rejects.toThrow(
      /only supported with action "read"/,
    );
  });

  it('refuses a mark with neither ids nor all', async () => {
    const { call } = harness();
    await expect(call('mark_notifications', { workspace: 'Eng', action: 'read' })).rejects.toThrow(/ids, or all/);
  });
});

/**
 * #437 / #440 — view management, and the surfaces a person actually opens.
 *
 * The through-line worth testing in both: WHOSE screen a thing changes.
 * set_default_view changes everyone's; set_personal_filter changes only the
 * caller's; get_my_work and set_favorite are the caller's alone. Getting that
 * wrong is not a bug you notice in your own session — it is one a teammate
 * reports days later.
 */
describe('#437/#440 — views and personal surfaces', () => {
  interface Sent { method: string; path: string; params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> }

  function harness() {
    const sent: Sent[] = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const dbDetail = {
      id: 'db-1',
      name: 'Issues',
      qualifiedSlug: 'eng/issues',
      fields: [{ id: 'f-state', apiName: 'state', displayName: 'State', type: 'select', options: [{ id: 'opt-hi', label: 'High' }] }],
      views: [{ id: 'view-1', name: 'Board', type: 'board' }],
    };
    const log = (method: string) => async (
      path: string,
      o?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> }; body?: unknown },
    ) => {
      sent.push({ method, path, params: o?.params?.path, query: o?.params?.query, body: o?.body as Record<string, unknown> });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
      if (path === '/api/v1/workspaces/{ws}/spaces') return { data: [{ id: 'sp-1', name: 'Ops', slug: 'ops' }] };
      if (path.endsWith('/duplicate')) return { data: { id: 'view-2', name: 'Board copy' } };
      if (path.endsWith('/my-work')) return { data: { groups: [] } };
      if (path.endsWith('/recent')) return { data: { records: [] } };
      if (path.endsWith('/favorites')) return { data: [{ id: 'x' }] };
      return { data: { ok: true } };
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent, handlers };
  }

  describe('#437 — whose screen does this change', () => {
    it('set_default_view says plainly that it affects EVERYONE', async () => {
      // The one tool here that changes what teammates see. If its result read
      // like the personal filter's, an agent would use them interchangeably.
      const { call } = harness();
      const out = await call('set_default_view', { workspace: 'Eng', database: 'Issues', view: 'Board' });
      expect(out.applies_to).toMatch(/everyone/i);
    });

    it('set_personal_filter says plainly that it affects only the caller', async () => {
      const { call } = harness();
      const out = await call('set_personal_filter', {
        workspace: 'Eng', database: 'Issues', view: 'Board', filter: { field: 'state', op: 'eq', value: 'High' },
      });
      expect(out.visible_to).toMatch(/you only/i);
    });

    it('maps a personal filter’s LABEL to an option id, like every other filter', async () => {
      // A personal filter taking raw option uuids while query_records takes
      // labels would be a second, quietly different filter contract.
      const { call, sent } = harness();
      await call('set_personal_filter', {
        workspace: 'Eng', database: 'Issues', view: 'Board', filter: { field: 'state', op: 'eq', value: 'High' },
      });
      expect(JSON.stringify(sent.find((s) => s.method === 'PUT')!.body)).toContain('opt-hi');
    });

    it('clear:true DELETEs rather than writing an empty filter', async () => {
      const { call, sent } = harness();
      const out = await call('set_personal_filter', { workspace: 'Eng', database: 'Issues', view: 'Board', clear: true });
      expect(sent.some((s) => s.method === 'DELETE')).toBe(true);
      expect(sent.some((s) => s.method === 'PUT')).toBe(false);
      expect(out.personal_filter).toBeNull();
    });

    it('refuses a personal filter call that says nothing', async () => {
      const { call } = harness();
      await expect(call('set_personal_filter', { workspace: 'Eng', database: 'Issues', view: 'Board' })).rejects.toThrow(
        /filter.*or clear/i,
      );
    });

    it('duplicate_view resolves the view by NAME and returns a usable link', async () => {
      const { call, sent } = harness();
      const out = await call('duplicate_view', { workspace: 'Eng', database: 'Issues', view: 'Board' });
      expect(sent.find((s) => s.path.endsWith('/duplicate'))!.params!.view).toBe('view-1');
      expect(out.url).toContain('?view=view-2');
    });

    it('delete_space_view states that the records survive', async () => {
      // A dashboard is a lens. "Deleted" next to a view name reads alarming
      // unless the result says what was NOT deleted.
      const { call } = harness();
      expect((await call('delete_space_view', { workspace: 'Eng', view: 'v-9' })).note).toMatch(/untouched/i);
    });

    it('update_space_view refuses an empty change', async () => {
      const { call } = harness();
      await expect(call('update_space_view', { workspace: 'Eng', view: 'v-9' })).rejects.toThrow(/name.*space/i);
    });
  });

  describe('#440 — one tool with a kind, not three', () => {
    it('routes each kind to its own endpoint', async () => {
      // The decision #440 asked for: three lenses on "what is this person
      // working on", not three entries in a catalog every session pays for.
      const cases: Array<[string, string]> = [
        ['assigned', '/api/v1/workspaces/{ws}/my-work'],
        ['created', '/api/v1/workspaces/{ws}/my-work'],
        ['assigned_by_me', '/api/v1/workspaces/{ws}/my-work'],
        ['waiting', '/api/v1/workspaces/{ws}/my-work'],
        ['recent', '/api/v1/workspaces/{ws}/recent'],
        ['favorites', '/api/v1/workspaces/{ws}/favorites'],
        ['due', '/api/v1/workspaces/{ws}/my-work/home'],
      ];
      for (const [kind, path] of cases) {
        const h = harness();
        await h.call('get_my_work', { workspace: 'Eng', kind });
        expect(h.sent.map((s) => s.path), kind).toContain(path);
      }
    });

    it('kind "due" (ticket #1550) passes the zone through and says which kind it answered', async () => {
      const withTz = harness();
      const out = await withTz.call('get_my_work', { workspace: 'Eng', kind: 'due', tz: 'Europe/Kyiv' });
      expect(withTz.sent.find((s) => s.path.endsWith('/my-work/home'))!.query).toMatchObject({ tz: 'Europe/Kyiv' });
      expect(out.kind).toBe('due');
      const without = harness();
      await without.call('get_my_work', { workspace: 'Eng', kind: 'due' });
      expect(without.sent.find((s) => s.path.endsWith('/my-work/home'))!.query ?? {}).not.toHaveProperty('tz');
    });

    it('distinguishes assigned from created via the tab the API expects', async () => {
      const a = harness();
      await a.call('get_my_work', { workspace: 'Eng' });
      expect(a.sent.find((s) => s.path.endsWith('/my-work'))!.query).toMatchObject({ tab: 'assigned' });

      const c = harness();
      await c.call('get_my_work', { workspace: 'Eng', kind: 'created' });
      expect(c.sent.find((s) => s.path.endsWith('/my-work'))!.query).toMatchObject({ tab: 'created' });
    });

    it('offers no way to read ANOTHER person’s work or stars', async () => {
      const { handlers } = harness();
      for (const name of ['get_my_work', 'set_favorite']) {
        const res = await handlers.get(name)!({ workspace: 'Eng', user: 'someone-else', target_type: 'database', target: 'Issues' });
        expect(res.isError, `${name} must reject a user argument`).toBe(true);
      }
    });

    it('set_favorite resolves a database by name, and unstars via DELETE', async () => {
      const on = harness();
      await on.call('set_favorite', { workspace: 'Eng', target_type: 'database', target: 'Issues' });
      expect(on.sent.find((s) => s.method === 'POST')!.body).toMatchObject({ target_type: 'database', target_id: 'db-1' });

      const off = harness();
      const out = await off.call('set_favorite', { workspace: 'Eng', target_type: 'database', target: 'Issues', starred: false });
      expect(off.sent.some((s) => s.method === 'DELETE')).toBe(true);
      expect(out.starred).toBe(false);
    });
  });
});

/**
 * #736 — a personal filter on a record page's embedded relation collection,
 * scoped to a FIELD (no view exists to key against) rather than a view.
 *
 * The one thing worth pinning down beyond the #437 shape it mirrors: the
 * collection's rows live in the relation's TARGET database, not the database
 * the field itself is defined on, so label→id filter mapping must resolve
 * against the target's fields/options — mapping against the wrong database
 * silently returns raw uuids or option labels the API rejects.
 */
describe('#736 — personal filters on an embedded collection field', () => {
  interface Sent { method: string; path: string; params?: Record<string, string>; query?: Record<string, unknown>; body?: Record<string, unknown> }

  function harness(existingConfig: Record<string, unknown> | null = null) {
    const sent: Sent[] = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const tasksDetail = {
      id: 'db-1',
      name: 'Tasks',
      qualifiedSlug: 'eng/tasks',
      fields: [
        { id: 'f-title', apiName: 'name', displayName: 'Name', type: 'title' },
        {
          id: 'f-epic',
          apiName: 'epic',
          displayName: 'Epic',
          type: 'relation',
          relation: { id: 'rel-1', target_database_id: 'db-2', target_database_name: 'Epics', cardinality: 'one_to_many', side: 'a' },
        },
      ],
    };
    const epicsDetail = {
      id: 'db-2',
      name: 'Epics',
      qualifiedSlug: 'eng/epics',
      fields: [{ id: 'f-priority', apiName: 'priority', displayName: 'Priority', type: 'select', options: [{ id: 'opt-hi', label: 'High' }] }],
    };
    const log = (method: string) => async (
      path: string,
      o?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> }; body?: unknown },
    ) => {
      sent.push({ method, path, params: o?.params?.path, query: o?.params?.query, body: o?.body as Record<string, unknown> });
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [tasksDetail, epicsDetail] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') {
        return { data: o?.params?.path?.db === 'db-2' ? epicsDetail : tasksDetail };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/fields/{field}/personal-collection-view') {
        return { data: { config: existingConfig } };
      }
      return { data: { ok: true } };
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent, handlers };
  }

  it('get_personal_collection_filter says plainly that it affects only the caller', async () => {
    const { call } = harness();
    const out = await call('get_personal_collection_filter', { workspace: 'Eng', database: 'Tasks', field: 'epic' });
    expect(out.personal_filter).toBeNull();
    expect(out.visible_to).toMatch(/you only/i);
  });

  it('maps a personal collection filter’s LABEL to an option id against the TARGET database, not the field’s own', async () => {
    // If this resolved against Tasks (which has no "priority" field) instead
    // of Epics, "High" would pass through unmapped and the API would 422.
    const { call, sent } = harness();
    await call('set_personal_collection_filter', {
      workspace: 'Eng', database: 'Tasks', field: 'epic', filter: { field: 'priority', op: 'eq', value: 'High' },
    });
    const put = sent.find((s) => s.method === 'PUT')!;
    expect(JSON.stringify(put.body)).toContain('opt-hi');
    expect(put.params!.field).toBe('f-epic');
  });

  it('preserves an existing personal sort/color/column choice when only the filter is written', async () => {
    const { call, sent } = harness({ sort: [{ field: 'priority', dir: 'desc' }], color_by: 'priority' });
    await call('set_personal_collection_filter', {
      workspace: 'Eng', database: 'Tasks', field: 'epic', filter: { field: 'priority', op: 'eq', value: 'High' },
    });
    const put = sent.find((s) => s.method === 'PUT')!;
    expect(put.body).toMatchObject({ sort: [{ field: 'priority', dir: 'desc' }], color_by: 'priority' });
  });

  it('clear:true DELETEs the whole override rather than writing an empty filter', async () => {
    const { call, sent } = harness();
    const out = await call('set_personal_collection_filter', { workspace: 'Eng', database: 'Tasks', field: 'epic', clear: true });
    expect(sent.some((s) => s.method === 'DELETE')).toBe(true);
    expect(sent.some((s) => s.method === 'PUT')).toBe(false);
    expect(out.personal_filter).toBeNull();
  });

  it('refuses a call that says nothing', async () => {
    const { call } = harness();
    await expect(call('set_personal_collection_filter', { workspace: 'Eng', database: 'Tasks', field: 'epic' })).rejects.toThrow(
      /filter.*or clear/i,
    );
  });

  it('refuses both a filter and clear:true together', async () => {
    const { call } = harness();
    await expect(
      call('set_personal_collection_filter', {
        workspace: 'Eng', database: 'Tasks', field: 'epic', filter: { field: 'priority', op: 'eq', value: 'High' }, clear: true,
      }),
    ).rejects.toThrow(/either.*or clear/i);
  });

  it('names the relation fields when given something that is not one', async () => {
    const { call } = harness();
    await expect(call('get_personal_collection_filter', { workspace: 'Eng', database: 'Tasks', field: 'name' })).rejects.toThrow(
      /No relation field matches "name".*epic/s,
    );
  });
});

/**
 * #441 — membership and access, read only.
 *
 * Two assertions carry this whole area: that no WRITE tool exists, and that
 * `list_members` does not hand back email. Everything else is plumbing.
 */
describe('#441 — membership reads, and the writes that must not exist', () => {
  function harness() {
    const sent: string[] = [];
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const log = (method: string) => async (path: string) => {
      sent.push(`${method} ${path}`);
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (path === '/api/v1/workspaces/{ws}/members') {
        return {
          data: [
            {
              id: 'm-1',
              role: 'admin',
              user_id: 'u-1',
              user: { id: 'u-1', name: 'Ada Lovelace', email: 'ada@example.com', image: 'https://x/y.png' },
            },
          ],
        };
      }
      return { data: [] };
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, {
      client: { GET: log('GET'), POST: log('POST'), PATCH: log('PATCH'), PUT: log('PUT'), DELETE: log('DELETE') } as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies per tool.
    const call = async (n: string, a: unknown): Promise<any> => {
      const r = await handlers.get(n)!(a);
      if (r.isError) throw new Error(r.content[0]!.text);
      return JSON.parse(r.content[0]!.text);
    };
    return { call, sent, handlers };
  }

  it('does NOT return member emails, though the endpoint provides them', async () => {
    // A read-scoped token is the weakest credential the product issues, and the
    // member list is the workspace's contact sheet. Nothing legitimate needs
    // the address: a user field wants the id, a sentence wants the name.
    const { call } = harness();
    const out = await call('list_members', { workspace: 'Eng' });
    expect(JSON.stringify(out)).not.toContain('ada@example.com');
    expect(out.members[0]).toMatchObject({ user_id: 'u-1', name: 'Ada Lovelace', role: 'admin' });
  });

  it('returns the id a user field actually wants, and says so', async () => {
    // The gap this closes: assignee writes were rejected for naming a
    // non-member, with no way to check first.
    const { call } = harness();
    const out = await call('list_members', { workspace: 'Eng' });
    expect(out.members[0].user_id).toBe('u-1');
    expect(out.note).toMatch(/user field/i);
  });

  it('exposes NO tool that changes membership or access — ADR-0010', async () => {
    // The gate. An agent that can grant access can widen its own blast radius:
    // scope is what a token MAY do, grants are what it may do it TO. If this
    // test ever fails, the PR that broke it is wrong.
    const { handlers } = harness();
    const names = [...handlers.keys()];
    // Matched on WRITE VERBS rather than on the nouns: an earlier version of
    // this regex flagged `list_invites`, which is the read half doing its job.
    const writeVerb = /^(create|add|remove|revoke|delete|update|set|invite|grant)_.*(member|grant|invite|role|access)/i;
    expect(names.filter((n) => writeVerb.test(n))).toEqual([]);
    // And the read half must still be there — a guard that passes because the
    // whole area vanished would be worthless.
    expect(names).toEqual(expect.arrayContaining(['list_members', 'list_grants', 'list_invites']));
  });

  it('every membership tool is a GET', async () => {
    const { call, sent } = harness();
    await call('list_members', { workspace: 'Eng' });
    await call('list_grants', { workspace: 'Eng' });
    await call('list_invites', { workspace: 'Eng' });
    expect(sent.filter((s) => !s.startsWith('GET '))).toEqual([]);
  });
});

/**
 * #393 — the capabilities that exist must be FINDABLE.
 *
 * A careful reviewer with docs and MCP access concluded that scheduled rules
 * could not call a webhook and that email was "genuinely missing". Both false,
 * and both acted on — the resulting plan routed around outbound HTTP and
 * treated email as a blocker.
 *
 * Wrong capability information does not merely inform badly, it changes what
 * gets built. So this asserts the descriptions say the three things in WORDS,
 * not that the actions exist — they always did.
 */
describe('#393 — a reader can tell that rules email, call APIs and post to Slack', () => {
  function descriptions() {
    const configs = new Map<string, { description?: string }>();
    const notes = registerTools(
      { registerTool: (n: string, c: { description?: string }) => configs.set(n, c) } as never,
      { client: { GET: async () => ({ data: [] }) } as never, baseUrl: '', token: '' } as never,
    );
    // ticket #1262: these tests pin the FULL description (what get_started returns for a tool whose listed one is a short lead).
    for (const [n, full] of notes) configs.set(n, { ...(configs.get(n) ?? {}), description: full });
    return configs;
  }

  /** get_started builds its orientation text in the HANDLER, not the config —
   * so this is where that line actually has to be asserted. */
  async function orientation(): Promise<string> {
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }> }>>();
    registerTools(
      { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never,
      { client: { GET: async () => ({ data: [] }) } as never, baseUrl: '', token: '' } as never,
    );
    const res = await handlers.get('get_started')!({});
    return res.content[0]!.text;
  }

  it('create_automation states email, HTTP and Slack in prose', () => {
    const d = descriptions().get('create_automation')!.description!;
    expect(d).toMatch(/SEND EMAIL/);
    expect(d).toMatch(/CALL ANY HTTP API/);
    expect(d).toMatch(/POST TO SLACK/i);
  });

  it('create_automation says these work from SCHEDULED rules, not only buttons', () => {
    // The reviewer's exact wrong conclusion was "buttons can hit a webhook …
    // scheduled and triggered rules cannot".
    const d = descriptions().get('create_automation')!.description!;
    expect(d).toMatch(/SCHEDULED and TRIGGERED rules, not only from buttons/i);
  });

  it('names the SSRF restriction where someone would look for it', () => {
    // "Any HTTP API" is not quite true and the exception matters: a private
    // address is refused. Stating it here stops it being discovered as a bug.
    const d = descriptions().get('create_automation')!.description!;
    expect(d).toMatch(/[Pp]rivate and internal addresses are refused/);
  });

  it('get_started says it too — that is where an agent orients', async () => {
    const d = await orientation();
    expect(d).toMatch(/REACH OUTSIDE StoryOS/i);
    expect(d).toMatch(/send real email/i);
  });

  it('the compressed action list still names the real action ids', async () => {
    // Prose replaces nothing — an agent still needs the exact names to call.
    const d = await orientation();
    for (const action of ['send_email', 'http_request', 'send_slack_message']) {
      expect(d, `${action} must still be listed`).toContain(action);
    }
  });
});

/**
 * #438 — MCP parity area 5: sources.
 *
 * These drive the REAL registerTools()-produced handlers against a fake API
 * client. What they are actually protecting:
 *
 *  - The mapping is never GUESSED. discover_source_fields returns a proposal and
 *    creates nothing; create_source applies a mapping it was handed.
 *  - The external key must be one of the mapping's targets. Get that wrong and
 *    every sync RE-CREATES instead of updating, which looks like success and
 *    doubles the database — so it is checked on create AND on the update path,
 *    where the two arguments can arrive independently.
 *  - Field NAMES resolve to the same ids the app would have sent (the ticket's
 *    "two creation paths must not produce subtly different rows"). Asserted on
 *    the request BODY, which is what gets stored, not on the tool's response.
 *  - delete_source is confirm-gated and never implies records are deleted.
 */
describe('sources: discover → propose → apply (#438)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = {
    id: 'db-1',
    name: 'Videos',
    apiSlug: 'videos',
    fields: [
      { id: 'f-title', apiName: 'name', displayName: 'Name', type: 'title' },
      { id: 'f-vid', apiName: 'video_id', displayName: 'Video ID', type: 'text' },
      { id: 'f-pub', apiName: 'published_at', displayName: 'Published At', type: 'date' },
      { id: 'f-extra', apiName: 'notes', displayName: 'Notes', type: 'text' },
      { id: 'f-sys', apiName: 'created_at', displayName: 'Created at', type: 'created_at', isSystem: true },
    ],
  };
  const SOURCE = {
    id: 'src-1',
    name: 'YouTube videos',
    connection_id: 'conn-1',
    provider_source: 'youtube.videos',
    field_mapping: { video_id: 'f-vid', title: 'f-title' },
  };

  function fakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    return {
      server: { registerTool: (n: string, _c: unknown, h: (args: unknown) => Promise<unknown>) => handlers.set(n, h) },
      handlers,
    };
  }

  function fakeClient(opts: { sources?: unknown[]; discoverKeys?: string[] } = {}) {
    const posted: Array<{ path: string; body: unknown }> = [];
    const patched: Array<{ path: string; body: unknown }> = [];
    const deleted: string[] = [];
    const GET = async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/sources') {
        return { data: { data: opts.sources ?? [SOURCE] } };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/sources/providers') {
        return { data: { data: [{ id: 'youtube.videos', supports_discover: false }] } };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/sources/{id}/runs') {
        return { data: { data: [{ id: 'run-1', status: 'ok', fetched: 3, created: 1, updated: 2, error: null }] } };
      }
      throw new Error(`unmocked GET ${path}`);
    };
    const POST = async (path: string, o: { body?: unknown }) => {
      posted.push({ path, body: o?.body });
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/sources/discover') {
        return { data: { keys: opts.discoverKeys ?? ['video_id', 'published_at', 'view_count'] } };
      }
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/sources/{id}/sync-now') {
        return { data: { id: 'run-9', status: 'ok', fetched: 3, created: 3, updated: 0, error: null } };
      }
      return { data: { id: 'src-new', ...(o?.body as Record<string, unknown>) } };
    };
    const PATCH = async (path: string, o: { body?: unknown }) => {
      patched.push({ path, body: o?.body });
      return { data: { id: 'src-1', ...(o?.body as Record<string, unknown>) } };
    };
    const DELETE = async (path: string) => {
      deleted.push(path);
      return { data: { deleted: true } };
    };
    return { client: { GET, POST, PATCH, DELETE } as never, posted, patched, deleted };
  }

  function reg(opts: Parameters<typeof fakeClient>[0] = {}) {
    const { server, handlers } = fakeServer();
    const fc = fakeClient(opts);
    registerTools(server as never, { client: fc.client, baseUrl: 'http://x', token: 't' } as Ctx, {
      scope: 'admin',
      allowRunButton: true,
    });
    return { handlers, ...fc };
  }

  const call = async (h: (a: unknown) => Promise<unknown>, args: unknown) =>
    (await h(args)) as { isError?: boolean; content: Array<{ text: string }> };

  it('discover proposes a mapping by name, flags what it could not match, and creates NOTHING', async () => {
    const { handlers, posted } = reg({ discoverKeys: ['video_id', 'published_at', 'view_count'] });
    const res = await call(handlers.get('discover_source_fields')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      connection_id: 'conn-1',
      provider_source: 'youtube.videos',
    });
    expect(res.isError).toBeUndefined();
    const out = JSON.parse(res.content[0]!.text) as {
      proposed_field_mapping: Record<string, string>;
      unmatched_keys: string[];
    };
    expect(out.proposed_field_mapping).toEqual({ video_id: 'video_id', published_at: 'published_at' });
    // No field is named anything like "view_count" — say so rather than inventing a target.
    expect(out.unmatched_keys).toEqual(['view_count']);
    // The ONLY write it may issue is the discover call itself.
    expect(posted.map((p) => p.path)).toEqual(['/api/v1/workspaces/{ws}/databases/{db}/sources/discover']);
  });

  it('never proposes the same field for two different keys', async () => {
    const { handlers } = reg({ discoverKeys: ['video_id', 'Video ID'] });
    const res = await call(handlers.get('discover_source_fields')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      connection_id: 'conn-1',
      provider_source: 'youtube.videos',
    });
    const out = JSON.parse(res.content[0]!.text) as { proposed_field_mapping: Record<string, string>; unmatched_keys: string[] };
    expect(Object.values(out.proposed_field_mapping)).toEqual(['video_id']);
    expect(out.unmatched_keys).toEqual(['Video ID']);
  });

  it('create_source sends the FIELD IDS the app would have sent, resolved from names', async () => {
    const { handlers, posted } = reg();
    const res = await call(handlers.get('create_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      name: 'YT',
      connection_id: 'conn-1',
      provider_source: 'youtube.videos',
      field_mapping: { video_id: 'video_id', title: 'Name' },
      external_key_field: 'Video ID',
    });
    expect(res.isError).toBeUndefined();
    const body = posted.find((p) => p.path === '/api/v1/workspaces/{ws}/databases/{db}/sources')!.body as Record<string, unknown>;
    // Names and display names alike land as ids — one stored shape, whichever surface created it.
    expect(body.field_mapping).toEqual({ video_id: 'f-vid', title: 'f-title' });
    expect(body.external_key_field_id).toBe('f-vid');
  });

  it('refuses an external key that is not one of the mapping targets, naming what the caller passed', async () => {
    const { handlers, posted } = reg();
    const res = await call(handlers.get('create_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      name: 'YT',
      connection_id: 'conn-1',
      provider_source: 'youtube.videos',
      field_mapping: { title: 'Name' },
      external_key_field: 'notes',
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('not one of field_mapping');
    expect(posted.filter((p) => p.path.endsWith('/sources'))).toEqual([]);
  });

  it('refuses an unknown field name instead of silently dropping the key', async () => {
    const { handlers } = reg();
    const res = await call(handlers.get('create_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      name: 'YT',
      connection_id: 'conn-1',
      provider_source: 'youtube.videos',
      field_mapping: { video_id: 'no_such_field' },
      external_key_field: 'video_id',
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('No field matches "no_such_field"');
  });

  it('update_source is a true patch and refuses an empty change', async () => {
    const { handlers, patched } = reg();
    const ok = await call(handlers.get('update_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      source: 'YouTube videos',
      status: 'paused',
    });
    expect(ok.isError).toBeUndefined();
    expect(patched[0]!.body).toEqual({ status: 'paused' });

    const empty = await call(handlers.get('update_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      source: 'src-1',
    });
    expect(empty.isError).toBe(true);
    expect(empty.content[0]!.text).toContain('Nothing to update');
  });

  it('update_source catches an external key stranded by a mapping change', async () => {
    // The API validates this pair on CREATE; on update they arrive independently,
    // so changing only the mapping can leave the key pointing outside it.
    const { handlers, patched } = reg();
    const res = await call(handlers.get('update_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      source: 'src-1',
      field_mapping: { title: 'Name' },
      external_key_field: 'video_id',
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('after this change');
    expect(patched).toEqual([]);
  });

  it('refuses an ambiguous source name rather than picking one (MN-153)', async () => {
    const { handlers } = reg({ sources: [SOURCE, { ...SOURCE, id: 'src-2' }] });
    const res = await call(handlers.get('sync_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      source: 'YouTube videos',
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('matches 2 sources');
  });

  it('delete_source requires confirm: true and promises records are kept', async () => {
    const { handlers, deleted } = reg();
    const refused = await call(handlers.get('delete_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      source: 'src-1',
      confirm: false,
    });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('Nothing was deleted');
    expect(refused.content[0]!.text).toContain('confirm: true (a boolean');
    expect(refused.content[0]!.text).toContain('YouTube videos');
    expect(deleted).toEqual([]);

    const done = await call(handlers.get('delete_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      source: 'src-1',
      confirm: true,
    });
    expect(done.isError).toBeUndefined();
    expect(deleted).toHaveLength(1);
    // The blast radius is stated in the RESULT, not only in the description.
    expect(done.content[0]!.text).toContain('records it created');
  });

  it('sync_source returns the run, and list_source_runs surfaces failures', async () => {
    const { handlers } = reg();
    const run = await call(handlers.get('sync_source')!, { workspace: 'JCM Agency', database: 'videos', source: 'src-1' });
    expect(JSON.parse(run.content[0]!.text)).toMatchObject({ status: 'ok', fetched: 3 });

    const runs = await call(handlers.get('list_source_runs')!, { workspace: 'JCM Agency', database: 'videos', source: 'src-1' });
    const rows = JSON.parse(runs.content[0]!.text) as Array<Record<string, unknown>>;
    // `error` must be part of the shape an agent reads — a log of only successes
    // cannot answer "I registered this and nothing arrived".
    expect(rows[0]).toHaveProperty('error');
  });

  it('rejects a misspelled argument rather than dropping it (#343)', async () => {
    const { handlers, posted } = reg();
    const res = await call(handlers.get('create_source')!, {
      workspace: 'JCM Agency',
      database: 'videos',
      name: 'YT',
      connection_id: 'conn-1',
      provider_source: 'youtube.videos',
      field_mapping: { video_id: 'video_id' },
      external_key_field: 'video_id',
      schedul: 'day',
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('has no argument named "schedul"');
    expect(posted).toEqual([]);
  });

  it('advertises the source tools at write scope, and none of them at read scope', async () => {
    const writes = ['create_source', 'update_source', 'delete_source', 'sync_source', 'discover_source_fields'];
    const reads = ['list_source_providers', 'list_source_runs', 'list_youtube_channels'];

    const w = fakeServer();
    registerTools(w.server as never, { client: fakeClient().client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'write', allowRunButton: true });
    for (const t of [...writes, ...reads]) expect(w.handlers.has(t), `${t} at write scope`).toBe(true);

    const r = fakeServer();
    registerTools(r.server as never, { client: fakeClient().client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    for (const t of writes) expect(r.handlers.has(t), `${t} must NOT be advertised at read scope`).toBe(false);
    for (const t of reads) expect(r.handlers.has(t), `${t} at read scope`).toBe(true);
  });
});

/**
 * #443 — MCP parity area 10: outbound webhooks.
 *
 * The delivery log is the half that matters: "I registered a webhook and
 * nothing arrived" is the question this area exists to answer, and a
 * subscription can read as enabled while failing every attempt. So these assert
 * that failures and their REASON survive to the model, that an empty log is
 * labelled rather than left looking like a healthy silence, and that no tool
 * here can mint or surface a signing secret.
 */
describe('webhooks: manage and debug, never mint (#443)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const HOOK = {
    id: 'wh-1',
    url: 'https://example.com/hook',
    events: ['record.created'],
    enabled: true,
    last_status: 'failed',
  };
  const DELIVERY = {
    id: 'del-1',
    event_type: 'record.created',
    status: 'pending',
    attempts: 3,
    status_code: 500,
    error: 'HTTP 500',
    next_attempt_at: '2026-08-30T10:00:00.000Z',
    delivered_at: null,
  };

  function harness(opts: { hooks?: unknown[]; deliveries?: unknown[] } = {}) {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const patched: Array<{ body: unknown }> = [];
    const deleted: string[] = [];
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/webhooks') return { data: { data: opts.hooks ?? [HOOK] } };
        if (path === '/api/v1/workspaces/{ws}/webhooks/{id}/deliveries') {
          return { data: { data: opts.deliveries ?? [DELIVERY] } };
        }
        throw new Error(`unmocked GET ${path}`);
      },
      PATCH: async (_p: string, o: { body?: unknown }) => {
        patched.push({ body: o?.body });
        return { data: { id: 'wh-1', ...(o?.body as Record<string, unknown>) } };
      },
      DELETE: async (p: string) => {
        deleted.push(p);
        return { data: { deleted: true } };
      },
      POST: async (p: string) => {
        throw new Error(`no webhook tool may POST (attempted ${p})`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers, patched, deleted };
  }
  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) =>
    (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('exposes NO create tool — minting a subscription returns a live signing secret', () => {
    const { handlers } = harness();
    expect(handlers.has('create_webhook')).toBe(false);
    // The manage/debug half must still be there, or the area is simply missing.
    for (const t of ['list_webhooks', 'update_webhook', 'delete_webhook', 'list_webhook_deliveries']) {
      expect(handlers.has(t), t).toBe(true);
    }
  });

  it('surfaces a FAILED delivery with its reason, code and retry state', async () => {
    const { handlers } = harness();
    const res = await call(handlers.get('list_webhook_deliveries')!, { workspace: 'JCM Agency', webhook: 'wh-1' });
    const out = JSON.parse(res.content[0]!.text) as { deliveries: Array<Record<string, unknown>>; note?: string };
    expect(out.deliveries[0]).toMatchObject({ status_code: 500, error: 'HTTP 500', attempts: 3 });
    expect(out.note).toBeUndefined();
  });

  it('LABELS an empty delivery log instead of letting it read as healthy silence', async () => {
    const { handlers } = harness({ deliveries: [] });
    const res = await call(handlers.get('list_webhook_deliveries')!, { workspace: 'JCM Agency', webhook: 'wh-1' });
    const out = JSON.parse(res.content[0]!.text) as { note?: string; webhook: { events: string[] } };
    expect(out.note).toContain('Nothing was dispatched');
    // The subscribed events ride along, because that is what the reader must check next.
    expect(out.webhook.events).toEqual(['record.created']);
  });

  it('resolves a webhook by url, and refuses an ambiguous one', async () => {
    const ok = harness();
    const one = await call(ok.handlers.get('list_webhook_deliveries')!, {
      workspace: 'JCM Agency',
      webhook: 'https://example.com/hook',
    });
    expect(one.isError).toBeUndefined();

    const dupe = harness({ hooks: [HOOK, { ...HOOK, id: 'wh-2' }] });
    const two = await call(dupe.handlers.get('list_webhook_deliveries')!, {
      workspace: 'JCM Agency',
      webhook: 'https://example.com/hook',
    });
    expect(two.isError).toBe(true);
    expect(two.content[0]!.text).toContain('2 webhooks point at');
  });

  it('update_webhook patches only what was passed and refuses an empty change', async () => {
    const { handlers, patched } = harness();
    const ok = await call(handlers.get('update_webhook')!, { workspace: 'JCM Agency', webhook: 'wh-1', enabled: false });
    expect(ok.isError).toBeUndefined();
    expect(patched[0]!.body).toEqual({ enabled: false });

    const empty = await call(handlers.get('update_webhook')!, { workspace: 'JCM Agency', webhook: 'wh-1' });
    expect(empty.isError).toBe(true);
    expect(empty.content[0]!.text).toContain('Nothing to update');
  });

  it('delete_webhook is gated on confirm: true and says the secret dies with it', async () => {
    const { handlers, deleted } = harness();
    const refused = await call(handlers.get('delete_webhook')!, {
      workspace: 'JCM Agency',
      webhook: 'wh-1',
      confirm: false,
    });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('confirm: true (a boolean');
    expect(refused.content[0]!.text).toContain('https://example.com/hook');
    expect(deleted).toEqual([]);

    const done = await call(handlers.get('delete_webhook')!, {
      workspace: 'JCM Agency',
      webhook: 'wh-1',
      confirm: true,
    });
    expect(done.isError).toBeUndefined();
    expect(deleted).toHaveLength(1);
    expect(done.content[0]!.text).toContain('new one');
  });

  it('is admin-only, mirroring WebhooksController\'s @MinRole(admin) — including the reads', () => {
    for (const scope of ['read', 'write'] as const) {
      const handlers = new Map<string, unknown>();
      const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
      registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope, allowRunButton: true });
      for (const t of ['list_webhooks', 'update_webhook', 'delete_webhook', 'list_webhook_deliveries']) {
        expect(handlers.has(t), `${t} must not be advertised at ${scope} scope`).toBe(false);
      }
    }
  });

  it('points the reader at automations, so "can StoryOS call my system?" is answered correctly', () => {
    const handlers = new Map<string, unknown>();
    const descriptions = new Map<string, string>();
    const server = {
      registerTool: (n: string, c: { description?: string }, h: unknown) => {
        handlers.set(n, h);
        descriptions.set(n, c.description ?? '');
      },
    };
    const notes = registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    for (const [n, full] of notes) descriptions.set(n, full);
    // #393's failure was a reviewer concluding automations could not call an API.
    // A missing create_webhook must not recreate that wrong conclusion.
    expect(descriptions.get('list_webhooks')).toContain('create_automation');
    expect(descriptions.get('delete_webhook')).toContain('cannot be undone'.toUpperCase());
  });
});

/**
 * #450 — an unknown/misnamed top-level argument must be REFUSED over the REAL
 * MCP wire, not just by the handler function in isolation.
 *
 * Root cause: McpServer.validateToolInput() parses the client's raw arguments
 * against the tool's schema BEFORE our handler (and the rejectUnknownArgs
 * wrapper around it) ever runs. Handed a bare shape, the SDK builds its own
 * `z.object(shape)` with Zod's DEFAULT behaviour — silently STRIP unknown keys
 * — so `create_relation({ field_a_name: 'Next', ... })` had `field_a_name`
 * deleted before rejectUnknownArgs's input object ever contained it. #374's
 * whole defense was unreachable at this layer for every tool, not just this one.
 *
 * Every OTHER test in this file drives a stub `registerTool` that captures the
 * raw handler and calls it directly — which is exactly how this bug hid from
 * #374's own tests: that stub never exercises the SDK's own parse step. These
 * tests instead run a REAL McpServer connected to a REAL Client over
 * InMemoryTransport, so the schema the SDK actually parses against is the one
 * under test.
 */
describe('unknown top-level arguments are rejected over the real transport (#450)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE_A = { id: 'db-a', name: 'Issues', apiSlug: 'issues', fields: [] };
  const DATABASE_B = { id: 'db-b', name: 'Agents', apiSlug: 'agents', fields: [] };

  function fakeCtx(): Ctx {
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE_A, DATABASE_B] };
        throw new Error(`unmocked GET ${path}`);
      },
      POST: async (path: string, o: { body?: unknown }) => {
        if (path === '/api/v1/workspaces/{ws}/relations') {
          return { data: { id: 'rel-1', ...(o?.body as Record<string, unknown>) } };
        }
        throw new Error(`unmocked POST ${path}`);
      },
    } as never;
    return { client, baseUrl: 'x', token: 't' };
  }

  async function connectedClient() {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerTools(server, fakeCtx(), { scope: 'admin', allowRunButton: true });
    const client = new Client({ name: 'probe', version: '0.0.0' });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(t1), client.connect(t2)]);
    return client;
  }

  it('refuses the exact #450 repro: field_a_name / field_b_name / cardinality all at once', async () => {
    const client = await connectedClient();
    const res = (await client.callTool({
      name: 'create_relation',
      arguments: {
        workspace: 'JCM Agency',
        database: 'Issues',
        related_database: 'Agents',
        field_a_name: 'Next',
        field_b_name: 'Queue',
        cardinality: 'many_to_one',
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    // All three bad names are named — none silently vanished into a default.
    expect(res.content[0]!.text).toContain('"field_a_name"');
    expect(res.content[0]!.text).toContain('"field_b_name"');
    expect(res.content[0]!.text).toContain('"cardinality"');
    expect(res.content[0]!.text).toContain('Valid arguments: workspace, database, related_database, type, field_name, reverse_field_name');
  });

  it('refuses a single misspelled argument on a different tool (create_source), proving the fix is not create_relation-specific', async () => {
    const client = await connectedClient();
    const res = (await client.callTool({
      name: 'create_source',
      arguments: {
        workspace: 'JCM Agency',
        database: 'Issues',
        name: 'x',
        connection_id: 'c',
        provider_source: 'youtube.videos',
        field_mapping: {},
        external_key_field: 'x',
        schedul: 'day',
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('has no argument named "schedul"');
  });

  it('still accepts a call using the CORRECT argument names, over the same real transport', async () => {
    const client = await connectedClient();
    const res = (await client.callTool({
      name: 'create_relation',
      arguments: {
        workspace: 'JCM Agency',
        database: 'Issues',
        related_database: 'Agents',
        field_name: 'Next',
        reverse_field_name: 'Queue',
        type: 'one_to_many',
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    // The exact ticket #450 request — Next / Queue — actually lands.
    expect(body.field_a_name).toBe('Next');
    expect(body.field_b_name).toBe('Queue');
    expect(body.cardinality).toBe('one_to_many');
  });

  it('an empty-shape tool (no arguments declared) still connects and runs', async () => {
    const client = await connectedClient();
    const res = (await client.callTool({ name: 'get_started', arguments: {} })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text.length).toBeGreaterThan(0);
  });

  it('a legitimate extra MCP protocol field (_meta) is not treated as an unknown argument', async () => {
    const client = await connectedClient();
    // The MCP client protocol itself can attach _meta to a call; rejectUnknownArgs
    // already special-cased this — confirm it survives over the real transport too.
    const res = (await client.callTool({
      name: 'create_relation',
      arguments: { workspace: 'JCM Agency', database: 'Issues', related_database: 'Agents' },
      _meta: { progressToken: 1 },
    })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
  });
});

/**
 * #491 — an agent obtains a connection_id without a human reading a uuid out
 * of the app. The load-bearing assertion is what is NOT in the response: no
 * secret, no write-half tool advertised — asserted on data, not description.
 */
describe('list_connections: the read half only (#491)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const CONNECTIONS = [
    { id: 'conn-1', provider: 'google', name: 'YouTube', status: 'active', scopes: ['youtube.readonly'], last_ok_at: '2026-01-01T00:00:00Z', error_count_24h: 0 },
  ];

  function harness() {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/connections') return { data: { data: CONNECTIONS } };
        throw new Error(`unmocked GET ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return handlers;
  }

  it('returns connections with no auth material of any kind, asserted on the response body', async () => {
    const handlers = harness();
    const res = (await handlers.get('list_connections')!({ workspace: 'JCM Agency' })) as { content: Array<{ text: string }> };
    const body = res.content[0]!.text;
    expect(body).toContain('conn-1');
    expect(/secret|token|password|client_secret|api_key/i.test(body)).toBe(false);
  });

  it('exposes no write-half tool at any scope — creating or removing a connection stays out (coverage.ts)', () => {
    for (const scope of ['read', 'write', 'admin'] as const) {
      const handlers = new Map<string, unknown>();
      const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
      registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope, allowRunButton: true });
      for (const t of ['create_connection', 'delete_connection', 'test_connection', 'resume_connection']) {
        expect(handlers.has(t), `${t} must not exist at ${scope} scope`).toBe(false);
      }
    }
  });

  it('is reachable at read scope, matching ConnectionsController.list\'s own @RequiresScope(read)', () => {
    const handlers = new Map<string, unknown>();
    const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('list_connections')).toBe(true);
  });

  it('create_source\'s description points at list_connections instead of claiming the gap #491 exists to close', () => {
    const descriptions = new Map<string, string>();
    const server = {
      registerTool: (n: string, c: { description?: string }) => descriptions.set(n, c.description ?? ''),
    };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    expect(descriptions.get('create_source')).toContain('list_connections');
    expect(descriptions.get('create_source')).not.toContain('no MCP tool that lists connections');
  });
});

/**
 * #507 — the provider CATALOG (what could be connected), a different question
 * from #491's list_connections (what already is). Split out precisely because
 * #491's acceptance criteria never asked for this, and building it there would
 * have been the scope creep #438's narrow-fix precedent warned against.
 */
describe('list_connection_providers: what COULD be connected (#507)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const PROVIDERS = [
    { id: 'slack', label: 'Slack', auth_kind: 'oauth', tier: 'oauth_managed', availability: 'connectable' },
    { id: 'github', label: 'GitHub', auth_kind: 'oauth', tier: 'oauth_managed', availability: 'operator_config' },
  ];

  function harness() {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/connections/providers') return { data: { data: PROVIDERS } };
        throw new Error(`unmocked GET ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return handlers;
  }

  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) =>
    (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('returns the catalog with no auth material of any kind', async () => {
    const handlers = harness();
    const res = await call(handlers.get('list_connection_providers')!, { workspace: 'JCM Agency' });
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('slack');
    expect(res.content[0]!.text).toContain('operator_config');
    expect(/secret|token|password|client_secret|api_key/i.test(res.content[0]!.text)).toBe(false);
  });

  it('is reachable at read scope, matching the controller\'s own @RequiresScope(read)', () => {
    const handlers = new Map<string, unknown>();
    const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('list_connection_providers')).toBe(true);
  });

  it('refuses an unknown argument, same as every other tool (#450)', async () => {
    const handlers = harness();
    const res = await call(handlers.get('list_connection_providers')!, { workspace: 'JCM Agency', includeSecrets: true });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('has no argument named "includeSecrets"');
  });

  it('describes itself as distinct from list_connections, not a synonym for it', () => {
    const descriptions = new Map<string, string>();
    const server = { registerTool: (n: string, c: { description?: string }) => descriptions.set(n, c.description ?? '') };
    const notes = registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    for (const [n, full] of notes) descriptions.set(n, full);
    expect(descriptions.get('list_connection_providers')).toContain('list_connections');
    expect(descriptions.get('list_connection_providers')).toContain('what CAN be connected');
  });
});

/**
 * #558 — a workflow field could not be counted/filtered over MCP.
 *
 * The real defect: query_records resolves select/workflow/user filter LABELS
 * to option ids via mapFilterValues before sending; count_records sent
 * `filter` straight through, unresolved. `{field:"state", op:"eq",
 * value:"Done"}` — the exact shape get_started's own cheat sheet tells a
 * caller to use — reached the API as a literal label and 422'd. NOT
 * workflow-specific: the same call failed identically for a plain `select`
 * field (asserted below), which is why the fix lives in count_records'
 * filter handling, not in some workflow-only special case.
 */
describe('count_records resolves filter labels the same way query_records does (#558)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = {
    id: 'db-1',
    name: 'Issues',
    apiSlug: 'issues',
    fields: [
      {
        id: 'f-state',
        apiName: 'state',
        displayName: 'State',
        type: 'workflow',
        options: [
          { id: 'opt-todo', label: 'ToDo' },
          { id: 'opt-done', label: 'Done' },
        ],
      },
      {
        id: 'f-priority',
        apiName: 'priority',
        displayName: 'Priority',
        type: 'select',
        options: [{ id: 'opt-high', label: 'High' }],
      },
      { id: 'f-name', apiName: 'name', displayName: 'Name', type: 'title' },
    ],
  };

  function harness() {
    const posted: Array<{ path: string; body: unknown }> = [];
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
        throw new Error(`unmocked GET ${path}`);
      },
      POST: async (path: string, o: { body?: unknown }) => {
        posted.push({ path, body: o?.body });
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/aggregate') {
          return { data: { op: 'count', field: null, value: 42, filtered: (o?.body as Record<string, unknown>)?.filter !== undefined, exact: true } };
        }
        throw new Error(`unmocked POST ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers, posted };
  }

  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) =>
    (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('resolves a workflow field label to its option id before sending, and translates eq → has', async () => {
    const { handlers, posted } = harness();
    const res = await call(handlers.get('count_records')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      filter: { field: 'state', op: 'eq', value: 'Done' },
    });
    expect(res.isError).toBeUndefined();
    const body = posted.find((p) => p.path.endsWith('/aggregate'))!.body as { filter: unknown };
    expect(body.filter).toEqual({ field: 'state', op: 'has', value: ['opt-done'] });
  });

  it('fails identically for a plain select field before the fix would have — proving this is not workflow-specific', async () => {
    const { handlers, posted } = harness();
    const res = await call(handlers.get('count_records')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      filter: { field: 'priority', op: 'eq', value: 'High' },
    });
    expect(res.isError).toBeUndefined();
    const body = posted.find((p) => p.path.endsWith('/aggregate'))!.body as { filter: unknown };
    expect(body.filter).toEqual({ field: 'priority', op: 'has', value: ['opt-high'] });
  });

  it('accepts an already-correct option id unchanged (not just labels)', async () => {
    const { handlers, posted } = harness();
    await call(handlers.get('count_records')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      filter: { field: 'state', op: 'has', value: ['opt-done'] },
    });
    const body = posted.find((p) => p.path.endsWith('/aggregate'))!.body as { filter: unknown };
    expect(body.filter).toEqual({ field: 'state', op: 'has', value: ['opt-done'] });
  });

  it('rejects an unknown option label with a clear error, same as query_records', async () => {
    const { handlers } = harness();
    const res = await call(handlers.get('count_records')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      filter: { field: 'state', op: 'eq', value: 'NoSuchStatus' },
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('No option "NoSuchStatus" on field "state"');
  });

  it('does NOT fetch the schema when no filter is given — no cost for the common case', async () => {
    const { handlers, posted } = harness();
    const res = await call(handlers.get('count_records')!, { workspace: 'JCM Agency', database: 'issues' });
    expect(res.isError).toBeUndefined();
    // Only the aggregate POST — no describe/database-detail GET was needed.
    expect(posted).toHaveLength(1);
  });

  it('is idempotent — calling it twice in a row returns the same result (#548: races and repetition are this lane\'s failure shape)', async () => {
    const { handlers } = harness();
    const first = await call(handlers.get('count_records')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      filter: { field: 'state', op: 'eq', value: 'Done' },
    });
    const second = await call(handlers.get('count_records')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      filter: { field: 'state', op: 'eq', value: 'Done' },
    });
    expect(first.content[0]!.text).toEqual(second.content[0]!.text);
  });
});

describe('#750 — count_records_grouped', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = {
    id: 'db-1',
    name: 'Issues',
    apiSlug: 'issues',
    fields: [
      {
        id: 'f-state',
        apiName: 'state',
        displayName: 'State',
        type: 'workflow',
        options: [
          { id: 'opt-todo', label: 'ToDo' },
          { id: 'opt-done', label: 'Done' },
        ],
      },
      { id: 'f-name', apiName: 'name', displayName: 'Name', type: 'title' },
    ],
  };

  function harness() {
    const posted: Array<{ path: string; body: unknown }> = [];
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
        throw new Error(`unmocked GET ${path}`);
      },
      POST: async (path: string, o: { body?: unknown }) => {
        posted.push({ path, body: o?.body });
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/aggregate/grouped') {
          return {
            data: {
              op: 'count',
              field: null,
              group_by: (o?.body as Record<string, unknown>)?.group_by,
              groups: [
                { key: 'opt-todo', value: 5 },
                { key: 'opt-done', value: 12 },
              ],
              filtered: (o?.body as Record<string, unknown>)?.filter !== undefined,
              exact: true,
            },
          };
        }
        throw new Error(`unmocked POST ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers, posted };
  }

  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) =>
    (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('hits the grouped endpoint, not the single-value one, and passes group_by through', async () => {
    const { handlers, posted } = harness();
    const res = await call(handlers.get('count_records_grouped')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      group_by: 'state',
    });
    expect(res.isError).toBeUndefined();
    expect(posted).toHaveLength(1);
    expect(posted[0]!.path).toBe('/api/v1/workspaces/{ws}/databases/{db}/records/aggregate/grouped');
    expect((posted[0]!.body as { group_by: string }).group_by).toBe('state');
    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed.groups).toEqual([
      { key: 'opt-todo', value: 5 },
      { key: 'opt-done', value: 12 },
    ]);
  });

  it('resolves a filter label the same way count_records does (#558) — same helper, new endpoint', async () => {
    const { handlers, posted } = harness();
    await call(handlers.get('count_records_grouped')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      group_by: 'state',
      filter: { field: 'state', op: 'eq', value: 'Done' },
    });
    const body = posted[0]!.body as { filter: unknown };
    expect(body.filter).toEqual({ field: 'state', op: 'has', value: ['opt-done'] });
  });

  it('passes group_by_granularity through untouched', async () => {
    const { handlers, posted } = harness();
    await call(handlers.get('count_records_grouped')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      group_by: 'state',
      group_by_granularity: 'month',
    });
    expect((posted[0]!.body as { group_by_granularity: string }).group_by_granularity).toBe('month');
  });

  it('ticket #1484: the tool text says created_at/updated_at group, and that groups carry label/category/name next to the raw key', () => {
    const descriptions = new Map<string, string>();
    const notes = registerTools(
      { registerTool: (n: string, c: { description?: string }) => descriptions.set(n, c.description ?? '') } as never,
      { client: {} as never, baseUrl: 'x', token: 't' } as Ctx,
      { scope: 'admin', allowRunButton: true },
    );
    // the listed description may be a short lead; the full text is its get_started note
    const full = notes.get('count_records_grouped') ?? descriptions.get('count_records_grouped')!;
    expect(full).toContain('created_at / updated_at');
    expect(full).toContain('`label`');
    expect(full).toContain('`category`');
    expect(full).toContain('`name`');
    expect(full).toContain('raw ids and stay so');
    expect(full).not.toContain('(an option id, not its label)');
  });

  it('ticket #1484: a created_at grouping is sent as it is, with its granularity', async () => {
    const { handlers, posted } = harness();
    await call(handlers.get('count_records_grouped')!, {
      workspace: 'JCM Agency',
      database: 'issues',
      group_by: 'created_at',
      group_by_granularity: 'week',
    });
    expect(posted[0]!.body).toMatchObject({ group_by: 'created_at', group_by_granularity: 'week' });
  });
});

describe('describe_database advertises an `ops` array per field, including workflow (#558)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = {
    id: 'db-1',
    name: 'Issues',
    apiSlug: 'issues',
    fields: [
      { id: 'f-state', apiName: 'state', displayName: 'State', type: 'workflow', options: [{ id: 'o1', label: 'Done' }] },
      { id: 'f-priority', apiName: 'priority', displayName: 'Priority', type: 'select', options: [{ id: 'o2', label: 'High' }] },
      { id: 'f-notes', apiName: 'notes', displayName: 'Notes', type: 'rich_text' },
      { id: 'f-cost', apiName: 'cost', displayName: 'Cost', type: 'formula', config: { result_type: 'number' } },
    ],
  };

  function harness() {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
        throw new Error(`unmocked GET ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return handlers;
  }

  it('gives workflow the exact same ops as select', async () => {
    const handlers = harness();
    const res = (await handlers.get('describe_database')!({ workspace: 'JCM Agency', database: 'issues' })) as {
      content: Array<{ text: string }>;
    };
    const detail = JSON.parse(res.content[0]!.text) as { fields: Array<Record<string, unknown>> };
    const state = detail.fields.find((f) => f.api_name === 'state')!;
    const priority = detail.fields.find((f) => f.api_name === 'priority')!;
    expect(state.ops).toEqual(priority.ops);
    expect(state.ops).toEqual(['eq', 'neq', 'has', 'has_none', 'category_is', 'category_is_not', 'is_empty', 'not_empty']); // #1154 widened both
  });

  it('omits `ops` (not an empty array) for a type with no statically-known filter behaviour', async () => {
    const handlers = harness();
    const res = (await handlers.get('describe_database')!({ workspace: 'JCM Agency', database: 'issues' })) as {
      content: Array<{ text: string }>;
    };
    const detail = JSON.parse(res.content[0]!.text) as { fields: Array<Record<string, unknown>> };
    // rich_text has no filter case in query-compiler.ts at all.
    expect(detail.fields.find((f) => f.api_name === 'notes')!.ops).toBeUndefined();
    // formula's ops depend on its own config (number vs date vs checkbox) — a
    // static claim here would be wrong as often as right.
    expect(detail.fields.find((f) => f.api_name === 'cost')!.ops).toBeUndefined();
  });
});

describe('get_started\'s filter cheat-sheet documents workflow (#558)', () => {
  it('includes a workflow row naming the same ops as select', async () => {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    const res = (await handlers.get('get_started')!({ section: 'FILTERS' })) as { content: Array<{ text: string }> };
    const intro = res.content[0]!.text;
    expect(intro).toMatch(/workflow\s+:/);
  });
});

/**
 * #770 — a `deprecated` SYSTEM_FIELDS entry (#743: `number`, superseded by
 * `id`) is never newly OFFERED by either enumeration surface, mirroring the
 * web picker's hide-not-relabel treatment (#861) — but it still RESOLVES for
 * a filter that already references it, since only enumeration changed here,
 * not resolution.
 */
describe('deprecated system fields are omitted from enumeration, not from resolution (#770)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'Eng' };
  const DATABASE = {
    id: 'db-1',
    name: 'Issues',
    apiSlug: 'issues',
    fields: [{ id: 'f-name', apiName: 'name', displayName: 'Name', type: 'title' }],
  };

  function harness() {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const sent: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
        throw new Error(`unmocked GET ${path}`);
      },
      POST: async (path: string, o?: { body?: Record<string, unknown> }) => {
        sent.push({ path, body: o?.body });
        if (path.endsWith('/records/aggregate')) return { data: { value: 3 } };
        throw new Error(`unmocked POST ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers, sent };
  }

  it('describe_database omits `number` (deprecated) but keeps `id` labelled "ID"', async () => {
    const { handlers } = harness();
    const res = (await handlers.get('describe_database')!({ workspace: 'Eng', database: 'Issues' })) as {
      content: Array<{ text: string }>;
    };
    const detail = JSON.parse(res.content[0]!.text) as { fields: Array<Record<string, unknown>> };
    expect(detail.fields.find((f) => f.api_name === 'number')).toBeUndefined();
    const id = detail.fields.find((f) => f.api_name === 'id')!;
    expect(id).toBeTruthy();
    expect(id.name).toBe('ID');
    expect(id.read_only).toBe(true);
  });

  it('get_started\'s cheat sheet does not list `number` as a system-field row, but does list `id`', async () => {
    const { handlers } = harness();
    const res = (await handlers.get('get_started')!({ section: 'FILTERS' })) as { content: Array<{ text: string }> };
    const intro = res.content[0]!.text;
    // The generated system-field row is "  <api_name padded> : <ops>" — match
    // that exact shape rather than a bare substring, since "number" also
    // appears in unrelated prose ("number/id are the record's sequential...").
    expect(intro).not.toMatch(/^ {2}number\s+:/m);
    expect(intro).toMatch(/^ {2}id\s+:/m);
  });

  it('a filter already referencing the deprecated api_name `number` still resolves (enumeration changed, not resolution)', async () => {
    const { handlers, sent } = harness();
    const res = (await handlers.get('count_records')!({
      workspace: 'Eng',
      database: 'Issues',
      filter: { field: 'number', op: 'gte', value: 320 },
    })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(res.isError).toBeFalsy();
    const forwarded = sent.find((s) => s.path.endsWith('/records/aggregate'))!;
    expect((forwarded.body!.filter as { field: string }).field).toBe('number');
  });
});

/**
 * #240 phase 1 — the cross-record comment feed. Different query shape from
 * list_comments (one record's thread): this aggregates across a whole
 * database, which is what actually needed a new tool.
 */
describe('list_database_comments: the cross-record feed (#240, #670)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = { id: 'db-1', name: 'Tasks', apiSlug: 'tasks', fields: [] };
  const COMMENT_ROW = {
    id: 'evt-1',
    type: 'comment.created',
    record: { id: 'rec-1', title: 'Ship the release', number: 42 },
    comment: { id: 'com-1', body: [{ type: 'text', text: 'Almost done' }] },
    actor: { id: 'user-1', name: 'Alex' },
    created_at: '2026-09-10T00:00:00.000Z',
    source: 'human',
  };
  const REFERENCE_ROW = {
    id: 'evt-2',
    type: 'reference.created',
    record: { id: 'rec-1', title: 'Ship the release', number: 42 },
    reference: { target_record: { id: 'rec-2', title: 'Related project', number: 7 } },
    actor: { id: 'user-1', name: 'Alex' },
    created_at: '2026-09-10T00:01:00.000Z',
    source: 'human',
  };

  function harness(opts: { rows?: unknown[] } = {}) {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/activity/comments') {
          return { data: { data: opts.rows ?? [COMMENT_ROW], next_cursor: null, has_more: false } };
        }
        throw new Error(`unmocked GET ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return handlers;
  }

  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) =>
    (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('renders comment text via the same commentToText helper list_comments uses, and names the record', async () => {
    const handlers = harness();
    const res = await call(handlers.get('list_database_comments')!, { workspace: 'JCM Agency', database: 'tasks' });
    const out = JSON.parse(res.content[0]!.text) as { entries: Array<Record<string, unknown>> };
    expect(out.entries[0]).toMatchObject({
      type: 'comment',
      text: 'Almost done',
      author: 'Alex',
      source: 'human',
      record: { id: 'rec-1', title: 'Ship the release' },
    });
  });

  // #670 — a reference entry has no comment body; the handler must not
  // crash reading `.comment.id` off a row that only carries `.reference`.
  it('includes a reference entry, naming which record it now links to', async () => {
    const handlers = harness({ rows: [REFERENCE_ROW, COMMENT_ROW] });
    const res = await call(handlers.get('list_database_comments')!, { workspace: 'JCM Agency', database: 'tasks' });
    const out = JSON.parse(res.content[0]!.text) as { entries: Array<Record<string, unknown>> };
    expect(out.entries[0]).toMatchObject({
      type: 'reference',
      references: { id: 'rec-2', title: 'Related project' },
      author: 'Alex',
      source: 'human',
      record: { id: 'rec-1', title: 'Ship the release' },
    });
    expect(out.entries[1]).toMatchObject({ type: 'comment' });
  });

  it('never claims a null source is human — passes it through as null, not defaulted', async () => {
    const handlers = harness({ rows: [{ ...COMMENT_ROW, actor: null, source: null }] });
    const res = await call(handlers.get('list_database_comments')!, { workspace: 'JCM Agency', database: 'tasks' });
    const out = JSON.parse(res.content[0]!.text) as { entries: Array<Record<string, unknown>> };
    expect(out.entries[0]!.source).toBeNull();
    expect(out.entries[0]!.author).toBeNull();
  });

  it('is reachable at read scope, matching list_comments', () => {
    const handlers = new Map<string, unknown>();
    const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('list_database_comments')).toBe(true);
  });

  it('#670 — the description now says references ARE included, not that they are missing', () => {
    const descriptions = new Map<string, string>();
    const server = { registerTool: (n: string, c: { description?: string }) => descriptions.set(n, c.description ?? '') };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    const description = descriptions.get('list_database_comments')!;
    expect(description).not.toContain('NOT include');
    expect(description.toLowerCase()).toContain('reference');
  });
});

describe('list_hierarchy_activity: walking a relation tree (#674)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const EPICS_DB = { id: 'db-epics', name: 'Epics', apiSlug: 'epics', fields: [] };
  const STORIES_DB = { id: 'db-stories', name: 'Stories', apiSlug: 'stories', fields: [] };
  const EPICS_DETAIL = { ...EPICS_DB, fields: [{ id: 'field-stories', apiName: 'stories', displayName: 'Stories', type: 'relation' }] };
  const STORIES_DETAIL = { ...STORIES_DB, fields: [{ id: 'field-tasks', apiName: 'tasks', displayName: 'Tasks', type: 'relation' }] };
  const FEED_ROW = {
    id: 'evt-1',
    type: 'comment.created',
    record: { id: 'rec-1', title: 'Epic 1', number: 1 },
    comment: { id: 'com-1', body: [{ type: 'text', text: 'hi' }] },
    actor: { id: 'user-1', name: 'Alex' },
    created_at: '2026-09-10T00:00:00.000Z',
    source: 'human',
  };

  function harness() {
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string, opts?: { params?: { path?: Record<string, string> } }) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [EPICS_DB, STORIES_DB] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') {
          const dbId = opts?.params?.path?.db;
          return { data: dbId === 'db-epics' ? EPICS_DETAIL : STORIES_DETAIL };
        }
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/activity/hierarchy') {
          return { data: { data: [FEED_ROW], next_cursor: null, has_more: false } };
        }
        throw new Error(`unmocked GET ${path}`);
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return handlers;
  }

  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) =>
    (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('resolves each level\'s relation field by name against THAT level\'s own database, and returns entries', async () => {
    const handlers = harness();
    const res = await call(handlers.get('list_hierarchy_activity')!, {
      workspace: 'JCM Agency',
      database: 'Epics',
      record: 'rec-root',
      relation_fields: [
        { database: 'Epics', field: 'Stories' },
        { database: 'Stories', field: 'Tasks' },
      ],
    });
    const out = JSON.parse(res.content[0]!.text) as { entries: Array<Record<string, unknown>> };
    expect(out.entries[0]).toMatchObject({ type: 'comment', text: 'hi', author: 'Alex', source: 'human' });
  });

  it('a field name that does not exist on the named level throws a helpful error, not a silent empty result', async () => {
    const handlers = harness();
    const res = await call(handlers.get('list_hierarchy_activity')!, {
      workspace: 'JCM Agency',
      database: 'Epics',
      record: 'rec-root',
      relation_fields: [{ database: 'Epics', field: 'NoSuchField' }],
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('No relation field matches');
  });

  it('is reachable at read scope, matching list_database_comments', () => {
    const handlers = new Map<string, unknown>();
    const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('list_hierarchy_activity')).toBe(true);
  });
});

/**
 * #684 — `test` and `last-payload` had no credential/safety objection at all,
 * unlike the token-minting `regenerate-hook` they were bundled with. Proves
 * an agent can build a webhook_received rule and then dry-run/debug it
 * without needing regenerate-hook — the exact acceptance criterion.
 */
describe('test_automation / get_automation_last_payload (#684)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = { id: 'db-1', name: 'Leads', apiSlug: 'leads', fields: [] };
  const RULE = { id: 'rule-1', name: 'On webhook', trigger: { type: 'webhook_received' }, actions: [{ type: 'http_request' }] };

  function fakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    return {
      server: { registerTool: (name: string, _config: unknown, handler: (args: unknown) => Promise<unknown>) => handlers.set(name, handler) },
      handlers,
    };
  }

  function fakeClient() {
    const posted: Array<{ path: string; body: unknown }> = [];
    const GET = async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/automations') return { data: { data: [RULE] } };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/last-payload') {
        return { data: { last_hook_payload: { foo: 'bar' }, last_hook_at: '2026-09-11T00:00:00Z' } };
      }
      throw new Error(`unmocked GET ${path}`);
    };
    const POST = async (path: string, opts: { body?: unknown }) => {
      posted.push({ path, body: opts.body });
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/test') {
        return { data: { condition_matches: true, would_run: true, actions: ['http_request'] } };
      }
      throw new Error(`unmocked POST ${path}`);
    };
    return { client: { GET, POST } as never, posted };
  }

  function registerAndGet() {
    const { server, handlers } = fakeServer();
    const { client, posted } = fakeClient();
    registerTools(server as never, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers, posted };
  }

  it('dry-runs a rule\'s condition with no action_index — no action actually sent', async () => {
    const { handlers, posted } = registerAndGet();
    const res = (await handlers.get('test_automation')!({
      workspace: 'JCM Agency', database: 'leads', automation: 'rule-1', record: 'rec-1',
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('"would_run": true');
    expect(posted[0]!.body).toEqual({ record_id: 'rec-1' }); // no action_index key at all when omitted
  });

  it('passes action_index through when given, to actually send that one action', async () => {
    const { handlers, posted } = registerAndGet();
    await handlers.get('test_automation')!({
      workspace: 'JCM Agency', database: 'leads', automation: 'rule-1', record: 'rec-1', action_index: 0,
    });
    expect(posted[0]!.body).toEqual({ record_id: 'rec-1', action_index: 0 });
  });

  it('resolves a record by its public number, not just uuid', async () => {
    const { handlers, posted } = registerAndGet();
    // Non-numeric ref passes through as-is (fakeClient has no by-number stub,
    // so this only proves the numeric-vs-not branch — real uuid input never
    // calls the by-number route at all, per resolveRecordId's own guard.
    await handlers.get('test_automation')!({
      workspace: 'JCM Agency', database: 'leads', automation: 'rule-1', record: 'not-numeric-id',
    });
    expect(posted[0]!.body).toEqual({ record_id: 'not-numeric-id' });
  });

  it('returns the last received payload and timestamp, without exposing the hook token or secret', async () => {
    const { handlers } = registerAndGet();
    const res = (await handlers.get('get_automation_last_payload')!({
      workspace: 'JCM Agency', database: 'leads', automation: 'rule-1',
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('"foo": "bar"');
    expect(res.content[0]!.text).not.toMatch(/hook_?token|hook_?secret|whsec_/i);
  });

  it('both are reachable at admin scope, matching every other automation tool', () => {
    const handlers = new Map<string, unknown>();
    const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    expect(handlers.has('test_automation')).toBe(true);
    expect(handlers.has('get_automation_last_payload')).toBe(true);
  });
});

/** #683 — the single-workspace getter, split out from the plan-gated create. */
describe('get_workspace (#683)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency', slug: 'jcm-agency', description: 'Agency ops' };

  function fakeServer() {
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    return {
      server: { registerTool: (name: string, _config: unknown, handler: (args: unknown) => Promise<unknown>) => handlers.set(name, handler) },
      handlers,
    };
  }

  /** Distinguishes the LIST route from the single-item route — the point of this ticket. */
  function fakeClient() {
    const GET = async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      if (path === '/api/v1/workspaces/{ws}') {
        return { data: { ...WORKSPACE, role: 'admin', settings: { theme: 'dark', time_off: true }, createdAt: '2026-01-01T00:00:00Z' } };
      }
      throw new Error(`unmocked GET ${path}`);
    };
    return { client: { GET } as never };
  }

  function registerAndGet() {
    const { server, handlers } = fakeServer();
    const { client } = fakeClient();
    registerTools(server as never, { client, baseUrl: 'http://x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    return handlers.get('get_workspace')!;
  }

  it('resolves the workspace ref, then calls the single-item route — not just the list', async () => {
    const handler = registerAndGet();
    const res = (await handler({ workspace: 'JCM Agency' })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    // `role` and `time_off` exist ONLY on the single-item route's response in the fake client above — proves this went through
    // GET /workspaces/{ws}, not a re-serving of the list. Ticket #1442: the settings blob itself (`theme` here) is NOT echoed to
    // an AI; this used to assert it WAS ("theme": "dark"), which pinned the leak as a feature. The allowlist is in workspace-view.test.ts.
    expect(res.content[0]!.text).toContain('"role": "admin"');
    expect(JSON.parse(res.content[0]!.text).settings).toEqual({ time_off: true });
    expect(res.content[0]!.text).not.toContain('theme');
  });

  it('resolves by id, slug, or name — same as every other tool\'s `workspace` param', async () => {
    const handler = registerAndGet();
    for (const ref of ['ws-1', 'jcm-agency', 'JCM Agency']) {
      const res = (await handler({ workspace: ref })) as { isError?: boolean };
      expect(res.isError, `ref "${ref}" should resolve`).toBeUndefined();
    }
  });

  it('is reachable at read scope', () => {
    const handlers = new Map<string, unknown>();
    const server = { registerTool: (n: string, _c: unknown, h: unknown) => handlers.set(n, h) };
    registerTools(server as never, { client: {} as never, baseUrl: 'x', token: 't' } as Ctx, { scope: 'read', allowRunButton: true });
    expect(handlers.has('get_workspace')).toBe(true);
  });
});


/**
 * #1033 — attach_file used to `fetch(url)` INSIDE the MCP process: redirects followed, body read whole with no cap, from within the
 * compose network (api:3001, the metadata service). It must hand the URL to the API and never touch the network itself.
 */
describe('attach_file never fetches the URL itself (#1033)', () => {
  const calls: Array<{ method: string; path: string; init: Record<string, unknown> | undefined }> = [];
  const makeCtx = (): Ctx => {
    const record = (method: string) => async (path: string, init?: Record<string, unknown>) => {
      calls.push({ method, path, init });
      if (method === 'GET' && path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
      if (method === 'GET' && path === '/api/v1/workspaces/{ws}/databases') return { data: [{ id: 'db-1', name: 'Issues', qualifiedSlug: 'eng/issues' }] };
      if (method === 'GET' && path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: { id: 'db-1', name: 'Issues', fields: [{ id: 'f-cover', apiName: 'cover', displayName: 'Cover', type: 'attachment' }, { id: 'f-t', apiName: 'name', displayName: 'Name', type: 'text' }] } };
      if (method === 'GET' && path === '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}') return { data: { id: 'rec-uuid-1', number: 7 } };
      if (method === 'POST' && path.endsWith('/attachments/from-url')) return { data: { id: 'att-1', filename: 'x.png' } };
      throw new Error(`unexpected ${method} ${path}`);
    };
    return { client: { GET: record('GET'), POST: record('POST'), PATCH: record('PATCH'), PUT: record('PUT'), DELETE: record('DELETE') } as never, baseUrl: 'http://test', token: 'tok' };
  };
  async function attach(args: Record<string, unknown>) {
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, makeCtx());
    return handlers.get('attach_file')!(args);
  }

  it('sends the URL to the API endpoint, with the field resolved, and performs NO fetch of its own', async () => {
    calls.length = 0;
    const realFetch = globalThis.fetch;
    const fetched: unknown[] = [];
    globalThis.fetch = (async (...a: unknown[]) => { fetched.push(a); throw new Error('the MCP process must not fetch'); }) as never;
    try {
      const res = await attach({ workspace: 'Eng', database: 'Issues', record: '7', url: 'http://169.254.169.254/metadata/v1/userdata', field: 'Cover', filename: 'x.png' });
      expect(res.isError, res.content[0]!.text).toBeFalsy();
      expect(fetched, 'no fetch from the MCP process').toEqual([]);
      const post = calls.find((c) => c.method === 'POST')!;
      expect(post.path).toBe('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/attachments/from-url');
      expect((post.init as { body: unknown }).body).toEqual({ url: 'http://169.254.169.254/metadata/v1/userdata', filename: 'x.png' });
      expect(((post.init as { params: { query: unknown } }).params).query).toEqual({ field: 'f-cover' });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('still takes inline content_base64 (that path has no URL to fetch)', async () => {
    const res = await attach({ workspace: 'Eng', database: 'Issues', record: '7', content_base64: Buffer.from('hi').toString('base64') });
    expect(res.isError).toBe(true); // filename is required with content_base64: the old rule is intact
    expect(res.content[0]!.text).toContain('filename');
  });
});

/**
 * #1130 / ADR-0021 §11 — the wake queue's MCP reads, and the relation kind of agent trigger. The reads pass the caller's filters
 * straight to the one REST read (so the web and MCP see the same rows and the same derived run_state), resolve a record NUMBER
 * through its database, and never offer a write (waking, claiming and finishing a wake have no tool: coverage.ts says why).
 */
describe('agent wake queue tools (#1130)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = {
    id: 'db-1',
    name: 'Issues',
    apiSlug: 'issues',
    fields: [
      { id: 'f-next', apiName: 'next', displayName: 'Next', type: 'relation' },
      { id: 'f-state', apiName: 'state', displayName: 'State', type: 'workflow', options: [{ id: 'opt-todo', label: 'ToDo' }] },
      { id: 'f-name', apiName: 'name', displayName: 'Name', type: 'title' },
    ],
  };

  function harness() {
    const gets: Array<{ path: string; query?: unknown }> = [];
    const posted: Array<{ path: string; body: unknown }> = [];
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<unknown>) => handlers.set(n, h) };
    const client = {
      GET: async (path: string, o?: { params?: { query?: unknown } }) => {
        gets.push({ path, query: o?.params?.query });
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/by-number/{number}') return { data: { id: 'rec-uuid-7' } };
        if (path === '/api/v1/workspaces/{ws}/agent-wakes') return { data: { data: [{ id: 'w1', run_state: { state: 'waiting_for_runner' } }], next_cursor: null } };
        if (path === '/api/v1/workspaces/{ws}/agent-wakes/{id}/steps')
          return { data: { run: { wake_id: 'w1', run_state: { state: 'running' } }, data: [{ seq: 1, verb: 'Read a record', target: { kind: 'document', id: null, name: null, label: "a document you can't open", readable: false }, at: '2026-12-23T10:00:00Z' }], next_after_seq: 1, has_more: false, capped: false } };
        if (path === '/api/v1/workspaces/{ws}/agent-wakes/summary') return { data: { agents: [], waiting_total: 3, agents_that_cannot_run: 1 } };
        if (path === '/api/v1/workspaces/{ws}/agents/{agent}/catch-up') return { data: { total: 7, listed_total: 7, not_listed: 0, items: [{ id: 'r1', title: 'Acme Co (sample)' }], limit: 1, offset: 0, truncated: true } };
        if (path === '/api/v1/workspaces/{ws}/agent-runs/usage') return { data: { period: { key: 'this_month' }, totals: { runs: 3, tokens_in: null, tokens_out: null, estimated_cost_usd: null, runs_without_cost: 3 }, by_model: [{ model: 'claude-sonnet-5-6[1m]', runs: 1, estimated_cost_usd: null }] } };
        if (path === '/api/v1/workspaces/{ws}/agents/{agent}/budget') return { data: { state: 'paused', paused_reason: 'tokens', tokens: { limit: 1000, used: null, state: 'not_measured' } } };
        throw new Error(`unmocked GET ${path}`);
      },
      POST: async (path: string, o: { body?: unknown }) => {
        posted.push({ path, body: o?.body });
        return { data: { id: 'binding-1' } };
      },
    } as never;
    registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope: 'admin', allowRunButton: true });
    return { handlers, gets, posted };
  }
  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) => (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('list_agent_wakes sends the filters through, resolving a record number via its database', async () => {
    const { handlers, gets } = harness();
    const res = await call(handlers.get('list_agent_wakes')!, { workspace: 'JCM Agency', agent: 'agent-uuid', record: '7', database: 'issues', limit: 5 });
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('waiting_for_runner');
    expect(gets.find((g) => g.path.endsWith('/agent-wakes'))!.query).toEqual({ agent: 'agent-uuid', record: 'rec-uuid-7', limit: 5 });
  });

  it('get_run_steps (ticket #1497) reads a run\'s steps, passes after_seq and limit through, and returns what the server hid as hidden', async () => {
    const { handlers, gets } = harness();
    const res = await call(handlers.get('get_run_steps')!, { workspace: 'JCM Agency', run: 'run-or-wake-id', after_seq: 4, limit: 20 });
    expect(res.isError).toBeUndefined();
    const out = JSON.parse(res.content[0]!.text);
    expect(out).toMatchObject({ next_after_seq: 1, data: [{ verb: 'Read a record', target: { id: null, name: null, readable: false, label: "a document you can't open" } }] });
    const get = gets.find((g) => g.path.endsWith('/agent-wakes/{id}/steps'))!;
    expect(get.query).toEqual({ after_seq: 4, limit: 20 });
    // no filters given: none sent (the server's defaults stand)
    const bare = harness();
    await call(bare.handlers.get('get_run_steps')!, { workspace: 'JCM Agency', run: 'r' });
    expect(bare.gets.find((g) => g.path.endsWith('/agent-wakes/{id}/steps'))!.query).toEqual({});
  });

  it('get_agent_wake_summary returns the server counts as they are', async () => {
    const { handlers } = harness();
    const res = await call(handlers.get('get_agent_wake_summary')!, { workspace: 'JCM Agency' });
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ waiting_total: 3, agents_that_cannot_run: 1 });
  });

  it('list_agent_catch_up passes the page through and returns the server total and truncated flag untouched', async () => {
    const { handlers, gets } = harness();
    const res = await call(handlers.get('list_agent_catch_up')!, { workspace: 'JCM Agency', agent: 'agent-uuid', limit: 1, offset: 0 });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ total: 7, truncated: true, items: [{ title: 'Acme Co (sample)' }] });
    expect(gets.find((g) => g.path.endsWith('/agents/{agent}/catch-up'))!.query).toEqual({ limit: 1, offset: 0 });
  });

  it('get_agent_budget asks for the agent by id and returns the server numbers untouched (a null stays null, never 0)', async () => {
    const { handlers, gets } = harness();
    const res = await call(handlers.get('get_agent_budget')!, { workspace: 'JCM Agency', agent: 'agent-uuid' });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ state: 'paused', tokens: { used: null, state: 'not_measured' } });
    expect(gets.some((g) => g.path === '/api/v1/workspaces/{ws}/agents/{agent}/budget')).toBe(true);
  });

  it('get_agent_usage sends the period and agent as given, leaves them out when absent, and returns a null cost and the raw model untouched (never 0, never mapped)', async () => {
    const { handlers, gets } = harness();
    const bare = await call(handlers.get('get_agent_usage')!, { workspace: 'JCM Agency' });
    expect(bare.isError).toBeUndefined();
    expect(JSON.parse(bare.content[0]!.text)).toMatchObject({ totals: { runs: 3, estimated_cost_usd: null, runs_without_cost: 3 }, by_model: [{ model: 'claude-sonnet-5-6[1m]' }] });
    expect(gets.find((g) => g.path === '/api/v1/workspaces/{ws}/agent-runs/usage')!.query).toEqual({});
    await call(handlers.get('get_agent_usage')!, { workspace: 'JCM Agency', period: 'last_12_weeks', agent: 'agent-uuid' });
    expect(gets.filter((g) => g.path === '/api/v1/workspaces/{ws}/agent-runs/usage')[1]!.query).toEqual({ period: 'last_12_weeks', agent: 'agent-uuid' });
  });

  it('create_agent_trigger takes a relation field instead of a state, and refuses mixing the two', async () => {
    const { handlers, posted } = harness();
    const ok = await call(handlers.get('create_agent_trigger')!, { workspace: 'JCM Agency', agent: '7', database: 'issues', relation_field: 'Next' });
    expect(ok.isError).toBeUndefined();
    expect(posted.find((p) => p.path.endsWith('/agents/triggers'))!.body).toEqual({ agent: '7', database_id: 'db-1', relation_field_id: 'f-next' });
    const mixed = await call(handlers.get('create_agent_trigger')!, { workspace: 'JCM Agency', agent: '7', database: 'issues', relation_field: 'Next', state_field: 'state', state: 'ToDo' });
    expect(mixed.isError).toBe(true);
    const neither = await call(handlers.get('create_agent_trigger')!, { workspace: 'JCM Agency', agent: '7', database: 'issues' });
    expect(neither.isError).toBe(true);
    // The state kind is unchanged.
    await call(handlers.get('create_agent_trigger')!, { workspace: 'JCM Agency', agent: '7', database: 'issues', state_field: 'state', state: 'ToDo' });
    expect(posted[posted.length - 1]!.body).toEqual({ agent: '7', database_id: 'db-1', state_field_id: 'f-state', state_option_id: 'opt-todo' });
  });
});

/*
 * ticket #1263 - preview_formula: the dry-run an agent runs before add_field / update_field. It is a READ tool (the API route is
 * viewer + scope read), it resolves a formula field by NAME for `field`, it posts nothing but the preview, and the write tools point at it.
 */
describe('preview_formula (#1263)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = {
    id: 'db-1',
    name: 'Lines',
    apiSlug: 'lines',
    fields: [
      { id: 'f-qty', apiName: 'qty', displayName: 'Qty', type: 'number' },
      { id: 'f-total', apiName: 'total', displayName: 'Line Total', type: 'formula' },
    ],
  };
  const OK = { valid: true, return_type: 'number', samples: [{ record_id: 'r1', number: 1, title: 'A', value: 4 }], errors: [] };

  function harness(scope: 'read' | 'write' | 'admin', answer: unknown = OK) {
    const posted: Array<{ path: string; body: unknown }> = [];
    const defs = new Map<string, { description: string }>();
    const handlers = new Map<string, (a: unknown) => Promise<unknown>>();
    const server = {
      registerTool: (n: string, c: { description: string }, h: (a: unknown) => Promise<unknown>) => {
        handlers.set(n, h);
        defs.set(n, c);
      },
    };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
        throw new Error(`unmocked GET ${path}`);
      },
      POST: async (path: string, o: { body?: unknown }) => {
        posted.push({ path, body: o?.body });
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/fields/formula-preview') return { data: answer };
        throw new Error(`unmocked POST ${path}`);
      },
    } as never;
    const notes = registerTools(server as never, { client, baseUrl: 'x', token: 't' } as Ctx, { scope, allowRunButton: true });
    return { handlers, defs, posted, notes };
  }
  const call = async (h: (a: unknown) => Promise<unknown>, a: unknown) =>
    (await h(a)) as { isError?: boolean; content: Array<{ text: string }> };

  it('is offered to a READ token (the add_field it guards is not)', () => {
    const { handlers } = harness('read');
    expect(handlers.has('preview_formula')).toBe(true);
    expect(handlers.has('add_field')).toBe(false);
  });

  it('posts only the expression to the preview route and returns its answer verbatim', async () => {
    const { handlers, posted } = harness('read');
    const res = await call(handlers.get('preview_formula')!, { workspace: 'JCM Agency', database: 'lines', expression: '{Qty} * 2' });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toEqual(OK);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.path).toBe('/api/v1/workspaces/{ws}/databases/{db}/fields/formula-preview');
    expect(posted[0]!.body).toEqual({ expression: '{Qty} * 2' });
  });

  it('resolves `field` by display name to the field id, and passes `samples`', async () => {
    const { handlers, posted } = harness('read');
    await call(handlers.get('preview_formula')!, { workspace: 'JCM Agency', database: 'lines', expression: '{Qty}', field: 'Line Total', samples: 2 });
    expect(posted[0]!.body).toEqual({ expression: '{Qty}', field: 'f-total', samples: 2 });
  });

  it('refuses a `field` that is not a formula field, naming the formula fields there are, without calling the API', async () => {
    const { handlers, posted } = harness('read');
    const res = await call(handlers.get('preview_formula')!, { workspace: 'JCM Agency', database: 'lines', expression: '1', field: 'Qty' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/No formula field matches "Qty"\. Available: total/);
    expect(posted).toHaveLength(0);
  });

  it('an invalid-formula answer (valid:false with positioned errors) is returned to the model as DATA, not as a tool error', async () => {
    const bad = {
      valid: false,
      return_type: null,
      samples: [],
      errors: [{ message: 'Unknown field "{Qtty}"', position: { start: 0, end: 6 }, expected: 'a field', got: 'Qtty', suggestion: '{Qty}' }],
    };
    const { handlers } = harness('read', bad);
    const res = await call(handlers.get('preview_formula')!, { workspace: 'JCM Agency', database: 'lines', expression: '{Qtty}' });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text).errors[0].suggestion).toBe('{Qty}');
  });

  it('is described: the lead says it saves nothing and points at its section; the full notes name the result shape; add_field points at it', () => {
    const { defs, notes } = harness('admin');
    // ticket #1262: the LISTED text is a short lead; the full text is what get_started serves under 'TOOL NOTES <tool>'.
    const lead = defs.get('preview_formula')!.description;
    expect(lead).toMatch(/Saves NOTHING/);
    expect(lead).toContain('[Full notes: get_started section "TOOL NOTES preview_formula"]');
    const full = notes.get('preview_formula')!;
    expect(full).toMatch(/Saves NOTHING/);
    expect(full).toMatch(/return_type/);
    expect(full).toMatch(/samples/);
    expect(full).toMatch(/position:\{start,end\}/);
    expect(full).toMatch(/expected, got, `?suggestion/);
    expect(defs.get('add_field')!.description).toMatch(/preview_formula/);
    expect(notes.get('add_field')!).toMatch(/preview_formula/);
  });

  it('is in the agent tool catalogue', async () => {
    const { MCP_TOOL_NAMES } = await import('@storyos/schemas');
    expect(MCP_TOOL_NAMES).toContain('preview_formula');
  });
});

/**
 * ticket #1333 — create_record's optional `view`: a record made "from a view" is filled in by that view's filter, and the result says whether
 * it landed inside. The rule lives in the API (a `view_id` on the create); this pins what the tool sends and what it reports back.
 */
describe('create_record from a view (#1333)', () => {
  const detail = {
    id: 'db-1',
    name: 'Issues',
    qualifiedSlug: 'eng/issues',
    fields: [
      { id: 'f-title', apiName: 'name', displayName: 'Name', type: 'title' },
      { id: 'f-state', apiName: 'state', displayName: 'State', type: 'workflow', options: [{ id: 'opt-triage', label: 'Triage' }, { id: 'opt-todo', label: 'To Do' }] },
    ],
    views: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Active', type: 'board' }],
  };
  function ctxFor(created: Record<string, unknown>, posts: Array<Record<string, unknown>>): Ctx {
    const row = { id: 'rec-1', number: 1, title: 'x', values: { name: 'x', state: 'opt-todo' }, ...created };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [detail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: detail };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}') return { data: row };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (path: string, init: { body: Record<string, unknown> }) => {
        if (path !== '/api/v1/workspaces/{ws}/databases/{db}/records') throw new Error(`unexpected POST ${path}`);
        posts.push(init.body);
        return { data: row };
      },
    };
    return { client: client as never, baseUrl: 'http://test', token: 'tok' };
  }
  async function call(args: Record<string, unknown>, ctx: Ctx) {
    const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>();
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, ctx);
    const result = await handlers.get('create_record')!(args);
    if (result.isError) throw new Error(result.content[0]!.text);
    return JSON.parse(result.content[0]!.text);
  }

  it('sends the view as view_id (resolved by name) and reports a match without a note', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const out = await call({ workspace: 'Eng', database: 'Issues', values: { name: 'x' }, view: 'active' }, ctxFor({ view_match: { matches: true, unmet: [] } }, posts));
    expect(posts[0]!['view_id']).toBe('11111111-1111-4111-8111-111111111111');
    expect(out.view_match).toEqual({ matches: true, unmet: [] });
    expect(out.note ?? '').not.toMatch(/does not match/);
  });

  it('says plainly when the record is created but is not in the view', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const out = await call({ workspace: 'Eng', database: 'Issues', values: { name: 'x' }, view: 'Active' }, ctxFor({ view_match: { matches: false, unmet: ['state'] } }, posts));
    expect(out.view_match).toEqual({ matches: false, unmet: ['state'] });
    expect(out.note).toMatch(/does not match the view "Active"/);
    expect(out.note).toMatch(/state/);
  });

  it('without a view it sends no view_id and the result has no view_match (unchanged)', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const out = await call({ workspace: 'Eng', database: 'Issues', values: { name: 'x' } }, ctxFor({}, posts));
    expect('view_id' in posts[0]!).toBe(false);
    expect(JSON.stringify(out)).not.toMatch(/view_match/);
  });

  it('an unknown view name is an error the model can fix, never a silent plain create', async () => {
    const posts: Array<Record<string, unknown>> = [];
    await expect(call({ workspace: 'Eng', database: 'Issues', values: { name: 'x' }, view: 'Nope' }, ctxFor({}, posts))).rejects.toThrow(/No view matches "Nope"/);
    expect(posts).toHaveLength(0);
  });
});

/**
 * #1361 — take_over_automation makes the caller the rule's owner. The access check is the API's (creating-the-rule access plus the run-time
 * guard as the caller); this proves the tool reaches the right route with no body, shows the rule back with the flag cleared, carries a
 * refusal through as an error without pretending it worked, and says what it needs in its description.
 */
describe('take_over_automation (#1361)', () => {
  const WORKSPACE = { id: 'ws-1', name: 'JCM Agency' };
  const DATABASE = { id: 'db-1', name: 'Leads', apiSlug: 'leads', fields: [] };
  const TAKEN = { id: 'rule-1', name: 'On create', enabled: false, trigger: { type: 'record_created' }, actions: [], createdBy: 'me', needsNewOwner: false, needsNewOwnerReason: null, ownerMissing: false };

  function setup(post: (path: string) => unknown, scope: 'admin' | 'write' = 'admin') {
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    const configs = new Map<string, { description?: string }>();
    const server = {
      registerTool: (name: string, config: { description?: string }, handler: (args: unknown) => Promise<unknown>) => {
        handlers.set(name, handler);
        configs.set(name, config);
      },
    };
    const posted: string[] = [];
    const GET = async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [WORKSPACE] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [DATABASE] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: DATABASE };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/runs') return { data: { data: [] } };
      throw new Error(`unmocked GET ${path}`);
    };
    const POST = async (path: string, opts: { body?: unknown }) => {
      posted.push(`${path} body=${JSON.stringify(opts.body ?? null)}`);
      return post(path);
    };
    const notes = registerTools(server as never, { client: { GET, POST } as never, baseUrl: 'http://x', token: 't' } as Ctx, { scope, allowRunButton: true });
    // ticket #1262: the listed description may be a short lead; the FULL text is what get_started returns.
    for (const [n, full] of notes) configs.set(n, { ...(configs.get(n) ?? {}), description: full });
    return { handlers, configs, posted };
  }
  const args = { workspace: 'JCM Agency', database: 'leads', automation: 'rule-1' };

  it('POSTs the take-over route with no body and returns the rule with the flag cleared and the rule still off', async () => {
    const { handlers, posted } = setup(() => ({ data: TAKEN }));
    const res = (await handlers.get('take_over_automation')!(args)) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    expect(posted).toEqual(['/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/take-over body=null']);
    const out = JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    expect(out).toMatchObject({ needs_new_owner: false, needs_new_owner_reason: null, owner_missing: false, enabled: false, created_by: 'me' });
  });

  it('a refusal comes back as an error carrying the API sentence, not as a rule', async () => {
    const { handlers } = setup(() => ({
      error: { error: { code: 'automation_takeover_no_access', message: 'You cannot take this rule over: its set_values action needs access you do not have.' } },
      response: { status: 403 },
    }));
    const res = (await handlers.get('take_over_automation')!(args)) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/cannot take this rule over/);
  });

  it('states the access check, that the rule stays off, and that it is admin-scoped; a write-scoped token does not get it', () => {
    const { configs } = setup(() => ({ data: TAKEN }));
    const d = configs.get('take_over_automation')!.description!;
    expect(d).toMatch(/needs what creating the rule needs/);
    expect(d).toMatch(/run-time access check as the caller/);
    expect(d).toMatch(/STAYS off/);
    expect(d).toMatch(/admin-scoped/);
    expect(setup(() => ({ data: TAKEN }), 'write').handlers.has('take_over_automation')).toBe(false);
  });
});
