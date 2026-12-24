import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, fields, records } from '../db/schema';
import { AccessService } from '../access/access.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { COST_NOTE, byCostThenRuns, emptyBucket, trendWindow, usagePeriod, weeksOf } from './agent-usage';
import type { UsageBucket, UsagePeriodKey } from './agent-usage';

type AgentRef = { id: string | null; name: string | null; deleted: boolean };

export interface AgentUsage {
  period: { key: UsagePeriodKey; from: string; to: string; timezone: 'UTC'; week_starts_on: 'monday' };
  totals: UsageBucket;
  /** ticket #1522: each agent row also carries its own `by_model` (the same period, most estimated cost first), so "used by" is a lookup, not a sum. */
  by_agent: Array<UsageBucket & { agent: AgentRef; by_model: Array<UsageBucket & { model: string | null }> }>;
  by_model: Array<UsageBucket & { model: string | null }>;
  by_week: Array<UsageBucket & { week_start: string }>;
  /**
   * ticket #1522: eight ISO weeks ending with the last week the period reached, WHOLE weeks (they may start before the period), each with
   * the agents that ran in it. `totals` and every other number above stay the period's own. Empty weeks are listed (runs 0, the rest null).
   */
  trend_weeks: Array<UsageBucket & { week_start: string; by_agent: Array<UsageBucket & { agent: AgentRef }> }>;
  /** ticket #1522: 'limited' = some agent is not yours to read and NOTHING above counts it (no number here can be subtracted back to it); 'full' otherwise. */
  visibility: 'full' | 'limited';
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
 * WHICH AGENTS (ticket #1522). The door above is database-wide, so today a person who passes it can read every agent record and nothing is
 * left out. The count still takes a `hidden` list (the agents whose record the viewer cannot read, `effectiveForRecords`), and it is
 * applied in the ONE base query every number comes from: a hidden agent's runs are in no total, no week, no model, no trend bar and
 * no agent row, so no number here, and no difference between two of them, can lead back to it (`visibility` says 'limited' so a
 * reader says "not everything", never a plain total). With nothing hidden the query is byte for byte what it was.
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
    // Every agent record of the workspace, deleted ones too (their runs still count), and which of them this viewer may not read.
    const agentRows = await this.db.select({ id: records.id, deletedAt: records.deletedAt }).from(records).where(eq(records.databaseId, agentsDb.id));
    const roles = await this.access.effectiveForRecords(membership, agentRows.map((a) => ({ id: a.id, databaseId: agentsDb.id, spaceId: agentsDb.spaceId })));
    const hidden = agentRows.filter((a) => (roles.get(a.id) ?? null) === null).map((a) => a.id);
    if (q.agentId) {
      const agent = agentRows.find((a) => a.id === q.agentId && a.deletedAt === null);
      if (!agent || hidden.includes(agent.id)) return null;
    }

    const period = usagePeriod(q.period, now);
    const trend = trendWindow(period, now);
    const rows = await this.count(runsDb.id, period, q.agentId, hidden);
    const trendRows = await this.countTrend(runsDb.id, trend, q.agentId, hidden);
    const names = await this.agentNames([...rows, ...trendRows].filter((r) => r.agent_id).map((r) => r.agent_id!));
    const agentRef = (id: string | null): AgentRef => ({ id, name: id ? (names.get(id)?.name ?? null) : null, deleted: id ? (names.get(id)?.deleted ?? false) : false });

    const bucket = (r: Row): UsageBucket => ({
      runs: r.runs,
      tokens_in: r.tokens_in,
      tokens_out: r.tokens_out,
      estimated_cost_usd: r.cost,
      runs_without_cost: r.without_cost,
      runs_without_tokens: r.without_tokens,
      runs_unfinished: r.unfinished,
    });
    // GROUPING(agent_id, model, week) as bits (a 1 = that column is NOT in the group): 7 = the whole period, 3 = one agent, 5 = one model, 6 = one week, 1 = one agent's one model.
    const totals = rows.find((r) => r.g === 7);
    const modelsOf = new Map<string, Array<UsageBucket & { model: string | null }>>();
    for (const r of rows.filter((x) => x.g === 1)) modelsOf.set(r.agent_id ?? '', [...(modelsOf.get(r.agent_id ?? '') ?? []), { model: r.model, ...bucket(r) }]);
    const byAgent = rows
      .filter((r) => r.g === 3)
      .map((r) => ({ agent: agentRef(r.agent_id), ...bucket(r), by_model: (modelsOf.get(r.agent_id ?? '') ?? []).sort(byCostThenRuns((x) => x.model ?? '')) }))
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
      trend_weeks: trend.weeks.map((w) => ({
        week_start: w,
        ...(trendRows.find((r) => r.g === 2 && r.week === w) ? bucket(trendRows.find((r) => r.g === 2 && r.week === w)!) : emptyBucket()),
        by_agent: trendRows
          .filter((r) => r.g === 0 && r.week === w)
          .map((r) => ({ agent: agentRef(r.agent_id), ...bucket(r) }))
          .sort(byCostThenRuns((x) => x.agent.name ?? '')),
      })),
      visibility: hidden.length > 0 ? 'limited' : 'full',
      cost_note: COST_NOTE,
    };
  }

  private async agentNames(ids: string[]): Promise<Map<string, { name: string; deleted: boolean }>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.select({ id: records.id, title: records.title, deletedAt: records.deletedAt }).from(records).where(inArray(records.id, ids));
    return new Map(rows.map((r) => [r.id, { name: r.title, deleted: r.deletedAt !== null }]));
  }

  /** The Run fields every count reads, or null when the workspace's Runs database does not have what a count needs (nothing was ever counted, and that is true). */
  private async runFields(runsDbId: string) {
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
    if (!relationId || !runner || !tin || !tout || !exit) return null;
    const cost = by.get('estimated_cost_usd');
    const model = by.get('model');
    const num = (id: string) => sql`(CASE WHEN jsonb_typeof(r.values -> ${id}::text) = 'number' THEN (r.values ->> ${id}::text)::numeric END)`;
    // A workspace whose Runs database predates ticket #1486 has no cost or model field: every run there has none, which is what NULL says.
    return {
      relationId,
      runner,
      exit,
      tin: num(tin.id),
      tout: num(tout.id),
      costExpr: cost ? num(cost.id) : sql`NULL::numeric`,
      modelExpr: model ? sql`(CASE WHEN jsonb_typeof(r.values -> ${model.id}::text) = 'string' THEN nullif(r.values ->> ${model.id}::text, '') END)` : sql`NULL::text`,
    };
  }

  /** The runs a count looks at, per run: its agent, model, week, tokens, cost and whether it ended. A hidden agent's runs are not in it. */
  private baseCte(f: NonNullable<Awaited<ReturnType<AgentUsageService['runFields']>>>, runsDbId: string, window: { startsAt: Date; endsAt: Date }) {
    return sql`
      WITH base AS (
        SELECT
          (SELECT l.to_record_id FROM record_links l WHERE l.from_record_id = r.id AND l.relation_id = ${f.relationId}::uuid LIMIT 1) AS agent_id,
          ${f.modelExpr} AS model,
          to_char(date_trunc('week', r.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS week,
          ${f.tin} AS tin,
          ${f.tout} AS tout,
          ${f.costExpr} AS cost,
          (coalesce(r.values ->> ${f.exit.id}::text, '') = '') AS unfinished
        FROM records r
        WHERE r.database_id = ${runsDbId}::uuid AND r.deleted_at IS NULL
          AND coalesce(r.values ->> ${f.runner.id}::text, '') <> ''
          AND r.created_at >= ${window.startsAt.toISOString()}::timestamptz AND r.created_at < ${window.endsAt.toISOString()}::timestamptz
      )`;
  }

  private hiddenFilter(agentId: string | undefined, hidden: string[]) {
    const parts = [
      agentId ? sql`agent_id = ${agentId}::uuid` : null,
      // A run with no agent is nobody's, so it is nobody's to hide.
      hidden.length > 0 ? sql`(agent_id IS NULL OR agent_id NOT IN (${sql.join(hidden.map((h) => sql`${h}::uuid`), sql`, `)}))` : null,
    ].filter((x) => x !== null);
    return parts.length > 0 ? sql`WHERE ${sql.join(parts, sql` AND `)}` : sql``;
  }

  private rowsOf(res: unknown): Row[] {
    return ((res as { rows?: Array<Record<string, unknown>> }).rows ?? []).map((x) => ({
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

  private static readonly AGGREGATES = sql`
        count(*)::int AS runs,
        sum(tin)::float8 AS tokens_in,
        sum(tout)::float8 AS tokens_out,
        round(sum(cost), 6)::float8 AS cost,
        (count(*) FILTER (WHERE cost IS NULL))::int AS without_cost,
        (count(*) FILTER (WHERE tin IS NULL AND tout IS NULL))::int AS without_tokens,
        (count(*) FILTER (WHERE unfinished))::int AS unfinished`;

  /** The ONE grouped pass. Without the Runner-run fields nothing was ever counted, and that is true (the budget answers the same). */
  private async count(runsDbId: string, period: { startsAt: Date; endsAt: Date }, agentId: string | undefined, hidden: string[]): Promise<Row[]> {
    const f = await this.runFields(runsDbId);
    if (!f) return [];
    const res = await this.db.execute(sql`
      ${this.baseCte(f, runsDbId, period)}
      SELECT
        grouping(agent_id, model, week)::int AS g,
        agent_id::text AS agent_id,
        model,
        week,
        ${AgentUsageService.AGGREGATES}
      FROM base
      ${this.hiddenFilter(agentId, hidden)}
      GROUP BY GROUPING SETS ((), (agent_id), (model), (week), (agent_id, model))`);
    return this.rowsOf(res);
  }

  /** ticket #1522 — the trend bars: per WHOLE week (g 1) and per agent per week (g 0), over the trend window, which may start before the period. */
  private async countTrend(runsDbId: string, window: { startsAt: Date; endsAt: Date }, agentId: string | undefined, hidden: string[]): Promise<Row[]> {
    const f = await this.runFields(runsDbId);
    if (!f) return [];
    const res = await this.db.execute(sql`
      ${this.baseCte(f, runsDbId, window)}
      SELECT
        grouping(agent_id, week)::int AS g, -- 2 = one whole week, 0 = one agent in one week
        agent_id::text AS agent_id,
        NULL::text AS model,
        week,
        ${AgentUsageService.AGGREGATES}
      FROM base
      ${this.hiddenFilter(agentId, hidden)}
      GROUP BY GROUPING SETS ((week), (agent_id, week))`);
    return this.rowsOf(res);
  }
}
