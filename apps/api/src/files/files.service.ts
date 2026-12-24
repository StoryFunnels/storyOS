import { randomUUID } from 'node:crypto';
import { Readable as NodeReadable, type Readable } from 'node:stream';
import {
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { memberships, workspaceFiles, workspaces } from '../db/schema';
import { getStorage } from '../attachments/storage';
import { AUTH } from '../auth/auth.tokens';
import type { Auth } from '../auth/auth';
import { toWebHeaders } from '../auth/auth.guard';
import { TokensService } from '../tokens/tokens.service';
import { mintDownloadUrl, verifyDownloadSignature } from './signed-download';
import { SAFE_IMAGE_MIMES, sniffImageMime } from './image-sniff';
import { bytesMatchStoredMime, classifyFile, describeRefused, publicFilename, serveModeOf, SNIFF_BYTES, textGuard, withExtensionOf, type ClassifiedFile, type ServeMode } from './file-types';
import { env } from '../config/env';

/** 10 MB — editor images, not bulk file storage. Exported (ticket #1478): the Linear image copy caps its download at the same figure. */
export const EDITOR_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_BYTES = EDITOR_IMAGE_MAX_BYTES;

/** Ticket #1514 - the most any single imported file may be, whatever `IMPORTED_FILE_MAX_BYTES` says. */
export const IMPORTED_FILE_HARD_CEILING_BYTES = 1024 * 1024 * 1024;
/** A configured limit, kept between 1 MiB and the hard ceiling. */
export const clampImportedFileLimit = (n: number): number => Math.min(IMPORTED_FILE_HARD_CEILING_BYTES, Math.max(1024 * 1024, n));
export const importedFileMaxBytes = (): number => clampImportedFileLimit(env().IMPORTED_FILE_MAX_BYTES);

/** Thrown inside the byte counter when a stream is longer than its limit; never leaves `storeImportedFile`. */
class FileTooLargeError extends Error {}
class FileIdleError extends Error {}
/** Thrown inside the stream when a file stored as text turns out, after the head, not to be text (ticket #1536); never leaves `storeImportedFile`. */
class NotTextError extends Error {}

export type StoredImportedFile =
  | { ok: true; id: string; url: string; mime: string; kind: ClassifiedFile['kind']; size: number }
  | { ok: false; reason: 'too_large'; limit: number }
  | { ok: false; reason: 'type_not_allowed'; detected: string }
  | { ok: false; reason: 'store_failed' };

/** Workspace-scoped uploads for rich-text editors (MN-097). Stored via the same
 * storage driver as attachments.
 *
 * Two read paths, deliberately different (#201):
 *  - INLINE (`GET /files/:id`, capability URL): unauthenticated by default so an
 *    embedded `<img>` loads without cookies/CORS. If the workspace has turned on
 *    private-attachments mode, this path instead requires an authenticated,
 *    workspace-member request.
 *  - DOWNLOAD (`GET /files/:id/download`, signed URL): always requires a valid,
 *    unexpired, un-revoked signature. Minting one requires an authenticated
 *    request with access to the file's workspace — the mint step is the access
 *    check; the resulting URL carries its own proof after that.
 * Both paths refuse a revoked file outright. */
@Injectable()
export class FilesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUTH) private readonly auth: Auth,
    private readonly tokens: TokensService,
  ) {}

  async upload(workspaceId: string, input: { filename: string; mime: string; data: Buffer }, actorId: string) {
    if (input.data.length > MAX_BYTES) {
      throw new UnprocessableEntityException(`Image too large (${input.data.length} bytes; limit ${MAX_BYTES}).`);
    }
    // #1031 — the BYTES decide, not the claimed type: SVG (script-capable) and anything else is refused, and a claimed
    // type that disagrees with the bytes is refused rather than "corrected".
    const real = sniffImageMime(input.data);
    if (!real) {
      throw new UnprocessableEntityException(`Only ${SAFE_IMAGE_MIMES.join(', ')} images can be embedded in the editor.`);
    }
    if (input.mime !== real) {
      throw new UnprocessableEntityException(`The file is ${real} but was sent as ${input.mime || 'no type'}.`);
    }
    const key = `editor/${workspaceId}/${randomUUID()}`;
    await getStorage().put(key, input.data, input.mime);
    const [row] = await this.db
      .insert(workspaceFiles)
      .values({ workspaceId, filename: input.filename.slice(0, 255), mime: input.mime, size: input.data.length, storageKey: key, uploadedBy: actorId })
      .returning();
    return { id: row!.id, url: `/api/v1/files/${row!.id}` };
  }

  /**
   * Ticket #1514 - store a file an IMPORTER fetched from another service, from a STREAM. The ONE place the importers' copies are written
   * (the Linear import and its repair today; see files/remote-file-fetch.ts for the fetch half). Not an upload route: nobody calls it with a
   * request body, so the editor's rules (images only, 10 MB) stay what they were.
   *
   *  - NEVER IN MEMORY. The stream is read in chunks; the first `SNIFF_BYTES` are held to decide the type, then everything goes on to the
   *    storage driver's `putStream`. Memory use is the chunk size (and a few KB), whatever the file's.
   *  - THE LIMIT IS ENFORCED WHILE READING. A byte counter fails the stream the moment the total passes `maxBytes`; what was written is
   *    removed. (A `Content-Length` the other side announced is not trusted for this; it only allows an early refusal upstream.)
   *  - THE BYTES DECIDE THE TYPE (`classifyFile`): a type not on the allow-list is refused BEFORE anything is written, and named for the report.
   *  - A TEXT FILE IS TEXT TO THE END (ticket #1536): a file taken as plain text, CSV or Markdown has every byte checked as it streams past
   *    (valid UTF-8, no NUL), not only the head; the first failure removes what was written and the file is `type_not_allowed` (`not_text`).
   *  - A STALLED SOURCE is abandoned after `idleTimeoutMs` without a byte, and a trickle after `totalTimeoutMs` in all.
   *  - ALL OR NOTHING. A failure at any point leaves no object in storage and no row.
   */
  async storeImportedFile(
    workspaceId: string,
    input: { filename: string; body: ReadableStream<Uint8Array> | null; maxBytes?: number; idleTimeoutMs?: number; totalTimeoutMs?: number },
    actorId: string,
  ): Promise<StoredImportedFile> {
    const limit = Math.min(input.maxBytes ?? importedFileMaxBytes(), IMPORTED_FILE_HARD_CEILING_BYTES);
    const requestedName = input.filename.slice(0, 255);
    const idleMs = input.idleTimeoutMs ?? 60_000;
    const deadline = Date.now() + (input.totalTimeoutMs ?? 15 * 60_000);
    const source: AsyncIterator<Uint8Array> | null = input.body ? (input.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]() : null;
    const cancel = () => { if (input.body) void input.body.cancel().catch(() => undefined); };

    // 1. The head: enough bytes to say what the file is. Everything read is kept and put back in front of the rest.
    const held: Buffer[] = [];
    let heldBytes = 0;
    let ended = source === null;
    try {
      while (!ended && heldBytes < SNIFF_BYTES) {
        const next = await readWithin(source!, idleMs);
        if (next.done) { ended = true; break; }
        const chunk = Buffer.from(next.value);
        held.push(chunk);
        heldBytes += chunk.length;
        if (heldBytes > limit) { cancel(); return { ok: false, reason: 'too_large', limit }; }
      }
    } catch {
      cancel();
      return { ok: false, reason: 'store_failed' };
    }
    const head = Buffer.concat(held);
    const type = classifyFile(head.subarray(0, SNIFF_BYTES), requestedName);
    if (!type) { cancel(); return { ok: false, reason: 'type_not_allowed', detected: describeRefused(head) }; }

    const filename = withExtensionOf(requestedName, type.mime).slice(0, 255);

    // 2. Everything onward, counted as it is read: the stream fails the moment the total passes the limit or the source goes quiet.
    let total = 0;
    const guard = type.kind === 'text' ? textGuard() : null;
    const checked = (chunk: Buffer) => { if (guard && !guard.chunk(chunk)) throw new NotTextError(); return chunk; };
    const rest = NodeReadable.from((async function* () {
      for (const h of held) { total += h.length; yield checked(h); }
      while (!ended) {
        if (Date.now() > deadline) throw new FileIdleError('too slow');
        const next = await readWithin(source!, idleMs);
        if (next.done) break;
        const chunk = Buffer.from(next.value);
        total += chunk.length;
        if (total > limit) throw new FileTooLargeError();
        yield checked(chunk);
      }
      if (guard && !guard.finish()) throw new NotTextError();
    })());
    const key = `editor/${workspaceId}/${randomUUID()}`;
    try {
      await getStorage().putStream(key, rest, type.mime);
    } catch (error) {
      cancel();
      await getStorage().delete(key).catch(() => undefined);
      if (error instanceof FileTooLargeError) return { ok: false, reason: 'too_large', limit };
      if (error instanceof NotTextError) return { ok: false, reason: 'type_not_allowed', detected: 'not_text' };
      return { ok: false, reason: 'store_failed' };
    }
    try {
      const [row] = await this.db
        .insert(workspaceFiles)
        .values({ workspaceId, filename, mime: type.mime, size: total, storageKey: key, uploadedBy: actorId })
        .returning();
      return { ok: true, id: row!.id, url: `/api/v1/files/${row!.id}`, mime: type.mime, kind: type.kind, size: total };
    } catch {
      await getStorage().delete(key).catch(() => undefined);
      return { ok: false, reason: 'store_failed' };
    }
  }

  /**
   * Identity of the caller, if any — session cookie or PAT bearer, mirroring the
   * subset of AuthGuard's resolution that a conditionally-public route needs.
   * Not a second auth mechanism: same TokensService.resolve / auth.api.getSession
   * primitives AuthGuard itself uses, just invoked without throwing, because this
   * route serves anonymous requests whenever private-attachments mode is off.
   * Route-level concerns that only make sense inside a real guarded route
   * (PAT read/write scope enforcement, `@RequiresScope`) are intentionally not
   * replicated here — every PAT's default scope satisfies a read.
   */
  private async resolveRequestUser(
    request: FastifyRequest,
  ): Promise<{ userId: string; tokenWorkspaceId?: string } | null> {
    const header = request.headers.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer mn_pat_')) {
      const resolved = await this.tokens.resolve(header.slice('Bearer '.length));
      return resolved ? { userId: resolved.userId, tokenWorkspaceId: resolved.workspaceId } : null;
    }
    const session = await this.auth.api.getSession({ headers: toWebHeaders(request.headers) });
    return session ? { userId: (session.user as { id: string }).id } : null;
  }

  /** Active membership check — the same predicate WorkspaceAccessGuard uses
   * (default `minRole: 'guest'`, i.e. any active member). Files have no
   * per-record or per-space scope to check against (they're workspace-wide
   * editor embeds, not attached to a record), so "viewer+ on the owning
   * record/space" collapses to "an active member of the owning workspace" here
   * — the finest grain the data model actually supports. */
  private async isActiveMember(workspaceId: string, userId: string): Promise<boolean> {
    const membership = await this.db.query.memberships.findFirst({
      where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId), eq(memberships.status, 'active')),
    });
    return Boolean(membership);
  }

  private async getRow(id: string) {
    return this.db.query.workspaceFiles.findFirst({ where: eq(workspaceFiles.id, id) });
  }

  /** INLINE capability-URL serve — `GET /files/:id`. Public unless the owning
   * workspace has private-attachments mode on. */
  async serveInline(id: string, request: FastifyRequest, rangeHeader?: string) {
    const row = await this.getRow(id);
    if (!row) throw new NotFoundException('File not found');
    if (row.revokedAt) throw new ForbiddenException('This file link has been revoked');

    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, row.workspaceId) });
    const privateMode = Boolean((ws?.settings as Record<string, unknown> | undefined)?.private_attachments);

    if (privateMode) {
      const identity = await this.resolveRequestUser(request);
      if (!identity) throw new UnauthorizedException('Authentication required');
      // A PAT is minted for one workspace (MN-122) — a token for workspace A must
      // not reach a file in workspace B, even with a guessed/valid-shaped id.
      // 404, not 403: the same no-leak convention AuthGuard already uses.
      if (identity.tokenWorkspaceId && identity.tokenWorkspaceId !== row.workspaceId) {
        throw new NotFoundException('File not found');
      }
      const member = await this.isActiveMember(row.workspaceId, identity.userId);
      if (!member) throw new NotFoundException('File not found');
    }

    const { mode, mime } = await this.effectiveServe(row);
    const range = mode === 'media' ? parseRange(rangeHeader, row.size) : undefined;
    if (range === 'unsatisfiable') return { kind: 'unsatisfiable' as const, size: row.size };
    return {
      kind: 'file' as const,
      stream: await getStorage().getStream(row.storageKey, range),
      mime,
      mode,
      filename: publicFilename(row.filename),
      size: row.size,
      range,
      /** Capability URLs (private mode off) stay cached-immutable — they're
       * content-addressed by an unguessable id and never change. Anything behind
       * private-attachments mode is access-checked per request and must not be
       * cached by a shared/proxy cache that could hand it to the wrong caller. */
      cacheable: !privateMode,
    };
  }

  /**
   * Ticket #1514 - how a stored file is served NOW. The stored type says (`serveModeOf`), but a video or a PDF is replayed inline with its own
   * type only if its first bytes still say it IS that: a stored `video/mp4` over HTML bytes is served as an opaque download, never as a page.
   * The same rule covers a row written by something other than the importer's copy.
   */
  private async effectiveServe(row: { storageKey: string; mime: string }): Promise<{ mode: ServeMode; mime: string }> {
    const mode = serveModeOf(row.mime);
    if (mode !== 'media' && mode !== 'pdf') return { mode, mime: row.mime };
    const head = await readHead(await getStorage().getStream(row.storageKey, { start: 0, end: SNIFF_BYTES - 1 }), SNIFF_BYTES);
    return bytesMatchStoredMime(head, row.mime) ? { mode, mime: row.mime } : { mode: 'attachment', mime: 'application/octet-stream' };
  }

  /** Mint a signed, expiring download URL. Called only from an authenticated,
   * workspace-access-checked endpoint (`POST /workspaces/:ws/files/:id/download-url`)
   * — the mint step *is* the access check; the URL itself carries no further
   * auth requirement, by design (that's what makes it a signed URL). */
  async mintDownloadUrl(workspaceId: string, id: string) {
    const row = await this.getRow(id);
    // Tenant check: a file id only mints a URL within the workspace it belongs to.
    if (!row || row.workspaceId !== workspaceId) throw new NotFoundException('File not found');
    if (row.revokedAt) throw new ForbiddenException('This file has been revoked');
    const { url, expiresAt } = mintDownloadUrl(id);
    return { url, expires_at: expiresAt.toISOString() };
  }

  /** DOWNLOAD signed-URL serve — `GET /files/:id/download?expires=&sig=`. No
   * auth guard: the signature is the auth. Failure modes are deliberately
   * distinct HTTP statuses so a client (and a test) can tell them apart:
   *   401 — signature missing or does not verify (incl. tampered id/expires)
   *   410 — signature valid, but past its expiry
   *   403 — signature valid and unexpired, but the file has been revoked
   *   404 — no such file (id valid-shaped, row gone) */
  async streamForDownload(id: string, expiresRaw: string | undefined, sig: string | undefined) {
    if (!expiresRaw || !sig || !verifyDownloadSignature(id, expiresRaw, sig)) {
      throw new UnauthorizedException('Invalid or missing signature');
    }
    const expiresEpochSeconds = Number(expiresRaw);
    if (!Number.isFinite(expiresEpochSeconds) || expiresEpochSeconds < Date.now() / 1000) {
      throw new GoneException('This download link has expired');
    }
    const row = await this.getRow(id);
    if (!row) throw new NotFoundException('File not found');
    if (row.revokedAt) throw new ForbiddenException('This file has been revoked');
    const { mime } = await this.effectiveServe(row);
    return {
      stream: await getStorage().getStream(row.storageKey),
      mime,
      filename: publicFilename(row.filename || 'download'),
    };
  }

  /** Operator/owner revoke — kills both the capability URL and every
   * already-minted signed download URL for this file, immediately and without
   * needing to know which URLs exist. There is no un-revoke. */
  async revoke(workspaceId: string, id: string) {
    const row = await this.getRow(id);
    if (!row || row.workspaceId !== workspaceId) throw new NotFoundException('File not found');
    await this.db.update(workspaceFiles).set({ revokedAt: new Date() }).where(eq(workspaceFiles.id, id));
    return { revoked: true };
  }
}

/** One read of a body, abandoned (and the body cancelled by the caller) if nothing arrives within `ms`. */
async function readWithin(it: AsyncIterator<Uint8Array>, ms: number): Promise<IteratorResult<Uint8Array>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      it.next(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new FileIdleError('no data')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The first `n` bytes of a stream (it is then discarded). */
async function readHead(stream: Readable, n: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let got = 0;
  try {
    for await (const chunk of stream) {
      const b = Buffer.from(chunk as Uint8Array);
      chunks.push(b);
      got += b.length;
      if (got >= n) break;
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, n);
}

/** One `Range: bytes=` header as inclusive offsets; undefined when absent or not a single range (served whole); 'unsatisfiable' when it lies past the end. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === '' && m[2] === '')) return undefined;
  if (size <= 0) return undefined;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}
