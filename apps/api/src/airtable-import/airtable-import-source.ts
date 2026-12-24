import { Injectable, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import type { ImportContext, ImportListItem, ImportMappingLine, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../imports/import-source';
import { ImportSourceRegistry } from '../imports/import-source';
import { airtableImportOptionsSchema, DEFAULT_MAX_API_CALLS } from './airtable-options';
import type { AirtableImportOptions } from './airtable-options';
import { AirtableImportService } from './airtable-import.service';
import { SpacesService } from '../workspaces/spaces.service';
import { sourceSide } from './airtable-plan';
import type { BasePlan } from './airtable-plan';
import type { RunState } from './airtable-run-store';

/**
 * Ticket #548 - Airtable as an `ImportSource` on the shared shell (ticket #1503): the generic routes and the ONE MCP tool (`import_from_tool`)
 * drive it, so it needs no route and no tool of its own. `items` are base ids (from `list`); the shell has already checked the role (admin,
 * as the connection screen does), the preview binding and that nothing credential-shaped came in, and `canInvite` stays false: a
 * collaborator is matched to an existing member by email, and nobody is ever invited.
 *
 * Airtable is connected by a personal access token entered on the StoryOS Airtable connection page. This source only reads that connection.
 */
@Injectable()
export class AirtableImportSource implements ImportSource, OnModuleInit {
  readonly key = 'airtable';
  readonly label = 'Airtable';
  readonly minRole = 'admin' as const;
  readonly connectPath = 'airtable';
  readonly selection = 'items' as const;

  constructor(
    private readonly airtable: AirtableImportService,
    private readonly spaces: SpacesService,
    private readonly registry: ImportSourceRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  isConnected(ctx: ImportContext): Promise<boolean> {
    return this.airtable.isConnected(ctx.workspaceId);
  }

  private options(selection: ImportSelection): AirtableImportOptions {
    const parsed = airtableImportOptionsSchema.safeParse(selection.options);
    if (!parsed.success) throw new UnprocessableEntityException(`Airtable options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`).join('; ')}`);
    return parsed.data;
  }

  async list(ctx: ImportContext): Promise<ImportListItem[]> {
    // Airtable's list of bases carries no sizes, so none are claimed (null, never 0).
    return (await this.airtable.listBases(ctx)).map((b) => ({ id: b.id, name: b.name, kind: 'base', counts: { tables: null, records: null } }));
  }

  async preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult> {
    const options = this.options(selection);
    if (selection.items.length === 0) throw new UnprocessableEntityException('Choose at least one base (items: base ids from the list).');
    const countRows = options.count_rows !== false;
    const { plans, api_calls } = await this.airtable.dryRun(ctx, selection.items, countRows);
    const maxCalls = options.max_api_calls ?? DEFAULT_MAX_API_CALLS;

    const mapping: ImportMappingLine[] = [];
    const wontCome: string[] = [];
    const counts: Record<string, number | null> = {};
    let total: number | null = 0;
    let tables = 0;
    let fieldCount = 0;
    let relationCount = 0;
    let dropped = 0;
    let statics = 0;
    let callsToImport = 0;

    for (const { plan, rows } of plans) {
      const prefix = plans.length > 1 ? `${plan.base.name} / ` : '';
      mapping.push({ from: `Base "${plan.base.name}"`, to: 'a new space (a second run updates it; it never makes another)' });
      for (const tp of plan.tables) {
        tables++;
        const n = rows[tp.table.id] ?? null;
        counts[`${prefix}${tp.table.name}: rows`] = n;
        total = total === null || n === null ? null : total + n;
        callsToImport += n === null ? 1 : Math.max(1, Math.ceil(n / 100));
        mapping.push({ from: `${prefix}Table "${tp.table.name}"`, to: `a database "${tp.table.name}" (${n === null ? 'rows not counted' : `${n} rows`}), with a hidden "Airtable ID" field that makes a second run update instead of duplicate` });
        mapping.push({ from: `${prefix}${tp.table.name}.${tp.primary.name} (${tp.primary.type}, the primary field)`, to: 'the record name' });
        for (const fp of tp.fields) {
          fieldCount++;
          if (fp.how === 'relation') continue; // shown once per relation below
          mapping.push({ from: `${prefix}${tp.table.name}.${fp.airtable.name} (${fp.airtable.type})`, to: fp.mappedTo, ...(fp.how === 'static_copy' ? { note: 'static copy: does not recalculate' } : {}) });
        }
      }
      for (const r of plan.relations) {
        relationCount++;
        const src = sourceSide(r);
        mapping.push({
          from: `${prefix}${r.a.fieldName} \u2194 ${r.b.fieldName} (linked records${r.reverseCreated ? ', no reverse field in Airtable' : ''})`,
          to: `ONE ${r.cardinality === 'one_to_many' ? 'one-to-many' : 'many-to-many'} relation with a field on each side${r.reverseCreated ? ' (the reverse field is made)' : ''}; links read from "${src.fieldId === r.a.fieldId ? r.a.fieldName : r.b.fieldName}"`,
          ...(r.note ? { note: r.note } : {}),
        });
      }
      this.notComing(plan, wontCome);
      dropped += plan.dropped.length;
      statics += plan.staticCopies.length;
    }
    wontCome.push(
      'Views, filters, sorts, grouping, interfaces, automations, extensions, field and cell comments, record history and Airtable\'s own permissions are not imported: only the tables, fields, relations and records.',
      'People in collaborator fields are matched to EXISTING members by email when the import runs. Anyone who is not a member is left empty and listed in the report; nobody is invited.',
      'Files in attachment fields are downloaded and stored in StoryOS during the import (Airtable\'s links expire after about two hours). A file StoryOS does not accept (too large, or a type that is not allowed) is skipped and listed in the report.',
    );
    if (callsToImport + 1 + plans.length > maxCalls) wontCome.push(`The import needs about ${callsToImport + 1 + plans.length} Airtable API calls but its limit is ${maxCalls}: it would stop part-way and carry on the next time it is started. Raise max_api_calls, or start it again to continue.`);

    counts['bases'] = plans.length;
    counts['tables'] = tables;
    counts['fields'] = fieldCount;
    counts['relations'] = relationCount;
    counts['fields_not_imported'] = dropped;
    counts['fields_copied_as_static_values'] = statics;
    counts['api_calls_this_preview_used'] = api_calls;
    counts['api_calls_the_import_will_use'] = callsToImport + 1 + plans.length;
    return {
      total,
      counts,
      mapping,
      will_not_come_across: wontCome,
      detail: {
        api_calls: {
          preview: api_calls,
          import_estimate: callsToImport + 1 + plans.length,
          limit_for_the_run: maxCalls,
          note: 'Airtable counts every API call; its free plan allows 1,000 a month for the whole workspace. A page of up to 100 records is one call. Set count_rows to false to preview the schema without counting rows.',
        },
        bases: plans.map(({ plan, rows }) => ({ id: plan.base.id, name: plan.base.name, tables: plan.tables.map((tp) => ({ id: tp.table.id, name: tp.table.name, rows: rows[tp.table.id] ?? null, fields: tp.fields.length + 1 })) })),
      },
    };
  }

  private notComing(plan: BasePlan, out: string[]): void {
    const where = (t: string, f: string) => `${plan.base.name} / ${t}.${f}`;
    for (const d of plan.dropped) out.push(`${where(d.table, d.field)} (${d.type}): ${d.why}`);
    for (const tp of plan.tables) for (const fp of tp.fields) {
      if (fp.how === 'dropped') continue;
      if (fp.how === 'static_copy') out.push(`${where(tp.table.name, fp.airtable.name)} (${fp.airtable.type}): ${fp.lost ?? 'copied once as plain values; it does not recalculate'}`);
      else if (fp.lost) out.push(`${where(tp.table.name, fp.airtable.name)} (${fp.airtable.type}): ${fp.lost}`);
    }
    out.push(...plan.notes);
  }

  async start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }> {
    return this.airtable.start(ctx, request.items, { ...this.options(request) });
  }

  async status(ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
    const run = await this.airtable.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown' };
    const current = Object.entries(run.progress).find(([, p]) => p.phase !== 'done');
    return {
      state: run.state,
      started_at: run.started_at,
      finished_at: run.finished_at ?? null,
      progress: run.state === 'running' ? { stage: current ? current[1].phase : 'finishing', base: current?.[0] ?? null, records_written: Object.values(run.progress).reduce((n, p) => n + Object.values(p.written).reduce((a, b) => a + b, 0), 0), api_calls: run.api_calls } : null,
      error: run.state === 'failed' ? (run.error ?? 'The import failed') : null,
    };
  }

  /**
   * Ticket #1533 — the spaces this run's bases became, so the screen can link to each. One `{ id, name }` per base that has made its space
   * so far (a partial run lists what exists), in the order the run took the bases.
   *
   * WHO MAY SEE A SPACE is the sidebar's own door, `SpacesService.list` (`visibleSpaceIds` plus another member's personal space, never
   * `assertSpace`): a space the caller's sidebar would not show is not named here. A space deleted since the import is not in that list
   * either, so it is left out, not an error. The name is the space's own, as it reads in the sidebar the link lands on.
   */
  private async spacesOf(ctx: ImportContext, run: RunState): Promise<Array<{ id: string; name: string }>> {
    const ids = await this.airtable.spaceIdsOf(ctx.workspaceId, run);
    if (ids.length === 0) return [];
    const open = new Map((await this.spaces.list(ctx.membership)).map((s) => [s.id, s.name] as const));
    return ids.filter((id) => open.has(id)).map((id) => ({ id, name: open.get(id)! }));
  }

  async report(ctx: ImportContext, runId: string): Promise<ImportReport> {
    const run = await this.airtable.runOf(ctx.workspaceId, runId);
    if (!run) return { state: 'unknown', counts: {}, did_not_come_across: [], problems: ['StoryOS has no Airtable import with that id.'] };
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
        tables: r.tables,
        attachments: { stored: r.attachments.stored, already_there: r.attachments.skipped_existing, failed: r.attachments.failed },
        people: { seen: r.people.seen, matched_to_members: r.people.matched, not_members: r.people.unmatched.length },
        api_calls: { used: run.api_calls, rate_limited_waits: run.rate_limited },
        spaces: await this.spacesOf(ctx, run),
      },
    };
  }
}
