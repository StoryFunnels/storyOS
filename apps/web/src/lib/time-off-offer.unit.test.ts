import { describe, expect, it } from 'vitest';
import { TIME_OFF_OFFER_HINT, showTimeOffOffer } from './time-off-offer';

/**
 * Ticket #1423 — who sees the one-time Time off offer. The rows are the shape GET /workspaces/{ws}/members returns (active
 * memberships only); the viewing admin is one of them, so "with others" means a second admin or member. Guests never count.
 */
const ADMIN = { role: 'admin' };
const MEMBER = { role: 'member' };
const GUEST = { role: 'guest' };

describe('the one-time Time off offer (ticket #1423)', () => {
  const base = { role: 'admin', timeOffOn: false, dismissed: [] as string[], members: [ADMIN, MEMBER] };

  it('shows to an admin with at least one other admin or member, Time off off, never answered', () => {
    expect(showTimeOffOffer(base)).toBe(true);
    expect(showTimeOffOffer({ ...base, members: [ADMIN, ADMIN] })).toBe(true);
    expect(showTimeOffOffer({ ...base, members: [ADMIN, MEMBER, MEMBER, GUEST] })).toBe(true);
  });

  it('never shows to a member or a guest, even in a team with Time off off', () => {
    expect(showTimeOffOffer({ ...base, role: 'member' })).toBe(false);
    expect(showTimeOffOffer({ ...base, role: 'guest' })).toBe(false);
    expect(showTimeOffOffer({ ...base, role: undefined })).toBe(false);
  });

  it('never shows to an admin alone, and guests do not make a team', () => {
    expect(showTimeOffOffer({ ...base, members: [ADMIN] })).toBe(false);
    expect(showTimeOffOffer({ ...base, members: [ADMIN, GUEST, GUEST, GUEST] })).toBe(false);
  });

  it('never shows once Time off is on', () => {
    expect(showTimeOffOffer({ ...base, timeOffOn: true })).toBe(false);
  });

  it('never shows again after any answer (Turn on, Not now, the x): the hint is dismissed', () => {
    expect(showTimeOffOffer({ ...base, dismissed: [TIME_OFF_OFFER_HINT] })).toBe(false);
    expect(showTimeOffOffer({ ...base, dismissed: ['my-work-email-offer', TIME_OFF_OFFER_HINT] })).toBe(false);
  });

  it('KEEPS showing when the admin only dismissed OTHER hints', () => {
    expect(showTimeOffOffer({ ...base, dismissed: ['my-work-email-offer', 'connect-ai-moved-toast'] })).toBe(true);
  });

  it('never guesses: hints still loading or the member list still loading hides it', () => {
    expect(showTimeOffOffer({ ...base, dismissed: undefined })).toBe(false);
    expect(showTimeOffOffer({ ...base, members: undefined })).toBe(false);
  });
});
