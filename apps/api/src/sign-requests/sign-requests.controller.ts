import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { createSignRequestSchema, remindSignRequestSchema, signRequestListQuerySchema } from '@storyos/schemas';
import { AuthGuard } from '../auth/auth.guard';
import { NoRunCredential } from '../auth/token-scope.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { callerActor, SignRequestsService } from './sign-requests.service';

class CreateSignRequestDto extends createZodDto(createSignRequestSchema) {}
const signerDataQuery = z.object({ email: z.email() });
class SignerDataQueryDto extends createZodDto(signerDataQuery) {}
class RemindSignRequestDto extends createZodDto(remindSignRequestSchema) {}
class SignRequestListQueryDto extends createZodDto(signRequestListQuerySchema) {}

/**
 * Ticket #1439 - Sign requests, sender side. Every route needs a member (a guest is refused: `MinRole('member')`) who can reach the
 * record; changing anything needs EDIT access to it. A request the caller cannot reach is a 404 that names neither the record nor
 * its database. The three that send mail, or change who may sign, are refused to a Runner run credential: asking a person to sign
 * something is an outward act that has no staging path (ticket #1135).
 *
 * Nothing here signs, and nothing here can: the signer's side is under /public/sign and takes the signer's own link and emailed code.
 */
@ApiTags('sign-requests')
@ApiBearerAuth()
@UseGuards(AuthGuard, WorkspaceAccessGuard)
@MinRole('member')
@Controller('workspaces/:ws')
export class SignRequestsController {
  constructor(private readonly requests: SignRequestsService) {}

  @NoRunCredential()
  @Post('databases/:db/records/:rec/sign-requests')
  @ApiOperation({
    summary: 'Ask one or more people to sign this record: its description, or one of its PDF attachments',
    description:
      'Needs edit access to the record. `send: false` saves a draft that POST .../send sends later. The terms are snapshotted when it is SENT (their SHA-256 is `terms.hash`); changing the record afterwards voids the request. Signers sign in order when `in_order` is true. Errors: sign_terms_empty, sign_terms_not_pdf, sign_terms_invalid_pdf, sign_due_date_past, sign_on_signed_invalid, sign_rate_limited (429), pdf_export_not_configured / pdf_export_unavailable (503, a signed copy could not be made).',
  })
  create(@Req() req: WorkspaceRequest, @Param('db', ParseUUIDPipe) databaseId: string, @Param('rec') recordId: string, @Body() body: CreateSignRequestDto) {
    return this.requests.create(req.membership, databaseId, recordId, body, callerActor(req.user.id));
  }

  @Get('databases/:db/records/:rec/sign-requests')
  @ApiOperation({ summary: "A record's sign requests, newest first, with each signer's progress" })
  forRecord(@Req() req: WorkspaceRequest, @Param('db', ParseUUIDPipe) databaseId: string, @Param('rec') recordId: string) {
    return this.requests.listForRecord(req.membership, databaseId, recordId);
  }

  @Get('sign-requests')
  @ApiOperation({ summary: 'Sign requests across the workspace, filtered by record, status or a signer email; only those whose record you can read' })
  list(@Req() req: WorkspaceRequest, @Query() query: SignRequestListQueryDto) {
    return this.requests.list(req.membership, query);
  }

  @Get('sign-requests/signer-data')
  @MinRole('admin')
  @ApiOperation({ summary: "Admin: everything sign requests hold about one signer's email (their name, answers, signature, IP and device), for a data-subject export" })
  signerData(@Req() req: WorkspaceRequest, @Query() q: SignerDataQueryDto) {
    return this.requests.exportForEmail(req.membership.workspaceId, q.email).then((data) => ({ data }));
  }

  @Delete('sign-requests/signer-data')
  @MinRole('admin')
  @ApiOperation({ summary: "Admin: erase one signer's personal data from every sign request (open ones are revoked first). The sealed PDF is kept for the record owner." })
  eraseSignerData(@Req() req: WorkspaceRequest, @Query() q: SignerDataQueryDto) {
    return this.requests.eraseForEmail(req.membership.workspaceId, q.email);
  }

  @Get('sign-requests/:id')
  @ApiOperation({ summary: 'One sign request: signers, state, the sealed copy and its timeline' })
  get(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.requests.get(req.membership, id);
  }

  @NoRunCredential()
  @Post('sign-requests/:id/send')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a draft: snapshots the terms and emails the first signer (or all of them when not in order). Only a draft can be sent (409 sign_request_illegal_transition).' })
  send(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.requests.send(req.membership, id, callerActor(req.user.id));
  }

  @NoRunCredential()
  @Post('sign-requests/:id/remind')
  @HttpCode(200)
  @ApiOperation({ summary: 'Remind the signers who have not signed (or one of them). A locked signer gets a NEW link and a clean slate. A signer is reminded at most every 10 minutes.' })
  remind(@Req() req: WorkspaceRequest, @Param('id') id: string, @Body() body: RemindSignRequestDto) {
    return this.requests.remind(req.membership, id, body.signer_id, callerActor(req.user.id));
  }

  @Post('sign-requests/:id/revoke')
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke a draft or open request: every link answers the same 404 as any dead link from then on. A finished request cannot be revoked (409).' })
  revoke(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.requests.revoke(req.membership, id, callerActor(req.user.id));
  }

  @NoRunCredential()
  @Post('sign-requests/:id/seal')
  @HttpCode(200)
  @ApiOperation({ summary: 'Make the sealed PDF again after it failed (409 sign_request_not_sealable otherwise)' })
  seal(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.requests.retrySeal(req.membership, id, callerActor(req.user.id));
  }

  @Get('sign-requests/:id/sealed')
  @ApiOperation({ summary: 'Download the sealed PDF: the terms, every signature and the certificate with the hash' })
  async sealed(@Req() req: WorkspaceRequest, @Param('id') id: string, @Res() reply: FastifyReply) {
    const { stream, filename } = await this.requests.sealedFor(req.membership, id);
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    return reply.send(stream);
  }
}
