import { z } from 'zod';

/**
 * Sign requests (ticket #1439, parent ticket #1437; design approved as mocks in ticket #1438).
 *
 * A sign request belongs to a RECORD. A member with edit access sends its terms to one or more signers (a name and an email each);
 * every signer gets a personal link, proves the email with a six-digit code, signs or declines on a page with no account, and when
 * the last one has signed a sealed PDF (the terms, every signature, an audit page and a SHA-256 hash of the terms) is attached to the
 * record and mailed to every party.
 *
 * WHAT THIS IS, in the words the product may use: a simple electronic signature with an audit trail. It is NOT a qualified
 * signature and the copy never says it is.
 *
 * Request states (enforced in the service, not only the controller; see sign-request-state.ts in the API):
 *
 *   draft ──send──► sent ──first signature, others still to go──► partly_signed ──last signature──► signed
 *   sent / partly_signed ──a signer declines──► declined
 *   draft / sent / partly_signed ──the sender revokes──► revoked
 *   sent / partly_signed ──the terms change, or the record is deleted──► voided
 *   sent / partly_signed ──the link expires──► expired
 *
 * `signed`, `declined`, `revoked`, `voided` and `expired` are final: nothing leaves them. Every dead link (revoked, expired,
 * voided, declined, rotated, tampered, unknown) answers the same 404 the portal recipients do, so a link is no oracle.
 */
export const SIGN_REQUEST_STATUSES = ['draft', 'sent', 'partly_signed', 'signed', 'declined', 'expired', 'revoked', 'voided'] as const;
export const signRequestStatusSchema = z.enum(SIGN_REQUEST_STATUSES);
export type SignRequestStatus = z.infer<typeof signRequestStatusSchema>;

/** A signer's own progress. `pending` = in an ordered request and not yet invited. */
export const SIGN_SIGNER_STATUSES = ['pending', 'sent', 'opened', 'verified', 'signed', 'declined'] as const;
export const signSignerStatusSchema = z.enum(SIGN_SIGNER_STATUSES);
export type SignSignerStatus = z.infer<typeof signSignerStatusSchema>;

/** Why a request was voided by the system. */
export const SIGN_VOID_REASONS = ['terms_changed', 'record_deleted'] as const;
export type SignVoidReason = (typeof SIGN_VOID_REASONS)[number];

export const SIGN_SEAL_STATUSES = ['pending', 'sealing', 'sealed', 'failed'] as const;
export type SignSealStatus = (typeof SIGN_SEAL_STATUSES)[number];

/** Limits, shared so the web can show them and the API enforces the same numbers. */
export const SIGN_MAX_SIGNERS = 10;
export const SIGN_CODE_LENGTH = 6;
/** A code is good for ten minutes (the mock says so). */
export const SIGN_CODE_TTL_MINUTES = 10;
/** Wrong codes that lock a signer's link. Cumulative per link: asking for a new code does not give new tries. */
export const SIGN_CODE_MAX_ATTEMPTS = 5;
/** A verified signer's session lasts this long. */
export const SIGN_SESSION_MINUTES = 30;

/** What a signer fills in. At most one signature, one date and one agree box; up to five extra text fields. */
export const signFieldSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('signature') }),
  /** `auto` fills today's date and the signer cannot change it; `pick` lets them choose (today or an earlier day). */
  z.object({ type: z.literal('date'), mode: z.enum(['auto', 'pick']).default('auto') }),
  /** The "I have read the document and agree to sign it electronically" box. */
  z.object({ type: z.literal('agree') }),
  z.object({
    type: z.literal('text'),
    /** Stable key the sign body answers under. Omitted = made from the label. */
    key: z.string().regex(/^[a-z][a-z0-9_]{0,29}$/).optional(),
    label: z.string().trim().min(1).max(80),
    required: z.boolean().default(true),
  }),
]);
export type SignField = z.infer<typeof signFieldSchema>;

export const DEFAULT_SIGN_FIELDS: SignField[] = [{ type: 'signature' }, { type: 'date', mode: 'auto' }, { type: 'agree' }];

const fieldListSchema = z
  .array(signFieldSchema)
  .min(1)
  .max(8)
  .superRefine((fields, ctx) => {
    for (const t of ['signature', 'date', 'agree'] as const) {
      if (fields.filter((f) => f.type === t).length > 1) ctx.addIssue({ code: 'custom', message: `at most one "${t}" field per signer` });
    }
    if (fields.filter((f) => f.type === 'text').length > 5) ctx.addIssue({ code: 'custom', message: 'at most 5 text fields per signer' });
    if (!fields.some((f) => f.type === 'signature' || f.type === 'agree')) {
      ctx.addIssue({ code: 'custom', message: 'a signer needs a signature or an agree box, or signing means nothing' });
    }
    const keys = fields.flatMap((f) => (f.type === 'text' && f.key ? [f.key] : []));
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', message: 'text field keys must be unique' });
  });

export const signSignerInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.email().max(320),
  fields: fieldListSchema.optional(),
});
export type SignSignerInput = z.infer<typeof signSignerInputSchema>;

/** What to sign. `record` = this record's title and description, snapshotted; `attachment` = a PDF attached to this record. */
export const signTermsInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('record') }),
  z.object({ kind: z.literal('attachment'), attachment_id: z.uuid() }),
]);
export type SignTermsInput = z.infer<typeof signTermsInputSchema>;

/**
 * What changes on the record when everyone has signed. Both optional. `status_field_id` + `status_option_id` go together (a select
 * field and one of ITS options); `date_field_id` is a date field that receives the completion date.
 */
export const signOnSignedSchema = z
  .object({
    status_field_id: z.uuid().optional(),
    status_option_id: z.uuid().optional(),
    date_field_id: z.uuid().optional(),
  })
  .refine((v) => (v.status_field_id === undefined) === (v.status_option_id === undefined), {
    message: 'status_field_id and status_option_id go together',
  });
export type SignOnSigned = z.infer<typeof signOnSignedSchema>;

export const createSignRequestSchema = z
  .object({
    /** Shown to signers and on the certificate. Omitted = the record's title (or the PDF's file name). */
    title: z.string().trim().min(1).max(200).optional(),
    terms: signTermsInputSchema,
    signers: z.array(signSignerInputSchema).min(1).max(SIGN_MAX_SIGNERS),
    /** true = signer 2 is invited only after signer 1 has signed, and so on, in the order given. */
    in_order: z.boolean().default(false),
    /** The last day the link works (end of that day, UTC). Omitted = 30 days after sending. Must be today or later. */
    due_date: z.iso.date().optional(),
    /** A note to the signers, shown in the email and on the signer page. */
    message: z.string().trim().min(1).max(1000).optional(),
    on_signed: signOnSignedSchema.optional(),
    /** false = save a draft and send it later with POST .../send. */
    send: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.signers.forEach((s, i) => {
      const e = s.email.trim().toLowerCase();
      if (seen.has(e)) ctx.addIssue({ code: 'custom', path: ['signers', i, 'email'], message: 'each signer needs a different email' });
      seen.add(e);
    });
  });
export type CreateSignRequestInput = z.infer<typeof createSignRequestSchema>;

export const remindSignRequestSchema = z.object({
  /** Remind one signer. Omitted = every signer who has been invited and has not signed. */
  signer_id: z.uuid().optional(),
});
export type RemindSignRequestInput = z.infer<typeof remindSignRequestSchema>;

export const signRequestListQuerySchema = z.object({
  record_id: z.uuid().optional(),
  status: signRequestStatusSchema.optional(),
  /** Requests that have a signer with this email (case-insensitive). */
  signer_email: z.email().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type SignRequestListQuery = z.infer<typeof signRequestListQuerySchema>;

/* ------------------------------------------------------------------ sender-side read shapes */

export const signTimelineEntrySchema = z.object({
  id: z.uuid(),
  type: z.string(),
  signer_id: z.uuid().nullable(),
  /** The member behind it (sender-side events), or null for a signer's or the system's own. */
  actor_id: z.string().nullable(),
  source: z.string().nullable(),
  at: z.iso.datetime(),
});
export type SignTimelineEntry = z.infer<typeof signTimelineEntrySchema>;

export const signSignerViewSchema = z.object({
  id: z.uuid(),
  position: z.number().int(),
  name: z.string(),
  email: z.string(),
  status: signSignerStatusSchema,
  fields: z.array(signFieldSchema),
  invited_at: z.iso.datetime().nullable(),
  opened_at: z.iso.datetime().nullable(),
  verified_at: z.iso.datetime().nullable(),
  signed_at: z.iso.datetime().nullable(),
  declined_at: z.iso.datetime().nullable(),
  decline_note: z.string().nullable(),
  /** Five wrong codes locked this link. Reminding the signer issues a new link and clears it. */
  locked: z.boolean(),
  last_reminded_at: z.iso.datetime().nullable(),
  /** Only on the caller's OWN signer row (the signer's email is the caller's own sign-in email): lets the sender open "Sign now". The code still goes to that inbox. */
  own_sign_url: z.string().nullable(),
});
export type SignSignerView = z.infer<typeof signSignerViewSchema>;

export const signRequestViewSchema = z.object({
  id: z.uuid(),
  workspace_id: z.uuid(),
  database_id: z.uuid(),
  record_id: z.uuid(),
  title: z.string(),
  status: signRequestStatusSchema,
  in_order: z.boolean(),
  message: z.string().nullable(),
  due_date: z.string().nullable(),
  expires_at: z.iso.datetime().nullable(),
  terms: z.object({
    kind: z.enum(['record', 'attachment']),
    /** SHA-256 (hex) of the terms as snapshotted at send. The sealed PDF's audit page carries the same value. */
    hash: z.string().nullable(),
    filename: z.string().nullable(),
    pages: z.number().int().nullable(),
  }),
  on_signed: signOnSignedSchema.nullable(),
  signers: z.array(signSignerViewSchema),
  void_reason: z.enum(SIGN_VOID_REASONS).nullable(),
  seal_status: z.enum(SIGN_SEAL_STATUSES).nullable(),
  sealed: z
    .object({ hash: z.string(), size: z.number().int(), filename: z.string(), attachment_id: z.uuid().nullable(), download_path: z.string() })
    .nullable(),
  created_by: z.string().nullable(),
  created_at: z.iso.datetime(),
  sent_at: z.iso.datetime().nullable(),
  completed_at: z.iso.datetime().nullable(),
  timeline: z.array(signTimelineEntrySchema),
});
export type SignRequestView = z.infer<typeof signRequestViewSchema>;

export const signRequestListSchema = z.object({
  data: z.array(signRequestViewSchema.omit({ timeline: true })),
  next_cursor: z.string().nullable(),
});
export type SignRequestList = z.infer<typeof signRequestListSchema>;

/* ------------------------------------------------------------------ signer side (public, no account) */

export const signVerifyCodeSchema = z.object({ code: z.string().regex(/^\d{6}$/, 'the code is six digits') });
export type SignVerifyCodeInput = z.infer<typeof signVerifyCodeSchema>;

/** After completion a signer's link downloads the sealed copy and nothing else, for this many days from `completed_at`. */
export const SIGN_COMPLETED_LINK_DAYS = 30;
export const SIGN_MAX_SIGNATURE_BYTES = 262_144;

export const signSubmitSchema = z.object({
  /** Required when the signer has a signature field. `typed` = their name as text; `drawn` = a PNG data URL (at most 256 KB). */
  signature: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('typed'), text: z.string().trim().min(1).max(120) }),
      z.object({ kind: z.literal('drawn'), image: z.string().max(400_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'a PNG data URL') }),
    ])
    .optional(),
  /** Required when the signer's date field is `pick`; ignored (the server's today is used) when it is `auto`. */
  date: z.iso.date().optional(),
  /** Must be true when the signer has an agree field. */
  agree: z.boolean().optional(),
  /** Answers to the extra text fields, by key. */
  values: z.record(z.string(), z.string().max(500)).default({}),
});
export type SignSubmitInput = z.infer<typeof signSubmitSchema>;

export const signDeclineSchema = z.object({ note: z.string().trim().min(1).max(1000).optional() });
export type SignDeclineInput = z.infer<typeof signDeclineSchema>;

/** What a signer's page shows BEFORE the code: nothing of the terms, only who is asking and what for. */
export const signerPageSchema = z.object({
  /** `code` = needs a code first; `sign` = verified, may sign; `done` = this signer has signed; `closed` is never returned (a dead link is a 404). */
  stage: z.enum(['code', 'sign', 'done']),
  request: z.object({
    title: z.string(),
    workspace_name: z.string(),
    requested_by: z.string().nullable(),
    message: z.string().nullable(),
    due_date: z.string().nullable(),
    in_order: z.boolean(),
    complete: z.boolean(),
  }),
  signer: z.object({
    name: z.string(),
    email_masked: z.string(),
    status: signSignerStatusSchema,
    fields: z.array(signFieldSchema),
    signed_at: z.iso.datetime().nullable(),
  }),
  code: z.object({ length: z.number().int(), ttl_minutes: z.number().int(), max_attempts: z.number().int(), locked: z.boolean() }),
  /** Signed signers only: until when this link still downloads the sealed copy (30 days from completion). null otherwise. */
  download_until: z.iso.datetime().nullable(),
  /** After the code only: who else signs and how far they are (names and states, never emails). */
  others: z.array(z.object({ name: z.string(), status: signSignerStatusSchema })).nullable(),
});
export type SignerPage = z.infer<typeof signerPageSchema>;

export const signerSessionSchema = z.object({
  /** Send as the `x-sign-session` header on the document, sign, decline and sealed calls. */
  session: z.string(),
  expires_at: z.iso.datetime(),
});
export type SignerSession = z.infer<typeof signerSessionSchema>;
