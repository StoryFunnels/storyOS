import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createZodDto } from 'nestjs-zod';
import { signDeclineSchema, signSubmitSchema, signVerifyCodeSchema } from '@storyos/schemas';
import { env } from '../config/env';
import { signerOrigin } from './signer-origin';
import { SignSignerService } from './sign-signer.service';
import type { SignCaller } from './sign-signer.service';

class VerifyDto extends createZodDto(signVerifyCodeSchema) {}
class SignSubmitDto extends createZodDto(signSubmitSchema) {}
class DeclineDto extends createZodDto(signDeclineSchema) {}

/** Ticket #1467: the signer's own address and device when the web server vouches for them (see signer-origin.ts), else the connection's. */
const caller = (req: FastifyRequest): SignCaller => signerOrigin(req, env().WEB_FORWARD_SECRET);

/**
 * Ticket #1439 - the signer's side: NO AuthGuard, no account. The `:token` (the personal link) is the only credential and by itself
 * signs nothing; reading the terms, signing and declining also need `x-sign-session`, which only a right emailed code buys.
 *
 * Every dead link (unknown, tampered, rotated, revoked, expired, voided, declined) answers the portal's own 404. Wrong guesses are
 * counted per link in the database (five lock it) and per IP by the throttle; these routes are not for machines, and no MCP tool
 * wraps them: a tool that could verify a code or sign would be signing on someone's behalf.
 */
@ApiTags('public')
@Controller('public/sign')
export class PublicSignController {
  constructor(private readonly signer: SignSignerService) {}

  @Get(':token')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'The signer page: who is asking, what it is called, and which step the signer is on (code, sign or done). Never the terms.' })
  page(@Param('token') token: string, @Headers('x-sign-session') session: string | undefined, @Req() req: FastifyRequest) {
    return this.signer.page(token, session, caller(req));
  }

  @Post(':token/code')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Email the six-digit code to the signer (10 minutes, one per 30 seconds, five an hour)' })
  code(@Param('token') token: string, @Req() req: FastifyRequest) {
    return this.signer.requestCode(token, caller(req));
  }

  @Post(':token/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Confirm the code. Right: a 30 minute session (send it as x-sign-session). Wrong: 422 sign_code_invalid with attempts_left; the fifth wrong code locks the link (423 sign_link_locked).' })
  verify(@Param('token') token: string, @Body() body: VerifyDto, @Req() req: FastifyRequest) {
    return this.signer.verifyCode(token, body.code, caller(req));
  }

  @Get(':token/document')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'The terms exactly as they were sent (needs the session)' })
  document(@Param('token') token: string, @Headers('x-sign-session') session: string | undefined) {
    return this.signer.document(token, session);
  }

  @Get(':token/document/file')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'The attached PDF to be signed (needs the session)' })
  async documentFile(@Param('token') token: string, @Headers('x-sign-session') session: string | undefined, @Res() reply: FastifyReply) {
    const { stream, filename } = await this.signer.documentFile(token, session);
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `inline; filename="${encodeURIComponent(filename)}"`);
    return reply.send(stream);
  }

  @Post(':token/sign')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Sign (needs the session): the signature (typed or drawn PNG), the date, the agree box and any extra fields the sender asked for' })
  sign(@Param('token') token: string, @Headers('x-sign-session') session: string | undefined, @Body() body: SignSubmitDto, @Req() req: FastifyRequest) {
    return this.signer.sign(token, session, body, caller(req));
  }

  @Post(':token/decline')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Decline to sign, with an optional note (needs the session). Every other link of the request dies.' })
  decline(@Param('token') token: string, @Headers('x-sign-session') session: string | undefined, @Body() body: DeclineDto, @Req() req: FastifyRequest) {
    return this.signer.decline(token, session, body, caller(req));
  }

  @Get(':token/sealed')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'The signed copy (PDF) once everyone has signed (needs the session)' })
  async sealed(@Param('token') token: string, @Headers('x-sign-session') session: string | undefined, @Res() reply: FastifyReply) {
    const { stream, filename } = await this.signer.sealed(token, session);
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    return reply.send(stream);
  }
}
