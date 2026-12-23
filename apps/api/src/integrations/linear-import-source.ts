import { Injectable, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { linearImportOptionsSchema } from '@storyos/schemas';
import type { LinearImportOptions } from '@storyos/schemas';
import type { ImportContext, ImportListItem, ImportPreviewResult, ImportReport, ImportRunStatus, ImportSelection, ImportSource, ImportStartRequest } from '../imports/import-source';
import { ImportSourceRegistry } from '../imports/import-source';
import { LinearService } from './linear.service';

interface TeamPreview {
  key: string;
  name: string;
  issues: number;
  issues_by_scope?: { all: { count: number }; open_and_recent: { count: number; more_than: boolean } };
}
interface LinearPreview {
  teams: TeamPreview[];
  teams_not_visible?: string[];
  private_teams?: Array<{ key: string; would_import: boolean }>;
}

const at = (iso: string | null | undefined): number => (iso ? new Date(iso).getTime() : Number.NaN);

/**
 * Ticket #1503 — Linear as the first `ImportSource`: the generic routes and the one MCP tool drive the importer the Linear settings screen
 * already uses (LinearService.dryRun / startSync / getConfig), with the screen's own rules: ADMIN only, the key is read on the server and never
 * leaves it, one run at a time per workspace (a second start is the screen's 409). Nothing of the importer is reimplemented here.
 *
 * Linear imports the teams its settings choose, so `selection` is `all_configured`; the scope (open_and_recent | all) and `include_history`
 * are the options the screen offers, and are validated by the same strict schema.
 */
@Injectable()
export class LinearImportSource implements ImportSource, OnModuleInit {
  readonly key = 'linear';
  readonly label = 'Linear';
  readonly minRole = 'admin' as const;
  readonly connectPath = 'linear';
  readonly selection = 'all_configured' as const;

  constructor(
    private readonly linear: LinearService,
    private readonly registry: ImportSourceRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async isConnected(ctx: ImportContext): Promise<boolean> {
    return (await this.linear.getConfig(ctx.workspaceId)).has_key;
  }

  private options(selection: ImportSelection): LinearImportOptions {
    const parsed = linearImportOptionsSchema.safeParse(selection.options);
    if (!parsed.success) throw new UnprocessableEntityException(`Linear options: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`).join('; ')}`);
    return parsed.data;
  }

  private async teams(ctx: ImportContext): Promise<LinearPreview> {
    return (await this.linear.dryRun(ctx.membership, { detail: 'counts' })) as unknown as LinearPreview;
  }

  async list(ctx: ImportContext): Promise<ImportListItem[]> {
    return (await this.teams(ctx)).teams.map((t) => ({ id: t.key, name: t.name, kind: 'team', counts: { issues: t.issues } }));
  }

  async preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult> {
    const options = this.options(selection);
    const p = await this.teams(ctx);
    const scope = options.scope ?? 'open_and_recent';
    const total = p.teams.reduce((sum, t) => sum + t.issues, 0);
    const inScope = p.teams.reduce((sum, t) => sum + (scope === 'all' ? t.issues : (t.issues_by_scope?.open_and_recent.count ?? 0)), 0);
    const capped = scope !== 'all' && p.teams.some((t) => t.issues_by_scope?.open_and_recent.more_than);
    const notComing: string[] = [];
    if (scope !== 'all' && total > inScope) notComing.push(`Issues outside the chosen scope (open issues and those closed recently): about ${total - inScope}. Choose scope "all" to bring everything.`);
    for (const t of p.private_teams ?? []) if (!t.would_import) notComing.push(`Private team ${t.key}: not imported unless its import is allowed in the Linear settings.`);
    if ((p.teams_not_visible ?? []).length) notComing.push(`Teams the connected key cannot see: ${(p.teams_not_visible ?? []).join(', ')}.`);
    notComing.push('Up to 300 images and files hosted by Linear are copied during the import; any beyond that stay Linear links until they are copied from the Linear settings.');
    return {
      total,
      counts: { teams: p.teams.length, issues_in_linear: total, issues_in_scope: capped ? null : inScope },
      mapping: [
        { from: 'Linear team', to: 'a space with Issues, Sprints and Projects databases' },
        { from: 'Workflow state', to: 'the Status field (its options and order)' },
        { from: 'Labels', to: 'a Labels database linked many-to-many to Issues' },
        { from: 'Issue', to: 'a record, kept by its Linear ID so a re-run updates instead of duplicating' },
      ],
      will_not_come_across: notComing,
      detail: { teams: p.teams.map((t) => ({ key: t.key, name: t.name, issues: t.issues })), not_read: 'Comments, sprints, projects, relations and attachments are counted only by the full preview on the Linear screen; they are imported.' },
    };
  }

  async recheck(ctx: ImportContext): Promise<{ total: number | null }> {
    return { total: (await this.teams(ctx)).teams.reduce((sum, t) => sum + t.issues, 0) };
  }

  async start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }> {
    const started = await this.linear.startSync(ctx.membership, ctx.userId, { options: this.options(request) });
    return { run_id: started.started_at, started_at: started.started_at };
  }

  /** The run is the one that started at `runId`. Linear keeps ONE record of the latest run, so an older id reads as `unknown` rather than borrowing a newer run's result. */
  private async read(ctx: ImportContext, runId: string) {
    const { sync } = await this.linear.getConfig(ctx.workspaceId);
    const since = at(runId);
    if (Number.isNaN(since)) return { sync, state: 'unknown' as const, since };
    if (sync.running && sync.running_since === runId) return { sync, state: 'running' as const, since };
    if (sync.running && at(sync.running_since) > since) return { sync, state: 'unknown' as const, since };
    if (at(sync.last_error_at) >= since && sync.last_error) return { sync, state: 'failed' as const, since };
    // Linear keeps ONE record of the latest finished run. This id is that run only if the run could have begun when this one did
    // (it finished no earlier, and began no more than a few seconds after); an older id is not given a newer run's result.
    const finished = at(sync.last_success_at);
    if (finished >= since && since >= finished - (sync.last_run?.duration_ms ?? 0) - 5_000) return { sync, state: 'done' as const, since };
    return { sync, state: sync.running ? ('running' as const) : ('unknown' as const), since };
  }

  async status(ctx: ImportContext, runId: string): Promise<ImportRunStatus> {
    const { sync, state } = await this.read(ctx, runId);
    return {
      state,
      started_at: runId,
      finished_at: state === 'done' ? sync.last_success_at : state === 'failed' ? sync.last_error_at : null,
      progress: state === 'running' ? { ...(sync.progress ?? {}), ...(sync.waiting ? { waiting: sync.waiting } : {}) } : null,
      error: state === 'failed' ? sync.last_error : null,
    };
  }

  async report(ctx: ImportContext, runId: string): Promise<ImportReport> {
    const { sync, state } = await this.read(ctx, runId);
    if (state === 'unknown') return { state, counts: {}, did_not_come_across: [], problems: ['StoryOS keeps the report of the latest Linear run only, and this run is not it (or has not finished).'] };
    const run = sync.last_run;
    const counts: Record<string, number> = {};
    if (state === 'done' && run) {
      for (const k of ['issues', 'comments', 'sprints', 'projects', 'comments_created', 'drift_flagged', 'left_scope'] as const) {
        const v = run[k];
        if (typeof v === 'number') counts[k] = v;
      }
    }
    return {
      state,
      counts,
      did_not_come_across: [
        ...(run?.skipped_issues ?? []).map((s) => ({ what: s.identifier, why: s.reason })),
        ...(sync.images && sync.images.failures?.length ? [{ what: `${sync.images.failures.length} image(s) or file(s) still on Linear`, why: 'they stay Linear links until copied from the Linear settings' }] : []),
      ],
      problems: state === 'failed' && sync.last_error ? [sync.last_error] : [],
    };
  }
}
