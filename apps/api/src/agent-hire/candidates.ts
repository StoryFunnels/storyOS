import { AGENT_RUN_PRESET_TOOLS, type AgentPersonality, type AgentTemplate, type CandidateAdds, type CandidateNeed, type PackManifest } from '@storyos/schemas';
import { AGENT_TEMPLATES, FERN_OVERLAY, type PackOverlay } from '../agents/templates';
import { PACK_REGISTRY } from '../packs/registry';

/** What every hired agent holds for approval, whatever it is and wherever it came from (ticket #1526: writes and sending start behind approval). */
export const HIRE_APPROVAL_POLICY = ['delete', 'webhook', 'email', 'run_button', 'outward'] as const;
/** Record writes held on every database the person chooses. */
export const HIRE_GATE_OPERATIONS = ['create', 'update'] as const;

export interface CandidateDef {
  key: string;
  source: 'template' | 'pack';
  name: string;
  role: string;
  summary: string;
  works_in: string | null;
  goal: string;
  instructions: string;
  scopes: Array<'read' | 'write'>;
  tools: string[];
  capabilities: Array<{ say: string; tools: string[] }>;
  limits: string[];
  asks_first: string[];
  personality: AgentPersonality | null;
  raven: string | null;
  sample_work: { label: string; text: string } | null;
  needs: CandidateNeed[];
  skills: string[];
  pack: null | { slug: string; name: string; manifest: PackManifest; adds: CandidateAdds };
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** The tools a candidate's capabilities use that the default run set does not already offer: the agent's `tools` setting. */
export function extraToolsFor(capabilities: Array<{ tools: string[] }>, declared: string[] = []): string[] {
  const preset = new Set(AGENT_RUN_PRESET_TOOLS);
  return [...new Set([...declared, ...capabilities.flatMap((c) => c.tools)])].filter((t) => !preset.has(t)).sort();
}

/** What installing a pack ADDS, from its manifest alone (no workspace read): the names a person is shown before they confirm. */
export function packAdds(manifest: PackManifest): CandidateAdds {
  return {
    databases: manifest.databases.filter((d) => d.action === 'create').map((d) => d.name),
    views: manifest.views.map((v) => `${v.name} (${v.database})`),
    automations: manifest.automations.map((a) => a.name),
    agents: manifest.agents.map((a) => a.name),
    triggers: manifest.triggers.map((t) => `${t.agent} on ${t.database}: ${t.state_field} = ${t.state_option} (installed switched off)`),
  };
}

function fromTemplate(t: AgentTemplate): CandidateDef {
  return {
    key: t.key,
    source: 'template',
    name: t.name,
    role: t.role,
    summary: t.summary,
    works_in: t.works_in,
    goal: t.goal,
    instructions: t.instructions,
    scopes: t.scopes,
    tools: extraToolsFor(t.capabilities, t.tools),
    capabilities: t.capabilities,
    limits: t.limits,
    asks_first: t.asks_first,
    personality: t.personality,
    raven: t.raven,
    sample_work: t.sample_work,
    needs: t.needs,
    skills: [],
    pack: null,
  };
}

function fromPackAgent(entry: (typeof PACK_REGISTRY)[number], agent: PackManifest['agents'][number], overlay: PackOverlay | undefined): CandidateDef {
  const manifest = entry.manifest;
  const capabilities = overlay?.capabilities ?? [];
  const dbNames = agent.target_databases.length > 0 ? agent.target_databases.join(', ') : null;
  return {
    key: overlay?.key ?? `${manifest.slug}.${slugify(agent.name)}`,
    source: 'pack',
    name: overlay?.name ?? agent.name,
    role: overlay?.role ?? `${entry.name} agent`,
    summary: overlay?.summary ?? agent.goal.slice(0, 280),
    works_in: overlay?.works_in ?? (dbNames ? `Works in ${dbNames}` : null),
    goal: agent.goal,
    instructions: agent.instructions ?? '',
    scopes: agent.scopes.filter((s): s is 'read' | 'write' => s === 'read' || s === 'write'),
    tools: extraToolsFor(capabilities),
    capabilities,
    limits: overlay?.limits ?? ['Everything it creates or changes waits for your approval', 'Runs on your own AI'],
    asks_first: overlay?.asks_first ?? ['Creating or changing any record', 'Sending anything'],
    personality: overlay?.personality ?? null,
    raven: overlay?.raven ?? null,
    sample_work: overlay?.sample_work ?? null,
    needs: [],
    skills: agent.skills ?? [],
    pack: { slug: manifest.slug, name: entry.name, manifest, adds: packAdds(manifest) },
  };
}

/** Every candidate: each agent in every shipped pack (Fern is the Lead Follow-up Drafter, drawn by the design), then the templates. */
export function buildCandidateDefs(): CandidateDef[] {
  const out: CandidateDef[] = [];
  for (const entry of PACK_REGISTRY) {
    for (const agent of entry.manifest.agents) {
      const overlay = FERN_OVERLAY.pack === entry.manifest.slug && FERN_OVERLAY.agent === agent.name ? FERN_OVERLAY : undefined;
      out.push(fromPackAgent(entry, agent, overlay));
    }
  }
  for (const t of AGENT_TEMPLATES) out.push(fromTemplate(t));
  const seen = new Set<string>();
  for (const c of out) {
    if (seen.has(c.key)) throw new Error(`agent candidate key "${c.key}" is used twice`);
    seen.add(c.key);
  }
  return out;
}

export const CANDIDATE_DEFS: readonly CandidateDef[] = buildCandidateDefs();
