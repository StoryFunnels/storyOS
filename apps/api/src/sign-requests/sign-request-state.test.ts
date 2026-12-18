import { describe, expect, it } from 'vitest';
import { SIGN_SIGNER_STATUSES, SIGN_REQUEST_STATUSES } from '@storyos/schemas';
import { canMoveRequest, canMoveSigner, FINAL_REQUEST_STATUSES, OPEN_REQUEST_STATUSES, REQUEST_TRANSITIONS, SIGNER_TRANSITIONS } from './sign-request-state';

describe('sign request state table (ticket #1439)', () => {
  it('names every status exactly once on both sides', () => {
    expect(Object.keys(REQUEST_TRANSITIONS).sort()).toEqual([...SIGN_REQUEST_STATUSES].sort());
    expect(Object.keys(SIGNER_TRANSITIONS).sort()).toEqual([...SIGN_SIGNER_STATUSES].sort());
  });

  it('a final state has no way out, and every move lands on a real status', () => {
    for (const s of FINAL_REQUEST_STATUSES) expect(REQUEST_TRANSITIONS[s]).toEqual([]);
    for (const tos of Object.values(REQUEST_TRANSITIONS)) for (const to of tos) expect(SIGN_REQUEST_STATUSES).toContain(to);
    expect(canMoveRequest('signed', 'draft')).toBe(false);
    expect(canMoveRequest('revoked', 'sent')).toBe(false);
  });

  it('only a sent or partly signed request is open, and only an open one can be voided, expired or completed', () => {
    expect([...OPEN_REQUEST_STATUSES].sort()).toEqual(['partly_signed', 'sent']);
    for (const to of ['voided', 'expired', 'signed', 'declined'] as const) {
      expect(canMoveRequest('draft', to)).toBe(false);
      expect(canMoveRequest('sent', to)).toBe(true);
      expect(canMoveRequest('partly_signed', to)).toBe(true);
    }
  });

  it('a draft can be sent or revoked and nothing else; nobody skips to partly signed', () => {
    expect([...REQUEST_TRANSITIONS.draft].sort()).toEqual(['revoked', 'sent']);
    expect(canMoveRequest('draft', 'partly_signed')).toBe(false);
  });

  it('a signer cannot sign or decline without having confirmed the code', () => {
    expect(canMoveSigner('sent', 'signed')).toBe(false);
    expect(canMoveSigner('opened', 'signed')).toBe(false);
    expect(canMoveSigner('sent', 'declined')).toBe(false);
    expect(canMoveSigner('pending', 'verified')).toBe(false);
    expect(canMoveSigner('verified', 'signed')).toBe(true);
    expect(canMoveSigner('signed', 'declined')).toBe(false);
    expect(canMoveSigner('declined', 'signed')).toBe(false);
  });
});
