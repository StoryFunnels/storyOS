import { Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { RecordsService } from '../records/records.service';
import { NotificationsService } from './notifications.service';
import type { NotificationType } from './notifications.service';

@ApiTags('notifications')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@Controller('workspaces/:ws/notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly records: RecordsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'My notifications, newest first (filter by type; archived view)' })
  async list(
    @Req() req: WorkspaceRequest,
    @Query('unread_only') unreadOnly?: string,
    @Query('cursor') cursor?: string,
    @Query('type') type?: string,
    @Query('archived') archived?: string,
  ) {
    const allowed = new Set([
      'assigned',
      'mentioned',
      'commented',
      'state_changed',
      // #210: filterable like any other type, though it is never opt-out-able.
      'approval_requested',
      // MN-255: the automation-action approval gate — distinct from
      // approval_requested (#210's agent-run gate), also never opt-out-able.
      'action_approval_requested',
      // #263: bare billing/system reminders, also never opt-out-able.
      'trial_reminder_23',
      'trial_reminder_29',
      // MN-252: a connection's refresh failure, also bare and never opt-out-able.
      'connection_error',
      // MN-262: a source's own monthly run cap was reached, also never opt-out-able.
      'source_run_cap_reached',
      // Ticket #1436: Time off approvals, bare and never opt-out-able.
      'time_off_requested',
      'time_off_decided',
      'time_off_reminder',
      'time_off_whos_out',
    ]);
    const page = await this.notifications.list(req.membership, req.user.id, unreadOnly === 'true', cursor, {
      type: type && allowed.has(type) ? (type as NotificationType) : undefined,
      archived: archived === 'true',
    });
    // #884 — every notification type names its record by title, and a computed title can carry lookup/rollup values a
    // guest may not read (found on `assigned`). One narrowing here covers every type, not one per emitter.
    return this.records.narrowTitlesDeep(req.membership, page);
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Unread badge count' })
  async unreadCount(@Req() req: WorkspaceRequest) {
    return { count: await this.notifications.unreadCount(req.membership, req.user.id) };
  }

  @Post(':id/read')
  @ApiOperation({ summary: 'Mark one notification read' })
  markRead(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.notifications.markRead(req.user.id, id);
  }

  @Post('read-all')
  @ApiOperation({ summary: 'Mark everything read' })
  markAllRead(@Req() req: WorkspaceRequest) {
    return this.notifications.markAllRead(req.membership.workspaceId, req.user.id);
  }

  @Post(':id/archive')
  @ApiOperation({ summary: 'Archive one notification (MN-073)' })
  archive(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.notifications.setArchived(req.user.id, id, true);
  }

  @Post(':id/unarchive')
  @ApiOperation({ summary: 'Restore an archived notification to the inbox' })
  unarchive(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.notifications.setArchived(req.user.id, id, false);
  }
}
