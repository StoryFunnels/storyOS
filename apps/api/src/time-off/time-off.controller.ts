import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { timeOffBookingInputSchema, timeOffDecidedQuerySchema, timeOffDecisionInputSchema, timeOffExtraDayInputSchema, timeOffLeaveTypeInputSchema, timeOffQuerySchema, timeOffTermsPatchSchema, timeOffTermsQuerySchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { TimeOffService } from './time-off.service';
import { TimeOffTermsService } from './time-off-terms.service';

class TimeOffQueryDto extends createZodDto(timeOffQuerySchema) {}
class TimeOffBookingDto extends createZodDto(timeOffBookingInputSchema) {}
class TimeOffTermsPatchDto extends createZodDto(timeOffTermsPatchSchema) {}
class TimeOffTermsQueryDto extends createZodDto(timeOffTermsQuerySchema) {}
class TimeOffExtraDayDto extends createZodDto(timeOffExtraDayInputSchema) {}
class TimeOffDecidedQueryDto extends createZodDto(timeOffDecidedQuerySchema) {}
class TimeOffDecisionDto extends createZodDto(timeOffDecisionInputSchema) {}
class TimeOffLeaveTypeDto extends createZodDto(timeOffLeaveTypeInputSchema) {}

/**
 * Time off (ticket #1403) — the team calendar. Members and admins alike read everyone's bookings (with their real kind: ticket #1460; and no balance of a teammate's: ticket #1455,
 * leave-visibility.ts) and write only their own; there
 * is no manager. Days are counted here (carried_over, days_left) from each person's TERMS (ticket #1432): 24 days a year, Monday to
 * Friday, carried over, no holidays, until a workspace ADMIN sets something for that person (`/terms`, admin writes only; a member reads
 * their own). A guest gets 403 (MinRole member), a non-member 404 (the guard). Every route 404s until the workspace's admin turns Time
 * off on (Settings > General, `settings.time_off`).
 */
@ApiTags('time-off')
@ApiBearerAuth()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/time-off')
export class TimeOffController {
  constructor(
    private readonly timeOff: TimeOffService,
    private readonly terms: TimeOffTermsService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Time off calendar: the people on it and their bookings in a window of days',
    description:
      'Each person carries `holidays` (their public holidays in the window: date and name ONLY, visible to every member). The BALANCE (carried_over, days_left, `used` / `booked`: working days of the year\'s vacations before / from `today` on, `requested`) is present only for the caller\'s own entry and for everyone when the caller is an admin: a member never gets a teammate\'s (ticket #1455). Every booking carries its real kind (vacation, sick, unpaid, named leave, swap) for every viewer: what kind of leave it is is not private (ticket #1460). Terms, allowance and approver are never part of it.',
  })
  async calendar(@Req() req: WorkspaceRequest, @Query() query: TimeOffQueryDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.calendar(req.membership.workspaceId, { userId: req.user.id, role: req.membership.role }, query);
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

  // ---- Ticket #1436: approvals ------------------------------------------------------------------------------------------------

  @Get('requests')
  @ApiOperation({ summary: 'My pending and declined bookings (a declined one carries the approver’s note) and the pending requests I can decide (each with the requester’s days_left: the one place an approver reads it)' })
  async requests(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.requests(req.membership.workspaceId, { userId: req.user.id, role: req.membership.role });
  }

  @Get('requests/decided')
  @ApiOperation({
    summary: 'Decided history: the decisions made on my own requests (view=mine) or by me (view=approver; an admin: everyone\'s), newest first',
    description:
      'Each row: the request (who asked, kind, days as they stand now), `decision` approved|declined, `decided_by`, `decided_at`, the decider\'s `note`, the asker\'s `request_note`, `auto` (approved by an admin switching approvals off) and `booking_status` (its status now: null when the booking was removed, and then start/end are null). Filter by `status`, and by `from`/`to` (calendar days, UTC, on the day it was decided; default window: the 12 months before `to`, or before today). Paginated: `limit` (1-100, default 50) and `next_cursor` -> `cursor`. view=mine is any member\'s own; view=approver lists what the caller decided, so a member who decides nothing gets an empty list. Never a balance (days left): that stays in the request being decided. Kept for good: decisions do not expire.',
  })
  async decided(@Req() req: WorkspaceRequest, @Query() query: TimeOffDecidedQueryDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.decided(req.membership.workspaceId, { userId: req.user.id, role: req.membership.role }, query);
  }

  @Post('requests/:booking/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve a pending request (its approver, or an admin; never its owner). The days then count.' })
  async approve(@Req() req: WorkspaceRequest, @Param('booking', ParseUUIDPipe) id: string, @Body() body: TimeOffDecisionDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.decide(req.membership.workspaceId, { userId: req.user.id, role: req.membership.role }, id, 'approved', body.note);
  }

  @Post('requests/:booking/decline')
  @HttpCode(200)
  @ApiOperation({ summary: 'Decline a pending request with an optional note (its approver, or an admin; never its owner). It leaves the calendar; its owner reads the note.' })
  async decline(@Req() req: WorkspaceRequest, @Param('booking', ParseUUIDPipe) id: string, @Body() body: TimeOffDecisionDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.timeOff.decide(req.membership.workspaceId, { userId: req.user.id, role: req.membership.role }, id, 'declined', body.note);
  }

  // ---- Ticket #1432: terms and leave types ------------------------------------------------------------------------------------

  @Get('holiday-presets')
  @ApiOperation({ summary: 'The public-holiday presets shipped with the app (a country, the years it holds, its days)' })
  async presets(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.presets();
  }

  @Get('terms')
  @MinRole('admin')
  @ApiOperation({ summary: 'Admin: every person’s Time off terms (holiday country and days, allowance, working weekdays, carry-over)' })
  async termsList(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.list(req.membership.workspaceId);
  }

  @Get('terms/:user')
  @ApiOperation({ summary: 'One person’s Time off terms ("me" or a user id): a member reads their own, an admin anyone’s' })
  async termsGet(@Req() req: WorkspaceRequest, @Param('user') user: string, @Query() query: TimeOffTermsQueryDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.get(req.membership.workspaceId, { userId: req.user.id, role: req.membership.role }, user, query.year);
  }

  @Patch('terms/:user')
  @MinRole('admin')
  @ApiOperation({ summary: 'Admin: set a person’s Time off terms (keys present change, null puts one back to its default)' })
  async termsPatch(@Req() req: WorkspaceRequest, @Param('user') user: string, @Body() body: TimeOffTermsPatchDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.patch(req.membership.workspaceId, user === 'me' ? req.user.id : user, body);
  }

  @Delete('terms/:user')
  @MinRole('admin')
  @HttpCode(204)
  @ApiOperation({ summary: 'Admin: put a person’s Time off terms back to the defaults' })
  async termsReset(@Req() req: WorkspaceRequest, @Param('user') user: string) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    await this.terms.reset(req.membership.workspaceId, user === 'me' ? req.user.id : user);
  }

  @Get('workspace-terms')
  @ApiOperation({ summary: 'The workspace’s default Time off terms: what everyone has who has not set their own' })
  async workspaceTerms(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.getWorkspace(req.membership.workspaceId);
  }

  @Patch('workspace-terms')
  @MinRole('admin')
  @ApiOperation({ summary: 'Admin: set the workspace default terms (same body as a person’s; a person’s own value beats it)' })
  async workspaceTermsPatch(@Req() req: WorkspaceRequest, @Body() body: TimeOffTermsPatchDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.patchWorkspace(req.membership.workspaceId, body);
  }

  @Delete('workspace-terms')
  @MinRole('admin')
  @HttpCode(204)
  @ApiOperation({ summary: 'Admin: put the workspace default terms back to the built-in ones' })
  async workspaceTermsReset(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    await this.terms.resetWorkspace(req.membership.workspaceId);
  }

  @Post('extra-days/:user')
  @MinRole('admin')
  @ApiOperation({ summary: 'Admin: give (+) or take (-) one-off days for a person in a year, with a note; they join that year’s balance' })
  async extraDaysAdd(@Req() req: WorkspaceRequest, @Param('user') user: string, @Body() body: TimeOffExtraDayDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.addExtraDays(req.membership.workspaceId, req.user.id, user === 'me' ? req.user.id : user, body);
  }

  @Delete('extra-days/:user/:id')
  @MinRole('admin')
  @HttpCode(204)
  @ApiOperation({ summary: 'Admin: remove one-off extra days' })
  async extraDaysRemove(@Req() req: WorkspaceRequest, @Param('user') user: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    await this.terms.removeExtraDays(req.membership.workspaceId, user === 'me' ? req.user.id : user, id);
  }

  @Get('leave-types')
  @ApiOperation({ summary: 'The leave types: Vacation, Sick, Unpaid and Swap, plus the ones an admin named' })
  async leaveTypes(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.leaveTypes(req.membership.workspaceId);
  }

  @Post('leave-types')
  @MinRole('admin')
  @ApiOperation({ summary: 'Admin: name a new leave type (tracked and shown on the calendar, never counted against the days)' })
  async leaveTypeCreate(@Req() req: WorkspaceRequest, @Body() body: TimeOffLeaveTypeDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.createLeaveType(req.membership.workspaceId, body.name);
  }

  @Patch('leave-types/:type')
  @MinRole('admin')
  @ApiOperation({ summary: 'Admin: rename a leave type' })
  async leaveTypeRename(@Req() req: WorkspaceRequest, @Param('type', ParseUUIDPipe) id: string, @Body() body: TimeOffLeaveTypeDto) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.terms.renameLeaveType(req.membership.workspaceId, id, body.name);
  }

  @Delete('leave-types/:type')
  @MinRole('admin')
  @HttpCode(204)
  @ApiOperation({ summary: 'Admin: delete a leave type no booking uses' })
  async leaveTypeDelete(@Req() req: WorkspaceRequest, @Param('type', ParseUUIDPipe) id: string) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    await this.terms.deleteLeaveType(req.membership.workspaceId, id);
  }
}
