import { ForbiddenException, Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { NotFoundException } from '@nestjs/common';
import {
  AGENT_AVATAR_KEYS,
  AGENT_COACHING_LIMITS,
  AGENT_AVATAR_MAX_BYTES,
  agentPersonalitySchema,
  EMPTY_AGENT_PERSONALITY,
  isEmptyPersonality,
  type AgentAvatarInput,
  type AgentPersonality,
  type AgentPersonalityPatch,
  type AgentPersonalityResponse,
} from '@storyos/schemas';
import type { AuthContext } from '../auth/auth.guard';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { databases, workspaceFiles } from '../db/schema';
import { AccessService } from '../access/access.service';
import { isSafeImageMime, SAFE_IMAGE_MIMES } from '../files/image-sniff';
import type { Membership } from '../workspaces/workspace-access.guard';
import { presentAvatar } from './agent-avatar';
import { AgentPersonalityStore, type StoredAgentPersonality } from './agent-personality.store';
import { PERSONALITY_BLOCK_CAP } from './agent-runtime';
import { canonicalJson } from './agent-contract.logic';
import { loadSignedSnapshot } from './agent-contract.store';
import { AgentsService } from './agents.service';

/** The 403 an agent credential gets, on its own agent or any other. Exported so the tests quote the sentence, not a copy of it. */
export const AGENT_PERSONALITY_BY_AGENT =
  "An agent cannot change an agent's personality or avatar, its own or another agent's: they are set by the person who manages the agent.";
/** The 403 for a member who neither manages the agent nor is an admin (the same rule as the agent's other settings: records/agent-manager.ts). */
export const AGENT_PERSONALITY_MANAGER_ONLY = "Only a workspace admin or the person who manages this agent can change its personality or avatar.";

/**
 * ticket #1515 - read and change an agent's personality and avatar.
 *
 * WHO MAY CHANGE IT is the rule that already governs every other setting of an agent (records/agent-manager.ts, ticket #1389): a
 * workspace admin, or the person who manages the agent (its hirer, the creator of its record). Anyone who can read the agent may READ
 * its personality. An AGENT'S OWN CREDENTIAL (a token minted for an agent, or a Runner's per-run credential: both are `source: 'agent'`)
 * may not change one at all, its own or another agent's, whoever manages it: an agent that could rewrite how it is told to behave, or
 * how another is, would have no personality that a person set. The refusal is made HERE, in the service, from the credential's
 * provenance (it is not left to a route marker, which a second caller of this service would not inherit).
 */
@Injectable()
export class AgentPersonalityService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly store: AgentPersonalityStore,
    private readonly agents: AgentsService,
    private readonly access: AccessService,
  ) {}

  /**
   * The agent's id once the caller may READ it: 404 for an unknown or another workspace's agent, and for a member with no access to the
   * Agents database (the same 404 an unknown agent gets). Shared with the coaching notes (ticket #1516), which are read behind the same door.
   */
  async readableAgent(membership: Membership, agentRef: string): Promise<{ id: string; createdBy: string | null }> {
    const { agent } = await this.agents.readAgentRecord(membership.workspaceId, agentRef);
    // Reading it needs what reading the agent needs: access to the Agents database. Anyone else gets the 404 an unknown agent gets.
    const agentsDb = await this.db.query.databases.findFirst({ where: and(eq(databases.workspaceId, membership.workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agents'), isNull(databases.deletedAt)), columns: { id: true, spaceId: true } });
    if (!agentsDb || (await this.access.effectiveForDatabase(membership, { id: agentsDb.id, spaceId: agentsDb.spaceId })) === null) throw new NotFoundException('Agent not found');
    return { id: agent.id, createdBy: agent.created_by ?? null };
  }

  /** The agent's record (404 for an unknown or another workspace's agent), then its current personality as a response. */
  async read(membership: Membership, agentRef: string): Promise<AgentPersonalityResponse> {
    const agent = await this.readableAgent(membership, agentRef);
    return this.present(membership.workspaceId, agent.id);
  }

  async update(membership: Membership, auth: AuthContext | undefined, agentRef: string, patch: AgentPersonalityPatch): Promise<AgentPersonalityResponse> {
    const agentId = await this.assertMayChange(membership, auth, agentRef);
    const stored = await this.store.get(membership.workspaceId, agentId);
    const current = stored?.personality ?? EMPTY_AGENT_PERSONALITY;

    // Each key that is present REPLACES that part whole. The result goes through the schema once more, so what is stored is always valid.
    const next: AgentPersonality = agentPersonalitySchema.parse({
      traits: patch.traits ?? current.traits,
      voice: patch.voice ?? current.voice,
      always: patch.always ?? current.always,
      never: patch.never ?? current.never,
      examples: patch.examples ?? current.examples,
    });

    let avatar: StoredAgentPersonality['avatar'] | undefined;
    if (patch.avatar === null) avatar = null;
    else if (patch.avatar) avatar = await this.checkedAvatar(membership.workspaceId, patch.avatar);

    await this.store.save(membership.workspaceId, agentId, { personality: next, ...(avatar !== undefined ? { avatar } : {}) }, membership.userId);
    return this.present(membership.workspaceId, agentId);
  }

  /** Back to no personality and no avatar. The row stays (its `revision` goes up), so a later contract can still say what it was signed against. */
  async reset(membership: Membership, auth: AuthContext | undefined, agentRef: string): Promise<AgentPersonalityResponse> {
    const agentId = await this.assertMayChange(membership, auth, agentRef);
    if (await this.store.get(membership.workspaceId, agentId)) {
      await this.store.save(membership.workspaceId, agentId, { personality: EMPTY_AGENT_PERSONALITY, avatar: null }, membership.userId);
    }
    return this.present(membership.workspaceId, agentId);
  }

  /** The agent's id once the caller is known to be allowed to change it. Throws 403 / 404. */
  private async assertMayChange(membership: Membership, auth: AuthContext | undefined, agentRef: string): Promise<string> {
    // The credential first: an agent is refused whatever it asks about, and with the same sentence for a real and an unknown agent.
    if (auth && (auth.source === 'agent' || auth.agentId || auth.run)) throw new ForbiddenException(AGENT_PERSONALITY_BY_AGENT);
    const { agent } = await this.agents.readAgentRecord(membership.workspaceId, agentRef);
    if (membership.role !== 'admin' && agent.created_by !== membership.userId) throw new ForbiddenException(AGENT_PERSONALITY_MANAGER_ONLY);
    return agent.id;
  }

  /**
   * An uploaded avatar is a file that already went through the upload route (so its bytes were sniffed and a script-capable type
   * refused) in THIS workspace, is not revoked, is one of the raster image types and is at most AGENT_AVATAR_MAX_BYTES. It is stored
   * as the file's id, never a URL, and is served by the same safe file route as every other upload (nosniff, sandbox CSP).
   */
  private async checkedAvatar(workspaceId: string, avatar: AgentAvatarInput): Promise<NonNullable<StoredAgentPersonality['avatar']>> {
    if (avatar.kind === 'builtin') return { kind: 'builtin', key: avatar.key };
    const [file] = await this.db
      .select({ mime: workspaceFiles.mime, size: workspaceFiles.size })
      .from(workspaceFiles)
      .where(and(eq(workspaceFiles.id, avatar.file_id), eq(workspaceFiles.workspaceId, workspaceId), isNull(workspaceFiles.revokedAt)))
      .limit(1);
    if (!file) throw new UnprocessableEntityException('That file does not exist in this workspace (upload it first with POST /workspaces/{ws}/files).');
    if (!isSafeImageMime(file.mime)) throw new UnprocessableEntityException(`An avatar must be a ${SAFE_IMAGE_MIMES.join(', ')} image; that file is ${file.mime}.`);
    if (file.size > AGENT_AVATAR_MAX_BYTES) throw new UnprocessableEntityException(`An avatar can be at most ${AGENT_AVATAR_MAX_BYTES} bytes; that file is ${file.size}.`);
    return { kind: 'upload', file_id: avatar.file_id };
  }

  private async present(workspaceId: string, agentId: string): Promise<AgentPersonalityResponse> {
    const stored = await this.store.get(workspaceId, agentId);
    const personality = stored?.personality ?? EMPTY_AGENT_PERSONALITY;
    // The block the NEXT run is handed: with a signed contract (ticket #1517) the signed dials, voice, Always and Never, the live examples.
    const block = await this.store.blockFor(workspaceId, agentId);
    const signed = await loadSignedSnapshot(this.db, workspaceId, agentId);
    const awaiting = !!signed && canonicalJson({ t: personality.traits, v: personality.voice.trim(), a: personality.always, n: personality.never }) !== canonicalJson({ t: signed.personality.traits, v: signed.personality.voice, a: signed.personality.always, n: signed.personality.never });
    return {
      agent_id: agentId,
      personality,
      avatar: presentAvatar(stored?.avatar ?? null), // ticket #1525: the one presenter every place that names an agent uses
      has_personality: !isEmptyPersonality(personality),
      revision: stored?.revision ?? 0,
      updated_at: stored?.updatedAt.toISOString() ?? null,
      updated_by: stored?.updatedBy ?? null,
      awaiting_signature: awaiting,
      prompt_block: { text: block?.text ?? null, chars: block?.text.length ?? 0, dropped_chars: block?.droppedChars ?? 0, cap_chars: PERSONALITY_BLOCK_CAP, coaching_notes_dropped: block?.notesDropped ?? 0 },
      // ticket #1516: every note is either in the block or counted as dropped from it, so the two add up to the notes the agent has.
      coaching_notes_count: (block?.notesGiven ?? 0) + (block?.notesDropped ?? 0),
      coaching_notes_max: AGENT_COACHING_LIMITS.maxNotesPerAgent,
      builtin_avatars: [...AGENT_AVATAR_KEYS],
    };
  }
}
