import { ForbiddenException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  AGENT_COACHING_LIMITS,
  type AgentCoachingNote,
  type AgentCoachingNoteDeleted,
  type AgentCoachingNoteInput,
  type AgentCoachingNotesResponse,
} from '@storyos/schemas';
import { AccessService } from '../access/access.service';
import type { AuthContext } from '../auth/auth.guard';
import { user } from '../db/auth-schema';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { agentCoachingNotes, agentWakes, records } from '../db/schema';
import type { Membership } from '../workspaces/workspace-access.guard';
import { AgentPersonalityService } from './agent-personality.service';
import { AgentPersonalityStore } from './agent-personality.store';
import { AgentsService } from './agents.service';

/** The 403 an agent credential gets, on its own agent or any other. Exported so the tests quote the sentence, not a copy of it. */
export const AGENT_COACHING_BY_AGENT =
  "An agent cannot add or delete coaching notes, its own or another agent's: notes are written by the people who manage the agent.";
/** The 403 for a member who neither manages the agent nor is an admin (the same rule as the agent's other settings: records/agent-manager.ts). */
export const AGENT_COACHING_MANAGER_ONLY = 'Only a workspace admin or the person who manages this agent can add or delete its coaching notes.';
/** The 422 for a `run_id` that is not a run of this agent: one sentence for "no such run", "another agent's run" and "a run you may not open", so it is not a way to probe for run ids. */
export const AGENT_COACHING_RUN_NOT_OF_AGENT = "run_id must be a run of this agent in this workspace (a run's id or public number, from GET /agent-wakes or the agent's Runs).";
export const AGENT_COACHING_TOO_MANY = `An agent can have at most ${AGENT_COACHING_LIMITS.maxNotesPerAgent} coaching notes. Delete one you no longer need (DELETE .../coaching-notes/{note}) before adding another.`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ticket #1516 - coaching notes: what a person saves after reading what an agent did on a run.
 *
 * WHO MAY ADD OR DELETE ONE is the rule that governs the agent's personality (ticket #1515) and every other setting of an agent
 * (records/agent-manager.ts): a workspace admin, or the person who manages the agent (its hirer). Anyone who can read the agent (a member
 * with access to the Agents database; never a guest) may LIST the notes: the same people already read them whole in the personality's
 * `prompt_block`. An AGENT'S OWN CREDENTIAL (an agent token, or a Runner's per-run credential: both are `source: 'agent'`) may not add or
 * delete one at all, whoever manages the agent: an agent that could write its own coaching would not be coached by a person. The refusal
 * is made HERE from the credential's provenance, so a second caller of this service inherits it (the route also carries
 * `@NoRunCredential()`).
 *
 * WHAT A NOTE CAN DO is style and method, and nothing else, by construction: it is stored as text and only ever placed into the
 * Personality block (agent-runtime.ts `personalityBlock`). No code parses it, and nothing that decides access, budget or approvals reads
 * this table. A note is also not part of the signed contract (it needs no signature), so adding one never makes the contract a draft.
 */
@Injectable()
export class AgentCoachingService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly agents: AgentsService,
    private readonly access: AccessService,
    private readonly personality: AgentPersonalityService,
    private readonly store: AgentPersonalityStore,
  ) {}

  /** The agent's notes, newest first, with who wrote each and the run it came from. */
  async list(membership: Membership, agentRef: string): Promise<AgentCoachingNotesResponse> {
    const agent = await this.personality.readableAgent(membership, agentRef);
    const data = await this.notesOf(membership.workspaceId, agent.id);
    const block = await this.store.blockFor(membership.workspaceId, agent.id);
    return {
      data,
      total: data.length,
      max_notes: AGENT_COACHING_LIMITS.maxNotesPerAgent,
      max_text_chars: AGENT_COACHING_LIMITS.textChars,
      in_next_run: block?.notesGiven ?? 0,
    };
  }

  async add(membership: Membership, auth: AuthContext | undefined, agentRef: string, input: AgentCoachingNoteInput): Promise<AgentCoachingNote> {
    const agentId = await this.assertMayChange(membership, auth, agentRef);
    const runId = input.run_id ? await this.runOfAgent(membership, agentId, input.run_id) : null;
    const id = await this.db.transaction(async (tx) => {
      // Two people coaching at once must not both pass the count: the check and the insert are one step behind a per-agent lock.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${agentId}, 1516))`);
      const [{ n } = { n: 0 }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(agentCoachingNotes)
        .where(and(eq(agentCoachingNotes.workspaceId, membership.workspaceId), eq(agentCoachingNotes.agentRecordId, agentId)));
      if (n >= AGENT_COACHING_LIMITS.maxNotesPerAgent) throw new UnprocessableEntityException(AGENT_COACHING_TOO_MANY);
      const [row] = await tx
        .insert(agentCoachingNotes)
        .values({ workspaceId: membership.workspaceId, agentRecordId: agentId, text: input.text, sourceRunId: runId, createdBy: membership.userId })
        .returning({ id: agentCoachingNotes.id });
      return row!.id;
    });
    const [note] = (await this.notesOf(membership.workspaceId, agentId)).filter((n) => n.id === id);
    return note!;
  }

  async remove(membership: Membership, auth: AuthContext | undefined, agentRef: string, noteId: string): Promise<AgentCoachingNoteDeleted> {
    const agentId = await this.assertMayChange(membership, auth, agentRef);
    if (!UUID_RE.test(noteId)) throw new NotFoundException('Coaching note not found');
    // The note must be THIS agent's, in this workspace: another agent's note, another workspace's and an unknown id are one 404.
    const gone = await this.db
      .delete(agentCoachingNotes)
      .where(and(eq(agentCoachingNotes.id, noteId), eq(agentCoachingNotes.agentRecordId, agentId), eq(agentCoachingNotes.workspaceId, membership.workspaceId)))
      .returning({ id: agentCoachingNotes.id });
    if (gone.length === 0) throw new NotFoundException('Coaching note not found');
    const [{ n } = { n: 0 }] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(agentCoachingNotes)
      .where(and(eq(agentCoachingNotes.workspaceId, membership.workspaceId), eq(agentCoachingNotes.agentRecordId, agentId)));
    return { deleted: true, id: noteId, notes_count: n };
  }

  /** The agent's id once the caller is known to be allowed to change its notes. Throws 403 / 404. */
  private async assertMayChange(membership: Membership, auth: AuthContext | undefined, agentRef: string): Promise<string> {
    // The credential first: an agent is refused whatever it asks about, and with the same sentence for a real and an unknown agent.
    if (auth && (auth.source === 'agent' || auth.agentId || auth.run)) throw new ForbiddenException(AGENT_COACHING_BY_AGENT);
    const agent = await this.personality.readableAgent(membership, agentRef);
    if (membership.role !== 'admin' && agent.createdBy !== membership.userId) throw new ForbiddenException(AGENT_COACHING_MANAGER_ONLY);
    return agent.id;
  }

  /**
   * The Run record a note came from, as an id, once it is known to be a run OF THIS AGENT in THIS workspace that the writer may open
   * (the Runs database is open to them). Every other case is the one 422 sentence.
   */
  private async runOfAgent(membership: Membership, agentId: string, runRef: string): Promise<string> {
    const notOfAgent = () => new UnprocessableEntityException(AGENT_COACHING_RUN_NOT_OF_AGENT);
    const found = await this.agents.readRunForStop(membership.workspaceId, runRef);
    if (!found) throw notOfAgent();
    if ((await this.access.effectiveForDatabase(membership, { id: found.runsDb.id, spaceId: found.runsDb.spaceId })) === null) throw notOfAgent();
    // The run's wake (a Runner run) names the agent; a run made without a wake carries it on its own `agent` relation.
    const [wake] = await this.db
      .select({ agentId: agentWakes.agentId })
      .from(agentWakes)
      .where(and(eq(agentWakes.workspaceId, membership.workspaceId), eq(agentWakes.runId, found.run.id)))
      .orderBy(desc(agentWakes.createdAt))
      .limit(1);
    const rel = found.run.values['agent'];
    const first = Array.isArray(rel) ? rel[0] : rel;
    const fromRecord = typeof first === 'string' ? first : first && typeof first === 'object' ? (first as { id?: unknown }).id : null;
    const owner = wake?.agentId ?? (typeof fromRecord === 'string' ? fromRecord : null);
    if (owner !== agentId) throw notOfAgent();
    return found.run.id;
  }

  private async notesOf(workspaceId: string, agentId: string): Promise<AgentCoachingNote[]> {
    const rows = await this.db
      .select({
        id: agentCoachingNotes.id,
        text: agentCoachingNotes.text,
        sourceRunId: agentCoachingNotes.sourceRunId,
        createdBy: agentCoachingNotes.createdBy,
        createdAt: agentCoachingNotes.createdAt,
      })
      .from(agentCoachingNotes)
      .where(and(eq(agentCoachingNotes.workspaceId, workspaceId), eq(agentCoachingNotes.agentRecordId, agentId)))
      .orderBy(desc(agentCoachingNotes.createdAt), desc(agentCoachingNotes.id))
      .limit(AGENT_COACHING_LIMITS.maxNotesPerAgent);
    const runIds = [...new Set(rows.map((r) => r.sourceRunId).filter((v): v is string => !!v))];
    const runNumbers = new Map<string, number | null>();
    if (runIds.length > 0) {
      for (const r of await this.db.select({ id: records.id, number: records.number }).from(records).where(inArray(records.id, runIds))) runNumbers.set(r.id, r.number);
    }
    const authorIds = [...new Set(rows.map((r) => r.createdBy))];
    const names = new Map<string, string | null>();
    if (authorIds.length > 0) {
      for (const u of await this.db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, authorIds))) names.set(u.id, u.name);
    }
    return rows.map((r) => ({
      id: r.id,
      agent_id: agentId,
      text: r.text,
      run: r.sourceRunId ? { id: r.sourceRunId, number: runNumbers.get(r.sourceRunId) ?? null } : null,
      created_by: { id: r.createdBy, name: names.get(r.createdBy) ?? null },
      created_at: r.createdAt.toISOString(),
    }));
  }
}
