import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Dialog } from '@/components/ui/dialog';
import { ReplaceKeyForm } from './replace-key-dialog';
import type { ReplaceKeyView } from './replace-key-dialog';
import { replaceKeyBody, replaceKeyField, replaceKeySuccess } from '@/lib/replace-key';
import { connectionCardModel } from '@/lib/connection-card';

// Built at runtime: a literal key-shaped string trips secret scanners.
const KEY = ['rk', 'test', '51NfakeNEWKEYNEWKEY1234'].join('_');
const html = (provider: string, view: ReplaceKeyView) =>
  // DialogClose needs the Dialog root around it, as it has in the real dialog.
  renderToStaticMarkup(createElement(Dialog, { open: true }, createElement(ReplaceKeyForm, { provider, name: 'Stripe (live)', view, onChange: () => {}, onSubmit: () => {} })));

describe('Replace key (ticket #1472)', () => {
  it('the field is a password input with autocomplete off, and says which key to paste', () => {
    const out = html('stripe', { kind: 'form', value: '', refusal: null, busy: false });
    expect(out).toContain('type="password"');
    expect(out).toContain('autoComplete="off"');
    expect(out).toContain('New restricted key');
    expect(out).toContain('same Stripe account');
    expect(out).toContain('never shown again');
    expect(out).not.toContain('role="alert"');
  });

  it('the server\'s plain refusal is shown where the key was typed, as an alert tied to the field', () => {
    const msg = 'That key belongs to a different Stripe account (“Other Co”) than this connection (“Pinewood”).';
    const out = html('stripe', { kind: 'form', value: '', refusal: msg, busy: false });
    expect(out).toContain('role="alert"');
    expect(out).toContain('different Stripe account');
    expect(out).toContain('aria-invalid="true"');
    expect(out).toContain('aria-describedby="replace-key-refusal"');
  });

  it('the button is off while nothing is typed and while the server is checking', () => {
    expect(html('stripe', { kind: 'form', value: '', refusal: null, busy: false })).toMatch(/<button[^>]*disabled[^>]*>Replace key/);
    expect(html('stripe', { kind: 'form', value: '  ', refusal: null, busy: false })).toMatch(/<button[^>]*disabled/);
    const busy = html('stripe', { kind: 'form', value: KEY, refusal: null, busy: true });
    expect(busy).toMatch(/<button[^>]*disabled[^>]*>Checking…/);
  });

  it('the success state says the connection is the same one and how many sources are back, and does not contain the key', () => {
    const out = html('stripe', { kind: 'done', message: replaceKeySuccess('Stripe (live)', 7), identityChecked: true });
    expect(out).toContain('same one');
    expect(out).toContain('7 sources are back to work');
    expect(out).toContain('Done');
    expect(out).not.toContain('<input');
    expect(out).not.toContain(KEY);
    expect(replaceKeySuccess('X', 1)).toContain('1 source is back to work');
    expect(replaceKeySuccess('X', 0)).toContain('Nothing that uses it needed attention');
  });

  it('the body names the provider\'s own field, trimmed, and is null for nothing; a provider with no single key is not offered', () => {
    expect(replaceKeyBody('stripe', ` ${KEY} `)).toEqual({ auth: { api_key: KEY } });
    expect(replaceKeyBody('shopify', 'tok')).toEqual({ auth: { access_token: 'tok' } });
    expect(replaceKeyBody('stripe', '   ')).toBeNull();
    for (const p of ['smtp', 'http', 'google', 'linkedin', 'meta', 'youtube', 'x']) expect(replaceKeyField(p), p).toBeNull();
    expect(html('smtp', { kind: 'form', value: '', refusal: null, busy: false })).toBe('');
  });

  it('the card offers Replace key between Test and Disconnect only when the provider can, and a broken key points at it, not at reconnecting', () => {
    const offered = connectionCardModel({ availability: 'connectable', connection: { status: 'active' }, replaceKey: true });
    expect(offered.actions).toEqual(['test', 'replace_key', 'disconnect']);
    expect(connectionCardModel({ availability: 'connectable', connection: { status: 'active' } }).actions).toEqual(['test', 'disconnect']);
    const broken = connectionCardModel({ availability: 'connectable', connection: { status: 'error' }, replaceKey: true });
    expect(broken.summary).toContain('replace it');
    expect(broken.summary).not.toContain('connect it again');
  });

  it('warns, visibly and in plain words, when the account could not be confirmed, and keeps the sources line; says nothing when it was', () => {
    const message = replaceKeySuccess('Stripe (live)', 7);
    const warned = html('stripe', { kind: 'done', message, identityChecked: false });
    expect(warned).toContain("We couldn&#x27;t confirm this key belongs to the same Stripe account. If it doesn&#x27;t, your databases will mix two accounts.");
    expect(warned).toContain('data-testid="replace-key-unverified"');
    expect(warned).toContain('7 sources are back to work');
    const clean = html('stripe', { kind: 'done', message, identityChecked: true });
    expect(clean).not.toContain('replace-key-unverified');
    expect(clean).not.toContain('confirm this key');
    // Not Stripe: the same sentence without naming Stripe.
    const other = html('openai', { kind: 'done', message, identityChecked: false });
    expect(other).toContain('belongs to the same account.');
    expect(other).not.toContain('Stripe account');
  });
});
