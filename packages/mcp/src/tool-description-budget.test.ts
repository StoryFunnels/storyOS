import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MCP_TOOL_NAMES } from '@storyos/schemas';
import { SHORT_DESCRIPTION_CAP, registerTools, shortenDescription, toolNotesSection } from './tools.js';
import { AGENT_RUN_BASE_TOOLS, AGENT_RUN_PROFILE, INTERNAL_PROFILE, INTERNAL_TOOLS, resolveToolProfile } from './tool-profiles.js';
import type { Ctx, EffectiveScope } from './client.js';

/**
 * ticket #1262 - MCP is too heavy for capped clients. Every description a client lists is billed on every request of every session
 * (214 tools were ~97.7k characters of descriptions before this ticket), so the budget below is a test, not a convention: a new tool
 * with a long paragraph fails here, and the paragraph belongs in get_started's TOOL NOTES (a get_started RESULT is only loaded when
 * called, so it costs a capped client nothing up front).
 *
 * Everything is derived from the LIVE registry (registerTools against a recording server). A hand-copied list of tool names would pass
 * for exactly the names it omits.
 */
const TOTAL_CAP = 60_000;
const PER_TOOL_CAP = 1_500;

const ctx = { client: {} as never, baseUrl: 'http://t', token: 't' } as Ctx;
const ADMIN: EffectiveScope = { scope: 'admin', allowRunButton: true };

type Registered = { descriptions: Map<string, string>; notes: ReadonlyMap<string, string>; started: (section?: string) => Promise<string> };
function register(effective: EffectiveScope): Registered {
  const descriptions = new Map<string, string>();
  const handlers = new Map<string, (a: unknown) => Promise<{ content: Array<{ text: string }> }>>();
  const notes = registerTools(
    {
      registerTool: (n: string, c: { description?: string }, h: never) => {
        descriptions.set(n, c.description ?? '');
        handlers.set(n, h);
      },
    } as never,
    ctx,
    effective,
  );
  return { descriptions, notes, started: async (section?: string) => (await handlers.get('get_started')!(section === undefined ? {} : { section })).content[0]!.text };
}

const customer = register(ADMIN);
const internal = register({ ...ADMIN, internal: true });

/** ticket #1262 (section): a tool's full text is its own get_started section, headed `[tool]`. */
async function noteIn(r: Registered, tool: string): Promise<string> {
  const text = await r.started(toolNotesSection(tool));
  return text.startsWith(`[${tool}]\n`) ? text.slice(tool.length + 3) : '';
}

describe('ticket #1262 - the description budget', () => {
  it('covers the whole registry (so the caps below are not measuring a prefix of reality)', () => {
    expect(customer.descriptions.size).toBeGreaterThan(150);
  });

  it(`the descriptions total at most ${TOTAL_CAP} characters`, () => {
    const total = [...customer.descriptions.values()].reduce((sum, d) => sum + d.length, 0);
    expect(total, `total description characters (was 97,703 over 214 tools before ticket #1262)`).toBeLessThanOrEqual(TOTAL_CAP);
  });

  it(`no single description is longer than ${PER_TOOL_CAP} characters`, () => {
    const over = [...customer.descriptions].filter(([, d]) => d.length > PER_TOOL_CAP).map(([n, d]) => `${n} (${d.length})`);
    expect(over, 'put the long reference text in the description and let reg() move it to get_started, or hand-write a `short` lead').toEqual([]);
  });

  it('the internal profile is not smaller than the customer surface, and costs more only by the internal tools', () => {
    expect(internal.descriptions.size).toBe(customer.descriptions.size + INTERNAL_TOOLS.size);
  });
});

describe('ticket #1262 - maintainer tools are not on any customer profile', () => {
  // Derived from the live INTERNAL registry by shape of name, so a NEW tool of the same kind fails here instead of slipping in.
  const maintainerShaped = [...internal.descriptions.keys()].filter((n) => /branch_name|pinned_tabs|dismissed_hints|icon_set/.test(n));

  it('finds the six the ticket names (the pattern is not matching nothing)', () => {
    expect(maintainerShaped.sort()).toEqual(
      ['get_branch_name', 'get_dismissed_hints', 'get_pinned_tabs', 'list_icon_set', 'set_dismissed_hints', 'set_pinned_tabs'].sort(),
    );
  });

  it('every one of them is internal-only: not registered for a customer at any scope, absent from the choosable tool names', () => {
    for (const n of maintainerShaped) {
      expect(INTERNAL_TOOLS.has(n), `${n} must be in INTERNAL_TOOLS (tool-profiles.ts)`).toBe(true);
      expect(customer.descriptions.has(n), `${n} is offered to a customer`).toBe(false);
      expect(internal.descriptions.has(n), `${n} must still exist for the internal profile`).toBe(true);
      expect(MCP_TOOL_NAMES, `${n} must not be a choosable agent tool`).not.toContain(n);
      for (const scope of ['read', 'write'] as const) {
        expect(register({ scope, allowRunButton: true }).descriptions.has(n), `${n} at ${scope}`).toBe(false);
      }
    }
  });

  it('the agent-run profile does not list them, and `tools=` cannot add them back', () => {
    for (const n of maintainerShaped) expect(AGENT_RUN_BASE_TOOLS as readonly string[]).not.toContain(n);
    const r = resolveToolProfile(new URLSearchParams(`profile=${AGENT_RUN_PROFILE}&tools=${maintainerShaped.join(',')}`));
    if (!r.ok) throw new Error(r.error);
    const offered = register({ scope: 'admin', allowRunButton: true, role: 'admin', onlyTools: r.allow });
    for (const n of maintainerShaped) expect(offered.descriptions.has(n), `${n} via tools=`).toBe(false);
  });

  it('?profile=internal offers every tool plus the maintainer ones; an unknown profile is still an error', () => {
    const r = resolveToolProfile(new URLSearchParams(`profile=${INTERNAL_PROFILE}`));
    expect(r).toEqual({ ok: true, allow: undefined, internal: true });
    expect(resolveToolProfile(new URLSearchParams('profile=nope')).ok).toBe(false);
    expect(resolveToolProfile(new URLSearchParams(`profile=${INTERNAL_PROFILE}&tools=get_record`)).ok).toBe(false);
  });

  it('list_youtube_channels stays on the customer surface: the web sources dialog and create_source for youtube.* use it', () => {
    expect(customer.descriptions.has('list_youtube_channels')).toBe(true);
    expect(INTERNAL_TOOLS.has('list_youtube_channels')).toBe(false);
  });
});

describe('ticket #1262 - a short description carries its pointer, and the grammar is in get_started', () => {
  it('every shortened tool points at get_started, and every pointer has a note to land on', async () => {
    expect(customer.notes.size).toBeGreaterThan(80);
    for (const [tool, full] of customer.notes) {
      const listed = customer.descriptions.get(tool)!;
      expect(listed, `${tool}: listed description must point at its own section`).toContain(`[More: get_started section "${tool}"]`);
      expect(listed.length, `${tool}: a shortened description is shorter than the full one`).toBeLessThan(full.length);
      expect((await noteIn(customer, tool)).trim(), `${tool}: get_started must carry its full text`).toBe(full.trim());
    }
  });

  it('a tool that was not shortened does not claim notes it does not have', () => {
    for (const [tool, listed] of customer.descriptions) {
      if (!customer.notes.has(tool)) expect(listed, tool).not.toContain('[More: get_started');
    }
  });

  it('the four reference grammars the ticket names point at their own section by name', () => {
    for (const tool of ['create_automation', 'install_pack', 'add_field', 'create_source']) {
      expect(customer.descriptions.get(tool)!, tool).toContain(`[More: get_started section "${tool}"]`);
      expect(customer.descriptions.get(tool)!.length, tool).toBeLessThan(1_000);
    }
  });

  // An AI reading get_started must still be able to BUILD an automation and INSTALL a pack: the moved grammar is asserted, phrase by phrase.
  const GRAMMAR: Record<string, RegExp[]> = {
    create_automation: [
      /TRIGGERS: /,
      /\{type:"record_created"\}/,
      /\{type:"record_updated", field\?:"<name>"\}/,
      /\{type:"record_linked", relation_field:"<name>", direction\?:"link"\|"unlink"\}/,
      /\{type:"schedule", every:"minutes"\|"hour"\|"day"\|"week"/,
      /BELOW 10 is refused/,
      /weekdays\?:\[0-6,\.\.\.\]/,
      /\{type:"webhook_received"\}/,
      /ACTIONS \(array\): set_values\{values\}/,
      /create_record\{database, values, link_via_relation_field\?\}/,
      /create_records\{database, count, values/,
      /notify_user\{user:"@me"\|"@member:<id>"/,
      /send_email\{connection_id, to, subject, body_markdown\}/,
      /http_request\{method, url, headers\?, body_template\?, connection_id\?, capture\?/,
      /run_agent\{agent, prompt\?, target\?:"trigger_record"/,
      /TEMPLATE TOKENS usable in any templated field/,
      /\{changesSummary\}/,
      /TOP-N SET/,
      /Private and internal addresses are refused on http_request/,
      /SCHEDULED and TRIGGERED rules, not only from buttons/,
    ],
    install_pack: [
      /Install a Business Pack by slug \(from list_packs\)/,
      /Set preview to see exactly what it would do WITHOUT changing anything/,
      /`gains`/,
      /update_agents/,
      /existing_elsewhere/,
      /reuse_databases \{"Name": database_id\}/,
      /enable_automations/,
      /enable_agent_triggers/,
      /required_packs \{"agency-os": "also_install"\}/,
      /rolled back/,
      /\$agent:deal-coach/,
    ],
    add_field: [
      /Add a field to a database\. For select\/multi_select\/workflow pass options as labels/,
      /To do \/ In progress \/ Done/,
      /Formula config: \{expression, format\?, currency_code\?, precision\?\}/,
      /currency REQUIRES a 3-letter currency_code/,
      /Rollup config: \{relation_field_id, op\}/,
      /count\|sum\|avg\|min\|max/,
      /first\|last/,
      /AI field config: \{prompt, output\}/,
      /\{kind:"choice", options:\["a","b"\]\}/,
    ],
    create_source: [
      /CREDENTIALS NEVER PASS THROUGH THIS TOOL/,
      /field_mapping maps the provider's external keys to fields in THIS database/,
      /direction is "in"/,
      /external_key_field is the field holding the provider's stable id/,
      /config\.conflict_policy/,
      /"external_wins" \(default/,
      /config\.write_back must ALSO be true/,
      /require_approval_for_push/,
      /Defaults to a daily sync/,
    ],
  };

  for (const [tool, phrases] of Object.entries(GRAMMAR)) {
    it(`get_started carries ${tool}'s whole grammar (${phrases.length} key phrases)`, async () => {
      const note = await noteIn(customer, tool);
      expect(note.length, `${tool} has a note`).toBeGreaterThan(1_000);
      for (const re of phrases) expect(note, `${tool}: ${re}`).toMatch(re);
    });
  }

  it('the long grammars come FIRST in the index, so a client that lists it in order meets them before the generated tail', async () => {
    const started = await customer.started();
    const at = (t: string) => started.indexOf(`\n${toolNotesSection(t)}\n`);
    const generated = [...customer.notes.keys()].find((t) => !/^(create_automation|install_pack|add_field|create_source|create_agent_trigger|create_skill|update_skill|run_skill|get_history|get_my_work|list_agent_wakes|list_runners|list_ai_connections|get_agent_budget|get_agent_usage|list_agent_write_gates)$/.test(t))!;
    for (const t of ['create_automation', 'install_pack', 'add_field', 'create_source']) expect(at(t), t).toBeGreaterThan(0);
    for (const t of ['create_automation', 'install_pack', 'add_field', 'create_source']) expect(at(t), `${t} before ${generated}`).toBeLessThan(at(generated));
  });

  it('get_agent_usage never reads as a bill: the short text says estimated and not a bill, and the full note adds at API prices, "at least", and keep the model name as reported (ticket #1486)', () => {
    const short = customer.descriptions.get('get_agent_usage')!;
    expect(short).toMatch(/Estimated usage/);
    expect(short).toMatch(/not a bill/);
    const full = customer.notes.get('get_agent_usage')!;
    expect(full).toMatch(/NOT a bill/);
    expect(full).toMatch(/estimate at API prices/i);
    expect(full).toMatch(/\\?"at least\\?"/);
    expect(full).toMatch(/customer's own AI account/);
    expect(full).toMatch(/runs_without_cost/);
    expect(full).toMatch(/exactly as the tool reported it, version included/);
    expect(full).toMatch(/null, never 0/);
  });

  it('what a shortened description still says at call time (the essentials), so a model that never calls get_started is not misled', () => {
    const d = (t: string) => customer.descriptions.get(t)!;
    expect(d('create_automation')).toContain('a wake queues and runs when an active, online Runner claims it (a wake nobody serves for 7 days is cancelled)');
    expect(d('create_automation')).toMatch(/send real email, call any public HTTP API and post to Slack/);
    expect(d('create_automation')).toContain('below 10 is refused');
    expect(d('install_pack')).toContain('`preview: true` reports, changing nothing');
    expect(d('install_pack')).toContain('SWITCHED OFF');
    expect(d('add_field')).toContain('`workflow` is the type of the one lifecycle status field');
    expect(d('create_source')).toContain('CREDENTIALS NEVER PASS THROUGH THIS TOOL');
    expect(d('create_agent_trigger')).toContain("a send_email whose recipients (to and cc) are all active workspace members runs as configured unless the agent's approval_policy lists email");
    expect(d('delete_webhook')).toMatch(/permanently/);
    expect(d('delete_space')).toMatch(/`confirm` must be true \(boolean\)/);
  });

  it('the params that used to say "see the tool description" now name where the shapes are', () => {
    const cfgs = new Map<string, { inputSchema?: unknown }>();
    registerTools({ registerTool: (n: string, c: never) => void cfgs.set(n, c) } as never, ctx, ADMIN);
    // What a client actually receives: the JSON schema the SDK derives from the registered zod object.
    const json = z.toJSONSchema(cfgs.get('create_automation')!.inputSchema as never, { io: 'input', unrepresentable: 'any' }) as { properties: Record<string, { description?: string }> };
    expect(json.properties.trigger!.description).toContain(`get_started section "TOOL NOTES create_automation"`);
    expect(json.properties.actions!.description).toContain(`get_started section "TOOL NOTES create_automation"`);
  });
});

describe('ticket #1262 - the agent-run profile keeps each description whole', () => {
  it('and offers get_started (parameter hints point at it), so a Runner run never reads a pointer to a tool it lacks', () => {
    const r = resolveToolProfile(new URLSearchParams(`profile=${AGENT_RUN_PROFILE}`));
    if (!r.ok) throw new Error(r.error);
    const run = register({ scope: 'write', allowRunButton: false, role: 'member', onlyTools: r.allow, ...(r.wholeDescriptions ? { wholeDescriptions: true } : {}) });
    expect(r.wholeDescriptions).toBe(true);
    expect(run.descriptions.has('get_started')).toBe(true);
    expect(run.notes.size).toBe(0);
    for (const [tool, d] of run.descriptions) {
      expect(d, tool).not.toContain('[More: get_started');
      // and it is the very text the full registry keeps in get_started
      expect(customer.notes.get(tool) ?? customer.descriptions.get(tool), tool).toBe(d);
    }
  });
});

describe('ticket #1262 - ICONS replaces list_icon_set for a customer', () => {
  it('get_started lists the icon names the icon param takes, so the tool the param used to name is not missed', async () => {
    const started = await customer.started('ICONS');
    expect(started).toMatch(/ICONS - |ICONS — /);
    expect(started).toContain('set:');
    expect(started).toContain('brand:');
    expect(started).toContain('rocket');
    expect(started).toContain('github');
  });
});

/**
 * ticket #1508 - the 60,000-character total sat within ~100 characters of its cap, so every PR that added a description was ejected
 * by the merge queue. These tools had hand-written leads (or generated ones) longer than what a model needs at call time; the detail
 * now lives ONLY in get_started's TOOL NOTES (the full description is unchanged and is what that section returns).
 *
 * `lead` is a CEILING (measured length + 5) for the listed description (lead + pointer), so re-inflating one of them fails here even while the total is still
 * under the cap (a total alone cannot catch one tool growing back by 150 characters). `kept` is text that left the lead and must still
 * be reachable through get_started - it is asserted against the section a model actually fetches, not against the source.
 */
const TRIMMED_BY_1508: Record<string, { lead: number; kept: string[] }> = {
  get_my_work: { lead: 444, kept: ['rule_label', 'recent'] },
  create_source: { lead: 469, kept: ['list_source_providers', 'discover_source_fields'] },
  create_skill: { lead: 435, kept: ['authored by an agent', 'list_skill_templates'] },
  update_skill: { lead: 417, kept: ['get_skill'] },
  list_social_publishes: { lead: 376, kept: ['next_attempt_at'] },
  list_approvals: { lead: 387, kept: ['rule_id'] },
  get_runs: { lead: 350, kept: ['awaiting_approval_count'] },
  get_agent_scope: { lead: 404, kept: ['nothing is expanded at hire'] },
  delete_webhook: { lead: 320, kept: ['signing secret', 'enabled:false'] },
  list_connection_providers: { lead: 384, kept: ['operator has not set the env var'] },
  list_audit_log: { lead: 341, kept: ['1095', 'field_change'] },
  list_portal_activity: { lead: 359, kept: ['user-agent'] },
  list_agent_write_gates: { lead: 363, kept: ['cannot read its own gates'] },
  list_automations: { lead: 300, kept: ['field/relation names resolved'] },
  convert_user_field_to_members_relation: { lead: 326, kept: ['dry-run result previews'] },
  run_skill: { lead: 348, kept: ['saved text from its author'] },
  list_agent_activity: { lead: 278, kept: ['under whose authority'] },
  list_skills: { lead: 300, kept: ['Only me'] },
  update_records: { lead: 278, kept: ['set status to Done'] },
  duplicate_database: { lead: 261, kept: ['api_names are preserved'] },
  list_relations: { lead: 259, kept: ['what would break if I deleted this'] },
};

describe('ticket #1508 - descriptions trimmed to free the budget, their detail kept in TOOL NOTES', () => {
  it('each trimmed tool is still shortened, inside its ceiling, and says what it is for before the pointer', () => {
    for (const [tool, { lead }] of Object.entries(TRIMMED_BY_1508)) {
      const listed = customer.descriptions.get(tool)!;
      expect(customer.notes.has(tool), `${tool}: still has a get_started section`).toBe(true);
      expect(listed.length, `${tool}: listed description (${listed.length}) over its ceiling ${lead}; put detail in the full description, not the lead`).toBeLessThanOrEqual(lead);
      expect(listed.endsWith(`[More: get_started section "${tool}"]`), tool).toBe(true);
      expect(listed.length, `${tool}: a lead is at least a sentence, not a stub`).toBeGreaterThan(150);
    }
  });

  it("the full text of each is in its own get_started section, verbatim, with the detail the lead no longer carries", async () => {
    for (const [tool, { kept }] of Object.entries(TRIMMED_BY_1508)) {
      const full = customer.notes.get(tool)!;
      const section = await noteIn(customer, tool);
      expect(section.trim(), `${tool}: get_started returns the full description`).toBe(full.trim());
      for (const phrase of kept) expect(section, `${tool}: "${phrase}" must stay reachable via get_started`).toContain(phrase);
    }
  });

  it('an irreversible or outward-reaching tool still says so IN THE LEAD (a model reads only the lead at call time)', () => {
    const listed = (t: string) => customer.descriptions.get(t)!;
    expect(listed('delete_webhook')).toContain('CANNOT BE UNDONE');
    expect(listed('delete_webhook')).toContain('`confirm` must be true');
    expect(listed('create_source')).toContain('CREDENTIALS NEVER PASS THROUGH THIS TOOL');
    expect(listed('create_skill')).toContain('SHARED with the whole workspace');
    expect(listed('convert_user_field_to_members_relation')).toContain('DRY RUN BY DEFAULT');
    expect(listed('update_records')).toContain('NOT changed');
    expect(listed('list_agent_write_gates')).toContain('NOTHING changes until a person approves');
  });

  it('the trimmed leads are still told apart: no two of them open with the same words', () => {
    const openings = Object.keys(TRIMMED_BY_1508).map((t) => customer.descriptions.get(t)!.split(/\s+/).slice(0, 6).join(' '));
    expect(new Set(openings).size).toBe(openings.length);
  });
});

/**
 * ticket #1508 - nothing creeps back. The 60,000 total above says the catalogue fits; it cannot say WHICH tool grew, and one lead
 * growing by 200 characters passes it until the day a new tool no longer fits. So every listed description (lead + pointer) is held to
 * LEAD_CAP, and a tool that needs more is named here WITH its reason and its own ceiling (measured length + 5). The reasons are the
 * point: a lead earns extra length by carrying something a model must read at call time, not because it was easier to write.
 *
 * Deliberately NOT asserted: how much headroom the total has. Ticket #1508 freed 6,000+ characters; a test pinning that forever would
 * fail the day a good tool is added, and the answer would be to loosen it. The total cap and this per-tool cap are the guards.
 */
const LEAD_CAP = 340;
const SAFETY = 'an approval, permission or irreversibility rule a model must read before calling';
const LONG_LEADS: Record<string, { max: number; why: string }> = {
  create_agent_trigger: { max: 580, why: `${SAFETY}: which outward actions an agent's write stages, and the one member-only email exception` },
  create_automation: { max: 551, why: `${SAFETY}: a rule can email, call any HTTP API and post to Slack; an agent wake needs an online Runner` },
  list_ai_connections: { max: 515, why: `${SAFETY}: an OAuth connection acts as the person; only a personal access token carries a scope` },
  install_pack: { max: 473, why: `${SAFETY}: preview first, and what installs SWITCHED OFF` },
  create_source: { max: 432, why: `${SAFETY}: credentials never pass through the tool` },
  share_view: { max: 428, why: `${SAFETY}: publishes a view on a public, unauthenticated page; what is refused` },
  create_skill: { max: 418, why: `${SAFETY}: created SHARED with the whole workspace unless personal; public needs a person's approval` },
  update_skill: { max: 417, why: `${SAFETY}: fields REPLACE whole; visibility moves a skill to the whole workspace` },
  add_field: { max: 418, why: 'the one distinction that picks the type: `workflow` (the single lifecycle status field) versus `select`' },
  list_runners: { max: 417, why: 'what a Runner is and why an agent "waits": the usual reason an agent is not running' },
  create_relation: { max: 362, why: 'the direction of one_to_many, with the one example that makes it unambiguous' },
  update_record_description: { max: 360, why: 'tells the description document apart from a custom field named "description"' },
  list_connection_providers: { max: 359, why: 'what the `availability` values mean on a self-managed install' },
  import_skill: { max: 353, why: `${SAFETY}: preview report first; created SHARED with the whole workspace` },
  create_view: { max: 353, why: 'a bare "form" type creates an unconfigured, members-only form' },
  get_agent_scope: { max: 352, why: 'scope is resolved NOW, including databases added to a target space later' },
  list_agent_write_gates: { max: 346, why: `${SAFETY}: NOTHING changes until a person approves` },
};

describe('ticket #1508 - a listed description cannot grow back unnoticed', () => {
  it(`every listed description is at most ${LEAD_CAP} characters, unless it is named in LONG_LEADS with a reason and its own ceiling`, () => {
    const over: string[] = [];
    for (const [tool, listed] of customer.descriptions) {
      const allowed = LONG_LEADS[tool];
      const ceiling = allowed ? allowed.max : LEAD_CAP;
      if (listed.length > ceiling) over.push(`${tool} (${listed.length} > ${ceiling}${allowed ? ', its LONG_LEADS ceiling' : ''})`);
    }
    expect(over, 'move the detail to the full description (get_started TOOL NOTES), or add the tool to LONG_LEADS with a reason').toEqual([]);
  });

  it('the allow-list does not rot: every entry is a live tool, needs its extra length, and gives a real reason', () => {
    for (const [tool, { max, why }] of Object.entries(LONG_LEADS)) {
      const listed = customer.descriptions.get(tool);
      expect(listed, `${tool} is not a registered tool any more; remove it from LONG_LEADS`).toBeDefined();
      expect(listed!.length, `${tool} now fits under ${LEAD_CAP}; remove it from LONG_LEADS`).toBeGreaterThan(LEAD_CAP);
      expect(max, `${tool}: a ceiling far above the measured length hides growth`).toBeLessThanOrEqual(listed!.length + 12);
      expect(why.length, `${tool}: say why it needs the length`).toBeGreaterThan(30);
    }
  });
});

describe('ticket #1262 - shortenDescription', () => {
  it('leaves a short description alone', () => {
    expect(shortenDescription('Short and sweet.')).toBeNull();
  });

  it('cuts at a sentence end inside the cap, never mid-sentence, and never after "e.g."', () => {
    const full = `${'Alpha beta gamma. '.repeat(10)}Use it e.g. when stuff happens and the sentence goes on. ${'Delta epsilon zeta. '.repeat(30)}`;
    const lead = shortenDescription(full)!;
    expect(lead.length).toBeLessThanOrEqual(SHORT_DESCRIPTION_CAP);
    expect(lead.endsWith('.')).toBe(true);
    expect(full.startsWith(lead)).toBe(true);
    expect(lead).not.toMatch(/e\.g\.$/);
  });

  it('carries a late warning about something irreversible or needing confirmation into the lead', () => {
    const full = `Do the thing to a record. ${'It has plenty of detail that goes on and on. '.repeat(12)}THIS CANNOT BE UNDONE. More detail follows here.`;
    const lead = shortenDescription(full)!;
    expect(lead).toContain('THIS CANNOT BE UNDONE.');
    expect(lead).not.toContain('More detail follows');
  });
});
