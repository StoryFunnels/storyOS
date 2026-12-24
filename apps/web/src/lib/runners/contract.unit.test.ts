import { describe, expect, it } from 'vitest';
import type { ContractChange } from '@storyos/schemas';
import { classifySignFailure, groupChanges, newSince, nextVersion, plainText, signBlocker } from './contract';

const change = (o: Partial<ContractChange> & Pick<ContractChange, 'setting' | 'kind'>): ContractChange =>
  ({ section: 'access', label: o.setting, signed: null, live: null, in_force: null, needs_signature: o.kind !== 'tightens', ...o }) as ContractChange;

describe('grouping the changes by what they do (ticket #1519)', () => {
  const widens = change({ setting: 'databases', label: 'Works in', kind: 'widens', signed: ['Leads'], live: ['Leads', 'Proposals'], added: ['Proposals'] });
  const tightens = change({ setting: 'ask_first', section: 'approvals', label: 'Asks you first', kind: 'tightens', signed: ['email'], live: ['email', 'webhook'], added: ['webhook'] });
  const changes = change({ setting: 'voice', section: 'personality', label: 'Voice', kind: 'changes', signed: 'Short', live: 'Long' });
  const mixed = change({ setting: 'spaces', label: 'Spaces', kind: 'mixed', signed: ['A', 'Old'], live: ['A', 'New'], added: ['New'], removed: ['Old'] });

  it('widens and changes wait; tightens is already in force', () => {
    const g = groupChanges([widens, tightens, changes]);
    expect(g.waits.map((r) => r.label)).toEqual(['Works in', 'Voice']);
    expect(g.force.map((r) => r.label)).toEqual(['Asks you first']);
  });

  it('a mixed change is one row in each group: the added part waits, the removed part is in force', () => {
    const g = groupChanges([mixed]);
    expect(g.waits).toHaveLength(1);
    expect(g.force).toHaveLength(1);
    expect(g.waits[0]!.added).toEqual(['New']);
    expect(g.waits[0]!.removed).toEqual([]);
    expect(g.force[0]!.removed).toEqual(['Old']);
    expect(g.force[0]!.added).toEqual([]);
    expect(g.waits[0]!.key).not.toBe(g.force[0]!.key);
  });

  it('keeps the entries that stay, and says approvals in plain words', () => {
    const g = groupChanges([widens, tightens]);
    expect(g.waits[0]!.kept).toEqual(['Leads']);
    expect(g.force[0]!.removed).toEqual([]);
    expect(g.force[0]!.added).toEqual(['Sending to a webhook']); // a tightening is in force whole, so what it added is shown there
    expect(g.force[0]!.kept).toEqual(['Sending any email']);
  });

  it('a limit change shows signed and live; no limit is words, never 0', () => {
    const g = groupChanges([change({ setting: 'monthly_run_cap', section: 'budget', label: 'Monthly runs', kind: 'widens', signed: 40, live: null })]);
    expect(g.waits[0]!.scalar).toEqual({ signed: '40 runs', live: 'No limit' });
  });

  it('shows who changed it only when the API says', () => {
    expect(groupChanges([widens]).waits[0]!.by).toBeNull();
    const withBy = { ...widens, changed_by: { id: 'u', name: 'Ana Ruiz' }, changed_at: '2026-12-24T11:02:00Z' } as ContractChange;
    expect(groupChanges([withBy]).waits[0]!.by).toEqual({ name: 'Ana Ruiz', at: '2026-12-24T11:02:00Z', kind: null });
    const byAgent = { ...widens, changed_by: { id: 'a', kind: 'agent', name: 'Fern' }, changed_at: null } as unknown as ContractChange;
    expect(groupChanges([byAgent]).waits[0]!.by).toEqual({ name: 'Fern', at: null, kind: 'agent' });
  });

  it('reads rich text as words', () => {
    expect(plainText([{ type: 'paragraph', content: [{ type: 'text', text: 'Follow up ' }, { type: 'text', text: 'fast' }] }])).toBe('Follow up fast');
    expect(plainText(null)).toBe('');
  });
});

describe('what is new since the person opened the page', () => {
  it('tags a row that was not there, and a row whose value moved; leaves an unchanged one', () => {
    const a = change({ setting: 'voice', section: 'personality', label: 'Voice', kind: 'changes', signed: 'a', live: 'b' });
    const b = change({ setting: 'goal', section: 'role', label: 'Goal', kind: 'changes', signed: 'x', live: 'y' });
    const before = groupChanges([a]).waits;
    const seen = new Set(before.map((r) => r.fingerprint));
    const after = groupChanges([a, b]).waits;
    expect([...newSince(after, seen)]).toEqual(['role.goal:waits']);
    const moved = groupChanges([{ ...a, live: 'c' }]).waits;
    expect([...newSince(moved, seen)]).toEqual(['personality.voice:waits']);
  });
});

describe('Sign is never hidden: it is disabled with a reason', () => {
  const base = { can_sign: true, signable: true, current: { version: 3 } } as never;
  it('is open for a signer with something to sign', () => expect(signBlocker(base, 'Fern', 'Ana')).toBeNull());
  it('says who can sign when the viewer cannot', () => expect(signBlocker({ ...(base as object), can_sign: false } as never, 'Fern', 'Ana')).toContain('Ana'));
  it('is calm when nothing differs', () => expect(signBlocker({ ...(base as object), signable: false } as never, 'Fern', 'Ana')).toBe('Fern’s settings already match version 3. Nothing to sign.'));
  it('the next version is one more, or 1', () => {
    expect(nextVersion({ current: { version: 3 } } as never)).toBe(4);
    expect(nextVersion({ current: null })).toBe(1);
  });
});

describe('a refused signature', () => {
  it('tells the two 409s apart, and a 403', () => {
    expect(classifySignFailure(409, 'draft_changed')).toBe('draft_changed');
    expect(classifySignFailure(409, 'nothing_to_sign')).toBe('nothing_to_sign');
    expect(classifySignFailure(403, undefined)).toBe('forbidden');
    expect(classifySignFailure(409, 'something_else')).toBe('other');
    expect(classifySignFailure(500, undefined)).toBe('other');
  });
});

describe('rich-text settings are shown as text, not as a list (Vera, ticket #1519)', () => {
  const doc = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];
  for (const setting of ['goal', 'instructions']) {
    it(`${setting}: a change from a non-empty signed value to a non-empty live one reads as words`, () => {
      const c = change({ setting, section: 'role', label: setting, kind: 'changes', signed: doc('Old words'), live: doc('New words') });
      const row = groupChanges([c]).waits[0]!;
      expect(row.scalar).toEqual({ signed: 'Old words', live: 'New words' });
      expect(JSON.stringify(row)).not.toContain('[object Object]');
      expect(row.kept).toEqual([]);
    });
  }
  it('voice, Always and Never still read right next to them', () => {
    const v = groupChanges([change({ setting: 'voice', section: 'personality', kind: 'changes', signed: 'Short', live: 'Long' })]).waits[0]!;
    expect(v.scalar).toEqual({ signed: 'Short', live: 'Long' });
    for (const setting of ['always', 'never']) {
      const l = groupChanges([change({ setting, section: 'personality', kind: 'changes', signed: ['a'], live: ['a', 'b'], added: ['b'] })]).waits[0]!;
      expect(l.scalar).toBeNull();
      expect(l.added).toEqual(['b']);
    }
  });
});
