import { Injectable, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import type { ImportContext, ImportListItem, ImportMappingLine, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../imports/import-source';
import { ImportSourceRegistry } from '../imports/import-source';
import { NOT_IMPORTED } from './clickup-mapping';
import { clickupImportOptionsSchema, DEFAULT_MAX_API_CALLS } from './clickup-options';
import type { ClickUpImportOptions } from './clickup-options';
import { ClickUpImportService } from './clickup-import.service';
import { droppedOf } from './clickup-plan';
import { SpacesService } from '../workspaces/spaces.service';
import type { RunState } from './clickup-run-store';

/**
 * Ticket #1504 - ClickUp as an `ImportSource` on the shared shell (ticket #1503): the generic routes and the ONE MCP tool (`import_from_tool`)
 * drive it, so it needs no route and no tool of its own. `items` are `space:<id>`, `folder:<id>` and `list:<id>` (from `list`); the shell has
 * already checked the role (admin, as the connection screen does), the preview binding and that nothing credential-shaped came in, and
 * `canInvite` stays false: a person is matched to an existing member by email, and nobody is ever invited.
 *
 * ClickUp is connected by a personal API token entered on the StoryOS ClickUp connection page. This source only reads that connection.
 */
@Injectable()
export class ClickUpImportSource implements ImportSource, OnModuleInit {
  readonly key = 'clickup';
  readonly label = 'ClickUp';
  readonly minRole = 'admin' as const;
  readonly connectPath = 'clickup';
  readonly selection = 'items' as const;

  constructor(
    private readonly clickup: ClickUpImportService,
    private readonly spaces: SpacesService,
    private readonly registry: ImportSourceRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  isConnected(ctx: ImportContext): Promise<boolean> {
    return this.clickup.isConnected(ctx.workspaceId);
  }

  private options(selection: ImportSelection): ClickUpImportOptions {
    const parsed = clickupImportOptionsSchema.safeParse(selection.options);
    if (!parsed.success) throw new UnprocessableEntityException(`ClickUp options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`).join('; ')}`);
    return parsed.data;
  }

  list(ctx: ImportContext): Promise<ImportListItem[]> {
    return this.clickup.listItems(ctx);
  }

  async recheck(ctx: ImportContext, selection: ImportSelection): Promise<{ total: number | null }> {
    return { total: await this.clickup.currentTotal(ctx, selection.items) };
  }

  async preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult> {
    const options = this.options(selection);
    if (selection.items.length === 0) throw new UnprocessableEntityException('Choose at least one space, folder or list (items: ids from the list, like space:123).');
    const { plans, api_calls, hierarchy_calls } = await this.clickup.dryRun(ctx, selection.items);
    const maxCalls = options.max_api_calls ?? DEFAULT_MAX_API_CALLS;
    const withComments = options.comments !== false;

    const mapping: ImportMappingLine[] = [];
    const wontCome: string[] = [];
    const counts: Record<string, number | null> = {};
    let total: number | null = 0;
    let fieldCount = 0;
    let callsToImport = hierarchy_calls;
    const spacesSeen = new Set<string>();
    const foldersSeen = new Set<string>();

    for (const plan of plans) {
      const i = plan.info;
      if (!spacesSeen.has(i.spaceId)) {
        spacesSeen.add(i.spaceId);
        mapping.push({ from: `Space "${i.spaceName}"`, to: 'a StoryOS space (a second run updates it; it never makes another)' });
      }
      if (i.folderId && !foldersSeen.has(i.folderId)) {
        foldersSeen.add(i.folderId);
        mapping.push({ from: `Folder "${i.folderName}" in "${i.spaceName}"`, to: 'a folder in that space\'s sidebar' });
      }
      const n = i.taskCount;
      total = total === null || n === null ? null : total + n;
      counts[`${i.name}: tasks`] = n;
      callsToImport += 1 + (n === null ? 1 : Math.max(1, Math.ceil(n / 100))) + (withComments ? (n ?? 0) : 0);
      mapping.push({ from: `List "${i.name}"${i.folderName ? ` (folder "${i.folderName}")` : ''}`, to: `a database "${i.name}" (${n === null ? 'tasks not counted' : `${n} tasks, subtasks and closed ones included`}), with a hidden "ClickUp ID" field that makes a second run update instead of duplicate` });
      mapping.push({ from: `${i.name}: task name`, to: 'the record name' });
      mapping.push({ from: `${i.name}: description and checklists`, to: 'the record\'s description (the markdown), with each checklist as a heading and checkbox items' });
      mapping.push({ from: `${i.name}: subtasks`, to: 'tasks of the same database, linked by a one-to-many relation "Parent task" / "Subtasks" (made when the list has subtasks)' });
      for (const fp of plan.fields) {
        fieldCount++;
        if (fp.how === 'relation') {
          mapping.push({ from: `${i.name}.${fp.label} (${fp.source})`, to: fp.mappedTo });
          continue;
        }
        mapping.push({ from: `${i.name}.${fp.label} (${fp.source})`, to: fp.mappedTo, ...(fp.how === 'static_copy' ? { note: 'static copy: does not recalculate' } : {}) });
        if (fp.how === 'dropped') wontCome.push(`${i.name} / ${fp.label} (${fp.source}): ${fp.lost}`);
        else if (fp.lost) wontCome.push(`${i.name} / ${fp.label} (${fp.source}): ${fp.lost}`);
      }
    }
    mapping.push(
      { from: 'Task links and dependencies', to: 'real relations between the tasks ("Linked tasks", "Blocked by" / "Blocking"), made when there are links to write' },
      { from: 'Comments', to: withComments ? 'comments on the record, with their original author name and date' : 'not imported (this import was set to skip comments)' },
    );
    wontCome.push(...NOT_IMPORTED.map((n) => `${n.what}: ${n.why}`));
    if (!withComments) wontCome.push('Task comments: this import is set to skip them.');
    wontCome.push(
      'People in assignees and user fields are matched to EXISTING members by email when the import runs. Anyone who is not a member is left empty and listed in the report; nobody is invited.',
      'Files on tasks are downloaded and stored in StoryOS during the import. A file StoryOS does not accept (too large, or a type that is not allowed) is skipped and listed in the report.',
      'A task\'s description is written only into a record that has none yet, so running the import again never overwrites what was edited in StoryOS.',
    );
    if (callsToImport > maxCalls) wontCome.push(`The import needs about ${callsToImport} ClickUp API calls but its limit is ${maxCalls}: it would stop part-way and carry on the next time it is started. Raise max_api_calls, or start it again to continue.`);
    wontCome.push(`ClickUp allows 100 API calls a minute per token, so the import is paced and a run of about ${callsToImport} calls takes about ${Math.ceil(callsToImport / 90)} minute(s).`);

    counts['spaces'] = spacesSeen.size;
    counts['folders'] = foldersSeen.size;
    counts['lists'] = plans.length;
    counts['fields'] = fieldCount;
    counts['fields_not_imported'] = droppedOf(plans).length;
    counts['api_calls_this_preview_used'] = api_calls;
    counts['api_calls_the_import_will_use'] = callsToImport;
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
          note: 'ClickUp allows 100 API calls a minute per token. Tasks are read 100 a page; comments cost one call per task (set comments to false to skip them).',
        },
        task_counts: 'The task numbers are ClickUp\'s own counts for each list. The import reads every page to the end and says when what it read differs from them.',
        lists: plans.map((p) => ({ id: p.info.id, name: p.info.name, space: p.info.spaceName, folder: p.info.folderName, tasks: p.info.taskCount, statuses: p.info.statuses.map((s) => s.status), fields: p.fields.length })),
      },
    };
  }

  async start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }> {
    return this.clickup.start(ctx, request.items, { ...this.options(request) });
  }

  async status(ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
    const run = await this.clickup.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown' };
    return {
      state: run.state,
      started_at: run.started_at,
      finished_at: run.finished_at ?? null,
      progress: run.state === 'running'
        ? { stage: run.progress.phase, lists_done: run.progress.lists_done.length, lists_total: run.list_ids.length, tasks_written: Object.values(run.progress.written).reduce((a, b) => a + b, 0), api_calls: run.api_calls }
        : null,
      error: run.state === 'failed' ? (run.error ?? 'The import failed') : null,
    };
  }

  /**
   * Ticket #1558 - the spaces this run's lists landed in, so the screen can link to each. One `{ id, name }` per StoryOS space, in the order the
   * run took its lists, once each; a partial run lists what exists so far.
   *
   * WHO MAY SEE A SPACE is the sidebar's own door, `SpacesService.list` (`visibleSpaceIds` plus another member's personal space, never
   * `assertSpace`): a space the caller's sidebar would not show is not named. A space deleted since the import is not in that list either, so
   * it is left out, not an error. The name is the space's own, as it reads in the sidebar the link lands on.
   */
  private async spacesOf(ctx: ImportContext, run: RunState): Promise<Array<{ id: string; name: string }>> {
    const ids = await this.clickup.spaceIdsOf(ctx.workspaceId, run);
    if (ids.length === 0) return [];
    const open = new Map((await this.spaces.list(ctx.membership)).map((s) => [s.id, s.name] as const));
    return ids.filter((id) => open.has(id)).map((id) => ({ id, name: open.get(id)! }));
  }

  async report(ctx: ImportContext, runId: string): Promise<ImportReport> {
    const run = await this.clickup.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown', counts: {}, did_not_come_across: [], problems: ['StoryOS has no ClickUp import with that id.'] };
    const r = run.report;
    return {
      state: run.state,
      counts: { ...run.counts, api_calls: run.api_calls, rate_limited_waits: run.rate_limited },
      did_not_come_across: [
        ...r.did_not_come_across,
        ...r.static_copies.map((s) => ({ what: s.what, why: `copied once as plain values; ${s.why}` })),
        ...NOT_IMPORTED.map((n) => ({ what: n.what, why: n.why })),
        ...r.attachments.failures.map((f) => ({ what: `File ${f.what}`, why: f.why })),
        ...r.people.unmatched.map((p) => ({ what: `Person ${p.name}${p.email ? ` <${p.email}>` : ''} (${p.count} cell${p.count === 1 ? '' : 's'})`, why: 'not a member of this workspace, so the cell was left empty (nobody is invited)' })),
        ...r.cells_not_written.map((c) => ({ what: `${c.count} cell(s) of ${c.field}`, why: c.reason })),
      ],
      problems: [...(run.state === 'failed' && run.error ? [run.error] : []), ...r.problems],
      detail: {
        lists: r.lists,
        attachments: { stored: r.attachments.stored, already_there: r.attachments.skipped_existing, failed: r.attachments.failed },
        comments: r.comments,
        people: { seen: r.people.seen, matched_to_members: r.people.matched, not_members: r.people.unmatched.length },
        api_calls: { used: run.api_calls, rate_limited_waits: run.rate_limited },
        spaces: await this.spacesOf(ctx, run),
      },
    };
  }
}
