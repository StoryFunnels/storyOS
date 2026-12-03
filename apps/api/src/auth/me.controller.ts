import { Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { SessionOnly } from './token-scope.guard';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from './auth.guard';
import type { AuthedRequest } from './auth.guard';
import { enabledProviders } from './auth';
import { env } from '../config/env';
import { parseMailFrom } from '../mail/mail-from';
import { ResourceScopable } from '../access/resource-scope';
import { DefaultWorkspaceService } from '../users/default-workspace.service';

/** Ticket #1400 - `default_workspace_id` null clears the default. */
class SetDefaultWorkspaceDto extends createZodDto(z.object({ default_workspace_id: z.string().uuid().nullable() }).strict()) {}

@ApiTags('auth')
@Controller()
export class MeController {
  constructor(private readonly defaultWorkspace: DefaultWorkspaceService) {}

  @SessionOnly() // a person's own choice among their workspaces: a token (possibly bound to one workspace) does not make it
  @Patch('me')
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Set (or, with null, clear) the workspace that opens at the app root. 404 for a workspace you are not an active member of, whether or not it exists. Read it as `default_workspace_id` on GET /me.' })
  async setDefaultWorkspace(@Req() req: AuthedRequest, @Body() body: SetDefaultWorkspaceDto) {
    return { default_workspace_id: await this.defaultWorkspace.set(req.user.id, body.default_workspace_id) };
  }

  @ResourceScopable() // #543 — your own identity and your own boundary: a bound token may read both
  @Get('me')
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Current authenticated user' })
  async me(@Req() req: AuthedRequest) {
    const { id, email, name, image, emailVerified } = req.user;
    // MN-134: how you're authed + a scoped token's ceiling, so the MCP can trim
    // its advertised tools to what the token can actually do. A session is full.
    return {
      id,
      email,
      name,
      image: image ?? null,
      email_verified: emailVerified,
      // #1266 — who our email comes from (MAIL_FROM's display name + address only; never any SMTP
      // host/user/password). Public by nature: it is the From header every recipient sees.
      mail_sender: parseMailFrom(env().MAIL_FROM),
      // Ticket #1400 - the workspace that opens at the app root (null: none, or no longer a member). A PERSON's choice: only a session reads it,
      // a token (which may be bound to one workspace) is never told about another.
      default_workspace_id: (req.auth?.via ?? 'session') === 'session' ? await this.defaultWorkspace.get(id) : null,
      auth: {
        via: req.auth?.via ?? 'session',
        token_scope: req.auth?.tokenScope ?? null,
        // #543 — the credential's own boundary, so an agent can know it (and say so) instead of
        // inferring from what happens to be missing. null = unrestricted.
        resource_scope: req.auth?.resourceScope ?? null,
        allow_run_button: req.auth?.via === 'token' ? req.auth.allowRunButton ?? true : true,
      },
    };
  }

  @Get('auth/providers')
  @ApiOperation({ summary: 'Enabled auth providers (google appears only when configured)' })
  providers() {
    return { providers: enabledProviders() };
  }
}
