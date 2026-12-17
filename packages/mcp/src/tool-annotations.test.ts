import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { TOOL_SCOPE, registerTools } from './tools.js';
import { ANNOTATIONS, DELETE_NOT_DESTRUCTIVE, annotationsFor } from './tool-annotations.js';
import type { Ctx, EffectiveScope } from './client.js';

/**
 * ticket #1413 - every tool carries MCP annotations (a human `title`, `readOnlyHint`, `destructiveHint`, and the others where true), because
 * Claude's Connectors Directory and ChatGPT's app review require them and a client auto-approves a tool that says it only reads.
 *
 * A WRONG `readOnlyHint: true` on a tool that writes is the dangerous direction (a client skips its confirmation), so most of this file is a
 * cross-check of the hand-written table (tool-annotations.ts) against what each tool's HANDLER actually calls, read out of tools.ts.
 * The registry is read live (registerTools against a recording server) so a list copied by hand cannot pass for exactly the names it omits.
 */

const ctx = { client: {} as never, baseUrl: 'http://t', token: 't' } as Ctx;
const INTERNAL: EffectiveScope = { scope: 'admin', allowRunButton: true, internal: true };

type Config = { title?: string; annotations?: Record<string, unknown> };
const registered = new Map<string, Config>();
registerTools({ registerTool: (n: string, c: Config) => registered.set(n, c) } as never, ctx, INTERNAL);
const names = [...registered.keys()].sort();

const SRC = readFileSync(join(import.meta.dirname, 'tools.ts'), 'utf8');

/**
 * tools.ts, cut into the top-level items of registerTools: one per `reg('name', ...)` and one per local helper (`const x = ...`).
 * Helpers are kept apart from the tool blocks on purpose: a write helper defined after a read tool must not be charged to it, and a read
 * tool that CALLS a write helper (reorder_fields -> reorder) must be caught even though it has no client.PATCH of its own.
 */
const body = SRC.slice(SRC.indexOf('export function registerTools('));
const items = body.split(/\n(?= {2}(?:reg\(|const |let |function |async function ))/);
const blocks = new Map<string, string>();
const helpers = new Map<string, string>();
for (const it of items) {
  const tool = /^ {2}reg\(\s*'([a-z_0-9]+)'/.exec(it);
  if (tool) blocks.set(tool[1]!, it);
  else {
    const h = /^ {2}(?:const|let|function|async function) (\w+)/.exec(it);
    if (h) helpers.set(h[1]!, it);
  }
}

const WRITING_CALL = /client\.(?:POST|PUT|PATCH|DELETE)\(/;
const OUTSIDE_CALL = /uploadAttachment\(|\bfetch\(/;
const writes = (text: string) => WRITING_CALL.test(text) || OUTSIDE_CALL.test(text);
const mutatingHelpers = [...helpers].filter(([, text]) => writes(text)).map(([n]) => n);

/** The POST endpoints that only READ (a filter / aggregate / preview body is too big for a query string). Path-checked below, not name-checked. */
const READ_ONLY_POSTS: Record<string, string> = {
  query_records: '/api/v1/workspaces/{ws}/databases/{db}/records/query',
  count_records: '/api/v1/workspaces/{ws}/databases/{db}/records/aggregate',
  count_records_grouped: '/api/v1/workspaces/{ws}/databases/{db}/records/aggregate/grouped',
  preview_formula: '/api/v1/workspaces/{ws}/databases/{db}/fields/formula-preview',
};

/** A read tool with no client call in its own block goes through a resolve.ts / local GET helper; each was read once by hand. A NEW one fails until someone does the same. */
const READ_VIA_HELPER_ONLY = new Set(['get_started', 'list_workspaces', 'list_databases', 'list_icon_set', 'list_skills']);

describe('ticket #1413 - every tool is annotated', () => {
  it('sees the whole registry, and the source scan sees the same tools (so the checks below are not a prefix of reality)', () => {
    expect(names.length).toBeGreaterThan(200);
    expect([...blocks.keys()].sort()).toEqual(names);
  });

  it('the table names exactly the registered tools: none missing, none stale', () => {
    expect(Object.keys(ANNOTATIONS).sort()).toEqual(names);
  });

  it.each(names)('%s carries a title, readOnlyHint, destructiveHint and openWorldHint on the registered config', (name) => {
    const a = registered.get(name)!.annotations as Record<string, unknown> | undefined;
    expect(a, `${name} has no annotations`).toBeDefined();
    expect(typeof a!.title === 'string' && (a!.title as string).trim().length > 0, `${name}: title`).toBe(true);
    expect(typeof a!.readOnlyHint, `${name}: readOnlyHint`).toBe('boolean');
    expect(typeof a!.destructiveHint, `${name}: destructiveHint`).toBe('boolean');
    expect(typeof a!.openWorldHint, `${name}: openWorldHint`).toBe('boolean');
    if (a!.idempotentHint !== undefined) expect(typeof a!.idempotentHint, `${name}: idempotentHint`).toBe('boolean');
    expect(a!.title, `${name}: annotations.title is the tool's own title`).toBe(registered.get(name)!.title);
    expect(a!.title as string, `${name}: a directory shows this to people, so no ticket numbers`).not.toMatch(/#\d/);
  });

  it('a tool that only reads is never also marked destructive', () => {
    const bad = names.filter((n) => ANNOTATIONS[n]!.readOnlyHint && ANNOTATIONS[n]!.destructiveHint);
    expect(bad).toEqual([]);
  });

  it('a tool missing from the table is annotated as the WORST case (not read-only, destructive), never as safe', () => {
    const a = annotationsFor('a_tool_nobody_classified', 'Whatever');
    expect(a.readOnlyHint).toBe(false);
    expect(a.destructiveHint).toBe(true);
  });
});

describe('ticket #1413 - the table cannot say "reads only" about a tool that writes', () => {
  const readOnly = names.filter((n) => ANNOTATIONS[n]!.readOnlyHint);

  it('finds a believable number of read tools (the filter is not matching nothing)', () => {
    expect(readOnly.length).toBeGreaterThan(80);
    expect(readOnly.length).toBeLessThan(names.length - 40);
  });

  it('no read-only tool issues POST/PUT/PATCH/DELETE or an upload/fetch, except the four named read-only POSTs (checked by path)', () => {
    const offenders: string[] = [];
    for (const n of readOnly) {
      const block = blocks.get(n)!;
      if (OUTSIDE_CALL.test(block)) offenders.push(`${n}: uploads or fetches`);
      const calls = [...block.matchAll(/client\.(POST|PUT|PATCH|DELETE)\(\s*'([^']+)'/g)];
      for (const [, method, path] of calls) {
        if (!(method === 'POST' && READ_ONLY_POSTS[n] === path)) offenders.push(`${n}: ${method} ${path}`);
      }
      if (WRITING_CALL.test(block) && calls.length === 0) offenders.push(`${n}: writing call with a path the scan cannot read`);
    }
    expect(offenders).toEqual([]);
  });

  it('no read-only tool calls a local helper that writes (reorder_fields reaches PATCH only through `reorder`)', () => {
    expect(mutatingHelpers, 'the scan must find the write helpers it is guarding against').toContain('reorder');
    const offenders: string[] = [];
    for (const n of readOnly) {
      for (const h of mutatingHelpers) if (new RegExp(`\\b${h}\\(`).test(blocks.get(n)!)) offenders.push(`${n} -> ${h}()`);
    }
    expect(offenders).toEqual([]);
  });

  it('a read-only tool with no client call of its own is one a person has read through (READ_VIA_HELPER_ONLY)', () => {
    const noOwnCall = readOnly.filter((n) => !/client\.(?:GET|POST|PUT|PATCH|DELETE)\(/.test(blocks.get(n)!));
    expect(noOwnCall.filter((n) => !READ_VIA_HELPER_ONLY.has(n) && n !== 'get_automation')).toEqual([]);
  });

  it('the API itself asks for write scope on none of them', () => {
    expect(readOnly.filter((n) => TOOL_SCOPE[n] === 'write')).toEqual([]);
  });

  it('every tool the API treats as read-scope is marked read-only (a read the table calls a write is only a wasted prompt, but it means the two have drifted)', () => {
    expect(names.filter((n) => TOOL_SCOPE[n] === 'read' && !ANNOTATIONS[n]!.readOnlyHint)).toEqual([]);
  });
});

describe('ticket #1413 - a tool that deletes is marked destructive', () => {
  it('any tool whose handler calls DELETE is destructive, except the named ones that remove only the caller\'s own preference row', () => {
    const missed = names.filter(
      (n) => /client\.DELETE\(/.test(blocks.get(n)!) && !ANNOTATIONS[n]!.destructiveHint && !DELETE_NOT_DESTRUCTIVE.has(n),
    );
    expect(missed).toEqual([]);
  });

  it('any tool whose handler calls PATCH is destructive (it overwrites a value), except create_document, which patches the document it has just created', () => {
    const patching = names.filter((n) => /client\.PATCH\(/.test(blocks.get(n)!));
    expect(patching.length, 'the filter is not matching nothing').toBeGreaterThan(15);
    expect(patching.filter((n) => !ANNOTATIONS[n]!.destructiveHint && n !== 'create_document')).toEqual([]);
  });

  it('every exemption is a registered tool that really does call DELETE (the exemption list cannot rot into a free pass)', () => {
    for (const n of DELETE_NOT_DESTRUCTIVE) {
      expect(names, n).toContain(n);
      expect(blocks.get(n)!, n).toMatch(/client\.DELETE\(/);
    }
  });

  it('every tool named delete_* / unlink_* / uninstall_* / revoke_* is destructive', () => {
    const named = names.filter((n) => /^(delete|unlink|uninstall|revoke|remove)_/.test(n));
    expect(named.length).toBeGreaterThan(15);
    expect(named.filter((n) => !ANNOTATIONS[n]!.destructiveHint)).toEqual([]);
  });

  it('every tool that can reach outside StoryOS (email, HTTP, social, a provider) says so with openWorldHint', () => {
    for (const n of ['attach_file', 'create_automation', 'update_automation', 'test_automation', 'run_agent', 'delegate_to_agent', 'rerun_run', 'rerun_action', 'sync_source', 'retry_social_publish', 'share_view', 'list_youtube_channels', 'list_social_accounts']) {
      expect(ANNOTATIONS[n]!.openWorldHint, n).toBe(true);
    }
  });
});

describe('ticket #1413 - the hints reach a client through the real MCP transport', () => {
  it('tools/list returns annotations with title + readOnlyHint + destructiveHint on every tool', async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerTools(server, ctx, INTERNAL);
    const client = new Client({ name: 'probe', version: '0.0.0' });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(t1), client.connect(t2)]);
    const { tools } = await client.listTools();
    expect(tools.length).toBe(names.length);
    const bad = tools.filter(
      (t) => !t.annotations || !t.annotations.title || typeof t.annotations.readOnlyHint !== 'boolean' || typeof t.annotations.destructiveHint !== 'boolean',
    );
    expect(bad.map((t) => t.name)).toEqual([]);
    // Spot checks against known behaviour, so the wire carries the table and not just "something boolean".
    const by = new Map(tools.map((t) => [t.name, t.annotations!]));
    expect(by.get('query_records')).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(by.get('delete_record')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(by.get('create_record')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});

/**
 * The tool reference shows the annotations (ticket #1413 AC2). It is GENERATED from the same table and the live titles, and this test fails
 * when the file is stale, so the page cannot describe hints a tool no longer has. Regenerate with:
 *   UPDATE_TOOL_ANNOTATION_DOCS=1 pnpm --filter @storyos/mcp exec vitest run src/tool-annotations.test.ts
 */
const DOC = join(import.meta.dirname, '..', '..', '..', 'docs', 'api', 'guides', 'mcp-tool-annotations.md');

function renderDoc(): string {
  const customer = new Map<string, Config>();
  registerTools({ registerTool: (n: string, c: Config) => customer.set(n, c) } as never, ctx, { scope: 'admin', allowRunButton: true });
  const yes = (v: boolean | undefined) => (v === undefined ? '' : v ? 'yes' : 'no');
  const rows = [...customer.keys()].sort().map((n) => {
    const a = ANNOTATIONS[n]!;
    return `| \`${n}\` | ${customer.get(n)!.title} | ${yes(a.readOnlyHint)} | ${yes(a.destructiveHint)} | ${yes(a.idempotentHint)} | ${yes(a.openWorldHint)} |`;
  });
  const count = (f: (n: string) => boolean) => [...customer.keys()].filter(f).length;
  return [
    '# MCP tool annotations',
    '',
    '<!-- Generated by packages/mcp/src/tool-annotations.test.ts from packages/mcp/src/tool-annotations.ts. Do not edit by hand. -->',
    '',
    'Every tool the StoryOS MCP server offers declares [MCP tool annotations](https://modelcontextprotocol.io/specification/2025-06-18/schema#toolannotations): a human `title`,',
    'whether it only reads (`readOnlyHint`), whether it can delete or overwrite (`destructiveHint`), whether repeating it is harmless',
    '(`idempotentHint`, stated only where it is true) and whether it can reach outside the workspace (`openWorldHint`). Claude and ChatGPT use them to decide what to',
    'run without asking, and both directories require them.',
    '',
    `For the ${count(() => true)} tools a customer connection is offered: ${count((n) => ANNOTATIONS[n]!.readOnlyHint)} only read, ${count((n) => ANNOTATIONS[n]!.destructiveHint)} may delete or overwrite, ${count((n) => ANNOTATIONS[n]!.openWorldHint)} can reach outside StoryOS.`,
    '',
    '**How to read the columns**',
    '',
    '- **Read-only: yes** means the tool changes nothing in the workspace. A tool that creates nothing but is metered or asks an outside provider (`propose_schema`, `export_pack`, `discover_source_fields`) is still marked **no**, so a client asks first.',
    '- **Destructive: yes** means it may delete, trash, revoke or **overwrite** existing content, access or credentials. An update that replaces a value is destructive. **no** means it only adds, or only changes presentation (order, a default view, your own preferences and notification inbox).',
    '- **Idempotent** is left blank where it is not known to be true, and for read-only tools, where it has no meaning.',
    '- **Open world: yes** means the call can send an email or HTTP request, post to a social network, read through to a provider, fetch a URL, or publish a public link.',
    '',
    'A tool is only listed to a token whose scope and role allow it (see [MCP tools](mcp-tools.md)), so a connection sees a subset of this table.',
    "The table is checked against what each tool's code actually calls: a read-only tool cannot issue a write request, and a tool that deletes must be destructive.",
    '',
    '| Tool | Title | Read-only | Destructive | Idempotent | Open world |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}

describe('ticket #1413 - the tool reference shows the annotations', () => {
  it('docs/api/guides/mcp-tool-annotations.md is the table as it stands', () => {
    const want = renderDoc();
    if (process.env.UPDATE_TOOL_ANNOTATION_DOCS === '1') writeFileSync(DOC, want);
    expect(readFileSync(DOC, 'utf8')).toBe(want);
  });
});
