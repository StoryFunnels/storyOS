import { describe, expect, it } from 'vitest';
import type { SignSignerView } from '@storyos/schemas';
import { classify } from '@/app/sign/[token]/sign-api';
import { confirmRevokeSignRequest } from '@/lib/settings-confirmations';
import { requestProblems, rowFields } from './request-dialog';
import { awaitsSigners, fieldChipLabel, hasInk, orderSentence, requestActions, signErrorMessage, signListIsNotForYou, signerTrail, termsParagraphs } from './model';

const signer = (over: Partial<SignSignerView>): SignSignerView => ({
  id: 'a', position: 0, name: 'Tomás Reyes', email: 'tomas@harborbakery.example', status: 'sent', fields: [], invited_at: null, opened_at: null,
  verified_at: null, signed_at: null, declined_at: null, decline_note: null, locked: false, last_reminded_at: null, own_sign_url: null, ...over,
});

describe('what the sender may do with a request (ticket #1440)', () => {
  it('sends a draft, reminds and revokes a request in play, and offers nothing once it has ended', () => {
    const s = [signer({ status: 'opened' })];
    expect(requestActions({ status: 'draft', signers: s })).toEqual({ send: true, remind: false, revoke: true });
    expect(requestActions({ status: 'sent', signers: s })).toEqual({ send: false, remind: true, revoke: true });
    expect(requestActions({ status: 'partly_signed', signers: s })).toEqual({ send: false, remind: true, revoke: true });
    for (const status of ['signed', 'declined', 'revoked', 'voided', 'expired'] as const) {
      expect(requestActions({ status, signers: s })).toEqual({ send: false, remind: false, revoke: false });
    }
  });
  it('does not offer Remind when nobody could take one (the API would answer sign_nobody_to_remind)', () => {
    const waiting = [signer({ status: 'signed' }), signer({ status: 'pending' })];
    expect(requestActions({ status: 'partly_signed', signers: waiting }).remind).toBe(false);
  });
  it('a locked signer is still someone a reminder reaches (it issues a new link)', () => {
    expect(requestActions({ status: 'sent', signers: [signer({ status: 'sent', locked: true })] }).remind).toBe(true);
  });
});

describe('the line under a signer', () => {
  it('reads as what happened, in order, and says why a signer who has not been invited yet is waiting', () => {
    expect(signerTrail(signer({ status: 'pending' }))).toBe('tomas@harborbakery.example · waits for the signer before');
    expect(signerTrail(signer({ status: 'opened', invited_at: '2026-12-16T14:32:00Z', opened_at: '2026-12-16T14:40:00Z' }), { withEmail: false })).toBe('Link sent 14:32 · opened 14:40');
    expect(signerTrail(signer({ status: 'signed', verified_at: '2026-12-16T14:29:00Z', signed_at: '2026-12-16T14:32:00Z' }))).toBe('tomas@harborbakery.example · code confirmed 14:29 · signed 14:32');
    expect(signerTrail(signer({ status: 'opened', invited_at: '2026-12-16T14:32:00Z', opened_at: '2026-12-16T14:40:00Z' }))).toBe('tomas@harborbakery.example · link sent 14:32 · opened 14:40');
    expect(signerTrail(signer({ status: 'declined', declined_at: '2026-12-02T09:00:00Z', decline_note: 'Waiting for the revised price.' }))).toContain('declined 2 Dec: “Waiting for the revised price.”');
  });
});

describe('the request form', () => {
  const ok = { name: 'Tomás Reyes', email: 'tomas@harborbakery.example', fixed: { signature: true, date: true, agree: true }, texts: [] as string[] };
  it('lets a complete form go', () => {
    expect(requestProblems([ok], '', '2026-12-19')).toEqual([]);
  });
  it('names what is missing, per signer, and refuses a form with nobody on it', () => {
    expect(requestProblems([], '', '2026-12-19')).toEqual(['Add at least one signer.']);
    expect(requestProblems([{ ...ok, name: ' ', email: 'nope' }], '', '2026-12-19')).toEqual(['Signer 1 needs a name.', 'Signer 1 needs a valid email.']);
  });
  it('refuses the same address twice, whatever its case, and a signer with neither signature nor agree box', () => {
    expect(requestProblems([ok, { ...ok, name: 'T2', email: 'TOMAS@harborbakery.example' }], '', '2026-12-19')).toContain('TOMAS@harborbakery.example is on the list twice.');
    expect(requestProblems([{ ...ok, fixed: { signature: false, date: true, agree: false } }], '', '2026-12-19')).toEqual(['Tomás Reyes needs a signature or an “I agree” box.']);
    // The other way round is fine: agree alone means something, which is the API's own rule.
    expect(requestProblems([{ ...ok, fixed: { signature: false, date: false, agree: true } }], '', '2026-12-19')).toEqual([]);
  });
  it('refuses a due day that has passed and accepts today', () => {
    expect(requestProblems([ok], '2026-12-18', '2026-12-19')).toEqual(['The due date has already passed.']);
    expect(requestProblems([ok], '2026-12-19', '2026-12-19')).toEqual([]);
  });
  it('sends the fields the chips say, in the API\'s order, with extra text fields last and required', () => {
    expect(rowFields({ fixed: { signature: true, date: true, agree: true }, texts: ['Job title'] })).toEqual([
      { type: 'signature' }, { type: 'date', mode: 'auto' }, { type: 'agree' }, { type: 'text', label: 'Job title', required: true },
    ]);
    expect(rowFields({ fixed: { signature: true, date: false, agree: false }, texts: [] })).toEqual([{ type: 'signature' }]);
    expect(fieldChipLabel({ type: 'text', label: 'Job title', required: true })).toBe('Job title');
  });
  it('words who goes first, with "you" a person who takes "get" and "your"', () => {
    expect(orderSentence(['Tomás', 'you'], true)).toBe('Tomás signs first. You get your link when Tomás has signed. Everyone gets the sealed PDF at the end.');
    expect(orderSentence(['you', 'Tomás'], true)).toBe('You sign first. Tomás gets their link when you have signed. Everyone gets the sealed PDF at the end.');
    expect(orderSentence(['Tomás', 'Maya'], false)).toBe('Everyone gets their link now. Everyone gets the sealed PDF at the end.');
    expect(orderSentence(['Tomás'], true)).toBe('They get the sealed PDF when they have signed.');
  });
});

describe('the revoke confirmation', () => {
  it('says who loses a link, by count', () => {
    expect(confirmRevokeSignRequest('NDA', 0).message).toContain('Nobody has been sent a link yet.');
    expect(confirmRevokeSignRequest('NDA', 1).message).toContain('1 person who has not signed yet loses their link.');
    expect(confirmRevokeSignRequest('NDA', 3).message).toContain('3 people who have not signed yet lose their links.');
    expect(confirmRevokeSignRequest('NDA', 3).danger).toBe(true);
  });
});

describe('what the server\'s errors mean', () => {
  it('knows the renderer is missing and says so in words', () => {
    expect(signErrorMessage({ error: { code: 'pdf_export_not_configured', message: 'x' } }, 'f')).toContain('PDF renderer');
    expect(signErrorMessage({ error: { code: 'something_else', message: 'Server words' } }, 'f')).toBe('Server words');
    expect(signErrorMessage(null, 'fallback')).toBe('fallback');
  });
  it('the signer page tells a dead link from a lost session from a wrong code', () => {
    expect(classify(404, null)).toEqual({ kind: 'dead' });
    expect(classify(401, { error: { code: 'sign_code_required' } })).toEqual({ kind: 'session' });
    expect(classify(422, { error: { code: 'sign_code_invalid', meta: { attempts_left: 3 } } })).toEqual({ kind: 'code_invalid', attemptsLeft: 3 });
    expect(classify(422, { error: { code: 'sign_code_expired' } })).toEqual({ kind: 'code_expired' });
    expect(classify(423, { error: { code: 'sign_link_locked' } })).toEqual({ kind: 'locked' });
    expect(classify(429, null)).toEqual({ kind: 'rate' });
    expect(classify(422, { error: { code: 'sign_invalid', meta: { issues: ['Sign the page.'] } } })).toEqual({ kind: 'invalid', issues: ['Sign the page.'] });
    expect(classify(500, { error: { message: 'boom' } })).toEqual({ kind: 'other', message: 'boom' });
  });
});

describe('the terms as a signer reads them', () => {
  it('turns editor blocks into lines, numbering lists and bulleting bullets', () => {
    const blocks = [
      { type: 'heading', content: [{ type: 'text', text: 'Mutual NDA' }] },
      { type: 'numberedListItem', content: [{ type: 'text', text: 'First' }] },
      { type: 'numberedListItem', content: [{ type: 'text', text: 'Second ' }, { type: 'text', text: 'half' }] },
      { type: 'paragraph', content: [] },
      { type: 'bulletListItem', content: [{ type: 'text', text: 'Point' }] },
      { type: 'numberedListItem', content: [{ type: 'text', text: 'Fresh list' }] },
    ];
    expect(termsParagraphs(blocks)).toEqual(['Mutual NDA', '1. First', '2. Second half', '', '• Point', '1. Fresh list']);
    expect(termsParagraphs(null)).toEqual([]);
  });
  it('knows a blank signature pad from one with ink', () => {
    expect(hasInk(new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
    expect(hasInk(new Uint8ClampedArray([0, 0, 0, 0, 17, 24, 39, 255]))).toBe(true);
  });
});

describe('the Signatures card refreshes only while it can still change (ticket #1469)', () => {
  it('polls for sent and partly signed', () => {
    expect(awaitsSigners([{ status: 'sent', seal_status: null }])).toBe(true);
    expect(awaitsSigners([{ status: 'signed', seal_status: 'sealed' }, { status: 'partly_signed', seal_status: null }])).toBe(true);
  });
  it('keeps polling after the last signature while the sealed copy is built (pending, sealing)', () => {
    expect(awaitsSigners([{ status: 'signed', seal_status: 'pending' }])).toBe(true);
    expect(awaitsSigners([{ status: 'signed', seal_status: 'sealing' }])).toBe(true);
  });
  it('stops once the sealed copy exists or the seal failed', () => {
    expect(awaitsSigners([{ status: 'signed', seal_status: 'sealed' }])).toBe(false);
    expect(awaitsSigners([{ status: 'signed', seal_status: 'failed' }])).toBe(false);
  });
  it('stops for a draft and every other finished state, and when nothing is loaded', () => {
    for (const status of ['draft', 'declined', 'revoked', 'voided', 'expired'] as const) expect(awaitsSigners([{ status, seal_status: null }]), status).toBe(false);
    expect(awaitsSigners([])).toBe(false);
    expect(awaitsSigners(undefined)).toBe(false);
  });
});

describe('the signature list for someone who may not see it (ticket #1531)', () => {
  it('a 403 is not an error: the card shows nothing', () => {
    expect(signListIsNotForYou(403)).toBe(true);
  });
  it('every other refusal is still an error', () => {
    for (const s of [401, 404, 429, 500, undefined]) expect(signListIsNotForYou(s)).toBe(false);
  });
});
