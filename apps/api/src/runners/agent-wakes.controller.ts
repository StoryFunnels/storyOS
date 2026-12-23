import { Controller, Get, NotFoundException, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { AuthGuard } from '../auth/auth.guard';
import { WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AgentWakesService } from './agent-wakes.service';
import { AgentCatchUpService } from './agent-catch-up.service';
import { RunStepsService } from './run-steps.service';
import { stepsQuerySchema } from './run-steps';

const listQuerySchema = z.object({
  agent: z.string().max(64).optional(),
  record: z.string().max(64).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
class WakeListQueryDto extends createZodDto(listQuerySchema) {}
class RunStepsQueryDto extends createZodDto(stepsQuerySchema) {}

/**
 * ADR-0021 §11 (g, h): the queue, read. Any `read` caller, and every row is filtered by what THAT caller may read: a wake whose
 * record or whose Agents database the caller cannot read is omitted AND not counted, so a count never reveals what a 404 would hide.
 * Reads only: nothing here claims, creates or cancels a wake. Wakes are made by what happens in the workspace, and claimed by a
 * Runner on its own routes.
 */
@ApiTags('agent-wakes')
@ApiBearerAuth()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@Controller('workspaces/:ws/agent-wakes')
export class AgentWakesController {
  constructor(
    private readonly wakes: AgentWakesService,
    private readonly catchUp: AgentCatchUpService,
    private readonly runSteps: RunStepsService,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      'The wake queue, newest first: which agent was woken about which record, why, and ONE derived run_state per row (needs_approval, running, done, failed, canceled, waiting_for_runner, runner_offline, waiting_for_limit, waiting_for_hours, waiting_for_reserve, waiting_for_budget (the agent used its monthly budget; `until` is the UTC month reset, `budget_metric` says tokens or runs), waiting_for_login (the login of the tool on the computer of the Runner needs renewing, ticket #1520: `fix_command` is what to type there, no `until`, the run starts by itself once it is signed in), waiting_for_turn). Filter by ?agent= and ?record=. Each row also carries `can_stop` (true while the run is open and YOU may stop it, ticket #1498, see POST /agent-runs/{run}/stop) and `stopped_by` {id, name} / `stopped_at` (who stopped the run and when, both null for a run nobody stopped; a person who has left reads (deactivated) as the name). Wakes you cannot read are omitted AND not counted; `visibility` says so: \'full\' = this is everything the queue holds, \'limited\' = some wake (or the whole Agents database) is not yours to read, so an empty list does NOT mean nothing has woken the agent (ticket #1228; a yes/no, never a count). Each row names its agent as `agent` {id, name, avatar}: `avatar` is null or {kind: builtin, key} / {kind: upload, file_id, url}, the same shape as GET /agents/{agent}/personality (ticket #1525).',
  })
  list(@Req() req: WorkspaceRequest, @Query() q: WakeListQueryDto) {
    return this.wakes.list(req.membership, q);
  }

  @Get('summary')
  @ApiOperation({
    summary:
      'Waiting counts: per Your-own-AI agent, its Runner, whether it can run, and how many wakes wait for it; plus the total and how many agents cannot run. Wakes you cannot read are not counted: top-level `visibility` and each agent\'s `waiting_visibility` are \'limited\' when some wake was left out for you (then `waiting` is a floor, not a measurement, ticket #1228) and \'full\' otherwise. Each agent that has a monthly budget also carries `budget` (the month so far, tokens and runs, against its limits; null when none is set or you cannot read the Runs it is counted from; see GET /agents/{agent}/budget). Each agent also carries catch_up: how many records are already in its trigger state(s) with no wake ever made (the agent\'s owner or an admin; null for anyone else), the number behind POST /agents/{agent}/catch-up. Each agent also carries `avatar` (null or {kind, key} / {kind, file_id, url}; ticket #1525).',
  })
  async summary(@Req() req: WorkspaceRequest) {
    const out = await this.wakes.summary(req.membership);
    // ticket #1152: `catch_up` = records already waiting in the agent's trigger state(s) that no wake was ever made for. A number
    // (0 included) for the agent's owner or an admin; null for everyone else and for an agent that cannot take wakes.
    const agents = [];
    for (const a of out.agents) agents.push({ ...a, catch_up: await this.catchUp.countForSummary(req.membership, a.agent_id) });
    return { ...out, agents };
  }

  @Get(':id/steps')
  @ApiOperation({
    summary:
      'What the agent did during one run, step by step, in order (ticket #1497). `:id` is the wake id OR its Run id. Each step is a `verb` in the agent tool list\'s own words ("Read a record", "Comment") and a `target` ({kind, id, name, label, readable}). A target this viewer cannot open comes back with `id` and `name` null, `readable: false` and a `label` like "a document you can\'t open": the step is still shown, what it touched is not. Poll with `after_seq` = the last `next_after_seq` while `run.run_state.state` is still running (there is no push channel). The run is behind the same door as the wake queue: one you cannot see is a 404, the same as one that does not exist. `capped: true` means the run hit its step cap and later steps were dropped. Steps are kept 30 days.',
  })
  async steps(@Req() req: WorkspaceRequest, @Param('id') id: string, @Query() q: RunStepsQueryDto) {
    const out = await this.runSteps.read(req.membership, id, q);
    if (!out) throw new NotFoundException('Run not found');
    return out;
  }
}
