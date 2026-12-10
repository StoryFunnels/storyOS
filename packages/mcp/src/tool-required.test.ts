import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
import type { Ctx, EffectiveScope } from './client.js';

/**
 * ticket #1413 - tools/list used to declare NO `required` on any tool while the server rejected a missing argument (list_databases without
 * `workspace` -> "expected string, received undefined"), so MCP Inspector, which builds its form from the schema, showed every field as optional.
 *
 * The check here is against what the server DOES, not against a second copy of the list: every tool is called with no arguments through the
 * real MCP transport, the validation error it answers with names each top-level argument it found missing, and that set must equal the
 * `required` array tools/list declared for the same tool. (A tool with no required argument answers something else, and is expected to
 * declare none.) Both directions are checked, so a stale `required` and a missing one both fail.
 */

const ctx = { client: {} as never, baseUrl: 'http://t', token: 't' } as Ctx;
const INTERNAL: EffectiveScope = { scope: 'admin', allowRunButton: true, internal: true };

async function connect() {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerTools(server, ctx, INTERNAL);
  const client = new Client({ name: 'probe', version: '0.0.0' });
  const [t1, t2] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(t1), client.connect(t2)]);
  return client;
}

/** Top-level arguments the validation error says were missing. */
function missingFrom(text: string): string[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (!/Input validation error/.test(text) || start < 0 || end < start) return [];
  const issues = JSON.parse(text.slice(start, end + 1)) as Array<{ code?: string; message?: string; path?: unknown[] }>;
  return issues
    // The call carries no arguments, so every issue at the top level IS a missing argument (a string says "received undefined"; an enum says
    // "Invalid option"; the code differs, the cause does not).
    .filter((i) => i.path?.length === 1)
    .map((i) => String(i.path![0]))
    .sort();
}

describe('ticket #1413 - tools/list declares `required` exactly where the server enforces it', () => {
  it('for every tool, the declared required list equals the arguments the server rejects as missing', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(200);
    const wrong: string[] = [];
    let withRequired = 0;
    for (const t of tools) {
      const declared = [...((t.inputSchema as { required?: string[] }).required ?? [])].sort();
      if (declared.length) withRequired++;
      let text: string;
      try {
        const r = await client.callTool({ name: t.name, arguments: {} });
        text = ((r.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
      } catch (e) {
        text = String((e as Error).message);
      }
      const enforced = missingFrom(text);
      if (JSON.stringify(declared) !== JSON.stringify(enforced)) wrong.push(`${t.name}: declared [${declared}] but the server rejects [${enforced}]`);
    }
    expect(wrong).toEqual([]);
    // Not vacuous: most tools take a required workspace.
    expect(withRequired).toBeGreaterThan(150);
  });

  it('a stringified argument is still accepted (the coercion the wrapper exists for is unchanged)', async () => {
    const client = await connect();
    // set_favorite's `starred` is a boolean; a client that serialises every argument as a string sends "true". Validation must pass it
    // (the handler then fails on the fake client, which is fine: the point is that no validation error is raised).
    const r = await client.callTool({ name: 'set_favorite', arguments: { workspace: 'w', target_type: 'database', target: 'd', starred: 'true' } });
    const text = ((r.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
    expect(text).not.toMatch(/Input validation error/);
  });
});
