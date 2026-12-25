import { Injectable, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import type { ImportContext, ImportListItem, ImportMappingLine, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../imports/import-source';
import { reportTitle } from '../imports/report-label';
import { ImportSourceRegistry } from '../imports/import-source';
import { SpacesService } from '../workspaces/spaces.service';
import { NOTION_PAGE_SIZE } from './notion-client';
import { notionImportOptionsSchema, DEFAULT_MAX_API_CALLS, DEFAULT_MAX_PAGES } from './notion-options';
import type { NotionImportOptions } from './notion-options';
import { NotionImportService } from './notion-import.service';
import type { RunState } from './notion-run-store';

/**
 * Ticket #258 - Notion as an `ImportSource` on the shared shell (ticket #1503): the generic routes and the ONE MCP tool (`import_from_tool`)
 * drive it, so it needs no route and no tool of its own. `items` are `database:<id>` and `page:<id>` (from `list`); the shell has already checked the
 * role (admin, as the connection screen does), the preview binding and that nothing credential-shaped came in, and `canInvite` stays false: a
 * person is matched to an existing member by email, and nobody is ever invited.
 *
 * Notion is connected by an internal integration token entered on the StoryOS Notion connection page. This source only reads that connection.
 */
@Injectable()
export class NotionImportSource implements ImportSource, OnModuleInit {
  readonly key = 'notion';
  readonly label = 'Notion';
  readonly minRole = 'admin' as const;
  readonly connectPath = 'notion';
  readonly selection = 'items' as const;

  constructor(
    private readonly notion: NotionImportService,
    private readonly spaces: SpacesService,
    private readonly registry: ImportSourceRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  isConnected(ctx: ImportContext): Promise<boolean> {
    return this.notion.isConnected(ctx.workspaceId);
  }

  private options(selection: ImportSelection): NotionImportOptions {
    const parsed = notionImportOptionsSchema.safeParse(selection.options);
    if (!parsed.success) throw new UnprocessableEntityException(`Notion options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`).join('; ')}`);
    return parsed.data;
  }

  async list(ctx: ImportContext): Promise<ImportListItem[]> {
    // Notion's search carries no sizes, so none are claimed (null, never 0).
    return (await this.notion.list(ctx)).map((i) => ({ id: i.id, name: i.name, kind: i.kind, counts: (i.kind === 'database' ? { rows: null } : { pages: null }) as Record<string, number | null> }));
  }

  async preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult> {
    const options = this.options(selection);
    const countRows = options.count_rows !== false;
    const bodies = options.page_bodies !== false;
    const maxPages = options.max_pages ?? DEFAULT_MAX_PAGES;
    const maxCalls = options.max_api_calls ?? DEFAULT_MAX_API_CALLS;
    const dry = await this.notion.dryRun(ctx, selection.items, countRows, maxPages);

    const mapping: ImportMappingLine[] = [{ from: 'Notion', to: 'one space "Notion" (a second run updates it; it never makes another)' }];
    const wontCome: string[] = [];
    const counts: Record<string, number | null> = {};
    let total: number | null = 0;
    let rowCount = 0;
    let fieldCount = 0;
    let dropped = 0;
    let statics = 0;
    let rowsKnown = true;
    // One call per 100 rows to read them, one to read the schema; with bodies, at LEAST one call per row (an empty body still costs the call).
    let callsToImport = 0;

    for (const plan of dry.plans) {
      const n = dry.rowCounts.get(plan.database.id) ?? null;
      counts[`${plan.database.title}: rows`] = n;
      total = total === null || n === null ? null : total + n;
      if (n === null) rowsKnown = false; else rowCount += n;
      callsToImport += 2 + (n === null ? 1 : Math.ceil(n / NOTION_PAGE_SIZE)) + (bodies && n ? n : 0);
      mapping.push({ from: `Database "${plan.database.title}"`, to: `a database "${plan.database.title}" (${n === null ? 'rows not counted' : `${n} rows`}), with a hidden "Notion ID" field that makes a second run update instead of duplicate` });
      mapping.push({ from: `${plan.database.title}.${plan.title.name} (title)`, to: 'the record name' });
      if (bodies) mapping.push({ from: `${plan.database.title}: each row's page body`, to: 'the record\'s document (text, headings, lists, images and files; see the block mapping)' });
      for (const p of plan.props) {
        fieldCount++;
        if (p.how === 'relation') continue; // shown once per relation below
        mapping.push({ from: `${plan.database.title}.${p.notion.name} (${p.notion.type})`, to: p.mappedTo, ...(p.how === 'static_copy' ? { note: 'static copy: does not recalculate' } : {}) });
        if (p.how === 'dropped') { dropped++; wontCome.push(`${plan.database.title}.${p.notion.name} (${p.notion.type}): ${p.lost}`); }
        else if (p.how === 'static_copy') { statics++; wontCome.push(`${plan.database.title}.${p.notion.name} (${p.notion.type}): ${p.lost ?? 'copied once as plain values; it does not recalculate'}`); }
        else if (p.lost) wontCome.push(`${plan.database.title}.${p.notion.name} (${p.notion.type}): ${p.lost}`);
      }
    }
    for (const r of dry.relations) {
      mapping.push({
        from: `${r.a.name} \u2194 ${r.b.name} (relation${r.reverseCreated ? ', one-sided in Notion' : ''})`,
        to: `ONE many-to-many relation with a field on each side${r.reverseCreated ? ' (the reverse field is made)' : ''}`,
      });
    }

    let pages = 0;
    let blocks = { mapped: 0, changed: 0, dropped: 0 };
    const blockLines: Array<{ page: string; type: string; where: string; block_id: string; why: string }> = [];
    for (const t of dry.trees) {
      pages += t.pages;
      blocks = { mapped: blocks.mapped + t.tally.mapped, changed: blocks.changed + t.tally.changed, dropped: blocks.dropped + t.tally.dropped };
      mapping.push({ from: `Page tree "${t.root.title}"`, to: countRows ? `${t.pages} document(s) in the space "Notion", with ${t.folders} sidebar folder(s) for the pages that have sub-pages` : 'documents in the space "Notion", one per page, with a folder for each page that has sub-pages' });
      callsToImport += countRows ? t.api_callsEstimate : 1;
      for (const d of t.dropped) { blockLines.push(d); wontCome.push(`Page "${d.page}", ${d.where} (${d.type}, block ${d.block_id}): ${d.why}`); }
      for (const c of t.changed) wontCome.push(`Page "${c.page}": ${c.count} \u00d7 ${c.type} (first at ${c.where_first}): ${c.how}`);
      if (t.left_out > 0) wontCome.push(`Page tree "${t.root.title}": ${t.left_out} more page(s) than max_pages (${maxPages}); they are left out. Raise max_pages and run again.`);
      if (t.kept_as_links > 0) wontCome.push(`Page tree "${t.root.title}": ${t.kept_as_links} file(s) linked from other sites are kept as links, not copied.`);
    }

    wontCome.push(
      'Comments and discussions, page history and versions, page icons and covers, locks, permissions and sharing, database views (filters, sorts, grouping, boards, calendars), templates, synced databases and Notion\'s own automations are not imported: only the databases, properties, relations, rows and page bodies.',
      'People are matched to EXISTING members by email when the import runs (this needs the integration capability "Read user information including email addresses"). Anyone who is not a member is left empty and listed in the report; nobody is invited.',
      'Images and files uploaded to Notion are downloaded and stored in StoryOS during the import (Notion\'s links expire after about an hour). A file StoryOS does not accept (too large, or a type that is not allowed) is left out of the page and listed in the report.',
      'A page inside a database row (a sub-page of a row) is not imported: only the row\'s own text is. Pages are only imported when they, or a page above them, are shared with the integration.',
    );
    const estimate = callsToImport;
    if (estimate > maxCalls) wontCome.push(`The import needs about ${estimate} Notion API calls but its limit is ${maxCalls}: it would stop part-way and carry on the next time it is started. Raise max_api_calls, or start it again to continue.`);

    counts['databases'] = dry.plans.length;
    counts['page_trees'] = dry.trees.length;
    counts['pages'] = countRows ? pages : null;
    counts['properties'] = fieldCount;
    counts['relations'] = dry.relations.length;
    counts['properties_not_imported'] = dropped;
    counts['properties_copied_as_static_values'] = statics;
    counts['blocks_that_will_come_across'] = countRows ? blocks.mapped : null;
    counts['blocks_whose_form_changes'] = countRows ? blocks.changed : null;
    counts['blocks_that_will_not_come_across'] = countRows ? blocks.dropped : null;
    counts['api_calls_this_preview_used'] = dry.api_calls;
    counts['api_calls_the_import_will_use_at_least'] = estimate;
    const seconds = Math.ceil(estimate / 3);
    return {
      total: total === null ? null : total + pages,
      counts,
      mapping,
      will_not_come_across: wontCome,
      detail: {
        api_calls: {
          preview: dry.api_calls,
          import_estimate_at_least: estimate,
          limit_for_the_run: maxCalls,
          minutes_at_notions_average_rate: Math.max(1, Math.ceil(seconds / 60)),
          note: 'Notion allows an average of three requests a second. A page of up to 100 rows or blocks is one call; a page body costs at least one call (more for a long page or one with nested blocks). The estimate is a minimum: it cannot know how deeply the bodies of the rows are nested. Set count_rows to false to preview the schema alone.',
        },
        databases: dry.plans.map((p) => ({ id: p.database.id, name: p.database.title, rows: dry.rowCounts.get(p.database.id) ?? null, properties: p.props.length + 1 })),
        pages: dry.trees.map((t) => ({ id: t.root.id, name: t.root.title, pages: countRows ? t.pages : null, folders: countRows ? t.folders : null, left_out: t.left_out })),
        blocks: countRows ? { ...blocks, dropped_where: blockLines } : null,
        rows_counted: rowsKnown,
        row_total: rowCount,
      },
    };
  }

  async start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }> {
    return this.notion.start(ctx, request.items, { ...this.options(request) });
  }

  async status(ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
    const run = await this.notion.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown' };
    return {
      state: run.state,
      started_at: run.started_at,
      finished_at: run.finished_at ?? null,
      progress: run.state === 'running' ? { stage: run.phase, rows_written: (run.counts['created'] ?? 0) + (run.counts['updated'] ?? 0), databases_done: run.databases_done.length, pages_done: run.pages_done.length, api_calls: run.api_calls } : null,
      error: run.state === 'failed' ? (run.error ?? 'The import failed') : null,
    };
  }

  /** The spaces this run made, so the screen can link to each (ticket #1533): only what the caller's sidebar would show; a deleted space is left out. */
  private async spacesOf(ctx: ImportContext, run: RunState): Promise<Array<{ id: string; name: string }>> {
    const ids = await this.notion.spaceIdsOf(ctx.workspaceId, run);
    if (ids.length === 0) return [];
    const open = new Map((await this.spaces.list(ctx.membership)).map((s) => [s.id, s.name] as const));
    return ids.filter((id) => open.has(id)).map((id) => ({ id, name: open.get(id)! }));
  }

  async report(ctx: ImportContext, runId: string): Promise<ImportReport> {
    const run = await this.notion.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown', counts: {}, did_not_come_across: [], problems: ['StoryOS has no Notion import with that id.'] };
    const r = run.report;
    return {
      state: run.state,
      counts: { ...run.counts, api_calls: run.api_calls, rate_limited_waits: run.rate_limited },
      did_not_come_across: [
        ...r.did_not_come_across,
        ...r.static_copies.map((s) => ({ what: s.what, why: `copied once as plain values; ${s.why}` })),
        ...r.dropped_blocks.map((d) => ({ what: `Block ${d.type} on page "${reportTitle(d.page)}", ${d.where} (block ${d.block_id})${d.url ? `, ${d.url}` : ''}`, why: d.why })),
        ...r.changed_blocks.map((c) => ({ what: `${c.count} \u00d7 ${c.type} on page "${reportTitle(c.page)}" (first at ${c.where_first})`, why: `kept in another form: ${c.how}` })),
        ...r.files.failures.map((f) => ({ what: `File ${f.what}`, why: f.why })),
        ...r.people.unmatched.map((p) => ({ what: `Person ${p.name}${p.email ? ` <${p.email}>` : ''} (${p.count} cell${p.count === 1 ? '' : 's'})`, why: 'not a member of this workspace, so the cell was left empty (nobody is invited)' })),
        ...r.cells_not_written.map((c) => ({ what: `${c.count} cell(s) of ${c.field}`, why: c.reason })),
      ],
      problems: [
        ...(run.state === 'failed' && run.error ? [run.error] : []),
        ...r.kept_your_edit.map((k) => `Kept your edit: the body of "${reportTitle(k.page)}" (${k.where}) was changed in StoryOS since the last import, so this run left it as it is.`),
        ...r.problems,
      ],
      detail: {
        databases: r.databases,
        blocks: { mapped: run.counts['blocks_mapped'] ?? 0, changed: run.counts['blocks_changed'] ?? 0, dropped: run.counts['blocks_dropped'] ?? 0, per_page: r.pages, dropped_where: r.dropped_blocks },
        kept_your_edit: r.kept_your_edit,
        files: { stored: r.files.stored, already_there: r.files.already_there, failed: r.files.failed, kept_as_links: r.files.kept_as_links },
        people: { seen: r.people.seen, matched_to_members: r.people.matched, not_members: r.people.unmatched.length },
        api_calls: { used: run.api_calls, rate_limited_waits: run.rate_limited },
        spaces: await this.spacesOf(ctx, run),
      },
    };
  }
}
