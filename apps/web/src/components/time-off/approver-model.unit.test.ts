import { describe, expect, it } from 'vitest';
import { approverChoices, type ApproverCandidate } from './approver-model';

const people: ApproverCandidate[] = [
  { id: 'a', name: 'Maya', role: 'admin' },
  { id: 'l', name: 'Leah', role: 'member' },
  { id: 'g', name: 'Gus', role: 'guest' },
  { id: 'o', name: 'Omar', role: 'member' },
];

describe('approverChoices', () => {
  it('offers members and admins, never a guest and never the person themselves', () => {
    expect(approverChoices(people, 'o', null).options.map((p) => p.id)).toEqual(['a', 'l']);
  });
  it('keeps a guest who already approves, as a labelled legacy choice', () => {
    const c = approverChoices(people, 'o', 'g');
    expect(c.legacy?.id).toBe('g');
    expect(c.options.some((p) => p.id === 'g')).toBe(false);
  });
  it('has no legacy entry for a member approver or for nobody', () => {
    expect(approverChoices(people, 'o', 'l').legacy).toBeNull();
    expect(approverChoices(people, 'o', null).legacy).toBeNull();
  });
  it('an approver who has left is not invented', () => {
    expect(approverChoices(people, 'o', 'gone').legacy).toBeNull();
  });
});
