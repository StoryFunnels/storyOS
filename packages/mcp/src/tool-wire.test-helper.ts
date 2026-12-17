import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
import type { Ctx, EffectiveScope } from './client.js';

const ctx = { client: {} as never, baseUrl: 'http://t', token: 't' } as Ctx;
const INTERNAL: EffectiveScope = { scope: 'admin', allowRunButton: true, internal: true };

/**
 * ticket #1413 - every piece of text a model reads from tools/list, read over the real MCP transport: each tool's title and listed description
 * and every `description` anywhere in its input schema (nested ones too). Read from the wire on purpose: the registered config's inputSchema is
 * a zod object by the time the SDK has it, so reading it there sees no parameter text at all.
 */
export async function listedText(): Promise<Array<[string, string]>> {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerTools(server, ctx, INTERNAL);
  const client = new Client({ name: 'probe', version: '0.0.0' });
  const [t1, t2] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(t1), client.connect(t2)]);
  const { tools } = await client.listTools();
  const out: Array<[string, string]> = [];
  const walk = (where: string, v: unknown) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(`${where}[${i}]`, x));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'description' && typeof x === 'string') out.push([where, x]);
        else walk(`${where}.${k}`, x);
      }
    }
  };
  for (const t of tools) {
    out.push([`${t.name} title`, t.title ?? '']);
    out.push([`${t.name} description`, t.description ?? '']);
    walk(`${t.name} params`, t.inputSchema);
  }
  return out;
}
