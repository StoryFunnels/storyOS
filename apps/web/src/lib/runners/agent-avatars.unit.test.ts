import { describe, expect, it } from 'vitest';
import { pickAvatar } from './agent-avatars';
import { toAgentView } from './agents';

const fern = { kind: 'builtin' as const, key: 'fern' as const };
const wren = { kind: 'builtin' as const, key: 'wren' as const };

describe('an agent\'s own picture (ticket #1544)', () => {
  it('prefers what the data brought, then the agents list, then nothing', () => {
    const byId = new Map([['a1', wren]]);
    expect(pickAvatar(fern, byId, 'a1')).toBe(fern);
    expect(pickAvatar(null, byId, 'a1')).toBe(wren);
    expect(pickAvatar(undefined, byId, 'zzz')).toBeNull();
    expect(pickAvatar(null, byId, null)).toBeNull();
  });
  it('the agents list carries each record\'s picture, null when it has none', () => {
    const rec = { id: 'a1', title: 'Fern', values: {}, created_by: null };
    expect(toAgentView({ ...rec, avatar: fern }, []).avatar).toEqual(fern);
    expect(toAgentView(rec, []).avatar).toBeNull();
  });
});
