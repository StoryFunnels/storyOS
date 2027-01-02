import { describe, expect, it } from 'vitest';
import { isApproverOf, tabsFor } from './time-off-tabs';

const base = '/w/x/time-off';
const t = (o: Partial<Parameters<typeof tabsFor>[0]> = {}) => tabsFor({ base, pathname: base, isAdmin: false, approvalsOn: true, isApprover: false, waiting: 0, ...o });
const keys = (o?: Parameters<typeof t>[0]) => t(o).map((x) => x.key);

describe('tabsFor', () => {
  it('a member sees Mine and Who is away only', () => expect(keys()).toEqual(['mine', 'away']));
  it('an approver also sees Requests, with the count only while something waits', () => {
    expect(keys({ isApprover: true })).toEqual(['mine', 'away', 'requests']);
    expect(t({ isApprover: true, waiting: 2 }).find((x) => x.key === 'requests')?.count).toBe(2);
    expect(t({ isApprover: true, waiting: 0 }).find((x) => x.key === 'requests')).not.toHaveProperty('count');
  });
  it('an admin sees all four; Setup is never shown to anyone else', () => {
    expect(keys({ isAdmin: true, isApprover: true })).toEqual(['mine', 'away', 'requests', 'setup']);
    expect(keys({ isApprover: true })).not.toContain('setup');
  });
  it('with approvals off an admin has nothing to answer but still has Setup', () => {
    expect(keys({ approvalsOn: false, isAdmin: true })).toEqual(['mine', 'away', 'setup']);
  });
  it('a member approver is recognised by what they have answered or what waits, not by a workspace flag the server hides from members', () => {
    expect(keys({ approvalsOn: false, isApprover: true })).toEqual(['mine', 'away', 'requests']);
  });
  it('the open tab follows the address; Take time off belongs to Mine', () => {
    const cur = (pathname: string) => t({ pathname, isAdmin: true, isApprover: true }).find((x) => x.current)?.key;
    expect(cur(base)).toBe('mine');
    expect(cur(`${base}/new`)).toBe('mine');
    expect(cur(`${base}/away`)).toBe('away');
    expect(cur(`${base}/requests`)).toBe('requests');
    expect(cur(`${base}/settings`)).toBe('setup');
  });

  it('isApproverOf: an admin, a member the server says approves for someone (even with nothing waiting), or one something waits for; not a member who approves for nobody', () => {
    expect(isApproverOf({ isAdmin: true, approvesForAnyone: false, waiting: 0 })).toBe(true);
    expect(isApproverOf({ isAdmin: false, approvesForAnyone: true, waiting: 0 })).toBe(true);
    expect(isApproverOf({ isAdmin: false, approvesForAnyone: false, waiting: 0 })).toBe(false);
    expect(isApproverOf({ isAdmin: false, approvesForAnyone: undefined, waiting: 0 })).toBe(false);
    expect(isApproverOf({ isAdmin: false, approvesForAnyone: false, waiting: 1 })).toBe(true);
  });
});
