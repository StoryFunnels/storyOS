// Sign requests (ticket #1440, API ticket #1439): the words and small decisions both screens share, as pure functions so they can be
// tested without a browser. Nothing here fetches.
import { formatDayLabel, type DayLabelStyle } from '@/lib/format';
import type { SignField, SignRequestStatus, SignRequestView, SignSignerStatus, SignSignerView } from '@storyos/schemas';

/** What a request is called in a pill. `partly_signed` reads as the useful half of the sentence, not the state name. */
export const REQUEST_STATUS_LABEL: Record<SignRequestStatus, string> = {
  draft: 'Draft',
  sent: 'Out for signature',
  partly_signed: 'Partly signed',
  signed: 'Signed',
  declined: 'Declined',
  expired: 'Expired',
  revoked: 'Revoked',
  voided: 'Voided',
};

/** A signer's pill. `sent` = the link has gone out and nothing more has happened; `verified` = the code was confirmed, not signed yet. */
export const SIGNER_STATUS_LABEL: Record<SignSignerStatus, string> = {
  pending: 'Waiting for their turn',
  sent: 'Link sent',
  opened: 'Opened',
  verified: 'Code confirmed',
  signed: 'Signed',
  declined: 'Declined',
};

/** The colour names OptionChip understands. Green = done, red = ended against, amber = needs a nudge, indigo = in progress. */
export const SIGNER_STATUS_COLOR: Record<SignSignerStatus, string> = {
  pending: 'gray',
  sent: 'gray',
  opened: 'indigo',
  verified: 'indigo',
  signed: 'green',
  declined: 'red',
};
export const REQUEST_STATUS_COLOR: Record<SignRequestStatus, string> = {
  draft: 'gray',
  sent: 'indigo',
  partly_signed: 'indigo',
  signed: 'green',
  declined: 'red',
  expired: 'gray',
  revoked: 'gray',
  voided: 'gray',
};

/** A request nobody can act on any more. Matches the API's final states. */
export const FINAL_REQUEST_STATUSES: readonly SignRequestStatus[] = ['signed', 'declined', 'revoked', 'voided', 'expired'];
/** How often an open record re-reads its signature requests while someone else may still sign. */
export const SIGN_REFRESH_MS = 5000;
/** Poll while someone can still sign (sent, partly signed) AND while the sealed copy is still being built: a request turns `signed` first,
 *  and `seal_status` runs pending -> sealing -> sealed after it, with the Sealed PDF link keyed on `sealed`. Stopping at `signed` left the
 *  card stale in that window. Stop on sealed or failed, and for a draft and every other finished state, which never change on their own. */
export const awaitsSigners = (requests: readonly Pick<SignRequestView, 'status' | 'seal_status'>[] | undefined): boolean =>
  !!requests?.some(
    (r) => r.status === 'sent' || r.status === 'partly_signed' || (r.status === 'signed' && (r.seal_status === 'pending' || r.seal_status === 'sealing')),
  );

export const isLive = (r: Pick<SignRequestView, 'status'>) => !FINAL_REQUEST_STATUSES.includes(r.status);

/** What the person can do with a request, decided from its state in one place (the buttons never re-derive this). */
export function requestActions(r: Pick<SignRequestView, 'status' | 'signers'>): { send: boolean; remind: boolean; revoke: boolean } {
  const open = r.status === 'sent' || r.status === 'partly_signed';
  return {
    send: r.status === 'draft',
    // Reminding needs someone who has been invited and has not signed: the API answers sign_nobody_to_remind otherwise.
    remind: open && r.signers.some((s) => s.status !== 'pending' && s.status !== 'signed' && s.status !== 'declined'),
    revoke: open || r.status === 'draft',
  };
}

/** The fields a signer gets, in the words the mock uses on the chips. */
export function fieldChipLabel(f: SignField): string {
  switch (f.type) {
    case 'signature': return 'Signature';
    case 'date': return 'Date';
    case 'agree': return 'I agree';
    case 'text': return f.label;
  }
}

// Dates go through the one shared formatter (lib/format). The API's day is a UTC day, so every label is read in UTC, in en-GB
// order ("5 Jan 2026"), which is also what the mock writes.
const day = (iso: string): Date => new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
const label = (iso: string | null | undefined, style: DayLabelStyle): string =>
  iso ? formatDayLabel(day(iso), style, { utc: true, locale: 'en-GB' }) : '';

/** `Mon, 5 Jan 2026`. */
export const fmtDay = (iso: string | null | undefined): string =>
  iso ? `${label(iso, 'weekdayShort')}, ${label(iso, 'monthDayYear')}` : '';
/** `2 Dec 2026`: a day with its year, no weekday. */
export const fmtDate = (iso: string | null | undefined): string => label(iso, 'monthDayYear');
/** `2 Dec`. */
export const fmtShortDay = (iso: string | null | undefined): string => label(iso, 'monthDay');
/** `14:32`, UTC: the ISO time itself, so no locale can reorder it. */
export const fmtClock = (iso: string | null | undefined): string => (iso && iso.length >= 16 ? iso.slice(11, 16) : '');
export const fmtWhen = (iso: string): string => `${fmtDate(iso)}, ${fmtClock(iso)} UTC`;

/** One line under a signer's name: what has happened so far, in order, the way the mock's rows read. */
export function signerTrail(s: SignSignerView, opts: { withEmail?: boolean } = {}): string {
  const withEmail = opts.withEmail ?? true;
  const bits = withEmail ? [s.email] : [];
  if (s.status === 'pending') return withEmail ? `${s.email} · waits for the signer before` : 'Waits for the signer before';
  if (s.verified_at) bits.push(`code confirmed ${fmtClock(s.verified_at)}`);
  if (s.signed_at) bits.push(`signed ${fmtClock(s.signed_at)}`);
  else if (s.declined_at) bits.push(`declined ${fmtShortDay(s.declined_at)}${s.decline_note ? `: “${s.decline_note}”` : ''}`);
  else {
    if (s.invited_at) bits.push(`link sent ${fmtClock(s.invited_at)}`);
    if (s.opened_at) bits.push(`opened ${fmtClock(s.opened_at)}`);
  }
  const line = bits.join(' · ');
  return withEmail ? line : line.charAt(0).toUpperCase() + line.slice(1);
}

/** The sentence under the Due field in the request dialog: who goes first, who waits, who gets the sealed PDF. */
export function orderSentence(names: string[], inOrder: boolean): string {
  const [first, second] = names;
  if (!first) return '';
  if (names.length < 2) return 'They get the sealed PDF when they have signed.';
  if (!inOrder) return 'Everyone gets their link now. Everyone gets the sealed PDF at the end.';
  const cap = (n: string) => (n === 'you' ? 'You' : n);
  const verb = (n: string, v: string) => (n === 'you' ? v : `${v}s`);
  return `${cap(first)} ${verb(first, 'sign')} first. ${cap(second ?? '')} ${verb(second ?? '', 'get')} ${second === 'you' ? 'your' : 'their'} link when ${first === 'you' ? 'you have' : `${first} has`} signed. Everyone gets the sealed PDF at the end.`;
}

/** Plain words for the API's sign_* error codes; anything else falls back to the server's own message. */
const ERROR_WORDS: Record<string, string> = {
  pdf_export_not_configured: 'Sending needs the PDF renderer, and this server does not have one set up.',
  pdf_export_unavailable: 'The PDF renderer is not answering right now. Nothing was sent; try again in a moment.',
  sign_rate_limited: 'Too many signature requests or reminders just now. Wait a little and try again.',
  sign_nobody_to_remind: 'Nobody is waiting on a reminder: everyone has signed or has not been invited yet.',
  sign_due_date_past: 'The due date has already passed. Pick today or a later day.',
  sign_terms_not_pdf: 'That attachment is not a PDF.',
  sign_terms_invalid_pdf: 'That PDF could not be read. Attach it again.',
  sign_terms_empty: 'There is nothing to sign: the record has no text. Add some or attach a PDF.',
  sign_request_not_open: 'This request has already ended.',
  sign_request_state_changed: 'This request just changed. Reload and look again.',
  sign_request_illegal_transition: 'That cannot be done to a request in this state.',
};
/**
 * Ticket #1531: the list of a record's signature requests is a MEMBER route; a guest or viewer who can read the record is answered 403.
 * That is "you are not part of this", not a failure: the card shows nothing, as it does for a record never sent for signature, and the
 * record page does not draw a red error for a person who could do nothing about it. Any other refusal is still an error.
 */
export function signListIsNotForYou(status: number | undefined): boolean {
  return status === 403;
}

export function signErrorMessage(error: unknown, fallback: string): string {
  const e = (error ?? {}) as { error?: { code?: string; message?: string; details?: Array<{ message?: string }> } };
  const code = e.error?.code;
  if (code && ERROR_WORDS[code]) return ERROR_WORDS[code]!;
  return e.error?.details?.find((d) => d.message)?.message ?? e.error?.message ?? fallback;
}

/** Record terms arrive as editor blocks. The signer reads them as paragraphs: text only, one block per line, lists numbered. */
export function termsParagraphs(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  const out: string[] = [];
  let n = 0;
  for (const b of blocks as Array<{ type?: string; content?: unknown }>) {
    const text = Array.isArray(b.content)
      ? (b.content as Array<{ text?: string; content?: unknown }>)
          .map((c) => (typeof c.text === 'string' ? c.text : Array.isArray(c.content) ? termsParagraphs([{ content: c.content }]).join('') : ''))
          .join('')
      : typeof b.content === 'string' ? b.content : '';
    if (b.type === 'numberedListItem') { n += 1; out.push(`${n}. ${text}`); continue; }
    n = 0;
    if (b.type === 'bulletListItem') out.push(`• ${text}`);
    else out.push(text);
  }
  return out;
}

/** Blank signature pads submit a PNG with nothing drawn on it; the page asks the canvas, this decides from its pixel data. */
export function hasInk(rgba: Uint8ClampedArray | number[]): boolean {
  for (let i = 3; i < rgba.length; i += 4) if ((rgba[i] ?? 0) > 0) return true;
  return false;
}

/** The three steps over the signer's page: confirm, read, sign. Reading and signing are one page; the stepper says which you are on. */
export type SignStep = 1 | 2 | 3;
export const SIGN_STEPS: { n: SignStep; label: string }[] = [
  { n: 1, label: 'Confirm it’s you' },
  { n: 2, label: 'Read' },
  { n: 3, label: 'Sign' },
];
