import {
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import sharp from 'sharp';
import { AgentDeleteHoldService } from '../action-gates/agent-delete-hold.service';
import type { Readable } from 'node:stream';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { activityEvents, attachments, fields, records, workspaceFiles } from '../db/schema';
import type { ChangeSource } from '../db/schema';
import { env } from '../config/env';
import { DomainEventsService } from '../events/domain-events.service';
import { getStorage } from './storage';
import { verifyAttachmentSignature } from './signed-attachment';
import { guardedFetch, SsrfBlockedError } from '../common/net-guard';

const THUMB_WIDTH = 320;

/** #599 — `StorageDriver.getStream` is the only read primitive; a physical
 *  file copy needs the whole thing in memory to `put()` it back out under a
 *  new key. Attachments are already capped by `ATTACHMENT_MAX_BYTES` on
 *  upload, so this never buffers more than one upload's worth at a time. */
async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const FETCH_TIMEOUT_MS = 20_000;

@Injectable()
export class AttachmentsService implements OnModuleInit {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly domainEvents: DomainEventsService,
    /** #1178 — the agent's own `delete` approval_policy, applied to a run credential's attachment delete. */
    private readonly agentDeletes: AgentDeleteHoldService,
  ) {}

  /**
   * Ticket #51 — the signed-URL read (`GET /attachments/signed/:id?expires&sig`). The signature proves the URL was minted
   * by this server for THIS attachment and has not expired; nothing else is trusted. A missing attachment and a trashed
   * record's attachment are the same 404, so the URL never confirms what it no longer serves.
   */
  async streamForSignedUrl(id: string, expiresRaw: string | undefined, sig: string | undefined) {
    if (!expiresRaw || !sig || !verifyAttachmentSignature(id, expiresRaw, sig)) {
      throw new UnauthorizedException('Invalid or missing signature');
    }
    const expires = Number(expiresRaw);
    if (!Number.isFinite(expires) || expires < Date.now() / 1000) throw new GoneException('This link has expired');
    const [row] = await this.db
      .select({ storageKey: attachments.storageKey, mime: attachments.mime })
      .from(attachments)
      .innerJoin(records, eq(records.id, attachments.recordId))
      .where(and(eq(attachments.id, id), isNull(records.deletedAt)))
      .limit(1);
    if (!row) throw new NotFoundException('Not found');
    return { stream: await getStorage().getStream(row.storageKey), mime: row.mime };
  }

  onModuleInit(): void {
    // #1178 — an approved attachment delete runs as the acting member (record access re-checked first), through the same remove().
    this.agentDeletes.registerApplier('attachment', async ({ workspaceId, actorId, recordId, params }) => {
      const attachmentId = params['attachment_id'] as string | undefined;
      if (!recordId || !attachmentId) throw new UnprocessableEntityException('This held delete names no attachment; nothing was deleted');
      await this.remove(workspaceId, recordId, attachmentId, actorId);
    });
  }

  /**
   * The record-level BAG (MN-029), unchanged by #391.
   *
   * `field_id IS NULL` is the whole of the change: files that belong to an
   * attachment FIELD are that field's value and are read through the record, not
   * through here. Without this filter, adding a Cover field would have silently
   * doubled every record's attachment list — and #391 is explicit that the
   * existing bag keeps working exactly as it did.
   */
  async list(recordId: string) {
    const rows = await this.db.query.attachments.findMany({
      where: and(eq(attachments.recordId, recordId), isNull(attachments.fieldId)),
      orderBy: [desc(attachments.createdAt)],
    });
    return {
      data: rows.map((a) => ({
        id: a.id,
        filename: a.filename,
        size: a.size,
        mime: a.mime,
        has_thumbnail: Boolean(a.thumbKey),
        uploaded_by: a.uploadedBy,
        created_at: a.createdAt,
      })),
    };
  }

  /**
   * #391 — `fieldId` puts the file in a COLUMN instead of the bag.
   *
   * Two writes, one transaction-shaped pair: the row carries `field_id` (which
   * is what keeps it out of the bag and what survives a rename), and the id is
   * appended to `records.values[fieldId]`, which carries ORDER. That is the same
   * arrangement relations already use — `record_links` for membership,
   * `values[apiName]` for the chips a read projects — so this is the
   * established shape here rather than a new one.
   *
   * Order matters because the first file is the one a gallery card shows. "Which
   * one is the cover?" was the ticket's opening complaint; with an ordered field
   * the answer is "the first one in Cover", not "whichever you remember".
   */
  /**
   * #1033 — fetch a URL on the server and attach it. The fetch is the guarded one (scheme allowlist, private/metadata addresses refused
   * on the address actually dialed, every redirect re-checked), has a timeout, and stops reading the moment ATTACHMENT_MAX_BYTES is
   * exceeded rather than buffering a multi-gigabyte body. What the remote answered is never put in an error.
   */
  async uploadFromUrl(
    workspaceId: string,
    recordId: string,
    input: { url: string; filename?: string; mime?: string },
    actorId: string,
    fieldId?: string,
    source: ChangeSource = 'human',
  ) {
    const max = env().ATTACHMENT_MAX_BYTES;
    let res: Awaited<ReturnType<typeof guardedFetch>>;
    try {
      res = await guardedFetch(undefined, input.url, { method: 'GET', headers: { accept: '*/*', 'user-agent': 'StoryOS-Attach/1' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, { binary: true, maxBodyBytes: max });
    } catch (error) {
      // The reason is generic on purpose: naming the address a host resolved to would let a caller map the server's internal DNS.
      if (error instanceof SsrfBlockedError) throw new UnprocessableEntityException('That URL cannot be fetched: it points at a private, internal or unsupported address.');
      throw new UnprocessableEntityException('Could not fetch that URL (it did not answer in time, or the connection failed).');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`Could not fetch that URL (HTTP ${res.status}).`);
    }
    if (res.truncated) {
      throw new UnprocessableEntityException(`The file at that URL exceeds the ${Math.round(max / 1024 / 1024)}MB limit`);
    }
    const last = (() => {
      try { return decodeURIComponent(new URL(res.finalUrl).pathname.split('/').filter(Boolean).pop() ?? ''); } catch { return ''; }
    })();
    const filename = (input.filename ?? (last || 'file')).slice(0, 255);
    const mime = input.mime ?? res.headers.get('content-type')?.split(';')[0]?.trim() ?? 'application/octet-stream';
    return this.upload(workspaceId, recordId, { filename, mime, data: res.bytes ?? Buffer.alloc(0) }, actorId, fieldId, source);
  }

  async upload(
    workspaceId: string,
    recordId: string,
    file: { filename: string; mime: string; data: Buffer },
    // #710 — null for an anonymous public-form submission (uploadedBy is a
    // nullable column, same "renders as a deactivated user" convention
    // RecordsService.create already uses for an anonymous author).
    actorId: string | null,
    fieldId?: string,
    source: ChangeSource = 'human',
    /** Ticket #877 — the loop-guard depth of the automation run that is writing this file (0 for a person). It rides on the
     *  record_updated event the write emits, so a rule that attaches a PDF cannot re-trigger itself without limit. */
    depth = 0,
  ) {
    if (fieldId) await this.assertAttachmentField(recordId, fieldId);
    if (file.data.length > env().ATTACHMENT_MAX_BYTES) {
      throw new UnprocessableEntityException(
        `File exceeds the ${Math.round(env().ATTACHMENT_MAX_BYTES / 1024 / 1024)}MB limit`,
      );
    }

    const storage = getStorage();
    const [row] = await this.db
      .insert(attachments)
      .values({
        recordId,
        fieldId: fieldId ?? null,
        filename: file.filename.slice(0, 255),
        size: file.data.length,
        mime: file.mime,
        storageKey: 'pending',
        uploadedBy: actorId,
      })
      .returning();

    // A failure between the row insert and the finished write must not leave a 'pending' row behind: it would be an
    // attachment that exists, has no bytes, and is hidden from every read (ticket #877: "no partial attachment").
    let updated: typeof row;
    let thumbKey: string | null = null;
    try {
      const key = `${recordId}/${row!.id}/original`;
      await storage.put(key, file.data, file.mime);

      if (file.mime.startsWith('image/') && file.mime !== 'image/svg+xml') {
        try {
          const thumb = await sharp(file.data).resize({ width: THUMB_WIDTH }).jpeg({ quality: 75 }).toBuffer();
          thumbKey = `${recordId}/${row!.id}/thumb`;
          await storage.put(thumbKey, thumb, 'image/jpeg');
        } catch {
          thumbKey = null; // corrupt/exotic image — the original still uploads fine
        }
      }

      [updated] = await this.db
        .update(attachments)
        .set({ storageKey: key, thumbKey })
        .where(eq(attachments.id, row!.id))
        .returning();
    } catch (error) {
      await this.db.delete(attachments).where(eq(attachments.id, row!.id)).catch(() => undefined);
      throw error;
    }

    if (fieldId) await this.appendToField(workspaceId, recordId, fieldId, updated!.id, actorId, depth);

    await this.db.insert(activityEvents).values({
      workspaceId,
      recordId,
      actorId,
      type: 'attachment.added',
      payload: { filename: file.filename, size: file.data.length, field_id: fieldId ?? null },
      source,
    });

    return {
      id: updated!.id,
      filename: updated!.filename,
      size: updated!.size,
      mime: updated!.mime,
      field_id: updated!.fieldId,
      has_thumbnail: Boolean(thumbKey),
      created_at: updated!.createdAt,
    };
  }

  /**
   * Ticket #548 - take a file an IMPORTER already fetched and stored (`FilesService.storeImportedFile`: streamed, size-limited, the type
   * decided by the bytes against the allow-list) and make it an ATTACHMENT of one record's attachment field. The bytes are copied to
   * the attachment's own storage key by stream (never shared with the editor file: removing either must not break the other), a picture
   * gets its thumbnail, and the editor-file row and object are removed once the attachment exists. Nothing is left half-made: on any
   * failure the attachment row and its objects are removed, and so is the editor file (an import that cannot adopt a file does not leave
   * it behind).
   */
  async adoptImportedFile(
    workspaceId: string,
    recordId: string,
    fieldId: string,
    fileId: string,
    actorId: string | null,
    source: ChangeSource = 'import',
  ) {
    const file = await this.db.query.workspaceFiles.findFirst({ where: and(eq(workspaceFiles.id, fileId), eq(workspaceFiles.workspaceId, workspaceId)) });
    if (!file) throw new NotFoundException('File not found');
    const storage = getStorage();
    const discardFile = async () => {
      await this.db.delete(workspaceFiles).where(eq(workspaceFiles.id, file.id)).catch(() => undefined);
      await storage.delete(file.storageKey).catch(() => undefined);
    };
    let rowId: string | null = null;
    const keys: string[] = [];
    try {
      await this.assertAttachmentField(recordId, fieldId);
      if (file.size > env().ATTACHMENT_MAX_BYTES) {
        throw new UnprocessableEntityException(`File exceeds the ${Math.round(env().ATTACHMENT_MAX_BYTES / 1024 / 1024)}MB limit`);
      }
      const [row] = await this.db
        .insert(attachments)
        .values({ recordId, fieldId, filename: file.filename.slice(0, 255), size: file.size, mime: file.mime, storageKey: 'pending', uploadedBy: actorId })
        .returning();
      rowId = row!.id;
      const key = `${recordId}/${row!.id}/original`;
      keys.push(key);
      await storage.putStream(key, await storage.getStream(file.storageKey), file.mime);
      let thumbKey: string | null = null;
      if (file.mime.startsWith('image/') && file.mime !== 'image/svg+xml') {
        try {
          const thumb = await sharp(await streamToBuffer(await storage.getStream(key))).resize({ width: THUMB_WIDTH }).jpeg({ quality: 75 }).toBuffer();
          thumbKey = `${recordId}/${row!.id}/thumb`;
          keys.push(thumbKey);
          await storage.put(thumbKey, thumb, 'image/jpeg');
        } catch {
          thumbKey = null; // an exotic image: the original is still attached
        }
      }
      const [updated] = await this.db.update(attachments).set({ storageKey: key, thumbKey }).where(eq(attachments.id, row!.id)).returning();
      await this.appendToField(workspaceId, recordId, fieldId, updated!.id, actorId);
      await this.db.insert(activityEvents).values({
        workspaceId, recordId, actorId, type: 'attachment.added',
        payload: { filename: file.filename, size: file.size, field_id: fieldId }, source,
      });
      await discardFile();
      return { id: updated!.id, filename: updated!.filename, size: updated!.size, mime: updated!.mime, field_id: updated!.fieldId, has_thumbnail: Boolean(thumbKey) };
    } catch (error) {
      if (rowId) await this.db.delete(attachments).where(eq(attachments.id, rowId)).catch(() => undefined);
      for (const key of keys) await storage.delete(key).catch(() => undefined);
      await discardFile();
      throw error;
    }
  }

  /** The target must be an `attachment` field on THIS record's database. */
  private async assertAttachmentField(recordId: string, fieldId: string) {
    const record = await this.db.query.records.findFirst({ where: eq(records.id, recordId) });
    if (!record) throw new NotFoundException('Record not found');
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fields.id, fieldId), eq(fields.databaseId, record.databaseId), isNull(fields.deletedAt)),
    });
    // 404 rather than 422 for a field in ANOTHER database: whether that field
    // exists is not this caller's business.
    if (!field) throw new NotFoundException('Field not found');
    if (field.type !== 'attachment') {
      throw new UnprocessableEntityException(`Field "${field.displayName}" is not an attachment field`);
    }
  }

  /**
   * Append the new file to the end of the field's ordered list.
   *
   * Read-modify-write on a jsonb key, which is what every other value write in
   * this codebase does. Two uploads racing into the same field could lose one
   * id from the ORDER — the row itself is never lost, since `field_id` is the
   * membership record, so the recovery is a reorder rather than a missing file.
   */
  private async appendToField(
    workspaceId: string,
    recordId: string,
    fieldId: string,
    attachmentId: string,
    actorId: string | null,
    depth = 0,
  ) {
    const record = await this.db.query.records.findFirst({ where: eq(records.id, recordId) });
    if (!record) return;
    const values = { ...(record.values as Record<string, unknown>) };
    const current = Array.isArray(values[fieldId]) ? (values[fieldId] as string[]) : [];
    if (current.includes(attachmentId)) return;
    const next = [...current, attachmentId];
    values[fieldId] = next;
    await this.db.update(records).set({ values }).where(eq(records.id, recordId));
    // #671 — this write bypasses RecordsService.update() entirely (see that
    // method's own domain-event emission this mirrors), so without this a
    // rollup/pick-one targeting this field never hears about the change:
    // its materialized SORT KEY would go stale until something else
    // recomputes it. Fire-and-forget like every other domain-event emission —
    // never awaited, never on the critical path of the upload it followed.
    this.domainEvents.emit({
      type: 'record_updated',
      workspaceId,
      databaseId: record.databaseId,
      recordId,
      changedFieldIds: [fieldId],
      changedValues: { [fieldId]: { from: current, to: next } },
      actorId,
      depth,
    });
  }

  async getRow(recordId: string, attachmentId: string) {
    const row = await this.db.query.attachments.findFirst({
      where: and(eq(attachments.id, attachmentId), eq(attachments.recordId, recordId)),
    });
    if (!row || row.storageKey === 'pending') throw new NotFoundException('Attachment not found');
    return row;
  }

  async stream(recordId: string, attachmentId: string, variant: 'original' | 'thumb') {
    const row = await this.getRow(recordId, attachmentId);
    const key = variant === 'thumb' ? row.thumbKey : row.storageKey;
    if (!key) throw new NotFoundException('No thumbnail for this attachment');
    return {
      stream: await getStorage().getStream(key),
      filename: row.filename,
      mime: variant === 'thumb' ? 'image/jpeg' : row.mime,
    };
  }

  /**
   * #599 — copy every attachment on `sourceRecordId` onto `targetRecordId`
   * (same database, via `RecordsService.duplicate()`). Each file's BYTES are
   * physically copied to a NEW storage key under the new record/attachment
   * id, never shared with the original's key: `remove()` above hard-deletes
   * both the DB row and its storage objects, so two attachment rows pointing
   * at the same key would mean deleting either one silently breaks the
   * other's file. `uploadedBy` is preserved from the source row (thread
   * history — who originally uploaded it — not the person who duplicated the
   * record); no `attachment.added` activity event is emitted, since the
   * event this generates for the new record is the duplication itself, not
   * N separate upload actions nobody performed.
   */
  async duplicateAll(
    workspaceId: string,
    sourceRecordId: string,
    targetRecordId: string,
    actorId: string,
  ): Promise<void> {
    const storage = getStorage();
    const rows = await this.db.query.attachments.findMany({
      where: eq(attachments.recordId, sourceRecordId),
      orderBy: [desc(attachments.createdAt)],
    });
    for (const row of rows) {
      const [created] = await this.db
        .insert(attachments)
        .values({
          recordId: targetRecordId,
          fieldId: row.fieldId,
          filename: row.filename,
          size: row.size,
          mime: row.mime,
          storageKey: 'pending',
          uploadedBy: row.uploadedBy,
        })
        .returning();

      const newKey = `${targetRecordId}/${created!.id}/original`;
      await storage.put(newKey, await streamToBuffer(await storage.getStream(row.storageKey)), row.mime);

      let newThumbKey: string | null = null;
      if (row.thumbKey) {
        newThumbKey = `${targetRecordId}/${created!.id}/thumb`;
        await storage.put(newThumbKey, await streamToBuffer(await storage.getStream(row.thumbKey)), 'image/jpeg');
      }

      await this.db
        .update(attachments)
        .set({ storageKey: newKey, thumbKey: newThumbKey })
        .where(eq(attachments.id, created!.id));

      if (row.fieldId) await this.appendToField(workspaceId, targetRecordId, row.fieldId, created!.id, actorId);
    }
  }

  /** Best-effort object deletion; record hard-deletes leave orphans for a future sweep (documented). */
  async remove(workspaceId: string, recordId: string, attachmentId: string, actorId: string) {
    const row = await this.getRow(recordId, attachmentId);
    // #1178 — after the row is found (a missing one stays a 404), before anything is removed: the agent's own `delete` policy holds a
    // run credential's delete (202).
    const owner = await this.db.query.records.findFirst({ where: eq(records.id, recordId), columns: { databaseId: true } });
    await this.agentDeletes.holdIfAgentPolicy({
      workspaceId,
      kind: 'attachment',
      actorId,
      databaseId: owner?.databaseId ?? null,
      recordId,
      label: `the attachment "${row.filename}"`,
      params: { attachment_id: attachmentId },
    });
    // #391 — a field's value must not outlive the file it points at.
    if (row.fieldId) await this.detachFromField(workspaceId, recordId, row.fieldId, attachmentId, actorId);
    await this.db.delete(attachments).where(eq(attachments.id, attachmentId));
    const storage = getStorage();
    await storage.delete(row.storageKey).catch(() => undefined);
    if (row.thumbKey) await storage.delete(row.thumbKey).catch(() => undefined);
    return { deleted: true };
  }

  private async detachFromField(
    workspaceId: string,
    recordId: string,
    fieldId: string,
    attachmentId: string,
    actorId: string,
  ) {
    const record = await this.db.query.records.findFirst({ where: eq(records.id, recordId) });
    if (!record) return;
    const values = { ...(record.values as Record<string, unknown>) };
    const current = Array.isArray(values[fieldId]) ? (values[fieldId] as string[]) : [];
    const next = current.filter((id) => id !== attachmentId);
    values[fieldId] = next;
    await this.db.update(records).set({ values }).where(eq(records.id, recordId));
    // #671 — same rollup/pick-one invalidation gap as appendToField's twin.
    this.domainEvents.emit({
      type: 'record_updated',
      workspaceId,
      databaseId: record.databaseId,
      recordId,
      changedFieldIds: [fieldId],
      changedValues: { [fieldId]: { from: current, to: next } },
      actorId,
      depth: 0,
    });
  }
}

