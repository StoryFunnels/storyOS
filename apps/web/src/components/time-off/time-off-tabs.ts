// Time off (ticket #1583) — which tabs a person sees, and which one is open. Pure, so who sees what is tested.
export interface Tab {
  key: 'mine' | 'away' | 'requests' | 'setup';
  label: string;
  href: string;
  current: boolean;
  count?: number;
}

/** Who is an approver, for the tab and the page: an admin, anyone the server says approves for someone (ticket #1583), or anyone something waits for. */
export const isApproverOf = (o: { isAdmin: boolean; approvesForAnyone: boolean | undefined; waiting: number }) => o.isAdmin || o.approvesForAnyone === true || o.waiting > 0;

export function tabsFor(o: { base: string; pathname: string; isAdmin: boolean; approvalsOn: boolean; isApprover: boolean; waiting: number }): Tab[] {
  const at = (p: string) => o.pathname === p || o.pathname.startsWith(`${p}/`);
  // "Take time off" (/new) belongs to Mine: that is where a person comes from and goes back to.
  const tabs: Tab[] = [
    { key: 'mine', label: 'Mine', href: o.base, current: o.pathname === o.base || at(`${o.base}/new`) },
    { key: 'away', label: "Who's away", href: `${o.base}/away`, current: at(`${o.base}/away`) },
  ];
  // Requests: where approvals are on and the person answers them; with a count while something waits. Admins answer anyone's.
  if (o.isApprover || (o.isAdmin && o.approvalsOn)) tabs.push({ key: 'requests', label: 'Requests', href: `${o.base}/requests`, current: at(`${o.base}/requests`), ...(o.waiting > 0 ? { count: o.waiting } : {}) });
  if (o.isAdmin) tabs.push({ key: 'setup', label: 'Setup', href: `${o.base}/settings`, current: at(`${o.base}/settings`) });
  return tabs;
}
