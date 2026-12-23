import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { agentContractResponseSchema, agentContractVersionSchema, agentContractVersionsResponseSchema, signAgentContractSchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential, SessionOnly } from '../auth/token-scope.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AgentContractService } from './agent-contract.service';

class SignAgentContractDto extends createZodDto(signAgentContractSchema) {}
class AgentContractResponseDto extends createZodDto(agentContractResponseSchema) {}
class AgentContractVersionsResponseDto extends createZodDto(agentContractVersionsResponseSchema) {}
class AgentContractVersionDto extends createZodDto(agentContractVersionSchema) {}

/**
 * ticket #1517 - an agent's contract: a signed snapshot of its role, where it works, its budget, what it asks first and its personality.
 * `member` at the route: anyone who can read the agent reads its contract (and sees whether THEY could sign it: `can_sign`).
 * Signing is `@SessionOnly()` (no API token, AI connection or MCP session can sign) and `@NoRunCredential()`; AgentContractService
 * repeats both checks from the credential's provenance and then asks for the manager or an admin.
 */
@ApiTags('agents')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/agents/:agent/contract')
export class AgentContractController {
  constructor(private readonly contracts: AgentContractService) {}

  @Get()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({
    summary:
      "An agent's contract: `state` (`unsigned`: nobody signed one, the agent runs on its live settings as ever; `signed`; `draft`: a change needs a signature and runs keep using the last signed version for it), the last signed version, the agent's settings now (`live`), what runs use right now (`in_force`), every difference with whether it `tightens` (in force at once), `widens` or `changes` (held until a person signs), and the `review_hash` to send when signing.",
  })
  @ApiOkResponse({ type: AgentContractResponseDto })
  get(@Req() req: WorkspaceRequest, @Param('agent') agent: string) {
    return this.contracts.read(req.membership, req.auth, agent);
  }

  @Get('versions')
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({ summary: "Every signed version of an agent's contract, newest first, with who signed it and when (no snapshots: read one version for that)." })
  @ApiOkResponse({ type: AgentContractVersionsResponseDto })
  versions(@Req() req: WorkspaceRequest, @Param('agent') agent: string) {
    return this.contracts.versions(req.membership, agent);
  }

  @Get('versions/:version')
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiParam({ name: 'version', description: 'The version number (1 is the first signature)' })
  @ApiOperation({ summary: 'One signed version: its full snapshot, who signed it and when, and which settings it changed from the version before.' })
  @ApiOkResponse({ type: AgentContractVersionDto })
  version(@Req() req: WorkspaceRequest, @Param('agent') agent: string, @Param('version', ParseIntPipe) version: number) {
    return this.contracts.version(req.membership, agent, version);
  }

  @Post('sign')
  @HttpCode(200)
  @SessionOnly()
  @NoRunCredential()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({
    summary:
      "Sign the agent's settings as they are now, as the next version. Only the agent's manager or a workspace admin, in a signed-in session: an API token, an AI connection, an MCP session, an agent and a Runner's run credential are all refused (403). Send the `review_hash` of the contract you read; if anything changed since, 409 `draft_changed` and nothing is signed. 409 `nothing_to_sign` when the settings already match the signed version.",
  })
  @ApiOkResponse({ type: AgentContractResponseDto })
  sign(@Req() req: WorkspaceRequest, @Param('agent') agent: string, @Body() body: SignAgentContractDto) {
    return this.contracts.sign(req.membership, req.auth, agent, body);
  }
}
