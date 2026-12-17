import type { GrantRole } from '@/lib/access-model';
import { exceptionGrants } from '@/lib/teams-api';

/**
 * Ticket #1456 — what the Invite dialog sends: the role, the guest's chosen spaces, and (new) the teams the person joins and the
 * exceptions to those teams, which apply on accept. Pure so the rules can be pinned:
 *  - an ADMIN carries no teams and no exceptions (they already see everything; the server clears them too);
 *  - a guest's spaces and their exceptions are both grants, and a guest needs at least one grant or one team (the API refuses less,
 *    so the Send button is disabled here rather than waiting for a 422);
 *  - a member's body without teams or exceptions is the one it always was.
 */
export interface InviteDraftInput {
  email: string;
  role: 'admin' | 'member' | 'guest';
  /** A guest's spaces, all at `grantRole`. */
  spaceIds: string[];
  grantRole: string;
  teamIds: string[];
  exceptions: Record<string, GrantRole | null>;
}

export function inviteBody(d: InviteDraftInput) {
  const withTeams = d.role !== 'admin';
  const grants = [
    ...(d.role === 'guest' ? d.spaceIds.map((id) => ({ space_id: id, role: d.grantRole })) : []),
    ...(withTeams ? exceptionGrants(d.exceptions) : []),
  ];
  const teams = withTeams ? d.teamIds : [];
  return {
    email: d.email,
    role: d.role,
    ...(grants.length ? { grants } : {}),
    ...(teams.length ? { teams } : {}),
  };
}

/** The API refuses a guest with neither a grant nor a team; so does the form (no 422 round trip). */
export const canSendInvite = (d: InviteDraftInput): boolean => {
  const b = inviteBody(d);
  return d.role !== 'guest' || Boolean(b.grants?.length || b.teams?.length);
};
