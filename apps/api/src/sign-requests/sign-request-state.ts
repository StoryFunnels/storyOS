import type { SignRequestStatus, SignSignerStatus } from '@storyos/schemas';

/**
 * Ticket #1439 - the sign request state machine, as DATA, so it is enforced in one place (the service's `moveRequest` and
 * `moveSigner`) and tested without a database. A controller never decides a transition; it calls a service method, and the service
 * refuses anything this table does not list. The database write is a guarded UPDATE (`WHERE status = <from>`), so two racing callers
 * cannot both move the same row.
 *
 * Final states have no outgoing edge: signed, declined, revoked, voided and expired are where a request stops. A mistaken send is
 * fixed by revoking and sending a new one, never by reviving an old one.
 */
export const REQUEST_TRANSITIONS: Readonly<Record<SignRequestStatus, readonly SignRequestStatus[]>> = {
  draft: ['sent', 'revoked'],
  sent: ['partly_signed', 'signed', 'declined', 'revoked', 'voided', 'expired'],
  partly_signed: ['signed', 'declined', 'revoked', 'voided', 'expired'],
  signed: [],
  declined: [],
  revoked: [],
  voided: [],
  expired: [],
};

export const FINAL_REQUEST_STATUSES: readonly SignRequestStatus[] = ['signed', 'declined', 'revoked', 'voided', 'expired'];
/** The states in which a signer's link may still be used. */
export const OPEN_REQUEST_STATUSES: readonly SignRequestStatus[] = ['sent', 'partly_signed'];

export function canMoveRequest(from: SignRequestStatus, to: SignRequestStatus): boolean {
  return REQUEST_TRANSITIONS[from].includes(to);
}

export const SIGNER_TRANSITIONS: Readonly<Record<SignSignerStatus, readonly SignSignerStatus[]>> = {
  pending: ['sent'],
  sent: ['opened', 'verified'], // never straight to signed or declined: both need a verified code
  opened: ['verified'],
  verified: ['signed', 'declined'],
  signed: [],
  declined: [],
};

export function canMoveSigner(from: SignSignerStatus, to: SignSignerStatus): boolean {
  return SIGNER_TRANSITIONS[from].includes(to);
}
