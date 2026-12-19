import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { SIGN_COMPLETED_LINK_DAYS, SIGN_CODE_MAX_ATTEMPTS, SIGN_CODE_TTL_MINUTES, SIGN_CODE_LENGTH, SIGN_MAX_SIGNATURE_BYTES, SIGN_SESSION_MINUTES } from '@storyos/schemas';
import type { SignDeclineInput, SignField, SignSubmitInput, SignerPage, SignerSession, SignSignerStatus } from '@storyos/schemas';
import { getStorage } from '../attachments/storage';
import { codedException } from '../common/coded-exception';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { signRequestEvents, signRequestSigners, signRequests, user, workspaces } from '../db/schema';
import { EmailService } from '../mail/email.service';
import { portalDeadLink } from '../portal/portal-dead-link';
import { SignRequestsService } from './sign-requests.service';
import type { SignRequestRow, SignerRow } from './sign-requests.service';
import { OPEN_REQUEST_STATUSES } from './sign-request-state';
import { codeMatches, hashSignCode, mintSignerSession, newSignCode, parseSignerSession, parseSignerToken } from './sign-token';
import { maskEmail, parseRecordTerms, textFieldKey } from './sign-terms';

/** Where a signer's call came from. Stored on the signer row and the request's timeline, and nowhere else. */
export interface SignCaller {
  ip: string | null;
  userAgent: string | null;
}

const CODE_RESEND_MIN_GAP_MS = 30_000;
const CODE_MAX_PER_HOUR = 5;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Open from completion for `SIGN_COMPLETED_LINK_DAYS` days: day 29 is inside, day 31 is gone. */
export function downloadWindowOpen(req: { completedAt: Date | null }, now: number): boolean {
  return !!req.completedAt && now < req.completedAt.getTime() + SIGN_COMPLETED_LINK_DAYS * 86_400_000;
}

/**
 * Ticket #1439 - the signer's side. Nobody here has an account: the link is the only credential, and a link alone signs NOTHING.
 *
 *   link     opens the page. Shows who is asking and what it is called, not the terms.
 *   code     proves the inbox. Five wrong guesses lock the link (the sender's reminder issues a new one).
 *   session  what a right code buys, for 30 minutes, tied to the link's version: reading the terms, signing, declining, downloading.
 *
 * Every way a link can be dead (unknown, tampered, rotated, revoked, expired, voided, declined, not yet invited) is the SAME 404 as a
 * dead portal link, so a link is no oracle for what exists. The one deliberate exception is a LOCKED link, which says 423: the
 * signer holding it has to be told to ask the sender, and the lock is not a secret from the person who locked it.
 */
@Injectable()
export class SignSignerService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly requests: SignRequestsService,
    private readonly email: EmailService,
  ) {}

  /** Link -> the signer and its request, or the dead-link 404. Runs the lazy expiry and void checks first. */
  /**
   * The link, as the request stands now. After completion (Otto's ruling on ticket #1439) a signer's link is DOWNLOAD-ONLY for the
   * sealed copy and lives 30 days from `completed_at`: the callers that serve the code step and the download pass `completed: 'allow'`,
   * every other action (read the terms, sign, decline) leaves it out and meets the same dead-link 404 as a revoked request.
   */
  async resolve(token: string, opts: { completed?: 'allow' | 'refuse' } = {}): Promise<{ signer: SignerRow; req: SignRequestRow }> {
    const parsed = parseSignerToken(token);
    if (!parsed) throw portalDeadLink();
    const signer = await this.db.query.signRequestSigners.findFirst({ where: eq(signRequestSigners.id, parsed.signerId) });
    if (!signer || signer.tokenVersion !== parsed.tokenVersion) throw portalDeadLink();
    const stored = await this.db.query.signRequests.findFirst({ where: eq(signRequests.id, signer.requestId) });
    if (!stored) throw portalDeadLink();
    const req = await this.requests.refresh(stored);
    const open = OPEN_REQUEST_STATUSES.includes(req.status as never);
    const done = req.status === 'signed' && signer.status === 'signed' && downloadWindowOpen(req, Date.now());
    if (!open && !(done && opts.completed === 'allow')) throw portalDeadLink();
    // Not yet invited (an ordered request, an earlier signer still to go) is not a link anyone was given.
    if (signer.status === 'pending') throw portalDeadLink();
    if (signer.status === 'declined') throw portalDeadLink();
    return { signer, req };
  }

  private sessionOk(signer: SignerRow, session: string | undefined): boolean {
    if (!session) return false;
    const s = parseSignerSession(session, Date.now());
    return !!s && s.signerId === signer.id && s.tokenVersion === signer.tokenVersion;
  }

  /** A call that needs the code to have been entered. 401 (not 404): the link is real, the proof is missing. */
  private requireSession(signer: SignerRow, session: string | undefined): void {
    if (!this.sessionOk(signer, session)) throw codedException(401, 'sign_code_required', 'Confirm the code from your email first.');
  }

  private assertNotLocked(signer: SignerRow): void {
    if (signer.lockedAt) throw codedException(423, 'sign_link_locked', 'Too many wrong codes. This link is locked: ask the sender to send you a new one.');
  }

  /* ---------------------------------------------------------------- the page */

  async page(token: string, session: string | undefined, caller: SignCaller): Promise<SignerPage> {
    const resolved = await this.resolve(token, { completed: 'allow' });
    const req = resolved.req;
    let signer = resolved.signer;
    if (signer.status === 'sent') {
      signer = await this.db.transaction(async (tx) => {
        const moved = await this.requests.moveSigner(tx, signer, 'opened', { openedAt: new Date(), ip: caller.ip, userAgent: caller.userAgent?.slice(0, 300) ?? null });
        await this.requests.record(tx, req, 'opened', { signer: moved, system: true, ip: caller.ip, userAgent: caller.userAgent });
        return moved;
      }).catch(async () => (await this.db.query.signRequestSigners.findFirst({ where: eq(signRequestSigners.id, signer.id) })) ?? signer);
    }
    const [ws] = await this.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, req.workspaceId));
    const [sender] = req.createdBy ? await this.db.select({ name: user.name }).from(user).where(eq(user.id, req.createdBy)) : [];
    const verified = this.sessionOk(signer, session);
    const all = verified ? await this.db.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, req.id)).orderBy(asc(signRequestSigners.position)) : null;
    const stage: SignerPage['stage'] = signer.status === 'signed' ? 'done' : verified && signer.status === 'verified' ? 'sign' : 'code';
    const downloadUntil = req.status === 'signed' && req.completedAt ? new Date(req.completedAt.getTime() + SIGN_COMPLETED_LINK_DAYS * 86_400_000).toISOString() : null;
    return {
      stage,
      request: { title: req.title, workspace_name: ws?.name ?? '', requested_by: sender?.name ?? null, message: req.message, due_date: req.dueDate, in_order: req.inOrder, complete: req.status === 'signed' },
      download_until: signer.status === 'signed' ? downloadUntil : null,
      signer: { name: signer.name, email_masked: maskEmail(signer.email), status: signer.status as SignSignerStatus, fields: signer.fields as unknown as SignField[], signed_at: signer.signedAt?.toISOString() ?? null },
      code: { length: SIGN_CODE_LENGTH, ttl_minutes: SIGN_CODE_TTL_MINUTES, max_attempts: SIGN_CODE_MAX_ATTEMPTS, locked: signer.lockedAt !== null },
      others: all ? all.filter((s) => s.id !== signer.id).map((s) => ({ name: s.name, status: s.status as SignSignerStatus })) : null,
    };
  }

  /* ---------------------------------------------------------------- the code */

  async requestCode(token: string, caller: SignCaller): Promise<{ sent: true; ttl_minutes: number; resend_after_seconds: number }> {
    const { signer, req } = await this.resolve(token, { completed: 'allow' });
    this.assertNotLocked(signer);
    const now = Date.now();
    if (signer.codeSentAt && now - signer.codeSentAt.getTime() < CODE_RESEND_MIN_GAP_MS) {
      throw codedException(429, 'sign_rate_limited', 'A code was just sent. Wait a moment before asking for another.', { retry_after_seconds: Math.ceil((CODE_RESEND_MIN_GAP_MS - (now - signer.codeSentAt.getTime())) / 1000) });
    }
    const [{ n } = { n: 0 }] = await this.db.select({ n: sql<number>`count(*)::int` }).from(signRequestEvents).where(and(eq(signRequestEvents.signerId, signer.id), eq(signRequestEvents.type, 'code_sent'), gt(signRequestEvents.createdAt, new Date(now - 3_600_000))));
    if (n >= CODE_MAX_PER_HOUR) throw codedException(429, 'sign_rate_limited', 'Too many codes were sent for this link. Try again in an hour.', { retry_after_seconds: 3600 });

    const code = newSignCode();
    // The claim is a guarded UPDATE: two parallel requests for a code cannot both pass the 30 second gap.
    const claimed = await this.db
      .update(signRequestSigners)
      .set({ codeHash: hashSignCode(signer.id, code), codeExpiresAt: new Date(now + SIGN_CODE_TTL_MINUTES * 60_000), codeSentAt: new Date(now) })
      .where(and(eq(signRequestSigners.id, signer.id), eq(signRequestSigners.tokenVersion, signer.tokenVersion), sql`${signRequestSigners.lockedAt} is null`, signer.codeSentAt ? eq(signRequestSigners.codeSentAt, signer.codeSentAt) : sql`${signRequestSigners.codeSentAt} is null`))
      .returning({ id: signRequestSigners.id });
    if (claimed.length === 0) throw codedException(429, 'sign_rate_limited', 'A code was just sent. Wait a moment before asking for another.', { retry_after_seconds: 30 });
    await this.requests.log_(this.db, req, 'code_sent', { signerId: signer.id, ip: caller.ip, userAgent: caller.userAgent });
    const [ws] = await this.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, req.workspaceId));
    const [sender] = req.createdBy ? await this.db.select({ name: user.name }).from(user).where(eq(user.id, req.createdBy)) : [];
    this.email.send({ kind: 'sign-request', to: signer.email, stage: 'code', recipientName: signer.name, documentTitle: req.title, requesterName: sender?.name ?? 'Someone', workspaceName: ws?.name ?? 'StoryOS', code, codeMinutes: SIGN_CODE_TTL_MINUTES }, req.workspaceId);
    return { sent: true, ttl_minutes: SIGN_CODE_TTL_MINUTES, resend_after_seconds: CODE_RESEND_MIN_GAP_MS / 1000 };
  }

  async verifyCode(token: string, code: string, caller: SignCaller): Promise<SignerSession> {
    const { signer, req } = await this.resolve(token, { completed: 'allow' });
    this.assertNotLocked(signer);
    if (!signer.codeHash || !signer.codeExpiresAt || signer.codeExpiresAt.getTime() <= Date.now()) {
      throw codedException(422, 'sign_code_expired', 'That code has expired. Ask for a new one.');
    }
    // RESERVE the attempt before comparing: the counter moves in one guarded UPDATE, so parallel guesses cannot beat the limit by
    // all reading "0 failures" at once. A right code gives its attempt back below.
    const reserved = await this.db
      .update(signRequestSigners)
      .set({ codeFailures: sql`${signRequestSigners.codeFailures} + 1` })
      .where(and(eq(signRequestSigners.id, signer.id), eq(signRequestSigners.tokenVersion, signer.tokenVersion), sql`${signRequestSigners.lockedAt} is null`, sql`${signRequestSigners.codeFailures} < ${SIGN_CODE_MAX_ATTEMPTS}`))
      .returning({ failures: signRequestSigners.codeFailures });
    if (reserved.length === 0) throw codedException(423, 'sign_link_locked', 'Too many wrong codes. This link is locked: ask the sender to send you a new one.');
    const failures = reserved[0]!.failures;

    if (!codeMatches(signer.id, code, signer.codeHash)) {
      await this.requests.log_(this.db, req, 'code_failed', { signerId: signer.id, ip: caller.ip, userAgent: caller.userAgent });
      if (failures >= SIGN_CODE_MAX_ATTEMPTS) {
        await this.db.update(signRequestSigners).set({ lockedAt: new Date(), codeHash: null, codeExpiresAt: null }).where(eq(signRequestSigners.id, signer.id));
        await this.db.transaction((tx) => this.requests.record(tx, req, 'locked', { signer, system: true, ip: caller.ip, userAgent: caller.userAgent }));
        throw codedException(423, 'sign_link_locked', 'Too many wrong codes. This link is locked: ask the sender to send you a new one.');
      }
      throw codedException(422, 'sign_code_invalid', 'That code is not right.', { attempts_left: SIGN_CODE_MAX_ATTEMPTS - failures });
    }

    // Right: the code is spent (one use), the attempt is given back, the signer is verified.
    const verifiedSigner = await this.db.transaction(async (tx) => {
      const [fresh] = await tx.update(signRequestSigners).set({ codeHash: null, codeExpiresAt: null, codeFailures: sql`greatest(${signRequestSigners.codeFailures} - 1, 0)` }).where(and(eq(signRequestSigners.id, signer.id), eq(signRequestSigners.codeHash, signer.codeHash!))).returning();
      if (!fresh) throw codedException(422, 'sign_code_expired', 'That code has already been used. Ask for a new one.');
      // A signer who already signed only proves the inbox again (to download the copy): nothing about their signature moves.
      const moved = fresh.status === 'verified' || fresh.status === 'signed' ? fresh : await this.requests.moveSigner(tx, fresh, 'verified', { verifiedAt: new Date(), ip: caller.ip, userAgent: caller.userAgent?.slice(0, 300) ?? null });
      await this.requests.record(tx, req, 'verified', { signer: moved, system: true, ip: caller.ip, userAgent: caller.userAgent });
      return moved;
    });
    const expires = Date.now() + SIGN_SESSION_MINUTES * 60_000;
    return { session: mintSignerSession(verifiedSigner.id, verifiedSigner.tokenVersion, expires), expires_at: new Date(expires).toISOString() };
  }

  /* ---------------------------------------------------------------- the terms (session) */

  async document(token: string, session: string | undefined) {
    const { signer, req } = await this.resolve(token);
    this.requireSession(signer, session);
    if (req.termsKind === 'attachment') return { kind: 'attachment' as const, title: req.title, blocks: null, file: { filename: req.termsFilename, pages: req.termsPages, path: 'document/file' }, hash: req.termsHash };
    const terms = parseRecordTerms(req.termsSnapshot ?? '{}');
    return { kind: 'record' as const, title: terms.title || req.title, blocks: terms.blocks, file: null, hash: req.termsHash };
  }

  async documentFile(token: string, session: string | undefined) {
    const { signer, req } = await this.resolve(token);
    this.requireSession(signer, session);
    if (req.termsKind !== 'attachment' || !req.termsStorageKey) throw portalDeadLink();
    return { stream: await getStorage().getStream(req.termsStorageKey), filename: req.termsFilename ?? 'document.pdf' };
  }

  async sealed(token: string, session: string | undefined) {
    const { signer, req } = await this.resolve(token, { completed: 'allow' });
    this.requireSession(signer, session);
    if (req.status !== 'signed') throw portalDeadLink();
    return this.requests.sealedStream(req);
  }

  /* ---------------------------------------------------------------- sign / decline */

  async sign(token: string, session: string | undefined, body: SignSubmitInput, caller: SignCaller): Promise<SignerPage> {
    const { signer, req } = await this.resolve(token);
    this.assertNotLocked(signer);
    this.requireSession(signer, session);
    if (signer.status !== 'verified') throw codedException(409, 'sign_signer_illegal_transition', `A signer who is ${signer.status} cannot sign.`, { from: signer.status, to: 'signed' });
    // An ordered request: nobody signs before everyone ahead of them has.
    if (req.inOrder) {
      const earlier = await this.db.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, req.id)).orderBy(asc(signRequestSigners.position));
      if (earlier.some((s) => s.position < signer.position && s.status !== 'signed')) throw portalDeadLink();
    }
    const fields = signer.fields as unknown as SignField[];
    const issues: string[] = [];
    const patch: Partial<typeof signRequestSigners.$inferInsert> = { agreed: null };

    const sigField = fields.some((f) => f.type === 'signature');
    let imageKey: string | null = null;
    let imageBytes: Buffer | null = null;
    if (sigField) {
      if (!body.signature) issues.push('signature is required');
      else if (body.signature.kind === 'typed') Object.assign(patch, { signatureKind: 'typed', signatureText: body.signature.text });
      else {
        const m = /^data:image\/png;base64,(.+)$/.exec(body.signature.image);
        const bytes = m ? Buffer.from(m[1]!, 'base64') : null;
        if (!bytes || bytes.length === 0 || bytes.length > SIGN_MAX_SIGNATURE_BYTES || !bytes.subarray(0, 8).equals(PNG_MAGIC)) issues.push('the drawn signature must be a PNG image of at most 256 KB');
        else {
          try {
            const meta = await sharp(bytes).metadata();
            if (meta.format !== 'png' || !meta.width || !meta.height || meta.width > 2000 || meta.height > 1000) throw new Error('size');
            imageBytes = bytes;
            imageKey = `sign-requests/${req.id}/signatures/${signer.id}.png`;
            Object.assign(patch, { signatureKind: 'drawn', signatureImageKey: imageKey });
          } catch {
            issues.push('the drawn signature must be a PNG image of at most 2000 x 1000 pixels');
          }
        }
      }
    } else if (body.signature) issues.push('this signer has no signature field');

    const dateField = fields.find((f) => f.type === 'date');
    const today = new Date().toISOString().slice(0, 10);
    if (dateField && dateField.type === 'date') {
      if (dateField.mode === 'pick') {
        if (!body.date) issues.push('date is required');
        else if (body.date > today) issues.push('the date cannot be in the future');
        else patch.signedDate = body.date;
      } else patch.signedDate = today;
    } else if (body.date) issues.push('this signer has no date field');

    if (fields.some((f) => f.type === 'agree')) {
      if (body.agree !== true) issues.push('you must agree to sign electronically');
      patch.agreed = true;
    } else if (body.agree !== undefined) issues.push('this signer has no agree field');

    const textFields = fields.filter((f): f is Extract<SignField, { type: 'text' }> => f.type === 'text');
    const known = new Set(textFields.map((f) => textFieldKey(f)));
    const values: Record<string, string> = {};
    for (const key of Object.keys(body.values)) if (!known.has(key)) issues.push(`unknown field "${key}"`);
    for (const f of textFields) {
      const k = textFieldKey(f);
      const v = (body.values[k] ?? '').trim();
      if (!v && f.required) issues.push(`${f.label} is required`);
      if (v) values[k] = v;
    }
    patch.fieldValues = values;
    if (issues.length) throw codedException(422, 'sign_invalid', `Cannot sign yet: ${issues.join('; ')}.`, { issues });

    if (imageKey && imageBytes) await getStorage().put(imageKey, imageBytes, 'image/png');
    let completed: SignRequestRow | null;
    try {
      completed = await this.db.transaction(async (tx) => {
        // The request row is locked for the signature: two last signers arriving together cannot both think they are not last.
        const [locked] = await tx.select().from(signRequests).where(eq(signRequests.id, req.id)).for('update');
        if (!locked || !OPEN_REQUEST_STATUSES.includes(locked.status as never)) throw portalDeadLink();
        const moved = await this.requests.moveSigner(tx, signer, 'signed', { ...patch, signedAt: new Date(), ip: caller.ip, userAgent: caller.userAgent?.slice(0, 300) ?? null, codeHash: null });
        const everyone = await tx.select({ status: signRequestSigners.status }).from(signRequestSigners).where(eq(signRequestSigners.requestId, req.id));
        const allSigned = everyone.every((s) => s.status === 'signed');
        await this.requests.record(tx, req, 'signed', { signer: moved, system: true, ip: caller.ip, userAgent: caller.userAgent });
        if (allSigned) {
          const row = await this.requests.moveRequest(tx, locked, 'signed', { completedAt: new Date(), sealStatus: 'pending' });
          const signedNames = (await tx.select({ id: signRequestSigners.id, name: signRequestSigners.name, signedAt: signRequestSigners.signedAt }).from(signRequestSigners).where(eq(signRequestSigners.requestId, req.id)).orderBy(asc(signRequestSigners.position)));
          // Ticket #1439 ruling: the record update that follows is written as the sender (source automation), so THIS entry is where a reader
          // learns who signed and when it finished.
          await this.requests.record(tx, row, 'completed', { system: true, from: locked.status, to: 'signed', extra: { completed_at: row.completedAt?.toISOString() ?? null, signers: signedNames.map((n) => ({ id: n.id, name: n.name, signed_at: n.signedAt?.toISOString() ?? null })) } });
          return row;
        }
        if (locked.status === 'sent') await this.requests.moveRequest(tx, locked, 'partly_signed');
        return null;
      });
    } catch (err) {
      if (imageKey) await getStorage().delete(imageKey).catch(() => undefined);
      throw err;
    }
    if (completed) await this.requests.afterCompleted(completed);
    else await this.requests.inviteNext(req);
    return this.page(token, session, caller);
  }

  async decline(token: string, session: string | undefined, body: SignDeclineInput, caller: SignCaller): Promise<{ declined: true }> {
    const { signer, req } = await this.resolve(token);
    this.assertNotLocked(signer);
    this.requireSession(signer, session);
    if (signer.status !== 'verified') throw codedException(409, 'sign_signer_illegal_transition', `A signer who is ${signer.status} cannot decline.`, { from: signer.status, to: 'declined' });
    const { row, request } = await this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(signRequests).where(eq(signRequests.id, req.id)).for('update');
      if (!locked || !OPEN_REQUEST_STATUSES.includes(locked.status as never)) throw portalDeadLink();
      const moved = await this.requests.moveSigner(tx, signer, 'declined', { declinedAt: new Date(), declineNote: body.note ?? null, ip: caller.ip, userAgent: caller.userAgent?.slice(0, 300) ?? null, codeHash: null });
      const request = await this.requests.moveRequest(tx, locked, 'declined');
      await this.requests.record(tx, request, 'declined', { signer: moved, system: true, from: locked.status, to: 'declined', ip: caller.ip, userAgent: caller.userAgent });
      return { row: moved, request };
    });
    await this.requests.mailDeclined(request, row);
    return { declined: true };
  }
}
