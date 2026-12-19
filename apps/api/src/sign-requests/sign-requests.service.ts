import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { PDFDocument } from 'pdf-lib';
import { DEFAULT_SIGN_FIELDS, SIGN_CODE_TTL_MINUTES } from '@storyos/schemas';
import type { CreateSignRequestInput, SignField, SignRequestList, SignRequestListQuery, SignRequestStatus, SignRequestView, SignSignerStatus, SignSignerView, SignVoidReason } from '@storyos/schemas';
import { AccessService } from '../access/access.service';
import { recordSignRequestEvent } from '../activity/structural-events';
import type { SignRequestAction } from '../activity/structural-events';
import { AttachmentsService } from '../attachments/attachments.service';
import { getStorage } from '../attachments/storage';
import { codedException } from '../common/coded-exception';
import { currentActor } from '../common/credential-context';
import { env } from '../config/env';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { activityEvents, attachments, databases, documents, fields, records, selectOptions, signRequestEvents, signRequestSigners, signRequests, user, workspaces } from '../db/schema';
import { extractText } from '../documents/documents.service';
import { PdfRenderer } from '../documents/export/pdf-renderer';
import { renderBlocksToPdf } from '../documents/export/render-blocks-pdf';
import { EmailService } from '../mail/email.service';
import { RecordsService } from '../records/records.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { certificateHtml } from './sign-certificate';
import type { CertificateSigner } from './sign-certificate';
import { canMoveRequest, canMoveSigner, OPEN_REQUEST_STATUSES } from './sign-request-state';
import { mintSignerToken } from './sign-token';
import { parseRecordTerms, serializeRecordTerms, sha256Hex } from './sign-terms';

export type SignRequestRow = typeof signRequests.$inferSelect;
export type SignerRow = typeof signRequestSigners.$inferSelect;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const DAY_MS = 86_400_000;
/** How long a link works when the sender gives no due date. */
const DEFAULT_LIFETIME_DAYS = 30;
const SEND_LIMIT_PER_USER_HOUR = 20;
const SEND_LIMIT_PER_WORKSPACE_DAY = 100;
/** A signer is reminded at most this often. */
const REMIND_MIN_GAP_MS = 10 * 60_000;

const notFound = () => new NotFoundException('Sign request not found');

/** Who did it, for the request's own timeline: the member and the way they came in. */
export interface SignActor {
  userId: string | null;
  source: 'human' | 'agent' | 'automation' | 'mcp' | 'import' | null;
}
export const callerActor = (userId: string): SignActor => ({ userId, source: currentActor()?.source ?? 'human' });

/**
 * Ticket #1439 - Sign requests: the sender's side and the lifecycle shared with the signer's.
 *
 * THE RULE THAT HOLDS THE REST: a request's state only changes through `moveRequest`, and a signer's only through `moveSigner`. Both
 * consult the table in sign-request-state.ts and write with a guarded UPDATE (`WHERE status = <the status we read>`), so an illegal
 * move is refused HERE, whatever route or caller got us to it, and two callers racing for the same row cannot both win.
 *
 * Seam for ticket #1441 (the MCP flow): every capability is a method that takes a member (`Membership`) and an `actor`; no method
 * needs a signer's link, code or session, and none can produce a signature. A tool can create (`create`, `send: false` for a draft),
 * read (`get`, `list`), send a draft (`send`), remind, revoke and retry sealing, and nothing else, by construction.
 */
@Injectable()
export class SignRequestsService {
  private readonly log = new Logger(SignRequestsService.name);
  /** Detached work (sealing, mail) that a test can wait for. */
  readonly inflight = new Set<Promise<unknown>>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly recordsService: RecordsService,
    private readonly attachmentsService: AttachmentsService,
    private readonly email: EmailService,
    private readonly pdf: PdfRenderer,
    private readonly access: AccessService,
  ) {}

  /** Waits for sealing and its mail. For tests, and for a graceful shutdown. */
  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private spawn(work: Promise<unknown>): void {
    const p = work.catch((err) => this.log.error(`sign request background work failed: ${(err as Error).message}`)).finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  /* ---------------------------------------------------------------- the state machine, enforced here */

  async moveRequest(
    tx: Db | Tx,
    req: Pick<SignRequestRow, 'id' | 'status'>,
    to: SignRequestStatus,
    patch: Partial<typeof signRequests.$inferInsert> = {},
  ): Promise<SignRequestRow> {
    if (!canMoveRequest(req.status as SignRequestStatus, to)) {
      throw codedException(409, 'sign_request_illegal_transition', `A sign request that is ${req.status} cannot become ${to}.`, { from: req.status, to });
    }
    const [row] = await tx.update(signRequests).set({ ...patch, status: to }).where(and(eq(signRequests.id, req.id), eq(signRequests.status, req.status))).returning();
    if (!row) throw codedException(409, 'sign_request_state_changed', 'This sign request changed while you were working on it. Reload it and try again.');
    return row;
  }

  async moveSigner(
    tx: Db | Tx,
    signer: Pick<SignerRow, 'id' | 'status'>,
    to: SignSignerStatus,
    patch: Partial<typeof signRequestSigners.$inferInsert> = {},
  ): Promise<SignerRow> {
    if (!canMoveSigner(signer.status as SignSignerStatus, to)) {
      throw codedException(409, 'sign_signer_illegal_transition', `A signer who is ${signer.status} cannot become ${to}.`, { from: signer.status, to });
    }
    const [row] = await tx.update(signRequestSigners).set({ ...patch, status: to }).where(and(eq(signRequestSigners.id, signer.id), eq(signRequestSigners.status, signer.status))).returning();
    if (!row) throw codedException(409, 'sign_signer_state_changed', 'This signer changed while you were working on it. Reload and try again.');
    return row;
  }

  /* ---------------------------------------------------------------- timeline + audit */

  async log_(tx: Db | Tx, req: Pick<SignRequestRow, 'id' | 'workspaceId'>, type: string, o: { signerId?: string | null; actor?: SignActor; ip?: string | null; userAgent?: string | null } = {}): Promise<void> {
    await tx.insert(signRequestEvents).values({
      requestId: req.id,
      workspaceId: req.workspaceId,
      signerId: o.signerId ?? null,
      type,
      actorId: o.actor?.userId ?? null,
      source: o.actor?.source ?? null,
      ip: o.ip ?? null,
      userAgent: o.userAgent ? o.userAgent.slice(0, 300) : null,
    });
  }

  /** Both: the request's own timeline AND the workspace audit log (who, when, what, from where). A signer's or the clock's own step passes `system`. */
  async record(
    tx: Db | Tx,
    req: Pick<SignRequestRow, 'id' | 'workspaceId' | 'title' | 'recordId'>,
    action: SignRequestAction,
    o: { signer?: Pick<SignerRow, 'id' | 'name'> | null; from?: string | null; to?: string | null; system?: boolean; actor?: SignActor; ip?: string | null; userAgent?: string | null; extra?: Record<string, unknown> } = {},
  ): Promise<void> {
    await this.log_(tx, req, action, { signerId: o.signer?.id ?? null, actor: o.system ? { userId: null, source: null } : o.actor, ip: o.ip ?? null, userAgent: o.userAgent ?? null });
    await recordSignRequestEvent(tx, {
      workspaceId: req.workspaceId,
      action,
      id: req.id,
      title: req.title,
      recordId: req.recordId,
      signer: o.signer ? { id: o.signer.id, name: o.signer.name } : null,
      ...(o.from !== undefined ? { from: o.from } : {}),
      ...(o.to !== undefined ? { to: o.to } : {}),
      ...(o.system ? { system: true } : {}),
      ...(o.extra ? { extra: o.extra } : {}),
    });
  }

  /* ---------------------------------------------------------------- reading + access */

  async rowFor(workspaceId: string, id: string): Promise<SignRequestRow> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw notFound();
    const row = await this.db.query.signRequests.findFirst({ where: and(eq(signRequests.id, id), eq(signRequests.workspaceId, workspaceId)) });
    if (!row) throw notFound();
    return row;
  }

  /**
   * The sender-side door: the request, as a member who may touch its record. Reach the caller does not have is a 404 that says
   * nothing about the record or its database (the same words a request id that does not exist gets); a viewer who tries to CHANGE
   * something hears the ordinary 403.
   */
  async loadFor(membership: Membership, id: string, min: 'viewer' | 'editor'): Promise<SignRequestRow> {
    if (membership.role === 'guest') throw new ForbiddenException('Guests cannot use sign requests');
    const row = await this.rowFor(membership.workspaceId, id);
    try {
      await this.recordsService.assertRecordAccess(membership, row.databaseId, row.recordId, 'viewer');
    } catch (err) {
      if (err instanceof NotFoundException || err instanceof ForbiddenException) throw notFound();
      throw err;
    }
    if (min === 'editor') await this.recordsService.assertRecordAccess(membership, row.databaseId, row.recordId, 'editor');
    return this.refresh(row);
  }

  /** What is true of the terms right now, against what was sent. null = unchanged. */
  async termsProblem(req: SignRequestRow): Promise<SignVoidReason | null> {
    if (!req.termsHash) return null; // a draft has sent nothing
    const record = await this.db.query.records.findFirst({ where: and(eq(records.id, req.recordId), isNull(records.deletedAt)), columns: { id: true, title: true, databaseId: true } });
    if (!record) return 'record_deleted';
    if (req.termsKind === 'attachment') {
      if (!req.termsAttachmentId) return null;
      const att = await this.db.query.attachments.findFirst({ where: and(eq(attachments.id, req.termsAttachmentId), eq(attachments.recordId, req.recordId)), columns: { id: true } });
      return att ? null : 'terms_changed';
    }
    const current = await this.currentRecordTerms(record.id, record.title, record.databaseId);
    return sha256Hex(current) === req.termsHash ? null : 'terms_changed';
  }

  private async currentRecordTerms(recordId: string, title: string, databaseId: string): Promise<string> {
    const doc = await this.db.query.documents.findFirst({ where: eq(documents.recordId, recordId), columns: { content: true } });
    const db = await this.db.query.databases.findFirst({ where: eq(databases.id, databaseId), columns: { descriptionHidden: true } });
    return serializeRecordTerms(title, db?.descriptionHidden ? [] : (doc?.content ?? []));
  }

  /**
   * The lazy half of "the link then stops working" and "editing voids". Called on EVERY read of an open request and before every signer
   * action: an expired link becomes `expired`, a changed or deleted record becomes `voided`, and the row says so from then on. No
   * background job and no hook into the record editor: the check lives where the request is used, so it cannot be skipped.
   */
  async refresh(req: SignRequestRow): Promise<SignRequestRow> {
    if (!OPEN_REQUEST_STATUSES.includes(req.status as SignRequestStatus)) return req;
    if (req.expiresAt && req.expiresAt.getTime() <= Date.now()) {
      return this.settle(req, 'expired', {}, 'expired');
    }
    const problem = await this.termsProblem(req);
    if (problem) return this.settle(req, 'voided', { voidReason: problem }, 'voided', { reason: problem });
    return req;
  }

  private async settle(req: SignRequestRow, to: SignRequestStatus, patch: Partial<typeof signRequests.$inferInsert>, action: SignRequestAction, extra?: Record<string, unknown>): Promise<SignRequestRow> {
    try {
      return await this.db.transaction(async (tx) => {
        const row = await this.moveRequest(tx, req, to, patch);
        await this.record(tx, row, action, { system: true, from: req.status, to, ...(extra ? { extra } : {}) });
        return row;
      });
    } catch {
      // Someone else moved it first (a signer, the sender): whatever it is now is the truth.
      return (await this.db.query.signRequests.findFirst({ where: eq(signRequests.id, req.id) })) ?? req;
    }
  }

  /* ---------------------------------------------------------------- create + send */

  async create(membership: Membership, databaseId: string, recordId: string, input: CreateSignRequestInput, actor: SignActor): Promise<SignRequestView> {
    if (membership.role === 'guest') throw new ForbiddenException('Guests cannot send sign requests');
    await this.recordsService.assertRecordAccess(membership, databaseId, recordId, 'editor');
    const record = await this.db.query.records.findFirst({ where: and(eq(records.id, recordId), isNull(records.deletedAt)), columns: { id: true, title: true } });
    if (!record) throw new NotFoundException('Record not found');

    let termsAttachmentId: string | null = null;
    let title = input.title ?? record.title;
    if (input.terms.kind === 'attachment') {
      const att = await this.db.query.attachments.findFirst({ where: and(eq(attachments.id, input.terms.attachment_id), eq(attachments.recordId, recordId)) });
      // An attachment of another record is "not found", the same as one that does not exist.
      if (!att) throw new UnprocessableEntityException({ code: 'sign_terms_attachment_not_found', message: 'That attachment is not on this record.' });
      if (att.mime !== 'application/pdf') throw codedException(422, 'sign_terms_not_pdf', 'Only a PDF attachment can be sent for signing.');
      termsAttachmentId = att.id;
      title = input.title ?? att.filename.replace(/\.pdf$/i, '');
    }
    await this.validateOnSigned(databaseId, input.on_signed);

    const row = await this.db.transaction(async (tx) => {
      const [req] = await tx
        .insert(signRequests)
        .values({
          workspaceId: membership.workspaceId,
          databaseId,
          recordId,
          title: title.slice(0, 200) || 'Untitled',
          status: 'draft',
          inOrder: input.in_order,
          message: input.message ?? null,
          dueDate: input.due_date ?? null,
          termsKind: input.terms.kind,
          termsAttachmentId,
          onSigned: input.on_signed ?? null,
          createdBy: actor.userId,
          createdSource: actor.source,
        })
        .returning();
      await tx.insert(signRequestSigners).values(
        input.signers.map((s, i) => ({
          requestId: req!.id,
          workspaceId: membership.workspaceId,
          position: i + 1,
          name: s.name.trim(),
          email: s.email.trim().toLowerCase(),
          fields: (s.fields ?? DEFAULT_SIGN_FIELDS) as Array<Record<string, unknown>>,
        })),
      );
      await this.record(tx, req!, 'created', { actor, to: 'draft' });
      return req!;
    });
    if (!input.send) return this.view(membership, row, true);
    try {
      return await this.send(membership, row.id, actor);
    } catch (err) {
      // A create that asked to send and was REFUSED (no renderer, empty terms, a rate limit, ...) must leave nothing behind, or a client that
      // retries makes a draft each time. Only while it is still the untouched draft this call made; a request that did go out is never removed.
      await this.discardRefusedDraft(row);
      throw err;
    }
  }

  private async discardRefusedDraft(row: SignRequestRow): Promise<void> {
    await this.db.transaction(async (tx) => {
      const gone = await tx.delete(signRequests).where(and(eq(signRequests.id, row.id), eq(signRequests.status, 'draft'))).returning({ id: signRequests.id });
      if (gone.length === 0) return;
      await tx.delete(activityEvents).where(and(eq(activityEvents.workspaceId, row.workspaceId), eq(activityEvents.type, 'sign_request.created'), sql`${activityEvents.payload}->'object'->>'id' = ${row.id}`));
    });
  }

  private async validateOnSigned(databaseId: string, onSigned: CreateSignRequestInput['on_signed']): Promise<void> {
    if (!onSigned) return;
    const bad = (message: string) => new UnprocessableEntityException({ code: 'sign_on_signed_invalid', message });
    if (onSigned.status_field_id) {
      const f = await this.db.query.fields.findFirst({ where: and(eq(fields.id, onSigned.status_field_id), eq(fields.databaseId, databaseId), isNull(fields.deletedAt)) });
      if (!f || (f.type !== 'select' && f.type !== 'workflow')) throw bad('status_field_id must be a select field of this database');
      const opt = await this.db.query.selectOptions.findFirst({ where: and(eq(selectOptions.id, onSigned.status_option_id!), eq(selectOptions.fieldId, f.id)) });
      if (!opt) throw bad('status_option_id must be an option of that field');
    }
    if (onSigned.date_field_id) {
      const f = await this.db.query.fields.findFirst({ where: and(eq(fields.id, onSigned.date_field_id), eq(fields.databaseId, databaseId), isNull(fields.deletedAt)) });
      if (!f || f.type !== 'date') throw bad('date_field_id must be a date field of this database');
    }
  }

  /** Sending is limited so a stolen token or a runaway agent cannot turn StoryOS into a mailer. */
  private async assertSendBudget(workspaceId: string, userId: string | null): Promise<void> {
    const hourAgo = new Date(Date.now() - 3_600_000);
    const dayAgo = new Date(Date.now() - DAY_MS);
    if (userId) {
      const [{ n } = { n: 0 }] = await this.db.select({ n: sql<number>`count(*)::int` }).from(signRequests).where(and(eq(signRequests.workspaceId, workspaceId), eq(signRequests.createdBy, userId), gt(signRequests.sentAt, hourAgo)));
      if (n >= SEND_LIMIT_PER_USER_HOUR) throw codedException(429, 'sign_rate_limited', `You can send ${SEND_LIMIT_PER_USER_HOUR} sign requests an hour. Try again later.`, { limit: SEND_LIMIT_PER_USER_HOUR, window: 'hour', retry_after_seconds: 600 });
    }
    const [{ n: day } = { n: 0 }] = await this.db.select({ n: sql<number>`count(*)::int` }).from(signRequests).where(and(eq(signRequests.workspaceId, workspaceId), gt(signRequests.sentAt, dayAgo)));
    if (day >= SEND_LIMIT_PER_WORKSPACE_DAY) throw codedException(429, 'sign_rate_limited', `A workspace can send ${SEND_LIMIT_PER_WORKSPACE_DAY} sign requests a day.`, { limit: SEND_LIMIT_PER_WORKSPACE_DAY, window: 'day', retry_after_seconds: 3600 });
  }

  /** The sealed PDF is made by the PDF renderer; a request that could never be sealed is refused up front instead of failing at the last signature. */
  private async assertSealable(): Promise<void> {
    const status = await this.pdf.status();
    if (!status.available) {
      throw codedException(503, status.configured ? 'pdf_export_unavailable' : 'pdf_export_not_configured', status.configured ? 'The PDF renderer is not answering, so a signed copy cannot be made. Try again shortly.' : 'PDF export is not configured on this server, so a signed copy cannot be made. An operator must run the PDF renderer and set PDF_RENDERER_URL.');
    }
  }

  /** draft -> sent: takes the snapshot of the terms, starts the clock, invites the first signer (or everyone, when not in order). */
  async send(membership: Membership, id: string, actor: SignActor): Promise<SignRequestView> {
    const req = await this.loadFor(membership, id, 'editor');
    if (req.status !== 'draft') {
      throw codedException(409, 'sign_request_illegal_transition', `A sign request that is ${req.status} cannot be sent.`, { from: req.status, to: 'sent' });
    }
    await this.assertSealable();
    await this.assertSendBudget(req.workspaceId, actor.userId);
    if (req.dueDate && Date.parse(`${req.dueDate}T23:59:59.999Z`) <= Date.now()) throw codedException(422, 'sign_due_date_past', 'The due date is in the past.');

    const snapshot = await this.snapshotTerms(req);
    const expiresAt = req.dueDate ? new Date(`${req.dueDate}T23:59:59.999Z`) : new Date(Date.now() + DEFAULT_LIFETIME_DAYS * DAY_MS);
    const invited: SignerRow[] = [];
    let sent: SignRequestRow;
    try {
      sent = await this.db.transaction(async (tx) => {
        const row = await this.moveRequest(tx, req, 'sent', { ...snapshot, sentAt: new Date(), expiresAt });
        const signers = await tx.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, id)).orderBy(asc(signRequestSigners.position));
        const first = row.inOrder ? signers.slice(0, 1) : signers;
        for (const s of first) invited.push(await this.moveSigner(tx, s, 'sent', { invitedAt: new Date() }));
        await this.record(tx, row, 'sent', { actor, from: 'draft', to: 'sent', extra: { signers: signers.length } });
        return row;
      });
    } catch (err) {
      if (snapshot.termsStorageKey) await getStorage().delete(snapshot.termsStorageKey).catch(() => undefined);
      throw err;
    }
    await this.mailInvites(sent, invited, 'invite');
    return this.view(membership, sent, true);
  }

  private async snapshotTerms(req: SignRequestRow): Promise<Partial<typeof signRequests.$inferInsert>> {
    const record = await this.db.query.records.findFirst({ where: and(eq(records.id, req.recordId), isNull(records.deletedAt)), columns: { id: true, title: true, databaseId: true } });
    if (!record) throw new NotFoundException('Record not found');
    if (req.termsKind === 'record') {
      const doc = await this.db.query.documents.findFirst({ where: eq(documents.recordId, record.id), columns: { content: true } });
      const dbRow = await this.db.query.databases.findFirst({ where: eq(databases.id, record.databaseId), columns: { descriptionHidden: true } });
      const blocks = dbRow?.descriptionHidden ? [] : (doc?.content ?? []);
      if (!extractText(blocks).trim()) throw codedException(422, 'sign_terms_empty', 'The record has no description to sign. Write the terms in the description, or attach a PDF.');
      const snapshot = serializeRecordTerms(record.title, blocks);
      return { termsSnapshot: snapshot, termsHash: sha256Hex(snapshot) };
    }
    const att = req.termsAttachmentId ? await this.db.query.attachments.findFirst({ where: and(eq(attachments.id, req.termsAttachmentId), eq(attachments.recordId, record.id)) }) : null;
    if (!att) throw codedException(422, 'sign_terms_attachment_not_found', 'The attachment to sign is no longer on this record.');
    const chunks: Buffer[] = [];
    for await (const c of await getStorage().getStream(att.storageKey)) chunks.push(Buffer.from(c as Buffer));
    const bytes = Buffer.concat(chunks);
    let pages: number;
    try {
      if (bytes.subarray(0, 4).toString('latin1') !== '%PDF') throw new Error('not a pdf');
      pages = (await PDFDocument.load(bytes)).getPageCount();
    } catch {
      throw codedException(422, 'sign_terms_invalid_pdf', 'That file is not a PDF that can be signed (it may be damaged or password protected).');
    }
    const key = `sign-requests/${req.id}/terms.pdf`;
    await getStorage().put(key, bytes, 'application/pdf');
    return { termsStorageKey: key, termsFilename: att.filename, termsPages: pages, termsHash: sha256Hex(bytes) };
  }

  /* ---------------------------------------------------------------- mail */

  linkFor(signer: Pick<SignerRow, 'id' | 'tokenVersion'>): string {
    return `${env().WEB_URL.replace(/\/$/, '')}/sign/${mintSignerToken(signer.id, signer.tokenVersion)}`;
  }

  private async requesterContext(req: SignRequestRow): Promise<{ requesterName: string; workspaceName: string }> {
    const [ws] = await this.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, req.workspaceId));
    const [u] = req.createdBy ? await this.db.select({ name: user.name }).from(user).where(eq(user.id, req.createdBy)) : [];
    return { requesterName: u?.name ?? 'Someone', workspaceName: ws?.name ?? 'StoryOS' };
  }

  async mailInvites(req: SignRequestRow, signers: SignerRow[], stage: 'invite' | 'reminder'): Promise<void> {
    const ctx = await this.requesterContext(req);
    for (const s of signers) {
      this.email.send(
        { kind: 'sign-request', to: s.email, stage, recipientName: s.name, documentTitle: req.title, ...ctx, url: this.linkFor(s), ...(req.message ? { message: req.message } : {}), ...(req.dueDate ? { dueDate: req.dueDate } : {}), pages: req.termsPages ?? null },
        req.workspaceId,
      );
    }
  }

  /* ---------------------------------------------------------------- remind / revoke / reads */

  async remind(membership: Membership, id: string, signerId: string | undefined, actor: SignActor): Promise<SignRequestView> {
    const req = await this.loadFor(membership, id, 'editor');
    if (!OPEN_REQUEST_STATUSES.includes(req.status as SignRequestStatus)) {
      throw codedException(409, 'sign_request_not_open', `A sign request that is ${req.status} cannot be reminded.`, { status: req.status });
    }
    const all = await this.db.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, id));
    const targets = all.filter((s) => (signerId ? s.id === signerId : true) && ['sent', 'opened', 'verified'].includes(s.status));
    if (signerId && !all.some((s) => s.id === signerId)) throw new NotFoundException('Signer not found');
    if (targets.length === 0) throw codedException(409, 'sign_nobody_to_remind', 'Nobody is waiting to sign.');
    const now = Date.now();
    const tooSoon = targets.filter((s) => s.lastRemindedAt && now - s.lastRemindedAt.getTime() < REMIND_MIN_GAP_MS);
    if (tooSoon.length === targets.length) throw codedException(429, 'sign_rate_limited', 'This signer was reminded a moment ago.', { retry_after_seconds: Math.ceil(REMIND_MIN_GAP_MS / 1000) });
    const reminded: SignerRow[] = [];
    await this.db.transaction(async (tx) => {
      for (const s of targets.filter((t) => !tooSoon.includes(t))) {
        // A locked link is dead until the sender reminds: a new link (new version) and a clean slate.
        const patch: Partial<typeof signRequestSigners.$inferInsert> = { lastRemindedAt: new Date() };
        const reissue = s.lockedAt !== null;
        if (reissue) Object.assign(patch, { tokenVersion: s.tokenVersion + 1, lockedAt: null, codeFailures: 0, codeHash: null, codeExpiresAt: null, codeSentAt: null });
        const [row] = await tx.update(signRequestSigners).set(patch).where(and(eq(signRequestSigners.id, s.id), eq(signRequestSigners.status, s.status))).returning();
        if (!row) continue;
        reminded.push(row);
        await this.record(tx, req, reissue ? 'link_reissued' : 'reminded', { signer: row, actor });
      }
    });
    await this.mailInvites(req, reminded, 'reminder');
    return this.view(membership, req, true);
  }

  async revoke(membership: Membership, id: string, actor: SignActor): Promise<SignRequestView> {
    const req = await this.loadFor(membership, id, 'editor');
    const row = await this.db.transaction(async (tx) => {
      const moved = await this.moveRequest(tx, req, 'revoked');
      await this.record(tx, moved, 'revoked', { actor, from: req.status, to: 'revoked' });
      return moved;
    });
    return this.view(membership, row, true);
  }

  async get(membership: Membership, id: string): Promise<SignRequestView> {
    return this.view(membership, await this.loadFor(membership, id, 'viewer'), true);
  }

  async listForRecord(membership: Membership, databaseId: string, recordId: string): Promise<{ data: SignRequestView[] }> {
    if (membership.role === 'guest') throw new ForbiddenException('Guests cannot use sign requests');
    await this.recordsService.assertRecordAccess(membership, databaseId, recordId, 'viewer');
    const rows = await this.db.select().from(signRequests).where(and(eq(signRequests.recordId, recordId), eq(signRequests.workspaceId, membership.workspaceId))).orderBy(desc(signRequests.createdAt), desc(signRequests.id));
    const data: SignRequestView[] = [];
    for (const r of rows) data.push(await this.view(membership, await this.refresh(r), false));
    return { data };
  }

  /** The workspace-wide list: only requests whose record's database the caller can read. */
  async list(membership: Membership, q: SignRequestListQuery): Promise<SignRequestList> {
    if (membership.role === 'guest') throw new ForbiddenException('Guests cannot use sign requests');
    const conds = [eq(signRequests.workspaceId, membership.workspaceId)];
    if (q.record_id) conds.push(eq(signRequests.recordId, q.record_id));
    if (q.status) conds.push(eq(signRequests.status, q.status));
    if (q.signer_email) conds.push(sql`exists (select 1 from sign_request_signers s where s.request_id = ${signRequests.id} and s.email = ${q.signer_email.toLowerCase()})`);
    if (q.cursor) {
      const [at, cid] = q.cursor.split('|');
      const when = at ? new Date(at) : null;
      if (!when || Number.isNaN(when.getTime()) || !cid) throw new UnprocessableEntityException('Bad cursor');
      conds.push(sql`(${signRequests.createdAt}, ${signRequests.id}) < (${when.toISOString()}::timestamptz, ${cid}::uuid)`);
    }
    // Rows the caller may not read are dropped AFTER the fetch, so a page can be short: keep fetching until it is full.
    const readable = new Map<string, boolean>();
    const out: SignRequestView[] = [];
    let cursorRow: SignRequestRow | undefined;
    let exhausted = false;
    let lastSeen: SignRequestRow | undefined;
    while (out.length < q.limit && !exhausted) {
      const batchConds = lastSeen ? [...conds, sql`(${signRequests.createdAt}, ${signRequests.id}) < (${lastSeen.createdAt.toISOString()}::timestamptz, ${lastSeen.id}::uuid)`] : conds;
      const rows = await this.db.select().from(signRequests).where(and(...batchConds)).orderBy(desc(signRequests.createdAt), desc(signRequests.id)).limit(q.limit * 2);
      if (rows.length < q.limit * 2) exhausted = true;
      for (const r of rows) {
        lastSeen = r;
        if (!readable.has(r.databaseId)) {
          const db = await this.db.query.databases.findFirst({ where: and(eq(databases.id, r.databaseId), isNull(databases.deletedAt)), columns: { id: true, spaceId: true } });
          readable.set(r.databaseId, db ? (await this.access.effectiveForDatabase(membership, db)) !== null : false);
        }
        if (!readable.get(r.databaseId)) continue;
        const rec = await this.db.query.records.findFirst({ where: and(eq(records.id, r.recordId), isNull(records.deletedAt)), columns: { id: true } });
        if (!rec) continue;
        const fresh = await this.refresh(r);
        // A filter on status must still hold after a lazy move: the stored status was the one asked for, the fresh one may differ.
        if (q.status && fresh.status !== q.status) continue;
        out.push(await this.view(membership, fresh, false));
        cursorRow = r;
        if (out.length >= q.limit) break;
      }
    }
    const next = out.length >= q.limit && cursorRow && !(exhausted && lastSeen?.id === cursorRow.id) ? `${cursorRow.createdAt.toISOString()}|${cursorRow.id}` : null;
    return { data: out.map(({ timeline: _t, ...rest }) => rest), next_cursor: next };
  }

  /* ---------------------------------------------------------------- the view */

  async view(membership: Membership | null, req: SignRequestRow, withTimeline: boolean): Promise<SignRequestView> {
    const signers = await this.db.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, req.id)).orderBy(asc(signRequestSigners.position));
    const events = withTimeline ? await this.db.select().from(signRequestEvents).where(eq(signRequestEvents.requestId, req.id)).orderBy(asc(signRequestEvents.createdAt), asc(signRequestEvents.id)) : [];
    const [me] = membership ? await this.db.select({ email: user.email }).from(user).where(eq(user.id, membership.userId)) : [];
    const open = OPEN_REQUEST_STATUSES.includes(req.status as SignRequestStatus);
    // A link goes only to a person at a keyboard (a session), never to a token, an agent or an MCP client: it is the first of the two
    // things signing takes, and no tool may ever hold both.
    const humanCaller = currentActor()?.source === 'human';
    const signerView = (s: SignerRow): SignSignerView => ({
      id: s.id,
      position: s.position,
      name: s.name,
      email: s.email,
      status: s.status as SignSignerStatus,
      fields: s.fields as unknown as SignField[],
      invited_at: s.invitedAt?.toISOString() ?? null,
      opened_at: s.openedAt?.toISOString() ?? null,
      verified_at: s.verifiedAt?.toISOString() ?? null,
      signed_at: s.signedAt?.toISOString() ?? null,
      declined_at: s.declinedAt?.toISOString() ?? null,
      decline_note: s.declineNote,
      locked: s.lockedAt !== null,
      last_reminded_at: s.lastRemindedAt?.toISOString() ?? null,
      own_sign_url: open && humanCaller && me && me.email.toLowerCase() === s.email && ['sent', 'opened', 'verified'].includes(s.status) ? this.linkFor(s) : null,
    });
    return {
      id: req.id,
      workspace_id: req.workspaceId,
      database_id: req.databaseId,
      record_id: req.recordId,
      title: req.title,
      status: req.status as SignRequestStatus,
      in_order: req.inOrder,
      message: req.message,
      due_date: req.dueDate,
      expires_at: req.expiresAt?.toISOString() ?? null,
      terms: { kind: req.termsKind as 'record' | 'attachment', hash: req.termsHash, filename: req.termsFilename, pages: req.termsPages },
      on_signed: req.onSigned ?? null,
      signers: signers.map(signerView),
      void_reason: (req.voidReason as SignVoidReason | null) ?? null,
      seal_status: (req.sealStatus as SignRequestView['seal_status']) ?? null,
      sealed: req.sealStatus === 'sealed' && req.sealedHash ? { hash: req.sealedHash, size: req.sealedSize ?? 0, filename: req.sealedFilename ?? 'signed.pdf', attachment_id: req.sealedAttachmentId, download_path: `/workspaces/${req.workspaceId}/sign-requests/${req.id}/sealed` } : null,
      created_by: req.createdBy,
      created_at: req.createdAt.toISOString(),
      sent_at: req.sentAt?.toISOString() ?? null,
      completed_at: req.completedAt?.toISOString() ?? null,
      timeline: events.map((e) => ({ id: e.id, type: e.type, signer_id: e.signerId, actor_id: e.actorId, source: e.source, at: e.createdAt.toISOString() })),
    };
  }

  /* ---------------------------------------------------------------- invite the next signer / complete / seal */

  /** After a signature in an ordered request: the next person who has not been invited is invited. */
  async inviteNext(req: SignRequestRow): Promise<void> {
    if (!req.inOrder) return;
    const signers = await this.db.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, req.id)).orderBy(asc(signRequestSigners.position));
    const next = signers.find((s) => s.status !== 'signed');
    if (!next || next.status !== 'pending') return;
    const moved = await this.db.transaction(async (tx) => {
      const row = await this.moveSigner(tx, next, 'sent', { invitedAt: new Date() });
      await this.record(tx, req, 'sent', { signer: row, system: true, extra: { stage: 'next_in_order' } });
      return row;
    });
    await this.mailInvites(req, [moved], 'invite');
  }

  /** The last signature landed (the signer service moved the request to `signed` and set `seal_status = 'pending'`): the record, then the seal. */
  async afterCompleted(req: SignRequestRow): Promise<void> {
    await this.applyOnSigned(req);
    this.spawn(this.seal(req.id));
  }

  private async applyOnSigned(req: SignRequestRow): Promise<void> {
    const m = req.onSigned;
    if (!m || (!m.status_field_id && !m.date_field_id)) return;
    const defs = await this.db.select({ id: fields.id, apiName: fields.apiName }).from(fields).where(and(eq(fields.databaseId, req.databaseId), isNull(fields.deletedAt), inArray(fields.id, [m.status_field_id, m.date_field_id].filter((x): x is string => !!x))));
    const apiName = new Map(defs.map((d) => [d.id, d.apiName]));
    const values: Record<string, unknown> = {};
    if (m.status_field_id && m.status_option_id && apiName.has(m.status_field_id)) values[apiName.get(m.status_field_id)!] = m.status_option_id;
    if (m.date_field_id && apiName.has(m.date_field_id)) values[apiName.get(m.date_field_id)!] = new Date().toISOString().slice(0, 10);
    if (Object.keys(values).length === 0) return;
    try {
      // Written as the member who sent the request, tagged `automation`: the sender did not type it and the signer is no member.
      await this.recordsService.update(req.workspaceId, req.databaseId, req.recordId, values, req.createdBy, 0, 'automation');
      await this.log_(this.db, req, 'record_updated', { actor: { userId: req.createdBy, source: 'automation' } });
    } catch (err) {
      this.log.warn(`sign request ${req.id}: could not update the record after signing: ${(err as Error).message}`);
      await this.log_(this.db, req, 'record_update_failed', { actor: { userId: null, source: null } });
    }
  }

  /** Retry sealing a request whose seal failed. */
  async retrySeal(membership: Membership, id: string, actor: SignActor): Promise<SignRequestView> {
    const req = await this.loadFor(membership, id, 'editor');
    if (req.status !== 'signed' || req.sealStatus !== 'failed') {
      throw codedException(409, 'sign_request_not_sealable', 'Only a signed request whose sealed copy failed can be sealed again.', { status: req.status, seal_status: req.sealStatus });
    }
    await this.assertSealable();
    await this.log_(this.db, req, 'seal_retried', { actor });
    await this.seal(req.id);
    return this.view(membership, (await this.rowFor(req.workspaceId, req.id)), true);
  }

  /** Builds the sealed PDF: the terms, the signatures, the certificate. Stored under its own key AND attached to the record. */
  async seal(id: string): Promise<void> {
    const claimed = await this.db
      .update(signRequests)
      .set({ sealStatus: 'sealing' })
      .where(and(eq(signRequests.id, id), eq(signRequests.status, 'signed'), inArray(signRequests.sealStatus, ['pending', 'failed'])))
      .returning();
    const req = claimed[0];
    if (!req) return;
    const signers = await this.db.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, id)).orderBy(asc(signRequestSigners.position));
    try {
      if (!req.termsHash) throw new Error('no terms hash');
      const termsPdf = await this.termsPdf(req);
      const certSigners: CertificateSigner[] = [];
      for (const s of signers) {
        let image: string | null = null;
        if (s.signatureImageKey) {
          const chunks: Buffer[] = [];
          for await (const c of await getStorage().getStream(s.signatureImageKey)) chunks.push(Buffer.from(c as Buffer));
          image = `data:image/png;base64,${Buffer.concat(chunks).toString('base64')}`;
        }
        certSigners.push({ name: s.name, email: s.email, status: s.status, openedAt: s.openedAt, codeSentAt: s.codeSentAt, verifiedAt: s.verifiedAt, signedAt: s.signedAt, declinedAt: s.declinedAt, signatureKind: s.signatureKind, signatureText: s.signatureText, signatureImage: image, signedDate: s.signedDate, agreed: s.agreed, fieldValues: s.fieldValues, fields: s.fields as unknown as SignField[], ip: s.ip, userAgent: s.userAgent });
      }
      const [ws] = await this.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, req.workspaceId));
      const certPdf = await this.pdf.render(certificateHtml({ title: req.title, workspaceName: ws?.name ?? '', requestId: req.id, termsHash: req.termsHash, termsKind: req.termsKind as 'record' | 'attachment', sentAt: req.sentAt, completedAt: req.completedAt, signers: certSigners }));
      const merged = await PDFDocument.create();
      for (const part of [termsPdf, certPdf]) {
        const doc = await PDFDocument.load(part);
        for (const page of await merged.copyPages(doc, doc.getPageIndices())) merged.addPage(page);
      }
      const bytes = Buffer.from(await merged.save());
      const filename = `${req.title.replace(/[^\w .-]+/g, '_').slice(0, 80) || 'document'} (signed).pdf`;
      const key = `sign-requests/${req.id}/sealed.pdf`;
      await getStorage().put(key, bytes, 'application/pdf');
      const att = await this.attachmentsService.upload(req.workspaceId, req.recordId, { filename, mime: 'application/pdf', data: bytes }, req.createdBy, undefined, 'automation');
      const [done] = await this.db.update(signRequests).set({ sealStatus: 'sealed', sealedStorageKey: key, sealedHash: sha256Hex(bytes), sealedSize: bytes.length, sealedFilename: filename, sealedAttachmentId: att.id }).where(eq(signRequests.id, id)).returning();
      await this.record(this.db, done!, 'sealed', { system: true });
      await this.mailCompleted(done!, signers, bytes, filename);
    } catch (err) {
      this.log.error(`sealing sign request ${id} failed: ${(err as Error).message}`);
      await this.db.update(signRequests).set({ sealStatus: 'failed' }).where(eq(signRequests.id, id));
      await this.record(this.db, req, 'seal_failed', { system: true, extra: { code: (err as { response?: { code?: string } }).response?.code ?? 'seal_error' } });
    }
  }

  private async termsPdf(req: SignRequestRow): Promise<Buffer> {
    if (req.termsKind === 'attachment') {
      if (!req.termsStorageKey) throw new Error('terms copy missing');
      const chunks: Buffer[] = [];
      for await (const c of await getStorage().getStream(req.termsStorageKey)) chunks.push(Buffer.from(c as Buffer));
      const bytes = Buffer.concat(chunks);
      // What goes into the seal must be what was hashed at send.
      if (sha256Hex(bytes) !== req.termsHash) throw new Error('terms copy does not match its hash');
      return bytes;
    }
    if (!req.termsSnapshot) throw new Error('terms snapshot missing');
    if (sha256Hex(req.termsSnapshot) !== req.termsHash) throw new Error('terms snapshot does not match its hash');
    const { title, blocks } = parseRecordTerms(req.termsSnapshot);
    return (await renderBlocksToPdf({ db: this.db, pdf: this.pdf }, { workspaceId: req.workspaceId, title, blocks })).pdf;
  }

  private async mailCompleted(req: SignRequestRow, signers: SignerRow[], bytes: Buffer, filename: string): Promise<void> {
    const ctx = await this.requesterContext(req);
    const attachment = { filename, content: bytes, contentType: 'application/pdf' };
    for (const s of signers) {
      this.email.send({ kind: 'sign-request', to: s.email, stage: 'completed', recipientName: s.name, documentTitle: req.title, ...ctx, attachments: [attachment] }, req.workspaceId);
    }
    if (req.createdBy) {
      const [u] = await this.db.select({ email: user.email, name: user.name }).from(user).where(eq(user.id, req.createdBy));
      if (u && !signers.some((s) => s.email === u.email.toLowerCase())) {
        this.email.send({ kind: 'sign-request', to: u.email, stage: 'completed', recipientName: u.name, documentTitle: req.title, ...ctx, url: `${env().WEB_URL.replace(/\/$/, '')}/r/${req.recordId}`, attachments: [attachment] }, req.workspaceId);
      }
    }
  }

  /** The sender-side download of the sealed PDF. */
  async sealedFor(membership: Membership, id: string): Promise<{ stream: NodeJS.ReadableStream; filename: string; size: number }> {
    const req = await this.loadFor(membership, id, 'viewer');
    return this.sealedStream(req);
  }

  async sealedStream(req: SignRequestRow) {
    if (req.sealStatus !== 'sealed' || !req.sealedStorageKey) throw new NotFoundException('The signed copy is not ready');
    return { stream: await getStorage().getStream(req.sealedStorageKey), filename: req.sealedFilename ?? 'signed.pdf', size: req.sealedSize ?? 0 };
  }

  /** Mail to the sender: someone declined. */
  async mailDeclined(req: SignRequestRow, signer: SignerRow): Promise<void> {
    if (!req.createdBy) return;
    const [u] = await this.db.select({ email: user.email, name: user.name }).from(user).where(eq(user.id, req.createdBy));
    if (!u) return;
    const ctx = await this.requesterContext(req);
    this.email.send({ kind: 'sign-request', to: u.email, stage: 'declined', recipientName: u.name, documentTitle: req.title, ...ctx, declinedBy: signer.name, ...(signer.declineNote ? { note: signer.declineNote } : {}), url: `${env().WEB_URL.replace(/\/$/, '')}/r/${req.recordId}` }, req.workspaceId);
  }

  /* ---------------------------------------------------------------- erasure (GDPR) */

  /** Everything a person left on sign requests in a workspace, for the export of their data. Signer data only: no member's own request is a person's data here. */
  async exportForEmail(workspaceId: string, email: string) {
    const signers = await this.db.select().from(signRequestSigners).where(and(eq(signRequestSigners.workspaceId, workspaceId), eq(signRequestSigners.email, email.toLowerCase())));
    const out = [];
    for (const s of signers) {
      const req = await this.db.query.signRequests.findFirst({ where: eq(signRequests.id, s.requestId) });
      out.push({ request_id: s.requestId, title: req?.title ?? null, name: s.name, email: s.email, status: s.status, opened_at: s.openedAt, verified_at: s.verifiedAt, signed_at: s.signedAt, declined_at: s.declinedAt, decline_note: s.declineNote, signature_kind: s.signatureKind, signature_text: s.signatureText, signed_date: s.signedDate, agreed: s.agreed, field_values: s.fieldValues, ip: s.ip, user_agent: s.userAgent });
    }
    return out;
  }

  /**
   * Erases a person's signer data: name, email, signature, answers, IP, device, decline note, and their timeline rows' network data.
   * What stays: the SEALED PDF (it is the record owner's document, a legal-hold copy, and it was mailed to the parties), the
   * request's own state and hashes, and the audit log's id-only entries. A request still open is revoked first, so no dead person
   * can be asked to sign.
   */
  async eraseForEmail(workspaceId: string, email: string): Promise<{ signers: number }> {
    const lower = email.toLowerCase();
    const signers = await this.db.select().from(signRequestSigners).where(and(eq(signRequestSigners.workspaceId, workspaceId), eq(signRequestSigners.email, lower)));
    for (const s of signers) {
      const req = await this.db.query.signRequests.findFirst({ where: eq(signRequests.id, s.requestId) });
      if (req && OPEN_REQUEST_STATUSES.includes(req.status as SignRequestStatus)) {
        await this.db.transaction(async (tx) => {
          const moved = await this.moveRequest(tx, req, 'revoked');
          await this.record(tx, moved, 'revoked', { system: true, from: req.status, to: 'revoked', extra: { reason: 'signer_erased' } });
        }).catch(() => undefined);
      }
      if (s.signatureImageKey) await getStorage().delete(s.signatureImageKey).catch(() => undefined);
      await this.db
        .update(signRequestSigners)
        .set({ name: 'Erased', email: `erased+${s.id}@invalid`, signatureText: null, signatureImageKey: null, fieldValues: null, ip: null, userAgent: null, declineNote: null, codeHash: null, codeExpiresAt: null, tokenVersion: s.tokenVersion + 1, lockedAt: new Date() })
        .where(eq(signRequestSigners.id, s.id));
      await this.db.update(signRequestEvents).set({ ip: null, userAgent: null }).where(eq(signRequestEvents.signerId, s.id));
      if (req) await this.record(this.db, req, 'erased', { system: true, signer: { id: s.id, name: 'Erased' } });
    }
    return { signers: signers.length };
  }

  /** CODE_TTL as the schema exports it, re-exported so the signer service and tests share one number. */
  static readonly CODE_TTL_MINUTES = SIGN_CODE_TTL_MINUTES;
}

