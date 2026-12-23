import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { databases, fields, records, selectOptions } from '../db/schema';
import { effectiveApprovals } from './agent-contract.logic';
import { loadSignedSnapshot } from './agent-contract.store';

/**
 * #1174 — the agent's `approval_policy` labels (delete | webhook | email | run_button | outward), read straight from its record.
 * Dependency-free like agent-identity.ts: the automation engine needs it on the RUNNER path (a run credential's write fired a
 * rule), and AgentsService, where the server-run path reads it, cannot be imported from there without a module cycle.
 */
export async function loadAgentApprovalPolicy(db: Db, workspaceId: string, agentId: string): Promise<Set<string>> {
  const [row] = await db
    .select({ values: records.values, fieldId: fields.id })
    .from(records)
    .innerJoin(databases, and(eq(databases.id, records.databaseId), eq(databases.workspaceId, workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agents')))
    .innerJoin(fields, and(eq(fields.databaseId, databases.id), eq(fields.apiName, 'approval_policy')))
    .where(and(eq(records.id, agentId), isNull(records.deletedAt)))
    .limit(1);
  if (!row) return new Set();
  const ids = ((row.values as Record<string, unknown>)[row.fieldId] as unknown[] | undefined) ?? [];
  const live =
    !Array.isArray(ids) || ids.length === 0
      ? []
      : (await db.select({ label: selectOptions.label }).from(selectOptions).where(and(eq(selectOptions.fieldId, row.fieldId), inArray(selectOptions.id, ids as string[])))).map((o) => o.label);
  // ticket #1517: with a signed contract, what the agent asks first is the union of the live settings and the signed ones: removing a
  // gate waits for a signature, adding one is in force at once. No signed contract = the live labels, exactly as before.
  const signed = await loadSignedSnapshot(db, workspaceId, agentId);
  if (!signed) return new Set(live);
  return new Set([...live, ...effectiveApprovals(live, signed.approvals.ask_first)]);
}
