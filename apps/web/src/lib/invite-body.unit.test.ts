import { describe, expect, it } from 'vitest';
import { canSendInvite, inviteBody } from './invite-body';
import type { InviteDraftInput } from './invite-body';

const base: InviteDraftInput = { email: 'kim@example.com', role: 'member', spaceIds: [], grantRole: 'viewer', teamIds: [], exceptions: {} };
const SP = '11111111-1111-4111-8111-111111111111';
const DB = '22222222-2222-4222-8222-222222222222';
const T = '33333333-3333-4333-8333-333333333333';

describe('inviteBody (ticket #1456)', () => {
  it('a plain member invite is the body it always was', () => {
    expect(inviteBody(base)).toEqual({ email: 'kim@example.com', role: 'member' });
  });
  it('carries the teams the person joins and the exceptions to them', () => {
    const b = inviteBody({ ...base, teamIds: [T], exceptions: { [`space:${SP}`]: 'editor', [`database:${DB}`]: null } });
    expect(b.teams).toEqual([T]);
    expect(b.grants).toEqual([
      { space_id: SP, role: 'editor', overrides_teams: true },
      { database_id: DB, role: 'none', overrides_teams: true },
    ]);
  });
  it('an admin carries no teams and no exceptions, whatever was picked before they became one', () => {
    expect(inviteBody({ ...base, role: 'admin', teamIds: [T], exceptions: { [`space:${SP}`]: 'editor' } })).toEqual({ email: 'kim@example.com', role: 'admin' });
  });
  it('a guest keeps their spaces AND their exceptions', () => {
    const b = inviteBody({ ...base, role: 'guest', spaceIds: [SP], grantRole: 'commenter', exceptions: { [`database:${DB}`]: 'viewer' } });
    expect(b.grants).toEqual([{ space_id: SP, role: 'commenter' }, { database_id: DB, role: 'viewer', overrides_teams: true }]);
  });
});

describe('canSendInvite: what the API would refuse, the form refuses first', () => {
  const guest: InviteDraftInput = { ...base, role: 'guest' };
  it('a guest with nothing is refused', () => expect(canSendInvite(guest)).toBe(false));
  it('a guest with only a team, only a space or only an exception is allowed', () => {
    expect(canSendInvite({ ...guest, teamIds: [T] })).toBe(true);
    expect(canSendInvite({ ...guest, spaceIds: [SP] })).toBe(true);
    expect(canSendInvite({ ...guest, exceptions: { [`space:${SP}`]: 'viewer' } })).toBe(true);
  });
  it('members and admins never need one', () => {
    expect(canSendInvite(base)).toBe(true);
    expect(canSendInvite({ ...base, role: 'admin' })).toBe(true);
  });
});
