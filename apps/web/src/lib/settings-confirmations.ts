/**
 * Ticket #1093 — what each consequential Settings action asks before it runs.
 *
 * Eight actions ran on one click with nothing in between (Dara's #974 inventory marks each "gains a confirm"; the ticket counts
 * seven, the inventory lists eight, all eight are here). Each builder returns the options for the shared `useConfirm()` dialog and
 * says WHO or WHAT is affected and the EFFECT, so a slip is one Cancel away. They are plain functions of the names involved, in one
 * file, so the wording is testable and the pages cannot each invent their own. Cancel resolves false and the page never calls the
 * mutation: the API endpoints are untouched.
 */
export interface SettingsConfirm {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
}

export type WorkspaceRole = 'admin' | 'member' | 'guest';

const ROLE_WORD: Record<WorkspaceRole, string> = { admin: 'an admin', member: 'a member', guest: 'a guest' };
const ROLE_NAME: Record<WorkspaceRole, string> = { admin: 'Admin', member: 'Member', guest: 'Guest' };

/** What each role means in this product, kept next to the nav's own gating (`settings-nav.ts`): admin settings vs a member's work vs a guest's grants. */
const ROLE_EFFECT: Record<WorkspaceRole, string> = {
  admin: 'They can open the admin settings: members, billing, integrations, export, trash and the audit log.',
  member: 'They work in the workspace but cannot open the admin settings.',
  guest: 'They only see the spaces and databases shared with them.',
};

/** A member's role in the Members list. Moving anyone off admin, or onto it, is the sharp edge, so it is stated first. */
export function confirmRoleChange(person: string, from: WorkspaceRole, to: WorkspaceRole): SettingsConfirm {
  const lead =
    from === 'admin'
      ? `${person} stops being an admin and becomes ${ROLE_WORD[to]}. They lose access to the admin settings.`
      : to === 'admin'
        ? `${person} becomes an admin. ${ROLE_EFFECT.admin}`
        : `${person} goes from ${ROLE_NAME[from]} to ${ROLE_NAME[to]}. ${ROLE_EFFECT[to]}`;
  return { title: `Change ${person} to ${ROLE_NAME[to]}?`, message: lead, confirmLabel: `Change to ${ROLE_NAME[to]}`, danger: from === 'admin' };
}

export function confirmRemoveMember(person: string): SettingsConfirm {
  return {
    title: `Remove ${person}?`,
    message: `${person} loses access to this workspace right away. Their comments and history stay, still attributed to them, and you can invite them again later.`,
    confirmLabel: 'Remove member',
    danger: true,
  };
}

/**
 * Ticket #1461 — deleting a team. What the server does (`TeamsService.remove`): the team and every grant it held go, its members stay
 * in the workspace, and a person's own exceptions are untouched. So the sentence names who loses what and says what stays. The counts
 * are the page's own (the people in the team, the spaces and databases it is shared on); a team with neither says nothing changes.
 */
export function confirmDeleteTeam(team: string, people: number, shared: number): SettingsConfirm {
  const sharedWord = shared === 1 ? '1 space or database' : `${shared} spaces and databases`;
  const peopleWord = people === 1 ? '1 person' : `${people} people`;
  const lead =
    people === 0 && shared === 0
      ? `${team} has nobody in it and is shared with nothing, so no one's access changes.`
      : people === 0
        ? `${team} has nobody in it, so no one loses access. Its sharing of ${sharedWord} is removed.`
        : shared === 0
          ? `${peopleWord} in ${team} ${people === 1 ? 'stays' : 'stay'} in the workspace. ${team} is not shared with anything, so no one's access changes.`
          : `${peopleWord} in ${team} ${people === 1 ? 'loses' : 'lose'} the access it gives them to ${sharedWord}. They stay in the workspace.`;
  return {
    title: `Delete ${team}?`,
    message: `${lead} Personal exceptions, roles and other teams are not affected. This cannot be undone.`,
    confirmLabel: 'Delete team',
    danger: true,
  };
}

export function confirmRevokeInvite(email: string): SettingsConfirm {
  return {
    title: `Revoke the invite for ${email}?`,
    message: `The invite link stops working. ${email} cannot join with it, and you would have to send a new invite.`,
    confirmLabel: 'Revoke invite',
    danger: true,
  };
}

/**
 * Uninstalling a pack (ticket #1186; the marketplace page asked with `window.confirm`). States what `PacksService.uninstall` does TODAY:
 * it removes the views, automations, agents and skills the install made unless they changed since, and never touches databases, fields,
 * relations or records. The prototype's first draft said "Your databases, records and views stay", which is wrong for the views.
 */
export function confirmUninstallPack(pack: string): SettingsConfirm {
  return {
    title: `Uninstall ${pack}?`,
    message: `This removes the views, automations, agents and skills ${pack} added, except any you changed since: those stay. Your databases, fields and records are never removed. Updates to ${pack} stop.`,
    confirmLabel: 'Uninstall',
    danger: true,
  };
}

export function confirmRemovePhoto(): SettingsConfirm {
  return {
    title: 'Remove your photo?',
    message: 'Your picture goes back to your initials everywhere it shows. You can upload a new one any time.',
    confirmLabel: 'Remove photo',
    danger: true,
  };
}

/** `device` is how the session row already names it ("Chrome on macOS"), `ip` its address. */
export function confirmRevokeSession(device: string, ip: string): SettingsConfirm {
  return {
    title: `Sign out ${device}?`,
    message: `That device (${ip}) is signed out right away and has to sign in again. This device stays signed in.`,
    confirmLabel: 'Sign it out',
    danger: true,
  };
}

/** A token of THIS workspace. A token from another workspace has its own, longer sentence on the API tokens page. */
export function confirmRevokeToken(name: string, workspace: string): SettingsConfirm {
  return {
    title: `Revoke “${name}”?`,
    message: `Anything using this token for ${workspace} stops working immediately, and it cannot be recovered: you would have to create a new token and update wherever it was used.`,
    confirmLabel: 'Revoke token',
    danger: true,
  };
}

export function confirmToggleWebhook(url: string, enabling: boolean): SettingsConfirm {
  return enabling
    ? {
        title: 'Enable this webhook?',
        message: `StoryOS starts sending events to ${url} again.`,
        confirmLabel: 'Enable webhook',
        danger: false,
      }
    : {
        title: 'Disable this webhook?',
        message: `StoryOS stops sending events to ${url} until you enable it again. Nothing is deleted.`,
        confirmLabel: 'Disable webhook',
        danger: true,
      };
}

/**
 * Ticket #1188 — Disconnect on a provider's page. `name` is what the person sees for the connection ("Linear", or "Meta comments"
 * for a saved Custom API connection) and `effect` is the provider's own sentence about what stops (`ProviderPageDef.disconnectEffect`),
 * so the blast radius is named per provider and never a generic "this cannot be undone". Cancel resolves false and nothing is called.
 */
export function confirmDisconnectProvider(name: string, effect: string): SettingsConfirm {
  return {
    title: `Disconnect ${name}?`,
    message: `${effect} To use it again you connect it again.`,
    confirmLabel: 'Disconnect',
    danger: true,
  };
}

export function confirmRemoveCalendarMapping(database: string, calendar: string): SettingsConfirm {
  return {
    title: `Stop syncing ${database} with ${calendar}?`,
    message: `This removes the mapping, so changes stop flowing between them. Events already on the calendar stay there, and so do your records. To sync again you would set up a new mapping.`,
    confirmLabel: 'Remove mapping',
    danger: true,
  };
}

/** Ticket #1462 — a person's own calendar address. Rotate and Turn off both end the old address at once; the words say what that breaks. */
export function confirmRotateFeed(): SettingsConfirm {
  return {
    title: 'Get a new calendar address?',
    message: 'The current address stops working right away. Every calendar app that subscribed with it stops updating until you paste the new one there.',
    confirmLabel: 'Get a new address',
    danger: true,
  };
}

export function confirmTurnOffFeed(): SettingsConfirm {
  return {
    title: 'Turn off your calendar address?',
    message: 'The address stops working right away and calendar apps using it stop updating. Turning it on again gives you a new address, not this one.',
    confirmLabel: 'Turn off',
    danger: true,
  };
}

/**
 * Ticket #1440 — revoking a signature request. Every signer's link stops working at once, and a signer who is halfway through the page
 * loses it. Signatures already given stay on record (the timeline keeps them), but nothing is sealed, so the sender would have to
 * start again. Said plainly, with who it reaches.
 */
export function confirmRevokeSignRequest(title: string, waiting: number): SettingsConfirm {
  const who = waiting === 0 ? 'Nobody has been sent a link yet.' : waiting === 1 ? '1 person who has not signed yet loses their link.' : `${waiting} people who have not signed yet lose their links.`;
  return {
    title: `Revoke “${title}”?`,
    message: `${who} Their links stop working right away and cannot be brought back. To ask again you send a new request.`,
    confirmLabel: 'Revoke request',
    danger: true,
  };
}
