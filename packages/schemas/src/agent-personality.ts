import { z } from 'zod';

/**
 * Ticket #1515 (part A of the split on #1345): an agent's PERSONALITY and AVATAR.
 *
 * A personality is first-class data on the agent, not text buried in its instructions: three trait dials, a short voice text, Always
 * and Never lines, and good and bad examples each with a reason. Every run is handed it as ONE block in the same place of its prompt
 * (apps/api/src/agents/agent-runtime.ts `personalityBlock`), whether the run is the server's own or a Runner's.
 *
 * The shape is deliberately one validated object (stored as one jsonb value) so the parts that build on it add keys or read it whole
 * without a migration: the signed contract (#1517) snapshots the object as it is, and the coaching notes (#1516) are appended to the
 * block by the block builder. Every object is STRICT: a key this schema does not know is a 422, never a silently dropped one.
 */

/**
 * The built-in avatar set: the 28 ravens of the "Hire an agent" design (24 candidates plus 4 spares), as STABLE KEYS. A key is a
 * lowercase name and never changes meaning; a new bird is added at the END and an old one is never renamed or reused. The drawing
 * (colour, crest, the detail from its job) lives in the web app, keyed by this string; the API stores and returns only the key.
 */
export const AGENT_AVATAR_KEYS = [
  'fern', 'bramble', 'ledger', 'pip', 'moss', 'wren', 'sorrel', 'juniper', 'thistle', 'rook',
  'hazel', 'alder', 'sage', 'linden', 'briar', 'clover', 'ash', 'rowan', 'yarrow', 'tansy',
  'holly', 'larch', 'ivy', 'elder', 'bracken', 'willow', 'poppy', 'aspen',
] as const;
export type AgentAvatarKey = (typeof AGENT_AVATAR_KEYS)[number];

/** The most any uploaded avatar may be (bytes). The upload route itself allows 10 MB for editor images; an avatar is a small square. */
export const AGENT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** Every length in one place, so the schema, the API tests, the docs and the web form quote the same numbers. */
export const AGENT_PERSONALITY_LIMITS = {
  voiceChars: 1_000,
  lineChars: 200,
  linesPerList: 8,
  exampleTextChars: 600,
  exampleReasonChars: 300,
  examplesPerKind: 5,
  traitMin: 0,
  traitMax: 100,
} as const;
const L = AGENT_PERSONALITY_LIMITS;

/**
 * The three dials, each 0 to 100 and each named for the axis, not for one end. 0 is the first word, 100 the second:
 *  - formality  : 0 warm       - 100 formal
 *  - detail     : 0 brief      - 100 thorough
 *  - initiative : 0 asks first - 100 decides on its own
 * A dial that is left out is simply not said to the model (it is NOT read as 50).
 */
export const AGENT_TRAIT_KEYS = ['formality', 'detail', 'initiative'] as const;
export type AgentTraitKey = (typeof AGENT_TRAIT_KEYS)[number];

const traitValue = z.number().int().min(L.traitMin).max(L.traitMax);

export const agentTraitsSchema = z.strictObject({
  formality: traitValue.optional().describe('0 = warm, 100 = formal'),
  detail: traitValue.optional().describe('0 = brief, 100 = thorough'),
  initiative: traitValue.optional().describe('0 = asks first, 100 = decides on its own'),
});
export type AgentTraits = z.infer<typeof agentTraitsSchema>;

/** One Always or Never line: one line of plain text (no line break), so a list cannot be made to look like something else. */
const personalityLine = z
  .string()
  .trim()
  .min(1)
  .max(L.lineChars)
  .refine((s) => !/[\r\n]/.test(s), { message: 'A line has no line break: add a second line to the list instead' });

export const agentExampleSchema = z.strictObject({
  text: z.string().trim().min(1).max(L.exampleTextChars),
  /** Why it is good, or why it is bad: the part the agent learns from. Required, so an example is never a bare sample. */
  reason: z.string().trim().min(1).max(L.exampleReasonChars),
});
export type AgentExample = z.infer<typeof agentExampleSchema>;

export const agentPersonalitySchema = z.strictObject({
  traits: agentTraitsSchema.default({}),
  voice: z.string().trim().max(L.voiceChars).default(''),
  always: z.array(personalityLine).max(L.linesPerList).default([]),
  never: z.array(personalityLine).max(L.linesPerList).default([]),
  examples: z
    .strictObject({
      good: z.array(agentExampleSchema).max(L.examplesPerKind).default([]),
      bad: z.array(agentExampleSchema).max(L.examplesPerKind).default([]),
    })
    .default({ good: [], bad: [] }),
});
export type AgentPersonality = z.infer<typeof agentPersonalitySchema>;

/** What a person (or an MCP client) sets: a built-in raven by key, or an uploaded image by its file id (POST /workspaces/{ws}/files). */
export const agentAvatarInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('builtin'), key: z.enum(AGENT_AVATAR_KEYS) }),
  z.strictObject({ kind: z.literal('upload'), file_id: z.uuid() }),
]);
export type AgentAvatarInput = z.infer<typeof agentAvatarInputSchema>;

/**
 * PATCH body: every key is optional, and a key that is present REPLACES that part whole (`traits`, `always`, `never` and `examples`
 * are not merged item by item). `avatar: null` removes the avatar. A body with no key at all is a 422, so a typo cannot read as success.
 */
export const agentPersonalityPatchSchema = z
  .strictObject({
    traits: agentTraitsSchema,
    // `.unwrap()`: the default belongs to the stored shape. A PATCH key that is ABSENT must stay absent (kept), never become the empty default.
    voice: agentPersonalitySchema.shape.voice.unwrap(),
    always: agentPersonalitySchema.shape.always.unwrap(),
    never: agentPersonalitySchema.shape.never.unwrap(),
    examples: agentPersonalitySchema.shape.examples.unwrap(),
    avatar: agentAvatarInputSchema.nullable(),
  })
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Send at least one of traits, voice, always, never, examples, avatar' });
export type AgentPersonalityPatch = z.infer<typeof agentPersonalityPatchSchema>;

/** The avatar as it is read back: an upload also carries the URL that serves it (the same safe file route every upload uses). */
export const agentAvatarSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('builtin'), key: z.enum(AGENT_AVATAR_KEYS) }),
  z.strictObject({ kind: z.literal('upload'), file_id: z.uuid(), url: z.string() }),
]);
export type AgentAvatar = z.infer<typeof agentAvatarSchema>;

/** GET / PATCH / DELETE /workspaces/{ws}/agents/{agent}/personality. */
export const agentPersonalityResponseSchema = z.object({
  agent_id: z.uuid(),
  /** Always the whole shape, with the empty defaults filled in, so a reader never has to ask whether a key is there. */
  personality: agentPersonalitySchema,
  avatar: agentAvatarSchema.nullable(),
  /** False when there is nothing to say to the model (no trait, no voice, no line, no example): the agent's prompt is then exactly what it was before this feature. */
  has_personality: z.boolean(),
  /** Counts the saves of this agent's personality or avatar: 0 = never set. Lets a later contract or note say which version it was made against. */
  revision: z.number().int().min(0),
  updated_at: z.string().nullable(),
  /** The user id of the last person to save it. */
  updated_by: z.string().nullable(),
  /**
   * ticket #1517: true when the agent has a SIGNED contract and its dials, voice, Always or Never now differ from the signed ones: the next run is
   * still handed the signed text (`prompt_block` is that text), and a person signs the contract to start using this one. Examples never wait.
   */
  awaiting_signature: z.boolean(),
  /** The exact block the NEXT run will be handed (null when there is none): `text` is what the model reads, `dropped_chars` is how much of it the size limit cut (0 = nothing). */
  prompt_block: z.object({
    text: z.string().nullable(),
    chars: z.number().int().min(0),
    dropped_chars: z.number().int().min(0),
    cap_chars: z.number().int(),
    /** ticket #1516: how many coaching notes were left out of the block by its size limit (the oldest go first; 0 = all of them are in). */
    coaching_notes_dropped: z.number().int().min(0),
  }),
  /** ticket #1516: how many coaching notes the agent has (the list is GET .../coaching-notes), and the most it can have. */
  coaching_notes_count: z.number().int().min(0),
  coaching_notes_max: z.number().int(),
  /** The built-in avatar keys, in order, for a picker. */
  builtin_avatars: z.array(z.string()),
});
export type AgentPersonalityResponse = z.infer<typeof agentPersonalityResponseSchema>;

/** The empty personality (every default filled in). */
export const EMPTY_AGENT_PERSONALITY: AgentPersonality = { traits: {}, voice: '', always: [], never: [], examples: { good: [], bad: [] } };

/** True when there is nothing to tell the model: no trait, no voice, no line and no example. */
export function isEmptyPersonality(p: AgentPersonality | null | undefined): boolean {
  if (!p) return true;
  return (
    Object.values(p.traits).every((v) => v === undefined) &&
    p.voice.trim() === '' &&
    p.always.length === 0 &&
    p.never.length === 0 &&
    p.examples.good.length === 0 &&
    p.examples.bad.length === 0
  );
}
