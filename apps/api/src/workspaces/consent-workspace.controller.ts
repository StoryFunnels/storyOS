import { Body, Controller, ForbiddenException, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthedRequest } from '../auth/auth.guard';
import { OauthConsentService } from '../auth/oauth-consent.service';
import { WorkspacesService } from './workspaces.service';

const bodySchema = z.object({
  consent_code: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(100),
});
class ConsentWorkspaceDto extends createZodDto(bodySchema) {}

/**
 * Ticket #1407 — the Allow page's "name your workspace" step for a person with zero workspaces (a brand-new sign-up that started from
 * a connector). Session only, like the consent decision itself, and bound to a LIVE consent request of THIS person, so it cannot be
 * used as a general-purpose create. It is the same WorkspacesService.create as the web onboarding screen (same plan limit, same 402).
 *
 * It does not touch the grant. Pressing Allow with no `workspace_id` records "all of your workspaces", which the auth guard resolves
 * per request, so a workspace made here before Allow is reachable by the connection without being named anywhere. An unverified
 * address is NOT refused: email verification does not gate sign-in, and refusing here would strand a new sign-up (ticket #1402).
 */
@ApiTags('auth')
@ApiBearerAuth()
@Controller('oauth/consent/workspace')
@UseGuards(AuthGuard)
export class ConsentWorkspaceController {
  constructor(
    private readonly consent: OauthConsentService,
    private readonly workspaces: WorkspacesService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Name and create your first workspace from the Allow page (a live consent request is required); returns {id, name}' })
  async create(@Req() req: AuthedRequest, @Body() body: ConsentWorkspaceDto) {
    if (req.auth.via !== 'session') throw new ForbiddenException('Sign in as a person to create a workspace here: a token cannot do this');
    await this.consent.pending(req.user.id, body.consent_code);
    const ws = await this.workspaces.create(req.user.id, { name: body.name });
    return { id: ws.id, name: ws.name };
  }
}
