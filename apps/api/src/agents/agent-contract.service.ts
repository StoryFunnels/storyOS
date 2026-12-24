import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import {
  type AgentContractResponse,
  type AgentContractSnapshot,
  type AgentContractVersion,
  type AgentContractVersionsResponse,
  type ContractChange,
  type ContractChangeResponse,
  type SignAgentContract,
} from '@storyos/schemas';
import type { AuthContext } from '../auth/auth.guard';
import { codedException } from '../common/coded-exception';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { user } from '../db/auth-schema';
import { databases } from '../db/schema';
import { AccessService } from '../access/access.service';
import { presentAuditRecords } from '../activity/audit-record-presenter';
import { MembersDbService } from '../members/members-db.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { attributeChange } from './agent-contract.attribution';
import { buildSnapshot, canonicalJson, diffSnapshots, effectiveSnapshot, needsSignature } from './agent-contract.logic';
import { AgentContractStore, type StoredContractVersion } from './agent-contract.store';
import { AgentsService } from './agents.service';
import { createHash } from 'node:crypto';

/** The 403 for anything that is not a signed-in person: an agent's credential, a personal API token, an AI connection or MCP session, a run credential. */
export const AGENT_CONTRACT_PERSON_ONLY =
  'A contract can only be signed by a person in the StoryOS app. An agent, an API token, an AI connection or an MCP session can read a contract and prepare a change, but cannot sign it.';
/** The 403 for a member who neither manages the agent nor is an admin (the rule that governs the agent's other settings: records/agent-manager.ts). */
export const AGENT_CONTRACT_MANAGER_ONLY = 'Only a workspace admin or the person who manages this agent can sign its contract.';

/**
 * ticket #1517 - read an agent's contract, and sign it.
 *
 * WHAT THIS IS NOT: a second permission system. It never grants anything. Runs are held to the settings the agent already has,
 * narrowed by the last SIGNED version (agent-contract.logic.ts, the one place that rule lives); approvals, scope, the manager's own
 * access and every admin rule keep deciding what the agent may do.
 *
 * WHO MAY SIGN: the agent's manager or a workspace admin, in a SIGNED-IN SESSION. Never an agent, never a token of any kind: the check
 * is made here from the credential's provenance (a route marker alone would not protect a second caller of this service), and the
 * route also carries `@SessionOnly()` so a token is refused before it reaches this code.
 */
@Injectable()
export class AgentContractService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly store: AgentContractStore,
    private readonly agents: AgentsService,
    private readonly access: AccessService,
    private readonly members: MembersDbService,
  ) {}

  /** Anyone who can read the agent reads its contract: the 404 an unknown agent gets for anyone without access to the Agents database. */
  private async readableAgent(membership: Membership, agentRef: string): Promise<{ id: string; createdBy: string | null }> {
    const { agent } = await this.agents.readAgentRecord(membership.workspaceId, agentRef);
    const agentsDb = await this.db.query.databases.findFirst({
      where: and(eq(databases.workspaceId, membership.workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agents'), isNull(databases.deletedAt)),
      columns: { id: true, spaceId: true },
    });
    if (!agentsDb || (await this.access.effectiveForDatabase(membership, { id: agentsDb.id, spaceId: agentsDb.spaceId })) === null) throw new NotFoundException('Agent not found');
    return { id: agent.id, createdBy: (agent.created_by as string | null | undefined) ?? null };
  }

  private mayManage(membership: Membership, createdBy: string | null): boolean {
    return membership.role === 'admin' || createdBy === membership.userId;
  }

  private isPerson(auth: AuthContext | undefined): boolean {
    return !!auth && auth.via === 'session' && auth.source !== 'agent' && !auth.agentId && !auth.run && !auth.tokenId;
  }

  private async names(ids: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (ids.length === 0) return out;
    const rows = await this.db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids));
    for (const r of rows) out.set(r.id, r.name);
    return out;
  }

  private presentVersion(v: StoredContractVersion, agentId: string, previous: AgentContractSnapshot | null, names: Map<string, string | null>): AgentContractVersion {
    return {
      agent_id: agentId,
      version: v.version,
      status: v.status,
      hash: v.hash,
      signed_by: { id: v.signedBy, name: names.get(v.signedBy) ?? null },
      signed_at: v.signedAt.toISOString(),
      snapshot: v.snapshot,
      changed_from_previous: previous ? diffSnapshots(previous, v.snapshot).map((c) => ({ section: c.section, setting: c.setting })) : [],
    };
  }

  /** Names exactly what a person is looking at: the live settings and which version they are measured against. A change to either changes it. */
  private reviewHash(live: AgentContractSnapshot, signedVersion: number): string {
    return createHash('sha256').update(canonicalJson({ live, base: signedVersion })).digest('hex');
  }

  async read(membership: Membership, auth: AuthContext | undefined, agentRef: string): Promise<AgentContractResponse> {
    const agent = await this.readableAgent(membership, agentRef);
    return this.present(membership, auth, agent);
  }

  private async present(membership: Membership, auth: AuthContext | undefined, agent: { id: string; createdBy: string | null }): Promise<AgentContractResponse> {
    const settings = await this.store.liveSettings(membership.workspaceId, agent.id);
    if (!settings) throw new NotFoundException('Agent not found');
    const live = buildSnapshot(settings);
    const current = await this.store.current(membership.workspaceId, agent.id);
    const signed = current?.snapshot ?? null;
    const changes = signed ? diffSnapshots(signed, live) : [];
    const versions = await this.store.list(membership.workspaceId, agent.id);
    const previous = current ? (versions.find((v) => v.version === current.version - 1)?.snapshot ?? null) : null;
    const names = await this.names(current ? [current.signedBy] : []);
    return {
      agent_id: agent.id,
      state: !signed ? 'unsigned' : needsSignature(changes) ? 'draft' : 'signed',
      current: current ? this.presentVersion(current, agent.id, previous, names) : null,
      live,
      in_force: effectiveSnapshot(live, signed),
      changes: await this.attributed(membership, agent.id, changes, current?.signedAt ?? null),
      needs_signature: needsSignature(changes),
      signable: !signed || changes.length > 0,
      review_hash: this.reviewHash(live, current?.version ?? 0),
      can_sign: this.isPerson(auth) && this.mayManage(membership, agent.createdBy),
      versions_count: versions.length,
    };
  }

  /**
   * Ticket #1543 - each change with who made it and when (agent-contract.attribution.ts has what that can honestly mean, and when it is
   * null). The one thing decided here is who the CALLER may be told about:
   *   - an agent or an automation is named as that, to everyone who can read the contract (it is not a person);
   *   - a person is named only when the caller may read that person's row in the Members database, by the SAME gate the audit log uses
   *     for a person in a user field (`presentAuditRecords`); a caller who may not is told a person did it, with no name and no id
   *     (the id is how the person could be looked up, so it stays only where the name does);
   *   - a person who has left (tombstoned) or whose Members row is gone is unknown, like a change older than the history: both null.
   */
  private async attributed(membership: Membership, agentId: string, changes: ContractChange[], signedAt: Date | null): Promise<ContractChangeResponse[]> {
    const unknown = (c: ContractChange): ContractChangeResponse => ({ ...c, changed_by: null, changed_at: null });
    if (changes.length === 0 || !signedAt) return changes.map(unknown);
    const evidence = await this.store.settingEvidence(membership.workspaceId, agentId);
    const found = changes.map((c) => attributeChange(c, evidence, signedAt));
    const userIds = [...new Set(found.flatMap((a) => (a?.kind === 'member' ? [a.userId] : [])))];
    const people = userIds.length > 0 ? await this.members.resolveMembersForUsers(membership.workspaceId, userIds) : new Map<string, never>();
    const rows = await presentAuditRecords(this.db, this.access, membership, [...people.values()].map((m) => m.recordId));
    return changes.map((c, i) => {
      const a = found[i];
      if (!a) return unknown(c);
      const changed_at = a.at.toISOString();
      if (a.kind !== 'member') return { ...c, changed_by: { kind: a.kind, id: a.id, name: a.name, source: a.source }, changed_at };
      const person = people.get(a.userId);
      const row = person ? rows.get(person.recordId) : undefined;
      if (!person || !person.active || !row || row.deleted) return unknown(c);
      if (row.withheld) return { ...c, changed_by: { kind: 'member', id: null, name: null, source: a.source }, changed_at };
      return { ...c, changed_by: { kind: 'member', id: a.userId, name: person.name, source: a.source }, changed_at };
    });
  }

  async versions(membership: Membership, agentRef: string): Promise<AgentContractVersionsResponse> {
    const agent = await this.readableAgent(membership, agentRef);
    const all = await this.store.list(membership.workspaceId, agent.id);
    const names = await this.names([...new Set(all.map((v) => v.signedBy))]);
    return {
      agent_id: agent.id,
      versions: all.map((v) => {
        const full = this.presentVersion(v, agent.id, all.find((p) => p.version === v.version - 1)?.snapshot ?? null, names);
        return { agent_id: full.agent_id, version: full.version, status: full.status, hash: full.hash, signed_by: full.signed_by, signed_at: full.signed_at, changed_from_previous: full.changed_from_previous };
      }),
    };
  }

  async version(membership: Membership, agentRef: string, version: number): Promise<AgentContractVersion> {
    const agent = await this.readableAgent(membership, agentRef);
    const v = Number.isInteger(version) && version > 0 ? await this.store.get(membership.workspaceId, agent.id, version) : null;
    if (!v) throw new NotFoundException('That version of the contract does not exist');
    const previous = v.version > 1 ? await this.store.get(membership.workspaceId, agent.id, v.version - 1) : null;
    return this.presentVersion(v, agent.id, previous?.snapshot ?? null, await this.names([v.signedBy]));
  }

  /**
   * Sign what the person is looking at. The body names it (`review_hash` of the GET they read): if the settings changed since, or another
   * signature landed, nothing is signed (409) and they read it again. What is stored is the snapshot that hash was computed from.
   */
  async sign(membership: Membership, auth: AuthContext | undefined, agentRef: string, body: SignAgentContract): Promise<AgentContractResponse> {
    // The credential first: a token or an agent is refused whatever it asks about, with the same sentence for a real and an unknown agent.
    if (!this.isPerson(auth)) throw new ForbiddenException(AGENT_CONTRACT_PERSON_ONLY);
    const agent = await this.readableAgent(membership, agentRef);
    if (!this.mayManage(membership, agent.createdBy)) throw new ForbiddenException(AGENT_CONTRACT_MANAGER_ONLY);

    const settings = await this.store.liveSettings(membership.workspaceId, agent.id);
    if (!settings) throw new NotFoundException('Agent not found');
    const live = buildSnapshot(settings);
    const current = await this.store.current(membership.workspaceId, agent.id);
    if (this.reviewHash(live, current?.version ?? 0) !== body.review_hash) {
      throw codedException(409, 'draft_changed', "The agent's settings or its contract changed after you read them. Read the contract again and sign what it now says.");
    }
    if (current && diffSnapshots(current.snapshot, live).length === 0) {
      throw codedException(409, 'nothing_to_sign', 'The settings already match the signed contract. Nothing to sign.', { version: current.version });
    }
    const saved = await this.store.sign(membership.workspaceId, agent.id, live, membership.userId, current?.version ?? 0);
    if (!saved) throw codedException(409, 'draft_changed', 'Someone signed this contract a moment ago. Read it again.');
    return this.present(membership, auth, agent);
  }
}
