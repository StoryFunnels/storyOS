import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { createGrantSchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AccessService } from './access.service';
import { RECORD_SHARE_NOTICE } from './mention-narrowing';

class CreateGrantDto extends createZodDto(createGrantSchema) {}

/** Admin-only grant management (ADR-0007) — the backend of the Share dialogs. */
@ApiTags('access')
@ApiBearerAuth()
@Controller('workspaces/:ws/grants')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('admin')
export class GrantsController {
  constructor(private readonly access: AccessService) {}

  @Get()
  @ApiOperation({
    summary: 'List access grants (optionally for one user or one team)',
    description:
      'Person grants only, exactly as before teams existed: every row has a `user_id`. Team grants (`user_id` null, `team_id` set) are listed only when asked for: `team_id=<team>` for one team, or `include_teams=true` for person and team rows together.',
  })
  list(
    @Req() req: WorkspaceRequest,
    @Query('user_id') userId?: string,
    @Query('team_id') teamId?: string,
    @Query('include_teams') includeTeams?: string,
  ) {
    return this.access.listGrants(req.membership.workspaceId, { userId, teamId, includeTeams: includeTeams === 'true' });
  }

  @Post()
  @ApiOperation({ summary: 'Grant a role on a space or database (upserts per scope)' })
  async create(@Req() req: WorkspaceRequest, @Body() body: CreateGrantDto) {
    const grant = await this.access.createGrant(req.membership.workspaceId, body, req.user.id);
    // #857: sharing one record is where a redaction first becomes possible; say so here.
    return body.record_id ? { ...grant, notice: RECORD_SHARE_NOTICE } : grant;
  }

  @Delete(':grant')
  @ApiOperation({ summary: 'Revoke a grant' })
  remove(@Req() req: WorkspaceRequest, @Param('grant') grantId: string) {
    return this.access.deleteGrant(req.membership.workspaceId, grantId);
  }
}
