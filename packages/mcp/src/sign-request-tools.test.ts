import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools, stripSignerLinks } from './tools.js';
import { ANNOTATIONS } from './tool-annotations.js';
import { TOOL_MIN_ROLE } from './role-gates.generated.js';
import { AGENT_RUN_PROFILE, resolveToolProfile } from './tool-profiles.js';
import type { EffectiveScope } from './client.js';

/**
 * ticket #1441 - the sender's side of Sign requests over MCP: request_signature (create | send | remind | revoke | seal) and
 * list_sign_requests. The line these tests hold, in order of importance:
 *   1. NO tool can sign, confirm a code, decline, or open a signer's own link for a person (a scan of the live registry and of the routes
 *      every tool calls, not a list of the two tools we know about);
 *   2. no tool answer carries a signer's link, even if the API were to send one;
 *   3. revoke cannot run without confirm: true, and nothing is sent when a required argument is missing;
 *   4. who may use it: a read token sees only the list, a guest sees neither, and an API refusal reaches the model unchanged.
 */
type Call = { method: string; path: string; params?: { path?: Record<string, string>; query?: Record<string, unknown> }; body?: unknown };
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const WS = 'ws-1';
const DB = '11111111-1111-4111-8111-111111111111';
const REC = '22222222-2222-4222-8222-222222222222';
const REQ = '33333333-3333-4333-8333-333333333333';
const SIGNER = '44444444-4444-4444-8444-444444444444';
/** A real signer link would look like this: the host's /sign/ path and a long token. */
const LEAKY_LINK = 'https://app.storyos.dev/sign/abcdefghijklmnopqrstuvwxyz0123456789ABCDEF';

const VIEW = {
  id: REQ,
  record_id: REC,
  status: 'sent',
  signers: [
    { id: SIGNER, name: 'Ada', email: 'ada@example.com', status: 'sent', own_sign_url: LEAKY_LINK, decline_note: null },
    { id: '55555555-5555-4555-8555-555555555555', name: 'Bo', email: 'bo@example.com', status: 'pending', own_sign_url: null },
  ],
  // a link smuggled into some other field must not survive either
  message: `please sign at ${LEAKY_LINK} thanks`,
  sealed: null,
  timeline: [{ type: 'sign_request.sent', at: '2026-12-18T10:00:00.000Z' }],
};

function setup({ scope = 'write' as EffectiveScope['scope'], role = 'member' as 'guest' | 'member' | 'admin', refuse = undefined as { status: number; code: string; message: string } | undefined } = {}) {
  const calls: Call[] = [];
  const answer = (method: string) => async (path: string, init: Omit<Call, 'method' | 'path'> = {}) => {
    calls.push({ method, path, ...init });
    if (path === '/api/v1/workspaces') return { data: [{ id: WS, name: 'Pinewood', slug: 'pinewood' }] };
    if (path === '/api/v1/workspaces/{ws}/databases') return { data: [{ id: DB, name: 'Contracts', apiSlug: 'contracts' }] };
    if (path.includes('sign-requests') && refuse) return { error: { error: { code: refuse.code, message: refuse.message } }, response: { status: refuse.status } };
    if (path.endsWith('/sign-requests') && method === 'GET') return { data: { data: [VIEW], next_cursor: null } };
    return { data: VIEW };
  };
  const client = { GET: answer('GET'), POST: answer('POST'), PUT: answer('PUT'), DELETE: answer('DELETE'), PATCH: answer('PATCH') };
  const handlers = new Map<string, (a: unknown) => Promise<ToolResult>>();
  const configs = new Map<string, Record<string, unknown>>();
  registerTools(
    {
      registerTool: (n: string, c: Record<string, unknown>, h: (a: unknown) => Promise<ToolResult>) => {
        handlers.set(n, h);
        configs.set(n, c);
      },
    } as unknown as McpServer,
    { client, baseUrl: '', token: '' } as never,
    { scope, allowRunButton: true, role },
  );
  const request = (args: Record<string, unknown>) => handlers.get('request_signature')!({ workspace: 'Pinewood', ...args });
  const list = (args: Record<string, unknown> = {}) => handlers.get('list_sign_requests')!({ workspace: 'Pinewood', ...args });
  const sent = () => calls.filter((c) => c.path.includes('sign-requests'));
  return { handlers, configs, request, list, sent, calls };
}
const json = (r: ToolResult) => JSON.parse(r.content[0]!.text);
const SIGNERS = [{ name: 'Ada', email: 'ada@example.com' }, { name: 'Bo', email: 'bo@example.com' }];

describe('ticket #1441 - no tool can sign, verify a code, decline or open a signer link', () => {
  const toolsSource = readFileSync(join(import.meta.dirname, 'tools.ts'), 'utf8');
  // Every reg() block of tools.ts, with the routes it calls, derived from the source the way role-gates.ts derives roles.
  const routesByTool = new Map<string, string[]>();
  const starts = [...toolsSource.matchAll(/^ {2}reg\(\s*\n\s*'([a-z0-9_]+)'/gm)];
  starts.forEach((m, i) => {
    const block = toolsSource.slice(m.index!, starts[i + 1]?.index ?? toolsSource.length);
    routesByTool.set(m[1]!, [...block.matchAll(/client\.(GET|POST|PATCH|PUT|DELETE)\(\s*'([^']+)'/g)].map((r) => `${r[1]} ${r[2]}`));
  });
  // The signer-side vocabulary, as whole words of a tool NAME (names split on "_") and as pieces of a ROUTE.
  const SIGNER_WORDS = new Set(['sign', 'verify', 'decline', 'code', 'otp', 'signer', 'countersign', 'signature']);
  const SENDER_TOOLS = new Set(['list_sign_requests', 'request_signature']);
  // A route is signer-side if it is anywhere under /public/ (the signer's own surface, reached by their link) or is a sign-family route
  // that is not one of the seven sender routes below. (A bare "/decline" is not signer-side: time off has one.)
  const SENDER_ROUTES = new Set([
    'POST /api/v1/workspaces/{ws}/databases/{db}/records/{rec}/sign-requests',
    'GET /api/v1/workspaces/{ws}/sign-requests',
    'GET /api/v1/workspaces/{ws}/sign-requests/{id}',
    'POST /api/v1/workspaces/{ws}/sign-requests/{id}/send',
    'POST /api/v1/workspaces/{ws}/sign-requests/{id}/remind',
    'POST /api/v1/workspaces/{ws}/sign-requests/{id}/revoke',
    'POST /api/v1/workspaces/{ws}/sign-requests/{id}/seal',
  ]);
  const isSignerSide = (route: string) => /\/public\//.test(route) || (/sign/i.test(route) && !SENDER_ROUTES.has(route));

  it('finds the registry it is scanning (a scan of an empty set would pass)', () => {
    const all = setup({ scope: 'admin', role: 'admin' });
    expect(all.handlers.size).toBeGreaterThan(200);
    expect(routesByTool.size).toBeGreaterThan(200);
    expect(routesByTool.get('request_signature')!.length).toBe(5);
    for (const t of all.handlers.keys()) expect(routesByTool.has(t) || t === 'get_started', `${t} has a reg() block the scan can read`).toBe(true);
  });

  it('no registered tool name says sign / verify / decline / code, except the two sender tools', () => {
    const all = setup({ scope: 'admin', role: 'admin' });
    const offenders = [...all.handlers.keys()].filter((n) => !SENDER_TOOLS.has(n) && n.split('_').some((w) => SIGNER_WORDS.has(w)));
    expect(offenders).toEqual([]);
  });

  it('no tool at all calls a signer-side route (the public sign surface, a verify, a decline, a code, a signing session)', () => {
    const offenders: string[] = [];
    for (const [tool, routes] of routesByTool) for (const r of routes) if (isSignerSide(r)) offenders.push(`${tool}: ${r}`);
    expect(offenders).toEqual([]);
  });

  it('the two sender tools call exactly the sender routes, no more', () => {
    expect([...new Set(routesByTool.get('request_signature'))].sort()).toEqual(
      [
        'POST /api/v1/workspaces/{ws}/databases/{db}/records/{rec}/sign-requests',
        'POST /api/v1/workspaces/{ws}/sign-requests/{id}/remind',
        'POST /api/v1/workspaces/{ws}/sign-requests/{id}/revoke',
        'POST /api/v1/workspaces/{ws}/sign-requests/{id}/seal',
        'POST /api/v1/workspaces/{ws}/sign-requests/{id}/send',
      ].sort(),
    );
    expect([...new Set(routesByTool.get('list_sign_requests'))].sort()).toEqual(
      ['GET /api/v1/workspaces/{ws}/sign-requests', 'GET /api/v1/workspaces/{ws}/sign-requests/{id}'].sort(),
    );
  });

  it('request_signature has no action that signs, and an unknown action is refused by the schema', () => {
    const { configs } = setup({ scope: 'admin', role: 'admin' });
    const action = (configs.get('request_signature')!.inputSchema as unknown as { shape: { action: { safeParse: (v: unknown) => { success: boolean } } } }).shape.action;
    for (const a of ['create', 'send', 'remind', 'revoke', 'seal']) expect(action.safeParse(a).success, a).toBe(true);
    for (const a of ['sign', 'verify', 'decline', 'code', 'confirm_code', 'open_link', 'countersign']) expect(action.safeParse(a).success, a).toBe(false);
  });

  it('no input of either tool is a code, a session, a signature or a link', () => {
    const { configs } = setup({ scope: 'admin', role: 'admin' });
    for (const t of SENDER_TOOLS) {
      const keys = Object.keys((configs.get(t)!.inputSchema as unknown as { shape: object }).shape);
      expect(keys.filter((k) => /code|session|token|signature_image|url|link|otp/i.test(k)), t).toEqual([]);
    }
  });

  it('the sender tools are declared exactly where they are expected, so the scan above is not scanning a different file', () => {
    expect(ANNOTATIONS['request_signature']).toBeDefined();
    expect(ANNOTATIONS['list_sign_requests']).toBeDefined();
  });
});

describe('ticket #1441 - a signer link never appears in an answer', () => {
  it('request_signature create, send, remind, seal and list_sign_requests (list and one) drop own_sign_url and any /sign/<token> URL', async () => {
    const { request, list } = setup();
    const answers = [
      await request({ action: 'create', database: 'Contracts', record: REC, signers: SIGNERS }),
      await request({ action: 'send', id: REQ }),
      await request({ action: 'remind', id: REQ }),
      await request({ action: 'seal', id: REQ }),
      await request({ action: 'revoke', id: REQ, confirm: true }),
      await list(),
      await list({ id: REQ }),
    ];
    for (const a of answers) {
      expect(a.isError, a.content[0]!.text).toBeFalsy();
      expect(a.content[0]!.text).not.toContain('own_sign_url');
      expect(a.content[0]!.text).not.toContain('abcdefghijklmnop');
      expect(a.content[0]!.text).not.toMatch(/\/sign\/[A-Za-z0-9]/);
    }
    // and what IS useful stays: who has signed and how far each one is
    const one = json(answers[6]!);
    expect(one.signers.map((s: { name: string; status: string }) => [s.name, s.status])).toEqual([['Ada', 'sent'], ['Bo', 'pending']]);
    expect(one.timeline).toHaveLength(1);
    expect(one.message).toBe('please sign at [signer link withheld] thanks');
  });

  it('stripSignerLinks keeps everything else exactly as it was', () => {
    const v = { a: [1, 'two', { b: null, c: 'https://example.com/docs/page' }], own_sign_url: LEAKY_LINK, n: { own_sign_url: 'x', keep: true } };
    expect(stripSignerLinks(v)).toEqual({ a: [1, 'two', { b: null, c: 'https://example.com/docs/page' }], n: { keep: true } });
  });
});

describe('ticket #1441 - request_signature', () => {
  it('create on a record: terms are the record unless an attachment is named, the body carries every option, and it sends by default', async () => {
    const { request, sent } = setup();
    const res = await request({
      action: 'create',
      database: 'Contracts',
      record: REC,
      title: 'Pinewood NDA',
      signers: [{ name: 'Ada', email: 'ada@example.com', fields: [{ type: 'signature' }, { type: 'text', label: 'Job title' }] }, { name: 'Bo', email: 'bo@example.com' }],
      in_order: true,
      due_date: '2026-12-31',
      message: 'Please sign by the 31st.',
      on_signed: { status_field_id: 'f1', status_option_id: 'o1', date_field_id: 'f2' },
    });
    expect(res.isError).toBeFalsy();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ method: 'POST', path: '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/sign-requests', params: { path: { ws: WS, db: DB, rec: REC } } });
    expect(sent()[0]!.body).toMatchObject({
      title: 'Pinewood NDA',
      terms: { kind: 'record' },
      in_order: true,
      due_date: '2026-12-31',
      message: 'Please sign by the 31st.',
      on_signed: { status_field_id: 'f1', status_option_id: 'o1', date_field_id: 'f2' },
    });
    expect((sent()[0]!.body as { signers: unknown[] }).signers).toHaveLength(2);
    // `send` is not set by the tool: the API's default (send now) applies, and `send: false` is passed through for a draft
    expect((sent()[0]!.body as { send?: boolean }).send).toBeUndefined();
  });

  it('create with send:false saves a draft; with attachment_id signs that PDF', async () => {
    const { request, sent } = setup();
    await request({ action: 'create', database: 'Contracts', record: REC, signers: SIGNERS, send: false, attachment_id: '66666666-6666-4666-8666-666666666666' });
    expect(sent()[0]!.body).toMatchObject({ send: false, terms: { kind: 'attachment', attachment_id: '66666666-6666-4666-8666-666666666666' } });
  });

  it('action defaults to create (a call with signers and a record is a request, never anything weaker or stronger)', async () => {
    const { request, sent } = setup();
    await request({ database: 'Contracts', record: REC, signers: SIGNERS });
    expect(sent()[0]!.path).toContain('/records/{rec}/sign-requests');
  });

  it('send, remind (all or one signer) and seal hit their own route, by sign request id', async () => {
    const { request, sent } = setup();
    await request({ action: 'send', id: REQ });
    await request({ action: 'remind', id: REQ });
    await request({ action: 'remind', id: REQ, signer_id: SIGNER });
    await request({ action: 'seal', id: REQ });
    expect(sent().map((c) => [c.method, c.path, c.params?.path?.id, c.body])).toEqual([
      ['POST', '/api/v1/workspaces/{ws}/sign-requests/{id}/send', REQ, undefined],
      ['POST', '/api/v1/workspaces/{ws}/sign-requests/{id}/remind', REQ, {}],
      ['POST', '/api/v1/workspaces/{ws}/sign-requests/{id}/remind', REQ, { signer_id: SIGNER }],
      ['POST', '/api/v1/workspaces/{ws}/sign-requests/{id}/seal', REQ, undefined],
    ]);
  });

  it('revoke without confirm: true sends nothing and says so; with it, it revokes', async () => {
    const { request, sent } = setup();
    for (const confirm of [undefined, false]) {
      const res = await request({ action: 'revoke', id: REQ, ...(confirm === undefined ? {} : { confirm }) });
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toMatch(/needs confirm: true/);
      expect(res.content[0]!.text).toMatch(/cannot be undone/);
      expect(res.content[0]!.text).toMatch(/Nothing was revoked/);
    }
    expect(sent()).toEqual([]);
    const ok = await request({ action: 'revoke', id: REQ, confirm: true });
    expect(ok.isError).toBeFalsy();
    expect(sent().map((c) => c.path)).toEqual(['/api/v1/workspaces/{ws}/sign-requests/{id}/revoke']);
  });

  it('rejections that send nothing: create without a record, without signers; any other action without an id', async () => {
    const { request, sent } = setup();
    const refusals = [
      await request({ action: 'create', signers: SIGNERS }),
      await request({ action: 'create', database: 'Contracts', record: REC }),
      await request({ action: 'create', database: 'Contracts', record: REC, signers: [] }),
      await request({ action: 'send' }),
      await request({ action: 'remind' }),
      await request({ action: 'revoke', confirm: true }),
      await request({ action: 'seal' }),
    ];
    for (const r of refusals) {
      expect(r.isError, r.content[0]!.text).toBe(true);
      expect(r.content[0]!.text).toMatch(/Nothing was sent/);
    }
    expect(sent()).toEqual([]);
  });

  it('an argument the tool does not have is refused by name (so a link or a code cannot be smuggled in as a param)', async () => {
    const { configs } = setup();
    const keys = Object.keys((configs.get('request_signature')!.inputSchema as unknown as { shape: object }).shape);
    for (const k of ['code', 'signature', 'session', 'sign_url', 'decline_note']) expect(keys).not.toContain(k);
  });
});

describe('ticket #1441 - list_sign_requests', () => {
  it('lists the workspace (filters go through), or one request by id', async () => {
    const { list, sent } = setup();
    await list({ status: 'sent', signer_email: 'ada@example.com', limit: 10, cursor: 'c1' });
    await list({ id: REQ });
    expect(sent().map((c) => [c.method, c.path, c.params?.query, c.params?.path?.id])).toEqual([
      ['GET', '/api/v1/workspaces/{ws}/sign-requests', { record_id: undefined, status: 'sent', signer_email: 'ada@example.com', limit: 10, cursor: 'c1' }, undefined],
      ['GET', '/api/v1/workspaces/{ws}/sign-requests/{id}', undefined, REQ],
    ]);
  });

  it('a record filter needs its database and is passed as record_id', async () => {
    const { list, sent } = setup();
    const refused = await list({ record: REC });
    expect(refused.isError).toBe(true);
    expect(sent()).toEqual([]);
    await list({ database: 'Contracts', record: REC });
    expect(sent()[0]!.params!.query).toMatchObject({ record_id: REC });
  });
});

describe('ticket #1441 - who gets the tools, and what a refusal looks like', () => {
  it('a read-only token sees list_sign_requests and not request_signature; a write token sees both', () => {
    const read = setup({ scope: 'read' });
    expect([...read.handlers.keys()].filter((n) => /sign/.test(n))).toEqual(['list_sign_requests']);
    const write = setup({ scope: 'write' });
    expect([...write.handlers.keys()].filter((n) => /sign/.test(n)).sort()).toEqual(['list_sign_requests', 'request_signature']);
  });

  it('a guest is offered neither (the API answers a guest 403, the role gate is derived from it); a member and an admin get both', () => {
    expect(TOOL_MIN_ROLE['request_signature']).toBe('member');
    expect(TOOL_MIN_ROLE['list_sign_requests']).toBe('member');
    expect([...setup({ role: 'guest' }).handlers.keys()].filter((n) => /sign/.test(n))).toEqual([]);
    for (const role of ['member', 'admin'] as const) expect([...setup({ role }).handlers.keys()].filter((n) => /sign/.test(n)).sort()).toEqual(['list_sign_requests', 'request_signature']);
  });

  it('when the API refuses (a guest, or an outsider with no reach to the record) the model gets the refusal word for word, with no retry', async () => {
    for (const refuse of [
      { status: 403, code: 'forbidden', message: 'Guests cannot send sign requests' },
      { status: 404, code: 'not_found', message: 'Record not found' },
    ]) {
      const { request, list, sent } = setup({ role: 'member', refuse });
      const a = await request({ action: 'create', database: 'Contracts', record: REC, signers: SIGNERS });
      const b = await list({ id: REQ });
      for (const r of [a, b]) {
        expect(r.isError).toBe(true);
        expect(r.content[0]!.text).toContain(refuse.message);
      }
      expect(sent()).toHaveLength(2);
    }
  });

  it('an agent can be given both tools by name (the API, not the tool, refuses a Runner run credential for the mailing actions)', () => {
    const r = resolveToolProfile(new URLSearchParams(`profile=${AGENT_RUN_PROFILE}&tools=request_signature,list_sign_requests`));
    expect(r.ok).toBe(true);
  });
});

describe('ticket #1441 - what the model is told', () => {
  it('request_signature says it emails outside people, that revoke cannot be undone, and that nobody but the signer signs', () => {
    const { configs } = setup({ scope: 'admin', role: 'admin' });
    const d = configs.get('request_signature')!.description as string;
    expect(d).toMatch(/EMAILS/);
    expect(d).toMatch(/outside people/);
    expect(d).toMatch(/CANNOT BE UNDONE/);
    expect(d).toMatch(/never sign, enter a code or decline/);
  });

  it('annotations: the list is read-only; request_signature writes, may overwrite, and reaches outside StoryOS', () => {
    expect(ANNOTATIONS['list_sign_requests']).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(ANNOTATIONS['request_signature']).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });

  it('the list description promises no signer links', () => {
    const { configs } = setup({ scope: 'admin', role: 'admin' });
    expect(configs.get('list_sign_requests')!.description).toMatch(/Signer links are never shown/);
  });
});
