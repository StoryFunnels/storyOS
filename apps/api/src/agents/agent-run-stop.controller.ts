import { Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential } from '../auth/token-scope.guard';
import { WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AgentRunStopService } from './agent-run-stop.service';

/**
 * ticket #1498: stop an agent run. A person's act: a Runner's per-run credential is refused (`@NoRunCredential`, ticket #1135), so a run
 * cannot stop another run or itself out from under a person; a person's connected AI (MCP) may, on the person's own rights.
 * There is no MinRole: a guest must reach the handler to get the right answer (404 for a run they cannot see, 403 for one they can).
 */
@ApiTags('agent-runs')
@ApiBearerAuth()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@Controller('workspaces/:ws/agent-runs')
export class AgentRunStopController {
  constructor(private readonly stopper: AgentRunStopService) {}

  @Post(':run/stop')
  @HttpCode(200)
  @NoRunCredential()
  @ApiParam({ name: 'run', description: "The Run record's uuid or public number (the `run_id` of a wake in GET /agent-wakes)" })
  @ApiOperation({
    summary:
      "Stop an agent run (ticket #1498). Who: anyone who can EDIT the record the run is on, the agent's manager and admins; never a guest; a run on no record is the manager's and admins' alone (403 `not_allowed_to_stop` otherwise). A run you may not see (its record or the Runs database is closed to you) is the same 404 `Run not found` as an unknown id. Before a Runner has started it the run is CANCELLED (`action: \"canceled\"`, nothing ran); while a Runner is working it is `action: \"stopping\"` and the Runner's next heartbeat gets 409 lease_lost, within about 30 s. The run ends `canceled`, and the Run record names the person (`stopped_by`) and the time (`stopped_at`); the record's Activity shows `agent_run.stopped`. 200 either way. `changed: false` (action null) = nothing was stopped because the run was already over (state done|failed|canceled) or was stopped before: safe to repeat. `already_changed` says what the run had already done, limited to what YOU may open: `total`, `by_kind`, the first `items` (one per record and kind, with `count`), `items_omitted`, and `visibility` ('limited' = something it changed is not yours to read; a yes/no, never a count).",
  })
  @ApiOkResponse({ description: 'StopRunResult: { changed, action, run_id, run_number, state, stopped_by, stopped_at, message, already_changed }' })
  stop(@Req() req: WorkspaceRequest, @Param('run') run: string) {
    return this.stopper.stop(req.membership, run, req.auth?.source ?? 'human');
  }
}
