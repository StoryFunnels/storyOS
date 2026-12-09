import { ForbiddenException } from '@nestjs/common';
import { and, eq, inArray, or } from 'drizzle-orm';
import { chunk } from '../common/chunk';
import type { Db } from '../db/client';
import { databases, memberships, recordLinks, records, relations } from '../db/schema';

/**
 * ticket #1389 / #1401 — "only a workspace admin or the agent's manager" for the records that ARE an agent or point at one.
 *
 * The Agents and Agent Triggers databases are system databases and cannot be restricted, so every member reaches both with creator
 * access. An agent's MANAGER is the person who hired it (its record's creator, the same "manager" `agent-identity.ts` resolves). A
 * trigger record binds an agent to a database: whoever holds it wakes that agent, and the agent runs as its manager. So:
 *  - an AGENT record may be changed, deleted or restored only by an admin or its manager (#1389 covers changes, #1401 delete/restore);
 *  - a TRIGGER record may be changed, deleted or restored only by an admin or the manager of the agent it is bound to, and a trigger
 *    may be bound to an agent (on create, on update, or by a link) only by an admin or that agent's manager (#1401). A trigger bound to
 *    no agent wakes nothing, so it is anyone's.
 *
 * Keyed on the ACTOR every write is attributed to: an agent's own credential writes as its manager. An anonymous write never may.
 * Identity is the is_system flag plus the fixed system key (#1063), never a database's name.
 */
export type AgentPackKind = 'agents' | 'agent_triggers';

export const AGENT_MANAGER_ONLY = 'Only a workspace admin or the person who manages this agent can change its settings.';
export const AGENT_TRIGGER_MANAGER_ONLY = "Only a workspace admin or the person who manages this agent can bind a trigger to it, or change or remove its triggers.";
export const AGENT_REMOVE_MANAGER_ONLY = 'Only a workspace admin or the person who manages this agent can delete or restore it.';

/** ticket #1356 — the 403 for an agent credential that tries to restore an agent record from the trash. */
export const AGENT_RESTORE_BY_AGENT = 'An agent cannot restore an agent from the trash. Ask the person who manages it, or a workspace admin: a restored agent comes back switched off.';

/** The 403 sentence for a refusal on this kind of database: a change, or a delete/restore. */
export function agentManagerOnlyMessage(kind: AgentPackKind, op: 'change' | 'remove'): string {
  if (kind === 'agent_triggers') return AGENT_TRIGGER_MANAGER_ONLY;
  return op === 'remove' ? AGENT_REMOVE_MANAGER_ONLY : AGENT_MANAGER_ONLY;
}

const BATCH = 200;

/** 'agents' / 'agent_triggers' when the database is that system database, else null. */
export async function agentPackKind(db: Db, databaseId: string): Promise<AgentPackKind | null> {
  const [row] = await db.select({ isSystem: databases.isSystem, systemKey: databases.systemKey }).from(databases).where(eq(databases.id, databaseId)).limit(1);
  if (!row?.isSystem) return null;
  return row.systemKey === 'agents' || row.systemKey === 'agent_triggers' ? row.systemKey : null;
}

async function isActiveAdmin(db: Db, workspaceId: string, actorId: string): Promise<boolean> {
  const [member] = await db
    .select({ role: memberships.role, status: memberships.status })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, actorId)))
    .limit(1);
  return member?.status === 'active' && member.role === 'admin';
}

/** Of these agent record ids, the ones `actorId` did not hire (not admin-checked: the caller has done that). */
async function agentsNotHiredBy(db: Db, agentIds: string[], actorId: string, agentsDbId?: string): Promise<Set<string>> {
  const hired = new Set<string>();
  for (const ids of chunk(agentIds, BATCH)) {
    const rows = await db
      .select({ id: records.id })
      .from(records)
      .where(and(inArray(records.id, ids), eq(records.createdBy, actorId), agentsDbId ? eq(records.databaseId, agentsDbId) : undefined));
    for (const r of rows) hired.add(r.id);
  }
  return new Set(agentIds.filter((id) => !hired.has(id)));
}

/** trigger id → the agent ids it is bound to, through the Agent Triggers ↔ Agents relation (either side, deleted links' records included). */
async function agentsOfTriggers(db: Db, triggersDbId: string, triggerIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const rels = await db
    .select({ id: relations.id, a: relations.databaseAId })
    .from(relations)
    .innerJoin(databases, or(eq(databases.id, relations.databaseAId), eq(databases.id, relations.databaseBId)))
    .where(and(or(eq(relations.databaseAId, triggersDbId), eq(relations.databaseBId, triggersDbId)), eq(databases.isSystem, true), eq(databases.systemKey, 'agents')));
  for (const rel of rels) {
    const triggerIsA = rel.a === triggersDbId;
    for (const ids of chunk(triggerIds, BATCH)) {
      const links = await db
        .select({ from: recordLinks.fromRecordId, to: recordLinks.toRecordId })
        .from(recordLinks)
        .where(and(eq(recordLinks.relationId, rel.id), inArray(triggerIsA ? recordLinks.fromRecordId : recordLinks.toRecordId, ids)));
      for (const l of links) {
        const trigger = triggerIsA ? l.from : l.to;
        const agent = triggerIsA ? l.to : l.from;
        out.set(trigger, [...(out.get(trigger) ?? []), agent]);
      }
    }
  }
  return out;
}

/**
 * The ids in `recordIds` the actor may NOT change, delete or restore: empty when every one is allowed or the database is neither the
 * Agents nor the Agent Triggers database. On the Agents database a record is the agent; on Agent Triggers it is a binding, refused when
 * any agent it is bound to is one the actor does not manage.
 */
export async function agentRecordsActorMayNotManage(db: Db, workspaceId: string, databaseId: string, recordIds: string[], actorId: string | null): Promise<string[]> {
  if (recordIds.length === 0) return [];
  const kind = await agentPackKind(db, databaseId);
  if (!kind) return [];
  if (kind === 'agent_triggers') {
    const agentsByTrigger = await agentsOfTriggers(db, databaseId, recordIds);
    const bound = recordIds.filter((id) => (agentsByTrigger.get(id) ?? []).length > 0);
    if (bound.length === 0) return [];
    if (!actorId) return bound;
    if (await isActiveAdmin(db, workspaceId, actorId)) return [];
    const notHired = await agentsNotHiredBy(db, [...new Set(bound.flatMap((id) => agentsByTrigger.get(id)!))], actorId);
    return bound.filter((id) => agentsByTrigger.get(id)!.some((agent) => notHired.has(agent)));
  }
  if (!actorId) return recordIds;
  if (await isActiveAdmin(db, workspaceId, actorId)) return [];
  const notHired = await agentsNotHiredBy(db, recordIds, actorId, databaseId);
  return recordIds.filter((id) => notHired.has(id));
}

/**
 * A LINK between a trigger and an agent binds them, so the record on the far side of it must be one the actor manages too: linking a
 * trigger to an agent needs that agent managed; linking an agent to a trigger takes the trigger over, so the trigger's current agent must
 * be managed. Only the Agent Triggers ↔ Agents pair is asked: a link from an ordinary database to an agent (a `Next` field that wakes it)
 * is the use a relation binding is made for, and is not this rule's business. Throws the trigger 403 when refused.
 */
export async function assertAgentLinkTargetsManaged(
  db: Db,
  workspaceId: string,
  databaseId: string,
  targetDatabaseId: string,
  targetIds: string[],
  actorId: string | null,
): Promise<void> {
  if (targetIds.length === 0) return;
  const [here, there] = await Promise.all([agentPackKind(db, databaseId), agentPackKind(db, targetDatabaseId)]);
  if (!here || !there || here === there) return;
  const refused = await agentRecordsActorMayNotManage(db, workspaceId, targetDatabaseId, targetIds, actorId);
  if (refused.length > 0) throw new ForbiddenException(AGENT_TRIGGER_MANAGER_ONLY);
}

/** Refuse (403) a change (`op` 'change') or a delete/restore ('remove') of any of these records the actor does not manage. */
export async function assertMayManageAgentRecords(
  db: Db,
  workspaceId: string,
  databaseId: string,
  recordIds: string[],
  actorId: string | null,
  op: 'change' | 'remove',
): Promise<void> {
  const refused = await agentRecordsActorMayNotManage(db, workspaceId, databaseId, recordIds, actorId);
  if (refused.length === 0) return;
  const kind = (await agentPackKind(db, databaseId))!;
  throw new ForbiddenException(agentManagerOnlyMessage(kind, op));
}
