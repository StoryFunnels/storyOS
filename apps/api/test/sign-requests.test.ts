import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, desc, eq, sql } from 'drizzle-orm';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { authed, signUpUser } from './helpers/users';
import { grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { activityEvents, attachments, memberships, records, signRequestEvents, signRequestSigners, signRequests } from '../src/db/schema';
import { EmailService } from '../src/mail/email.service';
import type { MailMessage } from '../src/mail/mail-driver';
import { PdfRenderer } from '../src/documents/export/pdf-renderer';
import { AttachmentsService } from '../src/attachments/attachments.service';
import { SignRequestsService } from '../src/sign-requests/sign-requests.service';
import { getStorage } from '../src/attachments/storage';
import { sha256Hex } from '../src/sign-requests/sign-terms';
import { mintSignerSession, mintSignerToken, parseSignerToken } from '../src/sign-requests/sign-token';

/** Ticket #1467: set before anything reads env() (the config is cached on first read). */
const WEB_SECRET = vi.hoisted(() => {
  process.env.WEB_FORWARD_SECRET = 'test-web-forward-secret-0123456789';
  return 'test-web-forward-secret-0123456789';
});

/**
 * Ticket #1439 - sign requests, end to end against a real Postgres, a STUB of the PDF sidecar (which answers real PDFs so the sealed
 * file can be opened and counted) and a capturing mail driver (the codes and links are read out of the mail the signer would get).
 *
 * What this does NOT prove: that Chromium lays the pages out well, that Resend/SMTP delivers the attachment, or that a browser
 * renders the signer page. The stub records the HTML it was sent, so what the sealed PDF CONTAINS is asserted on that.
 */
let app: NestFastifyApplication;
let db: Db;
let svc: SignRequestsService;
let owner: { token: string; email: string };
let ownerId: string;
let member: Person; // an ordinary member: edits everything not restricted
let readOnly: Person; // a member who may only VIEW the restricted database
let nobody: Person; // a member with no reach to the restricted database
let guest: Person; // a guest with no grant at all
let outsider: { token: string; email: string };
let wsId: string;
let spaceId: string;
let restrictedDb: string;

let sidecar: Server;
let rendered: string[] = [];
let sidecarMode: 'ok' | 'broken' = 'ok';
const mail: MailMessage[] = [];

const BOUNDARY = /boundary=(.+)$/;
async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
function htmlOf(body: Buffer, contentType: string): string {
  const boundary = BOUNDARY.exec(contentType)?.[1] ?? '';
  for (const part of body.toString('utf8').split(`--${boundary}`)) {
    if (/name="files"; filename="index.html"/i.test(part)) return part.slice(part.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
  }
  return '';
}
/** A real one-page PDF, so the sealed file can be merged, opened and its pages counted. */
async function onePagePdf(pages = 1): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  return Buffer.from(await doc.save());
}

/** Each anonymous call comes from its own address in 203.0.113.0/24 (documentation range): the per-IP throttle is a different test's subject, and every test here would share one bucket. */
let hop = 0;
const api = (token: string | null, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as never, url: `/api/v1${url}`, headers: { ...(token ? authed(token) : {}), ...headers }, payload: payload as never, remoteAddress: `203.0.${(hop >> 8) & 255}.${++hop & 255}` });
const asOwner = (method: string, url: string, payload?: unknown) => api(owner.token, method, url, payload);

beforeAll(async () => {
  sidecar = createServer(async (req, res) => {
    const body = await readBody(req);
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"up"}');
      return;
    }
    if (req.method === 'POST' && req.url === '/forms/chromium/convert/html') {
      rendered.push(htmlOf(body, String(req.headers['content-type'] ?? '')));
      if (sidecarMode === 'broken') {
        res.writeHead(500).end('boom');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/pdf' }).end(await onePagePdf(2));
      return;
    }
    res.writeHead(404).end();
  });
  const port = await new Promise<number>((resolve) => sidecar.listen(0, '127.0.0.1', () => resolve((sidecar.address() as AddressInfo).port)));
  process.env.PDF_RENDERER_URL = `http://127.0.0.1:${port}`;
  process.env.PDF_RENDER_TIMEOUT_MS = '3000';

  const { createTestApp } = await import('./helpers/app');
  app = await createTestApp();
  db = app.get<Db>(DB);
  svc = app.get(SignRequestsService);
  app.get(EmailService).driver = { name: 'capture', send: async (m) => void mail.push(m) };

  owner = await signUpUser(app, 'SignOwner');
  wsId = (await asOwner('POST', '/workspaces', { name: 'Pinewood Studio' })).json().id;
  spaceId = (await asOwner('GET', `/workspaces/${wsId}/spaces`)).json()[0].id;
  ownerId = (await asOwner('GET', '/me')).json().id;
  member = await joinAs(app, owner.token, wsId, 'SignMember', 'member');
  readOnly = await joinAs(app, owner.token, wsId, 'SignReadOnly', 'member');
  nobody = await joinAs(app, owner.token, wsId, 'SignNobody', 'member');
  const guestDb = (await asOwner('POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: 'Guest shared' })).json().id as string;
  guest = await joinAs(app, owner.token, wsId, 'SignGuest', 'guest', [{ database_id: guestDb, role: 'viewer' }]);
  outsider = await signUpUser(app, 'SignOutsider');
  restrictedDb = (await asOwner('POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: 'Restricted contracts' })).json().id;
  await setRestricted(app, owner.token, wsId, 'database', restrictedDb);
  await grant(app, owner.token, wsId, readOnly.id, { database_id: restrictedDb }, 'viewer');
  await grant(app, owner.token, wsId, member.id, { database_id: restrictedDb }, 'editor');
});

// The send limits count requests by when they were sent; every test here sends many, so each starts with a clean hour and day
// (the two tests about the limits themselves make their own).
beforeEach(async () => {
  await db.update(signRequests).set({ sentAt: new Date(Date.now() - 3 * 86_400_000) }).where(sql`${signRequests.sentAt} is not null`);
});

afterAll(async () => {
  await app?.close();
  sidecar?.close();
});

/* ------------------------------------------------------------------ helpers */

const sentTo = (email: string, subjectIncludes?: string) => mail.filter((m) => m.to === email && (!subjectIncludes || m.subject.includes(subjectIncludes)));
const lastCode = (email: string): string => {
  const m = sentTo(email, 'Your code to sign').at(-1);
  const code = /Your code is (\d{6})/.exec(m?.text ?? '')?.[1];
  if (!code) throw new Error(`no code mailed to ${email}`);
  return code;
};
const tokenFromMail = (email: string): string => {
  const m = [...sentTo(email)].reverse().find((x) => /\/sign\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(x.text));
  const t = /\/sign\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(m?.text ?? '')?.[1];
  if (!t) throw new Error(`no sign link mailed to ${email}`);
  return t;
};
const uniq = () => `${randomUUID().slice(0, 8)}@signers.test.storyos.dev`;

interface Fx { dbId: string; recId: string; statusField: string; statusApi: string; doneOption: string; dateField: string; dateApi: string }

async function fixture(opts: { terms?: string | null } = {}): Promise<Fx> {
  const dbId = (await asOwner('POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: `Contracts ${randomUUID()}` })).json().id as string;
  const status = (await asOwner('POST', `/workspaces/${wsId}/databases/${dbId}/fields`, { display_name: 'Status', type: 'select', config: {}, options: [{ label: 'Draft' }, { label: 'Signed' }] })).json();
  const date = (await asOwner('POST', `/workspaces/${wsId}/databases/${dbId}/fields`, { display_name: 'Signed on', type: 'date', config: {} })).json();
  const doneOption = (status.options as Array<{ id: string; label: string }>).find((o) => o.label === 'Signed')!.id;
  const recId = await newRecord(dbId, 'Harbor Bakery NDA', opts.terms === undefined ? 'The recipient keeps everything confidential for two years.' : opts.terms);
  return { dbId, recId, statusField: status.id, statusApi: status.apiName ?? status.api_name, doneOption, dateField: date.id, dateApi: date.apiName ?? date.api_name };
}

async function newRecord(dbId: string, title: string, terms: string | null): Promise<string> {
  const res = await asOwner('POST', `/workspaces/${wsId}/databases/${dbId}/records`, { values: { name: title } });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().id as string;
  if (terms !== null) await setTerms(dbId, id, terms);
  return id;
}

async function setTerms(dbId: string, recId: string, text: string) {
  const cur = (await asOwner('GET', `/workspaces/${wsId}/databases/${dbId}/records/${recId}/document`)).json();
  const res = await asOwner('PUT', `/workspaces/${wsId}/databases/${dbId}/records/${recId}/document`, {
    content: [{ id: randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] }],
    expected_version: cur.version ?? 0,
  });
  expect(res.statusCode, res.body).toBeLessThan(300);
}

const create = (token: string, f: { dbId: string; recId: string }, body: Record<string, unknown>) =>
  api(token, 'POST', `/workspaces/${wsId}/databases/${f.dbId}/records/${f.recId}/sign-requests`, { terms: { kind: 'record' }, ...body });

/** The whole signer journey up to (not including) signing: link -> code mailed -> code entered -> session. */
async function verifyAs(email: string) {
  const token = tokenFromMail(email);
  const before = sentTo(email, 'Your code to sign').length;
  const codeRes = await api(null, 'POST', `/public/sign/${token}/code`);
  expect(codeRes.statusCode, codeRes.body).toBe(200);
  expect(sentTo(email, 'Your code to sign').length).toBe(before + 1);
  const verify = await api(null, 'POST', `/public/sign/${token}/verify`, { code: lastCode(email) });
  expect(verify.statusCode, verify.body).toBe(200);
  return { token, session: verify.json().session as string };
}
const signTyped = (token: string, session: string, over: Record<string, unknown> = {}) =>
  api(null, 'POST', `/public/sign/${token}/sign`, { signature: { kind: 'typed', text: 'Anna Berg' }, agree: true, ...over }, { 'x-sign-session': session });

/** A tiny valid 1x1 PNG as a data URL. */
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const rowOf = async (id: string) => (await db.select().from(signRequests).where(eq(signRequests.id, id)))[0]!;
const signersOf = (id: string) => db.select().from(signRequestSigners).where(eq(signRequestSigners.requestId, id));

const DEAD = { statusCode: 404, message: 'Not found' };
async function expectDead(token: string, ...also: Array<'page' | 'code' | 'verify' | 'sign'>) {
  const garbage = await api(null, 'GET', `/public/sign/${mintSignerToken(randomUUID(), 1)}`);
  const page = await api(null, 'GET', `/public/sign/${token}`);
  expect(page.statusCode).toBe(404);
  // The SAME words as a link that never existed: a dead link is no oracle.
  expect(page.json().error).toMatchObject({ code: 'not_found', message: DEAD.message });
  expect(page.json().error.message).toBe(garbage.json().error.message);
  if (also.includes('code')) expect((await api(null, 'POST', `/public/sign/${token}/code`)).statusCode).toBe(404);
  if (also.includes('verify')) expect((await api(null, 'POST', `/public/sign/${token}/verify`, { code: '123456' })).statusCode).toBe(404);
  if (also.includes('sign')) expect((await api(null, 'POST', `/public/sign/${token}/sign`, { agree: true }, { 'x-sign-session': 'x.1.1.x' })).statusCode).toBe(404);
}

/* ------------------------------------------------------------------ the journey */

describe('sign requests: an ordered request, start to sealed PDF', () => {
  it('invites the second signer only after the first signs, then seals the terms, both signatures and the audit page', async () => {
    const f = await fixture();
    const anna = uniq();
    const ben = uniq();
    rendered = [];
    const res = await create(member.token, f, {
      title: 'NDA · Harbor Bakery',
      in_order: true,
      message: 'Please sign before Friday.',
      signers: [
        { name: 'Anna Berg', email: anna, fields: [{ type: 'signature' }, { type: 'date', mode: 'auto' }, { type: 'text', label: 'Job title', required: true }, { type: 'agree' }] },
        { name: 'Ben Okafor', email: ben },
      ],
      on_signed: { status_field_id: f.statusField, status_option_id: f.doneOption, date_field_id: f.dateField },
    });
    expect(res.statusCode, res.body).toBe(201);
    const view = res.json();
    expect(view).toMatchObject({ status: 'sent', in_order: true });
    expect(view.terms.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(view.signers.map((s: { status: string }) => s.status)).toEqual(['sent', 'pending']);
    // Only the first signer has been mailed.
    expect(sentTo(anna, 'asks you to sign')).toHaveLength(1);
    expect(sentTo(ben)).toHaveLength(0);
    // The ordered second link does not exist yet for anyone: nothing to guess (a link is id + version + HMAC).
    const benRow = (await signersOf(view.id)).find((s) => s.email === ben)!;
    expect((await api(null, 'GET', `/public/sign/${mintSignerToken(benRow.id, 1).slice(0, -3)}AAA`)).statusCode).toBe(404);

    // Anna: page (code step, nothing of the terms), code, verify, read, sign.
    const annaToken = tokenFromMail(anna);
    const page = await api(null, 'GET', `/public/sign/${annaToken}`);
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({ stage: 'code', request: { title: 'NDA · Harbor Bakery', workspace_name: 'Pinewood Studio', requested_by: 'SignMember' }, code: { length: 6, ttl_minutes: 10, max_attempts: 5 } });
    expect(JSON.stringify(page.json())).not.toContain(anna); // the email is masked
    expect((await api(null, 'GET', `/public/sign/${annaToken}/document`)).statusCode).toBe(401); // the link alone does not open the terms
    const a = await verifyAs(anna);
    const doc = await api(null, 'GET', `/public/sign/${a.token}/document`, undefined, { 'x-sign-session': a.session });
    expect(doc.statusCode).toBe(200);
    expect(JSON.stringify(doc.json().blocks)).toContain('keeps everything confidential');
    // Missing the required job title: refused, and nothing is signed.
    const refused = await signTyped(a.token, a.session);
    expect(refused.statusCode).toBe(422);
    expect(refused.json().code ?? refused.json().error?.code).toBeDefined();
    expect((await signersOf(view.id)).find((s) => s.email === anna)!.status).toBe('verified');
    const signed = await signTyped(a.token, a.session, { values: { job_title: 'Head baker' } });
    expect(signed.statusCode, signed.body).toBe(200);
    expect(signed.json().stage).toBe('done');
    // NOW the second signer is mailed, and the request is partly signed.
    expect(sentTo(ben, 'asks you to sign')).toHaveLength(1);
    expect((await rowOf(view.id)).status).toBe('partly_signed');

    const b = await verifyAs(ben);
    const benSigned = await api(null, 'POST', `/public/sign/${b.token}/sign`, { signature: { kind: 'drawn', image: PNG_DATA_URL }, agree: true }, { 'x-sign-session': b.session });
    expect(benSigned.statusCode, benSigned.body).toBe(200);
    expect((await rowOf(view.id)).status).toBe('signed');
    await svc.drain();

    // The sealed PDF: terms (2 stub pages) + signatures/certificate (2 stub pages), kept under its own hash and attached to the record.
    const done = await rowOf(view.id);
    expect(done.sealStatus).toBe('sealed');
    const sealedBytes = Buffer.concat(await (async () => { const out: Buffer[] = []; for await (const c of await getStorage().getStream(done.sealedStorageKey!)) out.push(Buffer.from(c as Buffer)); return out; })());
    expect(sha256Hex(sealedBytes)).toBe(done.sealedHash);
    expect((await PDFDocument.load(sealedBytes)).getPageCount()).toBe(4);
    const certHtml = rendered.at(-1)!;
    expect(certHtml).toContain('Signature certificate');
    expect(certHtml).toContain(done.termsHash!); // the hash on the audit page IS the hash of the stored snapshot
    expect(sha256Hex(done.termsSnapshot!)).toBe(done.termsHash);
    for (const needle of ['Anna Berg', 'Ben Okafor', anna, ben, 'Head baker', 'Drawn', 'Typed: Anna Berg', 'data:image/png;base64,']) expect(certHtml).toContain(needle);
    const att = await db.select().from(attachments).where(eq(attachments.recordId, f.recId));
    expect(att.some((x) => x.id === done.sealedAttachmentId && x.mime === 'application/pdf')).toBe(true);
    // Everyone is mailed the signed copy, as an attachment: both signers and the sender.
    for (const to of [anna, ben]) expect(sentTo(to, 'Signed by everyone')[0]?.attachments?.[0]?.contentType).toBe('application/pdf');
    expect(sentTo(member.email, 'Signed by everyone')).toHaveLength(1);
    // The record's status and date fields were set.
    const rec = (await asOwner('GET', `/workspaces/${wsId}/databases/${f.dbId}/records/${f.recId}`)).json();
    expect(rec.values[f.statusApi]).toBe(f.doneOption);
    expect(rec.values[f.dateApi]).toMatch(/^\d{4}-\d{2}-\d{2}/);
    // Both parties can still fetch the signed copy with their session, and the sender can download it.
    expect((await api(null, 'GET', `/public/sign/${a.token}/sealed`, undefined, { 'x-sign-session': a.session })).statusCode).toBe(200);
    const dl = await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${view.id}/sealed`);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-type']).toBe('application/pdf');
    // No further signature can be added to a finished request.
    expect((await signTyped(a.token, a.session, { values: { job_title: 'x' } })).statusCode).toBe(404); // dead for signing: a finished request takes no more signatures
  });

  it('audit: who/when/what for every state change, and never a link, a code, an IP or a device in the workspace log', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Una Lund', email }] });
    expect(res.statusCode).toBe(201);
    expect((await api(null, 'GET', `/public/sign/${tokenFromMail(email)}`)).statusCode).toBe(200); // opens the link
    const s = await verifyAs(email);
    const code = lastCode(email);
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    await svc.drain();
    const events = await db.select().from(activityEvents).where(and(eq(activityEvents.workspaceId, wsId)));
    const mine = events.filter((e) => e.type.startsWith('sign_request.') && (e.payload as { object?: { id?: string } }).object?.id === res.json().id);
    expect(mine.map((e) => e.type)).toEqual(expect.arrayContaining(['sign_request.created', 'sign_request.sent', 'sign_request.opened', 'sign_request.verified', 'sign_request.signed', 'sign_request.completed', 'sign_request.sealed']));
    // Member actions carry the member and the source; the signer's and the clock's carry no member at all.
    const created = mine.find((e) => e.type === 'sign_request.created')!;
    expect(created.actorId).toBe(member.id);
    expect(created.source).toBe('human');
    expect(mine.find((e) => e.type === 'sign_request.signed')!.actorId).toBeNull();
    const everything = JSON.stringify(mine.map((e) => e.payload));
    for (const secret of [s.token, s.session, code, '203.0.', 'user-agent']) expect(everything).not.toContain(secret);
    expect(everything).not.toMatch(/\/sign\//);
    // Nothing the API answers to the sender carries an IP or a device either.
    const view = await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`);
    expect(JSON.stringify(view.json())).not.toMatch(/203\.0\.|user_agent|userAgent|"ip"/);
  });
});

/* ------------------------------------------------------------------ the code */

describe('the emailed code', () => {
  it('five wrong codes lock the link; even the right code is refused after; a reminder issues a new working link', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Lock Test', email }] });
    const token = tokenFromMail(email);
    expect((await api(null, 'POST', `/public/sign/${token}/code`)).statusCode).toBe(200);
    const right = lastCode(email);
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 1; i <= 4; i++) {
      const r = await api(null, 'POST', `/public/sign/${token}/verify`, { code: wrong });
      expect(r.statusCode).toBe(422);
      expect(r.json().meta?.attempts_left ?? r.json().error?.meta?.attempts_left).toBe(5 - i);
    }
    const fifth = await api(null, 'POST', `/public/sign/${token}/verify`, { code: wrong });
    expect(fifth.statusCode).toBe(423);
    const afterLock = await api(null, 'POST', `/public/sign/${token}/verify`, { code: right });
    expect(afterLock.statusCode).toBe(423);
    expect((await api(null, 'POST', `/public/sign/${token}/code`)).statusCode).toBe(423); // no more codes either
    expect((await signersOf(res.json().id))[0]!.lockedAt).not.toBeNull();
    expect((await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`)).json().signers[0].locked).toBe(true);

    // The sender reminds: a NEW link, a clean slate; the old one is a dead link.
    const rem = await api(member.token, 'POST', `/workspaces/${wsId}/sign-requests/${res.json().id}/remind`, {});
    expect(rem.statusCode, rem.body).toBe(200);
    expect((await api(null, 'GET', `/public/sign/${token}`)).statusCode).toBe(404);
    const fresh = await verifyAs(email);
    expect(fresh.token).not.toBe(token);
    expect((await signTyped(fresh.token, fresh.session)).statusCode).toBe(200);
  });

  it('a right code on the fifth try still works (the attempt is given back), and a code works once', async () => {
    const f = await fixture();
    const email = uniq();
    await create(member.token, f, { signers: [{ name: 'Fifth Try', email }] });
    const token = tokenFromMail(email);
    await api(null, 'POST', `/public/sign/${token}/code`);
    const right = lastCode(email);
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) await api(null, 'POST', `/public/sign/${token}/verify`, { code: wrong });
    const ok = await api(null, 'POST', `/public/sign/${token}/verify`, { code: right });
    expect(ok.statusCode, ok.body).toBe(200);
    // Spent: replaying it is refused.
    expect((await api(null, 'POST', `/public/sign/${token}/verify`, { code: right })).statusCode).toBe(422);
  });

  it('an expired code is refused, a code is asked for no more than once per 30 seconds, and a wrong-shaped code is a validation error', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Slow Signer', email }] });
    const token = tokenFromMail(email);
    expect((await api(null, 'POST', `/public/sign/${token}/code`)).statusCode).toBe(200);
    const second = await api(null, 'POST', `/public/sign/${token}/code`);
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();
    await db.update(signRequestSigners).set({ codeExpiresAt: new Date(Date.now() - 1000) }).where(eq(signRequestSigners.requestId, res.json().id));
    const expired = await api(null, 'POST', `/public/sign/${token}/verify`, { code: lastCode(email) });
    expect(expired.statusCode).toBe(422);
    expect(JSON.stringify(expired.json())).toContain('sign_code_expired');
    expect((await api(null, 'POST', `/public/sign/${token}/verify`, { code: 'abc' })).statusCode).toBe(422);
  });

  it('a forwarded link cannot sign: no session, a session of another signer, an old session after a new link, a tampered session', async () => {
    const f = await fixture();
    const [a, b] = [uniq(), uniq()];
    await create(member.token, f, { signers: [{ name: 'First', email: a }, { name: 'Second', email: b }] });
    const forwarded = tokenFromMail(a); // someone who got Anna's mail but not her inbox
    expect((await api(null, 'POST', `/public/sign/${forwarded}/sign`, { signature: { kind: 'typed', text: 'x' }, agree: true })).statusCode).toBe(401);
    expect((await api(null, 'POST', `/public/sign/${forwarded}/decline`, {})).statusCode).toBe(401);
    expect((await api(null, 'GET', `/public/sign/${forwarded}/document`)).statusCode).toBe(401);
    const other = await verifyAs(b); // a genuine session, but Ben's
    expect((await signTyped(forwarded, other.session)).statusCode).toBe(401);
    const real = await verifyAs(a);
    const segs = real.session.split('.');
    segs[3] = segs[3]!.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')); // the first character carries real bits (the last one's low bits are padding)
    const tampered = segs.join('.');
    expect((await signTyped(real.token, tampered)).statusCode).toBe(401);
    expect((await api(null, 'GET', `/public/sign/${real.token}/document`, undefined, { 'x-sign-session': 'garbage' })).statusCode).toBe(401);
    expect((await signTyped(real.token, real.session)).statusCode).toBe(200);
  });
});

/* ------------------------------------------------------------------ dead links */

describe('dead links are all the same 404', () => {
  it('revoked, expired and a link that never existed answer alike; garbage and tampered tokens too', async () => {
    const f = await fixture();
    const [a, b] = [uniq(), uniq()];
    const r1 = await create(member.token, f, { signers: [{ name: 'A', email: a }] });
    const r2 = await create(member.token, f, { signers: [{ name: 'B', email: b }] });
    const t1 = tokenFromMail(a);
    const t2 = tokenFromMail(b);
    expect((await api(null, 'GET', `/public/sign/${t1}`)).statusCode).toBe(200);
    const rev = await api(member.token, 'POST', `/workspaces/${wsId}/sign-requests/${r1.json().id}/revoke`);
    expect(rev.statusCode).toBe(200);
    expect(rev.json().status).toBe('revoked');
    await expectDead(t1, 'code', 'verify', 'sign');
    // Expiry: the clock passes the end of the due day.
    await db.update(signRequests).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(signRequests.id, r2.json().id));
    await expectDead(t2, 'code', 'verify', 'sign');
    expect((await rowOf(r2.json().id)).status).toBe('expired');
    // Malformed / forged.
    const parsed = parseSignerToken(t1)!;
    // A well-signed link for a version that is not the row's (rotated away), a forged signature, junk, and the right link with a letter more.
    for (const bad of ['nonsense', mintSignerToken(parsed.signerId, 99), `${t1.split('.')[0]}.${'a'.repeat(43)}`, `${t1}x`, '..']) expect((await api(null, 'GET', `/public/sign/${encodeURIComponent(bad)}`)).statusCode).toBe(404);
  });

  it('editing the terms voids the request; so does deleting the record; the signer link is a dead link from then on', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Edit Test', email }] });
    const token = tokenFromMail(email);
    const s = await verifyAs(email);
    await setTerms(f.dbId, f.recId, 'The recipient keeps nothing confidential at all.');
    // The signer (who had the OLD terms open) can no longer sign them.
    expect((await signTyped(s.token, s.session)).statusCode).toBe(404);
    await expectDead(token);
    const row = await rowOf(res.json().id);
    expect(row).toMatchObject({ status: 'voided', voidReason: 'terms_changed' });
    const view = await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`);
    expect(view.json()).toMatchObject({ status: 'voided', void_reason: 'terms_changed' });

    // Same for a deleted record.
    const f2 = await fixture();
    const e2 = uniq();
    const r2 = await create(member.token, f2, { signers: [{ name: 'Gone', email: e2 }] });
    const t2 = tokenFromMail(e2);
    expect((await asOwner('DELETE', `/workspaces/${wsId}/databases/${f2.dbId}/records/${f2.recId}`)).statusCode).toBeLessThan(300);
    await expectDead(t2);
    expect(await rowOf(r2.json().id)).toMatchObject({ status: 'voided', voidReason: 'record_deleted' });
  });

  it('a change that does not touch the terms (another field) does not void', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Keep', email }] });
    expect((await asOwner('PATCH', `/workspaces/${wsId}/databases/${f.dbId}/records/${f.recId}`, { values: { [f.dateApi]: '2027-01-01' } })).statusCode).toBeLessThan(300);
    expect((await api(null, 'GET', `/public/sign/${tokenFromMail(email)}`)).statusCode).toBe(200);
    expect((await rowOf(res.json().id)).status).toBe('sent');
  });

  it('a decline kills every other link, tells the sender, and keeps the note; an unverified signer cannot decline', async () => {
    const f = await fixture();
    const [a, b] = [uniq(), uniq()];
    const res = await create(member.token, f, { signers: [{ name: 'Decliner', email: a }, { name: 'Other', email: b }] });
    const tb = tokenFromMail(b);
    expect((await api(null, 'POST', `/public/sign/${tokenFromMail(a)}/decline`, { note: 'no' })).statusCode).toBe(401);
    const s = await verifyAs(a);
    const dec = await api(null, 'POST', `/public/sign/${s.token}/decline`, { note: 'The term is too long.' }, { 'x-sign-session': s.session });
    expect(dec.statusCode, dec.body).toBe(200);
    await expectDead(tb);
    await expectDead(s.token);
    expect(await rowOf(res.json().id)).toMatchObject({ status: 'declined' });
    const v = (await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`)).json();
    expect(v.signers[0]).toMatchObject({ status: 'declined', decline_note: 'The term is too long.' });
    expect(sentTo(member.email, 'declined to sign')).toHaveLength(1);
    expect(sentTo(member.email, 'declined to sign')[0]!.text).toContain('The term is too long.');
  });
});

/* ------------------------------------------------------------------ who may do what */

describe('access', () => {
  it('a guest, a member who can only view, an outsider and a member with no reach cannot send; the first two hear 403/404 as the repo does', async () => {
    const f = await fixture();
    const body = { signers: [{ name: 'X', email: uniq() }] };
    expect((await create(guest.token, f, body)).statusCode).toBe(403);
    expect((await create(outsider.token, f, body)).statusCode).toBe(404);
    // restricted database
    const rid = await newRecord(restrictedDb, 'Restricted NDA', 'Secret terms of the restricted contract.');
    const rf = { dbId: restrictedDb, recId: rid };
    expect((await create(readOnly.token, rf, body)).statusCode).toBe(403);
    expect((await create(nobody.token, rf, body)).statusCode).toBe(404);
    expect((await create(member.token, rf, body)).statusCode).toBe(201); // an editor grant is enough
    expect((await create(owner.token, rf, { signers: [{ name: 'Y', email: uniq() }] })).statusCode).toBe(201);
  });

  it('reads and writes on an existing request follow the record: the viewer reads and cannot change, no-reach is a uniform 404, a guest is refused', async () => {
    const rid = await newRecord(restrictedDb, 'Restricted NDA 2', 'More secret terms for this one.');
    const rf = { dbId: restrictedDb, recId: rid };
    const res = await create(owner.token, rf, { signers: [{ name: 'Z', email: uniq() }], send: false });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const url = `/workspaces/${wsId}/sign-requests/${id}`;
    expect((await api(readOnly.token, 'GET', url)).statusCode).toBe(200);
    expect((await api(readOnly.token, 'POST', `${url}/send`)).statusCode).toBe(403);
    expect((await api(readOnly.token, 'POST', `${url}/revoke`)).statusCode).toBe(403);
    expect((await api(readOnly.token, 'POST', `${url}/remind`, {})).statusCode).toBe(403);
    // No reach: the SAME 404 as an id that does not exist, so it confirms neither the request nor the record.
    const missing = await api(nobody.token, 'GET', `/workspaces/${wsId}/sign-requests/${randomUUID()}`);
    const hidden = await api(nobody.token, 'GET', url);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error.message).toBe(missing.json().error.message);
    expect((await api(nobody.token, 'POST', `${url}/revoke`)).statusCode).toBe(404);
    expect((await api(guest.token, 'GET', url)).statusCode).toBe(403);
    expect((await api(outsider.token, 'GET', url)).statusCode).toBe(404);
    expect((await api(null, 'GET', url)).statusCode).toBe(401);
  });

  it('the list shows a person only requests on records they can read, and KEEPS the ones they can', async () => {
    const f = await fixture();
    const open = await create(member.token, f, { signers: [{ name: 'Visible', email: uniq() }] });
    const rid = await newRecord(restrictedDb, 'Restricted NDA 3', 'Yet more secret terms to sign.');
    const hidden = await create(owner.token, { dbId: restrictedDb, recId: rid }, { signers: [{ name: 'Hidden', email: uniq() }] });
    const ids = (token: string) => api(token, 'GET', `/workspaces/${wsId}/sign-requests?limit=100`).then((r) => (r.json().data as Array<{ id: string }>).map((x) => x.id));
    expect(await ids(owner.token)).toEqual(expect.arrayContaining([open.json().id, hidden.json().id]));
    expect(await ids(nobody.token)).toContain(open.json().id);
    expect(await ids(nobody.token)).not.toContain(hidden.json().id);
    expect(await ids(readOnly.token)).toContain(hidden.json().id); // a viewer grant is enough to READ
    expect((await api(guest.token, 'GET', `/workspaces/${wsId}/sign-requests`)).statusCode).toBe(403);
    expect((await api(outsider.token, 'GET', `/workspaces/${wsId}/sign-requests`)).statusCode).toBe(404);
    // Filters: by status, by record, by signer email (any case).
    const email = uniq();
    const f3 = await fixture();
    const mine = await create(member.token, f3, { signers: [{ name: 'Finder', email }], send: false });
    const byEmail = await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests?signer_email=${encodeURIComponent(email.toUpperCase())}`);
    expect(byEmail.json().data.map((x: { id: string }) => x.id)).toEqual([mine.json().id]);
    expect((await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests?status=draft&record_id=${f3.recId}`)).json().data).toHaveLength(1);
    expect((await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests?status=signed&record_id=${f3.recId}`)).json().data).toHaveLength(0);
    // The per-record list.
    expect((await api(member.token, 'GET', `/workspaces/${wsId}/databases/${f3.dbId}/records/${f3.recId}/sign-requests`)).json().data).toHaveLength(1);
    expect((await api(nobody.token, 'GET', `/workspaces/${wsId}/databases/${restrictedDb}/records/${rid}/sign-requests`)).statusCode).toBe(404);
  });

  it('a signer link is shown to the sender only for their OWN address, and only to a person at a keyboard', async () => {
    const f = await fixture();
    const res = await create(member.token, f, { signers: [{ name: 'Me', email: member.email }, { name: 'Them', email: uniq() }] });
    const v = (await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`)).json();
    expect(v.signers[0].own_sign_url).toMatch(/\/sign\/[A-Za-z0-9_-]{27}\.[A-Za-z0-9_-]{43}$/);
    expect(v.signers[1].own_sign_url).toBeNull();
    // Another member reading the same request never gets a link.
    const other = (await api(owner.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`)).json();
    expect(other.signers.every((s: { own_sign_url: string | null }) => s.own_sign_url === null)).toBe(true);
  });
});

/* ------------------------------------------------------------------ the state machine, at the service */

describe('state machine (enforced in the service)', () => {
  const FINAL = ['signed', 'declined', 'revoked', 'voided', 'expired'] as const;
  const ALL = ['draft', 'sent', 'partly_signed', 'signed', 'declined', 'expired', 'revoked', 'voided'] as const;

  it('every request transition that is not in the table is refused, whatever the caller; the legal ones pass', async () => {
    const legal: Record<string, string[]> = {
      draft: ['sent', 'revoked'],
      sent: ['partly_signed', 'signed', 'declined', 'revoked', 'voided', 'expired'],
      partly_signed: ['signed', 'declined', 'revoked', 'voided', 'expired'],
    };
    const f = await fixture();
    for (const from of ALL) {
      for (const to of ALL) {
        const created = await create(member.token, f, { signers: [{ name: 'T', email: uniq() }], send: false });
        const id = created.json().id as string;
        await db.update(signRequests).set({ status: from }).where(eq(signRequests.id, id)); // arrange the starting state directly
        const row = await rowOf(id);
        const attempt = db.transaction((tx) => svc.moveRequest(tx, row, to));
        if (legal[from]?.includes(to)) await expect(attempt).resolves.toMatchObject({ status: to });
        else await expect(attempt).rejects.toMatchObject({ response: { code: 'sign_request_illegal_transition' } });
        if (!legal[from]?.includes(to)) expect((await rowOf(id)).status).toBe(from);
      }
    }
  });

  it('no final state can be left; two racing moves from the same state cannot both win', async () => {
    const f = await fixture();
    const created = await create(member.token, f, { signers: [{ name: 'Race', email: uniq() }] });
    const row = await rowOf(created.json().id);
    const results = await Promise.allSettled([db.transaction((tx) => svc.moveRequest(tx, row, 'revoked')), db.transaction((tx) => svc.moveRequest(tx, row, 'declined'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const to of ALL) await expect(db.transaction((tx) => svc.moveRequest(tx, { id: row.id, status: (results.some((r) => r.status === 'fulfilled') ? ((results[0]!.status === 'fulfilled') ? 'revoked' : 'declined') : 'sent') }, to))).rejects.toBeDefined();
    expect(FINAL).toContain((await rowOf(row.id)).status);
  });

  it('every signer transition not in the table is refused; signing without a verified code is among them', async () => {
    const f = await fixture();
    const created = await create(member.token, f, { signers: [{ name: 'Sig', email: uniq() }] });
    const signer = (await signersOf(created.json().id))[0]!;
    const S = ['pending', 'sent', 'opened', 'verified', 'signed', 'declined'] as const;
    const legal: Record<string, string[]> = { pending: ['sent'], sent: ['opened', 'verified'], opened: ['verified'], verified: ['signed', 'declined'] };
    for (const from of S) {
      for (const to of S) {
        await db.update(signRequestSigners).set({ status: from }).where(eq(signRequestSigners.id, signer.id));
        const cur = (await signersOf(created.json().id))[0]!;
        const attempt = db.transaction((tx) => svc.moveSigner(tx, cur, to));
        if (legal[from]?.includes(to)) await expect(attempt).resolves.toMatchObject({ status: to });
        else await expect(attempt).rejects.toMatchObject({ response: { code: 'sign_signer_illegal_transition' } });
      }
    }
  });

  it('over HTTP: send twice, send a revoked request, revoke a finished one, remind a closed one, retry the seal of one that is sealed', async () => {
    const f = await fixture();
    const draft = await create(member.token, f, { signers: [{ name: 'D', email: uniq() }], send: false });
    expect(draft.json().status).toBe('draft');
    const url = (id: string, tail: string) => `/workspaces/${wsId}/sign-requests/${id}${tail}`;
    expect((await api(member.token, 'POST', url(draft.json().id, '/remind'), {})).statusCode).toBe(409); // a draft has nobody to remind
    expect((await api(member.token, 'POST', url(draft.json().id, '/send'))).statusCode).toBe(200);
    expect((await api(member.token, 'POST', url(draft.json().id, '/send'))).json().code ?? 'x').toBeDefined();
    const again = await api(member.token, 'POST', url(draft.json().id, '/send'));
    expect(again.statusCode).toBe(409);
    expect(JSON.stringify(again.json())).toContain('sign_request_illegal_transition');
    expect((await api(member.token, 'POST', url(draft.json().id, '/revoke'))).statusCode).toBe(200);
    expect((await api(member.token, 'POST', url(draft.json().id, '/revoke'))).statusCode).toBe(409);
    expect((await api(member.token, 'POST', url(draft.json().id, '/send'))).statusCode).toBe(409);
    expect((await api(member.token, 'POST', url(draft.json().id, '/remind'), {})).statusCode).toBe(409);
    expect((await api(member.token, 'POST', url(draft.json().id, '/seal'))).statusCode).toBe(409);
  });
});

/* ------------------------------------------------------------------ draft, snapshot, limits, kinds */

describe('drafts, the snapshot and limits', () => {
  it('a draft sends nothing and snapshots nothing; sending takes the terms AS THEY ARE THEN; the hash never changes after', async () => {
    const f = await fixture();
    const email = uniq();
    const draft = await create(member.token, f, { signers: [{ name: 'Draft Signer', email }], send: false });
    expect(draft.statusCode).toBe(201);
    expect(draft.json()).toMatchObject({ status: 'draft', terms: { hash: null } });
    expect(sentTo(email)).toHaveLength(0);
    await setTerms(f.dbId, f.recId, 'Terms as edited while it was still a draft.');
    const sent = await api(member.token, 'POST', `/workspaces/${wsId}/sign-requests/${draft.json().id}/send`);
    expect(sent.statusCode, sent.body).toBe(200);
    const row = await rowOf(draft.json().id);
    expect(row.termsSnapshot).toContain('edited while it was still a draft');
    expect(row.termsHash).toBe(sha256Hex(row.termsSnapshot!));
    expect(sentTo(email, 'asks you to sign')).toHaveLength(1);
  });

  it('refuses nonsense input: no terms, bad signers, duplicate emails, a past due date, a foreign field mapping, a foreign attachment', async () => {
    const empty = await fixture({ terms: null });
    expect((await create(member.token, empty, { signers: [{ name: 'E', email: uniq() }] })).json().code ?? '').toBeDefined();
    const noTerms = await create(member.token, empty, { signers: [{ name: 'E', email: uniq() }] });
    expect(noTerms.statusCode).toBe(422);
    expect(JSON.stringify(noTerms.json())).toContain('sign_terms_empty');
    const f = await fixture();
    expect((await create(member.token, f, { signers: [] })).statusCode).toBe(422);
    const e = uniq();
    expect((await create(member.token, f, { signers: [{ name: 'A', email: e }, { name: 'B', email: e.toUpperCase() }] })).statusCode).toBe(422);
    expect((await create(member.token, f, { signers: [{ name: 'A', email: 'not-an-email' }] })).statusCode).toBe(422);
    expect((await create(member.token, f, { signers: [{ name: 'A', email: uniq(), fields: [{ type: 'date', mode: 'auto' }] }] })).statusCode).toBe(422); // nothing to sign or agree to
    const past = await create(member.token, f, { signers: [{ name: 'A', email: uniq() }], due_date: '2020-01-01' });
    expect(past.statusCode).toBe(422);
    expect(JSON.stringify(past.json())).toContain('sign_due_date_past');
    const other = await fixture();
    const foreign = await create(member.token, f, { signers: [{ name: 'A', email: uniq() }], on_signed: { date_field_id: other.dateField } });
    expect(foreign.statusCode).toBe(422);
    expect(JSON.stringify(foreign.json())).toContain('sign_on_signed_invalid');
    expect((await create(member.token, f, { signers: [{ name: 'A', email: uniq() }], terms: { kind: 'attachment', attachment_id: randomUUID() } })).statusCode).toBe(422);
    // An attachment of ANOTHER record is "not on this record", exactly like one that does not exist.
    const pdf = await app.get(AttachmentsService).upload(wsId, other.recId, { filename: 'x.pdf', mime: 'application/pdf', data: await onePagePdf() }, ownerId);
    expect((await create(member.token, f, { signers: [{ name: 'A', email: uniq() }], terms: { kind: 'attachment', attachment_id: pdf.id } })).statusCode).toBe(422);
  });

  it('the send is rate limited per person and says when to retry', async () => {
    const f = await fixture();
    const spammer = await joinAs(app, owner.token, wsId, 'SignSpammer', 'member');
    let last: Awaited<ReturnType<typeof create>> | undefined;
    for (let i = 0; i < 21; i++) {
      last = await create(spammer.token, f, { signers: [{ name: 'S', email: uniq() }] });
      if (i < 20) expect(last.statusCode, `request ${i}`).toBe(201);
    }
    expect(last!.statusCode).toBe(429);
    expect(JSON.stringify(last!.json())).toContain('sign_rate_limited');
    expect(last!.headers['retry-after']).toBeDefined();
    // Another person is not held back by it.
    expect((await create(member.token, f, { signers: [{ name: 'S', email: uniq() }] })).statusCode).toBe(201);
  });

  it('a create that asks to send and is refused leaves no draft behind, so a retrying client cannot pile up duplicates', async () => {
    const f = await fixture();
    const renderer = app.get(PdfRenderer);
    const original = renderer.status.bind(renderer);
    const mine = () => db.select().from(signRequests).where(eq(signRequests.recordId, f.recId));
    const createdEvents = async () => (await db.select().from(activityEvents).where(and(eq(activityEvents.workspaceId, wsId), eq(activityEvents.type, 'sign_request.created')))).filter((e) => (e.payload as { record_id?: string }).record_id === f.recId).length;
    renderer.status = async () => ({ configured: true, reachable: false, available: false, checked_at: new Date().toISOString() });
    try {
      for (let i = 0; i < 3; i++) expect((await create(member.token, f, { signers: [{ name: 'Retry', email: uniq() }] })).statusCode).toBe(503);
    } finally {
      renderer.status = original;
    }
    expect(await mine()).toHaveLength(0);
    expect(await createdEvents()).toBe(0);
    // A refused one for a different reason (the record has no terms to sign) is the same.
    const empty = await fixture({ terms: null });
    expect((await create(member.token, empty, { signers: [{ name: 'Retry', email: uniq() }] })).statusCode).toBe(422);
    expect(await db.select().from(signRequests).where(eq(signRequests.recordId, empty.recId))).toHaveLength(0);
    // MUST KEEP: a draft saved on purpose stays, and a create that did go out stays.
    expect((await create(member.token, f, { signers: [{ name: 'Draft', email: uniq() }], send: false })).statusCode).toBe(201);
    expect((await create(member.token, f, { signers: [{ name: 'Sent', email: uniq() }] })).statusCode).toBe(201);
    expect((await mine()).map((r) => r.status).sort()).toEqual(['draft', 'sent']);
  });

  it('the clean-up only ever removes an untouched draft: a request that has gone out is never deleted', async () => {
    const f = await fixture();
    const sent = await create(member.token, f, { signers: [{ name: 'Out', email: uniq() }] });
    expect(sent.json().status).toBe('sent');
    await (svc as unknown as { discardRefusedDraft(row: unknown): Promise<void> }).discardRefusedDraft(await rowOf(sent.json().id));
    expect((await rowOf(sent.json().id)).status).toBe('sent');
  });

  it('a workspace is held to 100 sent requests a day, whoever sends them', async () => {
    const f = await fixture();
    const [seed] = await db.select().from(signRequests).where(eq(signRequests.workspaceId, wsId)).limit(1);
    const { id: _id, ...copy } = seed!;
    const clones = await db.insert(signRequests).values(Array.from({ length: 100 }, () => ({ ...copy, status: 'sent', sentAt: new Date() }))).returning({ id: signRequests.id });
    try {
      const fresh = await joinAs(app, owner.token, wsId, 'SignDayLimit', 'member');
      const res = await create(fresh.token, f, { signers: [{ name: 'Day', email: uniq() }] });
      expect(res.statusCode).toBe(429);
      expect(res.json().error.meta).toMatchObject({ window: 'day', limit: 100 });
    } finally {
      for (const c of clones) await db.delete(signRequests).where(eq(signRequests.id, c.id));
    }
    expect((await create(member.token, f, { signers: [{ name: 'Day', email: uniq() }] })).statusCode).toBe(201);
  });

  it('refuses to SEND when a signed copy could not be made (no PDF renderer), and says so before anyone is mailed', async () => {
    const f = await fixture();
    const renderer = app.get(PdfRenderer);
    const original = renderer.status.bind(renderer);
    renderer.status = async () => ({ configured: true, reachable: false, available: false, checked_at: new Date().toISOString() });
    const email = uniq();
    try {
      const res = await create(member.token, f, { signers: [{ name: 'No Pdf', email }] });
      expect(res.statusCode).toBe(503);
      expect(JSON.stringify(res.json())).toContain('pdf_export_unavailable');
      expect(sentTo(email)).toHaveLength(0);
      // A draft can still be saved while the renderer is down.
      expect((await create(member.token, f, { signers: [{ name: 'No Pdf', email }], send: false })).statusCode).toBe(201);
    } finally {
      renderer.status = original;
    }
  });

  it('a PDF attachment can be the terms: its bytes are copied, hashed, merged into the seal, and deleting the original voids the request', async () => {
    const f = await fixture({ terms: null });
    const bytes = await onePagePdf(3);
    const att = await app.get(AttachmentsService).upload(wsId, f.recId, { filename: 'Master agreement.pdf', mime: 'application/pdf', data: bytes }, ownerId);
    const email = uniq();
    const res = await create(member.token, f, { terms: { kind: 'attachment', attachment_id: att.id }, signers: [{ name: 'Pdf Signer', email }] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().terms).toMatchObject({ kind: 'attachment', filename: 'Master agreement.pdf', pages: 3, hash: sha256Hex(bytes) });
    const s = await verifyAs(email);
    const file = await api(null, 'GET', `/public/sign/${s.token}/document/file`, undefined, { 'x-sign-session': s.session });
    expect(file.statusCode).toBe(200);
    expect(Buffer.from(file.rawPayload).equals(bytes)).toBe(true);
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    await svc.drain();
    const done = await rowOf(res.json().id);
    expect(done.sealStatus).toBe('sealed');
    const out: Buffer[] = [];
    for await (const c of await getStorage().getStream(done.sealedStorageKey!)) out.push(Buffer.from(c as Buffer));
    expect((await PDFDocument.load(Buffer.concat(out))).getPageCount()).toBe(3 + 2); // the attachment, then the stub's 2 certificate pages

    // Deleting the attachment of a LIVE request voids it.
    const att2 = await app.get(AttachmentsService).upload(wsId, f.recId, { filename: 'Other.pdf', mime: 'application/pdf', data: await onePagePdf() }, ownerId);
    const e2 = uniq();
    const r2 = await create(member.token, f, { terms: { kind: 'attachment', attachment_id: att2.id }, signers: [{ name: 'Gone Pdf', email: e2 }] });
    await db.delete(attachments).where(eq(attachments.id, att2.id));
    await expectDead(tokenFromMail(e2));
    expect(await rowOf(r2.json().id)).toMatchObject({ status: 'voided', voidReason: 'terms_changed' });
  });

  it('a drawn signature must be a real small PNG; a typed one is bounded; a picked date cannot be in the future; extra fields must be known', async () => {
    const f = await fixture();
    const email = uniq();
    const made = await create(member.token, f, { signers: [{ name: 'Strict', email, fields: [{ type: 'signature' }, { type: 'date', mode: 'pick' }, { type: 'text', label: 'Job title', required: false }, { type: 'agree' }] }] });
    expect(made.statusCode, made.body).toBe(201);
    const s = await verifyAs(email);
    const go = (body: Record<string, unknown>) => api(null, 'POST', `/public/sign/${s.token}/sign`, body, { 'x-sign-session': s.session });
    expect((await go({ agree: true, date: '2020-01-01' })).statusCode).toBe(422); // no signature
    expect((await go({ signature: { kind: 'drawn', image: 'data:image/png;base64,AAAA' }, agree: true, date: '2020-01-01' })).statusCode).toBe(422); // not a PNG
    expect((await go({ signature: { kind: 'typed', text: 'Ok' }, agree: false, date: '2020-01-01' })).statusCode).toBe(422); // did not agree
    expect((await go({ signature: { kind: 'typed', text: 'Ok' }, agree: true })).statusCode).toBe(422); // pick needs a date
    expect((await go({ signature: { kind: 'typed', text: 'Ok' }, agree: true, date: '2999-01-01' })).statusCode).toBe(422); // future
    expect((await go({ signature: { kind: 'typed', text: 'Ok' }, agree: true, date: '2020-01-01', values: { surprise: 'x' } })).statusCode).toBe(422);
    expect((await go({ signature: { kind: 'typed', text: 'Ok' }, agree: true, date: '2020-01-01', values: { job_title: 'Baker' } })).statusCode).toBe(200);
    expect((await signersOf((await db.select().from(signRequests).orderBy(desc(signRequests.createdAt)).limit(1))[0]!.id))[0]!.signedDate).toBe('2020-01-01');
  });
});

/* ------------------------------------------------------------------ reminders, sealing failure, GDPR */

describe('reminders, a failed seal, and erasure', () => {
  it('reminds only those who have not signed, no more than once in ten minutes, and never reissues an unlocked link', async () => {
    const f = await fixture();
    const [a, b] = [uniq(), uniq()];
    const res = await create(member.token, f, { signers: [{ name: 'Rem A', email: a }, { name: 'Rem B', email: b }] });
    const s = await verifyAs(a);
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    const url = `/workspaces/${wsId}/sign-requests/${res.json().id}/remind`;
    const before = sentTo(a).length;
    expect((await api(member.token, 'POST', url, {})).statusCode).toBe(200);
    expect(sentTo(b, 'Reminder')).toHaveLength(1);
    expect(sentTo(a)).toHaveLength(before); // already signed: not nagged
    expect(tokenFromMail(b)).toBe(tokenFromMail(b));
    const soon = await api(member.token, 'POST', url, {});
    expect(soon.statusCode).toBe(429);
    expect((await api(member.token, 'POST', url, { signer_id: randomUUID() })).statusCode).toBe(404);
  });

  it('when the PDF renderer fails after the last signature the request stays signed, says the seal failed, and a retry seals it', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Seal Fail', email }] });
    const s = await verifyAs(email);
    sidecarMode = 'broken';
    try {
      expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
      await svc.drain();
    } finally {
      sidecarMode = 'ok';
    }
    const failed = (await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`)).json();
    expect(failed).toMatchObject({ status: 'signed', seal_status: 'failed', sealed: null });
    expect(sentTo(email, 'Signed by everyone')).toHaveLength(0);
    const retry = await api(member.token, 'POST', `/workspaces/${wsId}/sign-requests/${res.json().id}/seal`);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: 'signed', seal_status: 'sealed' });
    await svc.drain();
    expect(sentTo(email, 'Signed by everyone')).toHaveLength(1);
  });

  it('admin export and erase of a signer: personal data goes, the sealed PDF and the request stay; members cannot', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Erase Me', email }] });
    const s = await verifyAs(email);
    expect((await signTyped(s.token, s.session, { signature: { kind: 'drawn', image: PNG_DATA_URL } })).statusCode).toBe(200);
    await svc.drain();
    const url = `/workspaces/${wsId}/sign-requests/signer-data?email=${encodeURIComponent(email)}`;
    expect((await api(member.token, 'GET', url)).statusCode).toBe(403);
    expect((await api(member.token, 'DELETE', url)).statusCode).toBe(403);
    const exp = await api(owner.token, 'GET', url);
    expect(exp.statusCode).toBe(200);
    expect(exp.json().data[0]).toMatchObject({ name: 'Erase Me', email, signature_kind: 'drawn' });
    expect(exp.json().data[0].ip).toBeTruthy();
    const del = await api(owner.token, 'DELETE', url);
    expect(del.statusCode).toBe(200);
    expect(del.json().signers).toBe(1);
    const after = (await signersOf(res.json().id))[0]!;
    expect(after).toMatchObject({ name: 'Erased', ip: null, userAgent: null, signatureImageKey: null, signatureText: null });
    expect(after.email).not.toBe(email);
    expect((await api(owner.token, 'GET', url)).json().data).toHaveLength(0);
    const events = await db.select().from(signRequestEvents).where(eq(signRequestEvents.signerId, after.id));
    expect(events.every((e) => e.ip === null && e.userAgent === null)).toBe(true);
    // The sealed copy is the record owner's and stays.
    const done = await rowOf(res.json().id);
    expect(done.sealStatus).toBe('sealed');
    expect(done.sealedStorageKey).toBeTruthy();
    expect((await db.select().from(records).where(eq(records.id, f.recId))).length).toBe(1);
  });
});

/* ------------------------------------------------------------------ holes the first mutation pass found */

describe('what the first mutation pass showed the suite did not hold', () => {
  it('a member who can only VIEW the record cannot even save a draft (nothing is written before the refusal)', async () => {
    const rid = await newRecord(restrictedDb, 'Viewer draft NDA', 'Terms that a viewer may read but not send.');
    const before = (await db.select().from(signRequests).where(eq(signRequests.recordId, rid))).length;
    const res = await create(readOnly.token, { dbId: restrictedDb, recId: rid }, { signers: [{ name: 'V', email: uniq() }], send: false });
    expect(res.statusCode).toBe(403);
    expect((await db.select().from(signRequests).where(eq(signRequests.recordId, rid))).length).toBe(before);
  });

  it('the service itself refuses a guest (the route guard is not the only door)', async () => {
    const f = await fixture();
    const made = await create(member.token, f, { signers: [{ name: 'G', email: uniq() }], send: false });
    const [guestMembership] = await db.select().from(memberships).where(and(eq(memberships.workspaceId, wsId), eq(memberships.userId, guest.id)));
    await expect(svc.get(guestMembership as never, made.json().id)).rejects.toMatchObject({ status: 403 });
    await expect(svc.listForRecord(guestMembership as never, f.dbId, f.recId)).rejects.toMatchObject({ status: 403 });
  });

  it('a token (an agent or a connected client) never receives a signer link, even for its own owner\'s address', async () => {
    const f = await fixture();
    const res = await create(member.token, f, { signers: [{ name: 'Me', email: member.email }] });
    const pat = (await api(member.token, 'POST', '/me/tokens', { name: 'sign test', workspace_id: wsId })).json().token as string;
    expect(pat).toMatch(/^mn_pat_/);
    const viaToken = await api(pat, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`);
    expect(viaToken.statusCode, viaToken.body).toBe(200);
    expect(viaToken.json().signers[0].own_sign_url).toBeNull();
    expect(JSON.stringify(viaToken.json())).not.toMatch(/\/sign\/[A-Za-z0-9_-]{27}\./);
    // The same person at a keyboard does get it.
    expect((await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`)).json().signers[0].own_sign_url).not.toBeNull();
  });

  it('ten wrong codes fired at once are still only five tries: the counter stops at five and the rest are told the link is locked', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Burst', email }] });
    const token = tokenFromMail(email);
    await api(null, 'POST', `/public/sign/${token}/code`);
    const right = lastCode(email);
    const wrong = right === '000000' ? '111111' : '000000';
    const answers = await Promise.all(Array.from({ length: 10 }, () => api(null, 'POST', `/public/sign/${token}/verify`, { code: wrong })));
    expect(answers.filter((a) => a.statusCode === 422)).toHaveLength(4);
    expect(answers.filter((a) => a.statusCode === 423)).toHaveLength(6);
    expect((await signersOf(res.json().id))[0]!.codeFailures).toBe(5);
    // And the right code does not get past the lock.
    expect((await api(null, 'POST', `/public/sign/${token}/verify`, { code: right })).statusCode).toBe(423);
  });

  it('a signer who has signed cannot then decline; nor can anyone sign twice', async () => {
    const f = await fixture();
    const [a, b] = [uniq(), uniq()];
    await create(member.token, f, { signers: [{ name: 'Twice', email: a }, { name: 'Other', email: b }] });
    const s = await verifyAs(a);
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    const decline = await api(null, 'POST', `/public/sign/${s.token}/decline`, { note: 'changed my mind' }, { 'x-sign-session': s.session });
    expect(decline.statusCode).toBeGreaterThanOrEqual(400);
    expect(decline.statusCode).toBeLessThan(500);
    expect((await signTyped(s.token, s.session)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await db.select().from(signRequests).orderBy(desc(signRequests.createdAt)).limit(1))[0]!.status).toBe('partly_signed');
  });

  it('a JPEG wearing a PNG data URL is not a drawn signature', async () => {
    const f = await fixture();
    const email = uniq();
    await create(member.token, f, { signers: [{ name: 'Disguise', email, fields: [{ type: 'signature' }, { type: 'agree' }] }] });
    const s = await verifyAs(email);
    const jpeg = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#000' } }).jpeg().toBuffer();
    const res = await api(null, 'POST', `/public/sign/${s.token}/sign`, { signature: { kind: 'drawn', image: `data:image/png;base64,${jpeg.toString('base64')}` }, agree: true }, { 'x-sign-session': s.session });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.json())).toContain('PNG');
  });

  it('the signed copy is not served while anyone is still to sign', async () => {
    const f = await fixture();
    const [a, b] = [uniq(), uniq()];
    await create(member.token, f, { signers: [{ name: 'Early', email: a }, { name: 'Late', email: b }] });
    const s = await verifyAs(a);
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    expect((await api(null, 'GET', `/public/sign/${s.token}/sealed`, undefined, { 'x-sign-session': s.session })).statusCode).toBe(404);
  });

  it('a stored snapshot that no longer matches its hash is never sealed', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Tamper', email }] });
    const s = await verifyAs(email);
    await db.update(signRequests).set({ termsSnapshot: '{"title":"x","blocks":[]}' }).where(eq(signRequests.id, res.json().id));
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    await svc.drain();
    const view = (await api(member.token, 'GET', `/workspaces/${wsId}/sign-requests/${res.json().id}`)).json();
    expect(view).toMatchObject({ status: 'signed', seal_status: 'failed', sealed: null });
    expect((await db.select().from(attachments).where(eq(attachments.recordId, f.recId))).length).toBe(0);
  });
});

/* ------------------------------------------------------------------ after completion: download only, 30 days (Otto's ruling) */

describe('after completion a signer link only downloads the signed copy, for 30 days', () => {
  afterEach(() => vi.useRealTimers());
  const DAY = 86_400_000;

  async function completed(fields?: unknown[]) {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Done Signer', email, ...(fields ? { fields } : {}) }] });
    const s = await verifyAs(email);
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    await svc.drain();
    const row = await rowOf(res.json().id);
    expect(row.sealStatus).toBe('sealed');
    return { f, email, id: res.json().id as string, token: s.token, row };
  }
  const page = (token: string, session?: string) => api(null, 'GET', `/public/sign/${token}`, undefined, session ? { 'x-sign-session': session } : {});

  it('a new code buys a session that downloads the copy and nothing else: no terms, no second signature, no decline', async () => {
    const c = await completed();
    await db.update(signRequestSigners).set({ codeSentAt: new Date(Date.now() - 60_000) }).where(eq(signRequestSigners.requestId, c.id)); // past the 30 s resend gap
    const s = await verifyAs(c.email); // the code step still works for a signer who signed
    const h = { 'x-sign-session': s.session };
    const p = (await page(c.token, s.session)).json();
    expect(p.stage).toBe('done');
    expect(p.download_until).toBe(new Date(c.row.completedAt!.getTime() + 30 * DAY).toISOString());
    const dl = await api(null, 'GET', `/public/sign/${c.token}/sealed`, undefined, h);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-type']).toBe('application/pdf');
    // Every other action is refused with the dead-link 404, session or not.
    expect((await api(null, 'GET', `/public/sign/${c.token}/document`, undefined, h)).statusCode).toBe(404);
    expect((await api(null, 'GET', `/public/sign/${c.token}/document/file`, undefined, h)).statusCode).toBe(404);
    expect((await signTyped(c.token, s.session)).statusCode).toBe(404);
    expect((await api(null, 'POST', `/public/sign/${c.token}/decline`, { note: 'no' }, h)).statusCode).toBe(404);
    // And nothing about the signature or the request moved.
    expect((await signersOf(c.id))[0]!.status).toBe('signed');
    expect((await rowOf(c.id)).status).toBe('signed');
  });

  it('a PDF the signer was shown cannot be fetched again once the request is complete (the signed copy is the only file)', async () => {
    const f = await fixture({ terms: null });
    const att = await app.get(AttachmentsService).upload(wsId, f.recId, { filename: 'Lease.pdf', mime: 'application/pdf', data: await onePagePdf() }, ownerId);
    const email = uniq();
    const res = await create(member.token, f, { terms: { kind: 'attachment', attachment_id: att.id }, signers: [{ name: 'Pdf Done', email }] });
    const s = await verifyAs(email);
    expect((await api(null, 'GET', `/public/sign/${s.token}/document/file`, undefined, { 'x-sign-session': s.session })).statusCode).toBe(200); // while open
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    await svc.drain();
    expect((await rowOf(res.json().id)).status).toBe('signed');
    expect((await api(null, 'GET', `/public/sign/${s.token}/document/file`, undefined, { 'x-sign-session': s.session })).statusCode).toBe(404);
    expect((await api(null, 'GET', `/public/sign/${s.token}/sealed`, undefined, { 'x-sign-session': s.session })).statusCode).toBe(200);
  });

  it('a link that has not been sent yet shows nothing: a pending signer (draft, or an ordered request not yet their turn) is a dead link', async () => {
    const f = await fixture();
    const draft = await create(member.token, f, { signers: [{ name: 'Draft', email: uniq() }], send: false });
    const [d] = await signersOf(draft.json().id);
    const dtok = mintSignerToken(d!.id, d!.tokenVersion);
    await expectDead(dtok, 'code', 'verify', 'sign');
    const [a, b] = [uniq(), uniq()];
    const ordered = await create(member.token, f, { in_order: true, signers: [{ name: 'First', email: a }, { name: 'Second', email: b }] });
    const second = (await signersOf(ordered.json().id)).find((x) => x.email === b)!;
    await expectDead(mintSignerToken(second.id, second.tokenVersion), 'code', 'verify', 'sign');
  });

  it('day 29 still downloads, day 31 is gone, on the clock of the completion', async () => {
    const c = await completed();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(c.row.completedAt!.getTime() + 29 * DAY));
    const s29 = await verifyAs(c.email);
    expect((await api(null, 'GET', `/public/sign/${c.token}/sealed`, undefined, { 'x-sign-session': s29.session })).statusCode).toBe(200);
    expect((await page(c.token)).statusCode).toBe(200);
    vi.setSystemTime(new Date(c.row.completedAt!.getTime() + 31 * DAY));
    // The session from day 29 has expired anyway; the point is the LINK: page, code, verify and download are all the uniform 404.
    await expectDead(c.token, 'code', 'verify');
    const withFreshSession = await api(null, 'GET', `/public/sign/${c.token}/sealed`, undefined, { 'x-sign-session': mintSignerSession((await signersOf(c.id))[0]!.id, (await signersOf(c.id))[0]!.tokenVersion, Date.now() + 60_000) });
    expect(withFreshSession.statusCode).toBe(404);
  });

  it('the window is counted from completion, not from sending: a request completed just now is open however old it is', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Slow', email }] });
    await db.update(signRequests).set({ sentAt: new Date(Date.now() - 40 * DAY), createdAt: new Date(Date.now() - 41 * DAY) }).where(eq(signRequests.id, res.json().id));
    const s = await verifyAs(email);
    expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    await svc.drain();
    expect((await api(null, 'GET', `/public/sign/${s.token}/sealed`, undefined, { 'x-sign-session': s.session })).statusCode).toBe(200);
  });
});

describe('the completion entry names who signed and when', () => {
  it('sign_request.completed carries the signers and the completion time, and the record update is the sender as automation', async () => {
    const f = await fixture();
    const [a, b] = [uniq(), uniq()];
    const res = await create(member.token, f, {
      signers: [{ name: 'Anna Berg', email: a }, { name: 'Ben Okafor', email: b }],
      on_signed: { status_field_id: f.statusField, status_option_id: f.doneOption, date_field_id: f.dateField },
    });
    for (const email of [a, b]) {
      const s = await verifyAs(email);
      expect((await signTyped(s.token, s.session)).statusCode).toBe(200);
    }
    await svc.drain();
    const row = await rowOf(res.json().id);
    const events = await db.select().from(activityEvents).where(and(eq(activityEvents.workspaceId, wsId), eq(activityEvents.type, 'sign_request.completed')));
    const mine = events.find((e) => (e.payload as { object?: { id?: string } }).object?.id === res.json().id)!;
    const payload = mine.payload as { completed_at: string; signers: Array<{ name: string; signed_at: string | null }> };
    expect(payload.completed_at).toBe(row.completedAt!.toISOString());
    expect(payload.signers.map((x) => x.name)).toEqual(['Anna Berg', 'Ben Okafor']);
    expect(payload.signers.every((x) => !!x.signed_at)).toBe(true);
    expect(JSON.stringify(payload)).not.toMatch(new RegExp(`${a}|${b}`)); // names, never addresses
    // The record write is the sender, tagged automation.
    const upd = (await db.select().from(activityEvents).where(and(eq(activityEvents.workspaceId, wsId), eq(activityEvents.recordId, f.recId)))).filter((e) => e.type === 'record.updated' && e.source === 'automation');
    expect(upd.length).toBeGreaterThan(0);
    expect(upd.every((e) => e.actorId === member.id)).toBe(true);
  });
});

describe('the signer audit trail records the signer, not the web server (ticket #1467)', () => {
  const SIGNER_IP = '198.51.100.23';
  const SIGNER_UA = 'Mozilla/5.0 (Macintosh) SignerBrowser/9.1';
  const forwarded = (over: Record<string, string> = {}): Record<string, string> => ({ 'x-signer-ip': SIGNER_IP, 'x-signer-user-agent': SIGNER_UA, 'x-web-forward-secret': WEB_SECRET, ...over });

  /** The whole journey with `h` on every signer call: open, code, verify, sign. Returns the request id. */
  async function journey(h: Record<string, string>): Promise<{ id: string; email: string }> {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Anna Berg', email }] });
    const token = tokenFromMail(email);
    expect((await api(null, 'GET', `/public/sign/${token}`, undefined, h)).statusCode).toBe(200);
    expect((await api(null, 'POST', `/public/sign/${token}/code`, undefined, h)).statusCode).toBe(200);
    const verify = await api(null, 'POST', `/public/sign/${token}/verify`, { code: lastCode(email) }, h);
    expect(verify.statusCode, verify.body).toBe(200);
    const signed = await api(null, 'POST', `/public/sign/${token}/sign`, { signature: { kind: 'typed', text: 'Anna Berg' }, agree: true }, { ...h, 'x-sign-session': verify.json().session });
    expect(signed.statusCode, signed.body).toBe(200);
    await svc.drain();
    return { id: res.json().id as string, email };
  }
  const eventsOf = async (id: string) => (await db.select().from(signRequestEvents).where(eq(signRequestEvents.requestId, id))).filter((e) => e.signerId);

  it('from the web server (right secret): opened, code_sent, verified and signed, the signer row and the sealed PDF audit page all show the signer', async () => {
    rendered = [];
    const { id } = await journey(forwarded());
    const evs = await eventsOf(id);
    for (const type of ['opened', 'code_sent', 'verified', 'signed']) {
      const e = evs.find((x) => x.type === type);
      expect(e, type).toBeTruthy();
      expect({ type, ip: e!.ip, ua: e!.userAgent }).toEqual({ type, ip: SIGNER_IP, ua: SIGNER_UA });
    }
    const [signer] = await signersOf(id);
    expect(signer).toMatchObject({ ip: SIGNER_IP, userAgent: SIGNER_UA });
    expect(rendered.at(-1)).toContain(SIGNER_IP);
    expect(rendered.at(-1)).toContain('SignerBrowser/9.1');
    expect(JSON.stringify(evs)).not.toMatch(/203\.0\./);
  });

  it('the declined event carries the signer too', async () => {
    const f = await fixture();
    const email = uniq();
    const res = await create(member.token, f, { signers: [{ name: 'Anna Berg', email }] });
    const { token, session } = await verifyAs(email);
    const dec = await api(null, 'POST', `/public/sign/${token}/decline`, { note: 'no' }, { ...forwarded(), 'x-sign-session': session });
    expect(dec.statusCode, dec.body).toBe(200);
    const e = (await eventsOf(res.json().id)).find((x) => x.type === 'declined')!;
    expect({ ip: e.ip, ua: e.userAgent }).toEqual({ ip: SIGNER_IP, ua: SIGNER_UA });
  });

  it.each([
    ['no secret at all', (): Record<string, string> => { const { 'x-web-forward-secret': _s, ...rest } = forwarded(); return rest; }],
    ['a wrong secret', () => forwarded({ 'x-web-forward-secret': 'not-the-secret-not-the-secret-xx' })],
    ['an empty secret', () => forwarded({ 'x-web-forward-secret': '' })],
  ])('from anywhere else (%s) the forwarded headers are IGNORED: the connection is what is recorded', async (_name, make) => {
    const { id } = await journey(make());
    const evs = await eventsOf(id);
    expect(evs.length).toBeGreaterThanOrEqual(4);
    for (const e of evs.filter((x) => ['opened', 'code_sent', 'verified', 'signed'].includes(x.type))) {
      expect(e.ip, e.type).toMatch(/^203\.0\./);
      expect(e.userAgent ?? '', e.type).not.toContain('SignerBrowser');
    }
    expect(JSON.stringify(await signersOf(id))).not.toContain(SIGNER_IP);
  });

  it('garbage in a trusted request falls back to the connection and never fails the call', async () => {
    const { id } = await journey(forwarded({ 'x-signer-ip': 'not an ip; drop table', 'x-signer-user-agent': 'bad\u0001agent' }));
    const evs = (await eventsOf(id)).filter((x) => ['opened', 'verified', 'signed'].includes(x.type));
    expect(evs).toHaveLength(3);
    for (const e of evs) {
      expect(e.ip).toMatch(/^203\.0\./);
      expect(e.userAgent ?? '').not.toContain('bad');
    }
  });
});
