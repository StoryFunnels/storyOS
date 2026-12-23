import { Body, Controller, Delete, Get, Param, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { agentPersonalityPatchSchema, agentPersonalityResponseSchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential } from '../auth/token-scope.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AgentPersonalityService } from './agent-personality.service';

class PatchAgentPersonalityDto extends createZodDto(agentPersonalityPatchSchema) {}
class AgentPersonalityResponseDto extends createZodDto(agentPersonalityResponseSchema) {}

/**
 * ticket #1515 - an agent's personality and avatar. `member` at the route: any member who can read the agent reads its personality,
 * and AgentPersonalityService decides who may change it (an admin or the agent's manager; never an agent's own credential).
 * The two writes also carry `@NoRunCredential()`, so a Runner's per-run credential is refused before the service is reached; an
 * agent TOKEN is refused by the service, from its provenance (`source: 'agent'`).
 */
@ApiTags('agents')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/agents/:agent/personality')
export class AgentPersonalityController {
  constructor(private readonly personality: AgentPersonalityService) {}

  @Get()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({
    summary:
      "An agent's personality (three 0-100 traits, voice, Always and Never lines, good and bad examples), its avatar, and the exact block its next run will be handed. Always the whole shape with empty defaults; `revision` is 0 when never set.",
  })
  @ApiOkResponse({ type: AgentPersonalityResponseDto })
  get(@Req() req: WorkspaceRequest, @Param('agent') agent: string) {
    return this.personality.read(req.membership, agent);
  }

  @Patch()
  @NoRunCredential()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({
    summary:
      "Change an agent's personality and/or avatar. Each key you send REPLACES that part whole (traits, voice, always, never, examples); a key you leave out is kept; `avatar: null` removes it. Unknown keys and out-of-range values are 422. Only a workspace admin or the person who manages the agent may do it, and never an agent's own credential (403). The next run of the agent uses it.",
  })
  @ApiOkResponse({ type: AgentPersonalityResponseDto })
  patch(@Req() req: WorkspaceRequest, @Param('agent') agent: string, @Body() body: PatchAgentPersonalityDto) {
    return this.personality.update(req.membership, req.auth, agent, body);
  }

  @Delete()
  @NoRunCredential()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({ summary: "Remove an agent's personality and avatar (it then runs with no personality section, as before). Same who-may-do-it rule as PATCH." })
  @ApiOkResponse({ type: AgentPersonalityResponseDto })
  remove(@Req() req: WorkspaceRequest, @Param('agent') agent: string) {
    return this.personality.reset(req.membership, req.auth, agent);
  }
}
