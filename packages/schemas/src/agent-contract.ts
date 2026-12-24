import { z } from 'zod';
import { agentTraitsSchema } from './agent-personality';

/**
 * Ticket #1517 (part C of the split on #1345): an agent's CONTRACT.
 *
 * A contract is a SIGNED SNAPSHOT of five things a person agreed to when they hired the agent: its role, where it works, its budget,
 * what it asks first, and its personality. It is a readable page over the settings the agent already has (the Agents record and the
 * personality of ticket #1515), NOT a second permission system: approvals, scope, the manager's own access and every admin rule stay
 * in charge, and a contract can only keep a run from using MORE than was signed, never give it more than the live settings allow.
 *
 * The snapshot is one validated object stored as jsonb in `agent_contracts.snapshot`. Every object is STRICT: a key this schema does
 * not know is refused, never silently dropped. What is NOT in it (and why) is written in docs/architecture/agent-contracts.md.
 */

/** The version of the snapshot's own shape. A later shape gets a new number and a reader that handles both. */
export const CONTRACT_SNAPSHOT_SHAPE = 1;

/** The three levels an agent may declare ("Scopes" on its record), lowest first. The highest one declared is the agent's ceiling. */
export const CONTRACT_LEVELS = ['read', 'write', 'admin'] as const;
export type ContractLevel = (typeof CONTRACT_LEVELS)[number];

/** The actions an owner can ask to approve first (the "Approval policy" of the agent's record). Canonical order: the one a snapshot lists them in. */
export const CONTRACT_APPROVAL_KINDS = ['delete', 'webhook', 'email', 'run_button', 'outward'] as const;
export type ContractApprovalKind = (typeof CONTRACT_APPROVAL_KINDS)[number];

/** A rich-text field (the goal, the instructions) exactly as the agent's record holds it: BlockNote blocks, or null when empty. */
const richText = z.union([z.array(z.unknown()), z.string()]).nullable();

const budgetLimit = z.number().int().min(1).nullable();

/**
 * The five signed parts. The settings are named as the agent's record names them, so a reader can map each one back to the field a
 * person edits. Lists are in a canonical order (so two snapshots of the same settings are equal and hash the same).
 */
export const agentContractSnapshotSchema = z.strictObject({
  shape: z.literal(CONTRACT_SNAPSHOT_SHAPE),
  /** What the agent is for. */
  role: z.strictObject({ goal: richText, instructions: richText }),
  /**
   * Where it works and how far it may go. `level` is the HIGHEST scope the agent declares (read, write or admin; none declared reads as
   * read, as it always has). `databases` and `spaces` are the "Target databases" and "Target spaces" entries as written (names or ids);
   * naming none of either means the agent is not bound to any (it reaches whatever its manager can open).
   */
  access: z.strictObject({
    level: z.enum(CONTRACT_LEVELS),
    databases: z.array(z.string()),
    spaces: z.array(z.string()),
  }),
  /** The monthly limits a Runner agent is held to. null = no limit. */
  budget: z.strictObject({ monthly_token_budget: budgetLimit, monthly_run_cap: budgetLimit }),
  /** The actions the agent asks a person about first. */
  approvals: z.strictObject({ ask_first: z.array(z.enum(CONTRACT_APPROVAL_KINDS)) }),
  /** The agent's character: three dials, a voice and its Always and Never lines. Examples and coaching notes are NOT signed: they never need a new signature. */
  personality: z.strictObject({
    traits: agentTraitsSchema,
    voice: z.string(),
    always: z.array(z.string()),
    never: z.array(z.string()),
  }),
});
export type AgentContractSnapshot = z.infer<typeof agentContractSnapshotSchema>;

export const CONTRACT_SECTIONS = ['role', 'access', 'budget', 'approvals', 'personality'] as const;
export type ContractSection = (typeof CONTRACT_SECTIONS)[number];

/**
 * What one changed setting does, the one rule that decides whether a person has to sign:
 *  - `tightens`: the agent can do LESS than was signed (a lower ceiling, a removed database, a lower budget, one more thing to ask
 *    first). It is in force AT ONCE, with no signature.
 *  - `widens`: the agent could do MORE than was signed. Held back until a person signs.
 *  - `mixed`: a list that had entries added AND removed. The removals are in force at once, the additions wait for a signature.
 *  - `changes`: role and personality, which are neither more nor less: the signed text is what runs use until a person signs.
 */
export const contractChangeKindSchema = z.enum(['tightens', 'widens', 'mixed', 'changes']);
export type ContractChangeKind = z.infer<typeof contractChangeKindSchema>;

export const contractChangeSchema = z.object({
  section: z.enum(CONTRACT_SECTIONS),
  /** The setting's own name: goal, instructions, level, databases, spaces, monthly_token_budget, monthly_run_cap, ask_first, traits, voice, always, never. */
  setting: z.string(),
  /** What it is called on screen. */
  label: z.string(),
  kind: contractChangeKindSchema,
  /** The value in the last signed version. */
  signed: z.unknown(),
  /** The value in the agent's settings now. */
  live: z.unknown(),
  /** For a list: the entries only in the live settings, and the ones only in the signed version. */
  added: z.array(z.string()).optional(),
  removed: z.array(z.string()).optional(),
  /** The value runs use right now for this setting. */
  in_force: z.unknown(),
  /** True when this change keeps part of itself back until a person signs (`widens`, `mixed`, `changes`). */
  needs_signature: z.boolean(),
});
export type ContractChange = z.infer<typeof contractChangeSchema>;

export const contractPersonSchema = z.object({ id: z.string(), name: z.string().nullable() });

/**
 * Ticket #1543 - WHO made a change, exactly as the history of the agent's record says it.
 *  - `agent` / `automation`: a non-person made it, and it is said so; no person is named for it (`id` and `name` are what the history
 *    kept: an automation leaves neither, so both are null).
 *  - `member`: a person (`source` `human`: in the app; `mcp`: through their API token or AI connection). `name` is set only when the
 *    CALLER may read that person (the Members row, the same gate the audit log uses); otherwise `name` and `id` are null.
 */
export const contractChangedBySchema = z.object({
  kind: z.enum(['member', 'agent', 'automation']),
  id: z.string().nullable(),
  name: z.string().nullable(),
  source: z.enum(['human', 'mcp', 'agent', 'automation']),
});
export type ContractChangedBy = z.infer<typeof contractChangedBySchema>;

/**
 * Ticket #1543 - a change with who made it and when. `changed_by` and `changed_at` are BOTH null when the history cannot say (the
 * history that far back is gone, the member has left, a personality edit - which keeps no history - or anything the latest history
 * row does not account for): never a guess, never a person or a time that was not recorded.
 */
export const contractChangeResponseSchema = contractChangeSchema.extend({
  changed_by: contractChangedBySchema.nullable(),
  changed_at: z.string().nullable(),
});
export type ContractChangeResponse = z.infer<typeof contractChangeResponseSchema>;

export const agentContractVersionSchema = z.object({
  agent_id: z.uuid(),
  version: z.number().int().min(1),
  /** `signed` is the version runs are held to now; an older one is `superseded` by the next signature. */
  status: z.enum(['signed', 'superseded']),
  hash: z.string(),
  signed_by: contractPersonSchema,
  signed_at: z.string(),
  snapshot: agentContractSnapshotSchema,
  /** Which settings this version changed from the one before it (empty for the first version). */
  changed_from_previous: z.array(z.object({ section: z.enum(CONTRACT_SECTIONS), setting: z.string() })),
});
export type AgentContractVersion = z.infer<typeof agentContractVersionSchema>;

export const agentContractVersionSummarySchema = agentContractVersionSchema.omit({ snapshot: true });

/** What runs are held to: the snapshot's shape, plus whether the agent's reach is bound at all (an empty list alone cannot say it). */
export const agentContractInForceSchema = agentContractSnapshotSchema.extend({
  access: agentContractSnapshotSchema.shape.access.extend({ bound: z.boolean() }),
});
export type AgentContractInForce = z.infer<typeof agentContractInForceSchema>;

/** GET /workspaces/{ws}/agents/{agent}/contract. */
export const agentContractResponseSchema = z.object({
  agent_id: z.uuid(),
  /**
   * `unsigned`: nobody has signed a contract for this agent, so its live settings apply exactly as they always have.
   * `signed`: the last signed version is in force and nothing is waiting for a signature (tightenings may be listed in `changes`).
   * `draft`: someone changed a setting in a way that needs a signature; runs keep using the last signed version for those parts.
   */
  state: z.enum(['unsigned', 'signed', 'draft']),
  /** The last signed version (null when unsigned). */
  current: agentContractVersionSchema.nullable(),
  /** The agent's settings now, in the contract's own shape: what the next version would say if it were signed this second. */
  live: agentContractSnapshotSchema,
  /** The terms runs are held to right now (signed where a signature is needed, live where it only tightens). Equals `live` when unsigned. */
  in_force: agentContractInForceSchema,
  /** Every setting whose live value differs from the signed one. Empty when unsigned or equal. */
  changes: z.array(contractChangeResponseSchema),
  /** True when at least one change keeps part of itself back until a person signs. */
  needs_signature: z.boolean(),
  /** True when a signature would record something new (unsigned, or the live settings differ from the signed ones). */
  signable: z.boolean(),
  /** Send this back in the sign request: it names exactly the settings the person looked at, so a change made after they looked is refused, not signed. */
  review_hash: z.string(),
  /** Whether THIS caller may sign: the agent's manager or a workspace admin, in a signed-in session. Everyone else (and every token) cannot. */
  can_sign: z.boolean(),
  versions_count: z.number().int().min(0),
});
export type AgentContractResponse = z.infer<typeof agentContractResponseSchema>;

/** GET /workspaces/{ws}/agents/{agent}/contract/versions, newest first. */
export const agentContractVersionsResponseSchema = z.object({
  agent_id: z.uuid(),
  versions: z.array(agentContractVersionSummarySchema),
});
export type AgentContractVersionsResponse = z.infer<typeof agentContractVersionsResponseSchema>;

/** POST /workspaces/{ws}/agents/{agent}/contract/sign. */
export const signAgentContractSchema = z.strictObject({
  review_hash: z.string().min(8).max(128).describe('The `review_hash` of the GET /contract the person looked at.'),
});
export type SignAgentContract = z.infer<typeof signAgentContractSchema>;
