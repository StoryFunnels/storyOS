import { Injectable, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import type { ImportContext, ImportListItem, ImportMappingLine, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../imports/import-source';
import { reportTitle } from '../imports/report-label';
import { ImportSourceRegistry } from '../imports/import-source';
import { SpacesService } from '../workspaces/spaces.service';
import { NOT_IMPORTED } from './trello-mapping';
import { DEFAULT_MAX_API_CALLS, trelloImportOptionsSchema } from './trello-options';
import type { TrelloImportOptions } from './trello-options';
import { TrelloImportService } from './trello-import.service';
import { droppedOf } from './trello-plan';
import { CARD_INDEX_PAGE_SIZE, COMMENT_PAGE_SIZE } from './trello-client';
import type { RunState } from './trello-run-store';

/**
 * Ticket #1490 - Trello as an `ImportSource` on the shared shell (ticket #1503): the generic routes and the ONE MCP tool (`import_from_tool`)
 * drive it, so it needs no route and no tool of its own. `items` are `workspace:<id>` and `board:<id>` (from `list`); the shell has already
 * checked the role (admin, as the connection screen does), the preview binding and that nothing credential-shaped came in, and `canInvite`
 * stays false: a person is matched to an existing member by email, and nobody is ever invited.
 *
 * Trello is connected with the person's own API key and token, entered on the StoryOS Trello connection page. This source only reads that
 * connection, and the run deletes it when it ends.
 */
@Injectable()
export class TrelloImportSource implements ImportSource, OnModuleInit {
  readonly key = 'trello';
  readonly label = 'Trello';
  readonly minRole = 'admin' as const;
  readonly connectPath = 'trello';
  readonly selection = 'items' as const;

  constructor(
    private readonly trello: TrelloImportService,
    private readonly registry: ImportSourceRegistry,
    private readonly spaces: SpacesService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  isConnected(ctx: ImportContext): Promise<boolean> {
    return this.trello.isConnected(ctx.workspaceId);
  }

  private options(selection: ImportSelection): TrelloImportOptions {
    const parsed = trelloImportOptionsSchema.safeParse(selection.options);
    if (!parsed.success) throw new UnprocessableEntityException(`Trello options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`).join('; ')}`);
    return parsed.data;
  }

  list(ctx: ImportContext): Promise<ImportListItem[]> {
    return this.trello.listItems(ctx);
  }

  async recheck(ctx: ImportContext, selection: ImportSelection): Promise<{ total: number | null }> {
    return { total: await this.trello.currentTotal(ctx, selection.items, this.options(selection).archived === true) };
  }

  async preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult> {
    const options = this.options(selection);
    if (selection.items.length === 0) throw new UnprocessableEntityException('Choose at least one board or workspace (items: ids from the list, like board:5f3a...).');
    const includeArchived = options.archived === true;
    const withComments = options.comments !== false;
    const withFiles = options.files !== false;
    const { plans, api_calls } = await this.trello.dryRun(ctx, selection.items, includeArchived);
    const maxCalls = options.max_api_calls ?? DEFAULT_MAX_API_CALLS;

    const mapping: ImportMappingLine[] = [];
    const wontCome: string[] = [];
    const counts: Record<string, number | null> = {};
    let total = 0;
    let fieldCount = 0;
    let callsToImport = api_calls; // the import repeats the reads the preview made (board, lists, labels, members, custom fields, the card index)
    const spacesSeen = new Set<string>();

    for (const plan of plans) {
      const i = plan.info;
      if (!spacesSeen.has(plan.spaceKey)) {
        spacesSeen.add(plan.spaceKey);
        mapping.push({ from: plan.spaceKey === 'personal' ? 'Boards that belong to no Trello Workspace' : `Trello Workspace "${plan.spaceName}"`, to: `a StoryOS space "${plan.spaceName}"` });
      }
      total += i.cardCount;
      counts[`${i.board.name}: cards`] = i.cardCount;
      callsToImport += Math.max(1, Math.ceil(i.cardCount / 200)) + (withComments ? Math.max(1, Math.ceil(i.commentsBadge / COMMENT_PAGE_SIZE)) : 0) + (withFiles ? i.attachmentsBadge : 0);
      mapping.push({ from: `Board "${i.board.name}"`, to: `a database "${i.board.name}" (${i.cardCount} cards), with a hidden "Trello ID" field that makes a second run update instead of duplicate` });
      mapping.push({ from: `${i.board.name}: lists`, to: `the options of the "Status" workflow field (${plan.maps.listLabels.size} list${plan.maps.listLabels.size === 1 ? '' : 's'}, in Trello's order; each counts as "in progress" because Trello gives a list no meaning)` });
      mapping.push({ from: `${i.board.name}: card name and description`, to: 'the record name and the record\'s description' });
      mapping.push({ from: `${i.board.name}: checklists`, to: 'task lists in the record\'s description, one heading per checklist, each item ticked or not as in Trello' });
      for (const fp of plan.fields) {
        fieldCount++;
        mapping.push({ from: `${i.board.name}.${fp.label} (${fp.source})`, to: fp.mappedTo });
        if (fp.how === 'dropped' || fp.lost) wontCome.push(`${i.board.name} / ${fp.label} (${fp.source}): ${fp.lost}`);
      }
      if (!includeArchived) {
        if (i.archivedCards > 0) wontCome.push(`${i.board.name}: ${i.archivedCards} archived card(s) are not imported (the "archived" option is off).`);
        if (i.cardsInArchivedLists > 0) wontCome.push(`${i.board.name}: ${i.cardsInArchivedLists} card(s) in archived lists are not imported (the "archived" option is off).`);
      }
    }
    mapping.push(
      { from: 'Comments', to: withComments ? 'comments on the record, with their original author name and date' : 'not imported (this import was set to skip comments)' },
      { from: 'Files', to: withFiles ? 'files uploaded to Trello are downloaded and stored in StoryOS (never linked); a link attachment stays a link and is listed in the report' : 'not imported (this import was set to skip files)' },
    );
    wontCome.push(...NOT_IMPORTED.map((n) => `${n.what}: ${n.why}`));
    if (!withComments) wontCome.push('Card comments: this import is set to skip them.');
    if (!withFiles) wontCome.push('Card files: this import is set to skip them.');
    wontCome.push(
      'People on cards are matched to EXISTING members by email when the import runs. Trello shows an email only when the token has the account scope and the person allows it, so most people will not match: they are left empty and listed in the report; nobody is invited.',
      'A file StoryOS does not accept (too large, or a type that is not allowed) is skipped and listed in the report.',
      'A description is written only into a record that has none yet, or whose description is still what the last import wrote: running the import again never overwrites what was edited in StoryOS (the report lists those as "kept your edit").',
      'When the import ends, successfully or not, the Trello connection holding your key and token is deleted. To carry on a run that stopped, connect Trello again and start it again; nothing is imported twice.',
    );
    if (callsToImport > maxCalls) wontCome.push(`The import needs about ${callsToImport} Trello API calls but its limit is ${maxCalls}: it would stop part-way. Raise max_api_calls, or connect Trello again and start it again to continue.`);
    wontCome.push(`Trello allows 100 calls per 10 seconds per token (300 per key); the import is paced under that, so a run of about ${callsToImport} calls takes about ${Math.max(1, Math.ceil((callsToImport * 0.15) / 60))} minute(s).`);

    counts['workspaces'] = spacesSeen.size;
    counts['boards'] = plans.length;
    counts['lists'] = plans.reduce((n, p) => n + p.maps.listLabels.size, 0);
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
          note: `An estimate: ${CARD_INDEX_PAGE_SIZE === 1000 ? 'one call per 200 cards' : 'cards per page'}, one per 1,000 comments, and one per file Trello says is attached (links are counted too, so it is an upper bound).`,
        },
        card_counts: 'The card numbers are Trello\'s own list of the board\'s cards. The import reads every page to the end and says when what it read differs from them.',
        boards: plans.map((p) => ({ id: p.info.board.id, name: p.info.board.name, workspace: p.spaceName, cards: p.info.cardCount, archived_cards: p.info.archivedCards, lists: p.maps.listLabels.size, labels: p.info.labels.length, custom_fields: p.info.customFields.length, fields: p.fields.length })),
      },
    };
  }

  async start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }> {
    return this.trello.start(ctx, request.items, { ...this.options(request) });
  }

  async status(ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
    const run = await this.trello.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown' };
    return {
      state: run.state,
      started_at: run.started_at,
      finished_at: run.finished_at ?? null,
      progress: run.state === 'running'
        ? { stage: run.progress.phase, boards_done: run.progress.boards_done.length, boards_total: run.board_ids.length, cards_written: Object.values(run.progress.written).reduce((a, b) => a + b, 0), api_calls: run.api_calls }
        : null,
      error: run.state === 'failed' ? (run.error ?? 'The import failed') : null,
    };
  }

  /**
   * The spaces this run's boards landed in, so the screen can link to each (ticket #1558's shape). WHO MAY SEE A SPACE is the sidebar's own
   * door, `SpacesService.list`: a space the caller's sidebar would not show is not named, and one deleted since is left out, not an error.
   */
  private async spacesOf(ctx: ImportContext, run: RunState): Promise<Array<{ id: string; name: string }>> {
    const ids = await this.trello.spaceIdsOf(ctx.workspaceId, run);
    if (ids.length === 0) return [];
    const open = new Map((await this.spaces.list(ctx.membership)).map((s) => [s.id, s.name] as const));
    return ids.filter((id) => open.has(id)).map((id) => ({ id, name: open.get(id)! }));
  }

  async report(ctx: ImportContext, runId: string): Promise<ImportReport> {
    const run = await this.trello.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown', counts: {}, did_not_come_across: [], problems: ['StoryOS has no Trello import with that id.'] };
    const r = run.report;
    return {
      state: run.state,
      counts: { ...run.counts, api_calls: run.api_calls, rate_limited_waits: run.rate_limited },
      did_not_come_across: [
        ...r.did_not_come_across,
        ...r.attachments.failures.map((f) => ({ what: `File ${f.what}`, why: f.why })),
        ...r.people.unmatched.map((p) => ({ what: `Person ${p.name}${p.email ? ` <${p.email}>` : ''} (${p.count} card${p.count === 1 ? '' : 's'} or comment${p.count === 1 ? '' : 's'})`, why: 'not a member of this workspace, or Trello did not show an email, so the person was left empty (nobody is invited)' })),
        ...r.cells_not_written.map((c) => ({ what: `${c.count} cell(s) of ${c.field}`, why: c.reason })),
        ...r.kept_your_edit.map((k) => ({ what: `Description of "${reportTitle(k.card)}" (${k.where})`, why: 'kept your edit: it was changed in StoryOS since the last import, so this run left it as it is' })),
      ],
      problems: [...(run.state === 'failed' && run.error ? [run.error] : []), ...r.problems],
      detail: {
        boards: r.boards,
        lists: r.totals.lists,
        labels: r.totals.labels,
        checklists: { count: r.totals.checklists, items: r.totals.checklist_items },
        custom_fields: r.totals.custom_fields,
        comments: r.comments,
        attachments: { stored: r.attachments.stored, already_there: r.attachments.skipped_existing, failed: r.attachments.failed, kept_as_links: r.attachments.links_kept },
        people: { seen: r.people.seen, matched_to_members: r.people.matched, not_members: r.people.unmatched.length },
        kept_your_edit: r.kept_your_edit,
        api_calls: { used: run.api_calls, rate_limited_waits: run.rate_limited },
        connection_deleted: run.credential_deleted === true, // not named "credential": the shell scrubs credential-shaped keys from every answer
        spaces: await this.spacesOf(ctx, run),
      },
    };
  }
}
