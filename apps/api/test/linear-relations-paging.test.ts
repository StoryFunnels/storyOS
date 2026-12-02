import { describe, expect, it } from 'vitest';
import { makeLinearFetcher, manyIssues } from './helpers/linear-fake';
import type { FakeRelationEdge } from './helpers/linear-fake';
import type { LinearFetcher } from '../src/integrations/linear.service';
import { emptyRelationReport, fetchTeamRelations, planIssueRelations } from '../src/integrations/linear-relations';

/**
 * Ticket #1398 - one issue with more than 50 relations in one direction failed the WHOLE team ("has more than 50 relations in one
 * direction ... refusing to import it without them"): the relations stream asks for the first 50 of each direction and never paged.
 * A busy issue is now read to the end by its own follow-up query; a list that cannot be completed still fails.
 *
 * The fake Linear pages nested lists as Linear does (`first` up to 250, an opaque cursor, a real hasNextPage). Hand-written from the
 * published schema, not recorded from a live Linear; no live data.
 */
const OLD = '2020-01-01T00:00:00.000Z';
const TEAM = { id: 'team-pg', key: 'PG', name: 'Paging' };
const empty = { labels: { nodes: [] as unknown[] }, cycles: { nodes: [] as unknown[] }, projects: { nodes: [] as unknown[] } };
const issue = (n: number) => ({ ...manyIssues(1)[0]!, id: `i${n}`, identifier: `PG-${n}`, title: `Issue ${n}`, updatedAt: OLD });
const edge = (id: string, type: string, from: string, to: string): FakeRelationEdge => ({ id, type, issue: { id: from }, relatedIssue: { id: to } });

/** `hub` is i0. Its outgoing edges go to i1..iOUT, its incoming ones come from i(OUT+1)..i(OUT+IN). */
function world(out: number, inn: number, type = 'blocks', extra: Partial<Parameters<typeof makeLinearFetcher>[1]> = {}) {
  const issues = Array.from({ length: out + inn + 1 }, (_, n) => issue(n));
  const edges: FakeRelationEdge[] = [
    ...Array.from({ length: out }, (_, k) => edge(`o${k}`, type, 'i0', `i${k + 1}`)),
    ...Array.from({ length: inn }, (_, k) => edge(`n${k}`, type, `i${out + k + 1}`, 'i0')),
  ];
  const fake = makeLinearFetcher([{ ...TEAM, data: { ...empty, states: [], issues: { nodes: issues } } }], { relationEdges: edges, ...extra });
  return { ...fake, issues, edges };
}
const names = (calls: string[]) => calls.filter((c) => c.startsWith('IssueRelations'));
const hub = (r: Awaited<ReturnType<typeof fetchTeamRelations>>) => r.find((x) => x.issueId === 'i0')!;

describe('#1398 a busy issue is read to the end instead of failing the team', () => {
  it('120 outgoing and 70 incoming relations: ALL of them come back, and the read does not throw', async () => {
    const w = world(120, 70);
    const rels = await fetchTeamRelations(w.fetcher, 'k', TEAM, { expectIssues: w.issues.length });
    expect(hub(rels).outgoing).toHaveLength(120);
    expect(hub(rels).incoming).toHaveLength(70);
    expect(new Set(hub(rels).outgoing.map((e) => e.id)).size, 'no edge twice').toBe(120);
    // the other issues carry exactly their one edge each and needed no follow-up
    expect(rels.filter((r) => r.issueId !== 'i0').every((r) => r.outgoing.length + r.incoming.length === 1)).toBe(true);
  });

  it('asks again ONLY for the direction that said there was more, and only for that issue', async () => {
    const w = world(10, 70);
    await fetchTeamRelations(w.fetcher, 'k', TEAM);
    expect(names(w.calls), 'incoming overflowed, outgoing did not').toEqual(['IssueRelationsIn']);
    const w2 = world(120, 5);
    await fetchTeamRelations(w2.fetcher, 'k', TEAM);
    expect(names(w2.calls)).toEqual(['IssueRelationsOut']);
  });

  it('an issue with exactly 50 in each direction (the cap, full, nothing more) costs no follow-up; 51 does', async () => {
    const w = world(50, 50);
    expect(hub(await fetchTeamRelations(w.fetcher, 'k', TEAM)).outgoing).toHaveLength(50);
    expect(names(w.calls)).toEqual([]);
    const w51 = world(51, 0);
    expect(hub(await fetchTeamRelations(w51.fetcher, 'k', TEAM)).outgoing).toHaveLength(51);
    expect(names(w51.calls)).toEqual(['IssueRelationsOut']);
  });

  it('more than one follow-up page (300 outgoing = two pages of 250): every edge once', async () => {
    const w = world(300, 0);
    const rels = await fetchTeamRelations(w.fetcher, 'k', TEAM);
    expect(hub(rels).outgoing).toHaveLength(300);
    expect(new Set(hub(rels).outgoing.map((e) => e.id)).size).toBe(300);
    expect(names(w.calls)).toEqual(['IssueRelationsOut', 'IssueRelationsOut']);
  });

  it('works on the incremental and the by-ids reads too', async () => {
    const w = world(120, 70);
    expect(hub(await fetchTeamRelations(w.fetcher, 'k', TEAM, { since: '2019-01-01T00:00:00.000Z' })).outgoing).toHaveLength(120);
    const ids = w.issues.map((i) => String(i.id));
    const byIds = await fetchTeamRelations(w.fetcher, 'k', TEAM, { ids, expectIssues: ids.length });
    expect(hub(byIds).outgoing).toHaveLength(120);
    expect(hub(byIds).incoming).toHaveLength(70);
  });

  it("Linear's `similar` edges cannot be filtered out of the read (Issue.relations has no filter), so they count toward the 50: 60 similar + 5 blocks still completes, and only the 5 blocks are planned", async () => {
    const w = world(0, 0);
    const issues = Array.from({ length: 66 }, (_, n) => issue(n));
    const edges = [...Array.from({ length: 60 }, (_, k) => edge(`s${k}`, 'similar', 'i0', `i${k + 1}`)), ...Array.from({ length: 5 }, (_, k) => edge(`b${k}`, 'blocks', 'i0', `i${61 + k}`))];
    const fake = makeLinearFetcher([{ ...TEAM, data: { ...empty, states: [], issues: { nodes: issues } } }], { relationEdges: edges });
    void w;
    const rels = await fetchTeamRelations(fake.fetcher, 'k', TEAM);
    expect(names(fake.calls), 'the 60 similar edges pushed the issue past the page').toEqual(['IssueRelationsOut']);
    expect(hub(rels).outgoing).toHaveLength(65);
    const report = emptyRelationReport();
    const planned = planIssueRelations(hub(rels), 'PG', () => true, report, new Map());
    expect(planned.blocks).toHaveLength(5);
    expect(report.similar_ignored).toBe(60);
  });
});

describe('#1398 a list that cannot be completed still fails the read, naming the issue', () => {
  it('a direction that keeps claiming another page it never serves (no cursor) is refused', async () => {
    const w = world(5, 5, 'blocks', { relationsIncomplete: new Set(['i0']) });
    await expect(fetchTeamRelations(w.fetcher, 'k', TEAM)).rejects.toThrow(/outgoing relations of Linear issue i0 in PG stopped advancing/);
    const w2 = world(5, 5, 'blocks', { relationsIncomplete: new Set(['in:i0']) });
    await expect(fetchTeamRelations(w2.fetcher, 'k', TEAM)).rejects.toThrow(/incoming relations of Linear issue i0 in PG stopped advancing/);
  });

  it('a follow-up page that FAILS (the second of two) fails the read: no partial list is returned', async () => {
    const w = world(300, 0);
    const failing: LinearFetcher = async (query, variables, key) => {
      if (query.includes('query IssueRelationsOut') && variables['after']) throw new Error('Linear is down');
      return w.fetcher(query, variables, key);
    };
    await expect(fetchTeamRelations(failing, 'k', TEAM)).rejects.toThrow('Linear is down');
  });

  it('a follow-up that answers with no issue (it was deleted meanwhile) is refused, not read as "no relations"', async () => {
    const w = world(120, 0);
    const gone: LinearFetcher = async (query, variables, key) => (query.includes('query IssueRelationsOut') ? { issue: null } : w.fetcher(query, variables, key));
    await expect(fetchTeamRelations(gone, 'k', TEAM)).rejects.toThrow(/no outgoing relations of Linear issue i0/);
  });

  it('a nested list that says nothing about completeness is not taken as complete: it is read again, and refused if that says nothing either', async () => {
    const w = world(3, 3);
    const noInfo: LinearFetcher = async (query, variables, key) => {
      const data = (await w.fetcher(query, variables, key)) as { team?: { issues: { nodes: Array<{ inverseRelations?: { pageInfo?: unknown } }> } } };
      if (query.includes('query TeamRelations')) for (const n of data.team!.issues.nodes) delete n.inverseRelations!.pageInfo;
      return data;
    };
    const rels = await fetchTeamRelations(noInfo, 'k', TEAM);
    expect(hub(rels).incoming, 'the follow-up completed it').toHaveLength(3);
    const noInfoEver: LinearFetcher = async (query, variables, key) => {
      const data = (await w.fetcher(query, variables, key)) as { issue?: { inverseRelations?: { pageInfo?: unknown } } };
      if (query.includes('query IssueRelationsIn')) delete data.issue!.inverseRelations!.pageInfo;
      return noInfo(query, variables, key).then((d) => (query.includes('query IssueRelationsIn') ? data : d));
    };
    await expect(fetchTeamRelations(noInfoEver, 'k', TEAM)).rejects.toThrow(/no pageInfo/);
  });
});
