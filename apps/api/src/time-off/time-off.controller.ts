import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { timeOffBookingInputSchema, timeOffQuerySchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { TimeOffService } from './time-off.service';

class TimeOffQueryDto extends createZodDto(timeOffQuerySchema) {}
class TimeOffBookingDto extends createZodDto(timeOffBookingInputSchema) {}

/**
 * Time off (ticket #1403) — the team calendar. Members and admins alike read everyone's bookings and write only their own; there
 * is no manager and no allowance to set: 24 days a year for everyone, carried over, counted here (carried_over, days_left). A
 * guest gets 403 (MinRole member), a non-member 404 (the guard). Every route 404s until the workspace's admin turns Time off on
 * (Settings > General, `settings.time_off`).
 */
@ApiTags('time-off')
@ApiBearerAuth()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/time-off')
export class TimeOffController {
  constructor(private readonly timeOff: TimeOffService) {}

  @Get()
  @ApiOperation({ summary: 'Time off calendar: the people on it and their bookings in a window of days' })
  async calendar(@Req() req: WorkspaceRequest, @Query() query: TimeOffQueryDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.calendar(req.membership.workspaceId, req.user.id, query);
  }

  @Post('bookings')
  @ApiOperation({ summary: 'Mark my own time off: a vacation (a range of days) or a swap (days off, each worked back on another day)' })
  async create(@Req() req: WorkspaceRequest, @Body() body: TimeOffBookingDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.create(req.membership.workspaceId, req.user.id, body);
  }

  @Put('bookings/:booking')
  @ApiOperation({ summary: 'Change the days of one of my own bookings' })
  async replace(@Req() req: WorkspaceRequest, @Param('booking', ParseUUIDPipe) id: string, @Body() body: TimeOffBookingDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.replace(req.membership.workspaceId, req.user.id, id, body);
  }

  @Delete('bookings/:booking')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove one of my own bookings' })
  async remove(@Req() req: WorkspaceRequest, @Param('booking', ParseUUIDPipe) id: string) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    await this.timeOff.remove(req.membership.workspaceId, req.user.id, id);
  }
}
