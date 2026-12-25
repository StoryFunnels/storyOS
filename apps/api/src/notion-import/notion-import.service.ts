import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { connections, databases, fields as fieldsTable, memberships, selectOptions, spaceFolders, spaces, user as userTable } from '../db/schema';
import { env } from '../config/env';
import { ConnectionsService } from '../connections/connections.service';
import { SpacesService } from '../workspaces/spaces.service';
import { FoldersService } from '../spaces/folders.service';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { RecordsService } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { DocumentsService } from '../documents/documents.service';
import { SpaceDocumentsService } from '../documents/space-documents.service';
import { ExternalIdUpsertService } from '../migration-framework/external-id-upsert.service';
import { RelationLinkerService } from '../migration-framework/relation-linker.service';
import { ImportHistoryService } from '../migration-framework/import-history.service';
import { FilesService, importedFileMaxBytes } from '../files/files.service';
import { fetchRemoteFile } from '../files/remote-file-fetch';
import { AttachmentsService } from '../attachments/attachments.service';
import { MemberMatcher } from '../integrations/linear-import-support';
import type { ImportContext } from '../imports/import-source';
import { errorForLog, itemRef, reportLine, reportTitle, titleOrId } from '../imports/report-label';
import { NotionApiError, NotionClient, normalizeNotionId } from './notion-client';
import { FILE_FAILURE_WORDS, notionFilePolicy } from './notion-files';
import { canonicalJson, walkBlocks } from './notion-blocks';
import type { FileKind, FileOutcome, WalkEnv, WalkResult } from './notion-blocks';
import { planDatabase, planRelations } from './notion-mapping';
import type { ConvertEnv, DatabasePlan, PropPlan, RelationPlan } from './notion-mapping';
import { DEFAULT_MAX_API_CALLS, DEFAULT_MAX_PAGES } from './notion-options';
import { LOCK_STALE_MS, NotionRunStore, RUNS_KEPT } from './notion-run-store';
import type { DatabaseMap, NotionState, RunState } from './notion-run-store';
import type { NtBlock, NtDatabase, NtPage, NtSearchHit } from './notion-types';
import { isRecord } from './notion-types';
import { connectionTokenFor } from './notion-token';

/**
 * Ticket #258 - the Notion importer: databases (rows with their properties AND their page bodies) and standalone pages (as documents, the
 * page tree as sidebar folders) into StoryOS, safe to run again.
 *
 * HOW A RUN GOES (each phase is checkpointed; a re-run is idempotent, so a run that dies resumes by running again):
 *   1. SCHEMA   one API call per database. A space "Notion" (once), a database per Notion database, a field per property, a hidden unique
 *               "Notion ID" field (the idempotency key) and a hidden "Notion body hash" field (see the re-import rule), ONE relation per pair.
 *   2. ROWS     one API call per 100 rows. Each row is an upsert on its Notion page id; then its BODY is read (one call per 100 blocks per
 *               container), walked with the block table (notion-blocks.ts), and every file it holds is fetched and stored.
 *   3. LINKS    the relation links, once every database's rows exist. A relation longer than Notion's inline 25 is read in full.
 *   4. PAGES    each standalone page tree: one document per page, one sidebar folder per page that has sub-pages.
 *
 * THE RE-IMPORT RULE (decided and stated on the ticket): a re-run NEVER overwrites a page body that changed in StoryOS since the last import.
 * Every body this importer writes is hashed from what the database returns (canonical key order); a re-run compares the hash with the body
 * as it is NOW BEFORE reading the body from Notion (so a kept edit costs no API calls). Changed => the body is left alone and the page is
 * listed in the report under "kept your edit". Unchanged => refreshed from Notion. FIELDS are always updated from Notion (Notion wins, a
 * property removed in Notion is cleared), as the Airtable and ClickUp importers do.
 *
 * NOTHING IS INVITED. A person is matched to an existing member by email; anyone else is listed in the report and left empty.
 * THE TOKEN is read from the sealed connection by `connectionTokenFor` for the run and is never stored, returned or logged here.
 */

/** Thrown by the test seam that stands in for the server being killed: the run stops dead, with its lock and checkpoint as they are. */
export class SimulatedKill extends Error {}

export interface NotionSeams {
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  rateLimitWaitMs?: number;
  /** Test only: die after this many rows were written (counted across the process). */
  killAfterRows?: number;
}

const FAILED_ROWS_CAP = 25;
const CELLS_CAP = 200;
const LINES_CAP = 300;
const SPACE_NAME = 'Notion';
/** A row's title as a report line names it: nothing when Notion sent none, so the line falls back to the id (ticket #1564). */
const rowTitle = (row: NtPage): string => (row.untitled ? '' : row.title);
const EMPTY_BODY = 'none';

export const bodyHash = (content: unknown): string => (content === null || content === undefined || (Array.isArray(content) && content.length === 0) ? EMPTY_BODY : createHash('sha256').update(canonicalJson(content)).digest('hex'));

export type NotionItem = { kind: 'database' | 'page'; id: string };
export function parseItem(raw: string): NotionItem | null {
  const m = /^(database|page):(.+)$/.exec(raw.trim());
  const id = m ? normalizeNotionId(m[2]!) : null;
  return m && id ? { kind: m[1] as 'database' | 'page', id } : null;
}

interface RunMemory {
  /** Notion page id to StoryOS record id, per database, for rows written by THIS process. */
  idMaps: Map<string, Map<string, string>>;
  /** Per relation key: source Notion page id to target Notion page ids, for databases read in full by this process. */
  edges: Map<string, Map<string, string[]>>;
  people: MemberMatcher;
  cells: Map<string, number>;
  failedRows: number;
  /** The blocks-of-a-block cache (a synced original is read once). */
  synced: Map<string, NtBlock[] | null>;
}

@Injectable()
export class NotionImportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(NotionImportService.name);
  seams: NotionSeams = {};
  private killRows = 0;
  private readonly inflight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly connectionsService: ConnectionsService,
    private readonly store: NotionRunStore,
    private readonly spacesService: SpacesService,
    private readonly foldersService: FoldersService,
    private readonly databasesService: DatabasesService,
    private readonly fieldsService: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly relationsService: RelationsService,
    private readonly documentsService: DocumentsService,
    private readonly spaceDocuments: SpaceDocumentsService,
    private readonly externalIdUpsert: ExternalIdUpsertService,
    private readonly relationLinker: RelationLinkerService,
    private readonly importHistory: ImportHistoryService,
    private readonly filesService: FilesService,
    private readonly attachmentsService: AttachmentsService,
  ) {}

  onModuleInit(): void {
    if (env().NODE_ENV !== 'test') this.timer = setInterval(() => void this.resumeInterrupted().catch(() => undefined), 60_000);
  }
  onModuleDestroy(): void {
    this.shuttingDown = true;
    if (this.timer) clearInterval(this.timer);
  }

  // ───── the credential ─────

  async isConnected(workspaceId: string): Promise<boolean> {
    const row = await this.db.query.connections.findFirst({
      where: and(eq(connections.workspaceId, workspaceId), eq(connections.provider, 'notion'), eq(connections.status, 'active')),
      columns: { id: true },
    });
    return Boolean(row);
  }

  private async token(workspaceId: string): Promise<string> {
    const token = await connectionTokenFor(this.db, this.connectionsService, workspaceId);
    if (!token) throw new UnprocessableEntityException('Notion is not connected. Connect it first on the Notion page under Settings, Integrations.');
    return token;
  }

  private client(token: string, extra: { maxCalls?: number; onCall?: (c: { calls: number; rate_limited: number }) => void; sleep?: (ms: number) => Promise<void> } = {}): NotionClient {
    return new NotionClient({
      token,
      transport: this.seams.transport,
      sleep: extra.sleep ?? this.seams.sleep,
      now: this.seams.now,
      ...(this.seams.minIntervalMs !== undefined ? { minIntervalMs: this.seams.minIntervalMs } : {}),
      ...(this.seams.rateLimitWaitMs !== undefined ? { rateLimitWaitMs: this.seams.rateLimitWaitMs } : {}),
      ...(extra.maxCalls !== undefined ? { maxCalls: extra.maxCalls } : {}),
      ...(extra.onCall ? { onCall: extra.onCall } : {}),
    });
  }

  /** A Notion failure as the person should read it: the words are the client's own (fixed set), never the other side's. */
  private asHttp(error: unknown): never {
    if (error instanceof NotionApiError) throw new UnprocessableEntityException(error.message);
    throw error;
  }

  // ───── reading (no writes) ─────

  /** What the integration can see: its databases, and the pages that are not inside a database or inside another visible page (the roots of page trees). */
  async list(ctx: ImportContext): Promise<Array<{ id: string; name: string; kind: 'database' | 'page' }>> {
    try {
      const client = this.client(await this.token(ctx.workspaceId));
      const dbs = (await client.searchAll('database')).filter((d) => !d.archived);
      const pages = (await client.searchAll('page')).filter((p) => !p.archived);
      const visible = new Set(pages.map((p) => p.id));
      const roots = pages.filter((p) => (p.parent.type === 'workspace' || p.parent.type === 'page_id' || p.parent.type === 'block_id') && !(p.parent.id && visible.has(p.parent.id)));
      return [
        ...dbs.map((d: NtSearchHit) => ({ id: `database:${d.id}`, name: d.title, kind: 'database' as const })),
        ...roots.map((p) => ({ id: `page:${p.id}`, name: p.title, kind: 'page' as const })),
      ];
    } catch (e) {
      return this.asHttp(e);
    }
  }

  private parseItems(items: string[]): NotionItem[] {
    const out: NotionItem[] = [];
    for (const raw of items) {
      const it = parseItem(raw);
      if (!it) throw new UnprocessableEntityException(`"${raw.slice(0, 60)}" is not a Notion item. Items look like database:<id> or page:<id>: list them first.`);
      if (!out.some((o) => o.kind === it.kind && o.id === it.id)) out.push(it);
    }
    if (out.length === 0) throw new UnprocessableEntityException('Choose at least one database or page to import.');
    return out;
  }

  /**
   * Reads each selected database's schema and (unless told not to) counts its rows, and walks each selected page tree to count its pages and
   * name every block that will not come across. Writes nothing. A database's row BODIES are not read in a preview (that would cost the import's
   * calls again): the estimate says "at least one call per row".
   */
  async dryRun(ctx: ImportContext, items: string[], countRows: boolean, maxPages: number): Promise<DryRun> {
    const parsed = this.parseItems(items);
    const client = this.client(await this.token(ctx.workspaceId));
    try {
      const selected = new Map<string, NtDatabase>();
      const samples = new Map<string, NtPage[]>();
      const rowCounts = new Map<string, number | null>();
      for (const it of parsed.filter((p) => p.kind === 'database')) selected.set(it.id, await client.getDatabase(it.id));
      for (const [id] of selected) {
        if (!countRows) { rowCounts.set(id, null); continue; }
        let n = 0;
        let cursor: string | undefined;
        do {
          const page = await client.queryDatabase(id, cursor);
          if (cursor === undefined) samples.set(id, page.pages);
          n += page.pages.filter((p) => !p.archived).length;
          cursor = page.next;
        } while (cursor);
        rowCounts.set(id, n);
      }
      const plans = [...selected.values()].map((d) => planDatabase(d, selected, samples.get(d.id) ?? []));
      const relations = planRelations(plans);
      const trees: PageTreePreview[] = [];
      for (const it of parsed.filter((p) => p.kind === 'page')) trees.push(await this.previewTree(client, it.id, countRows, maxPages));
      return { plans, relations, rowCounts, trees, api_calls: client.callCount };
    } catch (e) {
      return this.asHttp(e);
    }
  }

  private async previewTree(client: NotionClient, rootId: string, countRows: boolean, maxPages: number): Promise<PageTreePreview> {
    const before = client.callCount;
    const out: PageTreePreview = { api_callsEstimate: 0, root: await client.getPage(rootId), pages: 0, left_out: 0, folders: 0, tally: { mapped: 0, changed: 0, dropped: 0 }, dropped: [], changed: [], files: 0, kept_as_links: 0 };
    if (!countRows) { out.api_callsEstimate = client.callCount - before; return out; }
    const queue: Array<{ id: string; title: string; url: string | undefined }> = [{ id: rootId, title: out.root.title, url: out.root.url }];
    while (queue.length) {
      const next = queue.shift()!;
      if (out.pages >= maxPages) { out.left_out += 1 + queue.length; break; }
      out.pages++;
      const cache = new Map<string, NtBlock[]>();
      const walk = await walkBlocks(await client.allChildren(next.id), this.walkEnv(client, cache, null, async (f) => ({ ok: true, url: 'preview', name: f.name }), 'import'));
      out.tally.mapped += walk.tally.mapped; out.tally.changed += walk.tally.changed; out.tally.dropped += walk.tally.dropped;
      out.files += walk.files.stored; out.kept_as_links += walk.files.kept_as_links.length;
      for (const d of walk.dropped) out.dropped.push({ page: next.title, ...d });
      for (const c of walk.changed) out.changed.push({ page: next.title, ...c });
      if (walk.childPages.length) out.folders++;
      for (const c of walk.childPages) queue.push({ id: c.id, title: typeof c.data['title'] === 'string' ? c.data['title'] : 'Untitled', url: undefined });
    }
    out.api_callsEstimate = client.callCount - before;
    return out;
  }

  /** The block walk's environment: children come from Notion (one call per 100, cached for the page), files from `fileFn`. */
  private walkEnv(client: NotionClient, cache: Map<string, NtBlock[]>, memory: RunMemory | null, fileFn: (f: { kind: FileKind; url: string; name: string; where: string }) => Promise<FileOutcome>, childPages: 'import' | 'drop'): WalkEnv {
    return {
      children: async (b) => {
        const have = cache.get(b.id);
        if (have) return have;
        const got = await client.allChildren(b.id);
        cache.set(b.id, got);
        return got;
      },
      syncedOriginal: async (id) => {
        const held = memory?.synced;
        if (held?.has(id)) return held.get(id)!;
        let got: NtBlock[] | null;
        try { got = await client.allChildren(id); } catch (e) { if (e instanceof NotionApiError && (e.failure === 'not_found' || e.failure === 'forbidden')) got = null; else throw e; }
        held?.set(id, got);
        return got;
      },
      file: fileFn,
      childPages,
    };
  }

  // ───── running ─────

  settled(workspaceId: string): Promise<void> | undefined {
    return this.inflight.get(workspaceId);
  }

  async start(ctx: ImportContext, items: string[], options: Record<string, string | number | boolean>): Promise<{ run_id: string; started_at: string }> {
    const wanted = this.parseItems(items).map((i) => `${i.kind}:${i.id}`).sort();
    await this.token(ctx.workspaceId); // refuses before anything is claimed when Notion is not connected
    const now = new Date(this.seams.now?.() ?? Date.now());
    const before = await this.store.read(ctx.workspaceId);
    // A run that stopped before it finished (a failure, a restart) for THESE items is continued, not begun again: same run id, same checkpoint.
    const resumable = Object.values(before.runs)
      .filter((r) => r.state !== 'done' && [...r.items].sort().join(',') === wanted.join(','))
      .sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const runId = resumable?.run_id ?? randomUUID();
    const claim = await this.store.claim(ctx.workspaceId, runId, now);
    if (!claim.claimed) throw new ConflictException('A Notion import is already running in this workspace. Wait for it to finish, then start again.');

    const run: RunState = resumable
      ? { ...resumable, state: 'running', error: null, finished_at: null, heartbeat_at: now.toISOString(), options, started_by: ctx.userId }
      : {
          run_id: runId, state: 'running', items: wanted, started_by: ctx.userId, options, started_at: now.toISOString(), heartbeat_at: now.toISOString(), finished_at: null, error: null,
          phase: 'schema', databases_done: [], pages_done: [], counts: { created: 0, updated: 0 }, api_calls: 0, rate_limited: 0,
          report: { did_not_come_across: [], static_copies: [], problems: [], databases: [], pages: [], dropped_blocks: [], changed_blocks: [], kept_your_edit: [], people: { seen: 0, matched: 0, unmatched: [] }, files: { stored: 0, already_there: 0, failed: 0, kept_as_links: 0, failures: [] }, cells_not_written: [] },
        };
    const runs = { ...before.runs, [runId]: run };
    if (claim.tookOver && runs[claim.tookOver.run_id] && claim.tookOver.run_id !== runId) {
      runs[claim.tookOver.run_id] = { ...runs[claim.tookOver.run_id]!, state: 'failed', error: 'The import stopped (the server restarted or the run died). A newer import took its place.', finished_at: now.toISOString() };
    }
    await this.store.merge(ctx.workspaceId, { runs: this.trim(runs, runId) });
    const done = this.execute(ctx, runId).finally(() => this.inflight.delete(ctx.workspaceId));
    this.inflight.set(ctx.workspaceId, done);
    return { run_id: runId, started_at: run.started_at };
  }

  private trim(runs: Record<string, RunState>, keep: string): Record<string, RunState> {
    const ids = Object.values(runs).sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, RUNS_KEPT).map((r) => r.run_id);
    return Object.fromEntries(Object.entries(runs).filter(([id]) => id === keep || ids.includes(id)));
  }

  async resumeInterrupted(): Promise<number> {
    if (this.shuttingDown) return 0;
    let resumed = 0;
    for (const stale of await this.store.staleLocks(new Date(this.seams.now?.() ?? Date.now()))) {
      if (this.inflight.has(stale.workspace_id)) continue;
      const state = await this.store.read(stale.workspace_id);
      const run = state.runs[stale.run_id];
      if (!run || run.state === 'done') { await this.store.release(stale.workspace_id, stale.run_id); continue; }
      const member = await this.db.query.memberships.findFirst({ where: and(eq(memberships.workspaceId, stale.workspace_id), eq(memberships.userId, run.started_by), eq(memberships.status, 'active')) });
      if (!member) continue;
      try {
        await this.start({ membership: member, workspaceId: stale.workspace_id, userId: run.started_by }, run.items, run.options);
        resumed++;
      } catch (e) {
        this.log.warn(`Could not resume the Notion import ${stale.run_id}: ${errorForLog(e)}`);
      }
    }
    return resumed;
  }

  private async execute(ctx: ImportContext, runId: string): Promise<void> {
    const ws = ctx.workspaceId;
    this.killRows = 0;
    let state = await this.store.read(ws);
    const run = state.runs[runId]!;
    const callsBefore = run.api_calls;
    const rateBefore = run.rate_limited;
    const maxCalls = typeof run.options['max_api_calls'] === 'number' ? (run.options['max_api_calls'] as number) : DEFAULT_MAX_API_CALLS;
    const maxPages = typeof run.options['max_pages'] === 'number' ? (run.options['max_pages'] as number) : DEFAULT_MAX_PAGES;
    const bodies = run.options['page_bodies'] !== false;
    const realSleep = this.seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const sleepAlive = async (ms: number) => {
      await this.store.heartbeat(ws, runId, new Date(this.seams.now?.() ?? Date.now()));
      await realSleep(ms);
    };
    let client: NotionClient | undefined;
    const persist = async () => {
      run.api_calls = callsBefore + (client?.callCount ?? 0);
      run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
      run.heartbeat_at = new Date(this.seams.now?.() ?? Date.now()).toISOString();
      state = { ...state, runs: { ...state.runs, [runId]: run } };
      await this.store.merge(ws, { runs: this.trim(state.runs, runId), space_id: state.space_id, databases: state.databases, relations: state.relations, pages: state.pages, folders: state.folders });
      await this.store.heartbeat(ws, runId, new Date(run.heartbeat_at));
    };
    const memory: RunMemory = { idMaps: new Map(), edges: new Map(), cells: new Map(), failedRows: 0, synced: new Map(), people: new MemberMatcher(await this.memberDirectory(ws)) };
    try {
      const api = this.client(await this.token(ws), { maxCalls: Math.max(0, maxCalls - callsBefore), sleep: sleepAlive });
      client = api;
      const parsed = run.items.map((i) => parseItem(i)!);
      const selected = new Map<string, NtDatabase>();
      for (const it of parsed.filter((p) => p.kind === 'database')) selected.set(it.id, await api.getDatabase(it.id));
      const samples = new Map<string, NtPage[]>();
      for (const [id] of selected) samples.set(id, (await api.queryDatabase(id)).pages);
      const plans = [...selected.values()].map((d) => planDatabase(d, selected, samples.get(d.id) ?? []));
      const relations = planRelations(plans);

      run.phase = 'schema';
      await this.ensureSpace(ctx, state, run);
      for (const plan of plans) await this.ensureDatabase(ctx, plan, state, run);
      for (const r of relations) await this.ensureRelation(ctx, r, state, run);
      for (const plan of plans) this.reportSchema(plan, run);
      await persist();

      run.phase = 'rows';
      for (const plan of plans) {
        if (run.databases_done.includes(plan.database.id)) continue;
        await this.writeRows(ctx, api, plan, state, run, memory, bodies, persist);
        run.databases_done.push(plan.database.id);
        await persist();
      }

      run.phase = 'links';
      await persist();
      for (const plan of plans) await this.writeLinks(ctx, api, plan, relations, state, run, memory, selected);

      run.phase = 'pages';
      await persist();
      for (const it of parsed.filter((p) => p.kind === 'page')) {
        await this.importPageTree(ctx, api, it.id, state, run, memory, maxPages, persist);
      }

      this.finalCounts(run, memory);
      run.phase = 'done';
      run.state = 'done';
      run.finished_at = new Date().toISOString();
      await persist();
    } catch (error) {
      if (error instanceof SimulatedKill) return; // the process "died": the lock and the checkpoint stay as they are
      run.state = 'failed';
      run.finished_at = new Date().toISOString();
      run.error = error instanceof NotionApiError || error instanceof UnprocessableEntityException || error instanceof ConflictException
        ? error.message
        : 'The import stopped because of an unexpected error. Start it again to continue from where it stopped; if it stops again, the server log has the detail.';
      if (!(error instanceof NotionApiError) && !(error instanceof UnprocessableEntityException)) this.log.error(`Notion import ${runId} failed: ${errorForLog(error)}`);
      try {
        this.finalCounts(run, memory);
        run.api_calls = callsBefore + (client?.callCount ?? 0);
        run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
        state = { ...state, runs: { ...state.runs, [runId]: run } };
        await this.store.merge(ws, { runs: this.trim(state.runs, runId), space_id: state.space_id, databases: state.databases, relations: state.relations, pages: state.pages, folders: state.folders });
      } catch (e) {
        this.log.error(`Could not save the failed state of Notion import ${runId}: ${errorForLog(e)}`);
      }
    }
    await this.store.release(ws, runId);
  }

  private async memberDirectory(workspaceId: string) {
    return this.db
      .select({ id: userTable.id, email: userTable.email })
      .from(memberships)
      .innerJoin(userTable, eq(userTable.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active')));
  }

  // ───── 1. the structure ─────

  private async ensureSpace(ctx: ImportContext, state: NotionState, run: RunState): Promise<void> {
    const alive = state.space_id ? await this.db.query.spaces.findFirst({ where: and(eq(spaces.id, state.space_id), isNull(spaces.deletedAt)), columns: { id: true } }) : null;
    if (alive) return;
    if (state.space_id) {
      this.problem(run, 'The space made for the Notion import was deleted, so the import made it again (its databases, links, documents and folders are made again too).');
      state.databases = {}; state.relations = {}; state.pages = {}; state.folders = {};
      run.databases_done = []; run.pages_done = [];
    }
    state.space_id = (await this.spacesService.create(ctx.workspaceId, { name: SPACE_NAME }, { userId: ctx.userId })).id;
  }

  private async ensureDatabase(ctx: ImportContext, plan: DatabasePlan, state: NotionState, run: RunState): Promise<void> {
    const nid = plan.database.id;
    let dm = state.databases[nid];
    const live = dm ? await this.db.query.databases.findFirst({ where: and(eq(databases.id, dm.database_id), isNull(databases.deletedAt)), columns: { id: true } }) : null;
    if (!dm || !live) {
      if (dm) this.problem(run, `The database made for "${plan.database.title}" was deleted, so the import made it again.`);
      const db = await this.databasesService.create(ctx.membership, { space_id: state.space_id!, name: plan.database.title.slice(0, 100) });
      const idField = await this.createFieldFreeName(db.id, { display_name: 'Notion ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true }, description: 'The Notion page id this record was imported from. The import uses it to update this record instead of making a second one: leave it as it is.' });
      const hashField = await this.createFieldFreeName(db.id, { display_name: 'Notion body hash', type: 'text', config: { entity_hidden: true }, description: 'A fingerprint of the page body the import last wrote. A re-import compares it with the body as it is now: if you edited the body, the import leaves your edit alone. Leave it as it is.' });
      dm = { name: plan.database.title, database_id: db.id, id_field_id: idField.id, id_api_name: idField.apiName, hash_field_id: hashField.id, hash_api_name: hashField.apiName, fields: {} };
      state.databases[nid] = dm;
      for (const k of Object.keys(state.relations)) if (state.relations[k]!.a_database === nid || state.relations[k]!.b_database === nid) delete state.relations[k];
    }
    dm.name = plan.database.title;
    await this.ensureFields(plan, dm, run);
  }

  private async ensureFields(plan: DatabasePlan, dm: DatabaseMap, run: RunState): Promise<void> {
    const mapped = plan.props.filter((p) => p.how !== 'relation' && p.how !== 'dropped');
    const known = Object.values(dm.fields).map((f) => f.field_id);
    const alive = new Set(known.length ? (await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, known), isNull(fieldsTable.deletedAt)), columns: { id: true } })).map((r) => r.id) : []);
    for (const key of ['id', 'hash'] as const) {
      const fid = key === 'id' ? dm.id_field_id : dm.hash_field_id;
      if ((await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.id, fid), isNull(fieldsTable.deletedAt)), columns: { id: true } })) !== undefined) continue;
      const made = await this.createFieldFreeName(dm.database_id, key === 'id'
        ? { display_name: 'Notion ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true } }
        : { display_name: 'Notion body hash', type: 'text', config: { entity_hidden: true } });
      if (key === 'id') { dm.id_field_id = made.id; dm.id_api_name = made.apiName; } else { dm.hash_field_id = made.id; dm.hash_api_name = made.apiName; }
      this.problem(run, `The hidden "${key === 'id' ? 'Notion ID' : 'Notion body hash'}" field of "${plan.database.title}" was deleted, so the import made it again.`);
    }
    for (const pp of mapped) {
      let fm = dm.fields[pp.notion.id];
      if (!fm || !alive.has(fm.field_id)) {
        if (fm) this.problem(run, `The field "${pp.notion.name}" of "${plan.database.title}" was deleted, so the import made it again.`);
        const created = await this.createFieldFreeName(dm.database_id, {
          display_name: pp.notion.name.slice(0, 100),
          type: pp.type!,
          config: pp.config,
          ...(pp.description ? { description: pp.description.slice(0, 200) } : {}),
          ...(pp.options?.length ? { options: pp.options.map((o) => ({ label: o.label, color: o.color })) } : {}),
        });
        fm = { field_id: created.id, api_name: created.apiName, type: pp.type! };
        dm.fields[pp.notion.id] = fm;
      }
      if (pp.type === 'select' || pp.type === 'multi_select') await this.syncOptions(dm.database_id, fm, pp);
    }
  }

  private async syncOptions(databaseId: string, fm: { field_id: string; options?: Record<string, string> }, pp: PropPlan): Promise<void> {
    const rows = await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fm.field_id) });
    const byName = new Map(rows.map((o) => [o.label, o.id]));
    for (const opt of pp.options ?? []) {
      if (byName.has(opt.label)) continue;
      const added = await this.fieldsService.addOption(databaseId, fm.field_id, { label: opt.label, color: opt.color });
      byName.set(opt.label, (added as { id: string }).id);
    }
    fm.options = Object.fromEntries(byName);
  }

  private async createFieldFreeName(databaseId: string, input: Parameters<FieldsService['create']>[1]): Promise<{ id: string; apiName: string }> {
    for (let attempt = 0; ; attempt++) {
      const display_name = attempt === 0 ? input.display_name : `${input.display_name.slice(0, 80)} (Notion${attempt > 1 ? ` ${attempt}` : ''})`;
      try {
        const created = await this.fieldsService.create(databaseId, { ...input, display_name });
        return { id: created.id, apiName: created.apiName };
      } catch (e) {
        if (attempt < 4 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) continue;
        throw e;
      }
    }
  }

  private async ensureRelation(ctx: ImportContext, r: RelationPlan, state: NotionState, run: RunState): Promise<void> {
    const a = state.databases[r.a.databaseId];
    const b = state.databases[r.b.databaseId];
    if (!a || !b) return;
    const existing = state.relations[r.key];
    if (existing) {
      const alive = await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, [existing.a_field_id, existing.b_field_id]), isNull(fieldsTable.deletedAt)), columns: { id: true } });
      if (alive.length === 2) return;
      this.problem(run, `A relation field made for "${r.a.name}" was deleted, so the import made the relation again.`);
    }
    let nameA = r.a.name.slice(0, 100);
    let nameB = r.b.name.slice(0, 100);
    if (a.database_id === b.database_id && nameA.toLowerCase() === nameB.toLowerCase()) nameB = `${nameB.slice(0, 80)} (reverse)`;
    for (let attempt = 0; ; attempt++) {
      try {
        const created = await this.relationsService.create(ctx.membership, { database_a_id: a.database_id, database_b_id: b.database_id, cardinality: 'many_to_many', field_a_name: nameA, field_b_name: nameB });
        state.relations[r.key] = { relation_id: created.id, a_database: r.a.databaseId, b_database: r.b.databaseId, a_field_id: created.field_a.id, b_field_id: created.field_b.id };
        return;
      } catch (e) {
        if (attempt < 3 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) {
          nameA = `${r.a.name.slice(0, 80)} (Notion${attempt ? ` ${attempt + 1}` : ''})`;
          nameB = `${r.b.name.slice(0, 80)} (Notion${attempt ? ` ${attempt + 1}` : ''}${a.database_id === b.database_id ? ', reverse' : ''})`;
          continue;
        }
        throw e;
      }
    }
  }

  // ───── 2. the rows ─────

  /** Notion page id to {record id, stored body hash} for what the database already holds: the idempotency lookup, one DB read per 200 records, no API call. */
  private async existingRows(dm: DatabaseMap, userId: string): Promise<Map<string, { id: string; hash: string | null }>> {
    const out = new Map<string, { id: string; hash: string | null }>();
    let cursor: string | undefined;
    do {
      const page = await this.recordsService.query(dm.database_id, { sorts: [], limit: 200, ...(cursor ? { cursor } : {}) } as never, userId);
      for (const row of page.data) {
        const v = row.values as Record<string, unknown>;
        const nid = v[dm.id_api_name];
        if (typeof nid === 'string') out.set(nid, { id: row.id, hash: typeof v[dm.hash_api_name] === 'string' ? (v[dm.hash_api_name] as string) : null });
      }
      cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
    } while (cursor);
    return out;
  }

  private async writeRows(ctx: ImportContext, client: NotionClient, plan: DatabasePlan, state: NotionState, run: RunState, memory: RunMemory, bodies: boolean, persist: () => Promise<void>): Promise<void> {
    const dm = state.databases[plan.database.id]!;
    const have = await this.existingRows(dm, ctx.userId);
    const ids = new Map<string, string>();
    memory.idMaps.set(plan.database.id, ids);
    for (const rs of plan.relationSources) memory.edges.set(rs.rel.key, memory.edges.get(rs.rel.key) ?? new Map());
    const convertEnv: ConvertEnv = { member: (p) => memory.people.match(p) };
    let written = 0;
    let cursor: string | undefined;
    do {
      const page = await client.queryDatabase(plan.database.id, cursor);
      for (const row of page.pages) {
        if (row.archived) continue;
        await this.writeRow(ctx, client, plan, dm, row, have, ids, run, memory, convertEnv, bodies);
        written++;
        this.killRows++;
        if (this.seams.killAfterRows !== undefined && this.killRows === this.seams.killAfterRows) throw new SimulatedKill('killed part-way through a database');
      }
      cursor = page.next;
      await persist();
    } while (cursor);
    run.report.databases = run.report.databases.filter((d) => d.database !== plan.database.title);
    run.report.databases.push({ database: plan.database.title, rows: written });
  }

  private async writeRow(
    ctx: ImportContext, client: NotionClient, plan: DatabasePlan, dm: DatabaseMap, row: NtPage, have: Map<string, { id: string; hash: string | null }>,
    ids: Map<string, string>, run: RunState, memory: RunMemory, convertEnv: ConvertEnv, bodies: boolean,
  ): Promise<void> {
    const titleProp = row.properties[plan.title.name];
    const values: Record<string, unknown> = { name: (Array.isArray(titleProp?.['title']) ? (titleProp!['title'] as unknown[]).map((t) => (isRecord(t) && typeof t['plain_text'] === 'string' ? t['plain_text'] : '')).join('') : row.title).trim().slice(0, 500) || 'Untitled' };
    const filesToCopy: Array<{ fieldId: string; fieldName: string; items: Array<{ name: string; url: string; external: boolean }> }> = [];
    for (const pp of plan.props) {
      const fm = dm.fields[pp.notion.id];
      if (!fm || pp.how === 'relation' || pp.how === 'dropped') continue;
      const raw = row.properties[pp.notion.name];
      if (pp.how === 'attachment') {
        const list = Array.isArray(raw?.['files']) ? (raw!['files'] as unknown[]) : [];
        const items = list.filter(isRecord).map((f) => {
          const external = f['type'] === 'external';
          const src = isRecord(f[external ? 'external' : 'file']) ? (f[external ? 'external' : 'file'] as Record<string, unknown>) : {};
          return { name: typeof f['name'] === 'string' && f['name'] ? f['name'] : 'file', url: typeof src['url'] === 'string' ? src['url'] : '', external };
        }).filter((f) => f.url);
        if (items.length) filesToCopy.push({ fieldId: fm.field_id, fieldName: pp.notion.name, items });
        continue;
      }
      const env2 = pp.type === 'select' || pp.type === 'multi_select' ? { ...convertEnv, optionIds: new Map(Object.entries(fm.options ?? {})) } : convertEnv;
      const out = pp.convert!(raw, env2);
      // An absent cell is written as an explicit clear, so a value removed in Notion is removed here on the next run.
      values[fm.api_name] = out.value === undefined ? null : out.value;
      if (out.warning) {
        const key = `${plan.database.title}.${pp.notion.name}|${out.warning.replace(/"[^"]*"/g, '"…"')}`;
        memory.cells.set(key, (memory.cells.get(key) ?? 0) + 1);
      }
    }
    const known = have.get(row.id);
    // The body decision is made BEFORE Notion is asked for the body, so a body the person edited costs no API calls.
    const decision = await this.bodyDecision(bodies, known);
    try {
      const { id, updated } = await this.externalIdUpsert.upsert(ctx.membership, dm.database_id, dm.id_api_name, row.id, values, ctx.userId, { source: 'import' });
      ids.set(row.id, id);
      run.counts[updated ? 'updated' : 'created'] = (run.counts[updated ? 'updated' : 'created'] ?? 0) + 1;
      const created = row.created_time ? new Date(row.created_time) : null;
      const edited = row.last_edited_time ? new Date(row.last_edited_time) : null;
      await this.importHistory.stampTimes(dm.database_id, id, { createdAt: created && !Number.isNaN(created.getTime()) ? created : null, updatedAt: edited && !Number.isNaN(edited.getTime()) ? edited : null });
      // This row's relation links, read now (one call only when Notion says there are more than the 25 it sends inline).
      for (const rs of plan.relationSources) {
        const prop = row.properties[rs.prop.name];
        const rel = Array.isArray(prop?.['relation']) ? (prop!['relation'] as unknown[]).filter(isRecord).map((r) => r['id']).filter((x): x is string => typeof x === 'string') : [];
        const list = prop?.['has_more'] === true ? await client.relationIds(row.id, rs.prop.id) : rel;
        memory.edges.get(rs.rel.key)?.set(row.id, list);
      }
      if (decision === 'write') await this.writeRowBody(ctx, client, dm, row, id, known, run, memory);
      else if (decision === 'kept') run.report.kept_your_edit.push({ page: titleOrId(rowTitle(row), row.id), where: `${reportTitle(plan.database.title)} (record ${id})` });
      for (const f of filesToCopy) await this.copyAttachments(ctx, plan.database.title, id, f, run);
    } catch (e) {
      if (e instanceof NotionApiError && (e.failure === 'call_limit' || e.failure === 'unauthorized' || e.failure === 'rate_limited')) throw e;
      memory.failedRows++;
      if (memory.failedRows <= FAILED_ROWS_CAP) this.problem(run, `The ${itemRef('row', rowTitle(row), row.id)} of "${reportTitle(plan.database.title)}" was not imported completely: ${this.safeMessage(e)}`);
      if (memory.failedRows === FAILED_ROWS_CAP + 1) this.problem(run, `More rows had a problem; only the first ${FAILED_ROWS_CAP} are listed. Start the import again to retry them.`);
    }
  }

  /** `write`: read the body from Notion and write it. `kept`: a person edited it since the last import, leave it. `skip`: bodies are switched off. */
  private async bodyDecision(bodies: boolean, known: { id: string; hash: string | null } | undefined): Promise<'write' | 'kept' | 'skip'> {
    if (!bodies) return 'skip';
    if (!known) return 'write';
    const current = await this.documentsService.get(known.id);
    return bodyHash(current.content) === (known.hash ?? EMPTY_BODY) ? 'write' : 'kept';
  }

  private async writeRowBody(ctx: ImportContext, client: NotionClient, dm: DatabaseMap, row: NtPage, recordId: string, known: { hash: string | null } | undefined, run: RunState, memory: RunMemory): Promise<void> {
    const walk = await this.readBody(ctx, client, row.id, row.title, row.url ?? null, 'drop', run, memory);
    const current = await this.documentsService.get(recordId);
    if (walk.blocks.length > 0) await this.documentsService.put(ctx.workspaceId, dm.database_id, recordId, walk.blocks, current.version, ctx.userId, 'import', undefined, undefined, { skipMentions: true });
    const stored = bodyHash((await this.documentsService.get(recordId)).content);
    if (stored !== (known?.hash ?? EMPTY_BODY)) {
      await this.recordsService.update(ctx.workspaceId, dm.database_id, recordId, { [dm.hash_api_name]: stored }, ctx.userId, 0, 'import');
    }
  }

  /** Read one page's blocks, walk them, and put what the walk found into the run's report. */
  private async readBody(ctx: ImportContext, client: NotionClient, pageId: string, title: string, url: string | null, childPages: 'import' | 'drop', run: RunState, memory: RunMemory): Promise<WalkResult> {
    const cache = new Map<string, NtBlock[]>();
    const top = await client.allChildren(pageId);
    const walk = await walkBlocks(top, this.walkEnv(client, cache, memory, (f) => this.copyBodyFile(ctx, f, run), childPages));
    run.report.pages.push({ page: title, url, ...walk.tally });
    for (const d of walk.dropped) if (run.report.dropped_blocks.length < LINES_CAP * 3) run.report.dropped_blocks.push({ page: title, url, ...d });
    for (const c of walk.changed) run.report.changed_blocks.push({ page: title, ...c });
    run.report.files.kept_as_links += walk.files.kept_as_links.length;
    run.counts['blocks_mapped'] = (run.counts['blocks_mapped'] ?? 0) + walk.tally.mapped;
    run.counts['blocks_changed'] = (run.counts['blocks_changed'] ?? 0) + walk.tally.changed;
    run.counts['blocks_dropped'] = (run.counts['blocks_dropped'] ?? 0) + walk.tally.dropped;
    return walk;
  }

  /** A file or image in a page body: fetched under Notion's file policy (no credential ever), stored, and the body gets the StoryOS address. */
  private async copyBodyFile(ctx: ImportContext, f: { kind: FileKind; url: string; name: string; where: string }, run: RunState): Promise<FileOutcome> {
    const max = Math.min(env().ATTACHMENT_MAX_BYTES, importedFileMaxBytes());
    const fail = (why: string): FileOutcome => {
      run.report.files.failed++;
      if (run.report.files.failures.length < LINES_CAP) run.report.files.failures.push({ what: `${f.name.slice(0, 120)} (${f.where})`, why });
      return { ok: false, why };
    };
    const got = await fetchRemoteFile(f.url, notionFilePolicy, { maxBytes: max, transport: this.seams.transport, sleep: this.seams.sleep, now: this.seams.now });
    if (!got.ok) return fail(FILE_FAILURE_WORDS[got.reason]);
    const stored = await this.filesService.storeImportedFile(ctx.workspaceId, { filename: f.name, body: got.body, maxBytes: max }, ctx.userId);
    if (!stored.ok) return fail(stored.reason === 'too_large' ? FILE_FAILURE_WORDS.too_large : stored.reason === 'type_not_allowed' ? `this kind of file is not accepted (${stored.detected})` : 'the file could not be stored');
    run.report.files.stored++;
    return { ok: true, url: stored.url, name: f.name };
  }

  private safeMessage(e: unknown): string {
    return (e instanceof Error ? e.message : 'unexpected error').slice(0, 200);
  }

  /** The files of a "files" property. Notion-hosted ones are fetched and stored as attachments; one linked from elsewhere is reported, not fetched. */
  private async copyAttachments(ctx: ImportContext, dbTitle: string, recordId: string, a: { fieldId: string; fieldName: string; items: Array<{ name: string; url: string; external: boolean }> }, run: RunState): Promise<void> {
    const existing = await this.db.execute(sql`SELECT filename, size FROM attachments WHERE record_id = ${recordId} AND field_id = ${a.fieldId}`);
    const have = new Set((existing.rows as Array<{ filename: string }>).map((r) => r.filename));
    const max = Math.min(env().ATTACHMENT_MAX_BYTES, importedFileMaxBytes());
    for (const item of a.items) {
      const label = `${dbTitle}.${a.fieldName}: ${item.name.slice(0, 120)}`;
      const fail = (why: string) => {
        run.report.files.failed++;
        if (run.report.files.failures.length < LINES_CAP) run.report.files.failures.push({ what: label, why });
      };
      if (item.external) {
        run.report.files.kept_as_links++;
        run.report.did_not_come_across.push({ what: `File ${label}`, why: 'a file linked from another site (not uploaded to Notion) is not copied: its address is not Notion\'s' });
        continue;
      }
      if (have.has(item.name.slice(0, 255))) { run.report.files.already_there++; continue; }
      const got = await fetchRemoteFile(item.url, notionFilePolicy, { maxBytes: max, transport: this.seams.transport, sleep: this.seams.sleep, now: this.seams.now });
      if (!got.ok) { fail(FILE_FAILURE_WORDS[got.reason]); continue; }
      const stored = await this.filesService.storeImportedFile(ctx.workspaceId, { filename: item.name, body: got.body, maxBytes: max }, ctx.userId);
      if (!stored.ok) { fail(stored.reason === 'too_large' ? FILE_FAILURE_WORDS.too_large : stored.reason === 'type_not_allowed' ? `this kind of file is not accepted (${stored.detected})` : 'the file could not be stored'); continue; }
      try {
        await this.attachmentsService.adoptImportedFile(ctx.workspaceId, recordId, a.fieldId, stored.id, ctx.userId, 'import');
        run.report.files.stored++;
        have.add(item.name.slice(0, 255));
      } catch {
        fail('the file could not be attached');
      }
    }
  }

  // ───── 3. the links ─────

  private async idMapFor(databaseNid: string, state: NotionState, memory: RunMemory, userId: string): Promise<Map<string, string>> {
    const held = memory.idMaps.get(databaseNid);
    if (held && held.size > 0) return held;
    const dm = state.databases[databaseNid]!;
    const out = new Map([...(await this.existingRows(dm, userId))].map(([nid, v]) => [nid, v.id] as const));
    memory.idMaps.set(databaseNid, out);
    return out;
  }

  private async edgesFor(client: NotionClient, plan: DatabasePlan, rs: DatabasePlan['relationSources'][number], memory: RunMemory, run: RunState): Promise<Map<string, string[]>> {
    const held = memory.edges.get(rs.rel.key);
    if (held && held.size > 0) return held;
    // This process does not hold the links (the run was resumed past this database): read the rows again, 100 a call.
    const edges = new Map<string, string[]>();
    let cursor: string | undefined;
    do {
      const page = await client.queryDatabase(plan.database.id, cursor);
      for (const row of page.pages) {
        if (row.archived) continue;
        const prop = row.properties[rs.prop.name];
        const inline = Array.isArray(prop?.['relation']) ? (prop!['relation'] as unknown[]).filter(isRecord).map((r) => r['id']).filter((x): x is string => typeof x === 'string') : [];
        edges.set(row.id, prop?.['has_more'] === true ? await client.relationIds(row.id, rs.prop.id) : inline);
      }
      cursor = page.next;
    } while (cursor);
    memory.edges.set(rs.rel.key, edges);
    run.counts['link_pages_reread'] = (run.counts['link_pages_reread'] ?? 0) + 1;
    return edges;
  }

  private async writeLinks(ctx: ImportContext, client: NotionClient, plan: DatabasePlan, relations: RelationPlan[], state: NotionState, run: RunState, memory: RunMemory, selected: Map<string, NtDatabase>): Promise<void> {
    void relations; void selected;
    for (const rs of plan.relationSources) {
      const rm = state.relations[rs.rel.key];
      if (!rm) continue;
      const sourceIsA = rs.rel.a.databaseId === plan.database.id && rs.rel.a.propId === rs.prop.id;
      const fieldId = sourceIsA ? rm.a_field_id : rm.b_field_id;
      const databaseId = state.databases[plan.database.id]!.database_id;
      const edges = await this.edgesFor(client, plan, rs, memory, run);
      const from = await this.idMapFor(plan.database.id, state, memory, ctx.userId);
      const to = await this.idMapFor(rs.targetDatabaseId, state, memory, ctx.userId);
      let unresolved = 0;
      for (const [nid, storyId] of from) {
        const wanted: string[] = [];
        for (const t of edges.get(nid) ?? []) {
          const target = to.get(t);
          if (target) wanted.push(target);
          else unresolved++;
        }
        const warning = await this.relationLinker.set(ctx.workspaceId, databaseId, storyId, fieldId, wanted, ctx.userId);
        if (warning) this.problem(run, `Links of "${rs.prop.name}" on a record were not set: ${warning}`);
        else run.counts['links'] = (run.counts['links'] ?? 0) + wanted.length;
      }
      if (unresolved > 0) this.problem(run, `${unresolved} link(s) of "${rs.prop.name}" point at pages that were not imported (not shared with the integration, deleted, or not written this run), so they were left out.`);
    }
  }

  // ───── 4. standalone pages ─────

  private async importPageTree(ctx: ImportContext, client: NotionClient, rootId: string, state: NotionState, run: RunState, memory: RunMemory, maxPages: number, persist: () => Promise<void>): Promise<void> {
    const seen = { n: 0 };
    await this.importPage(ctx, client, rootId, [], undefined, state, run, memory, maxPages, seen, persist);
  }

  private async importPage(
    ctx: ImportContext, client: NotionClient, pageId: string, path: string[], parentFolder: string | undefined, state: NotionState, run: RunState, memory: RunMemory,
    maxPages: number, seen: { n: number }, persist: () => Promise<void>,
  ): Promise<void> {
    if (seen.n >= maxPages) { run.counts['pages_left_out'] = (run.counts['pages_left_out'] ?? 0) + 1; return; }
    seen.n++;
    const page = await client.getPage(pageId);
    const title = page.title.slice(0, 200);
    const here = [...path, title];
    const bodiesOn = run.options['page_bodies'] !== false;
    const known = state.pages[pageId];
    const docRow = known ? await this.spaceDocuments.get(ctx.membership, known.doc_id).catch(() => null) : null;
    const decision: 'write' | 'kept' = !docRow || !bodiesOn ? 'write' : bodyHash(docRow.content) === (known!.body_hash ?? EMPTY_BODY) ? 'write' : 'kept';
    // A page whose body is kept still has its children read (a sub-page is its own page); only the BODY is left alone.
    let walk: WalkResult;
    if (decision === 'write' || run.pages_done.includes(pageId) === false) {
      walk = await this.readBody(ctx, client, pageId, here.join(' / '), page.url ?? null, 'import', run, memory);
    } else {
      walk = { blocks: [], tally: { mapped: 0, changed: 0, dropped: 0 }, dropped: [], changed: [], childPages: [], files: { stored: 0, kept_as_links: [], failed: [] } };
    }
    if (decision === 'kept') {
      run.report.kept_your_edit.push({ page: reportTitle(here.join(' / ')) || known!.doc_id, where: `document ${known!.doc_id}` });
      // The body was read only to find the sub-pages; its report lines would describe content that did not land.
      run.report.pages.pop();
      run.report.dropped_blocks = run.report.dropped_blocks.filter((d) => d.page !== here.join(' / '));
      run.report.changed_blocks = run.report.changed_blocks.filter((d) => d.page !== here.join(' / '));
    }
    const hasKids = walk.childPages.length > 0;
    let folderId = parentFolder;
    if (hasKids) folderId = await this.ensureFolder(ctx, pageId, here.join(' / '), state);

    let docId = docRow?.id;
    if (!docRow) {
      if (known) this.problem(run, `The document made for "${here.join(' / ')}" was deleted, so the import made it again.`);
      const created = await this.spaceDocuments.create(ctx.membership, state.space_id!, { title }, ctx.userId);
      docId = created.id;
    }
    const current = docRow ?? (await this.spaceDocuments.get(ctx.membership, docId!));
    await this.spaceDocuments.update(ctx.membership, docId!, {
      title,
      folder_id: folderId ?? null,
      ...(decision === 'write' && bodiesOn ? { content: walk.blocks, expected_version: current.version } : {}),
    });
    const after = await this.spaceDocuments.get(ctx.membership, docId!);
    state.pages[pageId] = { doc_id: docId!, title, body_hash: decision === 'write' && bodiesOn ? bodyHash(after.content) : (known?.body_hash ?? bodyHash(after.content)) };
    run.counts[known && docRow ? 'pages_updated' : 'pages_created'] = (run.counts[known && docRow ? 'pages_updated' : 'pages_created'] ?? 0) + 1;
    if (!run.pages_done.includes(pageId)) run.pages_done.push(pageId);
    await persist();
    for (const child of walk.childPages) {
      const cid = normalizeNotionId(child.id);
      if (cid) await this.importPage(ctx, client, cid, here, folderId, state, run, memory, maxPages, seen, persist);
    }
  }

  private async ensureFolder(ctx: ImportContext, pageId: string, name: string, state: NotionState): Promise<string> {
    const have = state.folders[pageId];
    if (have) {
      const live = await this.db.query.spaceFolders.findFirst({ where: eq(spaceFolders.id, have), columns: { id: true } });
      if (live) return have;
    }
    const created = await this.foldersService.create(ctx.membership, state.space_id!, { name: name.slice(0, 100) });
    state.folders[pageId] = created.id;
    return created.id;
  }

  // ───── the report ─────

  private problem(run: RunState, text: string): void {
    const line = reportLine(text); // ticket #1564: one plain line, bounded, whatever a source's names held
    if (run.report.problems.length < LINES_CAP && !run.report.problems.includes(line)) run.report.problems.push(line);
  }

  private reportSchema(plan: DatabasePlan, run: RunState): void {
    const add = (list: Array<{ what: string; why: string }>, line: { what: string; why: string }) => {
      if (!list.some((l) => l.what === line.what)) list.push(line);
    };
    for (const d of plan.dropped) add(run.report.did_not_come_across, { what: `${plan.database.title}.${d.property} (${d.type})`, why: d.why });
    for (const p of plan.props) {
      if (p.how === 'static_copy') add(run.report.static_copies, { what: `${plan.database.title}.${p.notion.name} (${p.notion.type})`, why: p.lost ?? 'copied once as plain values; it does not recalculate' });
      else if (p.how !== 'dropped' && p.lost) add(run.report.did_not_come_across, { what: `${plan.database.title}.${p.notion.name} (${p.notion.type})`, why: p.lost });
    }
  }

  private finalCounts(run: RunState, memory: RunMemory): void {
    const people = memory.people.report();
    run.report.people = { seen: people.linear_people, matched: people.matched, unmatched: people.unmatched };
    run.report.cells_not_written = [...memory.cells.entries()].slice(0, CELLS_CAP).map(([key, count]) => {
      const [field, reason] = key.split('|') as [string, string];
      return { field, reason, count };
    });
    run.counts['rows'] = run.report.databases.reduce((n, d) => n + d.rows, 0);
    run.counts['databases'] = run.report.databases.length;
    run.counts['pages'] = (run.counts['pages_created'] ?? 0) + (run.counts['pages_updated'] ?? 0);
    run.counts['files_stored'] = run.report.files.stored;
    run.counts['rows_failed'] = memory.failedRows;
    run.counts['body_edits_kept'] = run.report.kept_your_edit.length;
    run.counts['fields_not_imported'] = run.report.did_not_come_across.length;
    run.counts['static_copy_fields'] = run.report.static_copies.length;
  }

  // ───── status and report ─────

  async spaceIdsOf(workspaceId: string, run: RunState): Promise<string[]> {
    const { space_id } = await this.store.read(workspaceId);
    return run.phase === 'schema' && !space_id ? [] : space_id ? [space_id] : [];
  }

  async runOf(workspaceId: string, runId: string): Promise<RunState | null> {
    const state: NotionState = await this.store.read(workspaceId);
    const run = state.runs[runId];
    if (!run) return null;
    const beat = new Date(state.lock?.run_id === runId ? state.lock.heartbeat_at : run.heartbeat_at).getTime();
    const now = this.seams.now?.() ?? Date.now();
    if (run.state === 'running' && !this.inflight.has(workspaceId) && now - beat > LOCK_STALE_MS) {
      return { ...run, state: 'failed', error: run.error ?? 'The import stopped (the server restarted or the run died). Start it again to continue from where it stopped.' };
    }
    return run;
  }

  readState(workspaceId: string): Promise<NotionState> {
    return this.store.read(workspaceId);
  }
}

export interface PageTreePreview {
  root: NtPage;
  pages: number;
  left_out: number;
  folders: number;
  tally: { mapped: number; changed: number; dropped: number };
  dropped: Array<{ page: string; type: string; where: string; block_id: string; why: string }>;
  changed: Array<{ page: string; type: string; count: number; where_first: string; how: string }>;
  files: number;
  kept_as_links: number;
  /** The calls the walk itself made: what reading this tree again costs the import. */
  api_callsEstimate: number;
}

export interface DryRun {
  plans: DatabasePlan[];
  relations: RelationPlan[];
  rowCounts: Map<string, number | null>;
  trees: PageTreePreview[];
  api_calls: number;
}
