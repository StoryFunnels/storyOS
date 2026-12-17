import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
import { WORKSPACE_VIEW_KEYS, WORKSPACE_VIEW_SETTINGS_KEYS, workspaceView } from './workspace-view.js';

/**
 * Ticket #1442 - list_workspaces handed every connected AI each workspace's WHOLE settings blob: the Linear sync status with every
 * skipped issue's title, team cutover history, GitHub ignored-delivery counts, and "[redacted]" placeholders that say which secrets
 * exist. An AI choosing a workspace needs id, name, slug, description, role and the switches it acts on - nothing else.
 *
 * The fixture is a HEAVY fake workspace (Pinewood Studio, invented data) with the shapes the real blob carries. The API route is
 * deliberately NOT narrowed (the web app reads settings from it), so every check here runs the tool the way a connected AI does.
 */

const SECRET_PLACEHOLDER = '[redacted]';

/** What GET /workspaces returns for a workspace that has used the Linear and GitHub integrations: invented, but the same shape. */
function heavySettings(timeOff: boolean | undefined) {
  const skipped = Array.from({ length: 400 }, (_, i) => ({
    issue: `PIN-${i + 1}`,
    title: `Pinewood harbour mural, permit follow-up number ${i + 1}, waiting on the council`,
    reason: 'no matching team in the cutover map',
  }));
  return {
    ...(timeOff === undefined ? {} : { time_off: timeOff }),
    private_attachments: true,
    agents_may_publish_skills: false,
    default_agent_model: 'claude-opus-4',
    sample_record_ids: ['rec-1', 'rec-2'],
    branding: { logo_url: 'https://pinewood.example/logo.png', accent_color: '#3366ff' },
    linear: {
      api_key: SECRET_PLACEHOLDER,
      webhook_signing_secret: SECRET_PLACEHOLDER,
      sync_status: { state: 'done', skipped },
      cutover: { teams: Array.from({ length: 30 }, (_, i) => ({ team: `PIN-T${i}`, moved_at: '2026-11-02T10:00:00Z', by: 'user-1' })) },
    },
    github: {
      webhook_secret: SECRET_PLACEHOLDER,
      ignored_deliveries: { 'pinewood/not-connected': 812, 'pinewood/also-not-connected': 44 },
    },
    slack: { bot_token: SECRET_PLACEHOLDER },
  };
}

function pinewood(timeOff: boolean | undefined, extra: Record<string, unknown> = {}) {
  return {
    id: 'ws-pinewood',
    name: 'Pinewood Studio',
    slug: 'pinewood-studio',
    description: 'A small design studio',
    role: 'admin',
    settings: heavySettings(timeOff),
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    salesSignalReason: 'fifth_database',
    onboardingNudgeGuestInvitedSentAt: '2026-03-01T00:00:00Z',
    activatedAt: '2026-02-01T00:00:00Z',
    ...extra,
  };
}

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

function setup(workspaces: unknown[], single?: unknown) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const client = {
    GET: async (path: string) => {
      calls.push({ method: 'GET', path });
      if (path === '/api/v1/workspaces') return { data: workspaces };
      if (path === '/api/v1/workspaces/{ws}') return { data: single ?? workspaces[0] };
      return { data: [] };
    },
    PATCH: async (path: string, init: { body?: unknown }) => {
      calls.push({ method: 'PATCH', path, body: init.body });
      return { data: single };
    },
    POST: async (path: string, init: { body?: unknown }) => {
      calls.push({ method: 'POST', path, body: init.body });
      return { data: single };
    },
  };
  const handlers = new Map<string, (a: unknown) => Promise<ToolResult>>();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<ToolResult>) => handlers.set(n, h) } as unknown as McpServer,
    { client, baseUrl: '', token: '' } as never,
    { scope: 'admin', allowRunButton: true },
  );
  return { calls, call: (n: string, a: Record<string, unknown> = {}) => handlers.get(n)!(a) };
}

/** What the connected AI is billed for: the text of the tool result. */
const bytes = (r: ToolResult) => Buffer.byteLength(r.content[0]!.text, 'utf8');

describe('ticket #1442 - list_workspaces returns what picks a workspace, not its plumbing', () => {
  it('returns no Linear, GitHub, Slack or secret-placeholder content, and none of the row\'s internal columns', async () => {
    const { call } = setup([pinewood(true)]);
    const out = (await call('list_workspaces')).content[0]!.text;
    for (const leak of ['linear', 'github', 'slack', SECRET_PLACEHOLDER, 'webhook', 'api_key', 'skipped', 'harbour mural', 'cutover', 'ignored_deliveries', 'pinewood/not-connected', 'sales', 'onboardingNudge', 'activatedAt', 'private_attachments', 'default_agent_model']) {
      expect(out.toLowerCase(), `list_workspaces must not mention "${leak}"`).not.toContain(leak.toLowerCase());
    }
  });

  it('keeps id, name, slug, description and role', async () => {
    const { call } = setup([pinewood(true)]);
    const [ws] = JSON.parse((await call('list_workspaces')).content[0]!.text);
    expect(ws).toMatchObject({ id: 'ws-pinewood', name: 'Pinewood Studio', slug: 'pinewood-studio', description: 'A small design studio', role: 'admin' });
  });

  it('keeps the Time off switch, on or off - and says "off" when the workspace never stored it, rather than leaving the AI to guess', async () => {
    for (const [stored, expected] of [[true, true], [false, false], [undefined, false]] as const) {
      const { call } = setup([pinewood(stored)]);
      const [ws] = JSON.parse((await call('list_workspaces')).content[0]!.text);
      expect(ws.settings, `time_off stored as ${String(stored)}`).toEqual({ time_off: expected });
    }
  });

  it('a workspace with no settings at all still answers time_off: false', async () => {
    const { call } = setup([{ id: 'w', name: 'Bare', slug: 'bare', role: 'member' }]);
    const [ws] = JSON.parse((await call('list_workspaces')).content[0]!.text);
    expect(ws.settings).toEqual({ time_off: false });
  });

  it('an empty account still gets the create_workspace instruction, not an empty list', async () => {
    const { call } = setup([]);
    expect((await call('list_workspaces')).content[0]!.text).toContain('create_workspace');
  });

  it('is much smaller: a heavy workspace answers in under a tenth of what the API sent (before/after bytes are printed)', async () => {
    const heavy = [pinewood(true)];
    const before = Buffer.byteLength(JSON.stringify(heavy, null, 2), 'utf8'); // what list_workspaces returned before this ticket
    const { call } = setup(heavy);
    const after = bytes(await call('list_workspaces'));
    // eslint-disable-next-line no-console
    console.log(`ticket #1442 list_workspaces on a heavy fake workspace: before ${before} bytes, after ${after} bytes (${(100 - (after / before) * 100).toFixed(1)}% smaller)`);
    expect(after).toBeLessThan(before * 0.1);
  });
});

describe('ticket #1442 - the allowlist is pinned (an allowlist, so a future settings key does not leak by default)', () => {
  it('pins the allowed keys exactly: change this list on purpose, with a reason, or not at all', () => {
    expect([...WORKSPACE_VIEW_KEYS].sort()).toEqual(['description', 'id', 'name', 'role', 'settings', 'slug']);
    expect([...WORKSPACE_VIEW_SETTINGS_KEYS].sort()).toEqual(['time_off']);
  });

  it('a settings key and a top-level column that did not exist when this was written are NOT returned', async () => {
    const { call } = setup([pinewood(true, { brand_new_column: 'secret-ish', settings: { ...heavySettings(true), brand_new_setting: { api_key_label: 'x' } } })]);
    const [ws] = JSON.parse((await call('list_workspaces')).content[0]!.text);
    expect(Object.keys(ws).sort()).toEqual(['description', 'id', 'name', 'role', 'settings', 'slug']);
    expect(Object.keys(ws.settings)).toEqual(['time_off']);
    expect(JSON.stringify(ws)).not.toContain('brand_new');
  });

  it('workspaceView never lets a non-boolean time_off through (a corrupt value reads as off)', () => {
    expect(workspaceView({ id: 'w', name: 'n', settings: { time_off: 'yes' } }).settings).toEqual({ time_off: false });
  });
});

describe('ticket #1442 - every other tool that echoes a workspace uses the same view', () => {
  it('get_workspace returns the view, not the whole row and its settings', async () => {
    const { call } = setup([pinewood(true)]);
    const res = await call('get_workspace', { workspace: 'Pinewood Studio' });
    expect(res.isError).toBeUndefined();
    const ws = JSON.parse(res.content[0]!.text);
    expect(Object.keys(ws).sort()).toEqual(['description', 'id', 'name', 'role', 'settings', 'slug']);
    expect(ws.settings).toEqual({ time_off: true });
    expect(res.content[0]!.text).not.toContain(SECRET_PLACEHOLDER);
    expect(res.content[0]!.text).not.toContain('harbour mural');
  });

  it('update_workspace echoes the view, and still sends only what was asked', async () => {
    const { call, calls } = setup([pinewood(false)], pinewood(true));
    const res = await call('update_workspace', { workspace: 'Pinewood Studio', time_off: true });
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ time_off: true });
    const out = res.content[0]!.text;
    expect(out).toContain('"time_off": true');
    expect(out).toContain('Time off is on'); // the #1422 next-step hint survives
    for (const leak of [SECRET_PLACEHOLDER, 'linear', 'github', 'harbour mural', 'private_attachments']) expect(out.toLowerCase()).not.toContain(leak.toLowerCase());
  });

  it('create_workspace echoes the view too', async () => {
    const { call } = setup([], pinewood(false));
    const out = JSON.parse((await call('create_workspace', { name: 'Pinewood Studio' })).content[0]!.text);
    expect(Object.keys(out.workspace).sort()).toEqual(['description', 'id', 'name', 'role', 'settings', 'slug']);
    expect(JSON.stringify(out)).not.toContain(SECRET_PLACEHOLDER);
  });

  it('name resolution still works from the full list the API returns (the narrowing is on what the AI READS)', async () => {
    const { call } = setup([pinewood(true)]);
    for (const ref of ['ws-pinewood', 'pinewood-studio', 'Pinewood Studio']) expect((await call('get_workspace', { workspace: ref })).isError, ref).toBeUndefined();
  });
});
