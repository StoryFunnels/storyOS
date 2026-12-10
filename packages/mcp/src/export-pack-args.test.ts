import { describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { packExportRequestSchema } from '@storyos/schemas';
import { registerTools } from './tools.js';

/**
 * Ticket #1416 - export_pack could never succeed over MCP: the API requires a `slug` and a `name` and the tool accepted neither, so
 * every call came back 422. These drive the tool through the real MCP protocol (an in-memory client/server pair) against a fake API that
 * validates the body with the SAME zod schema the Nest controller uses (`packExportRequestSchema`), so a body the API would reject
 * fails here too.
 */
const DB_ID = '11111111-1111-4111-8111-111111111111';

function connect() {
  const exported: unknown[] = [];
  const dbDetail = { id: DB_ID, name: 'Projects', qualifiedSlug: 'pinewood/projects', fields: [] };
  const client = {
    GET: async (path: string) => {
      if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Pinewood' }] };
      if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
      if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
      throw new Error(`unexpected GET ${path}`);
    },
    POST: async (path: string, opts: { body: unknown }) => {
      if (path !== '/api/v1/workspaces/{ws}/packs/export') throw new Error(`unexpected POST ${path}`);
      const parsed = packExportRequestSchema.safeParse(opts.body);
      if (!parsed.success) {
        return {
          error: {
            error: {
              code: 'unprocessable',
              message: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; '),
            },
          },
        };
      }
      exported.push(parsed.data);
      return { data: { slug: parsed.data.slug, name: parsed.data.name, databases: [] } };
    },
  };
  const server = new McpServer({ name: 'test', version: '0' });
  registerTools(server, { client: client as never, baseUrl: 'http://test', token: 'tok' }, { scope: 'admin', allowRunButton: true });
  const mcp = new Client({ name: 'test-client', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const ready = Promise.all([server.connect(a), mcp.connect(b)]);
  const call = async (args: Record<string, unknown>) => {
    await ready;
    const res = (await mcp.callTool({ name: 'export_pack', arguments: args })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return { isError: Boolean(res.isError), text: res.content[0]!.text };
  };
  return { call, exported };
}

describe('ticket #1416 - export_pack over MCP', () => {
  it('succeeds with a slug, a name and a database - the API accepts what the tool sent', async () => {
    const { call, exported } = connect();
    const res = await call({ workspace: 'Pinewood', slug: 'pinewood-studio', name: 'Pinewood Studio', databases: ['Projects'] });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toMatchObject({ slug: 'pinewood-studio', name: 'Pinewood Studio' });
    expect(exported[0]).toMatchObject({ slug: 'pinewood-studio', name: 'Pinewood Studio', database_ids: [DB_ID] });
  });

  it('succeeds with a space by NAME - the API matches `space`, not a space id', async () => {
    const { call, exported } = connect();
    const res = await call({ workspace: 'Pinewood', slug: 'pinewood-studio', name: 'Pinewood Studio', space: 'Studio' });
    expect(res.isError).toBe(false);
    expect(exported[0]).toMatchObject({ space: 'Studio' });
  });

  it.each(['slug', 'name'])('rejects a call with no %s, naming the field', async (missing) => {
    const { call, exported } = connect();
    const args: Record<string, unknown> = { workspace: 'Pinewood', slug: 'pinewood-studio', name: 'Pinewood Studio', databases: ['Projects'] };
    delete args[missing];
    const res = await call(args);
    expect(res.isError).toBe(true);
    expect(res.text).toContain(missing);
    expect(exported).toEqual([]);
  });

  it('rejects a slug the API would reject, naming the field', async () => {
    const { call } = connect();
    const res = await call({ workspace: 'Pinewood', slug: 'Pinewood Studio', name: 'Pinewood Studio', databases: ['Projects'] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('slug');
  });

  it('rejects no slice and two slices with a message naming both arguments', async () => {
    const { call, exported } = connect();
    for (const extra of [{}, { databases: ['Projects'], space: 'Studio' }]) {
      const res = await call({ workspace: 'Pinewood', slug: 'pinewood-studio', name: 'Pinewood Studio', ...extra });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/databases/);
      expect(res.text).toMatch(/space/);
    }
    expect(exported).toEqual([]);
  });
});
