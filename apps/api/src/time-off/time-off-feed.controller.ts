import { Controller, Delete, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { codedException } from '../common/coded-exception';
import { AuthGuard } from '../auth/auth.guard';
import { SessionOnly } from '../auth/token-scope.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { TimeOffFeedService } from './time-off-feed.service';
import { TimeOffService } from './time-off.service';

/**
 * Ticket #1435 - managing MY calendar feed. Member and admin only (a guest gets 403 from MinRole, as on the calendar), and always MY
 * OWN: there is no `:user` in these paths, so nobody asks for another person's address. The answer carries the secret URL, so it is
 * never logged or put in an audit event.
 */
@ApiTags('time-off')
@ApiBearerAuth()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@SessionOnly() // the answer is a bearer secret: a person's own signed-in session only, never an API token, a connected AI or a Runner run credential
@Controller('workspaces/:ws/time-off/feed')
export class TimeOffFeedController {
  constructor(
    private readonly feed: TimeOffFeedService,
    private readonly timeOff: TimeOffService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'My private calendar feed: whether it is on and its secret URL (null while off). Only ever my own.' })
  async get(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.feed.status(req.membership.workspaceId, req.user.id);
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'Turn my calendar feed on (already on: unchanged) and get its URL to add to Google, Apple or Outlook by URL' })
  async enable(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.feed.enable(req.membership.workspaceId, req.user.id);
  }

  @Post('rotate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Give my calendar feed a new URL: the old one stops working at once' })
  async rotate(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    return this.feed.rotate(req.membership.workspaceId, req.user.id);
  }

  @Delete()
  @HttpCode(204)
  @ApiOperation({ summary: 'Turn my calendar feed off: its URL stops working. Turning it on again gives a new URL.' })
  async revoke(@Req() req: WorkspaceRequest) {
    await this.timeOff.assertEnabled(req.membership.workspaceId);
    await this.feed.revoke(req.membership.workspaceId, req.user.id);
  }
}

/**
 * Ticket #1435 - the feed itself, for a calendar app: deliberately NO AuthGuard, the token IS the credential (same stance as
 * `public/forms`). Every way of being wrong (malformed, forged, rotated, off, a guest, someone who left, Time off off) answers the same
 * 404 with the same body, so a caller learns nothing about which. The path segment is redacted from request logs
 * (common/request-logging.ts) and the route is per-IP throttled like every other. Read-only: GET and nothing else.
 */
@ApiTags('public')
@Controller('public/time-off-feed')
export class TimeOffPublicFeedController {
  constructor(private readonly feed: TimeOffFeedService) {}

  @Get(':token')
  @ApiOperation({ summary: 'A person\'s private Time off calendar feed (iCal). The URL is the credential; 404 for anything else.' })
  async get(@Param('token') token: string, @Res({ passthrough: true }) res: FastifyReply): Promise<string> {
    const who = await this.feed.resolve(token);
    if (!who) throw codedException(404, 'not_found', 'Not found');
    const body = await this.feed.render(who);
    // Set only on the success path: a 404 is the ordinary JSON error, not a calendar.
    void res.header('Content-Type', 'text/calendar; charset=utf-8').header('Cache-Control', 'private, max-age=300').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex, nofollow');
    return body;
  }
}
