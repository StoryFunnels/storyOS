import { describe, expect, it } from 'vitest';
import { attributeChange, SETTING_FIELD, type FieldEvidence } from '../src/agents/agent-contract.attribution';

/**
 * ticket #1543 - who made a change in GET /contract, as a table. Pure: no database. Each row is one sentence of the rule in
 * agent-contract.attribution.ts, and every row that must come back null is a way the newest history row could be about something other
 * than the difference on screen.
 */
const signedAt = new Date('2026-12-24T10:00:00.000Z');
const after = new Date('2026-12-24T11:02:00.000Z');
const before = new Date('2026-12-24T09:00:00.000Z');
const goal = { section: 'role', setting: 'goal' } as const;

const ev = (over: Partial<NonNullable<FieldEvidence['latest']>> | null, current: unknown = 'now'): Map<string, FieldEvidence> =>
  new Map([
    [
      'goal',
      {
        current,
        latest: over === null ? null : { source: 'human', actorUserId: 'user-ana', agentId: null, agentName: null, createdAt: after, newValue: 'now', ...over },
      },
    ],
  ]);

describe('ticket #1543 - attributeChange', () => {
  it('a person in the app: the member, the source and the time of the newest row', () => {
    expect(attributeChange(goal, ev({}), signedAt)).toEqual({ kind: 'member', userId: 'user-ana', source: 'human', at: after });
  });

  it('a person through an API token or AI connection (mcp) is still a member, and says so', () => {
    expect(attributeChange(goal, ev({ source: 'mcp' }), signedAt)).toEqual({ kind: 'member', userId: 'user-ana', source: 'mcp', at: after });
  });

  it('an AGENT made it: the agent, never the person the row is attributed to', () => {
    const got = attributeChange(goal, ev({ source: 'agent', agentId: 'agent-1', agentName: 'Sage' }), signedAt);
    expect(got).toEqual({ kind: 'agent', id: 'agent-1', name: 'Sage', source: 'agent', at: after });
    expect(JSON.stringify(got)).not.toContain('user-ana');
  });

  it('an AUTOMATION made it: the automation (it leaves no id and no name), never the person', () => {
    const got = attributeChange(goal, ev({ source: 'automation' }), signedAt);
    expect(got).toEqual({ kind: 'automation', id: null, name: null, source: 'automation', at: after });
    expect(JSON.stringify(got)).not.toContain('user-ana');
  });

  it('an agent write that recorded no agent id is still an agent (id and name null), never a person', () => {
    expect(attributeChange(goal, ev({ source: 'agent' }), signedAt)).toEqual({ kind: 'agent', id: null, name: null, source: 'agent', at: after });
  });

  describe('unknown stays unknown (null), never an invented person or time', () => {
    const cases: Array<[string, Map<string, FieldEvidence>]> = [
      ['no history row for the field (pruned by the plan, or a path that records nothing)', ev(null)],
      ['the row is OLDER than the signature the change is measured against', ev({ createdAt: before })],
      ['the row is exactly AT the signature (not after it)', ev({ createdAt: signedAt })],
      ['the field was changed again by something that left no row (its value is not the row\'s)', ev({}, 'moved on')],
      ['an import', ev({ source: 'import' })],
      ['a source nobody has heard of', ev({ source: 'telepathy' })],
      ['a person edit with no actor recorded', ev({ actorUserId: null })],
    ];
    for (const [name, evidence] of cases) it(name, () => expect(attributeChange(goal, evidence, signedAt)).toBeNull());
  });

  it('a field cleared reads as unset on both sides (null and undefined are the same "empty")', () => {
    const cleared = ev({ newValue: null });
    cleared.get('goal')!.current = undefined; // the key is gone from the record's values
    expect(attributeChange(goal, cleared, signedAt)).toMatchObject({ kind: 'member' });
  });

  it('key order inside a stored object is not content (a rich-text block stored in another order is the same value)', () => {
    const v1 = [{ type: 'paragraph', content: [{ text: 'x', type: 'text' }] }];
    const v2 = [{ content: [{ type: 'text', text: 'x' }], type: 'paragraph' }];
    expect(attributeChange(goal, ev({ newValue: v1 }, v2), signedAt)).toMatchObject({ kind: 'member' });
  });

  it('every personality setting is unknown: the personality keeps no history of what was edited, only the last save of any part', () => {
    for (const setting of ['traits', 'voice', 'always', 'never']) {
      expect(attributeChange({ section: 'personality', setting }, ev({}), signedAt)).toBeNull();
    }
  });

  it('KEEP: every other setting of the contract is read from a field, so each CAN be attributed', () => {
    expect(Object.keys(SETTING_FIELD).sort()).toEqual(
      ['access.databases', 'access.level', 'access.spaces', 'approvals.ask_first', 'budget.monthly_run_cap', 'budget.monthly_token_budget', 'role.goal', 'role.instructions'].sort(),
    );
  });
});
