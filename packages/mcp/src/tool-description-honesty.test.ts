import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registerTools } from './tools.js';

const REPO = join(import.meta.dirname, '..', '..', '..');

/**
 * #832 AC7 — a tool description is not documentation, it is instructions a model acts on.
 * Two of them told every connected AI to use an in-app Skills list and an in-app Run
 * button that do not exist; the agent relayed that to a person and then blamed its own
 * design. The two were written at different times by different people, so a convention
 * alone would not have held.
 *
 * THE MECHANISM, not a banned-phrase list: any sentence that CLAIMS a place in the app
 * ("in-app", "in the app", "in the UI", "app Inbox", "Settings → X", "press ... button")
 * must be backed by an entry below that names the claim AND a web path that must exist.
 * A claim with no entry fails; an entry whose path has been deleted fails too, so the
 * allowance cannot outlive the surface. To describe a new in-app place, build it first.
 */
const CLAIM =
  /\bin[- ]app\b|\bin the app\b|\bin the UI\b|\bapp (?:Inbox|[A-Z]\w+ page)\b|Settings\s*(?:→|>|›|->)\s*\w+|\bpress(?:ing)? (?:the )?"[^"]+"/gi;

/**
 * ticket #1535 - a Settings path is checked against the app's own nav, not against a list kept here. `Settings > General` told every
 * connected AI to look for the AI-sharing switch on a page that does not hold it (it moved to Agent rules in PR #1411) and the
 * guard did not notice, because it only knew the `→` arrow. Both arrows are claims, and the label after either must be a real
 * page in `SETTINGS_PAGES` (apps/web/src/lib/settings-nav.ts), read from the file so a renamed page turns this red.
 */
const SETTINGS_PATH = /Settings\s*(?:→|>|›|->)\s*/g;
function settingsLabels(): string[] {
  const src = readFileSync(join(REPO, 'apps/web/src/lib/settings-nav.ts'), 'utf8');
  const body = src.slice(src.indexOf('export const SETTINGS_PAGES'));
  return [...body.matchAll(/label:\s*'([^']+)'/g)].map((m) => m[1]!).sort((a, b) => b.length - a.length);
}
/** The Settings paths in `text` whose label is not a real settings page. Longest label wins, so `Agent rules` is not `Agent`. */
export function badSettingsPaths(text: string, labels: string[] = settingsLabels()): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(SETTINGS_PATH)) {
    const rest = text.slice(m.index! + m[0].length);
    if (!labels.some((l) => rest.startsWith(l))) bad.push(text.slice(m.index!, m.index! + m[0].length + 24).replace(/\s+/g, ' '));
  }
  return bad;
}

const SURFACES: Array<{ tool: string; claim: RegExp; path: string; why: string }> = [
  { tool: 'list_approvals', claim: /app Inbox/i, path: 'apps/web/src/app/w/[ws]/inbox/page.tsx', why: 'approvals are decided in the Inbox' },
  { tool: 'create_skill', claim: /app Inbox/i, path: 'apps/web/src/app/w/[ws]/inbox/page.tsx', why: 'a public-skill approval (#867 AC3) is decided in the Inbox, like any approval' },
  { tool: 'update_skill', claim: /app Inbox/i, path: 'apps/web/src/app/w/[ws]/inbox/page.tsx', why: 'a public-skill approval (#867 AC3) is decided in the Inbox, like any approval' },
  { tool: 'get_runs', claim: /app Runs page/i, path: 'apps/web/src/app/w/[ws]/runs', why: 'failed actions are re-run from the Runs page' },
  { tool: 'list_connections', claim: /in the app/i, path: 'apps/web/src/app/w/[ws]/settings/integrations', why: 'accounts are connected here (Settings → Integrations; /connections only redirects there, ticket #1188)' },
  { tool: 'create_source', claim: /in the app/i, path: 'apps/web/src/app/w/[ws]/settings/integrations', why: 'accounts are connected here (Settings → Integrations)' },
  { tool: 'import_from_tool', claim: /in the app/i, path: 'apps/web/src/app/w/[ws]/settings/integrations', why: 'the source account is connected here' },
  { tool: 'delete_webhook', claim: /made in the app/i, path: 'apps/web/src/app/w/[ws]/settings/webhooks/page.tsx', why: 'webhook subscriptions are created here' },
];

function descriptions(withFullText = false): Array<{ tool: string; text: string }> {
  const out: Array<{ tool: string; text: string }> = [];
  const notes = registerTools(
    { registerTool: (name: string, config: { description?: string }) => out.push({ tool: name, text: config.description ?? '' }) } as never,
    { client: {} as never, baseUrl: 'http://test', token: 'tok' },
  );
  // ticket #1262: a claim hidden in the part of a description that moved to get_started is still a claim; scan the FULL text, and the
  // listed lead too (the lead can say something the full text does not, e.g. a hand-written short).
  if (withFullText) {
    for (const [tool, text] of notes) {
      const entry = out.find((d) => d.tool === tool)!;
      entry.text = `${entry.text}\n${text}`;
    }
  }
  return out;
}

describe('#832 AC7 — no tool description points at a surface that does not exist', () => {
  it('registers the full catalogue (guards against the scan silently covering nothing)', () => {
    const all = descriptions();
    expect(all.length).toBeGreaterThan(150);
    expect(all.map((d) => d.tool)).toEqual(expect.arrayContaining(['list_skills', 'run_skill', 'create_skill']));
  });

  it('every claim about an app surface is backed by a surface that exists', () => {
    const unbacked: string[] = [];
    for (const { tool, text } of descriptions(true)) {
      for (const m of text.matchAll(CLAIM)) {
        if (/^Settings/i.test(m[0])) continue; // a Settings path is backed by the nav itself (the test below)
        const entry = SURFACES.find((s) => s.tool === tool && s.claim.test(text.slice(Math.max(0, m.index! - 40), m.index! + m[0].length + 40)));
        if (!entry) unbacked.push(`${tool}: "${m[0]}"`);
      }
    }
    expect(unbacked, 'a description claims an in-app place with no backing entry in SURFACES').toEqual([]);
  });

  it('every Settings path names a page that exists in the settings nav, whichever arrow it uses (ticket #1535)', () => {
    const wrong: string[] = [];
    let seen = 0;
    for (const { tool, text } of descriptions(true)) {
      seen += [...text.matchAll(SETTINGS_PATH)].length;
      for (const b of badSettingsPaths(text)) wrong.push(`${tool}: "${b}"`);
    }
    expect(seen, 'the scan sees Settings paths (it is not walking nothing)').toBeGreaterThan(3);
    expect(wrong, 'a description names a Settings page the app does not have').toEqual([]);
  });

  it('the Settings check can fail: both arrows, the old General path and the old Connections path', () => {
    const labels = ['General', 'Agent rules', 'Integrations', 'Runners', 'Connect your AI'];
    expect(badSettingsPaths('switch it on in Settings → Agent rules', labels)).toEqual([]);
    expect(badSettingsPaths('switch it on in Settings > Agent rules', labels)).toEqual([]);
    expect(badSettingsPaths('switch it on in Settings > Workspace sharing', labels)).toHaveLength(1);
    expect(badSettingsPaths('connect it in Settings → Connections', labels)).toHaveLength(1);
    expect(badSettingsPaths('see Settings -> Connections or Settings › Nope', labels)).toHaveLength(2);
    // `Agent` alone is not a page: the longest real label has to match.
    expect(badSettingsPaths('Settings → Agent only', labels)).toHaveLength(1);
  });

  it('the AI-sharing switch is named where it lives: Agent rules, not General (PR #1411 moved it; ticket #1535)', () => {
    // A label check cannot know WHICH page holds a switch, and `General` is a real page, so this one is pinned by hand.
    const by = new Map(descriptions(true).map((d) => [d.tool, d.text]));
    for (const tool of ['create_skill', 'import_skill']) {
      expect(by.get(tool), tool).toContain('Settings → Agent rules');
      expect(by.get(tool), tool).not.toMatch(/Settings\s*(?:→|>|›|->)\s*General/);
    }
  });

  it('share_view describes the public page as it works today, not as "no web page yet" (the page has existed since PR #562; ticket #1535)', () => {
    const by = new Map(descriptions(true).map((d) => [d.tool, d.text]));
    const text = by.get('share_view')!;
    expect(text).not.toMatch(/no web page|API half only|not yet|yet\b/i);
    expect(text).toContain('/v/');
    expect(text).toMatch(/read-only/);
    expect(text).toMatch(/personal view/);
    expect(text).toContain('embed=1');
  });

  it('the real nav still carries the labels the descriptions rely on', () => {
    for (const l of ['Agent rules', 'Integrations', 'Runners', 'Connect your AI', 'General']) expect(settingsLabels()).toContain(l);
  });

  it('every allowed surface still exists in apps/web', () => {
    for (const s of SURFACES) expect(existsSync(join(REPO, s.path)), `${s.tool}: ${s.path} (${s.why})`).toBe(true);
  });

  it('the skill tools say what they do and nothing about a Skills list or Run button', () => {
    const skill = descriptions().filter((d) => ['list_skills', 'run_skill', 'create_skill', 'update_skill'].includes(d.tool));
    expect(skill).toHaveLength(4);
    for (const { tool, text } of skill) {
      expect(text, tool).not.toMatch(/in[- ]app|Skills list|Run button|pressing/i);
    }
    // And run_skill keeps the BYO-AI contract unmissable (#832 AC4).
    const run = skill.find((d) => d.tool === 'run_skill')!.text;
    // #1260: the old wording ("no managed AI runtime yet … StoryOS executes nothing") was stale — a managed model exists for agents set
    // to "StoryOS AI". What is still true, and pinned here, is that THIS call invokes no model and the caller carries the skill out.
    expect(run).toMatch(/invokes NO model/);
    expect(run).toMatch(/YOU — the connected AI/);
    expect(run).not.toMatch(/no managed AI runtime/i);
  });

  it('#868 AC5: create_skill / update_skill descriptions match the visibility SCHEMA exactly (every accepted tier named, no tier claimed unavailable that the schema accepts)', () => {
    const cfgs = new Map<string, { description?: string; inputSchema?: Record<string, unknown> }>();
    const notes = registerTools({ registerTool: (n: string, c: never) => void cfgs.set(n, c) } as never, {
      client: {} as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    // ticket #1262: the listed description is a short lead; the tier-by-tier wording is in the full text get_started returns.
    for (const [n, full] of notes) cfgs.set(n, { ...cfgs.get(n)!, description: full });
    type Arg = { safeParse: (v: unknown) => { success: boolean } };
    const ALL = ['personal', 'members', 'shared', 'public'];
    for (const tool of ['create_skill', 'update_skill']) {
      const cfg = cfgs.get(tool)!;
      const schema = cfg.inputSchema as unknown as { shape?: Record<string, Arg> } & Record<string, Arg>;
      const arg = (schema.shape ?? schema)['visibility']!;
      const accepted = ALL.filter((t) => arg.safeParse(t).success);
      // Every tier the schema accepts is named in the description (a model reads only the description).
      for (const tier of accepted) expect(cfg.description, `${tool} names \`${tier}\``).toContain(tier);
      // A tier the schema accepts is never described as not available.
      if (accepted.includes('members')) {
        expect(cfg.description, `${tool} must not say sharing with chosen people is unavailable`).not.toMatch(/chosen people (is|are) not|not available to AI|is not offered/i);
      }
      // And the argument that carries the people exists exactly when `members` is accepted.
      expect(Boolean((schema.shape ?? schema)['members']), `${tool} has a members argument iff the tier is accepted`).toBe(accepted.includes('members'));
    }
  });

  it('#1260: the corrected descriptions stay corrected (reverting any one turns this red)', () => {
    const by = new Map(descriptions().map((d) => [d.tool, d.text]));
    // (a) The Runner serves Claude Code only; no description may name the Cursor editor.
    for (const [tool, text] of by) expect(text, `${tool} must not mention Cursor`).not.toMatch(/\bCursor\b/); // lower-case `cursor` is pagination / a sync cursor, not the editor
    expect(by.get('list_runners')).toMatch(/Claude Code/);
    // (b) A wake with no Runner queues, and is cancelled after 7 days (runners/run-state.ts, wake.constants.ts).
    expect(by.get('create_automation')).toContain('a wake queues and runs when an active, online Runner claims it (a wake nobody serves for 7 days is cancelled)');
    // (1) A personal access token carries an enforced scope (api_tokens.scope, auth.guard.ts:139); only OAuth has none.
    expect(by.get('list_ai_connections')).toContain('A personal access token (connected: token) DOES carry a scope, read, write or admin');
    expect(by.get('list_ai_connections')).not.toMatch(/^.*\. A connection has no access level of its own/);
    // (2) A member-only send_email is the one outward step an agent's write does not stage (action-classes.ts:101-104).
    expect(by.get('create_agent_trigger')).toContain("a send_email whose recipients (to and cc) are all active workspace members runs as configured unless the agent's approval_policy lists email");
  });

  it('#1260 (ticket #1262): the same corrections hold in the FULL text get_started returns, where the long wording now lives', () => {
    // The listed description is a short lead; the pinned sentences are kept in BOTH places. Moving a phrase out of one must not
    // quietly leave the other stale, and neither may name the Cursor editor.
    const full = new Map<string, string>();
    const notes = registerTools({ registerTool: (n: string, c: { description?: string }) => void full.set(n, c.description ?? '') } as never, {
      client: {} as never,
      baseUrl: 'http://test',
      token: 'tok',
    });
    for (const [n, text] of notes) full.set(n, text);
    for (const [tool, text] of full) expect(text, `${tool} must not mention Cursor`).not.toMatch(/\bCursor\b/);
    expect(full.get('list_runners')).toMatch(/Claude Code/);
    expect(full.get('create_automation')).toContain('a wake queues and runs when an active, online Runner claims it (a wake nobody serves for 7 days is cancelled)');
    expect(full.get('list_ai_connections')).toContain('A personal access token (connected: token) DOES carry a scope, read, write or admin');
    expect(full.get('list_ai_connections')).not.toMatch(/^.*\. A connection has no access level of its own/);
    expect(full.get('create_agent_trigger')).toContain("a send_email whose recipients (to and cc) are all active workspace members runs as configured unless the agent's approval_policy lists email");
  });

  it('the guard can fail: it flags the exact sentence that misled the agent', () => {
    const bad = 'the same visibility rule the in-app Skills list enforces';
    expect([...bad.matchAll(CLAIM)].map((m) => m[0])).toEqual(['in-app']);
    const bad2 = 'same bookkeeping as pressing "Run" in-app';
    expect([...bad2.matchAll(CLAIM)].map((m) => m[0])).toEqual(['pressing "Run"', 'in-app']);
    // A button FIELD on a record is a product concept, not a claim about the UI.
    expect([...'Press a button field on a record'.matchAll(CLAIM)]).toHaveLength(0);
  });
});
