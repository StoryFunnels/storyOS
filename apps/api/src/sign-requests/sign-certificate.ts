import { escapeHtml } from '../mail/templates';
import type { SignField } from '@storyos/schemas';
import { textFieldKey } from './sign-terms';

/**
 * Ticket #1439 - the signature page and the "Signature certificate" page of the sealed PDF (the last two screens of the approved mocks):
 * one signature block per signer, then the audit trail with the SHA-256 of the terms, per signer the email, when the link was opened,
 * when the code was sent and confirmed, the signing time, how they signed, their extra answers, that they agreed, IP and device.
 *
 * IP and device live ONLY here and in the stored rows; nothing else renders them. Every value is escaped: names, answers and
 * user agents are typed by strangers. The page says what it is: an electronic signature with an audit trail.
 */
export interface CertificateSigner {
  name: string;
  email: string;
  status: string;
  openedAt: Date | null;
  codeSentAt: Date | null;
  verifiedAt: Date | null;
  signedAt: Date | null;
  declinedAt: Date | null;
  signatureKind: string | null;
  signatureText: string | null;
  /** A `data:image/png;base64,...` URL when they drew it. */
  signatureImage: string | null;
  signedDate: string | null;
  agreed: boolean | null;
  fieldValues: Record<string, string> | null;
  fields: SignField[];
  ip: string | null;
  userAgent: string | null;
}

const iso = (d: Date | null) => (d ? d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : 'not recorded');

export function certificateHtml(input: {
  title: string;
  workspaceName: string;
  requestId: string;
  termsHash: string;
  termsKind: 'record' | 'attachment';
  sentAt: Date | null;
  completedAt: Date | null;
  signers: CertificateSigner[];
}): string {
  const labelFor = (s: CertificateSigner, key: string) => {
    const f = s.fields.find((x) => x.type === 'text' && textFieldKey(x) === key);
    return f && f.type === 'text' ? f.label : key;
  };
  const sigBlock = (s: CertificateSigner) => `
    <div class="sig">
      <div class="sig-mark">${s.signatureImage ? `<img src="${s.signatureImage}" alt="Signature of ${escapeHtml(s.name)}" style="max-height:70px">` : `<span class="typed">${escapeHtml(s.signatureText ?? '')}</span>`}</div>
      <div class="sig-name">${escapeHtml(s.name)}</div>
      <div class="muted">${escapeHtml(s.email)}${s.signedDate ? ` &middot; ${escapeHtml(s.signedDate)}` : ''}</div>
    </div>`;
  const detail = (s: CertificateSigner) => `
    <tr><td colspan="2" class="h">${escapeHtml(s.name)} &lt;${escapeHtml(s.email)}&gt;</td></tr>
    <tr><td>Link opened</td><td>${iso(s.openedAt)}</td></tr>
    <tr><td>Code sent</td><td>${iso(s.codeSentAt)}</td></tr>
    <tr><td>Code confirmed</td><td>${iso(s.verifiedAt)}</td></tr>
    <tr><td>Signed</td><td>${iso(s.signedAt)}</td></tr>
    <tr><td>Signature</td><td>${s.signatureKind === 'drawn' ? 'Drawn' : s.signatureKind === 'typed' ? `Typed: ${escapeHtml(s.signatureText ?? '')}` : 'None required'}</td></tr>
    ${Object.entries(s.fieldValues ?? {}).map(([k, v]) => `<tr><td>${escapeHtml(labelFor(s, k))}</td><td>${escapeHtml(v)}</td></tr>`).join('')}
    <tr><td>Agreed to sign electronically</td><td>${s.agreed === null ? 'Not asked' : s.agreed ? 'Yes' : 'No'}</td></tr>
    <tr><td>IP address</td><td>${escapeHtml(s.ip ?? 'not recorded')}</td></tr>
    <tr><td>Device</td><td>${escapeHtml(s.userAgent ?? 'not recorded')}</td></tr>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { size: A4; margin: 18mm; }
    body { font-family: -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif; color: #0f1729; font-size: 11px; line-height: 1.45; }
    h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 14px; margin: 18px 0 6px; }
    .muted { color: #6b6658; } .sig { display: inline-block; width: 46%; vertical-align: top; margin: 0 2% 18px 0; border-top: 1px solid #0f1729; padding-top: 6px; }
    .sig-mark { min-height: 60px; } .typed { font-family: 'Brush Script MT', cursive; font-size: 28px; } .sig-name { font-weight: 600; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 10px; } td { padding: 3px 6px; border-bottom: 1px solid #e8e5df; vertical-align: top; } td:first-child { width: 34%; color: #3d3a30; }
    td.h { font-weight: 700; background: #faf7f1; } .hash { font-family: Menlo, monospace; word-break: break-all; }
    .page-break { page-break-before: always; }
  </style></head><body>
    <h1>Signatures</h1>
    <div class="muted">${escapeHtml(input.title)}</div>
    <div style="margin-top:14px">${input.signers.map(sigBlock).join('')}</div>
    <div class="page-break"></div>
    <h1>Signature certificate</h1>
    <div class="muted">An electronic signature with an audit trail, recorded by StoryOS for ${escapeHtml(input.workspaceName)}.</div>
    <h2>The document</h2>
    <table>
      <tr><td>Title</td><td>${escapeHtml(input.title)}</td></tr>
      <tr><td>Request</td><td class="hash">${escapeHtml(input.requestId)}</td></tr>
      <tr><td>Sent</td><td>${iso(input.sentAt)}</td></tr>
      <tr><td>Completed</td><td>${iso(input.completedAt)}</td></tr>
      <tr><td>SHA-256 of the ${input.termsKind === 'attachment' ? 'attached PDF' : 'terms (record title and description)'} as sent</td><td class="hash">${escapeHtml(input.termsHash)}</td></tr>
    </table>
    <h2>Signers</h2>
    <table>${input.signers.map(detail).join('')}</table>
    <p class="muted">The hash above is the SHA-256 of the terms exactly as they were sent. Anyone holding the original can recompute it and compare.</p>
  </body></html>`;
}
