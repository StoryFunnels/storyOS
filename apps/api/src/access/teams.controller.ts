import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import {
  addTeamMemberSchema,
  createTeamSchema,
  saveTeamAccessSchema,
  savePersonAccessSchema,
  setTeamMembersSchema,
  teamGrantInputSchema,
  updateTeamSchema,
} from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { TeamsService } from './teams.service';

class CreateTeamDto extends createZodDto(createTeamSchema) {}
class UpdateTeamDto extends createZodDto(updateTeamSchema) {}
class SetMembersDto extends createZodDto(setTeamMembersSchema) {}
class AddMemberDto extends createZodDto(addTeamMemberSchema) {}
class TeamGrantDto extends createZodDto(teamGrantInputSchema) {}
class SaveTeamAccessDto extends createZodDto(saveTeamAccessSchema) {}
class SavePersonAccessDto extends createZodDto(savePersonAccessSchema) {}

/**
 * Ticket #1425 / ADR-0019 — teams and the admin's views of access. ADMIN ONLY, every route: who is in which team and who holds what is
 * the access model itself. The routes only EDIT grants and EXPLAIN them; what a person may actually do is still decided in
 * `AccessService`, for every caller, by the one resolver.
 */
@ApiTags('access')
@ApiBearerAuth()
@Controller('workspaces/:ws')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('admin')
export class TeamsController {
  constructor(private readonly teams: TeamsService) {}

  @Get('teams')
  @ApiOperation({ summary: 'List teams (admin)' })
  list(@Req() req: WorkspaceRequest) {
    return this.teams.list(req.membership.workspaceId);
  }

  @Post('teams')
  @ApiOperation({ summary: 'Create a team (admin)' })
  create(@Req() req: WorkspaceRequest, @Body() body: CreateTeamDto) {
    return this.teams.create(req.membership.workspaceId, body);
  }

  @Get('teams/:team')
  @ApiOperation({ summary: 'One team with its members and what it is shared (admin)' })
  get(@Req() req: WorkspaceRequest, @Param('team') teamId: string) {
    return this.teams.get(req.membership.workspaceId, teamId);
  }

  @Patch('teams/:team')
  @ApiOperation({ summary: 'Rename a team (admin)' })
  rename(@Req() req: WorkspaceRequest, @Param('team') teamId: string, @Body() body: UpdateTeamDto) {
    return this.teams.rename(req.membership.workspaceId, teamId, body.name);
  }

  @Delete('teams/:team')
  @ApiOperation({ summary: 'Delete a team and every grant it held (admin)' })
  remove(@Req() req: WorkspaceRequest, @Param('team') teamId: string) {
    return this.teams.remove(req.membership.workspaceId, teamId);
  }

  @Put('teams/:team/members')
  @ApiOperation({ summary: "Replace a team's members with exactly this list (admin)" })
  setMembers(@Req() req: WorkspaceRequest, @Param('team') teamId: string, @Body() body: SetMembersDto) {
    return this.teams.setMembers(req.membership.workspaceId, teamId, body.user_ids);
  }

  @Post('teams/:team/members')
  @ApiOperation({ summary: 'Add one person to a team (admin)' })
  addMember(@Req() req: WorkspaceRequest, @Param('team') teamId: string, @Body() body: AddMemberDto) {
    return this.teams.addMember(req.membership.workspaceId, teamId, body.user_id);
  }

  @Delete('teams/:team/members/:user')
  @ApiOperation({ summary: 'Remove one person from a team (admin)' })
  removeMember(@Req() req: WorkspaceRequest, @Param('team') teamId: string, @Param('user') userId: string) {
    return this.teams.removeMember(req.membership.workspaceId, teamId, userId);
  }

  @Post('teams/:team/grants')
  @ApiOperation({ summary: 'Share a space or database with a team at a level (upserts per scope) (admin)' })
  share(@Req() req: WorkspaceRequest, @Param('team') teamId: string, @Body() body: TeamGrantDto) {
    return this.teams.shareWithTeam(req.membership.workspaceId, teamId, body, req.user.id);
  }

  @Delete('teams/:team/grants/:grant')
  @ApiOperation({ summary: 'Stop sharing a space or database with a team (admin)' })
  unshare(@Req() req: WorkspaceRequest, @Param('team') teamId: string, @Param('grant') grantId: string) {
    return this.teams.unshareFromTeam(req.membership.workspaceId, teamId, grantId);
  }

  @Put('teams/:team/access')
  @ApiOperation({ summary: "Bulk save a team's access list: it ends up holding exactly these grants (admin)" })
  saveTeamAccess(@Req() req: WorkspaceRequest, @Param('team') teamId: string, @Body() body: SaveTeamAccessDto) {
    return this.teams.saveTeamAccess(req.membership.workspaceId, teamId, body.grants, req.user.id);
  }

  @Get('access/matrix')
  @ApiOperation({
    summary: 'The access matrix: spaces x teams, plus the people holding personal grants (admin)',
    description:
      'Every live, non-personal space (open ones too: `restricted: false` is the "Everyone" row) with the level each team holds on it and on its databases (`role: null` = the team has no grant). `exceptions` lists EVERY personal space/database grant, not only the ones that override teams: read `overrides_teams` (a lowering or "No access" exception) and `role` (`none` = No access). Admins are not filtered out, but an admin has no use for a grant, so they normally have none. Record grants are not part of the matrix.',
  })
  matrix(@Req() req: WorkspaceRequest) {
    return this.teams.matrix(req.membership.workspaceId);
  }

  @Get('access/people/:user')
  @ApiOperation({ summary: "A person's effective access on every space and database, and where each level comes from (admin)" })
  effective(@Req() req: WorkspaceRequest, @Param('user') userId: string) {
    return this.teams.effectiveAccess(req.membership.workspaceId, userId);
  }

  @Put('access/people/:user')
  @HttpCode(200)
  @ApiOperation({ summary: "Bulk save a person's page: their teams and their personal grants, then return their effective access (admin)" })
  savePerson(@Req() req: WorkspaceRequest, @Param('user') userId: string, @Body() body: SavePersonAccessDto) {
    return this.teams.savePersonAccess(req.membership.workspaceId, userId, body, req.user.id);
  }
}
