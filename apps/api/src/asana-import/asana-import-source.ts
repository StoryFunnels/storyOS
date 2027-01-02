import { Injectable, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import type { ImportContext, ImportListItem, ImportMappingLine, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../imports/import-source';
import { ImportSourceRegistry } from '../imports/import-source';
import { NOT_IMPORTED } from './asana-mapping';
import { asanaImportOptionsSchema, DEFAULT_MAX_API_CALLS } from './asana-options';
import type { AsanaImportOptions } from './asana-options';
import { SpacesService } from '../workspaces/spaces.service';
import { AsanaImportService } from './asana-import.service';
import { droppedOf } from './asana-plan';

/**
 * Ticket #1505 - Asana as an `ImportSource` on the shared shell (ticket #1503): the generic routes and the ONE MCP tool (`import_from_tool`)
 * drive it, so it needs no route and no tool of its own. `items` are `workspace:<gid>`, `team:<gid>` and `project:<gid>` (from `list`); the
 * shell has already checked the role (admin, as the connection screen does), the preview binding and that nothing credential-shaped came
 * in, and `canInvite` stays false: a person is matched to an existing member by email, and nobody is ever invited.
 *
 * Asana is connected by a personal access token entered on the StoryOS Asana connection page. This source only reads that connection.
 */
@Injectable()
export class AsanaImportSource implements ImportSource, OnModuleInit {
  readonly key = 'asana';
  readonly label = 'Asana';
  readonly minRole = 'admin' as const;
  readonly connectPath = 'asana';
  readonly selection = 'items' as const;

  constructor(
    private readonly asana: AsanaImportService,
    private readonly registry: ImportSourceRegistry,
    private readonly spaces: SpacesService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  isConnected(ctx: ImportContext): Promise<boolean> {
    return this.asana.isConnected(ctx.workspaceId);
  }

  private options(selection: ImportSelection): AsanaImportOptions {
    const parsed = asanaImportOptionsSchema.safeParse(selection.options);
    if (!parsed.success) throw new UnprocessableEntityException(`Asana options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`).join('; ')}`);
    return parsed.data;
  }

  list(ctx: ImportContext): Promise<ImportListItem[]> {
    return this.asana.listItems(ctx);
  }

  async recheck(ctx: ImportContext, selection: ImportSelection): Promise<{ total: number | null }> {
    return { total: await this.asana.currentTotal(ctx, selection.items) };
  }

  async preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult> {
    const options = this.options(selection);
    if (selection.items.length === 0) throw new UnprocessableEntityException('Choose at least one workspace, team or project (items: ids from the list, like project:123).');
    const { plans, api_calls } = await this.asana.dryRun(ctx, selection.items);
    const maxCalls = options.max_api_calls ?? DEFAULT_MAX_API_CALLS;
    const withComments = options.comments !== false;
    const withFiles = options.files !== false;

    const mapping: ImportMappingLine[] = [];
    const wontCome: string[] = [];
    const counts: Record<string, number | null> = {};
    let total: number | null = 0;
    let fieldCount = 0;
    // The import repeats the reads the preview made (project, sections and count of each project), then reads the task pages and, per task, its extras.
    let callsToImport = api_calls;
    const spacesSeen = new Set<string>();
    const foldersSeen = new Set<string>();

    for (const plan of plans) {
      const i = plan.info;
      if (!spacesSeen.has(i.workspaceGid)) {
        spacesSeen.add(i.workspaceGid);
        mapping.push({ from: `Workspace "${i.workspaceName}"`, to: 'a StoryOS space, with an "Asana projects" database that holds one record per project (a second run updates it; it never makes another)' });
      }
      if (i.teamGid && !foldersSeen.has(i.teamGid)) {
        foldersSeen.add(i.teamGid);
        mapping.push({ from: `Team "${i.teamName}" in "${i.workspaceName}"`, to: 'a folder in that space\'s sidebar' });
      }
      const n = i.taskCount;
      total = total === null || n === null ? null : total + n;
      counts[`${i.name}: tasks`] = n;
      callsToImport += (n === null ? 1 : Math.max(1, Math.ceil(n / 100))) + (n ?? 0) * ((withComments ? 1 : 0) + (withFiles ? 1 : 0));
      mapping.push({ from: `Project "${i.name}"${i.teamName ? ` (team "${i.teamName}")` : ''}`, to: `a database "${i.name}" (${n === null ? 'tasks not counted' : `${n} tasks`}), with a hidden "Asana ID" field that makes a second run update instead of duplicate` });
      mapping.push({ from: `${i.name}: sections`, to: `the options of the "Status" workflow field (${i.sections.length} section${i.sections.length === 1 ? '' : 's'}, in Asana's order; each counts as "in progress" because Asana gives a section no meaning)` });
      mapping.push({ from: `${i.name}: task name and notes`, to: 'the record name and the record\'s description' });
      mapping.push({ from: `${i.name}: subtasks`, to: 'records of the same database, linked by a one-to-many relation "Parent task" / "Subtasks" (made when the project has subtasks)' });
      mapping.push({ from: `${i.name}: a task that is also in another project you chose`, to: `ONE record, in the project it was FIRST imported into (a later run that adds a project with a lower id never moves it; it only gains the link), or on a first import in the project with the lowest id of those; its Status is its section in THAT project; a "Projects" relation links it to the record of every project it is in; its sections in the others do not become Status: they are kept as text in "Sections in other projects" and the report counts them (detail.sections_not_used_as_status) and gives examples` });
      for (const fp of plan.fields) {
        fieldCount++;
        mapping.push({ from: `${i.name}.${fp.label} (${fp.source})`, to: fp.mappedTo, ...(fp.how === 'static_copy' ? { note: 'static copy: does not recalculate' } : {}) });
        if (fp.how === 'dropped' || fp.lost) wontCome.push(`${i.name} / ${fp.label} (${fp.source}): ${fp.lost}`);
      }
    }
    mapping.push(
      { from: 'Task dependencies', to: 'real relations between the tasks ("Blocked by" / "Blocking"), made when there are dependencies to write' },
      { from: 'Comments', to: withComments ? 'comments on the record, with their original author name and date' : 'not imported (this import was set to skip comments)' },
      { from: 'Files', to: withFiles ? 'files Asana hosts are downloaded and stored in StoryOS (never linked); files kept at another service are listed in the report' : 'not imported (this import was set to skip files)' },
    );
    wontCome.push(...NOT_IMPORTED.map((n) => `${n.what}: ${n.why}`));
    if (!withComments) wontCome.push('Task comments: this import is set to skip them.');
    if (!withFiles) wontCome.push('Task files: this import is set to skip them.');
    wontCome.push(
      'People in assignees and people fields are matched to EXISTING members by email when the import runs. Anyone who is not a member (or whose email Asana did not share) is left empty and listed in the report; nobody is invited.',
      'A file StoryOS does not accept (too large, or a type that is not allowed) is skipped and listed in the report.',
      'A task\'s description is written only into a record that has none yet, so running the import again never overwrites what was edited in StoryOS.',
    );
    if (callsToImport > maxCalls) wontCome.push(`The import needs about ${callsToImport} Asana API calls but its limit is ${maxCalls}: it would stop part-way and carry on the next time it is started. Raise max_api_calls, or start it again to continue.`);
    wontCome.push(`Asana allows 150 API calls a minute on a free domain and 1,500 on a paid one, per token; the import is paced for the free limit, so a run of about ${callsToImport} calls takes about ${Math.ceil(callsToImport / 130)} minute(s) there.`);

    counts['workspaces'] = spacesSeen.size;
    counts['teams'] = foldersSeen.size;
    counts['projects'] = plans.length;
    counts['fields'] = fieldCount;
    counts['fields_not_imported'] = droppedOf(plans).length;
    counts['api_calls_this_preview_used'] = api_calls;
    counts['api_calls_the_import_will_use_about'] = callsToImport;
    return {
      total,
      counts,
      mapping,
      will_not_come_across: wontCome,
      detail: {
        api_calls: {
          preview: api_calls,
          import_estimate: callsToImport,
          limit_for_the_run: maxCalls,
          note: 'An estimate: one call per task for comments and one for files (each switched off by its option), plus one per 100 tasks. It counts a task that is in several projects once for each, and it cannot know how many tasks have subtasks (one more call each, and one per subtask for its own comments and files).',
        },
        task_counts: 'The task numbers are Asana\'s own counts for each project. The import reads every page to the end and says when what it read differs from them.',
        projects: plans.map((p) => ({ id: p.info.gid, name: p.info.name, workspace: p.info.workspaceName, team: p.info.teamName, tasks: p.info.taskCount, sections: p.info.sections, fields: p.fields.length })),
      },
    };
  }

  async start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }> {
    return this.asana.start(ctx, request.items, { ...this.options(request) });
  }

  async status(ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
    const run = await this.asana.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown' };
    return {
      state: run.state,
      started_at: run.started_at,
      finished_at: run.finished_at ?? null,
      progress: run.state === 'running'
        ? { stage: run.progress.phase, projects_done: run.progress.projects_done.length, projects_total: run.list_ids.length, tasks_written: Object.values(run.progress.written).reduce((a, b) => a + b, 0), api_calls: run.api_calls }
        : null,
      error: run.state === 'failed' ? (run.error ?? 'The import failed') : null,
    };
  }

  /**
   * Ticket #1564 - the spaces this run's projects landed in, so the screen can link to each: `{ id, name }` once each, in the run's project order
   * (ticket #1558's shape). WHO MAY SEE A SPACE is the sidebar's own door, `SpacesService.list`: a space the caller's sidebar would not show is
   * not named, and one deleted since is left out, not an error.
   */
  private async spacesOf(ctx: ImportContext, run: Awaited<ReturnType<AsanaImportService['runOf']>> & object): Promise<Array<{ id: string; name: string }>> {
    const ids = await this.asana.spaceIdsOf(ctx.workspaceId, run);
    if (ids.length === 0) return [];
    const open = new Map((await this.spaces.list(ctx.membership)).map((s) => [s.id, s.name] as const));
    return ids.filter((id) => open.has(id)).map((id) => ({ id, name: open.get(id)! }));
  }

  async report(ctx: ImportContext, runId: string): Promise<ImportReport> {
    const run = await this.asana.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown', counts: {}, did_not_come_across: [], problems: ['StoryOS has no Asana import with that id.'] };
    const r = run.report;
    return {
      state: run.state,
      counts: { ...run.counts, api_calls: run.api_calls, rate_limited_waits: run.rate_limited },
      did_not_come_across: [
        ...r.did_not_come_across,
        ...r.static_copies.map((s) => ({ what: s.what, why: `copied once as plain values; ${s.why}` })),
        ...r.attachments.failures.map((f) => ({ what: `File ${f.what}`, why: f.why })),
        ...r.people.unmatched.map((p) => ({ what: `Person ${p.name}${p.email ? ` <${p.email}>` : ''} (${p.count} cell${p.count === 1 ? '' : 's'})`, why: 'not a member of this workspace, so the cell was left empty (nobody is invited)' })),
        ...r.cells_not_written.map((c) => ({ what: `${c.count} cell(s) of ${c.field}`, why: c.reason })),
      ],
      problems: [...(run.state === 'failed' && run.error ? [run.error] : []), ...r.problems],
      detail: {
        projects: r.projects,
        attachments: { stored: r.attachments.stored, already_there: r.attachments.skipped_existing, failed: r.attachments.failed, kept_elsewhere: r.attachments.external },
        comments: r.comments,
        sections_not_used_as_status: r.sections_not_used_as_status ?? { count: 0, examples: [] },
        people: { seen: r.people.seen, matched_to_members: r.people.matched, not_members: r.people.unmatched.length },
        api_calls: { used: run.api_calls, rate_limited_waits: run.rate_limited },
        spaces: await this.spacesOf(ctx, run),
      },
    };
  }
}
