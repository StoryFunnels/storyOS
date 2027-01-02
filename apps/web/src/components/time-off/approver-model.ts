// Ticket #1583 — who can be picked as someone's approver: members and admins, never a guest. The server refuses a NEW guest or agent
// approver (422 time_off_approver_invalid) but one who is already set stays on the person. A guest gets a 403 on every Time off route, so such an approver can neither see nor answer the requests: only an admin can. The list keeps that one, labelled, rather
// than silently showing "Nobody" for a person who has an approver.

export interface ApproverCandidate { id: string; name: string; role: 'admin' | 'member' | 'guest' }

export interface ApproverChoices {
  /** Who can be picked: members and admins, except the person themselves. */
  options: ApproverCandidate[];
  /** The current approver when they could not be picked today (a guest), so the row can say so; null otherwise. */
  legacy: ApproverCandidate | null;
}

export function approverChoices(people: ApproverCandidate[], selfId: string, currentId: string | null): ApproverChoices {
  const options = people.filter((p) => p.id !== selfId && p.role !== 'guest');
  const current = currentId ? people.find((p) => p.id === currentId) : undefined;
  const legacy = current && current.role === 'guest' ? current : null;
  return { options, legacy };
}
