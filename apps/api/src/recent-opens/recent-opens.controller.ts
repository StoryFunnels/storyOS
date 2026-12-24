import { Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AuthGuard } from '../auth/auth.guard';
import { SessionOnly } from '../auth/token-scope.guard';
import { WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { RECENT_OPEN_KINDS, RECENT_OPENS_KEEP, RecentOpensService } from './recent-opens.service';

class OpenedDto extends createZodDto(z.object({ kind: z.enum(RECENT_OPEN_KINDS), id: z.uuid() })) {}

/**
 * Ticket #1550 - Home's "recently used": the places the signed-in person OPENED. Private to them (see RecentOpensService), so BOTH routes
 * are `@SessionOnly()`: a personal access token, a connected AI, an MCP session and a Runner run credential are refused before anything
 * runs. It is a person's own browsing memory, not a surface an agent has any use for; there is deliberately no MCP tool for it.
 */
@ApiTags('recent')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@SessionOnly()
@Controller('workspaces/:ws/recent/opened')
export class RecentOpensController {
  constructor(private readonly recentOpens: RecentOpensService) {}

  @Get()
  @ApiOperation({
    summary:
      'The places I opened last (databases, views, documents, records), newest first, one entry per place, each resolved against what I can read now. Only mine: nobody else can read this list, admins included (ticket #1550)',
  })
  @ApiQuery({ name: 'limit', required: false, description: `How many to return (default 10, at most ${RECENT_OPENS_KEEP}).` })
  list(@Req() req: WorkspaceRequest, @Query('limit') limit?: string) {
    const n = Math.min(RECENT_OPENS_KEEP, Math.max(1, limit && Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 10));
    return this.recentOpens.list(req.membership, n);
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary:
      'I opened this place: put it first in my recently opened list. Opening the newest place again within a few minutes writes nothing (`recorded: false`). 404 for a place I cannot read (ticket #1550)',
  })
  opened(@Req() req: WorkspaceRequest, @Body() body: OpenedDto) {
    return this.recentOpens.record(req.membership, body.kind, body.id);
  }
}
