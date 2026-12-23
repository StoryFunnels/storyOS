import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_AVATAR_KEYS, AGENT_PERSONALITY_LIMITS, agentPersonalityPatchSchema } from '@storyos/schemas';
import { RAVEN_COLOUR } from '@/components/runners/agent-mark';
import { RAVEN_MARKUP } from '@/components/runners/raven-markup';
import { DIALS, cleanLines, dialWord, draftFrom, draftProblem, isBlank, patchFrom, sameDraft } from './personality';

const dial = DIALS[0]!;

describe('the ravens', () => {
  it('draws exactly the keys the API stores', () => {
    expect(Object.keys(RAVEN_MARKUP).sort()).toEqual([...AGENT_AVATAR_KEYS].sort());
    expect(Object.keys(RAVEN_COLOUR).sort()).toEqual([...AGENT_AVATAR_KEYS].sort());
  });
  it('never uses gold (c1): gold only means acting now or waiting for approval', () => {
    for (const c of Object.values(RAVEN_COLOUR)) expect(c).toMatch(/^c[2-7]$/);
  });
  it('is static markup of our own: no script, handler or external reference', () => {
    for (const [key, svg] of Object.entries(RAVEN_MARKUP)) {
      expect(svg, key).not.toMatch(/<script|on\w+=|href=|url\(|<image|<foreignObject/i);
    }
  });
  it('an agent is a squircle, never a circle (so it cannot be taken for a person)', () => {
    const src = readFileSync(new URL('../../components/runners/agent-mark.tsx', import.meta.url), 'utf8');
    expect(src).not.toContain('rounded-full');
  });
});

describe('dialWord', () => {
  it('says "Not set" for a dial that was never moved, never a middle value', () => {
    expect(dialWord(dial, undefined)).toBe('Not set');
  });
  it('names the ends and the leanings', () => {
    expect(dialWord(dial, 0)).toBe('Warm');
    expect(dialWord(dial, 100)).toBe('Formal');
    expect(dialWord(dial, 25)).toBe('Leans warm');
    expect(dialWord(dial, 75)).toBe('Leans formal');
    expect(dialWord(dial, 50)).toBe('Between warm and formal');
  });
  it('is three dials, not the design’s four: the API stores three', () => {
    expect(DIALS.map((d) => d.key)).toEqual(['formality', 'detail', 'initiative']);
  });
});

describe('what is saved', () => {
  it('drops blank lines and line breaks, so the API never refuses an empty line', () => {
    expect(cleanLines(['  keep it short ', '', '   ', 'two\nlines'])).toEqual(['keep it short', 'two lines']);
  });
  it('sends only dials that were set (an absent dial stays absent), and the body passes the API schema', () => {
    const d = { ...draftFrom(undefined), traits: { detail: 25 }, voice: ' I keep it short. ', always: ['Say who it is for', ''], never: [] };
    const body = patchFrom(d);
    expect(body).toEqual({ traits: { detail: 25 }, voice: 'I keep it short.', always: ['Say who it is for'], never: [] });
    expect(agentPersonalityPatchSchema.safeParse(body).success).toBe(true);
  });
  it('knows an untouched draft from a changed one, ignoring blank lines', () => {
    const a = draftFrom({ traits: { detail: 75 }, voice: 'x', always: ['a'], never: [], examples: { good: [], bad: [] } });
    expect(sameDraft(a, { ...a, always: ['a', '  '] })).toBe(true);
    expect(sameDraft(a, { ...a, traits: { detail: 100 } })).toBe(false);
    expect(sameDraft(a, { ...a, traits: {} })).toBe(false);
  });
  it('is blank only when there is no dial, voice or line', () => {
    expect(isBlank(draftFrom(undefined))).toBe(true);
    expect(isBlank({ ...draftFrom(undefined), never: ['x'] })).toBe(false);
    expect(isBlank({ ...draftFrom(undefined), traits: { initiative: 0 } })).toBe(false);
  });
});

describe('draftProblem mirrors the API limits', () => {
  const L = AGENT_PERSONALITY_LIMITS;
  it('accepts a draft at every limit', () => {
    const d = { ...draftFrom(undefined), voice: 'v'.repeat(L.voiceChars), always: Array.from({ length: L.linesPerList }, () => 'a'.repeat(L.lineChars)) };
    expect(draftProblem(d)).toBeNull();
    expect(agentPersonalityPatchSchema.safeParse(patchFrom(d)).success).toBe(true);
  });
  it('refuses one past each limit, in words', () => {
    expect(draftProblem({ ...draftFrom(undefined), voice: 'v'.repeat(L.voiceChars + 1) })).toMatch(/at most 1000/);
    expect(draftProblem({ ...draftFrom(undefined), never: Array.from({ length: L.linesPerList + 1 }, () => 'x') })).toMatch(/Never can hold at most 8/);
    expect(draftProblem({ ...draftFrom(undefined), always: ['x'.repeat(L.lineChars + 1)] })).toMatch(/at most 200/);
  });
});
