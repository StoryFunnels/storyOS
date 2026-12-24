import { z } from 'zod';
import { AGENT_AVATAR_KEYS, agentPersonalitySchema } from './agent-personality';

/**
 * Ticket #1526 (part of #1345): "Hire an agent" - the candidates a person can hire, and hiring one.
 *
 * A CANDIDATE is either an agent that ships inside a pack (its pack may not be installed yet) or a TEMPLATE kept as data in the repo
 * (apps/api/src/agents/templates). A template is validated by `agentTemplateSchema` when the API starts, so one that names a tool the
 * MCP server does not have, a raven that is not drawn, or a personality outside the #1515 limits cannot ship.
 *
 * Hiring creates an ordinary agent record. The person CHOOSES the databases it works in: nothing is guessed, and a candidate never
 * reaches a database that was not chosen.
 */

export const CANDIDATE_KEY_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
export const AGENT_APPROVAL_POLICY_LABELS = ['delete', 'webhook', 'email', 'run_button', 'outward'] as const;

/** What a database must have, machine-checkable: every entry is "a live field of one of these types". */
export const candidateNeedSchema = z.strictObject({
  id: z.string().regex(CANDIDATE_KEY_PATTERN),
  /** The sentence the list shows when this is NOT met: "needs a database with ...". */
  say: z.string().min(1).max(200),
  /** A database satisfies the need when, for EVERY entry, it has at least one field whose type is in `types`. */
  fields: z.array(z.strictObject({ label: z.string().min(1).max(60), types: z.array(z.string().min(1)).min(1) })).min(1),
});
export type CandidateNeed = z.infer<typeof candidateNeedSchema>;

export const agentTemplateSchema = z.strictObject({
  key: z.string().regex(CANDIDATE_KEY_PATTERN),
  name: z.string().min(1).max(40),
  role: z.string().min(1).max(60),
  /** One honest sentence: what it does, in the person's words. */
  summary: z.string().min(1).max(280),
  /** "Works in Leads and Quotes · asks before sending": the design's tagline for the card. */
  works_in: z.string().min(1).max(120),
  goal: z.string().min(1).max(500),
  /** The working instructions (markdown). Personality is NOT repeated here: it is its own data. */
  instructions: z.string().min(1).max(3000),
  scopes: z.array(z.enum(['read', 'write'])).min(1),
  approval_policy: z.array(z.enum(AGENT_APPROVAL_POLICY_LABELS)),
  /** Record writes (on every database the person chooses) held for approval. Templates hold both: nothing is changed unasked. */
  gate_operations: z.array(z.enum(['create', 'update'])).min(1),
  /** EXTRA MCP tools on top of the essentials. Every name is checked against MCP_TOOL_NAMES. */
  tools: z.array(z.string().min(1)),
  /** What the card promises, each with the MCP tools that make it true. A promise with no real tool behind it fails the tests. */
  capabilities: z.array(z.strictObject({ say: z.string().min(1).max(160), tools: z.array(z.string().min(1)).min(1) })).min(1),
  /** What it does NOT do, said plainly. */
  limits: z.array(z.string().min(1).max(200)).min(1),
  /** What it asks you first, in words. */
  asks_first: z.array(z.string().min(1).max(160)).min(1),
  personality: agentPersonalitySchema,
  raven: z.enum(AGENT_AVATAR_KEYS),
  sample_work: z.strictObject({ label: z.string().min(1).max(120), text: z.string().min(1).max(600) }),
  needs: z.array(candidateNeedSchema),
});
export type AgentTemplate = z.infer<typeof agentTemplateSchema>;

export const candidateAddsSchema = z.object({
  databases: z.array(z.string()),
  views: z.array(z.string()),
  automations: z.array(z.string()),
  agents: z.array(z.string()),
  triggers: z.array(z.string()),
});
export type CandidateAdds = z.infer<typeof candidateAddsSchema>;

export const candidatePackSchema = z.object({
  slug: z.string(),
  name: z.string(),
  installed: z.boolean(),
  /** What hiring ADDS to the workspace when the pack is not installed (all empty when it is). */
  adds: candidateAddsSchema,
});

export const candidateNeedStateSchema = z.object({
  id: z.string(),
  say: z.string(),
  met: z.boolean(),
  /** The databases in this workspace that would do (readable and writable by the caller, not system databases). */
  databases: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
});

export const agentCandidateSchema = z.object({
  key: z.string(),
  name: z.string(),
  role: z.string(),
  summary: z.string(),
  works_in: z.string().nullable(),
  source: z.enum(['template', 'pack']),
  /** The avatar key of the built-in raven (null for a pack agent the design does not draw). */
  raven: z.string().nullable(),
  sample_work: z.object({ label: z.string(), text: z.string() }).nullable(),
  personality: agentPersonalitySchema.nullable(),
  scopes: z.array(z.string()),
  approval_policy: z.array(z.string()),
  /** The record writes held for approval on every chosen database (create / update). */
  writes_held: z.array(z.string()),
  asks_first: z.array(z.string()),
  capabilities: z.array(z.string()),
  limits: z.array(z.string()),
  needs: z.array(candidateNeedStateSchema),
  pack: candidatePackSchema.nullable(),
  /** ready = can be hired now; needs_setup = a need is not met; needs_pack = hiring installs a pack first (needs confirm_pack_install). */
  status: z.enum(['ready', 'needs_setup', 'needs_pack']),
});
export type AgentCandidate = z.infer<typeof agentCandidateSchema>;

export const agentAiReadinessSchema = z.object({
  /** True when one of the caller's own Runners is connected. A hired agent runs on the customer's own AI, so nothing runs without one. */
  ready: z.boolean(),
  connected_runners: z.number().int(),
  message: z.string().nullable(),
});

export const agentCandidatesResponseSchema = z.object({
  candidates: z.array(agentCandidateSchema),
  ai: agentAiReadinessSchema,
});
export type AgentCandidatesResponse = z.infer<typeof agentCandidatesResponseSchema>;

export const agentCandidatesQuerySchema = z.object({
  /** Narrow each need's "databases that would do" to these ids (comma-separated). Optional. */
  databases: z.string().optional(),
});

/** The body of prepare and hire. STRICT: a key the API does not know (say `scopes`, or `target_databases`) is a 422, never ignored. */
export const hireAgentRequestSchema = z.strictObject({
  /** The databases the agent works in: ONLY these. Uuids; each must exist in this workspace and be one the caller can write to. */
  databases: z.array(z.string().uuid()).max(20).default([]),
  /** Optional name; default is the candidate's. A name already used by an agent gets a number (" 2"). */
  name: z.string().trim().min(1).max(60).optional(),
  /** Required to install the candidate's pack when it is not installed. Without it nothing is installed or created. */
  confirm_pack_install: z.boolean().optional(),
});
export type HireAgentRequest = z.infer<typeof hireAgentRequestSchema>;

export const hirePlanSchema = z.object({
  name: z.string(),
  scopes: z.array(z.string()),
  approval_policy: z.array(z.string()),
  writes_held: z.array(z.string()),
  ai_mode: z.string(),
  databases: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
  tools: z.array(z.string()),
  raven: z.string().nullable(),
  has_personality: z.boolean(),
});

export const prepareHireResponseSchema = z.object({
  candidate: z.string(),
  /** Nothing is written by prepare. */
  would_create: hirePlanSchema,
  pack: candidatePackSchema.nullable(),
  needs: z.array(candidateNeedStateSchema),
  /** True when hiring would install a pack first and the request did not say confirm_pack_install. */
  needs_confirm_pack_install: z.boolean(),
  /** Things that stop the hire (422 on hire): no database chosen, a need not met. */
  blocking: z.array(z.string()),
  /** Things worth knowing that do not stop it: no Runner connected, the agents database to be set up. */
  warnings: z.array(z.string()),
  can_hire: z.boolean(),
});
export type PrepareHireResponse = z.infer<typeof prepareHireResponseSchema>;

export const hireAgentResponseSchema = z.object({
  agent: z.object({ id: z.string().uuid(), name: z.string(), number: z.number().int().nullable() }),
  candidate: z.string(),
  databases: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
  scopes: z.array(z.string()),
  approval_policy: z.array(z.string()),
  writes_held: z.array(z.string()),
  avatar: z.string().nullable(),
  personality_applied: z.boolean(),
  pack_install: z.object({ slug: z.string(), installed_now: z.boolean(), databases_created: z.array(z.object({ id: z.string().uuid(), name: z.string() })) }).nullable(),
  warnings: z.array(z.string()),
  next_steps: z.array(z.string()),
});
export type HireAgentResponse = z.infer<typeof hireAgentResponseSchema>;
