import { describe, expect, it } from 'vitest';
import { CONTRACT_SNAPSHOT_SHAPE, type AgentContractSnapshot } from '@storyos/schemas';
import {
  buildSnapshot,
  canonicalJson,
  diffSnapshots,
  effectiveApprovals,
  effectiveBudget,
  effectivePersonality,
  effectiveSnapshot,
  effectiveTargets,
  highestLevel,
  lowerLevel,
  lowerLimit,
  needsSignature,
  snapshotHash,
  type LiveSettings,
} from '../src/agents/agent-contract.logic';

/**
 * ticket #1517 - the contract's RULES, as a table. Pure: no database. Each row is one sentence of the rule in
 * docs/architecture/agent-contracts.md, so a change to a rule fails the row that states it.
 */
const personality = { traits: {}, voice: '', always: [], never: [], examples: { good: [], bad: [] } };
const live = (over: Partial<LiveSettings> = {}): LiveSettings => ({
  goal: [{ type: 'paragraph', content: 'Goal one' }],
  instructions: [{ type: 'paragraph', content: 'Do it' }],
  scopes: ['write'],
  targetDatabases: 'Tickets, Notes',
  targetSpaces: '',
  monthlyTokenBudget: 1000,
  monthlyRunCap: 10,
  approvalPolicy: ['delete'],
  personality: { ...personality, voice: 'Plain.', always: ['Be brief'] },
  ...over,
});
const snap = (over: Partial<LiveSettings> = {}): AgentContractSnapshot => buildSnapshot(live(over));
const kinds = (signed: AgentContractSnapshot, now: AgentContractSnapshot) => Object.fromEntries(diffSnapshots(signed, now).map((c) => [c.setting, c.kind]));

describe('buildSnapshot: the live settings in the contract shape', () => {
  it('reads the highest level, sorted entries, labels in canonical order, no limit as null, and only the signed parts of the personality', () => {
    const s = buildSnapshot(live({ scopes: ['read', 'admin', 'write'], targetDatabases: 'zeta\nAlpha, alpha', approvalPolicy: ['outward', 'delete'], monthlyTokenBudget: 'junk', personality: { ...personality, voice: ' v ', examples: { good: [{ text: 't', reason: 'r' }], bad: [] } } }));
    expect(s.shape).toBe(CONTRACT_SNAPSHOT_SHAPE);
    expect(s.access).toEqual({ level: 'admin', databases: ['Alpha', 'zeta'], spaces: [] });
    expect(s.approvals.ask_first).toEqual(['delete', 'outward']);
    expect(s.budget.monthly_token_budget).toBeNull();
    expect(s.personality).toEqual({ traits: {}, voice: 'v', always: [], never: [] });
    expect(JSON.stringify(s)).not.toContain('"reason"'); // examples are not signed
  });
  it('an agent that declares no level, or only junk, is `read`, as deriveAgentPrincipal reads it', () => {
    expect(highestLevel([])).toBe('read');
    expect(highestLevel(['nonsense'])).toBe('read');
    expect(highestLevel(['write', 'read'])).toBe('write');
  });
  it('two builds of the same settings hash the same, whatever the key order', () => {
    const a = snap();
    const b = JSON.parse(JSON.stringify(a), (_k, v) => v) as AgentContractSnapshot;
    expect(snapshotHash(a)).toBe(snapshotHash(b));
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(snapshotHash(snap())).not.toBe(snapshotHash(snap({ monthlyRunCap: 11 })));
  });
});

describe('tightening and widening: every row of the table in docs/architecture/agent-contracts.md', () => {
  const signed = snap();
  const rows: Array<[string, Partial<LiveSettings>, Record<string, string>]> = [
    ['level lowered', { scopes: ['read'] }, { level: 'tightens' }],
    ['level raised', { scopes: ['admin'] }, { level: 'widens' }],
    ['a database removed', { targetDatabases: 'Tickets' }, { databases: 'tightens' }],
    ['a database added', { targetDatabases: 'Tickets, Notes, Leads' }, { databases: 'widens' }],
    ['a database swapped (one out, one in)', { targetDatabases: 'Tickets, Leads' }, { databases: 'mixed' }],
    ['EVERY database removed: no longer bound', { targetDatabases: '' }, { databases: 'widens' }],
    ['a space added to a bound agent', { targetSpaces: 'Sales' }, { spaces: 'widens' }],
    ['token budget lowered', { monthlyTokenBudget: 500 }, { monthly_token_budget: 'tightens' }],
    ['token budget raised', { monthlyTokenBudget: 5000 }, { monthly_token_budget: 'widens' }],
    ['token budget removed', { monthlyTokenBudget: null }, { monthly_token_budget: 'widens' }],
    ['run cap lowered', { monthlyRunCap: 3 }, { monthly_run_cap: 'tightens' }],
    ['run cap removed', { monthlyRunCap: undefined }, { monthly_run_cap: 'widens' }],
    ['an approval added', { approvalPolicy: ['delete', 'email'] }, { ask_first: 'tightens' }],
    ['an approval removed', { approvalPolicy: [] }, { ask_first: 'widens' }],
    ['an approval swapped', { approvalPolicy: ['email'] }, { ask_first: 'mixed' }],
    ['the goal changed', { goal: [{ type: 'paragraph', content: 'Goal TWO' }] }, { goal: 'changes' }],
    ['the instructions removed', { instructions: null }, { instructions: 'changes' }],
    ['the voice changed', { personality: { ...personality, voice: 'Loud.', always: ['Be brief'] } }, { voice: 'changes' }],
    ['an Always line added', { personality: { ...personality, voice: 'Plain.', always: ['Be brief', 'Be kind'] } }, { always: 'changes' }],
    ['a dial set', { personality: { ...personality, voice: 'Plain.', always: ['Be brief'], traits: { formality: 80 } } }, { traits: 'changes' }],
  ];
  it.each(rows)('%s', (_name, over, expected) => {
    expect(kinds(signed, snap(over))).toEqual(expected);
  });

  it('binding an agent that was not bound is a tightening, whatever the entries', () => {
    const open = snap({ targetDatabases: '' });
    expect(kinds(open, snap({ targetDatabases: 'Tickets' }))).toEqual({ databases: 'tightens' });
  });
  it('nothing changed is no change, and examples (not signed) never make one', () => {
    expect(diffSnapshots(signed, snap())).toEqual([]);
    expect(diffSnapshots(signed, snap({ personality: { ...personality, voice: 'Plain.', always: ['Be brief'], examples: { good: [{ text: 'x', reason: 'y' }], bad: [] } } }))).toEqual([]);
  });
  it('needs_signature is true for widens, mixed and changes, false for a pure tightening', () => {
    expect(needsSignature(diffSnapshots(signed, snap({ scopes: ['read'], monthlyRunCap: 3 })))).toBe(false);
    expect(needsSignature(diffSnapshots(signed, snap({ scopes: ['read'], goal: null })))).toBe(true);
    expect(needsSignature(diffSnapshots(signed, snap({ targetDatabases: 'Tickets, Leads' })))).toBe(true);
  });
  it('entries are compared as written, ignoring case: re-spelling a name is NOT free (an id for a name is an add and a remove)', () => {
    expect(diffSnapshots(signed, snap({ targetDatabases: 'tickets, NOTES' }))).toEqual([]);
    expect(kinds(signed, snap({ targetDatabases: '3f2a4d86-0000-4000-8000-000000000001, Notes' }))).toEqual({ databases: 'mixed' });
  });
});

describe('what a run uses: the live setting narrowed by the signed one (no signed version = the live one, untouched)', () => {
  it('level: the lower of the two', () => {
    expect(lowerLevel('write', 'read')).toBe('read');
    expect(lowerLevel('read', 'admin')).toBe('read');
    expect(lowerLevel('write', 'write')).toBe('write');
  });
  it('budget: the lower of each pair, null = no limit, so a limit always beats none', () => {
    expect(lowerLimit(null, 5)).toBe(5);
    expect(lowerLimit(5, null)).toBe(5);
    expect(lowerLimit(null, null)).toBeNull();
    expect(lowerLimit(3, 5)).toBe(3);
    const s = snap();
    expect(effectiveBudget({ monthly_token_budget: null, monthly_run_cap: 50 }, s.budget)).toEqual({ monthly_token_budget: 1000, monthly_run_cap: 10 });
    expect(effectiveBudget({ monthly_token_budget: 10, monthly_run_cap: 5 }, s.budget)).toEqual({ monthly_token_budget: 10, monthly_run_cap: 5 });
    expect(effectiveBudget(s.budget, null)).toBe(s.budget);
  });
  it('approvals: everything named in either list (asking about more is always tighter)', () => {
    expect(effectiveApprovals([], ['delete'])).toEqual(['delete']);
    expect(effectiveApprovals(['email'], ['delete'])).toEqual(['delete', 'email']);
    expect(effectiveApprovals(['email'], null)).toEqual(['email']);
  });
  describe('targets', () => {
    const t = (databases: string[], spaces: string[] = []) => ({ databases, spaces });
    it('no signed version: the live lists, bound when they name anything', () => {
      expect(effectiveTargets(t(['A']), null)).toEqual({ databases: ['A'], spaces: [], bound: true });
      expect(effectiveTargets(t([]), null)).toEqual({ databases: [], spaces: [], bound: false });
    });
    it('signed names nothing (never bound): the live lists apply, any of them only narrows', () => {
      expect(effectiveTargets(t(['A']), t([]))).toEqual({ databases: ['A'], spaces: [], bound: true });
    });
    it('signed bound, live unbound: the SIGNED lists stay (removing every entry is a widening)', () => {
      expect(effectiveTargets(t([]), t(['A', 'B']))).toEqual({ databases: ['A', 'B'], spaces: [], bound: true });
    });
    it('both bound: only entries both name, and an empty intersection is still BOUND (reaches nothing, never everything)', () => {
      expect(effectiveTargets(t(['a', 'C']), t(['A', 'B']))).toEqual({ databases: ['a'], spaces: [], bound: true });
      expect(effectiveTargets(t(['C']), t(['A']))).toEqual({ databases: [], spaces: [], bound: true });
    });
    it('a space entry live while the signed contract bound by databases only is an addition: it is not reached', () => {
      expect(effectiveTargets(t(['A'], ['Sales']), t(['A'], []))).toEqual({ databases: ['A'], spaces: [], bound: true });
    });
  });
  it('personality: signed dials, voice, Always and Never; LIVE examples', () => {
    const signedP = { traits: { formality: 10 }, voice: 'Signed', always: ['S'], never: [] };
    const liveP = { traits: { formality: 90 }, voice: 'Live', always: ['L'], never: ['N'], examples: { good: [{ text: 'g', reason: 'r' }], bad: [] } };
    expect(effectivePersonality(liveP, signedP)).toEqual({ ...signedP, examples: liveP.examples });
    expect(effectivePersonality(liveP, null)).toBe(liveP);
  });
  it('the whole picture: role and personality are the signed ones, the ceilings are the narrower ones', () => {
    const signed = snap();
    const now = snap({ goal: [{ type: 'paragraph', content: 'Goal TWO' }], scopes: ['admin'], targetDatabases: 'Tickets', monthlyTokenBudget: 200, approvalPolicy: [] });
    const eff = effectiveSnapshot(now, signed);
    expect(eff.role).toEqual(signed.role);
    expect(eff.access).toEqual({ level: 'write', databases: ['Tickets'], spaces: [], bound: true });
    expect(eff.budget).toEqual({ monthly_token_budget: 200, monthly_run_cap: 10 });
    expect(eff.approvals.ask_first).toEqual(['delete']);
    expect(effectiveSnapshot(now, null)).toEqual({ ...now, access: { ...now.access, bound: true } });
  });
});
