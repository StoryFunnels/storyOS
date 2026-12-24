import { describe, expect, it } from 'vitest';
import { registerTools } from './tools.js';

/**
 * ticket #1535 - share_view said "the API half only; there is no web page for the link yet" for months after the public page
 * (`/v/<token>`) shipped (PR #562). The description is now pinned in tool-description-honesty.test.ts; this pins the RESULT: it hands
 * back the page address, built from the web origin, so the model never has to assemble it from the token.
 */
describe('share_view (ticket #1535)', () => {
  it('returns the public page url next to the token, and says the page is live', async () => {
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    const posted: string[] = [];
    const dbDetail = { id: 'db-1', name: 'Issues', qualifiedSlug: 'eng/issues', fields: [], views: [{ id: 'view-1', name: 'Board', type: 'board', isDefault: false }] };
    const client = {
      GET: async (path: string) => {
        if (path === '/api/v1/workspaces') return { data: [{ id: 'ws-1', name: 'Eng' }] };
        if (path === '/api/v1/workspaces/{ws}/databases') return { data: [dbDetail] };
        if (path === '/api/v1/workspaces/{ws}/databases/{db}') return { data: dbDetail };
        throw new Error(`unexpected GET ${path}`);
      },
      POST: async (path: string) => {
        posted.push(path);
        return { data: { token: 'tok_abc123' } };
      },
    };
    registerTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h as never) } as never, { client: client as never, baseUrl: 'http://test', token: 'tok' });
    const prev = process.env.WEB_URL;
    process.env.WEB_URL = 'https://app.example.test/';
    try {
      const res = await handlers.get('share_view')!({ workspace: 'Eng', database: 'Issues', view: 'Board' });
      expect(res.isError).toBeFalsy();
      const out = JSON.parse(res.content[0]!.text) as { published: boolean; token: string; url: string; note: string };
      expect(posted).toEqual(['/api/v1/workspaces/{ws}/databases/{db}/views/{view}/share']);
      expect(out).toMatchObject({ published: true, token: 'tok_abc123', url: 'https://app.example.test/v/tok_abc123' });
      expect(out.note).toMatch(/live/);
      expect(out.note).toMatch(/unshare_view/);
    } finally {
      if (prev === undefined) delete process.env.WEB_URL;
      else process.env.WEB_URL = prev;
    }
  });
});
