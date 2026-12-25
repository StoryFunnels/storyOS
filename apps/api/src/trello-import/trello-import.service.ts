import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, fields as fieldsTable, memberships, selectOptions, spaces, user as userTable } from '../db/schema';
import { env } from '../config/env';
import { ConnectionsService } from '../connections/connections.service';
import { SpacesService } from '../workspaces/spaces.service';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { RecordsService } from '../records/records.service';
import { DocumentsService } from '../documents/documents.service';
import { CommentsService } from '../comments/comments.service';
import { ExternalIdUpsertService } from '../migration-framework/external-id-upsert.service';
import { ImportHistoryService } from '../migration-framework/import-history.service';
import { FilesService, importedFileMaxBytes } from '../files/files.service';
import { AttachmentsService } from '../attachments/attachments.service';
import { MemberMatcher } from '../integrations/linear-import-support';
import { canonicalJson } from '../agents/agent-contract.logic';
import { markdownToBlocks } from '@storyos/schemas/markdown';
import type { ImportContext, ImportListItem } from '../imports/import-source';
import { errorForLog, itemRef, reportLine, reportTitle, titleOrId } from '../imports/report-label';
import { isTrelloId, TrelloApiError, TrelloClient } from './trello-client';
import { FILE_FAILURE_WORDS } from './trello-files';
import { bodyBlocks, createdAtOfId, NOT_IMPORTED, titleOf, trelloDate } from './trello-mapping';
import type { ConvertEnv, FieldPlan, PlannedOption } from './trello-mapping';
import { droppedOf, orderBoards, planBoard } from './trello-plan';
import type { BoardInfo, BoardPlan, DroppedField } from './trello-plan';
import { DEFAULT_MAX_API_CALLS } from './trello-options';
import { LOCK_STALE_MS, RUNS_KEPT, TrelloRunStore } from './trello-run-store';
import type { BoardMap, FieldMap, RunState, SpaceMap, TrelloState } from './trello-run-store';
import { connectionFor } from './trello-token';
import type { TrCard } from './trello-types';

/**
 * Ticket #1490 - the Trello importer: boards, lists, cards and what hangs off them into StoryOS in one operation, safe to run again. The same
 * shape as the Asana importer (ticket #1505), with the same checkpointing: a run that dies resumes instead of starting over.
 *   1. SCHEMA. What the person chose is resolved into boards; each board's lists, labels, members and custom fields are read, and the structure
 *      is made once: a space per Trello Workspace (a personal board goes to a space called "Trello"), a database per board, a field per property,
 *      a hidden unique "Trello ID" field (the idempotency key: the card id) and a hidden "Trello body hash" field (see writeBody).
 *   2. CARDS, a page at a time by the `before` marker, with checklists, attachments and custom field values in the same call. Each card is
 *      written with the files that belong to it. Then the board's COMMENTS, a thousand to a page.
 * NOBODY IS INVITED. THE KEY AND TOKEN are read from the sealed connection for the run, never stored, returned or logged, never sent anywhere
 * but Trello's own hosts (trello-files.ts), and the connection is DELETED when the run ends (`endRun`).
 */

export class SimulatedKill extends Error {}

export interface TrelloSeams {
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  rateLimitFallbackMs?: number;
  /** Test only: cards per page (Trello allows 1 to 1000; the importer asks for 200). */
  cardPageSize?: number;
  /** Test only: die after this many card pages (counted across the process), or after this many cards written. */
  killAfterPages?: number;
  killAfterRecords?: number;
}

const FAILED_CARDS_CAP = 25;
const CELLS_CAP = 200;
const REPORT_LINES_CAP = 300;
const MAX_PAGES = 5000;
export const MAX_BOARDS = 50;
const EMPTY_BODY = 'none';

export const bodyHash = (content: unknown): string =>
  content === null || content === undefined || (Array.isArray(content) && content.length === 0) ? EMPTY_BODY : createHash('sha256').update(canonicalJson(content)).digest('hex');

export interface ParsedItem {
  kind: 'board' | 'workspace';
  id: string;
}

/** `board:<id>` and `workspace:<id>`: the ids `list` hands out. Anything else is refused before a call is made. */
export function parseItem(raw: string): ParsedItem {
  const m = /^(board|workspace):([0-9a-f]{24})$/.exec(raw.trim());
  if (!m || !isTrelloId(m[2]!)) throw new UnprocessableEntityException(`"${raw.slice(0, 40)}" is not a Trello board or workspace id. Use the ids from the list: board:<id> or workspace:<id>.`);
  return { kind: m[1] as ParsedItem['kind'], id: m[2]! };
}

interface RunMemory {
  people: MemberMatcher;
  cells: Map<string, number>;
  failedCards: number;
  optionsAdded: number;
  /** Per board, the card id to {record id, stored body hash}: what the database holds already. */
  known: Map<string, Map<string, { id: string; hash: string | null }>>;
}

@Injectable()
export class TrelloImportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(TrelloImportService.name);
  /** Test seams: unset in production. */
  seams: TrelloSeams = {};
  private killPages = 0;
  private killRecords = 0;
  private readonly inflight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly connectionsService: ConnectionsService,
    private readonly store: TrelloRunStore,
    private readonly spacesService: SpacesService,
    private readonly databasesService: DatabasesService,
    private readonly fieldsService: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly documentsService: DocumentsService,
    private readonly commentsService: CommentsService,
    private readonly externalIdUpsert: ExternalIdUpsertService,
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
    return (await connectionFor(this.db, this.connectionsService, workspaceId).catch(() => null)) !== null;
  }

  private async credential(workspaceId: string) {
    const c = await connectionFor(this.db, this.connectionsService, workspaceId);
    if (!c) throw new UnprocessableEntityException('Trello is not connected. Connect it first on the Trello page under Settings, Integrations (you need your own Trello API key and token).');
    return c;
  }

  private client(auth: { api_key: string; token: string }, extra: { maxCalls?: number; sleep?: (ms: number) => Promise<void> } = {}): TrelloClient {
    return new TrelloClient({
      auth,
      transport: this.seams.transport,
      sleep: extra.sleep ?? this.seams.sleep,
      now: this.seams.now,
      ...(this.seams.minIntervalMs !== undefined ? { minIntervalMs: this.seams.minIntervalMs } : {}),
      ...(this.seams.rateLimitFallbackMs !== undefined ? { rateLimitFallbackMs: this.seams.rateLimitFallbackMs } : {}),
      ...(this.seams.cardPageSize !== undefined ? { cardPageSize: this.seams.cardPageSize } : {}),
      ...(extra.maxCalls !== undefined ? { maxCalls: extra.maxCalls } : {}),
    });
  }

  /** A Trello failure as the person should read it: the words are the client's own (a fixed set), never the other side's. */
  private asHttp(error: unknown): never {
    if (error instanceof TrelloApiError) throw new UnprocessableEntityException(error.message);
    throw error;
  }

  // ───── reading (no writes) ─────

  /** Everything the token can see, as things to choose: Trello Workspaces and boards. No card is counted (that costs calls; the preview does it). */
  async listItems(ctx: ImportContext): Promise<ImportListItem[]> {
    const { auth } = await this.credential(ctx.workspaceId);
    const api = this.client(auth);
    try {
      const orgs = await api.getMyOrganizations();
      const boards = await api.getMyBoards();
      const orgName = new Map(orgs.map((o) => [o.id, o.name]));
      const out: ImportListItem[] = [];
      for (const o of orgs) out.push({ id: `workspace:${o.id}`, name: o.name, kind: 'workspace', counts: { boards: boards.filter((b) => b.orgId === o.id).length, cards: null } });
      for (const b of boards) out.push({ id: `board:${b.id}`, name: `${b.orgId ? (orgName.get(b.orgId) ?? 'Trello workspace') : 'Personal'} / ${b.name}`, kind: 'board', counts: { cards: null } });
      return out;
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** The boards the chosen items are, as ids in a stable order (oldest first). Reads the hierarchy only. */
  private async resolveBoards(client: TrelloClient, items: string[]): Promise<string[]> {
    const ids = new Set<string>();
    for (const item of items.map(parseItem)) {
      if (item.kind === 'workspace') for (const b of await client.getOrganizationBoards(item.id)) ids.add(b.id);
      else ids.add(item.id);
    }
    if (ids.size === 0) throw new UnprocessableEntityException('What you chose holds no boards, so there is nothing to import.');
    if (ids.size > MAX_BOARDS) throw new UnprocessableEntityException(`What you chose holds ${ids.size} boards; one import takes at most ${MAX_BOARDS}. Choose fewer workspaces.`);
    return orderBoards([...ids].map((id) => ({ id }))).map((b) => b.id);
  }

  /** Each board read for planning: itself, its lists, labels, members and custom fields, and Trello's own index of its cards. */
  private async loadInfos(client: TrelloClient, ids: string[], includeArchived: boolean): Promise<BoardInfo[]> {
    const out: BoardInfo[] = [];
    for (const id of ids) {
      const board = await client.getBoard(id);
      const lists = await client.getLists(id);
      const labels = await client.getLabels(id);
      const members = await client.getMembers(id);
      const customFields = await client.getCustomFields(id);
      const closedLists = new Set(lists.filter((l) => l.closed).map((l) => l.id));
      let cardCount = 0;
      let archivedCards = 0;
      let cardsInArchivedLists = 0;
      let attachmentsBadge = 0;
      let commentsBadge = 0;
      let before: string | null = null;
      for (let pages = 0; pages < MAX_PAGES; pages++) {
        const page = await client.getCardIndexPage(id, before);
        for (const c of page.items) {
          const inClosedList = c.idList !== null && closedLists.has(c.idList);
          if (c.closed) archivedCards++;
          else if (inClosedList) cardsInArchivedLists++;
          if (includeArchived || (!c.closed && !inClosedList)) {
            cardCount++;
            attachmentsBadge += c.attachments;
            commentsBadge += c.comments;
          }
        }
        if (!page.next || page.next === before) break;
        before = page.next;
      }
      out.push({ board, lists, labels, members, customFields, cardCount, archivedCards, cardsInArchivedLists, attachmentsBadge, commentsBadge });
    }
    return out;
  }

  /** Reads the plan of each chosen board. Writes nothing. */
  async dryRun(ctx: ImportContext, items: string[], includeArchived: boolean): Promise<{ plans: BoardPlan[]; api_calls: number }> {
    items.forEach(parseItem);
    const { auth } = await this.credential(ctx.workspaceId);
    const api = this.client(auth);
    try {
      const ids = await this.resolveBoards(api, items);
      const plans = (await this.loadInfos(api, ids, includeArchived)).map((i) => planBoard(i, includeArchived));
      return { plans, api_calls: api.callCount };
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** What the chosen items hold now, by Trello's own index (the shell's start-time growth check). */
  async currentTotal(ctx: ImportContext, items: string[], includeArchived: boolean): Promise<number | null> {
    const { auth } = await this.credential(ctx.workspaceId);
    const api = this.client(auth);
    try {
      let total = 0;
      for (const id of await this.resolveBoards(api, items)) {
        const closedLists = new Set((await api.getLists(id)).filter((l) => l.closed).map((l) => l.id));
        let before: string | null = null;
        for (let pages = 0; pages < MAX_PAGES; pages++) {
          const page = await api.getCardIndexPage(id, before);
          for (const c of page.items) if (includeArchived || (!c.closed && !(c.idList !== null && closedLists.has(c.idList)))) total++;
          if (!page.next || page.next === before) break;
          before = page.next;
        }
      }
      return total;
    } catch (e) {
      return this.asHttp(e);
    }
  }

  // ───── running ─────

  settled(workspaceId: string): Promise<void> | undefined {
    return this.inflight.get(workspaceId);
  }

  async start(ctx: ImportContext, items: string[], options: Record<string, string | number | boolean>): Promise<{ run_id: string; started_at: string }> {
    if (items.length === 0) throw new UnprocessableEntityException('Choose at least one board or workspace to import.');
    items.forEach(parseItem);
    await this.credential(ctx.workspaceId);
    const wanted = [...new Set(items)].sort();
    const now = new Date(this.seams.now?.() ?? Date.now());

    const before = await this.store.read(ctx.workspaceId);
    const resumable = Object.values(before.runs)
      .filter((r) => r.state !== 'done' && [...r.items].sort().join(',') === wanted.join(','))
      .sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const runId = resumable?.run_id ?? randomUUID();

    const claim = await this.store.claim(ctx.workspaceId, runId, now);
    if (!claim.claimed) throw new ConflictException('A Trello import is already running in this workspace. Wait for it to finish, then start again.');

    const run: RunState = resumable
      ? { ...resumable, state: 'running', error: null, finished_at: null, credential_deleted: false, heartbeat_at: now.toISOString(), options, started_by: ctx.userId }
      : {
          run_id: runId, state: 'running', items: wanted, board_ids: [], started_by: ctx.userId, options, started_at: now.toISOString(), heartbeat_at: now.toISOString(), finished_at: null, error: null, credential_deleted: false,
          progress: { phase: 'schema', boards_done: [], written: {}, seen: {}, checklists: {}, checklist_items: {}, expected: {} }, counts: { created: 0, updated: 0 }, api_calls: 0, rate_limited: 0,
          report: {
            did_not_come_across: [], problems: [], boards: [], people: { seen: 0, matched: 0, unmatched: [] },
            attachments: { stored: 0, skipped_existing: 0, failed: 0, links_kept: 0, links_by_board: {}, failures: [] }, comments: { created: 0, already_there: 0, skipped: 0 }, kept_your_edit: [], cells_not_written: [],
            totals: { lists: 0, labels: 0, checklists: 0, checklist_items: 0, custom_fields: 0 },
          },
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
        this.log.warn(`Could not resume the Trello import ${stale.run_id}: ${errorForLog(e)}`);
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
    const maxCalls = typeof run.options['max_api_calls'] === 'number' ? (run.options['max_api_calls'] as number) : DEFAULT_MAX_API_CALLS;
    const realSleep = this.seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const sleepAlive = async (ms: number) => {
      await this.store.heartbeat(ws, runId, new Date(this.seams.now?.() ?? Date.now()));
      await realSleep(ms);
    };
    let client: TrelloClient | undefined;
    let connectionId: string | null = null;
    const save = async () => {
      run.api_calls = callsBefore + (client?.callCount ?? 0);
      run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
      state = { ...state, runs: { ...state.runs, [runId]: run } };
      await this.store.merge(ws, { runs: this.trim(state.runs, runId), spaces: state.spaces, boards: state.boards });
    };
    const persist = async () => {
      run.heartbeat_at = new Date(this.seams.now?.() ?? Date.now()).toISOString();
      await save();
      await this.store.heartbeat(ws, runId, new Date(run.heartbeat_at));
    };
    const memory: RunMemory = { cells: new Map(), failedCards: 0, optionsAdded: 0, known: new Map(), people: new MemberMatcher(await this.memberDirectory(ws)) };
    const includeArchived = run.options['archived'] === true;
    try {
      const cred = await this.credential(ws);
      connectionId = cred.id;
      const api = this.client(cred.auth, { maxCalls: Math.max(0, maxCalls - callsBefore), sleep: sleepAlive });
      client = api;
      const ids = await this.resolveBoards(api, run.items);
      run.board_ids = ids;
      const plans = (await this.loadInfos(api, ids, includeArchived)).map((i) => planBoard(i, includeArchived));
      const prog = run.progress;
      for (const p of plans) prog.expected[p.info.board.id] = p.info.cardCount;

      if (prog.phase === 'schema') {
        for (const plan of plans) await this.ensureStructure(ctx, plan, state, run);
        prog.phase = 'records';
        await persist();
      }
      if (prog.phase === 'records') {
        await this.writeBoards(ctx, api, plans, state, run, memory, persist, includeArchived);
        prog.phase = 'done';
      }
      this.finishReport(plans, run, includeArchived);
      this.finalCounts(run, memory);
      run.state = 'done';
      run.finished_at = new Date().toISOString();
      await this.endRun(ws, connectionId, run);
      await persist();
    } catch (error) {
      if (error instanceof SimulatedKill) return;
      run.state = 'failed';
      run.finished_at = new Date().toISOString();
      run.error = error instanceof TrelloApiError || error instanceof UnprocessableEntityException || error instanceof ConflictException
        ? error.message
        : 'The import stopped because of an unexpected error. Connect Trello again and start the import again to continue from where it stopped; if it stops again, the server log has the detail.';
      if (!(error instanceof TrelloApiError) && !(error instanceof UnprocessableEntityException)) this.log.error(`Trello import ${runId} failed: ${errorForLog(error)}`);
      try {
        this.finalCounts(run, memory);
        await this.endRun(ws, connectionId, run);
        await save();
      } catch (e) {
        this.log.error(`Could not save the failed state of Trello import ${runId}: ${errorForLog(e)}`);
      }
    }
    await this.store.release(ws, runId);
  }

  /**
   * THE END OF A RUN: the connection that held the person's key and token is DELETED, whatever the outcome (done, or stopped with an error,
   * including the call limit and repeated refusals). Only a killed process does not get here (the run is resumed with the same sealed credential).
   */
  private async endRun(workspaceId: string, connectionId: string | null, run: RunState): Promise<void> {
    if (!connectionId) { run.credential_deleted = false; return; }
    try {
      await this.connectionsService.remove(workspaceId, connectionId);
      run.credential_deleted = true;
    } catch (e) {
      run.credential_deleted = false;
      this.problem(run, 'The Trello key and token could not be deleted automatically. Delete the Trello connection on the Trello page under Settings, Integrations, and revoke the token in Trello.');
      this.log.error(`Could not delete the Trello connection after import ${run.run_id}: ${errorForLog(e)}`);
    }
  }

  private async memberDirectory(workspaceId: string) {
    return this.db
      .select({ id: userTable.id, email: userTable.email })
      .from(memberships)
      .innerJoin(userTable, eq(userTable.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active')));
  }

  // ───── 1. the structure ─────

  private async ensureStructure(ctx: ImportContext, plan: BoardPlan, state: TrelloState, run: RunState): Promise<void> {
    const info = plan.info;
    const space = await this.ensureSpace(ctx, plan, state, run);
    let bm = state.boards[info.board.id];
    const live = bm ? await this.db.query.databases.findFirst({ where: and(eq(databases.id, bm.database_id), isNull(databases.deletedAt)), columns: { id: true } }) : null;
    if (!bm || !live || bm.space_id !== space.space_id) {
      if (bm) this.problem(run, `The database made for board "${info.board.name}" was deleted, so the import made it again.`);
      const db = await this.databasesService.create(ctx.membership, {
        space_id: space.space_id,
        name: info.board.name.slice(0, 100),
        ...(info.board.desc.trim() ? { description: info.board.desc.replace(/\s+/g, ' ').trim().slice(0, 200) } : {}),
      } as Parameters<DatabasesService['create']>[1]);
      const idField = await this.createFieldFreeName(db.id, { display_name: 'Trello ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true }, description: 'The Trello card id this record was imported from. The import uses it to update this record instead of making a second one: leave it as it is.' });
      const hashField = await this.createFieldFreeName(db.id, { display_name: 'Trello body hash', type: 'text', config: { entity_hidden: true }, description: 'What the import last wrote into this record\'s description, so a later import leaves a description you edited alone. Leave it as it is.' });
      bm = { name: info.board.name, space_id: space.space_id, database_id: db.id, id_field_id: idField.id, id_api_name: idField.apiName, hash_field_id: hashField.id, hash_api_name: hashField.apiName, fields: {} };
      state.boards[info.board.id] = bm;
    }
    bm.name = info.board.name;
    await this.ensureFields(plan, bm, run);
  }

  private async ensureSpace(ctx: ImportContext, plan: BoardPlan, state: TrelloState, run: RunState): Promise<SpaceMap> {
    let sm = state.spaces[plan.spaceKey];
    const live = sm ? await this.db.query.spaces.findFirst({ where: and(eq(spaces.id, sm.space_id), isNull(spaces.deletedAt)), columns: { id: true } }) : null;
    if (!sm || !live) {
      if (sm) this.problem(run, `The space made for Trello workspace "${plan.spaceName}" was deleted, so the import made it again (its boards are made again too).`);
      const created = await this.spacesService.create(ctx.workspaceId, { name: plan.spaceName.slice(0, 100) }, { userId: ctx.userId });
      if (sm) for (const [id, b] of Object.entries(state.boards)) if (b.space_id === sm.space_id) delete state.boards[id];
      sm = { name: plan.spaceName, space_id: created.id };
      state.spaces[plan.spaceKey] = sm;
    }
    sm.name = plan.spaceName;
    return sm;
  }

  private async ensureFields(plan: BoardPlan, bm: BoardMap, run: RunState): Promise<void> {
    const mapped = plan.fields.filter((f) => f.how !== 'dropped');
    const knownIds = Object.values(bm.fields).map((f) => f.field_id);
    const alive = new Set(knownIds.length ? (await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, knownIds), isNull(fieldsTable.deletedAt)), columns: { id: true } })).map((r) => r.id) : []);
    for (const key of ['id', 'hash'] as const) {
      const fid = key === 'id' ? bm.id_field_id : bm.hash_field_id;
      if ((await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.id, fid), isNull(fieldsTable.deletedAt)), columns: { id: true } })) !== undefined) continue;
      const made = await this.createFieldFreeName(bm.database_id, key === 'id'
        ? { display_name: 'Trello ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true } }
        : { display_name: 'Trello body hash', type: 'text', config: { entity_hidden: true } });
      if (key === 'id') { bm.id_field_id = made.id; bm.id_api_name = made.apiName; } else { bm.hash_field_id = made.id; bm.hash_api_name = made.apiName; }
      this.problem(run, `The hidden "${key === 'id' ? 'Trello ID' : 'Trello body hash'}" field of "${plan.info.board.name}" was deleted, so the import made it again.`);
    }
    for (const fp of mapped) {
      let fm = bm.fields[fp.key];
      if (!fm || !alive.has(fm.field_id)) {
        if (fm) this.problem(run, `The field "${fp.label}" of "${plan.info.board.name}" was deleted, so the import made it again.`);
        const created = await this.createFieldFreeName(bm.database_id, {
          display_name: fp.label.slice(0, 100),
          type: fp.type!,
          config: fp.config,
          ...(fp.description ? { description: fp.description.slice(0, 200) } : {}),
          ...(fp.options?.length ? { options: fp.options.map((o) => ({ label: o.label, color: o.color, ...(o.category ? { category: o.category } : {}) })) } : {}),
        } as Parameters<FieldsService['create']>[1]);
        fm = { field_id: created.id, api_name: created.apiName, type: fp.type! };
        bm.fields[fp.key] = fm;
      }
      if (fp.type === 'select' || fp.type === 'multi_select' || fp.type === 'workflow') await this.syncOptions(bm.database_id, fm, fp);
    }
  }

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

  private async createFieldFreeName(databaseId: string, input: Parameters<FieldsService['create']>[1]): Promise<{ id: string; apiName: string }> {
    for (let attempt = 0; ; attempt++) {
      const display_name = attempt === 0 ? input.display_name : `${input.display_name.slice(0, 80)} (Trello${attempt > 1 ? ` ${attempt}` : ''})`;
      try {
        const created = await this.fieldsService.create(databaseId, { ...input, display_name });
        return { id: created.id, apiName: created.apiName };
      } catch (e) {
        if (attempt < 4 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) continue;
        throw e;
      }
    }
  }

  // ───── 2. the cards and the comments ─────

  private isFatal(e: unknown): boolean {
    if (e instanceof SimulatedKill) return true;
    if (!(e instanceof TrelloApiError)) return false;
    return !(e.failure === 'not_found' || e.failure === 'forbidden' || e.failure === 'bad_response');
  }

  /** Card id to {record id, stored body hash} for what the database already holds: one DB read per 200 records, no API call. */
  private async existingCards(bm: BoardMap, userId: string): Promise<Map<string, { id: string; hash: string | null }>> {
    const out = new Map<string, { id: string; hash: string | null }>();
    let cursor: string | undefined;
    do {
      const page = await this.recordsService.query(bm.database_id, { sorts: [], limit: 200, ...(cursor ? { cursor } : {}) } as never, userId);
      for (const row of page.data) {
        const v = row.values as Record<string, unknown>;
        const cid = v[bm.id_api_name];
        if (typeof cid === 'string') out.set(cid, { id: row.id, hash: typeof v[bm.hash_api_name] === 'string' ? (v[bm.hash_api_name] as string) : null });
      }
      cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
    } while (cursor);
    return out;
  }

  private async writeBoards(
    ctx: ImportContext, client: TrelloClient, plans: BoardPlan[], state: TrelloState, run: RunState, memory: RunMemory, persist: () => Promise<void>, includeArchived: boolean,
  ): Promise<void> {
    const prog = run.progress;
    const wantComments = run.options['comments'] !== false;
    const wantFiles = run.options['files'] !== false;
    const personEnv = (): ConvertEnv => ({ member: (p) => memory.people.match({ name: p.name ?? p.email ?? 'Unnamed', email: p.email ?? null }) });
    for (const plan of plans) {
      const id = plan.info.board.id;
      if (prog.boards_done.includes(id)) continue;
      const bm = state.boards[id]!;
      const cursor = prog.cursor?.board_id === id ? prog.cursor : null;
      let stage: 'cards' | 'comments' = cursor?.stage ?? 'cards';

      if (stage === 'cards') {
        let before: string | null = cursor?.stage === 'cards' ? cursor.before : null;
        memory.known.set(id, await this.existingCards(bm, ctx.userId));
        for (let pages = 0; pages < MAX_PAGES; pages++) {
          const got = await client.getCardsPage(id, includeArchived ? 'all' : 'visible', before);
          this.killPages++;
          if (this.seams.killAfterPages !== undefined && this.killPages === this.seams.killAfterPages) throw new SimulatedKill('killed after a page was read');
          for (const card of got.items) {
            prog.seen[id] = (prog.seen[id] ?? 0) + 1;
            const wrote = await this.writeCard(ctx, client, plan, bm, card, run, memory, personEnv(), wantFiles);
            if (wrote) prog.written[id] = (prog.written[id] ?? 0) + 1;
            this.killRecords++;
            if (this.seams.killAfterRecords !== undefined && this.killRecords === this.seams.killAfterRecords) throw new SimulatedKill('killed part-way through a page');
          }
          const next: string | null = got.next && got.next !== before ? got.next : null;
          before = next;
          prog.cursor = next ? { board_id: id, stage: 'cards', before: next } : { board_id: id, stage: 'comments', before: null };
          await persist();
          if (!next) break;
        }
        const expected = plan.info.cardCount;
        const read = prog.seen[id] ?? 0;
        if (expected !== null && expected !== read) {
          this.problem(run, `Board "${plan.info.board.name}": Trello's own list says it holds ${expected} cards and the import read ${read}. Check the board in Trello (cards added or archived since the preview change this), then run the import again.`);
          run.counts['boards_count_mismatch'] = (run.counts['boards_count_mismatch'] ?? 0) + 1;
        }
        stage = 'comments';
      }

      if (stage === 'comments') {
        if (wantComments) await this.copyComments(ctx, client, plan, bm, run, memory, persist, prog.cursor?.board_id === id && prog.cursor.stage === 'comments' ? prog.cursor.before : null);
        prog.boards_done.push(id);
        prog.cursor = undefined;
        await persist();
      }
    }
  }

  private async ensureOptions(bm: BoardMap, fp: FieldPlan, card: TrCard, memory: RunMemory): Promise<void> {
    if (!fp.optionsFor) return;
    const fm = bm.fields[fp.key];
    if (!fm) return;
    for (const o of fp.optionsFor(card)) {
      if (fm.options?.[o.label]) continue;
      fm.options = { ...(fm.options ?? {}), [o.label]: await this.addOption(bm.database_id, fm.field_id, o) };
      memory.optionsAdded++;
    }
  }

  private cell(memory: RunMemory, key: string): void {
    memory.cells.set(key, (memory.cells.get(key) ?? 0) + 1);
  }

  private async writeCard(
    ctx: ImportContext, client: TrelloClient, plan: BoardPlan, bm: BoardMap, card: TrCard, run: RunState, memory: RunMemory, convertEnv: ConvertEnv, wantFiles: boolean,
  ): Promise<boolean> {
    const board = plan.info.board.name;
    const values: Record<string, unknown> = { name: titleOf(card) };
    let attachmentsField: { fieldId: string; fieldName: string } | null = null;
    try {
      const itemIds = new Set((Array.isArray(card['customFieldItems']) ? card['customFieldItems'] : []).flatMap((i) => (i && typeof i === 'object' && typeof (i as Record<string, unknown>)['idCustomField'] === 'string' ? [(i as Record<string, string>)['idCustomField']!] : [])));
      const declared = new Set<string>();
      for (const fp of plan.fields) {
        if (fp.key.startsWith('cf:')) declared.add(fp.key.slice(3));
        const fm = bm.fields[fp.key];
        if (fp.how === 'dropped') {
          // A value on a field the importer does not carry is COUNTED, never silently dropped.
          if (fp.key.startsWith('cf:') && itemIds.has(fp.key.slice(3))) this.cell(memory, `${board}.${fp.label}|${fp.lost ?? 'not supported'}`);
          continue;
        }
        if (!fm) continue;
        if (fp.how === 'attachment') { attachmentsField = { fieldId: fm.field_id, fieldName: fp.label }; continue; }
        const raw = fp.read(card);
        await this.ensureOptions(bm, fp, card, memory);
        const fieldEnv = fp.type === 'select' || fp.type === 'multi_select' || fp.type === 'workflow' ? { ...convertEnv, optionIds: new Map(Object.entries(fm.options ?? {})) } : convertEnv;
        const out = fp.convert!(raw, fieldEnv);
        // An absent cell is written as an explicit clear, so a value removed in Trello is removed here on the next run.
        values[fm.api_name] = out.value === undefined ? null : out.value;
        if (out.warning) this.cell(memory, `${board}.${fp.label}|${out.warning.replace(/"[^"]*"/g, '"…"')}`);
      }
      for (const itemId of itemIds) if (!declared.has(itemId)) this.cell(memory, `${board}.custom field|a value for a custom field the board does not define`);

      const known = memory.known.get(plan.info.board.id)?.get(card.id);
      const { id, updated } = await this.externalIdUpsert.upsert(ctx.membership, bm.database_id, bm.id_api_name, card.id, values, ctx.userId, { source: 'import' });
      memory.known.get(plan.info.board.id)?.set(card.id, { id, hash: known?.hash ?? null });
      run.counts[updated ? 'updated' : 'created'] = (run.counts[updated ? 'updated' : 'created'] ?? 0) + 1;
      const created = createdAtOfId(card.id);
      const changed = trelloDate(card['dateLastActivity']);
      const checklists = TrelloClient.checklistsOf(card);
      const boardId = plan.info.board.id;
      run.progress.checklists[boardId] = (run.progress.checklists[boardId] ?? 0) + checklists.length;
      run.progress.checklist_items[boardId] = (run.progress.checklist_items[boardId] ?? 0) + checklists.reduce((n, c) => n + c.items.length, 0);
      await this.writeBody(ctx, bm, id, card, known?.hash ?? null, run, board);
      if (attachmentsField) await this.copyFiles(ctx, client, plan, id, card, attachmentsField, run, wantFiles);
      // Last, so the description and file writes above do not move the card's "updated" time off the one Trello holds.
      if (created || changed) await this.importHistory.stampTimes(bm.database_id, id, { createdAt: created, updatedAt: changed });
      return true;
    } catch (e) {
      if (this.isFatal(e)) throw e; // a stop of the whole run is not one card's problem
      memory.failedCards++;
      if (memory.failedCards <= FAILED_CARDS_CAP) this.problem(run, `The ${itemRef('card', card.name, card.id)} of "${reportTitle(board)}" was not imported: ${this.safeMessage(e)}`);
      if (memory.failedCards === FAILED_CARDS_CAP + 1) this.problem(run, `More cards were not imported; only the first ${FAILED_CARDS_CAP} are listed. Start the import again to retry them.`);
      return false;
    }
  }

  private safeMessage(e: unknown): string {
    const m = e instanceof Error ? e.message : 'unexpected error';
    return m.slice(0, 200);
  }

  /**
   * A card's description and checklists go into the record's description, as the card's text and then a task list per checklist. WHAT THE
   * IMPORT WROTE is remembered (a hidden field holds the hash of the source text and of what was stored), so a re-run updates a description
   * nobody touched and LEAVES ONE A PERSON EDITED: that is reported as `kept_your_edit`, never overwritten.
   */
  private async writeBody(ctx: ImportContext, bm: BoardMap, recordId: string, card: TrCard, knownHash: string | null, run: RunState, board: string): Promise<void> {
    const checklists = TrelloClient.checklistsOf(card);
    const blocks = bodyBlocks(card, checklists);
    if (blocks.length === 0) return;
    const source = createHash('sha256').update(canonicalJson(blocks)).digest('hex').slice(0, 24);
    const current = await this.documentsService.get(recordId);
    const currentHash = bodyHash(current.content);
    const [knownSource, knownStored] = (knownHash ?? '').split(':');
    const empty = currentHash === EMPTY_BODY;
    if (!empty && !(knownStored && currentHash.startsWith(knownStored))) {
      run.report.kept_your_edit.push({ card: titleOrId(card.name, card.id), where: `${reportTitle(board)} (record ${recordId})` });
      return;
    }
    if (!empty && knownSource === source) return; // nothing changed in Trello since the last run
    await this.documentsService.put(ctx.workspaceId, bm.database_id, recordId, blocks, current.version, ctx.userId, 'import');
    const stored = bodyHash((await this.documentsService.get(recordId)).content);
    await this.recordsService.update(ctx.workspaceId, bm.database_id, recordId, { [bm.hash_api_name]: `${source}:${stored.slice(0, 24)}` }, ctx.userId, 0, 'import');
  }

  /**
   * A card's files. Only files UPLOADED to Trello are copied (downloaded, then stored in StoryOS). A link attachment is kept as a link, in the
   * "Link attachments" text field, and counted for the report. The key and token go only to Trello's own hosts (trello-files.ts).
   */
  private async copyFiles(ctx: ImportContext, client: TrelloClient, plan: BoardPlan, recordId: string, card: TrCard, a: { fieldId: string; fieldName: string }, run: RunState, wantFiles: boolean): Promise<void> {
    const attachments = TrelloClient.attachmentsOf(card);
    if (attachments.length === 0) return;
    const board = plan.info.board.name;
    const links = attachments.filter((x) => !x.isUpload).length;
    if (links > 0) {
      run.report.attachments.links_kept += links;
      run.report.attachments.links_by_board[board] = (run.report.attachments.links_by_board[board] ?? 0) + links;
    }
    const uploads = attachments.filter((x) => x.isUpload);
    if (uploads.length === 0 || !wantFiles) return;
    const existing = await this.db.execute(sqlAttachments(recordId, a.fieldId));
    const have = new Set((existing.rows as Array<{ filename: string }>).map((r) => r.filename));
    const max = Math.min(env().ATTACHMENT_MAX_BYTES, importedFileMaxBytes());
    for (const att of uploads) {
      const filename = att.name.slice(0, 255);
      const label = `${board}.${a.fieldName}: ${filename.slice(0, 120)}`;
      const fail = (why: string) => {
        run.report.attachments.failed++;
        if (run.report.attachments.failures.length < REPORT_LINES_CAP) run.report.attachments.failures.push({ what: label, why });
      };
      if (have.has(filename)) { run.report.attachments.skipped_existing++; continue; }
      if (att.bytes !== null && att.bytes > max) { fail(FILE_FAILURE_WORDS.too_large); continue; }
      const got = await client.fetchFile(att.url, max);
      if (!got.ok) { fail(FILE_FAILURE_WORDS[got.reason]); continue; }
      const stored = await this.filesService.storeImportedFile(ctx.workspaceId, { filename, body: got.body, maxBytes: max }, ctx.userId);
      if (!stored.ok) {
        fail(stored.reason === 'too_large' ? FILE_FAILURE_WORDS.too_large : stored.reason === 'type_not_allowed' ? `this kind of file is not accepted (${stored.detected})` : 'the file could not be stored');
        continue;
      }
      try {
        await this.attachmentsService.adoptImportedFile(ctx.workspaceId, recordId, a.fieldId, stored.id, ctx.userId, 'import');
        run.report.attachments.stored++;
        have.add(filename);
      } catch {
        fail('the file could not be attached');
      }
    }
  }

  /** The board's comments, newest first a thousand to a page, onto the cards they belong to. Re-reading a page is harmless: a comment is found again by its link. */
  private async copyComments(ctx: ImportContext, client: TrelloClient, plan: BoardPlan, bm: BoardMap, run: RunState, memory: RunMemory, persist: () => Promise<void>, from: string | null): Promise<void> {
    const ids = await this.existingCards(bm, ctx.userId);
    let before = from;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const got = await client.getCommentsPage(plan.info.board.id, before);
      for (const c of got.items) {
        const rec = ids.get(c.cardId);
        if (!rec || !c.text.trim()) { run.report.comments.skipped++; continue; }
        const at = trelloDate(c.date) ?? new Date();
        const memberId = memory.people.match({ name: c.authorName, email: c.authorEmail });
        const body = markdownToBlocks(c.text);
        const header = { type: 'paragraph', content: [{ type: 'text', text: `${c.authorName} · ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC (from Trello)`, styles: { bold: true } }] };
        const outcome = await this.commentsService.importExternal(rec.id, ctx.userId, memberId ? body : [header, ...body], at, `https://trello.com/c/${c.cardShortLink ?? c.cardId}#comment-${encodeURIComponent(c.id)}`, memberId, 'Trello');
        if (outcome === 'created') run.report.comments.created++;
        else run.report.comments.already_there++;
      }
      const next: string | null = got.next && got.next !== before ? got.next : null;
      before = next;
      run.progress.cursor = { board_id: plan.info.board.id, stage: 'comments', before: next };
      await persist();
      if (!next) break;
    }
  }

  // ───── the report ─────

  private problem(run: RunState, text: string): void {
    const line = reportLine(text); // ticket #1564: one plain line, bounded, whatever a source's names held
    if (run.report.problems.length < REPORT_LINES_CAP && !run.report.problems.includes(line)) run.report.problems.push(line);
  }

  private finishReport(plans: BoardPlan[], run: RunState, includeArchived: boolean): void {
    const add = (line: { what: string; why: string }) => {
      if (!run.report.did_not_come_across.some((l) => l.what === line.what)) run.report.did_not_come_across.push(line);
    };
    const dropped: DroppedField[] = droppedOf(plans);
    for (const d of dropped) add({ what: `${d.board} / ${d.field} (${d.source})`, why: d.why });
    for (const p of plans) for (const fp of p.fields) if (fp.how !== 'dropped' && fp.lost) add({ what: `${p.info.board.name} / ${fp.label} (${fp.source})`, why: fp.lost });
    const prog = run.progress;
    run.report.boards = plans.map((p) => ({
      space: p.spaceName, board: p.info.board.name, cards: prog.written[p.info.board.id] ?? 0, trello_count: p.info.cardCount, lists: p.maps.listLabels.size, labels: p.info.labels.length,
      checklists: prog.checklists[p.info.board.id] ?? 0, custom_fields: p.fields.filter((f) => f.key.startsWith('cf:') && f.how !== 'dropped').length,
    }));
    run.report.totals = {
      lists: plans.reduce((n, p) => n + p.maps.listLabels.size, 0),
      labels: plans.reduce((n, p) => n + new Set(p.info.labels.map((l) => (l.name || l.color || '').trim())).size, 0),
      checklists: Object.values(prog.checklists).reduce((a, b) => a + b, 0),
      checklist_items: Object.values(prog.checklist_items).reduce((a, b) => a + b, 0),
      custom_fields: plans.reduce((n, p) => n + p.fields.filter((f) => f.key.startsWith('cf:') && f.how !== 'dropped').length, 0),
    };
    for (const [board, n] of Object.entries(run.report.attachments.links_by_board)) add({ what: `${board}: ${n} link attachment(s)`, why: 'kept as links in the "Link attachments" field; links are not downloaded, only files uploaded to Trello are' });
    if (!includeArchived) {
      for (const p of plans) {
        if (p.info.archivedCards > 0) add({ what: `${p.info.board.name}: ${p.info.archivedCards} archived card(s)`, why: 'the "archived" option is off (turn it on to bring archived cards and archived lists)' });
        if (p.info.cardsInArchivedLists > 0) add({ what: `${p.info.board.name}: ${p.info.cardsInArchivedLists} card(s) in archived lists`, why: 'the "archived" option is off' });
        const lists = p.info.lists.filter((l) => l.closed).length;
        if (lists > 0) add({ what: `${p.info.board.name}: ${lists} archived list(s)`, why: 'the "archived" option is off' });
      }
    }
    if (run.options['comments'] === false) add({ what: 'Card comments', why: 'the import was started with comments switched off' });
    if (run.options['files'] === false) add({ what: 'Card files', why: 'the import was started with files switched off' });
    for (const n of NOT_IMPORTED) add({ what: n.what, why: n.why });
  }

  private finalCounts(run: RunState, memory: RunMemory): void {
    const people = memory.people.report();
    run.report.people = { seen: people.linear_people, matched: people.matched, unmatched: people.unmatched };
    run.report.cells_not_written = [...memory.cells.entries()].slice(0, CELLS_CAP).map(([key, count]) => {
      const [field, reason] = key.split('|') as [string, string];
      return { field, reason, count };
    });
    let cards = 0;
    for (const n of Object.values(run.progress.written)) cards += n;
    run.counts['cards'] = cards; // from the saved progress, not created + updated: a page written again after a resume is not counted twice
    run.counts['boards'] = run.board_ids.length;
    run.counts['boards_done'] = run.progress.boards_done.length;
    run.counts['attachments'] = run.report.attachments.stored;
    run.counts['link_attachments'] = run.report.attachments.links_kept;
    run.counts['comments'] = run.report.comments.created;
    run.counts['cards_failed'] = memory.failedCards;
    run.counts['descriptions_kept'] = run.report.kept_your_edit.length;
    run.counts['options_added_while_reading'] = memory.optionsAdded;
    run.counts['fields_not_imported'] = run.report.did_not_come_across.length;
  }

  // ───── status and report ─────

  async runOf(workspaceId: string, runId: string): Promise<RunState | null> {
    const state: TrelloState = await this.store.read(workspaceId);
    const run = state.runs[runId];
    if (!run) return null;
    // A run still marked running whose heartbeat stopped, with nothing going in this process, died: say so rather than "running" forever.
    const beat = new Date(state.lock?.run_id === runId ? state.lock.heartbeat_at : run.heartbeat_at).getTime();
    const now = this.seams.now?.() ?? Date.now();
    if (run.state === 'running' && !this.inflight.has(workspaceId) && now - beat > LOCK_STALE_MS) {
      return { ...run, state: 'failed', error: run.error ?? 'The import stopped (the server restarted or the run died). Connect Trello again and start it again to continue from where it stopped.' };
    }
    return run;
  }

  /** The ids of the spaces a run's boards landed in (the source names them for the screen). */
  async spaceIdsOf(workspaceId: string, run: RunState): Promise<string[]> {
    const state = await this.store.read(workspaceId);
    const ids = new Set<string>();
    for (const id of run.board_ids) {
      const b = state.boards[id];
      if (b) ids.add(b.space_id);
    }
    return [...ids];
  }

  /** Test helper: the whole stored state. */
  readState(workspaceId: string): Promise<TrelloState> {
    return this.store.read(workspaceId);
  }
}

const sqlAttachments = (recordId: string, fieldId: string) => sql`SELECT filename FROM attachments WHERE record_id = ${recordId} AND field_id = ${fieldId}`;
