import { Controller, Get, NotFoundException, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { AuthGuard } from '../auth/auth.guard';
import { WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AgentUsageService } from './agent-usage.service';
import { USAGE_PERIODS } from './agent-usage';

const usageQuerySchema = z.object({
  period: z.enum(USAGE_PERIODS).default('this_month'),
  /** Only this agent's runs (its record id). Absent = every agent you can see. */
  agent: z.string().max(64).optional(),
});
class AgentUsageQueryDto extends createZodDto(usageQuerySchema) {}

/** ticket #1486: what agents used, and what it was worth. See `agent-usage.service.ts` for the rules the numbers obey. */
@ApiTags('agent-runs')
@ApiBearerAuth()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@Controller('workspaces/:ws/agent-runs')
export class AgentUsageController {
  constructor(private readonly usage: AgentUsageService) {}

  @Get('usage')
  @ApiOperation({
    summary:
      "What agents used, for a period, in ONE read (ticket #1486): `totals`, `by_agent`, `by_model` and `by_week`, each bucket {runs, tokens_in, tokens_out, estimated_cost_usd, runs_without_cost, runs_without_tokens, runs_unfinished}. ?period= this_month (default), last_month, or last_12_weeks (twelve ISO weeks ending with the current part-week). Months are UTC calendar months; weeks start on MONDAY, UTC; `period.to` is exclusive. A run counts in the period its Run record was created in, and only a run a Runner started is counted: the same rule as GET /agents/{agent}/budget. ?agent= narrows it to one agent. `estimated_cost_usd` is an ESTIMATE at API prices from what each tool reported, NOT a bill: on a subscription nobody is charged it, and StoryOS does not charge for it. A run whose tool reported no cost has none (never 0): `runs_without_cost` counts them (and the runs still in progress), and while it is above 0 the cost is \"at least\". `estimated_cost_usd` and the token sums are null, never 0, in a bucket where no run reported them. `by_model` groups by the model exactly as the tool named it, version included (model null = a run that did not say), and `by_week` lists every week of the period, empty weeks too. By agent and by model the rows come most estimated cost first. Ticket #1522 adds, without changing anything above: each `by_agent` row carries its own `by_model` (that agent's models for the period; \"used by\" of a model is the agents that have it), and `trend_weeks`: EIGHT whole ISO weeks ending with the last week the period reached (the current part-week for a running period; for last_month the week its last day falls in, never counting runs after the period), so this_month shows eight weeks even where they start in the month before. Each is {week_start, the bucket, by_agent: [{agent, the bucket}]} for the agents that ran that week; empty weeks are listed (runs 0, the rest null). `totals` and every other number stay the period's own; only trend_weeks reaches back before the period. `visibility` is `full`, or `limited` when some agent is not yours to read: then NO number in the answer counts that agent's runs (no total, week, model or bar), so none of them can be subtracted back to it. You see only what you may read: you need access to both the Agents and the Runs databases, else 404 (the answer a nonexistent agent gets); an unknown ?agent= is 404 as well.",
  })
  async get(@Req() req: WorkspaceRequest, @Query() q: AgentUsageQueryDto) {
    const uuid = /^[0-9a-f-]{36}$/i;
    if (q.agent !== undefined && !uuid.test(q.agent)) throw new NotFoundException('Agent not found');
    const out = await this.usage.usage(req.membership, { period: q.period, agentId: q.agent });
    if (!out) throw new NotFoundException('Agent runs not found');
    return out;
  }
}
