import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SEVERAL_PROJECTS_NOTE,
  asanaHeadline,
  asanaOutcomeLine,
  asanaPreviewBlocker,
  asanaPreviewMatches,
  asanaReportFacts,
  asanaRunningLine,
  callLimitWords,
  chooserRows,
  coveredByChoice,
  parseCallLimit,
  sectionsNote,
  sizeWords,
  type AsanaItem,
  type AsanaPreview,
  type AsanaReport,
} from './asana-import';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const items: AsanaItem[] = [
  { id: 'workspace:1', name: 'Pinewood Co', kind: 'workspace', counts: { projects: 3, tasks: null } },
  { id: 'team:10', name: 'Pinewood Co / Product', kind: 'team', counts: { projects: 2, tasks: null } },
  { id: 'project:100', name: 'Pinewood Co / Product / Roadmap', kind: 'project', counts: { tasks: null } },
  { id: 'project:101', name: 'Pinewood Co / Product / Bugs', kind: 'project', counts: { tasks: null } },
  { id: 'project:102', name: 'Pinewood Co / Office moves', kind: 'project', counts: { tasks: null } },
  { id: 'workspace:2', name: 'Side Co', kind: 'workspace', counts: { projects: 1, tasks: null } },
  { id: 'project:200', name: 'Side Co / Launch', kind: 'project', counts: { tasks: null } },
];

describe('the Asana chooser (ticket #1505)', () => {
  const rows = chooserRows(items);
  it('draws each row at its depth with the short name, from the kind and the path', () => {
    expect(rows.map((r) => [r.label, r.depth])).toEqual([['Pinewood Co', 0], ['Product', 1], ['Roadmap', 2], ['Bugs', 2], ['Office moves', 1], ['Side Co', 0], ['Launch', 1]]);
  });
  it('a project in a team is covered by the team and the workspace; a loose one only by its workspace; a workspace by nothing', () => {
    const by = (id: string) => rows.find((r) => r.item.id === id)!.coveredBy;
    expect(by('project:100')).toEqual(['workspace:1', 'team:10']);
    expect(by('project:102')).toEqual(['workspace:1']);
    expect(by('project:200')).toEqual(['workspace:2']);
    expect(by('workspace:1')).toEqual([]);
  });
  it('is drawn ticked and locked only when something above it is chosen, never by its own tick', () => {
    const roadmap = rows.find((r) => r.item.id === 'project:100')!;
    expect(coveredByChoice(roadmap, ['workspace:1'])).toBe(true);
    expect(coveredByChoice(roadmap, ['team:10'])).toBe(true);
    expect(coveredByChoice(roadmap, ['project:100'])).toBe(false);
    expect(coveredByChoice(roadmap, ['workspace:2'])).toBe(false);
  });
  it('says how many projects a workspace or team holds, and that a project\'s tasks are counted in the preview, never 0', () => {
    expect(sizeWords(items[0]!, null)).toBe('3 projects');
    expect(sizeWords(items[2]!, null)).toBe('tasks counted in the preview');
  });
  it('shows a project\'s own count after a preview that covered it, and says when Asana gave none', () => {
    const p = { preview_id: 'p', expires_at: '', total: null, counts: {}, mapping: [], will_not_come_across: [], detail: { projects: [{ id: '100', name: 'Roadmap', workspace: 'Pinewood Co', team: 'Product', tasks: 40, sections: [], fields: 3 }, { id: '101', name: 'Bugs', workspace: 'Pinewood Co', team: 'Product', tasks: null, sections: [], fields: 2 }] } } as AsanaPreview;
    expect(sizeWords(items[2]!, p)).toBe('40 tasks');
    expect(sizeWords(items[3]!, p)).toBe('task count not known');
    expect(sizeWords(items[4]!, p, false)).toBe('not chosen');
    expect(sizeWords(items[4]!, p, true)).toBe('tasks counted in the preview');
  });
});

describe('the options and the preview (ticket #1505)', () => {
  it('accepts a whole call limit from 5 to 200,000 and nothing else', () => {
    expect(parseCallLimit('5000')).toBe(5000);
    for (const bad of ['', '4', '200001', '12.5', 'abc']) expect(parseCallLimit(bad)).toBeNull();
  });
  it('the preview button says why it is off, in order', () => {
    const ok = { connected: true, chosen: 1, busy: false, limitOk: true };
    expect(asanaPreviewBlocker({ ...ok, connected: false })).toMatch(/Connect Asana/);
    expect(asanaPreviewBlocker({ ...ok, chosen: 0 })).toMatch(/at least one workspace, team or project/);
    expect(asanaPreviewBlocker({ ...ok, limitOk: false })).toMatch(/from 5 to 200,000/);
    expect(asanaPreviewBlocker({ ...ok, busy: true })).toMatch(/Reading/);
    expect(asanaPreviewBlocker(ok)).toBeNull();
  });
  it('a preview stops matching when the choice, either option or the limit changes', () => {
    const was = { items: ['workspace:1', 'project:200'], comments: true, files: true, limit: 5000 };
    const same = { items: ['project:200', 'workspace:1'], comments: true, files: true, limit: 5000 as number | null };
    expect(asanaPreviewMatches(was, same)).toBe(true);
    expect(asanaPreviewMatches(null, same)).toBe(false);
    expect(asanaPreviewMatches(was, { ...same, comments: false })).toBe(false);
    expect(asanaPreviewMatches(was, { ...same, files: false })).toBe(false);
    expect(asanaPreviewMatches(was, { ...same, limit: 6000 })).toBe(false);
    expect(asanaPreviewMatches(was, { ...same, limit: null })).toBe(false);
    expect(asanaPreviewMatches(was, { ...same, items: ['workspace:1'] })).toBe(false);
  });
  it('carries one line of numbers, and one more only when the import needs more than the limit', () => {
    expect(callLimitWords({ import_estimate: 260, limit_for_the_run: 5000 })).toHaveLength(1);
    expect(callLimitWords({ import_estimate: 260, limit_for_the_run: 5000 })[0]).toMatch(/^About 260 calls of your 5,000 limit, about 2 minutes/);
    const over = callLimitWords({ import_estimate: 9000, limit_for_the_run: 5000 });
    expect(over[1]).toMatch(/more than the limit.*stop before the call that would pass it.*Start it again to carry on/);
  });
  it('says the task count is not known, never 0, and leaves out a zero count', () => {
    const base = { preview_id: 'p', expires_at: '', mapping: [], will_not_come_across: [] };
    expect(asanaHeadline({ ...base, total: 90, counts: { workspaces: 1, teams: 0, projects: 2 } })).toEqual(['1 space', '2 projects', '90 tasks']);
    expect(asanaHeadline({ ...base, total: null, counts: { workspaces: 1, teams: 1, projects: 1 } })).toEqual(['1 space', '1 team folder', '1 project', 'task count not known yet']);
  });
  it('says a task in several projects arrives once, before the list and in the preview', () => {
    expect(SEVERAL_PROJECTS_NOTE).toMatch(/arrives once, in one of the chosen projects \(always the same one.*Projects relation to all of them/);
    const src = read('../components/settings/asana-import.tsx');
    expect(src.match(/SEVERAL_PROJECTS_NOTE/g)!.length).toBe(2);
    expect(src.indexOf('data-testid="asana-items"')).toBeLessThan(src.indexOf('<PreviewView preview'));
  });
});

describe('the run and the report (ticket #1505)', () => {
  const report = (over: Partial<AsanaReport> = {}): AsanaReport => ({ state: 'done', counts: { created: 40, updated: 0 }, did_not_come_across: [], problems: [], ...over });
  it('reads a running import from the numbers the run gave and no others', () => {
    expect(asanaRunningLine({ run_id: 'r', state: 'running', progress: { stage: 'records', projects_done: 1, projects_total: 3, tasks_written: 120, api_calls: 77 } })).toBe('Copying tasks · project 2 of 3 · 120 tasks written · 77 Asana calls used');
    expect(asanaRunningLine({ run_id: 'r', state: 'running', progress: null })).toBe('Starting');
  });
  it('counts the tasks from the projects, and falls back to created plus updated', () => {
    expect(asanaOutcomeLine(report({ detail: { projects: [{ space: 'P', folder: null, project: 'A', tasks: 30, asana_count: 30 }, { space: 'P', folder: null, project: 'B', tasks: 12, asana_count: 12 }] } }))).toBe('Imported 42 tasks.');
    expect(asanaOutcomeLine(report())).toBe('Imported 40 tasks.');
    expect(asanaOutcomeLine(report({ state: 'failed' }))).toMatch(/starting it again carries on from where it stopped and does not duplicate anything/);
  });
  it('counts the sections that were not used as Status, with examples, and says nothing when there were none', () => {
    expect(sectionsNote(report())).toBeNull();
    expect(sectionsNote(report({ detail: { sections_not_used_as_status: { count: 0, examples: [] } } }))).toBeNull();
    const n = sectionsNote(report({ detail: { sections_not_used_as_status: { count: 2, examples: [{ task: 'Book venue', project: 'Roadmap', section: 'Later' }, { task: 'Pay rent', project: 'Office moves', section: 'Done' }] } } }))!;
    expect(n.line).toMatch(/^2 sections were not used as Status: they belong to tasks in several projects/);
    expect(n.line).toMatch(/kept as text/);
    expect(n.examples).toEqual(['Book venue: "Later" in Roadmap', 'Pay rent: "Done" in Office moves']);
    expect(sectionsNote(report({ detail: { sections_not_used_as_status: { count: 1, examples: [] } } }))!.line).toMatch(/^1 section was not used/);
  });
  it('reads comments, files, people and calls as facts, only from what the run gave', () => {
    expect(asanaReportFacts(report())).toEqual([]);
    const facts = asanaReportFacts(report({ detail: { comments: { created: 7, already_there: 1, skipped: 0 }, attachments: { stored: 3, already_there: 0, failed: 1, kept_elsewhere: 2 }, people: { seen: 4, matched_to_members: 3, not_members: 1 }, api_calls: { used: 260, rate_limited_waits: 2 } } })).join(' ');
    expect(facts).toMatch(/7 copied, 1 already there/);
    expect(facts).toMatch(/3 stored, 2 kept at another service \(listed, not copied\), 1 could not be stored/);
    expect(facts).toMatch(/3 matched to members, 1 not members/);
    expect(facts).toMatch(/260.*waited 2 times for Asana's rate limit/);
  });
  it('shows the API\'s problem lines as they come, and links each space when the report names them, else the workspace home', () => {
    const src = read('../components/settings/asana-import.tsx');
    expect(src).toContain('<ImportSpacesLine');
    expect(src).not.toMatch(/api_key|access_token|password|secret|type="password"/i);
    expect(src).toContain("body: { preview_id: preview!.preview_id, source: 'asana' }");
    expect(src).toContain("body: { source: 'asana', items: chosen, options: { comments, files, max_api_calls: limit } }");
    expect(src).toMatch(/<Button disabled=\{sBlock !== null\}/);
    expect(src.indexOf('<PreviewView')).toBeLessThan(src.indexOf('title="Import"'));
  });
});
