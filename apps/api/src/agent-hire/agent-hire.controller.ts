import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { agentCandidatesQuerySchema, agentCandidatesResponseSchema, hireAgentRequestSchema, hireAgentResponseSchema, prepareHireResponseSchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential } from '../auth/token-scope.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AgentHireService } from './agent-hire.service';

class CandidatesQueryDto extends createZodDto(agentCandidatesQuerySchema) {}
class CandidatesResponseDto extends createZodDto(agentCandidatesResponseSchema) {}
class HireAgentDto extends createZodDto(hireAgentRequestSchema) {}
class PrepareHireResponseDto extends createZodDto(prepareHireResponseSchema) {}
class HireAgentResponseDto extends createZodDto(hireAgentResponseSchema) {}

/**
 * ticket #1526 - hire an agent. `member` at the route (a guest cannot hire); who may hire is then decided as it is today: write access to
 * the Agents database (the service asserts it), an admin to set agents up or to install a pack. The three routes carry `@NoRunCredential()`
 * and the service refuses any agent credential too (a token minted for an agent), from its provenance.
 */
@ApiTags('agents')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/agents/candidates')
export class AgentHireController {
  constructor(private readonly hiring: AgentHireService) {}

  @Get()
  @NoRunCredential()
  @ApiOperation({
    summary:
      'The agents you can hire: every agent in a shipped pack plus the agent templates. Each says what it does, what it will not do, what it asks you first, its raven and personality, whether this workspace is READY for it (needs) and, for a pack that is not installed, exactly what hiring adds. `ai.ready` is false when none of your own Runners is connected. Reads only.',
  })
  @ApiOkResponse({ type: CandidatesResponseDto })
  list(@Req() req: WorkspaceRequest, @Query() query: CandidatesQueryDto) {
    const narrow = (query.databases ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return this.hiring.list(req.membership, narrow);
  }

  @Post(':key/prepare')
  @HttpCode(200)
  @NoRunCredential()
  @ApiParam({ name: 'key', description: 'The candidate key from the list (e.g. "bramble", "fern", "dev-tracker.triage")' })
  @ApiOperation({
    summary:
      'A dry run of hiring one candidate: what would be created, which databases, what is blocking (`blocking`), what is worth knowing (`warnings`, e.g. no Runner connected), and for a pack that is not installed what it adds. Creates and installs NOTHING. `databases` are the ones YOU choose; a database you cannot write to, a system database, an unknown one and another workspace\'s are refused.',
  })
  @ApiOkResponse({ type: PrepareHireResponseDto })
  prepare(@Req() req: WorkspaceRequest, @Param('key') key: string, @Body() body: HireAgentDto) {
    return this.hiring.prepare(req.membership, req.auth, key, body);
  }

  @Post(':key/hire')
  @NoRunCredential()
  @ApiParam({ name: 'key', description: 'The candidate key from the list' })
  @ApiOperation({
    summary:
      'Hire a candidate: creates a NEW agent (hiring twice gives two agents) on the databases you chose and ONLY those, on your own AI, with every record write held for approval, with its personality and raven. A pack that is not installed is installed only when you send `confirm_pack_install: true` (admin; 409 without it, 403 for a member). 404 candidate or database not found, 422 nothing chosen or the databases do not fit, 403 an agent credential or not enough access.',
  })
  @ApiCreatedResponse({ type: HireAgentResponseDto })
  hire(@Req() req: WorkspaceRequest, @Param('key') key: string, @Body() body: HireAgentDto) {
    return this.hiring.hire(req.membership, req.auth, key, body);
  }
}
