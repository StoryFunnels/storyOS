import { Injectable } from '@nestjs/common';
import type { Membership } from '../workspaces/workspace-access.guard';

/**
 * Ticket #1503 — the ONE contract a "move from another tool" source plugs into, so that the screen's routes and the single MCP tool
 * (`import_from_tool`) work for every source and a new source needs no new route and no new tool.
 *
 * It sits next to the migration framework (ADR-0013), not instead of it: the framework's `SourceAdapter` reads one source's schema and
 * records INTO the framework's map → dry-run → chunked-apply pipeline; an `ImportSource` is the thin outer shell that makes that pipeline
 * drivable from a person's AI — which sources exist, whether each is connected, what can be imported, a preview, a start from a preview,
 * progress and the report. A source that already has its own importer (Linear) wraps it; a new one (Airtable, Trello) wraps its
 * `SourceAdapter` + `ChunkedApplyService` the same way.
 *
 * THE RULES THE SHELL ENFORCES FOR EVERY SOURCE (imports.service.ts), so an adapter cannot forget one:
 *  - the caller needs the source's `minRole` (the role the screen needs), checked before the adapter is touched;
 *  - nothing is started without a valid, unexpired preview made by the same person in the same workspace for the same source and selection;
 *  - no credential goes in or out: the person connects the tool on the StoryOS screen, an adapter reads its stored credential itself and
 *    never returns it, and whatever an adapter returns is scrubbed of credential-shaped fields before it leaves;
 *  - nobody is invited unless the caller named that person AND the source says it can.
 */

/** What an adapter is told about who is asking. `membership.role` is the real role (a bound token already arrives as a guest). */
export interface ImportContext {
  membership: Membership;
  workspaceId: string;
  userId: string;
}

/** One thing that can be imported: a board, a base, a list, a team. `id` is what `items` takes. */
export interface ImportListItem {
  id: string;
  name: string;
  /** What it is in the source's own words: `board`, `base`, `list`, `team`, … */
  kind: string;
  /** How much is in it, by what: `{ cards: 120 }`. A number the source did not give is `null`, never 0. */
  counts?: Record<string, number | null>;
}

export interface ImportSelection {
  /** Ids from `list`. Empty for a source whose `selection` is `all_configured`. */
  items: string[];
  /** Source-specific, small, plain values. Credential-shaped keys never get here (the shell refuses them). */
  options: Record<string, string | number | boolean>;
}

export interface ImportMappingLine {
  from: string;
  to: string;
  note?: string;
}

export interface ImportPreviewResult {
  /** How many records the import would bring. `null` when the source cannot say (the report then says so too). */
  total: number | null;
  /** Per kind of thing: `{ cards: 120, lists: 4 }`. */
  counts: Record<string, number | null>;
  /** How source fields/types become StoryOS fields. */
  mapping: ImportMappingLine[];
  /** What will NOT come across, in words a person can act on. Never left out to make a preview look cleaner. */
  will_not_come_across: string[];
  /** People named in the source who are not members yet. Only a person named here can be invited, and only if the caller asks by name. */
  people?: string[];
  /** Anything else the screen's preview shows, passed through as it is. */
  detail?: unknown;
}

export interface ImportStartRequest extends ImportSelection {
  /** Names the caller asked to invite, each one from the preview's `people`. Empty unless the caller said so. */
  invitePeople: string[];
  /** The total the preview said (null when it said none). */
  previewTotal: number | null;
}

export type ImportRunState = 'running' | 'done' | 'failed' | 'unknown';

export interface ImportRunStatus {
  state: ImportRunState;
  started_at?: string | null;
  finished_at?: string | null;
  /** `{ stage: 'cards', done: 40, of: 120 }`-style progress, as the source reports it. */
  progress?: Record<string, unknown> | null;
  error?: string | null;
}

export interface ImportReport {
  state: ImportRunState;
  /** What was written, by kind: `{ created: 120, updated: 0 }`. A kind the run did not measure is absent, never 0. */
  counts: Record<string, number>;
  /** What did not come across, and why. */
  did_not_come_across: Array<{ what: string; why: string }>;
  problems: string[];
  /** Where a person can read the full report on the screen. Present when it differs from the connect page. */
  detail?: unknown;
}

export interface ImportSource {
  /** `linear`, `airtable`, `trello`: lowercase, stable, used in routes and in preview ids. */
  readonly key: string;
  readonly label: string;
  /** The role the SCREEN needs for this source. The shell refuses a lower one with the same message the screen gives. */
  readonly minRole: 'member' | 'admin';
  /** The page where a person connects this tool, relative to `/w/<workspace>/settings/integrations/`. This is the only thing a not-connected answer carries. */
  readonly connectPath: string;
  /**
   * `items`: the caller picks what to import from `list`. `all_configured`: the source imports what its settings say (Linear: the chosen
   * teams); `items` must then be empty, because pretending a pick would be honoured is how a person imports the wrong thing.
   */
  readonly selection: 'items' | 'all_configured';
  /** True only for a source that can invite people it names. Default false: nobody is invited. */
  readonly canInvite?: boolean;

  /** Is the person's tool connected? Reads whether a stored credential exists; never returns it. */
  isConnected(ctx: ImportContext): Promise<boolean>;
  list(ctx: ImportContext): Promise<ImportListItem[]>;
  /** Reads, writes nothing. */
  preview(ctx: ImportContext, selection: ImportSelection): Promise<ImportPreviewResult>;
  /**
   * What the source holds RIGHT NOW for that selection, so `start` can refuse when it has grown past what the person saw. Optional: a
   * source that cannot cheaply recount is protected only by the preview binding, and says so in its own docs.
   */
  recheck?(ctx: ImportContext, selection: ImportSelection): Promise<{ total: number | null }>;
  /** Begins the run and returns at once. A refusal (a run already going) is a thrown HttpException. */
  start(ctx: ImportContext, request: ImportStartRequest): Promise<{ run_id: string; started_at: string }>;
  status(ctx: ImportContext, runId: string): Promise<ImportRunStatus>;
  report(ctx: ImportContext, runId: string): Promise<ImportReport>;
}

/** The sources a workspace's people can move from. A source registers itself once, at boot (or, in a test, on a running app). */
@Injectable()
export class ImportSourceRegistry {
  private readonly sources = new Map<string, ImportSource>();

  register(source: ImportSource): void {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(source.key)) throw new Error(`An import source key is lowercase letters, digits and underscores, got "${source.key}"`);
    if (this.sources.has(source.key)) throw new Error(`Import source "${source.key}" is already registered`);
    this.sources.set(source.key, source);
  }

  unregister(key: string): void {
    this.sources.delete(key);
  }

  get(key: string): ImportSource | undefined {
    return this.sources.get(key);
  }

  all(): ImportSource[] {
    return [...this.sources.values()].sort((a, b) => a.key.localeCompare(b.key));
  }
}
