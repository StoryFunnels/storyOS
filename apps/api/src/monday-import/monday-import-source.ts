import { Injectable, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import type { ImportContext, ImportListItem, ImportMappingLine, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../imports/import-source';
import { ImportSourceRegistry } from '../imports/import-source';
import { NOT_IMPORTED } from './monday-mapping';
import { DEFAULT_MAX_API_CALLS, mondayImportOptionsSchema } from './monday-options';
import type { MondayImportOptions } from './monday-options';
import { MondayImportService } from './monday-import.service';
import { droppedOf } from './monday-plan';
import { SpacesService } from '../workspaces/spaces.service';
import type { RunState } from './monday-run-store';

/**
 * Ticket #1506 - monday.com as an `ImportSource` on the shared shell (ticket #1503): the generic routes and the ONE MCP tool (`import_from_tool`)
 * drive it, so it needs no route and no tool of its own. `items` are `workspace:<id>` (`workspace:main` for the account's main workspace) and
 * `board:<id>` (from `list`); the shell has already checked the role (admin, as the connection screen does), the preview binding and that
 * nothing credential-shaped came in, and `canInvite` stays false: a person is matched to an existing member by email, and nobody is invited.
 *
 * monday.com is connected by a personal API token entered on the StoryOS monday.com connection page. This source only reads that connection.
 */

/** What monday.com's own pages say limits a plan's API use (developer.monday.com, Rate limits, read 2026-12-24). Said in the preview so a person on a small plan is not surprised. */
const DAILY_CALL_LIMITS = 'Free 200, Standard and Basic 1,000, Pro 10,000, Enterprise 25,000 calls a day (the count resets at midnight UTC)';
const POINTS_PER_MINUTE = 'a personal token has 10 million complexity points a minute (1 million on a free, trial or non-profit account), one query at most 5 million';

const ITEMS_PER_PAGE_ESTIMATE = 100;
const UPDATES_PER_CALL = 25;

@Injectable()
export class MondayImportSource implements ImportSource, OnModuleInit {
  readonly key = 'monday';
  readonly label = 'monday.com';
  readonly minRole = 'admin' as const;
  readonly connectPath = 'monday';
  readonly selection = 'items' as const;

  constructor(
    private readonly monday: MondayImportService,
    private readonly spaces: SpacesService,
    private readonly registry: ImportSourceRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  isConnected(ctx: ImportContext): Promise<boolean> {
    return this.monday.isConnected(ctx.workspaceId);
  }

  private options(selection: ImportSelection): MondayImportOptions {
    const parsed = mondayImportOptionsSchema.safeParse(selection.options);
    if (!parsed.success) throw new UnprocessableEntityException(`monday.com options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`).join('; ')}`);
    return parsed.data;
  }

  list(ctx: ImportContext): Promise<ImportListItem[]> {
    return this.monday.listItems(ctx);
  }

  async recheck(ctx: ImportContext, selection: ImportSelection): Promise<{ total: number | null }> {
    return { total: await this.monday.currentTotal(ctx, selection.items) };
  }

  async preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult> {
    const options = this.options(selection);
    if (selection.items.length === 0) throw new UnprocessableEntityException('Choose at least one workspace or board (items: ids from the list, like workspace:123 or board:456).');
    const wantUpdates = options.updates !== false;
    const wantSubitems = options.subitems !== false;
    const { plans, api_calls, hierarchy_calls, sample, sample_note } = await this.monday.dryRun(ctx, selection.items, wantSubitems);
    const maxCalls = options.max_api_calls ?? DEFAULT_MAX_API_CALLS;

    const mapping: ImportMappingLine[] = [];
    const wontCome: string[] = [];
    const counts: Record<string, number | null> = {};
    let total: number | null = 0;
    let fieldCount = 0;
    // Each run reads the hierarchy again (the account's board list and the boards' columns), then pages and batches.
    let callsToImport = hierarchy_calls;
    let estItems = 0;
    let itemsKnown = true;
    const workspacesSeen = new Set<string>();
    const subRatio = sample && sample.items > 0 ? sample.subitems / sample.items : 0;

    for (const plan of plans) {
      const i = plan.info;
      if (!workspacesSeen.has(i.workspaceId)) {
        workspacesSeen.add(i.workspaceId);
        mapping.push({ from: `Workspace "${i.workspaceName}"`, to: 'a StoryOS space (a second run updates it; it never makes another)' });
      }
      const n = i.itemsCount;
      total = total === null || n === null ? null : total + n;
      counts[`${i.name}: items`] = n;
      if (n === null) itemsKnown = false;
      else estItems += n;
      const pages = n === null ? 1 : Math.max(1, Math.ceil(n / ITEMS_PER_PAGE_ESTIMATE));
      const subs = plan.sub ? Math.ceil((n ?? 0) * subRatio) : 0;
      callsToImport += pages + (wantUpdates ? Math.ceil(((n ?? 0) + subs) / UPDATES_PER_CALL) : 0) + (plan.fields.some((f) => f.how === 'collaborator') ? Math.max(1, Math.ceil((n ?? 0) / 200)) : 0);
      mapping.push({ from: `Board "${i.name}" (workspace "${i.workspaceName}")`, to: `a database "${i.name}" (${n === null ? 'items not counted' : `${n} items`}), with a hidden "monday ID" field that makes a second run update instead of duplicate` });
      mapping.push({ from: `${i.name}: item name`, to: 'the record name' });
      for (const fp of plan.fields) {
        fieldCount++;
        mapping.push({ from: `${i.name}.${fp.label} (${fp.source})`, to: fp.mappedTo, ...(fp.how === 'static_copy' ? { note: 'static copy: does not recalculate' } : {}) });
        if (fp.how === 'dropped' || fp.lost) wontCome.push(`${i.name} / ${fp.label} (${fp.source}): ${fp.lost}`);
      }
      for (const a of plan.archived) wontCome.push(`${i.name} / ${a} (archived column): monday.com marks it archived, so it is not imported.`);
      if (plan.sub) {
        mapping.push({ from: `${i.name}: subitems`, to: `a second database "${plan.sub.name}", one record per subitem, linked to its parent item by a one-to-many relation "Parent item" / "Subitems" (made when the board has subitems)` });
        for (const fp of plan.sub.fields) {
          fieldCount++;
          mapping.push({ from: `${plan.sub.name}.${fp.label} (${fp.source})`, to: fp.mappedTo, ...(fp.how === 'static_copy' ? { note: 'static copy: does not recalculate' } : {}) });
          if (fp.how === 'dropped' || fp.lost) wontCome.push(`${plan.sub.name} / ${fp.label} (${fp.source}): ${fp.lost}`);
        }
      }
      if (plan.subitemsUnreachable) wontCome.push(`${i.name} / subitems: monday.com did not say which board holds them, so they cannot be read.`);
    }
    mapping.push(
      { from: 'Connect-boards columns and dependencies', to: 'real relations between the items (one relation when two connect-boards columns mirror each other), made when there are links to write' },
      { from: 'Updates and their replies', to: wantUpdates ? 'comments on the record, with their original author name and date (replies come across as comments after their update); files on an update go to a "Files from updates" field' : 'not imported (this import was set to skip updates)' },
    );
    wontCome.push(...NOT_IMPORTED.map((n) => `${n.what}: ${n.why}`));
    if (!wantUpdates) wontCome.push('Updates (comments) and their replies: this import is set to skip them.');
    if (!wantSubitems) wontCome.push('Subitems: this import is set to skip them.');
    wontCome.push(
      'People in people columns and on updates are matched to EXISTING members by email when the import runs. Anyone who is not a member (or whose email monday.com does not show) is left empty and listed in the report; nobody is invited.',
      'Files are downloaded and stored in StoryOS during the import, from addresses monday.com issues for an hour. A file StoryOS does not accept (too large, or a type that is not allowed) is skipped and listed in the report.',
      'monday.com items have no description of their own, so no description is written: running the import again can never overwrite what was written in StoryOS.',
    );
    if (callsToImport > maxCalls) wontCome.push(`The import needs about ${callsToImport} monday.com API calls but its limit is ${maxCalls}: it would stop part-way and carry on the next time it is started. Raise max_api_calls, or start it again to continue.`);
    wontCome.push(`monday.com limits each account's API calls per day by plan (${DAILY_CALL_LIMITS}). This import needs about ${callsToImport} calls${callsToImport > 200 ? ', which a free account cannot make in one day: the import stops when monday.com says the daily limit is used up and carries on when it is started again' : ''}.`);

    const pointsPerItem = sample && sample.items + sample.subitems > 0 ? sample.points / (sample.items + sample.subitems) : null;
    const estimatedPoints = pointsPerItem !== null && itemsKnown ? Math.round(pointsPerItem * (estItems + Math.ceil(estItems * subRatio))) : null;

    counts['workspaces'] = workspacesSeen.size;
    counts['boards'] = plans.length;
    counts['fields'] = fieldCount;
    counts['fields_not_imported'] = droppedOf(plans).length;
    counts['api_calls_this_preview_used'] = api_calls;
    counts['api_calls_the_import_will_use'] = callsToImport;
    counts['complexity_points_estimated'] = estimatedPoints;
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
          note: `Items are read ${ITEMS_PER_PAGE_ESTIMATE} a page; updates are read ${UPDATES_PER_CALL} items a call (set updates to false to skip them). This is an estimate: the real count is in the report.`,
        },
        complexity: {
          sample: sample ? { board: sample.board, items_read: sample.items, subitems_read: sample.subitems, points_charged: sample.points } : null,
          points_per_item: pointsPerItem === null ? null : Math.round(pointsPerItem),
          estimated_points_for_the_import: estimatedPoints,
          limits: POINTS_PER_MINUTE,
          note: sample_note ?? (sample ? 'Measured by reading a few items of the biggest board and asking monday.com what the query cost. The import waits for monday.com\'s budget to come back (it resets a minute after the first call) and asks again; it never stops for being too fast.' : 'No items were read, so the cost is not estimated.'),
        },
        daily_call_limits: DAILY_CALL_LIMITS,
        item_counts: 'The item numbers are monday.com\'s own counts for each board. The import reads every page to the end and says when what it read differs from them.',
        boards: plans.map((p) => ({ id: p.info.id, name: p.info.name, workspace: p.info.workspaceName, items: p.info.itemsCount, fields: p.fields.length, subitems: p.sub ? p.sub.fields.length : null })),
      },
    };
  }

  async start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }> {
    return this.monday.start(ctx, request.items, { ...this.options(request) });
  }

  async status(ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
    const run = await this.monday.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown' };
    return {
      state: run.state,
      started_at: run.started_at,
      finished_at: run.finished_at ?? null,
      progress: run.state === 'running'
        ? { stage: run.progress.phase, boards_done: run.progress.boards_done.length, boards_total: run.board_ids.length, items_written: Object.values(run.progress.written).reduce((a, b) => a + b, 0), api_calls: run.api_calls }
        : null,
      error: run.state === 'failed' ? (run.error ?? 'The import failed') : null,
    };
  }

  /**
   * The spaces this run's boards landed in, so the screen can link to each (ticket #1558's shape). WHO MAY SEE A SPACE is the sidebar's own
   * door, `SpacesService.list`: a space the caller's sidebar would not show is not named, and one deleted since is left out, not an error.
   */
  private async spacesOf(ctx: ImportContext, run: RunState): Promise<Array<{ id: string; name: string }>> {
    const ids = await this.monday.spaceIdsOf(ctx.workspaceId, run);
    if (ids.length === 0) return [];
    const open = new Map((await this.spaces.list(ctx.membership)).map((s) => [s.id, s.name] as const));
    return ids.filter((id) => open.has(id)).map((id) => ({ id, name: open.get(id)! }));
  }

  async report(ctx: ImportContext, runId: string): Promise<ImportReport> {
    const run = await this.monday.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown', counts: {}, did_not_come_across: [], problems: ['StoryOS has no monday.com import with that id.'] };
    const r = run.report;
    return {
      state: run.state,
      counts: { ...run.counts, api_calls: run.api_calls, rate_limited_waits: run.rate_limited, complexity_points_charged: run.complexity ?? 0 },
      did_not_come_across: [
        ...r.did_not_come_across,
        ...r.static_copies.map((s) => ({ what: s.what, why: `copied once as plain values; ${s.why}` })),
        ...NOT_IMPORTED.map((n) => ({ what: n.what, why: n.why })),
        ...r.attachments.failures.map((f) => ({ what: `File ${f.what}`, why: f.why })),
        ...r.people.unmatched.map((p) => ({ what: `Person ${p.name}${p.email ? ` <${p.email}>` : ''} (${p.count} cell${p.count === 1 ? '' : 's'})`, why: 'not a member of this workspace, or monday.com did not show an email, so the cell was left empty (nobody is invited)' })),
        ...r.cells_not_written.map((c) => ({ what: `${c.count} cell(s) of ${c.field}`, why: c.reason })),
      ],
      problems: [...(run.state === 'failed' && run.error ? [run.error] : []), ...r.problems],
      detail: {
        boards: r.boards,
        attachments: { stored: r.attachments.stored, already_there: r.attachments.skipped_existing, failed: r.attachments.failed },
        comments: r.comments,
        people: { seen: r.people.seen, matched_to_members: r.people.matched, not_members: r.people.unmatched.length },
        api_calls: { used: run.api_calls, rate_limited_waits: run.rate_limited, complexity_points_charged: run.complexity ?? 0 },
        spaces: await this.spacesOf(ctx, run),
      },
    };
  }
}
