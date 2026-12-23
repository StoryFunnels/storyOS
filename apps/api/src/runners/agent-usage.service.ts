import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, fields, records } from '../db/schema';
import { AccessService } from '../access/access.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { COST_NOTE, byCostThenRuns, emptyBucket, usagePeriod, weeksOf } from './agent-usage';
import type { UsageBucket, UsagePeriodKey } from './agent-usage';

export interface AgentUsage {
  period: { key: UsagePeriodKey; from: string; to: string; timezone: 'UTC'; week_starts_on: 'monday' };
  totals: UsageBucket;
  by_agent: Array<UsageBucket & { agent: { id: string | null; name: string | null; deleted: boolean } }>;
  by_model: Array<UsageBucket & { model: string | null }>;
  by_week: Array<UsageBucket & { week_start: string }>;
  cost_note: string;
}

interface Row {
  g: number;
  agent_id: string | null;
  model: string | null;
  week: string | null;
  runs: number;
  tokens_in: number | null;
  tokens_out: number | null;
  cost: number | null;
  without_cost: number;
  without_tokens: number;
  unfinished: number;
}

/**
 * ticket #1486 — usage for a period, grouped by agent, by model and by week, in ONE read.
 *
 * WHERE THE NUMBERS COME FROM. Never stored as totals: counted from the Run records a Runner leaves (ticket #1133), by SQL, in ONE
 * grouped pass (GROUPING SETS), so nothing here is the size of one page (CLAUDE.md, ticket #404). The population is exactly the one the
 * monthly budget counts (agent-budget.service.ts): a Run a Runner STARTED (its `Runner` field is set), by the period its record was
 * created in, so "runs this month" here and on the agent's budget card are the same number.
 *
 * WHO SEES IT. The same door as the budget: the viewer must be able to read BOTH the Agents database and the Runs database (database
 * access, `effectiveForDatabase`), else the answer is the 404 an unknown agent gets. A person therefore never gets a total over runs
 * they cannot open.
 */
@Injectable()
export class AgentUsageService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
  ) {}

  private systemDb(workspaceId: string, key: 'agents' | 'agent_runs') {
    return this.db.query.databases.findFirst({
      where: and(eq(databases.workspaceId, workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, key), isNull(databases.deletedAt)),
      columns: { id: true, spaceId: true },
    });
  }

  /** `null` (the caller 404s) unless the viewer can read the Agents database AND the Runs database; or when `agentId` is not an agent they can see. */
  async usage(membership: Membership, q: { period: UsagePeriodKey; agentId?: string }, now = new Date()): Promise<AgentUsage | null> {
    const agentsDb = await this.systemDb(membership.workspaceId, 'agents');
    const runsDb = await this.systemDb(membership.workspaceId, 'agent_runs');
    if (!agentsDb || !runsDb) return null;
    if ((await this.access.effectiveForDatabase(membership, agentsDb)) === null) return null;
    if ((await this.access.effectiveForDatabase(membership, runsDb)) === null) return null;
    if (q.agentId) {
      const agent = await this.db.query.records.findFirst({ where: and(eq(records.id, q.agentId), eq(records.databaseId, agentsDb.id), isNull(records.deletedAt)), columns: { id: true } });
      if (!agent) return null;
    }

    const period = usagePeriod(q.period, now);
    const rows = await this.count(runsDb.id, period, q.agentId);
    const names = await this.agentNames(rows.filter((r) => r.agent_id).map((r) => r.agent_id!));

    const bucket = (r: Row): UsageBucket => ({
      runs: r.runs,
      tokens_in: r.tokens_in,
      tokens_out: r.tokens_out,
      estimated_cost_usd: r.cost,
      runs_without_cost: r.without_cost,
      runs_without_tokens: r.without_tokens,
      runs_unfinished: r.unfinished,
    });
    // GROUPING(agent_id, model, week) as bits (a 1 = that column is NOT in the group): 7 = the whole period, 3 = one agent, 5 = one model, 6 = one week.
    const totals = rows.find((r) => r.g === 7);
    const byAgent = rows
      .filter((r) => r.g === 3)
      .map((r) => ({ agent: { id: r.agent_id, name: r.agent_id ? (names.get(r.agent_id)?.name ?? null) : null, deleted: r.agent_id ? (names.get(r.agent_id)?.deleted ?? false) : false }, ...bucket(r) }))
      .sort(byCostThenRuns((x) => x.agent.name ?? ''));
    const byModel = rows
      .filter((r) => r.g === 5)
      .map((r) => ({ model: r.model, ...bucket(r) }))
      .sort(byCostThenRuns((x) => x.model ?? ''));
    const weekRows = new Map(rows.filter((r) => r.g === 6).map((r) => [r.week!, r]));
    const byWeek = weeksOf(period).map((w) => ({ week_start: w, ...(weekRows.has(w) ? bucket(weekRows.get(w)!) : emptyBucket()) }));

    return {
      period: { key: period.key, from: period.startsAt.toISOString(), to: period.endsAt.toISOString(), timezone: 'UTC', week_starts_on: 'monday' },
      totals: totals ? bucket(totals) : emptyBucket(),
      by_agent: byAgent,
      by_model: byModel,
      by_week: byWeek,
      cost_note: COST_NOTE,
    };
  }

  private async agentNames(ids: string[]): Promise<Map<string, { name: string; deleted: boolean }>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.select({ id: records.id, title: records.title, deletedAt: records.deletedAt }).from(records).where(inArray(records.id, ids));
    return new Map(rows.map((r) => [r.id, { name: r.title, deleted: r.deletedAt !== null }]));
  }

  /** The ONE grouped pass. Without the Runner-run fields nothing was ever counted, and that is true (the budget answers the same). */
  private async count(runsDbId: string, period: { startsAt: Date; endsAt: Date }, agentId: string | undefined): Promise<Row[]> {
    const f = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, runsDbId), inArray(fields.apiName, ['agent', 'runner', 'exit', 'tokens_in', 'tokens_out', 'estimated_cost_usd', 'model'])),
      columns: { id: true, apiName: true, config: true },
    });
    const by = new Map(f.map((x) => [x.apiName, x]));
    const relationId = (by.get('agent')?.config as { relation_id?: string } | undefined)?.relation_id;
    const runner = by.get('runner');
    const tin = by.get('tokens_in');
    const tout = by.get('tokens_out');
    const exit = by.get('exit');
    if (!relationId || !runner || !tin || !tout || !exit) return [];
    const cost = by.get('estimated_cost_usd');
    const model = by.get('model');
    const num = (id: string) => sql`(CASE WHEN jsonb_typeof(r.values -> ${id}::text) = 'number' THEN (r.values ->> ${id}::text)::numeric END)`;
    // A workspace whose Runs database predates ticket #1486 has no cost or model field: every run there has none, which is what NULL says.
    const costExpr = cost ? num(cost.id) : sql`NULL::numeric`;
    const modelExpr = model ? sql`(CASE WHEN jsonb_typeof(r.values -> ${model.id}::text) = 'string' THEN nullif(r.values ->> ${model.id}::text, '') END)` : sql`NULL::text`;
    const res = (await this.db.execute(sql`
      WITH base AS (
        SELECT
          (SELECT l.to_record_id FROM record_links l WHERE l.from_record_id = r.id AND l.relation_id = ${relationId}::uuid LIMIT 1) AS agent_id,
          ${modelExpr} AS model,
          to_char(date_trunc('week', r.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS week,
          ${num(tin.id)} AS tin,
          ${num(tout.id)} AS tout,
          ${costExpr} AS cost,
          (coalesce(r.values ->> ${exit.id}::text, '') = '') AS unfinished
        FROM records r
        WHERE r.database_id = ${runsDbId}::uuid AND r.deleted_at IS NULL
          AND coalesce(r.values ->> ${runner.id}::text, '') <> ''
          AND r.created_at >= ${period.startsAt.toISOString()}::timestamptz AND r.created_at < ${period.endsAt.toISOString()}::timestamptz
      )
      SELECT
        grouping(agent_id, model, week)::int AS g,
        agent_id::text AS agent_id,
        model,
        week,
        count(*)::int AS runs,
        sum(tin)::float8 AS tokens_in,
        sum(tout)::float8 AS tokens_out,
        round(sum(cost), 6)::float8 AS cost,
        (count(*) FILTER (WHERE cost IS NULL))::int AS without_cost,
        (count(*) FILTER (WHERE tin IS NULL AND tout IS NULL))::int AS without_tokens,
        (count(*) FILTER (WHERE unfinished))::int AS unfinished
      FROM base
      ${agentId ? sql`WHERE agent_id = ${agentId}::uuid` : sql``}
      GROUP BY GROUPING SETS ((), (agent_id), (model), (week))`)) as unknown as { rows?: Array<Record<string, unknown>> };
    return (res.rows ?? []).map((x) => ({
      g: Number(x['g']),
      agent_id: (x['agent_id'] as string | null) ?? null,
      model: (x['model'] as string | null) ?? null,
      week: (x['week'] as string | null) ?? null,
      runs: Number(x['runs']),
      tokens_in: x['tokens_in'] === null ? null : Number(x['tokens_in']),
      tokens_out: x['tokens_out'] === null ? null : Number(x['tokens_out']),
      cost: x['cost'] === null ? null : Number(x['cost']),
      without_cost: Number(x['without_cost']),
      without_tokens: Number(x['without_tokens']),
      unfinished: Number(x['unfinished']),
    }));
  }
}

