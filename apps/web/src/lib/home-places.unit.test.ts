import { describe, expect, it } from 'vitest';
import { groupPlaces, OTHER_PLACES } from './home-places';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const db = (id: string, name: string, spaceId: string) => ({ id, name, icon: null, color: null, spaceId });
const spaces = [
  { id: 's1', name: 'Client Work' },
  { id: 's2', name: 'Studio' },
  { id: 's3', name: 'Empty space' },
];

describe('All places (ticket #1551): databases grouped by space', () => {
  it('groups in the spaces list order, and leaves out a space with nothing in it', () => {
    const g = groupPlaces([db('d1', 'Projects', 's1'), db('d2', 'Invoices', 's2'), db('d3', 'Tasks', 's1')], spaces);
    expect(g.map((x) => [x.name, x.places.map((p) => p.name)])).toEqual([
      ['Client Work', ['Projects', 'Tasks']],
      ['Studio', ['Invoices']],
    ]);
  });
  it('marks a name two databases share, whichever space they are in, and only those', () => {
    const g = groupPlaces([db('d1', 'Tasks', 's1'), db('d2', 'tasks ', 's2'), db('d3', 'Projects', 's1')], spaces);
    const flat = g.flatMap((x) => x.places);
    expect(flat.filter((p) => p.sameName).map((p) => p.id)).toEqual(['d1', 'd2']);
    expect(flat.find((p) => p.id === 'd3')?.sameName).toBe(false);
  });
  it('never invents a space the viewer was not shown: its databases go in one trailing group, none are dropped', () => {
    const g = groupPlaces([db('d1', 'Projects', 's1'), db('d9', 'Shared one', 'hidden-space')], spaces);
    expect(g.map((x) => x.name)).toEqual(['Client Work', OTHER_PLACES]);
    expect(g[1]?.places.map((p) => p.id)).toEqual(['d9']);
  });
  it('a workspace with no databases has no groups', () => {
    expect(groupPlaces([], spaces)).toEqual([]);
  });
});

describe('Home no longer carries what the design removed, and keeps what it kept', () => {
  const src = readFileSync(join(__dirname, '../components/home/home-sections.tsx'), 'utf8');
  const page = readFileSync(join(__dirname, '../app/w/[ws]/page.tsx'), 'utf8');
  it('has no "Nothing is waiting" card and no Automation runs block', () => {
    expect(src + page).not.toMatch(/Nothing is waiting|home-runs|useRecentRuns/);
  });
  it('keeps a link to Automation runs and to Agents, Start something new, and every database under All places', () => {
    expect(src).toMatch(/Automation runs/);
    expect(src).toMatch(/\/agents`/);
    expect(src).toMatch(/Start something new/);
    expect(page).toMatch(/<AllPlaces ws=\{ws\} databases=\{databases\.data \?\? \[\]\}/);
  });
  it('Needs you draws nothing when approvals are unknown or none (never a confident empty)', () => {
    expect(src).toMatch(/if \(state\.kind !== 'some'\) return null;/);
  });
});
