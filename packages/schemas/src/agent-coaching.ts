import { z } from 'zod';

/**
 * Ticket #1516 (part B of the split on #1345): COACHING NOTES. A person reads what an agent did on a run and coaches it: a short note,
 * saved with the run it came from and who wrote it. From the agent's NEXT run the notes are part of the Personality block
 * (apps/api/src/agents/agent-runtime.ts `personalityBlock`), newest first, framed as preferences about style and method.
 *
 * A note is plain text and nothing else. It is never parsed into a setting: it cannot change the agent's scope, budget or what needs
 * approval (those are enforced in code, from the agent's own settings and its signed contract), and it needs no signature (a contract
 * does not contain notes). The limits are here so the API, the tests, the docs and the app quote one set of numbers.
 */
export const AGENT_COACHING_LIMITS = {
  /** Characters in one note (after trimming). A note is a sentence or three, not a document: the whole block is capped at 4,000. */
  textChars: 500,
  /** Notes one agent can have at once: a 51st is refused (422) until one is deleted. */
  maxNotesPerAgent: 50,
} as const;

/** POST /workspaces/{ws}/agents/{agent}/coaching-notes */
export const agentCoachingNoteInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(AGENT_COACHING_LIMITS.textChars),
  /** The Run record (uuid or public number) the note came from. It must be a run OF THIS AGENT, in this workspace. Optional: a note can be written with no run. */
  run_id: z.string().trim().min(1).max(64).nullish(),
});
export type AgentCoachingNoteInput = z.infer<typeof agentCoachingNoteInputSchema>;

export const agentCoachingNoteSchema = z.object({
  id: z.uuid(),
  agent_id: z.uuid(),
  text: z.string(),
  /** The run it came from (the Run record's id and public number), or null when it was written with no run. */
  run: z.object({ id: z.uuid(), number: z.number().int().nullable() }).nullable(),
  /** Who wrote it. `name` is null when that person has since left the workspace (the note stays). */
  created_by: z.object({ id: z.string(), name: z.string().nullable() }),
  created_at: z.string(),
});
export type AgentCoachingNote = z.infer<typeof agentCoachingNoteSchema>;

/** GET /workspaces/{ws}/agents/{agent}/coaching-notes: newest first. */
export const agentCoachingNotesResponseSchema = z.object({
  data: z.array(agentCoachingNoteSchema),
  total: z.number().int().min(0),
  max_notes: z.number().int(),
  max_text_chars: z.number().int(),
  /** How many of these notes the NEXT run is handed: the oldest are dropped first when the Personality block is over its size limit (the block says so). */
  in_next_run: z.number().int().min(0),
});
export type AgentCoachingNotesResponse = z.infer<typeof agentCoachingNotesResponseSchema>;

/** DELETE /workspaces/{ws}/agents/{agent}/coaching-notes/{note} */
export const agentCoachingNoteDeletedSchema = z.object({ deleted: z.literal(true), id: z.uuid(), notes_count: z.number().int().min(0) });
export type AgentCoachingNoteDeleted = z.infer<typeof agentCoachingNoteDeletedSchema>;
