import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { connections, databases, fields as fieldsTable, memberships, selectOptions, spaces, user as userTable } from '../db/schema';
import { env } from '../config/env';
import { ConnectionsService } from '../connections/connections.service';
import { SpacesService } from '../workspaces/spaces.service';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { RecordsService } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { CommentsService } from '../comments/comments.service';
import { ExternalIdUpsertService } from '../migration-framework/external-id-upsert.service';
import { RelationLinkerService } from '../migration-framework/relation-linker.service';
import { ImportHistoryService } from '../migration-framework/import-history.service';
import { FilesService, importedFileMaxBytes } from '../files/files.service';
import { fetchRemoteFile } from '../files/remote-file-fetch';
import { AttachmentsService } from '../attachments/attachments.service';
import { MemberMatcher } from '../integrations/linear-import-support';
import { markdownToBlocks } from '@storyos/schemas/markdown';
import type { ImportContext, ImportListItem } from '../imports/import-source';
import { errorForLog, itemRef, reportLine, reportTitle } from '../imports/report-label';
import { MondayApiError, MondayClient, isMondayNumericId, UPDATE_BATCH_ITEMS, USER_BATCH } from './monday-client';
import { FILE_FAILURE_WORDS, mondayFilePolicy } from './monday-files';
import { hasTimeOfDay, peopleIn, titleOf } from './monday-mapping';
import type { ConvertEnv, FieldPlan, PlannedOption } from './monday-mapping';
import { droppedOf, planBoard, relationSpecsOf, staticCopiesOf, subTable } from './monday-plan';
import type { BoardPlan, DroppedField, RelationSpec } from './monday-plan';
import { DEFAULT_MAX_API_CALLS } from './monday-options';
import { LOCK_STALE_MS, MondayRunStore, RUNS_KEPT } from './monday-run-store';
import type { FieldMap, MondayState, RelationMap, RunState, SpaceMap, TableMap } from './monday-run-store';
import type { MdAsset, MdBoard, MdItem, MdUpdate, MdUser } from './monday-types';
import { connectionTokenFor } from './monday-token';

/**
 * Ticket #1506 - the monday.com importer: workspaces, boards, groups, items, subitems, columns, updates and files into StoryOS in one operation,
 * safe to run again. Modelled on the ClickUp importer (ticket #1504), on the same shell (ticket #1503).
 *
 * HOW A RUN GOES (each step is checkpointed, so a run that dies resumes instead of starting over, and the result of a resumed run is the
 * result of a clean one):
 *   1. SCHEMA. What the person chose is resolved into boards (the boards of a chosen workspace, read from the account's board list), each
 *      board's groups and columns are read (one call per 25 boards), and the structure is made once: a space per monday workspace, a database
 *      per board (and one for its subitems), a field per column, a hidden unique "monday ID" field per database (the idempotency key). What was
 *      made is remembered by monday id (monday-run-store.ts), so a second run finds it and updates it. Nothing is made twice.
 *   2. ITEMS, a board at a time, one call per page (`items_page`, then `next_items_page` with the cursor monday hands back, the cursor saved
 *      after each page). Subitems come inside their parent's page. Each item is an upsert on its monday id. The page's updates (monday's word
 *      for comments) are read in batches of 25 items and written as comments with their author and time; files are copied the moment their
 *      address is read (it expires in an hour). The number read is checked against monday's own `items_count` when it gives one.
 *   3. LINKS, once every board's items exist: connect-boards and dependency columns and the parent of each subitem become real relations,
 *      set from the one real side of each.
 *
 * NOTHING IS INVITED. A person is matched to an existing member by email; anyone else is listed in the report and left empty.
 * THE TOKEN is read from the sealed connection by `connectionTokenFor` for the run and is never stored, returned or logged here, and it is
 * never sent to the file host (monday-files.ts). NO ITEM DESCRIPTION IS WRITTEN: a monday item has none (its text is in columns and updates),
 * so a re-run can never overwrite a description someone wrote in StoryOS.
 */

/** Thrown by the test seam that stands in for the server being killed: the run stops dead, with its lock and checkpoint as they are. */
export class SimulatedKill extends Error {}

export interface MondaySeams {
  /** The network (the address guard still runs on it). */
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  rateLimitFallbackMs?: number;
  budgetWindowMs?: number;
  /** Items asked for per page (production: 100). */
  pageLimit?: number;
  /** Test only: die after this many item pages (counted across the process), or after this many items written. */
  killAfterPages?: number;
  killAfterRecords?: number;
}

const FAILED_RECORDS_CAP = 25;
const CELLS_CAP = 200;
const REPORT_LINES_CAP = 300;
export const MAX_BOARDS = 100;
const PAGE_LIMIT = 100;
const MIN_PAGE_LIMIT = 5;
const BOARD_DETAIL_BATCH = 25;
const BOARD_LIST_PAGES_CAP = 100;
const RESTARTS_PER_BOARD = 2;
export const UPDATES_FILES_KEY = 'updates_files';

interface Edge {
  kind: 'rel' | 'dep' | 'parent';
  /** The board the column is on (a subitem edge: the board the subitems belong to). */
  board: string;
  columnId?: string;
  src: string;
  dst: string;
}

/** One StoryOS table (database) the importer makes: a board, or the subitems of a board. */
export interface TableSpec {
  key: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  boardId: string;
  isSub: boolean;
  fields: FieldPlan[];
}

interface RunMemory {
  /** monday item id to StoryOS record id, per table, for tables read in full by THIS process or loaded from StoryOS. */
  idMaps: Map<string, Map<string, string>>;
  /** Per board: the edges of every item, for boards read from their first page by this process. */
  edges: Map<string, Edge[]>;
  complete: Set<string>;
  idsLoaded: Set<string>;
  people: MemberMatcher;
  users: Map<string, MdUser | null>;
  cells: Map<string, number>;
  failedRecords: number;
  optionsAdded: number;
  dateTimesDropped: number;
  pageLimit: number;
  /** Tables the item belongs to, for the updates' links: monday item id to { record, board }. */
  itemRecords: Map<string, { recordId: string; board: string; table: string }>;
}

export interface ParsedItem {
  kind: 'workspace' | 'board';
  id: string;
}

/** `workspace:main`, `workspace:123`, `board:456`: the ids `list` hands out. Anything else is refused before a call is made. */
export function parseItem(raw: string): ParsedItem {
  const m = /^(workspace|board):(main|\d{1,20})$/.exec(raw.trim());
  if (!m || (m[1] === 'board' && m[2] === 'main') || (m[2] !== 'main' && !isMondayNumericId(m[2]!))) {
    // The text is NOT echoed: a person who pasted a token here must not see it come back (monday.com tokens have no shape the credential rule can match).
    throw new UnprocessableEntityException('That is not a monday.com workspace or board id. Use the ids from the list: workspace:123, workspace:main or board:456.');
  }
  return { kind: m[1] as ParsedItem['kind'], id: m[2]! };
}

/** The tables a set of plans makes: a board's table, then its subitems' table. The fields include the update-files field when updates are on. */
export function tablesOf(plans: BoardPlan[], wantUpdates: boolean): TableSpec[] {
  const out: TableSpec[] = [];
  const updatesFiles: FieldPlan = {
    key: UPDATES_FILES_KEY, label: 'Files from updates', source: 'files attached to updates', how: 'attachment', type: 'attachment', config: {}, read: () => undefined, fileColumn: UPDATES_FILES_KEY,
    mappedTo: 'file field "Files from updates" (the files attached to the item\'s updates, downloaded and stored in StoryOS)',
  };
  for (const p of plans) {
    out.push({ key: p.info.id, name: p.info.name, workspaceId: p.info.workspaceId, workspaceName: p.info.workspaceName, boardId: p.info.id, isSub: false, fields: wantUpdates ? [...p.fields, updatesFiles] : p.fields });
    if (p.sub) out.push({ key: subTable(p.info.id), name: p.sub.name, workspaceId: p.info.workspaceId, workspaceName: p.info.workspaceName, boardId: p.info.id, isSub: true, fields: wantUpdates ? [...p.sub.fields, updatesFiles] : p.sub.fields });
  }
  return out;
}

export interface DryRun {
  plans: BoardPlan[];
  boards: MdBoard[];
  api_calls: number;
  hierarchy_calls: number;
  /** One small real read of the biggest board: the points monday charged for it, to extrapolate the import's cost. null: not sampled. */
  sample: { board: string; items: number; subitems: number; points: number } | null;
  sample_note: string | null;
}

@Injectable()
export class MondayImportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(MondayImportService.name);
  /** Test seams: unset in production. */
  seams: MondaySeams = {};
  private killPages = 0;
  private killRecords = 0;
  private readonly inflight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly connectionsService: ConnectionsService,
    private readonly store: MondayRunStore,
    private readonly spacesService: SpacesService,
    private readonly databasesService: DatabasesService,
    private readonly fieldsService: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly relationsService: RelationsService,
    private readonly commentsService: CommentsService,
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
      where: and(eq(connections.workspaceId, workspaceId), eq(connections.provider, 'monday'), eq(connections.status, 'active')),
      columns: { id: true },
    });
    return Boolean(row);
  }

  private async token(workspaceId: string): Promise<string> {
    const token = await connectionTokenFor(this.db, this.connectionsService, workspaceId);
    if (!token) throw new UnprocessableEntityException('monday.com is not connected. Connect it first on the monday.com page under Settings, Integrations.');
    return token;
  }

  private client(token: string, extra: { maxCalls?: number; onCall?: (c: { calls: number; rate_limited: number; budget_pauses: number; complexity: number }) => void; sleep?: (ms: number) => Promise<void> } = {}): MondayClient {
    return new MondayClient({
      token,
      transport: this.seams.transport,
      sleep: extra.sleep ?? this.seams.sleep,
      now: this.seams.now,
      ...(this.seams.minIntervalMs !== undefined ? { minIntervalMs: this.seams.minIntervalMs } : {}),
      ...(this.seams.rateLimitFallbackMs !== undefined ? { rateLimitFallbackMs: this.seams.rateLimitFallbackMs } : {}),
      ...(this.seams.budgetWindowMs !== undefined ? { budgetWindowMs: this.seams.budgetWindowMs } : {}),
      ...(extra.maxCalls !== undefined ? { maxCalls: extra.maxCalls } : {}),
      ...(extra.onCall ? { onCall: extra.onCall } : {}),
    });
  }

  /** A monday.com failure as the person should read it: the words are the client's own (fixed set), never the other side's. */
  private asHttp(error: unknown): never {
    if (error instanceof MondayApiError) throw new UnprocessableEntityException(error.message);
    throw error;
  }

  // ───── reading (no writes) ─────

  /** Every active board the token can see (not documents, not the subitem boards), with its workspace and monday's own item count. */
  private async allBoards(api: MondayClient): Promise<Array<Pick<MdBoard, 'id' | 'name' | 'workspace' | 'items_count'>>> {
    const out: Array<Pick<MdBoard, 'id' | 'name' | 'workspace' | 'items_count'>> = [];
    for (let page = 1; page <= BOARD_LIST_PAGES_CAP; page++) {
      const got = await api.boardsPage(page);
      out.push(...got.boards);
      if (got.last) break;
    }
    return out;
  }

  /** Everything the token can see, as things to choose: workspaces and boards, with monday's own item counts. */
  async listItems(ctx: ImportContext): Promise<ImportListItem[]> {
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const boards = await this.allBoards(api);
      const byWorkspace = new Map<string, { name: string; boards: typeof boards }>();
      for (const b of boards) {
        const w = byWorkspace.get(b.workspace.id) ?? { name: b.workspace.name, boards: [] };
        w.boards.push(b);
        byWorkspace.set(b.workspace.id, w);
      }
      const sum = (bs: typeof boards) => (bs.every((b) => b.items_count !== null) ? bs.reduce((n, b) => n + (b.items_count ?? 0), 0) : null);
      const out: ImportListItem[] = [];
      for (const [id, w] of byWorkspace) {
        out.push({ id: `workspace:${id}`, name: w.name, kind: 'workspace', counts: { boards: w.boards.length, items: sum(w.boards) } });
        for (const b of w.boards) out.push({ id: `board:${b.id}`, name: `${w.name} / ${b.name}`, kind: 'board', counts: { items: b.items_count } });
      }
      return out;
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** The chosen items as board ids (the boards of a chosen workspace come from the account's board list). */
  private async boardIdsOf(api: MondayClient, items: string[]): Promise<string[]> {
    const parsed = items.map(parseItem);
    const ids = new Set<string>();
    let listing: Awaited<ReturnType<MondayImportService['allBoards']>> | null = null;
    for (const item of parsed) {
      if (item.kind === 'board') ids.add(item.id);
      else {
        listing ??= await this.allBoards(api);
        for (const b of listing) if (b.workspace.id === item.id) ids.add(b.id);
      }
    }
    return [...ids];
  }

  /** The boards in full (groups and columns), and the board each one's subitems live on. Reads the hierarchy only (no items). */
  async resolve(api: MondayClient, items: string[], wantSubitems: boolean): Promise<{ boards: MdBoard[]; subs: Map<string, MdBoard> }> {
    const ids = await this.boardIdsOf(api, items);
    if (ids.length === 0) throw new UnprocessableEntityException('What you chose holds no boards, so there is nothing to import.');
    if (ids.length > MAX_BOARDS) throw new UnprocessableEntityException(`What you chose holds ${ids.length} boards; one import takes at most ${MAX_BOARDS}. Choose fewer workspaces or boards.`);
    const boards: MdBoard[] = [];
    for (let i = 0; i < ids.length; i += BOARD_DETAIL_BATCH) boards.push(...(await api.getBoards(ids.slice(i, i + BOARD_DETAIL_BATCH))));
    const byId = new Map(boards.map((b) => [b.id, b]));
    for (const id of ids) {
      const b = byId.get(id);
      if (!b) throw new UnprocessableEntityException(`monday.com has no board ${id} that this token can read.`);
      if (b.type && b.type !== 'board') throw new UnprocessableEntityException(`"${b.name}" is a ${b.type === 'document' ? 'doc' : 'board of subitems'}, not a board, so it cannot be imported on its own.`);
    }
    const ordered = ids.map((id) => byId.get(id)!);
    const subs = new Map<string, MdBoard>();
    if (wantSubitems) {
      const subIds: Array<[string, string]> = [];
      for (const b of ordered) {
        const col = b.columns.find((c) => c.type === 'subtasks');
        const sid = Array.isArray(col?.settings['boardIds']) ? String((col!.settings['boardIds'] as unknown[])[0] ?? '') : '';
        if (sid && isMondayNumericId(sid)) subIds.push([b.id, sid]);
      }
      for (let i = 0; i < subIds.length; i += BOARD_DETAIL_BATCH) {
        const got = await api.getBoards(subIds.slice(i, i + BOARD_DETAIL_BATCH).map(([, s]) => s));
        const sBy = new Map(got.map((g) => [g.id, g]));
        for (const [main, sid] of subIds.slice(i, i + BOARD_DETAIL_BATCH)) {
          const sb = sBy.get(sid);
          if (sb) subs.set(main, sb);
        }
      }
    }
    return { boards: ordered, subs };
  }

  private plansOf(boards: MdBoard[], subs: Map<string, MdBoard>, wantSubitems: boolean): BoardPlan[] {
    const ids = new Set(boards.map((b) => b.id));
    return boards.map((b) => planBoard(b, subs.get(b.id) ?? null, ids, wantSubitems));
  }

  /** Reads the plan of each chosen board and takes ONE small sample of the biggest to measure what an item costs. Writes nothing. */
  async dryRun(ctx: ImportContext, items: string[], wantSubitems: boolean): Promise<DryRun> {
    items.forEach(parseItem);
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const { boards, subs } = await this.resolve(api, items, wantSubitems);
      const plans = this.plansOf(boards, subs, wantSubitems);
      const hierarchy = api.callCount;
      let sample: DryRun['sample'] = null;
      let note: string | null = null;
      const biggest = [...plans].sort((a, b) => (b.info.itemsCount ?? 0) - (a.info.itemsCount ?? 0))[0];
      if (biggest && (biggest.info.itemsCount ?? 1) > 0) {
        try {
          const got = await api.itemsPage(biggest.info.id, null, 10, wantSubitems);
          sample = { board: biggest.info.name, items: got.items.length, subitems: got.items.reduce((n, i) => n + i.subitems.length, 0), points: got.cost };
        } catch (e) {
          if (e instanceof MondayApiError && (e.failure === 'unauthorized' || e.failure === 'forbidden')) throw e;
          note = 'The cost of an item could not be measured (monday.com did not answer the sample read), so the complexity of the import is not estimated.';
        }
      }
      return { plans, boards, api_calls: api.callCount, hierarchy_calls: hierarchy, sample, sample_note: note };
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** What the chosen items hold now, by monday's own counts (the shell's start-time growth check). */
  async currentTotal(ctx: ImportContext, items: string[]): Promise<number | null> {
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const ids = new Set(await this.boardIdsOf(api, items));
      const listing = (await this.allBoards(api)).filter((b) => ids.has(b.id));
      return listing.length > 0 && listing.every((b) => b.items_count !== null) ? listing.reduce((n, b) => n + (b.items_count ?? 0), 0) : null;
    } catch (e) {
      return this.asHttp(e);
    }
  }

  // ───── running ─────

  /** Awaits the run that is going in this workspace (tests). */
  settled(workspaceId: string): Promise<void> | undefined {
    return this.inflight.get(workspaceId);
  }

  async start(ctx: ImportContext, items: string[], options: Record<string, string | number | boolean>): Promise<{ run_id: string; started_at: string }> {
    if (items.length === 0) throw new UnprocessableEntityException('Choose at least one workspace or board to import.');
    items.forEach(parseItem);
    await this.token(ctx.workspaceId); // refuses before anything is claimed when monday.com is not connected
    const wanted = [...new Set(items)].sort();
    const now = new Date(this.seams.now?.() ?? Date.now());

    const before = await this.store.read(ctx.workspaceId);
    // A run that stopped before it finished (a failure, a restart) for THESE items is continued, not begun again: same run id, same checkpoint.
    const resumable = Object.values(before.runs)
      .filter((r) => r.state !== 'done' && [...r.items].sort().join(',') === wanted.join(','))
      .sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const runId = resumable?.run_id ?? randomUUID();

    const claim = await this.store.claim(ctx.workspaceId, runId, now);
    if (!claim.claimed) throw new ConflictException('A monday.com import is already running in this workspace. Wait for it to finish, then start again.');

    const run: RunState = resumable
      ? { ...resumable, state: 'running', error: null, finished_at: null, heartbeat_at: now.toISOString(), options, started_by: ctx.userId }
      : {
          run_id: runId, state: 'running', items: wanted, board_ids: [], started_by: ctx.userId, options, started_at: now.toISOString(), heartbeat_at: now.toISOString(), finished_at: null, error: null,
          progress: { phase: 'schema', boards_done: [], written: {}, written_sub: {}, expected: {} }, counts: { created: 0, updated: 0 }, api_calls: 0, rate_limited: 0, complexity: 0,
          report: {
            did_not_come_across: [], static_copies: [], problems: [], boards: [], people: { seen: 0, matched: 0, unmatched: [] },
            attachments: { stored: 0, skipped_existing: 0, failed: 0, failures: [] }, comments: { created: 0, already_there: 0, skipped: 0 }, cells_not_written: [],
          },
        };
    const runs = { ...before.runs, [runId]: run };
    // A different run whose lock this one just took over is over: say so instead of leaving it "running" forever.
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

  /** Continue runs a restart interrupted: called on a timer. Never starts anything a person did not start (only a run with a stale lock). */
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
        this.log.warn(`Could not resume the monday.com import ${stale.run_id}: ${errorForLog(e)}`);
      }
    }
    return resumed;
  }

  private async execute(ctx: ImportContext, runId: string): Promise<void> {
    const ws = ctx.workspaceId;
    this.killPages = 0;
    this.killRecords = 0;
    let state = await this.store.read(ws);
    const run = state.runs[runId]!;
    const callsBefore = run.api_calls;
    const rateBefore = run.rate_limited;
    const complexityBefore = run.complexity ?? 0;
    const maxCalls = typeof run.options['max_api_calls'] === 'number' ? (run.options['max_api_calls'] as number) : DEFAULT_MAX_API_CALLS;
    const wantSubitems = run.options['subitems'] !== false;
    const wantUpdates = run.options['updates'] !== false;
    const realSleep = this.seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const sleepAlive = async (ms: number) => {
      await this.store.heartbeat(ws, runId, new Date(this.seams.now?.() ?? Date.now()));
      await realSleep(ms);
    };
    let client: MondayClient | undefined;
    const tally = () => {
      run.api_calls = callsBefore + (client?.callCount ?? 0);
      run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
      run.complexity = complexityBefore + (client?.complexitySpent ?? 0);
      if (client && client.budgetPauseCount > 0) run.counts['budget_pauses'] = client.budgetPauseCount;
    };
    const persist = async () => {
      tally();
      run.heartbeat_at = new Date(this.seams.now?.() ?? Date.now()).toISOString();
      state = { ...state, runs: { ...state.runs, [runId]: run } };
      await this.store.merge(ws, { runs: this.trim(state.runs, runId), spaces: state.spaces, tables: state.tables, relations: state.relations });
      await this.store.heartbeat(ws, runId, new Date(run.heartbeat_at));
    };
    const memory: RunMemory = {
      idMaps: new Map(), edges: new Map(), complete: new Set(), idsLoaded: new Set(), cells: new Map(), failedRecords: 0, optionsAdded: 0, dateTimesDropped: 0, users: new Map(),
      pageLimit: Math.max(MIN_PAGE_LIMIT, this.seams.pageLimit ?? PAGE_LIMIT), itemRecords: new Map(),
      people: new MemberMatcher(await this.memberDirectory(ws)),
    };
    try {
      const token = await this.token(ws);
      const api = this.client(token, { maxCalls: Math.max(0, maxCalls - callsBefore), sleep: sleepAlive });
      client = api;
      const { boards, subs } = await this.resolve(api, run.items, wantSubitems);
      run.board_ids = boards.map((b) => b.id);
      const plans = this.plansOf(boards, subs, wantSubitems);
      const tables = tablesOf(plans, wantUpdates);
      const specs = relationSpecsOf(plans);
      const prog = run.progress;

      if (prog.phase === 'schema') {
        for (const t of tables) await this.ensureStructure(ctx, t, state, run);
        prog.phase = 'records';
        await persist();
      }
      if (prog.phase === 'records') {
        await this.writeRecords(ctx, api, plans, tables, state, run, memory, persist, wantUpdates, wantSubitems);
        prog.phase = 'links';
        await persist();
      }
      await this.writeLinks(ctx, api, plans, specs, state, run, memory);
      prog.phase = 'done';
      this.finishReport(plans, tables, run, wantUpdates, wantSubitems);
      this.finalCounts(run, memory);
      run.state = 'done';
      run.finished_at = new Date().toISOString();
      await persist();
    } catch (error) {
      if (error instanceof SimulatedKill) return; // the process "died": the lock and the checkpoint stay as they are
      run.state = 'failed';
      run.finished_at = new Date().toISOString();
      run.error = error instanceof MondayApiError || error instanceof UnprocessableEntityException || error instanceof ConflictException
        ? error.message
        : 'The import stopped because of an unexpected error. Start it again to continue from where it stopped; if it stops again, the server log has the detail.';
      if (!(error instanceof MondayApiError) && !(error instanceof UnprocessableEntityException)) this.log.error(`monday.com import ${runId} failed: ${errorForLog(error)}`);
      try {
        this.finalCounts(run, memory);
        tally(); // `client` can be unset when the failure came before it was made.
        state = { ...state, runs: { ...state.runs, [runId]: run } };
        await this.store.merge(ws, { runs: this.trim(state.runs, runId), spaces: state.spaces, tables: state.tables, relations: state.relations });
      } catch (e) {
        this.log.error(`Could not save the failed state of monday.com import ${runId}: ${errorForLog(e)}`);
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

  /** Make what is missing and keep what is there. Every id comes from the run state, so a second run finds the first run's work. */
  private async ensureStructure(ctx: ImportContext, spec: TableSpec, state: MondayState, run: RunState): Promise<void> {
    const space = await this.ensureSpace(ctx, spec, state, run);
    let tm = state.tables[spec.key];
    const live = tm ? await this.db.query.databases.findFirst({ where: and(eq(databases.id, tm.database_id), isNull(databases.deletedAt)), columns: { id: true } }) : null;
    if (!tm || !live || tm.space_id !== space.space_id) {
      if (tm) this.problem(run, `The database made for "${spec.name}" was deleted, so the import made it again.`);
      const db = await this.databasesService.create(ctx.membership, { space_id: space.space_id, name: spec.name.slice(0, 100) });
      const idField = await this.createFieldFreeName(db.id, { display_name: 'monday ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true }, description: 'The monday.com item id this record was imported from. The import uses it to update this record instead of making a second one: leave it as it is.' });
      tm = { name: spec.name, space_id: space.space_id, database_id: db.id, id_field_id: idField.id, id_api_name: idField.apiName, fields: {} };
      state.tables[spec.key] = tm;
      for (const [k, r] of Object.entries(state.relations)) if (r.src_table === spec.key || r.dst_table === spec.key) delete state.relations[k];
    }
    tm.name = spec.name;
    await this.ensureFields(spec, tm, run);
  }

  private async ensureSpace(ctx: ImportContext, spec: TableSpec, state: MondayState, run: RunState): Promise<SpaceMap> {
    let sm = state.spaces[spec.workspaceId];
    const live = sm ? await this.db.query.spaces.findFirst({ where: and(eq(spaces.id, sm.space_id), isNull(spaces.deletedAt)), columns: { id: true } }) : null;
    if (!sm || !live) {
      if (sm) this.problem(run, `The space made for monday.com workspace "${spec.workspaceName}" was deleted, so the import made it again (its boards are made again too).`);
      const created = await this.spacesService.create(ctx.workspaceId, { name: spec.workspaceName.slice(0, 100) }, { userId: ctx.userId });
      if (sm) for (const [id, t] of Object.entries(state.tables)) if (t.space_id === sm.space_id) delete state.tables[id];
      sm = { name: spec.workspaceName, space_id: created.id };
      state.spaces[spec.workspaceId] = sm;
    }
    sm.name = spec.workspaceName;
    return sm;
  }

  private async ensureFields(spec: TableSpec, tm: TableMap, run: RunState): Promise<void> {
    const mapped = spec.fields.filter((f) => f.how !== 'relation' && f.how !== 'dropped');
    const knownIds = Object.values(tm.fields).map((f) => f.field_id);
    const alive = new Set(knownIds.length ? (await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, knownIds), isNull(fieldsTable.deletedAt)), columns: { id: true } })).map((r) => r.id) : []);
    const idFieldAlive = (await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.id, tm.id_field_id), isNull(fieldsTable.deletedAt)), columns: { id: true } })) !== undefined;
    if (!idFieldAlive) {
      const idField = await this.createFieldFreeName(tm.database_id, { display_name: 'monday ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true } });
      tm.id_field_id = idField.id;
      tm.id_api_name = idField.apiName;
      this.problem(run, `The "monday ID" field of "${spec.name}" was deleted, so the import made it again. Records already imported are found by it again only after this run rewrites it.`);
    }
    for (const fp of mapped) {
      let fm = tm.fields[fp.key];
      if (!fm || !alive.has(fm.field_id)) {
        if (fm) this.problem(run, `The field "${fp.label}" of "${spec.name}" was deleted, so the import made it again.`);
        const created = await this.createFieldFreeName(tm.database_id, {
          display_name: fp.label.slice(0, 100),
          type: fp.type!,
          config: fp.config,
          ...(fp.description ? { description: fp.description.slice(0, 200) } : {}),
          ...(fp.options?.length ? { options: fp.options.map((o) => ({ label: o.label, color: o.color, ...(o.category ? { category: o.category } : {}) })) } : {}),
        } as Parameters<FieldsService['create']>[1]);
        fm = { field_id: created.id, api_name: created.apiName, type: fp.type! };
        tm.fields[fp.key] = fm;
      }
      if (fp.type === 'select' || fp.type === 'multi_select' || fp.type === 'workflow') await this.syncOptions(tm.database_id, fm, fp);
    }
  }

  /** The option ids of a select field by NAME, made from what the field really has; a choice monday.com has and StoryOS lacks is added. */
  private async syncOptions(databaseId: string, fm: FieldMap, fp: FieldPlan): Promise<void> {
    const rows = await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fm.field_id) });
    const byName = new Map(rows.map((o) => [o.label, o.id]));
    for (const opt of fp.options ?? []) {
      if (byName.has(opt.label)) continue;
      byName.set(opt.label, await this.addOption(databaseId, fm.field_id, opt));
    }
    fm.options = Object.fromEntries(byName);
  }

  private async addOption(databaseId: string, fieldId: string, opt: PlannedOption): Promise<string> {
    const added = await this.fieldsService.addOption(databaseId, fieldId, { label: opt.label, color: opt.color, ...(opt.category ? { category: opt.category } : {}) } as never);
    return (added as { id: string }).id;
  }

  /** `fields.create`, retrying with " (monday.com)" when the name is taken (the system fields ID, Name, Created at, Updated at and Created by are always there). */
  private async createFieldFreeName(databaseId: string, input: Parameters<FieldsService['create']>[1]): Promise<{ id: string; apiName: string }> {
    for (let attempt = 0; ; attempt++) {
      const display_name = attempt === 0 ? input.display_name : `${input.display_name.slice(0, 80)} (monday.com${attempt > 1 ? ` ${attempt}` : ''})`;
      try {
        const created = await this.fieldsService.create(databaseId, { ...input, display_name });
        return { id: created.id, apiName: created.apiName };
      } catch (e) {
        if (attempt < 4 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) continue;
        throw e;
      }
    }
  }

  // ───── 2. the items ─────

  private async writeRecords(
    ctx: ImportContext, client: MondayClient, plans: BoardPlan[], tables: TableSpec[], state: MondayState, run: RunState, memory: RunMemory, persist: () => Promise<void>, wantUpdates: boolean, wantSubitems: boolean,
  ): Promise<void> {
    const prog = run.progress;
    const byKey = new Map(tables.map((t) => [t.key, t]));
    for (const plan of plans) {
      const boardId = plan.info.id;
      if (prog.boards_done.includes(boardId)) continue;
      const mainSpec = byKey.get(boardId)!;
      const subSpec = byKey.get(subTable(boardId)) ?? null;
      const resumedHere = prog.cursor?.board_id === boardId;
      let cursor: string | null = resumedHere ? prog.cursor!.cursor : null;
      let startedFromTop = cursor === null;
      prog.expected[boardId] = plan.info.itemsCount;
      memory.idMaps.set(boardId, new Map());
      if (subSpec) memory.idMaps.set(subSpec.key, new Map());
      if (startedFromTop) memory.edges.set(boardId, []);
      let restarts = 0;
      for (;;) {
        let got: Awaited<ReturnType<MondayClient['itemsPage']>>;
        try {
          got = await client.itemsPage(boardId, cursor, memory.pageLimit, Boolean(subSpec));
        } catch (e) {
          if (e instanceof MondayApiError && e.failure === 'too_complex' && memory.pageLimit > MIN_PAGE_LIMIT) {
            memory.pageLimit = Math.max(MIN_PAGE_LIMIT, Math.floor(memory.pageLimit / 2));
            run.counts['page_size_reductions'] = (run.counts['page_size_reductions'] ?? 0) + 1;
            continue;
          }
          if (e instanceof MondayApiError && e.failure === 'cursor_expired' && cursor !== null && restarts < RESTARTS_PER_BOARD) {
            // monday.com no longer accepts the saved cursor: read the board again from its first page. Every item is an upsert, so this
            // writes nothing twice; what changes is that the counts of this board start over.
            restarts++;
            cursor = null;
            startedFromTop = true;
            prog.written[boardId] = 0;
            prog.written_sub[boardId] = 0;
            memory.idMaps.set(boardId, new Map());
            if (subSpec) memory.idMaps.set(subSpec.key, new Map());
            memory.edges.set(boardId, []);
            run.counts['cursor_restarts'] = (run.counts['cursor_restarts'] ?? 0) + 1;
            this.problem(run, `Board "${plan.info.name}": monday.com no longer accepted the saved page cursor, so the board was read again from its first page (nothing is written twice).`);
            continue;
          }
          throw e;
        }
        this.killPages++;
        if (this.seams.killAfterPages !== undefined && this.killPages === this.seams.killAfterPages) throw new SimulatedKill('killed after a page was read');
        await this.writePage(ctx, client, plan, mainSpec, subSpec, got.items, state, run, memory, wantUpdates, wantSubitems);
        cursor = got.cursor;
        prog.cursor = cursor ? { board_id: boardId, cursor } : undefined;
        if (!cursor) {
          prog.boards_done.push(boardId);
          if (startedFromTop) memory.complete.add(boardId);
          const expected = plan.info.itemsCount;
          const read = prog.written[boardId] ?? 0;
          if (expected !== null && expected !== read) {
            this.problem(run, `Board "${plan.info.name}": monday.com says it holds ${expected} items and the import read ${read}. Check the board in monday.com (archived items are not read), then run the import again.`);
            run.counts['boards_count_mismatch'] = (run.counts['boards_count_mismatch'] ?? 0) + 1;
          }
        }
        await persist();
        if (!cursor) break;
      }
    }
  }

  /** The users of a page's people cells, read once each (a person is asked for by id, 50 to a call), so a cell can be matched by email. */
  private async loadUsers(client: MondayClient, items: MdItem[], memory: RunMemory): Promise<void> {
    const need = new Set<string>();
    const visit = (i: MdItem) => {
      for (const c of i.cells) if (c.type === 'people' || c.type === 'person') for (const id of peopleIn(c).persons) if (!memory.users.has(id) && isMondayNumericId(id)) need.add(id);
      i.subitems.forEach(visit);
    };
    items.forEach(visit);
    const ids = [...need];
    for (let i = 0; i < ids.length; i += USER_BATCH) {
      const chunk = ids.slice(i, i + USER_BATCH);
      const got = await client.getUsers(chunk);
      const by = new Map(got.map((u) => [u.id, u]));
      for (const id of chunk) memory.users.set(id, by.get(id) ?? null);
    }
  }

  private convertEnv(memory: RunMemory): ConvertEnv {
    return {
      member: (mondayId) => {
        const u = memory.users.get(mondayId);
        return memory.people.match({ name: u?.name ?? `monday.com user ${mondayId}`, email: u?.email ?? null });
      },
    };
  }

  private async writePage(
    ctx: ImportContext, client: MondayClient, plan: BoardPlan, mainSpec: TableSpec, subSpec: TableSpec | null, items: MdItem[], state: MondayState, run: RunState, memory: RunMemory, wantUpdates: boolean, wantSubitems: boolean,
  ): Promise<void> {
    const prog = run.progress;
    const boardId = plan.info.id;
    await this.loadUsers(client, items, memory);
    const env0 = this.convertEnv(memory);
    const written: Array<{ item: MdItem; recordId: string | null; table: string }> = [];
    for (const item of items) {
      const mainId = await this.writeOneItem(ctx, client, mainSpec, state.tables[mainSpec.key]!, item, run, memory, env0, boardId);
      prog.written[boardId] = (prog.written[boardId] ?? 0) + 1;
      written.push({ item, recordId: mainId, table: mainSpec.key });
      this.killRecords++;
      if (this.seams.killAfterRecords !== undefined && this.killRecords === this.seams.killAfterRecords) throw new SimulatedKill('killed part-way through a page');
      if (subSpec && wantSubitems) {
        for (const sub of item.subitems) {
          const subId = await this.writeOneItem(ctx, client, subSpec, state.tables[subSpec.key]!, sub, run, memory, env0, boardId);
          prog.written_sub[boardId] = (prog.written_sub[boardId] ?? 0) + 1;
          memory.edges.get(boardId)?.push({ kind: 'parent', board: boardId, src: sub.id, dst: item.id });
          written.push({ item: sub, recordId: subId, table: subSpec.key });
        }
      }
    }
    if (wantUpdates) await this.copyUpdates(ctx, client, written.filter((w) => w.recordId !== null).map((w) => ({ itemId: w.item.id, recordId: w.recordId!, table: w.table })), boardId, state, plan, run, memory);
  }

  private async ensureOptions(tm: TableMap, fp: FieldPlan, item: MdItem, memory: RunMemory): Promise<void> {
    if (!fp.optionsFor) return;
    const fm = tm.fields[fp.key];
    if (!fm) return;
    for (const o of fp.optionsFor(item)) {
      if (fm.options?.[o.label]) continue;
      fm.options = { ...(fm.options ?? {}), [o.label]: await this.addOption(tm.database_id, fm.field_id, o) };
      memory.optionsAdded++;
    }
  }

  private async writeOneItem(
    ctx: ImportContext, client: MondayClient, spec: TableSpec, tm: TableMap, item: MdItem, run: RunState, memory: RunMemory, convertEnv: ConvertEnv, boardId: string,
  ): Promise<string | null> {
    const values: Record<string, unknown> = { name: titleOf(item) };
    const files: Array<{ fieldId: string; fieldName: string; items: Array<{ filename: string; url: string | null; assetId: string }> }> = [];
    const edges: Edge[] = [];
    try {
      for (const fp of spec.fields) {
        const fm = tm.fields[fp.key];
        if (fp.how === 'dropped') continue;
        if (fp.how === 'relation') continue; // its links are read below: a relation is never a column destination (ticket #477)
        if (!fm) continue;
        if (fp.how === 'attachment') {
          if (fp.fileColumn && fp.fileColumn !== UPDATES_FILES_KEY) {
            const list = fileRefs(fp.read(item));
            const byId = new Map(item.assets.map((a) => [a.id, a]));
            const found = list.flatMap((r) => {
              const a = byId.get(r.assetId);
              return a ? [{ filename: a.name || r.name, url: a.public_url, assetId: a.id }] : [];
            });
            if (list.length > found.length) this.cell(memory, `${spec.name}.${fp.label}`, 'a file monday.com listed for the cell was not returned with the item', list.length - found.length);
            if (found.length) files.push({ fieldId: fm.field_id, fieldName: fp.label, items: uniqueNames(found) });
          }
          continue;
        }
        await this.ensureOptions(tm, fp, item, memory);
        const fieldEnv = fp.type === 'select' || fp.type === 'multi_select' || fp.type === 'workflow' ? { ...convertEnv, optionIds: new Map(Object.entries(fm.options ?? {})) } : convertEnv;
        const cell = fp.read(item);
        const out = fp.convert!(cell, fieldEnv);
        // An absent cell is written as an explicit clear, so a value removed in monday.com is removed here on the next run.
        values[fm.api_name] = out.value === undefined ? null : out.value;
        if (out.warning) this.cell(memory, `${spec.name}.${fp.label}`, out.warning.replace(/"[^"]*"/g, '"…"'));
        if (fp.type === 'date' && !fp.key.endsWith(':from') && !fp.key.endsWith(':to') && hasTimeOfDay(cell)) memory.dateTimesDropped++;
      }
      for (const fp of spec.fields) {
        if (fp.how !== 'relation' || !fp.relation) continue;
        const cell = fp.read(item);
        for (const dst of cell?.linked_item_ids ?? []) edges.push({ kind: fp.relation.kind === 'dependency' ? 'dep' : 'rel', board: boardId, columnId: fp.relation.columnId, src: item.id, dst });
      }

      const { id, updated } = await this.externalIdUpsert.upsert(ctx.membership, tm.database_id, tm.id_api_name, item.id, values, ctx.userId, { source: 'import' });
      memory.idMaps.get(spec.key)?.set(item.id, id);
      memory.itemRecords.set(item.id, { recordId: id, board: boardId, table: spec.key });
      run.counts[updated ? 'updated' : 'created'] = (run.counts[updated ? 'updated' : 'created'] ?? 0) + 1;
      const created = toDate(item.created_at);
      const changed = toDate(item.updated_at);
      if (created || changed) await this.importHistory.stampTimes(tm.database_id, id, { createdAt: created, updatedAt: changed });
      memory.edges.get(boardId)?.push(...edges);
      for (const f of files) await this.copyFiles(ctx, client, `${spec.name}.${f.fieldName}`, id, f.fieldId, f.items, run);
      return id;
    } catch (e) {
      if (e instanceof MondayApiError || e instanceof SimulatedKill) throw e; // a stop of the whole run is not one record's problem
      memory.failedRecords++;
      if (memory.failedRecords <= FAILED_RECORDS_CAP) this.problem(run, `The ${itemRef('item', item.name, item.id)} of "${reportTitle(spec.name)}" was not imported: ${this.safeMessage(e)}`);
      if (memory.failedRecords === FAILED_RECORDS_CAP + 1) this.problem(run, `More items were not imported; only the first ${FAILED_RECORDS_CAP} are listed. Start the import again to retry them.`);
      return null;
    }
  }

  private cell(memory: RunMemory, field: string, reason: string, n = 1): void {
    const key = `${field}|${reason}`;
    memory.cells.set(key, (memory.cells.get(key) ?? 0) + n);
  }

  private safeMessage(e: unknown): string {
    const m = e instanceof Error ? e.message : 'unexpected error';
    return m.slice(0, 200);
  }

  /** Updates (monday's comments) of up to 25 items a call, replies included, oldest first. Each is written once, keyed by its own link. */
  private async copyUpdates(
    ctx: ImportContext, client: MondayClient, targets: Array<{ itemId: string; recordId: string; table: string }>, boardId: string, state: MondayState, plan: BoardPlan, run: RunState, memory: RunMemory,
  ): Promise<void> {
    for (let i = 0; i < targets.length; i += UPDATE_BATCH_ITEMS) {
      const batch = targets.slice(i, i + UPDATE_BATCH_ITEMS);
      const all = new Map<string, MdUpdate[]>();
      let ids = batch.map((t) => t.itemId);
      for (let page = 1; ids.length > 0 && page <= 200; page++) {
        const got = await client.updatesPage(ids, page);
        for (const [id, list] of got.byItem) all.set(id, [...(all.get(id) ?? []), ...list]);
        ids = got.more;
      }
      for (const t of batch) {
        const updates = (all.get(t.itemId) ?? []).sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
        const tm = state.tables[t.table]!;
        const filesField = tm.fields[UPDATES_FILES_KEY];
        const assets: MdAsset[] = [];
        for (const u of updates) {
          await this.writeUpdate(ctx, t.recordId, boardId, t.itemId, u.id, u, false, run, memory);
          for (const r of u.replies) await this.writeUpdate(ctx, t.recordId, boardId, t.itemId, `${u.id}/replies/${r.id}`, r, true, run, memory);
          assets.push(...u.assets);
        }
        if (filesField && assets.length) {
          const named = uniqueNames(assets.filter((a, ix, arr) => arr.findIndex((b) => b.id === a.id) === ix).map((a) => ({ filename: a.name || a.id, url: a.public_url, assetId: a.id })));
          await this.copyFiles(ctx, client, `${plan.info.name}.Files from updates`, t.recordId, filesField.field_id, named, run);
        }
      }
    }
  }

  private async writeUpdate(
    ctx: ImportContext, recordId: string, boardId: string, itemId: string, key: string, u: { id: string; text: string; created_at: string | null; creator: MdUser | null }, isReply: boolean, run: RunState, memory: RunMemory,
  ): Promise<void> {
    const at = toDate(u.created_at) ?? new Date();
    const author = u.creator?.name ?? 'Unknown author';
    const memberId = u.creator ? memory.people.match({ name: author, email: u.creator.email }) : null;
    const text = u.text.trim() === '' ? '(an empty update)' : u.text;
    const body = markdownToBlocks(text);
    const header = { type: 'paragraph', content: [{ type: 'text', text: `${author} · ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC (${isReply ? 'reply, ' : ''}from monday.com)`, styles: { bold: true } }] };
    const outcome = await this.commentsService.importExternal(recordId, ctx.userId, memberId ? body : [header, ...body], at, `https://monday.com/boards/${boardId}/pulses/${itemId}/posts/${key}`, memberId, 'monday.com');
    if (outcome === 'created') run.report.comments.created++;
    else run.report.comments.already_there++;
  }

  /**
   * Copy files into StoryOS. THE ADDRESS IS READ A MOMENT AGO and lasts an hour, so a file is fetched at once; when the file host refuses an
   * address anyway, monday.com is asked for a fresh one ONCE (one more counted call) and the file is fetched again. The address is never
   * stored, and no request for a file carries the token (monday-files.ts).
   */
  private async copyFiles(
    ctx: ImportContext, client: MondayClient, label: string, recordId: string, fieldId: string, items: Array<{ filename: string; url: string | null; assetId: string }>, run: RunState,
  ): Promise<void> {
    const existing = await this.db.execute(sqlAttachments(recordId, fieldId));
    const have = new Set((existing.rows as Array<{ filename: string }>).map((r) => r.filename));
    const max = Math.min(env().ATTACHMENT_MAX_BYTES, importedFileMaxBytes());
    for (const item of items) {
      const what = `${label}: ${item.filename.slice(0, 120)}`;
      if (have.has(item.filename.slice(0, 255))) {
        run.report.attachments.skipped_existing++;
        continue;
      }
      const fail = (why: string) => {
        run.report.attachments.failed++;
        if (run.report.attachments.failures.length < REPORT_LINES_CAP) run.report.attachments.failures.push({ what, why });
      };
      const fetchOpts = { maxBytes: max, transport: this.seams.transport, sleep: this.seams.sleep, now: this.seams.now };
      let got = item.url ? await fetchRemoteFile(item.url, mondayFilePolicy, fetchOpts) : ({ ok: false, reason: 'not_found' } as const);
      if (!got.ok && (got.reason === 'unauthorized' || got.reason === 'forbidden' || got.reason === 'not_found') && isMondayNumericId(item.assetId)) {
        const fresh = await client.freshAssetUrl(item.assetId);
        if (fresh && fresh !== item.url) {
          got = await fetchRemoteFile(fresh, mondayFilePolicy, fetchOpts);
          if (got.ok) run.counts['file_addresses_refreshed'] = (run.counts['file_addresses_refreshed'] ?? 0) + 1;
        }
      }
      if (!got.ok) { fail(FILE_FAILURE_WORDS[got.reason]); continue; }
      const stored = await this.filesService.storeImportedFile(ctx.workspaceId, { filename: item.filename, body: got.body, maxBytes: max }, ctx.userId);
      if (!stored.ok) {
        fail(stored.reason === 'too_large' ? FILE_FAILURE_WORDS.too_large : stored.reason === 'type_not_allowed' ? `this kind of file is not accepted (${stored.detected})` : 'the file could not be stored');
        continue;
      }
      try {
        await this.attachmentsService.adoptImportedFile(ctx.workspaceId, recordId, fieldId, stored.id, ctx.userId, 'import');
        run.report.attachments.stored++;
        have.add(item.filename.slice(0, 255));
      } catch {
        fail('the file could not be attached');
      }
    }
  }

  // ───── 3. the links ─────

  private async idMapFor(tableKey: string, state: MondayState, memory: RunMemory, userId: string): Promise<Map<string, string>> {
    const held = memory.idMaps.get(tableKey);
    if (held && (memory.complete.has(tableKey) || memory.idsLoaded.has(tableKey))) return held;
    const tm = state.tables[tableKey]!;
    const out = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const page = await this.recordsService.query(tm.database_id, { sorts: [], limit: 200, ...(cursor ? { cursor } : {}) } as never, userId);
      for (const row of page.data) {
        const at = (row.values as Record<string, unknown>)[tm.id_api_name];
        if (typeof at === 'string') out.set(at, row.id);
      }
      cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
    } while (cursor);
    memory.idMaps.set(tableKey, out);
    memory.idsLoaded.add(tableKey); // NOT `complete`: that says the EDGES in memory are the whole board's, which a resumed run's are not
    return out;
  }

  /** The edges of every item of a board: from memory when this process read the board from its first page, else read again (a resumed run). */
  private async edgesFor(client: MondayClient, plan: BoardPlan, memory: RunMemory, run: RunState): Promise<Edge[]> {
    const id = plan.info.id;
    if (memory.complete.has(id) && memory.edges.has(id)) return memory.edges.get(id)!;
    const columns = plan.fields.filter((f) => f.how === 'relation' && f.relation).map((f) => f.relation!.columnId);
    if (columns.length === 0 && !plan.sub) { memory.edges.set(id, []); return []; }
    const edges: Edge[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      // `column_values(ids: [])` would mean every column, so a board with no relation column asks for its always-present `name` column.
      const got: Awaited<ReturnType<MondayClient['edgesPage']>> = await client.edgesPage(id, cursor, memory.pageLimit, columns.length ? columns : ['name']);
      pages++;
      for (const item of got.items) {
        for (const c of item.cells) for (const dst of c.linked_item_ids ?? []) edges.push({ kind: plan.fields.find((f) => f.relation?.columnId === c.id)?.relation?.kind === 'dependency' ? 'dep' : 'rel', board: id, columnId: c.id, src: item.id, dst });
        if (plan.sub) for (const s of item.subitems) edges.push({ kind: 'parent', board: id, src: s.id, dst: item.id });
      }
      cursor = got.cursor;
    } while (cursor);
    memory.edges.set(id, edges);
    run.counts['link_pages_reread'] = (run.counts['link_pages_reread'] ?? 0) + pages;
    return edges;
  }

  private async writeLinks(ctx: ImportContext, client: MondayClient, plans: BoardPlan[], specs: RelationSpec[], state: MondayState, run: RunState, memory: RunMemory): Promise<void> {
    const tableKeys = new Set<string>();
    for (const p of plans) { tableKeys.add(p.info.id); if (p.sub) tableKeys.add(subTable(p.info.id)); }
    const index = new Map<string, { table: string; recordId: string }>();
    for (const key of tableKeys) for (const [itemId, recordId] of await this.idMapFor(key, state, memory, ctx.userId)) index.set(itemId, { table: key, recordId });

    const byColumn = new Map<string, Array<{ spec: RelationSpec; flip: boolean }>>();
    for (const s of specs) for (const c of s.columns) byColumn.set(`${c.board}:${c.columnId}`, [...(byColumn.get(`${c.board}:${c.columnId}`) ?? []), { spec: s, flip: c.flip }]);
    const parentSpec = new Map(specs.filter((s) => s.kind === 'parent').map((s) => [s.srcTable, s]));

    const groups = new Map<string, { spec: RelationSpec; links: Map<string, Set<string>> }>();
    for (const s of specs) groups.set(s.key, { spec: s, links: new Map() });
    const unresolved = new Map<string, number>();
    const miss = (label: string) => unresolved.set(label, (unresolved.get(label) ?? 0) + 1);
    for (const p of plans) {
      for (const e of await this.edgesFor(client, p, memory, run)) {
        const from = index.get(e.src);
        const to = index.get(e.dst);
        if (!from || !to) { miss(e.kind === 'parent' ? 'subitem parent' : e.kind === 'dep' ? 'dependency' : 'connected-board'); continue; }
        let spec: RelationSpec | undefined;
        let flip = false;
        if (e.kind === 'parent') spec = parentSpec.get(from.table);
        else {
          const candidates = byColumn.get(`${e.board}:${e.columnId}`) ?? [];
          const hit = candidates.find((c) => (c.flip ? c.spec.srcTable : c.spec.dstTable) === to.table);
          spec = hit?.spec;
          flip = hit?.flip ?? false;
        }
        if (!spec) { miss('link to an item of a board that is not part of this import'); continue; }
        const [src, dst] = flip ? [e.dst, e.src] : [e.src, e.dst];
        const g = groups.get(spec.key)!;
        g.links.set(src, (g.links.get(src) ?? new Set()).add(dst));
      }
    }
    // A relation an earlier run made whose links are gone from monday.com is cleared, not left stale.
    for (const [key, r] of Object.entries(state.relations)) {
      if (groups.has(key) || !tableKeys.has(r.src_table) || !tableKeys.has(r.dst_table)) continue;
      groups.set(key, { spec: { key, kind: r.kind as RelationSpec['kind'], srcTable: r.src_table, dstTable: r.dst_table, nameA: '', nameB: '', cardinality: 'many_to_many', label: r.label, columns: [] }, links: new Map() });
    }

    for (const { spec, links } of groups.values()) {
      if (links.size === 0 && !state.relations[spec.key]) continue; // nothing to link and nothing made before: no relation is made for nothing
      const made = await this.ensureRelation(ctx, spec, state, run);
      const rm = state.relations[spec.key];
      if (!rm) continue;
      const srcDb = state.tables[spec.srcTable]!.database_id;
      const fromIds = memory.idMaps.get(spec.srcTable) ?? new Map<string, string>();
      for (const [itemId, recordId] of fromIds) {
        const wanted: string[] = [];
        for (const t of links.get(itemId) ?? []) {
          const target = index.get(t)?.recordId;
          if (target) wanted.push(target);
        }
        if (made && wanted.length === 0) continue;
        const warning = await this.relationLinker.set(ctx.workspaceId, srcDb, recordId, rm.src_field_id, wanted, ctx.userId);
        if (warning) this.problem(run, `Links of ${spec.label} on a record were not set: ${warning}`);
        else run.counts['links'] = (run.counts['links'] ?? 0) + wanted.length;
      }
    }
    for (const [what, n] of unresolved) this.problem(run, `${n} ${what} link(s) point at items that were not imported (on a board you did not choose, archived, or deleted), so they were left out.`);
  }

  /** Make the relation for a group of links if it is not there. Returns true when it was made in this call. */
  private async ensureRelation(ctx: ImportContext, spec: RelationSpec, state: MondayState, run: RunState): Promise<boolean> {
    const existing = state.relations[spec.key];
    if (existing) {
      const alive = await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, [existing.src_field_id, existing.dst_field_id]), isNull(fieldsTable.deletedAt)), columns: { id: true } });
      if (alive.length === 2) return false;
      this.problem(run, `A relation field made for ${existing.label} was deleted, so the import made the relation again.`);
    }
    if (!spec.nameA) return false; // nothing to name it: an old relation with no links this run
    const a = state.tables[spec.srcTable]!;
    const b = state.tables[spec.dstTable]!;
    let nameA = spec.nameA;
    let nameB = spec.nameB;
    for (let attempt = 0; ; attempt++) {
      try {
        const created = await this.relationsService.create(ctx.membership, { database_a_id: a.database_id, database_b_id: b.database_id, cardinality: spec.cardinality, field_a_name: nameA, field_b_name: nameB });
        const rm: RelationMap = { relation_id: created.id, kind: spec.kind, src_table: spec.srcTable, dst_table: spec.dstTable, src_field_id: created.field_a.id, dst_field_id: created.field_b.id, label: spec.label };
        state.relations[spec.key] = rm;
        run.counts['relations_made'] = (run.counts['relations_made'] ?? 0) + 1;
        return true;
      } catch (e) {
        if (attempt < 3 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) {
          nameA = `${spec.nameA.slice(0, 80)} (monday.com${attempt ? ` ${attempt + 1}` : ''})`;
          nameB = `${spec.nameB.slice(0, 80)} (monday.com${attempt ? ` ${attempt + 1}` : ''}${a.database_id === b.database_id ? ', reverse' : ''})`;
          continue;
        }
        throw e;
      }
    }
  }

  // ───── the report ─────

  private problem(run: RunState, text: string): void {
    const line = reportLine(text); // ticket #1564: one plain line, bounded, whatever a source's names held
    if (run.report.problems.length < REPORT_LINES_CAP && !run.report.problems.includes(line)) run.report.problems.push(line);
  }

  private finishReport(plans: BoardPlan[], tables: TableSpec[], run: RunState, wantUpdates: boolean, wantSubitems: boolean): void {
    const add = (list: Array<{ what: string; why: string }>, line: { what: string; why: string }) => {
      if (!list.some((l) => l.what === line.what)) list.push(line);
    };
    const dropped: DroppedField[] = droppedOf(plans);
    for (const d of dropped) add(run.report.did_not_come_across, { what: `${d.table} / ${d.field} (${d.source})`, why: d.why });
    for (const s of staticCopiesOf(plans)) add(run.report.static_copies, { what: `${s.table} / ${s.field} (${s.source})`, why: 'it does not recalculate in StoryOS' });
    for (const t of tables) for (const fp of t.fields) if (fp.how !== 'dropped' && fp.how !== 'static_copy' && fp.lost) add(run.report.did_not_come_across, { what: `${t.name} / ${fp.label} (${fp.source})`, why: fp.lost });
    for (const p of plans) {
      for (const a of p.archived) add(run.report.did_not_come_across, { what: `${p.info.name} / ${a} (archived column)`, why: 'monday.com marks the column archived, so it is not imported' });
      if (p.subitemsUnreachable) add(run.report.did_not_come_across, { what: `${p.info.name} / subitems`, why: 'monday.com did not say which board holds the subitems, so they could not be read' });
    }
    run.report.boards = plans.map((p) => ({ workspace: p.info.workspaceName, board: p.info.name, items: run.progress.written[p.info.id] ?? 0, subitems: run.progress.written_sub[p.info.id] ?? 0, monday_count: p.info.itemsCount }));
    if (!wantUpdates) add(run.report.did_not_come_across, { what: 'Updates (comments) and their replies', why: 'the import was started with updates switched off' });
    if (!wantSubitems) add(run.report.did_not_come_across, { what: 'Subitems', why: 'the import was started with subitems switched off' });
  }

  private finalCounts(run: RunState, memory: RunMemory): void {
    const people = memory.people.report();
    run.report.people = { seen: people.linear_people, matched: people.matched, unmatched: people.unmatched };
    run.report.cells_not_written = [...memory.cells.entries()].slice(0, CELLS_CAP).map(([key, count]) => {
      const [field, reason] = key.split('|') as [string, string];
      return { field, reason, count };
    });
    let items = 0;
    for (const n of Object.values(run.progress.written)) items += n;
    let sub = 0;
    for (const n of Object.values(run.progress.written_sub)) sub += n;
    run.counts['items'] = items;
    run.counts['subitems'] = sub;
    run.counts['boards'] = run.board_ids.length;
    run.counts['attachments'] = run.report.attachments.stored;
    run.counts['comments'] = run.report.comments.created;
    run.counts['items_failed'] = memory.failedRecords;
    run.counts['options_added_while_reading'] = memory.optionsAdded;
    run.counts['fields_not_imported'] = run.report.did_not_come_across.length;
    run.counts['static_copy_fields'] = run.report.static_copies.length;
    if (memory.dateTimesDropped > 0) run.counts['dates_with_a_time_cut_to_the_day'] = memory.dateTimesDropped;
  }

  // ───── status and report ─────

  /** The StoryOS space ids this run's boards were written into, in the run's board order, once each (ticket #1558's `detail.spaces`). */
  async spaceIdsOf(workspaceId: string, run: RunState): Promise<string[]> {
    const { tables } = await this.store.read(workspaceId);
    return [...new Set(run.board_ids.map((id) => tables[id]?.space_id).filter((id): id is string => Boolean(id)))];
  }

  async runOf(workspaceId: string, runId: string): Promise<RunState | null> {
    const state: MondayState = await this.store.read(workspaceId);
    const run = state.runs[runId];
    if (!run) return null;
    // A run still marked running whose heartbeat stopped, with nothing going in this process, died: say so rather than "running" forever.
    const beat = new Date(state.lock?.run_id === runId ? state.lock.heartbeat_at : run.heartbeat_at).getTime();
    const now = this.seams.now?.() ?? Date.now();
    if (run.state === 'running' && !this.inflight.has(workspaceId) && now - beat > LOCK_STALE_MS) {
      return { ...run, state: 'failed', error: run.error ?? 'The import stopped (the server restarted or the run died). Start it again to continue from where it stopped.' };
    }
    return run;
  }

  /** Test helper: the whole stored state. */
  readState(workspaceId: string): Promise<MondayState> {
    return this.store.read(workspaceId);
  }
}

const toDate = (iso: string | null): Date | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** The files a `file` cell names: `{ files: [{ assetId, name }] }`. */
function fileRefs(cell: { value: unknown } | undefined): Array<{ assetId: string; name: string }> {
  const v = cell?.value;
  const list = v && typeof v === 'object' && Array.isArray((v as { files?: unknown }).files) ? ((v as { files: unknown[] }).files) : [];
  const out: Array<{ assetId: string; name: string }> = [];
  for (const f of list) {
    if (!f || typeof f !== 'object') continue;
    const o = f as Record<string, unknown>;
    const id = typeof o['assetId'] === 'number' || typeof o['assetId'] === 'string' ? String(o['assetId']) : null;
    if (id) out.push({ assetId: id, name: typeof o['name'] === 'string' ? o['name'] : 'file' });
  }
  return out;
}

/** Two files of one item with the same name both come across: the later ones get " (2)", " (3)", so none is skipped as "already there". */
function uniqueNames<T extends { filename: string }>(items: T[]): T[] {
  const seen = new Map<string, number>();
  return items.map((i) => {
    const n = (seen.get(i.filename) ?? 0) + 1;
    seen.set(i.filename, n);
    if (n === 1) return i;
    const dot = i.filename.lastIndexOf('.');
    const name = dot > 0 ? `${i.filename.slice(0, dot)} (${n})${i.filename.slice(dot)}` : `${i.filename} (${n})`;
    return { ...i, filename: name };
  });
}

const sqlAttachments = (recordId: string, fieldId: string) => sql`SELECT filename FROM attachments WHERE record_id = ${recordId} AND field_id = ${fieldId}`;
