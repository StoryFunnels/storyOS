import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { AGENT_COACHING_LIMITS, agentPersonalitySchema, EMPTY_AGENT_PERSONALITY, type AgentPersonality } from '@storyos/schemas';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { agentCoachingNotes, agentPersonalities } from '../db/schema';
import { personalityBlock, type PersonalityBlock } from './agent-runtime';
import { effectivePersonality } from './agent-contract.logic';
import { loadSignedSnapshot } from './agent-contract.store';

/** One agent's stored personality row, with the personality already parsed through the schema (never the raw jsonb). */
export interface StoredAgentPersonality {
  personality: AgentPersonality;
  avatar: { kind: 'builtin'; key: string } | { kind: 'upload'; file_id: string } | null;
  revision: number;
  updatedAt: Date;
  updatedBy: string | null;
}

/**
 * ticket #1515 - the one place an agent's personality row is read and written. It has NO permission logic (that is
 * AgentPersonalityService's): it is what a RUN reads, and a run must read the row as it is NOW, so nothing here is cached. An edit
 * made a second ago is what the next claim or dispatch hands the model.
 *
 * Depends on the database only, so the Runner claim (RunnersModule) and the server-run dispatch (AgentsModule) both use it without
 * importing each other.
 */
@Injectable()
export class AgentPersonalityStore {
  private readonly logger = new Logger(AgentPersonalityStore.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  async get(workspaceId: string, agentId: string): Promise<StoredAgentPersonality | null> {
    const row = await this.db.query.agentPersonalities.findFirst({ where: and(eq(agentPersonalities.workspaceId, workspaceId), eq(agentPersonalities.agentId, agentId)) });
    if (!row) return null;
    const parsed = agentPersonalitySchema.safeParse(row.personality ?? {});
    if (!parsed.success) {
      // Cannot happen through the API (every write is validated); a row written some other way is reported and read as empty, never guessed at.
      this.logger.warn(`agent ${agentId}: the stored personality does not match the schema (${parsed.error.issues[0]?.message ?? 'invalid'}); it is read as empty`);
    }
    return {
      personality: parsed.success ? parsed.data : EMPTY_AGENT_PERSONALITY,
      avatar: (row.avatar as StoredAgentPersonality['avatar']) ?? null,
      revision: row.revision,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    };
  }

  /**
   * ticket #1516: the texts of an agent's coaching notes, NEWEST FIRST (the order the block gives them). Read fresh, like the personality:
   * a note saved a second ago is in the next claim or dispatch. At most the per-agent maximum, so the read is bounded whatever a table holds.
   */
  async noteTexts(workspaceId: string, agentId: string): Promise<string[]> {
    const rows = await this.db
      .select({ text: agentCoachingNotes.text })
      .from(agentCoachingNotes)
      .where(and(eq(agentCoachingNotes.workspaceId, workspaceId), eq(agentCoachingNotes.agentRecordId, agentId)))
      .orderBy(desc(agentCoachingNotes.createdAt), desc(agentCoachingNotes.id))
      .limit(AGENT_COACHING_LIMITS.maxNotesPerAgent);
    return rows.map((r) => r.text);
  }

  /**
   * The block the NEXT run of this agent is handed (null = no personality and no coaching note, so no section), read fresh. With a
   * signed contract (ticket #1517) the dials, voice, Always and Never are the SIGNED ones until a person signs again, and the examples
   * and the coaching notes stay live (neither needs a signature). This is the one place a run's personality is chosen: the server-run
   * dispatch and the Runner claim both call it.
   */
  async blockFor(workspaceId: string, agentId: string): Promise<PersonalityBlock | null> {
    const stored = await this.get(workspaceId, agentId);
    const signed = await loadSignedSnapshot(this.db, workspaceId, agentId);
    const notes = await this.noteTexts(workspaceId, agentId);
    if (!signed) return personalityBlock(stored?.personality ?? null, notes);
    return personalityBlock(effectivePersonality(stored?.personality ?? EMPTY_AGENT_PERSONALITY, signed.personality), notes);
  }

  /** Insert or replace the row (`revision` counts the saves). `avatar` undefined keeps the stored one; null removes it. */
  async save(
    workspaceId: string,
    agentId: string,
    input: { personality: AgentPersonality; avatar?: StoredAgentPersonality['avatar'] },
    actorId: string,
  ): Promise<void> {
    const avatarSet = input.avatar !== undefined;
    await this.db
      .insert(agentPersonalities)
      .values({ workspaceId, agentId, personality: input.personality, avatar: avatarSet ? input.avatar : null, updatedBy: actorId })
      .onConflictDoUpdate({
        target: agentPersonalities.agentId,
        set: {
          personality: input.personality,
          ...(avatarSet ? { avatar: input.avatar } : {}),
          revision: sql`${agentPersonalities.revision} + 1`,
          updatedBy: actorId,
          updatedAt: new Date(),
        },
      });
  }
}
