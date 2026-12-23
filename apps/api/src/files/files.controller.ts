import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AuthGuard } from '../auth/auth.guard';
import { MinRole, WorkspaceAccessGuard } from '../workspaces/workspace-access.guard';
import type { WorkspaceRequest } from '../workspaces/workspace-access.guard';
import { AccessService } from '../access/access.service';
import { FilesService } from './files.service';
import { serveModeOf, type ServeMode } from './file-types';

/**
 * #1031 / #1514 — headers every file response carries. The app and the API share one origin, so anything a browser would EXECUTE from
 * here runs as the viewer: nosniff stops type-guessing, and the type a response goes out as is decided by `mode` (file-types.ts
 * `serveModeOf`, then re-checked against the stored bytes in FilesService.effectiveServe), never by the name or by what was declared:
 *  - image / media / pdf : the stored type, inline (a picture, a playable video, a PDF a browser opens itself). Pictures carry the sandbox CSP.
 *    A video and a PDF cannot: Chrome will not play a video, or open a PDF, opened on its own under it (tried, ticket #1514). They are only
 *    ever served when their bytes still are that type (FilesService.effectiveServe), so what goes out without the CSP is never markup.
 *  - attachment : an opaque `application/octet-stream` download, with the sandbox CSP. HTML, SVG, XML and script are never in any other mode:
 *    they are not on the allow-list, so they are neither stored by a copy nor replayed here (an SVG stored before ticket #1031 lands here too).
 */
function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\;]/g, '_').slice(0, 120) || 'download';
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function applyFileHeaders(reply: FastifyReply, mode: ServeMode, storedMime: string, filename?: string): void {
  reply.header('x-content-type-options', 'nosniff');
  if (mode === 'attachment') {
    reply.header('content-type', 'application/octet-stream');
    reply.header('content-security-policy', "default-src 'none'; sandbox");
    reply.header('content-disposition', contentDisposition('attachment', filename ?? 'download'));
    return;
  }
  reply.header('content-type', storedMime);
  // No CSP on a video or a PDF: a sandboxing policy stops a browser from playing a video or opening a PDF that is opened on its own (checked in
  // Chrome, ticket #1514). Neither is a document a browser runs script from; the type is the bytes' own (re-checked on every read) and nosniff is set.
  if (mode === 'image') reply.header('content-security-policy', "default-src 'none'; sandbox");
  if (mode !== 'image') reply.header('content-disposition', contentDisposition('inline', filename ?? 'download'));
}

/** Upload endpoint — workspace-scoped + auth'd (MN-097). */
@ApiTags('files')
@ApiBearerAuth()
@Controller('workspaces/:ws/files')
@UseGuards(AuthGuard, WorkspaceAccessGuard)
export class FilesController {
  constructor(
    private readonly files: FilesService,
    private readonly access: AccessService,
  ) {}

  /**
   * #238 — files carry no space/database at upload time (they're referenced
   * afterward from whatever content the caller is editing), so there is no
   * scope to `assertAccess`/`assertSpace` against. But a GUEST with zero
   * grants anywhere was passing through regardless — any invited guest could
   * upload arbitrary files and mint download URLs before this existed. The
   * bar is deliberately coarse (any grant, anywhere, at any rank) rather than
   * scoped, matching what upload/mint can actually check at this point; real
   * per-content enforcement happens where the file's URL gets saved into a
   * record/document, which already goes through the normal write checks.
   */
  private async assertGuestHasAnyGrant(membership: WorkspaceRequest['membership']) {
    const visibility = await this.access.guestVisibility(membership);
    if (!visibility) return; // admin/member
    if (visibility.spaceIds.size === 0 && visibility.databaseIds.size === 0) {
      throw new ForbiddenException('You need access to at least one space or database to upload files.');
    }
  }

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload an image for the editor (multipart "file"); returns { id, url }' })
  async upload(@Req() req: WorkspaceRequest) {
    await this.assertGuestHasAnyGrant(req.membership);
    const raw = req as unknown as FastifyRequest & {
      file?: () => Promise<{ filename: string; mimetype: string; toBuffer: () => Promise<Buffer> } | undefined>;
    };
    if (typeof raw.file !== 'function') throw new BadRequestException('multipart body expected');
    // #1064 (found by the malformed-id sweep): `file()` THROWS on a body that is not multipart, which surfaced as a 500.
    const multipart = (raw as unknown as { isMultipart?: () => boolean }).isMultipart;
    if (typeof multipart === 'function' && !multipart.call(raw)) throw new BadRequestException('multipart body expected');
    const file = await raw.file();
    if (!file) throw new BadRequestException('multipart field "file" is required');
    let data: Buffer;
    try {
      data = await file.toBuffer();
    } catch {
      throw new UnprocessableEntityException('File exceeds the configured size limit');
    }
    return this.files.upload(req.membership.workspaceId, { filename: file.filename, mime: file.mimetype, data }, req.user.id);
  }

  /** #201: mint a short-lived signed download URL. Minting requires access to the
   * file's workspace (any active member — same "viewer+" bar as the inline path
   * gets under private-attachments mode); the resulting URL then carries its own
   * proof and needs no further auth. #238: a guest additionally needs at least
   * one grant somewhere — see `assertGuestHasAnyGrant`. */
  @Post(':id/download-url')
  @ApiOperation({ summary: 'Mint a signed, expiring download URL for a file (#201)' })
  async mintDownloadUrl(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    await this.assertGuestHasAnyGrant(req.membership);
    return this.files.mintDownloadUrl(req.membership.workspaceId, id);
  }

  /** #201: operator/owner revoke. A leaked capability URL or signed download URL
   * both stop working immediately; there is no un-revoke. Admin-only, matching
   * the bar other workspace-wide toggles use (e.g. webhook subscriptions). */
  @Post(':id/revoke')
  @MinRole('admin')
  @ApiOperation({ summary: 'Revoke a file — kills its capability URL and any signed download URLs (#201)' })
  async revoke(@Req() req: WorkspaceRequest, @Param('id') id: string) {
    return this.files.revoke(req.membership.workspaceId, id);
  }
}

/** Serve endpoint — capability URL by default, so embedded <img> tags load
 * without cookies/CORS. Requires auth + workspace-membership instead when the
 * owning workspace has private-attachments mode on (#201); see
 * FilesService.serveInline for the exact check. No guard on the controller
 * itself — the auth requirement is conditional on a per-workspace setting the
 * route doesn't know until it has read the file's row. */
@ApiTags('files')
@Controller('files')
@SkipThrottle()
export class PublicFilesController {
  constructor(private readonly files: FilesService) {}

  @Get(':id')
  @ApiOperation({ summary: 'Serve an uploaded editor image by id (capability URL, or access-checked under private-attachments mode)' })
  async serve(@Param('id') id: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const served = await this.files.serveInline(id, req, typeof req.headers.range === 'string' ? req.headers.range : undefined);
    if (served.kind === 'unsatisfiable') {
      return reply.status(416).header('content-range', `bytes */${served.size}`).send();
    }
    const { stream, mime, mode, filename, size, range, cacheable } = served;
    applyFileHeaders(reply, mode, mime, filename);
    reply.header('cache-control', cacheable ? 'public, max-age=31536000, immutable' : 'private, no-store');
    if (mode === 'media') {
      // A video is played from the middle and seeked: say so, and answer the part asked for.
      reply.header('accept-ranges', 'bytes');
      if (range) {
        reply.status(206).header('content-range', `bytes ${range.start}-${range.end}/${size}`).header('content-length', range.end - range.start + 1);
      } else {
        reply.header('content-length', size);
      }
    }
    return reply.send(stream);
  }
}

/** #201: the signed-download endpoint, split from PublicFilesController so it is
 * NOT `@SkipThrottle()` — the signature is a 256-bit HMAC and not brute-forceable
 * in practice, but ordinary rate limiting is free defense in depth against an
 * attacker fishing for a valid (id, expires, sig) tuple. */
@ApiTags('files')
@Controller('files')
export class FileDownloadController {
  constructor(private readonly files: FilesService) {}

  @Get(':id/download')
  @ApiOperation({ summary: 'Download a file via a signed, expiring URL (#201)' })
  async download(
    @Param('id') id: string,
    @Query('expires') expires: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    const { stream, mime, filename } = await this.files.streamForDownload(id, expires, sig);
    // A download is always an attachment. A type a browser would replay inline keeps its own type (so the file manager knows it); the rest is opaque.
    applyFileHeaders(reply, serveModeOf(mime) === 'attachment' ? 'attachment' : 'image', mime, filename);
    reply.header('content-disposition', contentDisposition('attachment', filename));
    // Short-TTL signed URL: never cache-immutable. no-store, not just no-cache —
    // this response is meaningfully different per signature/expiry pair and must
    // not be replayed from a shared cache after the file is revoked.
    reply.header('cache-control', 'private, no-store');
    return reply.send(stream);
  }
}
