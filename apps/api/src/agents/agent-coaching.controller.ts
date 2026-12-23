import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { agentCoachingNoteDeletedSchema, agentCoachingNoteInputSchema, agentCoachingNoteSchema, agentCoachingNotesResponseSchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential } from '../auth/token-scope.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AgentCoachingService } from './agent-coaching.service';

class AddCoachingNoteDto extends createZodDto(agentCoachingNoteInputSchema) {}
class CoachingNoteDto extends createZodDto(agentCoachingNoteSchema) {}
class CoachingNotesDto extends createZodDto(agentCoachingNotesResponseSchema) {}
class CoachingNoteDeletedDto extends createZodDto(agentCoachingNoteDeletedSchema) {}

/**
 * ticket #1516 - an agent's coaching notes. `member` at the route: any member who can read the agent lists its notes, and
 * AgentCoachingService decides who may add or delete one (an admin or the agent's manager; never an agent's own credential). The two
 * writes also carry `@NoRunCredential()`, so a Runner's per-run credential is refused before the service is reached; an agent TOKEN is
 * refused by the service, from its provenance (`source: 'agent'`).
 */
@ApiTags('agents')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/agents/:agent/coaching-notes')
export class AgentCoachingController {
  constructor(private readonly coaching: AgentCoachingService) {}

  @Get()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({
    summary:
      "An agent's coaching notes, newest first: each with its text, who wrote it (`created_by` {id, name}) and the run it came from (`run` {id, number} or null). `total`, `max_notes` (50) and `max_text_chars` (500) say the limits; `in_next_run` is how many of them the agent's next run is handed (the oldest are dropped first when the Personality block is over its size limit, and the block says so). Anyone who can see the agent can list them.",
  })
  @ApiOkResponse({ type: CoachingNotesDto })
  list(@Req() req: WorkspaceRequest, @Param('agent') agent: string) {
    return this.coaching.list(req.membership, agent);
  }

  @Post()
  @NoRunCredential()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiOperation({
    summary:
      "Coach an agent: save a note from the person who managed what it did. Body {text (1-500 characters), run_id? (the Run it came from: a run OF THIS AGENT, by id or public number)}. From the agent's NEXT run the note is part of its Personality block, newest first, framed as a preference about style and method; it can never change the agent's scope, budget or approvals (it is plain text, never read as a setting) and needs no contract signature. Only a workspace admin or the person who manages the agent may (403 otherwise), and never an agent's own credential. 422 for an empty or over-long text, an unknown key, a run_id that is not a run of this agent, or a 51st note.",
  })
  @ApiCreatedResponse({ type: CoachingNoteDto })
  add(@Req() req: WorkspaceRequest, @Param('agent') agent: string, @Body() body: AddCoachingNoteDto) {
    return this.coaching.add(req.membership, req.auth, agent, body);
  }

  @Delete(':note')
  @HttpCode(200)
  @NoRunCredential()
  @ApiParam({ name: 'agent', description: "The agent record's uuid or public number" })
  @ApiParam({ name: 'note', description: "The coaching note's id" })
  @ApiOperation({ summary: "Delete one coaching note: the agent's next run no longer has it. Same who-may-do-it rule as POST. 404 for a note that is not this agent's." })
  @ApiOkResponse({ type: CoachingNoteDeletedDto })
  remove(@Req() req: WorkspaceRequest, @Param('agent') agent: string, @Param('note') note: string) {
    return this.coaching.remove(req.membership, req.auth, agent, note);
  }
}
