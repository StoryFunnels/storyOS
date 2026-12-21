import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { sourceRecurrenceSchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { STRIPE_ROLES } from '../sources/providers/stripe';
import { StripeSetupService } from './stripe-setup.service';

class StripeSetupDto extends createZodDto(
  z.object({
    space_id: z.uuid(),
    connection_id: z.uuid(),
    objects: z.array(z.enum(STRIPE_ROLES as [string, ...string[]])).min(1).max(7).optional(),
    name_prefix: z.string().trim().min(1).max(60).optional(),
    recurrence: sourceRecurrenceSchema.optional(),
    match_customers: z.object({ database_id: z.uuid(), email_field_id: z.uuid() }).optional(),
    display_currency: z.string().trim().length(3).optional(),
  }),
) {}

/**
 * Ticket #1470 — Stripe guided setup: databases, relations and sources in one call. `member`, like the Shopify catalogue setup:
 * creating databases is an ordinary contributor action; the credential itself is connected separately on the Connections page.
 */
@ApiTags('integrations')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws/integrations/stripe')
export class StripeIntegrationsController {
  constructor(private readonly setup: StripeSetupService) {}

  @Post('setup')
  @ApiOperation({
    summary: 'Set up Stripe — databases, relations and scheduled sources in one call (read-only, never writes to Stripe)',
  })
  setupStripe(@Req() req: WorkspaceRequest, @Body() body: StripeSetupDto) {
    return this.setup.provision(req.membership, req.user.id, body as never);
  }
}
