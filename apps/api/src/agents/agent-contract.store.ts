import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { agentContractSnapshotSchema, agentPersonalitySchema, EMPTY_AGENT_PERSONALITY, type AgentContractSnapshot } from '@storyos/schemas';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { agentContracts, agentPersonalities, databases, fields, recordFieldChanges, records, selectOptions } from '../db/schema';
import { BUDGET_RUN_FIELD, BUDGET_TOKEN_FIELD } from '../runners/agent-budget';
import { snapshotHash, type LiveSettings } from './agent-contract.logic';
import { SETTING_FIELD_NAMES, type FieldEvidence } from './agent-contract.attribution';

/**
 * ticket #1517 - the database half of the agent contract: the agent's LIVE settings, its signed versions, and the one write (a
 * signature). No permission logic (that is AgentContractService's) and no module dependencies, so the auth guard's scope resolver, the
 * Runner claim, the budget service and the server-run dispatch can all read it without importing each other (the same reason
 * agent-identity.ts and agent-scope.ts are written as plain functions over `Db`).
 *
 * Nothing here is cached: a run must see the signed version and the settings as they are NOW.
 */

const SETTING_FIELDS = ['goal', 'instructions', 'scopes', 'approval_policy', 'target_databases', 'target_spaces', BUDGET_TOKEN_FIELD, BUDGET_RUN_FIELD] as const;

/** One stored version, its snapshot already parsed through the schema. */
export interface StoredContractVersion {
  id: string;
  version: number;
  status: 'signed' | 'superseded';
  snapshot: AgentContractSnapshot;
  hash: string;
  signedBy: string;
  signedAt: Date;
}

function toVersion(row: typeof agentContracts.$inferSelect): StoredContractVersion | null {
  const parsed = agentContractSnapshotSchema.safeParse(row.snapshot);
  // A row written some other way than the sign route is not trusted: it is read as "no signed version", which is the
  // fail-open direction only for a row nobody can create over the API (the sign route validates before it writes).
  if (!parsed.success) return null;
  return { id: row.id, version: row.version, status: row.status, snapshot: parsed.data, hash: row.snapshotHash, signedBy: row.signedBy, signedAt: row.signedAt };
}

/** The version in force for ONE agent, or null (never signed). Dependency-free: callable from the auth guard's scope resolver. */
export async function loadSignedSnapshot(db: Db, workspaceId: string, agentId: string): Promise<AgentContractSnapshot | null> {
  const [row] = await db
    .select()
    .from(agentContracts)
    .where(and(eq(agentContracts.workspaceId, workspaceId), eq(agentContracts.agentId, agentId), eq(agentContracts.status, 'signed')))
    .limit(1);
  return row ? (toVersion(row)?.snapshot ?? null) : null;
}

/** The versions in force for several agents at once (the budget gate prices a whole claim). An agent that never signed is absent. */
export async function loadSignedSnapshots(db: Db, workspaceId: string, agentIds: string[]): Promise<Map<string, AgentContractSnapshot>> {
  const out = new Map<string, AgentContractSnapshot>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select()
    .from(agentContracts)
    .where(and(eq(agentContracts.workspaceId, workspaceId), inArray(agentContracts.agentId, agentIds), eq(agentContracts.status, 'signed')));
  for (const r of rows) {
    const v = toVersion(r);
    if (v) out.set(r.agentId, v.snapshot);
  }
  return out;
}

/**
 * The agent's settings as they are now, read off its record by field api_name (and its personality row). Null when the agent does not
 * exist. The labels of the two multi-selects are resolved here, so what the contract compares is what a person sees ("write"), never
 * an option id that differs between workspaces.
 */
export async function readLiveSettings(db: Db, workspaceId: string, agentId: string): Promise<LiveSettings | null> {
  const agentsDb = await db.query.databases.findFirst({
    where: and(eq(databases.workspaceId, workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agents'), isNull(databases.deletedAt)),
    columns: { id: true },
  });
  if (!agentsDb) return null;
  const rec = await db.query.records.findFirst({ where: and(eq(records.id, agentId), eq(records.databaseId, agentsDb.id), isNull(records.deletedAt)), columns: { values: true } });
  if (!rec) return null;
  const fieldRows = await db.query.fields.findMany({ where: and(eq(fields.databaseId, agentsDb.id), inArray(fields.apiName, [...SETTING_FIELDS])), columns: { id: true, apiName: true } });
  const idOf = new Map(fieldRows.map((f) => [f.apiName, f.id]));
  const values = (rec.values ?? {}) as Record<string, unknown>;
  const raw = (apiName: string): unknown => {
    const id = idOf.get(apiName);
    return id ? values[id] : undefined;
  };
  const labels = async (apiName: string): Promise<string[]> => {
    const fieldId = idOf.get(apiName);
    const ids = raw(apiName);
    if (!fieldId || !Array.isArray(ids) || ids.length === 0) return [];
    const opts = await db.select({ label: selectOptions.label }).from(selectOptions).where(and(eq(selectOptions.fieldId, fieldId), inArray(selectOptions.id, ids as string[])));
    return opts.map((o) => o.label);
  };
  const [row] = await db.select({ personality: agentPersonalities.personality }).from(agentPersonalities).where(and(eq(agentPersonalities.workspaceId, workspaceId), eq(agentPersonalities.agentId, agentId))).limit(1);
  const parsed = agentPersonalitySchema.safeParse(row?.personality ?? {});
  return {
    goal: raw('goal'),
    instructions: raw('instructions'),
    scopes: await labels('scopes'),
    targetDatabases: raw('target_databases'),
    targetSpaces: raw('target_spaces'),
    monthlyTokenBudget: raw(BUDGET_TOKEN_FIELD),
    monthlyRunCap: raw(BUDGET_RUN_FIELD),
    approvalPolicy: await labels('approval_policy'),
    personality: parsed.success ? parsed.data : EMPTY_AGENT_PERSONALITY,
  };
}

/**
 * Ticket #1543 - for each field a contract setting is read from: the NEWEST history row of the agent's record for it (who, what made it,
 * when, and the value it wrote), and the value the field holds now. Evidence only; attribution.ts decides what it proves.
 */
export async function readSettingEvidence(db: Db, workspaceId: string, agentId: string): Promise<Map<string, FieldEvidence>> {
  const out = new Map<string, FieldEvidence>();
  const agentsDb = await db.query.databases.findFirst({
    where: and(eq(databases.workspaceId, workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agents'), isNull(databases.deletedAt)),
    columns: { id: true },
  });
  if (!agentsDb) return out;
  const rec = await db.query.records.findFirst({ where: and(eq(records.id, agentId), eq(records.databaseId, agentsDb.id), isNull(records.deletedAt)), columns: { values: true } });
  if (!rec) return out;
  const fieldRows = await db.query.fields.findMany({ where: and(eq(fields.databaseId, agentsDb.id), inArray(fields.apiName, [...SETTING_FIELD_NAMES])), columns: { id: true, apiName: true } });
  if (fieldRows.length === 0) return out;
  const values = (rec.values ?? {}) as Record<string, unknown>;
  const latest = await db
    .selectDistinctOn([recordFieldChanges.fieldId], {
      fieldId: recordFieldChanges.fieldId,
      source: recordFieldChanges.source,
      actorUserId: recordFieldChanges.actorUserId,
      agentId: recordFieldChanges.agentId,
      agentName: recordFieldChanges.agentName,
      createdAt: recordFieldChanges.createdAt,
      newValue: recordFieldChanges.newValue,
    })
    .from(recordFieldChanges)
    .where(and(eq(recordFieldChanges.workspaceId, workspaceId), eq(recordFieldChanges.recordId, agentId), inArray(recordFieldChanges.fieldId, fieldRows.map((f) => f.id))))
    .orderBy(recordFieldChanges.fieldId, desc(recordFieldChanges.createdAt), desc(recordFieldChanges.id));
  const byField = new Map(latest.map((r) => [r.fieldId, r]));
  for (const f of fieldRows) {
    const r = byField.get(f.id);
    out.set(f.apiName, {
      current: values[f.id],
      latest: r ? { source: r.source, actorUserId: r.actorUserId, agentId: r.agentId, agentName: r.agentName, createdAt: r.createdAt, newValue: r.newValue } : null,
    });
  }
  return out;
}

@Injectable()
export class AgentContractStore {
  constructor(@Inject(DB) private readonly db: Db) {}

  liveSettings(workspaceId: string, agentId: string): Promise<LiveSettings | null> {
    return readLiveSettings(this.db, workspaceId, agentId);
  }

  settingEvidence(workspaceId: string, agentId: string): Promise<Map<string, FieldEvidence>> {
    return readSettingEvidence(this.db, workspaceId, agentId);
  }

  signedSnapshot(workspaceId: string, agentId: string): Promise<AgentContractSnapshot | null> {
    return loadSignedSnapshot(this.db, workspaceId, agentId);
  }

  async current(workspaceId: string, agentId: string): Promise<StoredContractVersion | null> {
    const [row] = await this.db
      .select()
      .from(agentContracts)
      .where(and(eq(agentContracts.workspaceId, workspaceId), eq(agentContracts.agentId, agentId), eq(agentContracts.status, 'signed')))
      .limit(1);
    return row ? toVersion(row) : null;
  }

  /** Every version, newest first. A row that no longer parses is left out (and cannot be written over the API). */
  async list(workspaceId: string, agentId: string): Promise<StoredContractVersion[]> {
    const rows = await this.db
      .select()
      .from(agentContracts)
      .where(and(eq(agentContracts.workspaceId, workspaceId), eq(agentContracts.agentId, agentId)))
      .orderBy(desc(agentContracts.version));
    return rows.map(toVersion).filter((v): v is StoredContractVersion => v !== null);
  }

  async get(workspaceId: string, agentId: string, version: number): Promise<StoredContractVersion | null> {
    const [row] = await this.db
      .select()
      .from(agentContracts)
      .where(and(eq(agentContracts.workspaceId, workspaceId), eq(agentContracts.agentId, agentId), eq(agentContracts.version, version)))
      .limit(1);
    return row ? toVersion(row) : null;
  }

  /**
   * Write the next version and supersede the one in force, in ONE transaction. `expectedCurrent` is the version number the caller
   * looked at (0 = none): if another signature landed since, nothing is written and `null` is returned, so two people signing at
   * once cannot both succeed against different drafts. (The partial unique index is the second lock behind this check.)
   */
  async sign(workspaceId: string, agentId: string, snapshot: AgentContractSnapshot, signedBy: string, expectedCurrent: number): Promise<StoredContractVersion | null> {
    return this.db.transaction(async (tx) => {
      // Serialise signers of this agent: the row lock is on the agent's record, which exists (the service read it a moment ago).
      await tx.execute(sql`SELECT 1 FROM ${records} WHERE ${records.id} = ${agentId} FOR UPDATE`);
      const [latest] = await tx
        .select({ version: agentContracts.version })
        .from(agentContracts)
        .where(and(eq(agentContracts.workspaceId, workspaceId), eq(agentContracts.agentId, agentId)))
        .orderBy(desc(agentContracts.version))
        .limit(1);
      const latestVersion = latest?.version ?? 0;
      if (latestVersion !== expectedCurrent) return null;
      await tx.update(agentContracts).set({ status: 'superseded' }).where(and(eq(agentContracts.agentId, agentId), eq(agentContracts.status, 'signed'), ne(agentContracts.version, latestVersion + 1)));
      const [row] = await tx
        .insert(agentContracts)
        .values({ workspaceId, agentId, version: latestVersion + 1, status: 'signed', snapshot, snapshotHash: snapshotHash(snapshot), signedBy })
        .returning();
      return row ? toVersion(row) : null;
    });
  }
}
