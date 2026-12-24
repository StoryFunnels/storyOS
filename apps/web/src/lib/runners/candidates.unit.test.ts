import { describe, expect, it } from 'vitest';
import type { AgentCandidate } from '@storyos/schemas';
import { addsSummary, candidateTag, chosenDatabaseIds, fallbackColour, filterCandidates, personLines, pickOrder, readinessLine, whereItWorksEmpty } from './candidates';

const adds = { databases: [], views: [], automations: [], agents: [], triggers: [] };
function cand(over: Partial<AgentCandidate>): AgentCandidate {
  return { key: 'k', name: 'K', role: 'r', summary: 's', works_in: null, source: 'template', raven: null, sample_work: null, personality: null, scopes: [], approval_policy: [], writes_held: [], asks_first: [], capabilities: [], limits: [], needs: [], pack: null, status: 'ready', ...over };
}

describe('Pick candidates', () => {
  it('filters by where the agent comes from, and All keeps everyone', () => {
    const list = [cand({ key: 'a', source: 'template' }), cand({ key: 'b', source: 'pack' }), cand({ key: 'c', source: 'pack' })];
    expect(filterCandidates(list, 'templates').map((c) => c.key)).toEqual(['a']);
    expect(filterCandidates(list, 'packs').map((c) => c.key)).toEqual(['b', 'c']);
    expect(filterCandidates(list, 'all')).toHaveLength(3);
  });
  it('names a pack agent by its pack and anything else a Template', () => {
    expect(candidateTag(cand({ source: 'pack', pack: { slug: 'x', name: 'Lead Follow-up', installed: false, adds } }))).toBe('Lead Follow-up');
    expect(candidateTag(cand({}))).toBe('Template');
  });
  it('says what a pack adds, only the kinds that are not empty', () => {
    expect(addsSummary(adds)).toBeNull();
    expect(addsSummary({ ...adds, databases: ['A'] })).toBe('1 database');
    expect(addsSummary({ ...adds, databases: ['A', 'B', 'C'], views: ['V', 'W'], automations: ['x'] })).toBe('3 databases, 2 views and 1 automation');
  });
  it('a ready card says nothing extra; one that needs something says what', () => {
    expect(readinessLine(cand({}))).toBeNull();
    const need = { id: 'n', say: 'needs a database with a Stage field', met: false, databases: [] };
    expect(readinessLine(cand({ status: 'needs_setup', needs: [need] }))).toBe('Needs a database with a Stage field');
    expect(readinessLine(cand({ status: 'needs_pack', pack: { slug: 'x', name: 'Dev Tracker', installed: false, adds: { ...adds, databases: ['Issues'] } } }))).toBe('Comes with the Dev Tracker pack, which adds 1 database.');
  });
  it('sends only databases that were offered for a need, never one that was merely ticked', () => {
    const d1 = '11111111-1111-4111-8111-111111111111';
    const d2 = '22222222-2222-4222-8222-222222222222';
    const c = cand({ needs: [{ id: 'n', say: 's', met: true, databases: [{ id: d1, name: 'Leads' }] }] });
    expect(chosenDatabaseIds(c, new Set([d1, d2]))).toEqual([d1]);
    expect(chosenDatabaseIds(c, new Set())).toEqual([]);
  });
  it('puts the drawn candidates first and keeps the API order inside each group', () => {
    const list = [cand({ key: 'p1' }), cand({ key: 'r1', raven: 'fern' }), cand({ key: 'p2' }), cand({ key: 'r2', raven: 'bramble' })];
    expect(pickOrder(list).map((c) => c.key)).toEqual(['r1', 'r2', 'p1', 'p2']);
  });
  it('gives a pack a stable palette colour that is never gold', () => {
    expect(fallbackColour('deal-desk')).toBe(fallbackColour('deal-desk'));
    for (const s of ['a', 'deal-desk', 'agency-os', 'zzz', 'shop-os', 'x1']) expect(['c2', 'c3', 'c4', 'c5', 'c6', 'c7']).toContain(fallbackColour(s));
  });
});

describe('personLines: what a person reads about a pack that is not installed (PR #1847 review)', () => {
  const api409 = 'Fern comes with the Agency OS pack, which is not installed. Hiring installs it and adds: 3 databases. Send confirm_pack_install: true to go ahead.';
  const warn = 'Hiring Fern installs the Agency OS pack first. It adds: 3 databases.';
  it('never shows the API instruction, and never the pack list twice', () => {
    expect(personLines([api409], { packSection: true })).toEqual([]);
    expect(personLines([warn], { packSection: true })).toEqual([]);
  });
  it('keeps every other sentence, and the pack warning when there is no pack section to say it', () => {
    const other = 'Agents are not set up in this workspace yet: hiring sets up the Agents space first.';
    expect(personLines([api409, other, warn], { packSection: true })).toEqual([other]);
    expect(personLines([warn], { packSection: false })).toEqual([warn]);
  });
});

describe('whereItWorksEmpty: only the true sentence about databases', () => {
  const choose = 'Choose at least one database for this agent to work in. Nothing is chosen for you.';
  it('with an unticked pack, says the pack adds it and drops the API line asking for a choice', () => {
    const r = whereItWorksEmpty({ needsPack: true, blocking: [choose, 'Something else.'] });
    expect(r.title).toMatch(/pack below adds/);
    expect(r.blocking).toEqual(['Something else.']);
  });
  it('with no pack and the API wanting a database, keeps the API line and does not claim none is needed', () => {
    const r = whereItWorksEmpty({ needsPack: false, blocking: [choose] });
    expect(r.title).not.toMatch(/does not need/);
    expect(r.blocking).toEqual([choose]);
  });
  it('says it needs none only when nothing asks for one, and keeps unrelated lines', () => {
    const r = whereItWorksEmpty({ needsPack: false, blocking: ['Agents are not set up.'] });
    expect(r.title).toMatch(/does not need a database/);
    expect(r.blocking).toEqual(['Agents are not set up.']);
  });
});
