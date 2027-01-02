import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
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
import { ClickUpApiError, ClickUpClient, isClickUpNumericId } from './clickup-client';
import { clickupFilePolicy, FILE_FAILURE_WORDS } from './clickup-files';
import { descriptionBlocks, msToDate, titleOf } from './clickup-mapping';
import type { ConvertEnv, FieldPlan, PlannedOption } from './clickup-mapping';
import { droppedOf, planList, staticCopiesOf } from './clickup-plan';
import type { DroppedField, ListInfo, ListPlan } from './clickup-plan';
import { DEFAULT_MAX_API_CALLS } from './clickup-options';
import { ClickUpRunStore, LOCK_STALE_MS, RUNS_KEPT } from './clickup-run-store';
import type { ClickUpState, FieldMap, ListMap, RelationMap, RunState, SpaceMap } from './clickup-run-store';
import { isRecord } from './clickup-types';
import type { CuTask } from './clickup-types';
import { connectionTokenFor } from './clickup-token';

/**
 * Ticket #1504 - the ClickUp importer: spaces, folders, lists, tasks and what hangs off them into StoryOS in one operation, safe to run again.
 *
 * HOW A RUN GOES (each step is checkpointed, so a run that dies resumes instead of starting over, and the result of a resumed run is the
 * result of a clean one):
 *   1. SCHEMA. What the person chose is resolved into lists (a few calls on the hierarchy), each list's custom fields are read (one call a
 *      list), and the structure is made once: a space per ClickUp space, a folder per ClickUp folder, a database per list, a field per
 *      property, a hidden unique "ClickUp ID" field per database (the idempotency key). What was made is remembered by ClickUp id
 *      (clickup-run-store.ts), so a second run finds it and updates it. Nothing is made twice.
 *   2. TASKS, one call per 100 tasks (subtasks and closed tasks included), a list at a time, read to the LAST page; the number read is
 *      checked against ClickUp's own count for the list and a difference is said. Each task is an upsert on its ClickUp id; its description
 *      (with its checklists), comments and files are written with it while the file addresses are fresh.
 *   3. LINKS, once every list's tasks exist: subtasks, task links, dependencies and custom task-relationship fields become real relations
 *      (made when a list has something to link, named and reported), set from the one real side of each.
 *
 * NOTHING IS INVITED. A person is matched to an existing member by email; anyone else is listed in the report and left empty.
 * THE TOKEN is read from the sealed connection by `connectionTokenFor` for the run and is never stored, returned or logged here, and it is
 * never sent to the attachment host (clickup-files.ts).
 */

/** Thrown by the test seam that stands in for the server being killed: the run stops dead, with its lock and checkpoint as they are. */
export class SimulatedKill extends Error {}

export interface ClickUpSeams {
  /** The network (the address guard still runs on it). */
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  rateLimitFallbackMs?: number;
  /** Test only: die after this many task pages (counted across the process), or after this many tasks written. */
  killAfterPages?: number;
  killAfterRecords?: number;
}

const FAILED_RECORDS_CAP = 25;
const CELLS_CAP = 200;
const REPORT_LINES_CAP = 300;
export const MAX_LISTS = 100;

type EdgeKind = 'parent' | 'link' | 'dep' | 'cf';
interface Edge {
  kind: EdgeKind;
  src: string;
  dst: string;
  field?: { id: string; name: string };
}

interface RunMemory {
  /** ClickUp task id to StoryOS record id, per list, for lists read in full by THIS process or loaded from StoryOS. */
  idMaps: Map<string, Map<string, string>>;
  /** Per list: the edges of every task, for lists read from their first page by this process. */
  edges: Map<string, Edge[]>;
  complete: Set<string>;
  idsLoaded: Set<string>;
  people: MemberMatcher;
  cells: Map<string, number>;
  failedRecords: number;
  optionsAdded: number;
  dateTimesDropped: number;
}

interface LinkSpec {
  key: string;
  kind: EdgeKind;
  srcList: string;
  dstList: string;
  nameA: string;
  nameB: string;
  cardinality: 'one_to_many' | 'many_to_many';
  label: string;
}

export interface ParsedItem {
  kind: 'space' | 'folder' | 'list';
  id: string;
}

/** `space:123`, `folder:456`, `list:789`: the ids `list` hands out. Anything else is refused before a call is made. */
export function parseItem(raw: string): ParsedItem {
  const m = /^(space|folder|list):(\d{1,20})$/.exec(raw.trim());
  if (!m || !isClickUpNumericId(m[2]!)) throw new UnprocessableEntityException(`"${raw.slice(0, 40)}" is not a ClickUp space, folder or list id. Use the ids from the list: space:123, folder:456 or list:789.`);
  return { kind: m[1] as ParsedItem['kind'], id: m[2]! };
}

@Injectable()
export class ClickUpImportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ClickUpImportService.name);
  /** Test seams: unset in production. */
  seams: ClickUpSeams = {};
  private killPages = 0;
  private killRecords = 0;
  private readonly inflight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly connectionsService: ConnectionsService,
    private readonly store: ClickUpRunStore,
    private readonly spacesService: SpacesService,
    private readonly foldersService: FoldersService,
    private readonly databasesService: DatabasesService,
    private readonly fieldsService: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly relationsService: RelationsService,
    private readonly documentsService: DocumentsService,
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
      where: and(eq(connections.workspaceId, workspaceId), eq(connections.provider, 'clickup'), eq(connections.status, 'active')),
      columns: { id: true },
    });
    return Boolean(row);
  }

  private async token(workspaceId: string): Promise<string> {
    const token = await connectionTokenFor(this.db, this.connectionsService, workspaceId);
    if (!token) throw new UnprocessableEntityException('ClickUp is not connected. Connect it first on the ClickUp page under Settings, Integrations.');
    return token;
  }

  private client(token: string, extra: { maxCalls?: number; onCall?: (c: { calls: number; rate_limited: number }) => void; sleep?: (ms: number) => Promise<void> } = {}): ClickUpClient {
    return new ClickUpClient({
      token,
      transport: this.seams.transport,
      sleep: extra.sleep ?? this.seams.sleep,
      now: this.seams.now,
      ...(this.seams.minIntervalMs !== undefined ? { minIntervalMs: this.seams.minIntervalMs } : {}),
      ...(this.seams.rateLimitFallbackMs !== undefined ? { rateLimitFallbackMs: this.seams.rateLimitFallbackMs } : {}),
      ...(extra.maxCalls !== undefined ? { maxCalls: extra.maxCalls } : {}),
      ...(extra.onCall ? { onCall: extra.onCall } : {}),
    });
  }

  /** A ClickUp failure as the person should read it: the words are the client's own (fixed set), never the other side's. */
  private asHttp(error: unknown): never {
    if (error instanceof ClickUpApiError) throw new UnprocessableEntityException(error.message);
    throw error;
  }

  // ───── reading (no writes) ─────

  /** Everything the token can see, as things to choose: spaces, folders and lists, with ClickUp's own task counts. */
  async listItems(ctx: ImportContext): Promise<ImportListItem[]> {
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const out: ImportListItem[] = [];
      const sum = (lists: Array<{ task_count: number | null }>) => (lists.every((l) => l.task_count !== null) ? lists.reduce((n, l) => n + (l.task_count ?? 0), 0) : null);
      for (const team of await api.getTeams()) {
        for (const space of await api.getSpaces(team.id)) {
          const folders = await api.getFolders(space.id);
          const loose = await api.getFolderlessLists(space.id);
          const all = [...folders.flatMap((f) => f.lists), ...loose];
          out.push({ id: `space:${space.id}`, name: `${team.name} / ${space.name}`, kind: 'space', counts: { folders: folders.length, lists: all.length, tasks: sum(all) } });
          for (const f of folders) {
            out.push({ id: `folder:${f.id}`, name: `${space.name} / ${f.name}`, kind: 'folder', counts: { lists: f.lists.length, tasks: sum(f.lists) } });
            for (const l of f.lists) out.push({ id: `list:${l.id}`, name: `${space.name} / ${f.name} / ${l.name}`, kind: 'list', counts: { tasks: l.task_count } });
          }
          for (const l of loose) out.push({ id: `list:${l.id}`, name: `${space.name} / ${l.name}`, kind: 'list', counts: { tasks: l.task_count } });
        }
      }
      return out;
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** What the chosen items are, as lists with their space and folder. Reads the hierarchy only (no tasks). */
  async resolve(client: ClickUpClient, items: string[]): Promise<ListInfo[]> {
    const parsed = items.map(parseItem);
    const spaceNames = new Map<string, string>();
    const spaceName = async (id: string, known?: string) => {
      if (known) { spaceNames.set(id, known); return known; }
      const cached = spaceNames.get(id);
      if (cached) return cached;
      const s = await client.getSpace(id);
      spaceNames.set(id, s.name);
      return s.name;
    };
    const out = new Map<string, ListInfo>();
    const add = (l: { id: string; name: string; task_count: number | null; statuses: ListInfo['statuses'] }, spaceId: string, sName: string, folder: { id: string; name: string } | null) => {
      if (!out.has(l.id)) out.set(l.id, { id: l.id, name: l.name, spaceId, spaceName: sName, folderId: folder?.id ?? null, folderName: folder?.name ?? null, taskCount: l.task_count, statuses: l.statuses });
    };
    for (const item of parsed) {
      if (item.kind === 'space') {
        const sName = await spaceName(item.id);
        for (const f of await client.getFolders(item.id)) for (const l of f.lists) add(l, item.id, sName, { id: f.id, name: f.name });
        for (const l of await client.getFolderlessLists(item.id)) add(l, item.id, sName, null);
      } else if (item.kind === 'folder') {
        const f = await client.getFolder(item.id);
        if (!f.spaceId) throw new UnprocessableEntityException(`ClickUp did not say which space folder ${item.id} is in.`);
        const sName = await spaceName(f.spaceId);
        for (const l of f.lists) add(l, f.spaceId, sName, { id: f.id, name: f.name });
      } else {
        const l = await client.getList(item.id);
        if (!l.space) throw new UnprocessableEntityException(`ClickUp did not say which space list ${item.id} is in.`);
        const sName = await spaceName(l.space.id, l.space.name);
        add(l, l.space.id, sName, l.folder && !l.folder.hidden ? { id: l.folder.id, name: l.folder.name ?? 'Folder' } : null);
      }
    }
    if (out.size === 0) throw new UnprocessableEntityException('What you chose holds no lists, so there is nothing to import.');
    if (out.size > MAX_LISTS) throw new UnprocessableEntityException(`What you chose holds ${out.size} lists; one import takes at most ${MAX_LISTS}. Choose fewer spaces or folders.`);
    return [...out.values()];
  }

  /** Reads the plan of each chosen list. Writes nothing. */
  async dryRun(ctx: ImportContext, items: string[]): Promise<{ plans: ListPlan[]; api_calls: number; hierarchy_calls: number }> {
    items.forEach(parseItem);
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const infos = await this.resolve(api, items);
      const hierarchy = api.callCount;
      const ids = new Set(infos.map((i) => i.id));
      const plans: ListPlan[] = [];
      for (const info of infos) plans.push(planList(info, await api.getFields(info.id), ids));
      return { plans, api_calls: api.callCount, hierarchy_calls: hierarchy };
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /**
   * What the chosen items hold now, by ClickUp's own counts (the shell's start-time growth check). Cheaper than `resolve`: no space name is
   * asked for, so a space costs two calls and a folder or a list one.
   */
  async currentTotal(ctx: ImportContext, items: string[]): Promise<number | null> {
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const seen = new Map<string, number | null>();
      for (const item of items.map(parseItem)) {
        if (item.kind === 'space') {
          for (const f of await api.getFolders(item.id)) for (const l of f.lists) seen.set(l.id, l.task_count);
          for (const l of await api.getFolderlessLists(item.id)) seen.set(l.id, l.task_count);
        } else if (item.kind === 'folder') {
          for (const l of (await api.getFolder(item.id)).lists) seen.set(l.id, l.task_count);
        } else {
          const l = await api.getList(item.id);
          seen.set(l.id, l.task_count);
        }
      }
      const counts = [...seen.values()];
      return counts.every((c) => c !== null) ? counts.reduce<number>((n, c) => n + (c ?? 0), 0) : null;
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
    if (items.length === 0) throw new UnprocessableEntityException('Choose at least one space, folder or list to import.');
    items.forEach(parseItem);
    await this.token(ctx.workspaceId); // refuses before anything is claimed when ClickUp is not connected
    const wanted = [...new Set(items)].sort();
    const now = new Date(this.seams.now?.() ?? Date.now());

    const before = await this.store.read(ctx.workspaceId);
    // A run that stopped before it finished (a failure, a restart) for THESE items is continued, not begun again: same run id, same checkpoint.
    const resumable = Object.values(before.runs)
      .filter((r) => r.state !== 'done' && [...r.items].sort().join(',') === wanted.join(','))
      .sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const runId = resumable?.run_id ?? randomUUID();

    const claim = await this.store.claim(ctx.workspaceId, runId, now);
    if (!claim.claimed) throw new ConflictException('A ClickUp import is already running in this workspace. Wait for it to finish, then start again.');

    const run: RunState = resumable
      ? { ...resumable, state: 'running', error: null, finished_at: null, heartbeat_at: now.toISOString(), options, started_by: ctx.userId }
      : {
          run_id: runId, state: 'running', items: wanted, list_ids: [], started_by: ctx.userId, options, started_at: now.toISOString(), heartbeat_at: now.toISOString(), finished_at: null, error: null,
          progress: { phase: 'schema', lists_done: [], written: {}, expected: {} }, counts: { created: 0, updated: 0 }, api_calls: 0, rate_limited: 0,
          report: {
            did_not_come_across: [], static_copies: [], problems: [], lists: [], people: { seen: 0, matched: 0, unmatched: [] },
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
        this.log.warn(`Could not resume the ClickUp import ${stale.run_id}: ${errorForLog(e)}`);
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
    let client: ClickUpClient | undefined;
    const persist = async () => {
      run.api_calls = callsBefore + (client?.callCount ?? 0);
      run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
      run.heartbeat_at = new Date(this.seams.now?.() ?? Date.now()).toISOString();
      state = { ...state, runs: { ...state.runs, [runId]: run } };
      await this.store.merge(ws, { runs: this.trim(state.runs, runId), spaces: state.spaces, lists: state.lists, relations: state.relations });
      await this.store.heartbeat(ws, runId, new Date(run.heartbeat_at));
    };
    const memory: RunMemory = {
      idMaps: new Map(), edges: new Map(), complete: new Set(), idsLoaded: new Set(), cells: new Map(), failedRecords: 0, optionsAdded: 0, dateTimesDropped: 0,
      people: new MemberMatcher(await this.memberDirectory(ws)),
    };
    try {
      const token = await this.token(ws);
      const api = this.client(token, { maxCalls: Math.max(0, maxCalls - callsBefore), sleep: sleepAlive });
      client = api;
      const infos = await this.resolve(api, run.items);
      run.list_ids = infos.map((i) => i.id);
      const ids = new Set(infos.map((i) => i.id));
      const plans: ListPlan[] = [];
      for (const info of infos) plans.push(planList(info, await api.getFields(info.id), ids));
      const prog = run.progress;

      if (prog.phase === 'schema') {
        for (const plan of plans) await this.ensureStructure(ctx, plan, state, run);
        prog.phase = 'records';
        await persist();
      }
      if (prog.phase === 'records') {
        await this.writeRecords(ctx, api, plans, state, run, memory, persist);
        prog.phase = 'links';
        await persist();
      }
      await this.writeLinks(ctx, api, plans, state, run, memory);
      prog.phase = 'done';
      this.finishReport(plans, run);
      this.finalCounts(run, memory);
      run.state = 'done';
      run.finished_at = new Date().toISOString();
      await persist();
    } catch (error) {
      if (error instanceof SimulatedKill) return; // the process "died": the lock and the checkpoint stay as they are
      run.state = 'failed';
      run.finished_at = new Date().toISOString();
      run.error = error instanceof ClickUpApiError || error instanceof UnprocessableEntityException || error instanceof ConflictException
        ? error.message
        : 'The import stopped because of an unexpected error. Start it again to continue from where it stopped; if it stops again, the server log has the detail.';
      if (!(error instanceof ClickUpApiError) && !(error instanceof UnprocessableEntityException)) this.log.error(`ClickUp import ${runId} failed: ${errorForLog(error)}`);
      try {
        this.finalCounts(run, memory);
        // `client` can be unset when the failure came before it was made.
        run.api_calls = callsBefore + (client?.callCount ?? 0);
        run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
        state = { ...state, runs: { ...state.runs, [runId]: run } };
        await this.store.merge(ws, { runs: this.trim(state.runs, runId), spaces: state.spaces, lists: state.lists, relations: state.relations });
      } catch (e) {
        this.log.error(`Could not save the failed state of ClickUp import ${runId}: ${errorForLog(e)}`);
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
  private async ensureStructure(ctx: ImportContext, plan: ListPlan, state: ClickUpState, run: RunState): Promise<void> {
    const info = plan.info;
    const space = await this.ensureSpace(ctx, info, state, run);
    let folderId: string | null = null;
    if (info.folderId) {
      const known = space.folders[info.folderId];
      const alive = known ? await this.db.query.spaceFolders.findFirst({ where: eq(spaceFolders.id, known.folder_id), columns: { id: true } }) : null;
      if (known && alive) folderId = known.folder_id;
      else {
        if (known) this.problem(run, `The folder made for ClickUp folder "${info.folderName}" was deleted, so the import made it again.`);
        const created = await this.foldersService.create(ctx.membership, space.space_id, { name: (info.folderName ?? 'Folder').slice(0, 100) });
        space.folders[info.folderId] = { folder_id: created.id, name: info.folderName ?? 'Folder' };
        folderId = created.id;
      }
    }

    let lm = state.lists[info.id];
    const live = lm ? await this.db.query.databases.findFirst({ where: and(eq(databases.id, lm.database_id), isNull(databases.deletedAt)), columns: { id: true } }) : null;
    if (!lm || !live || lm.space_id !== space.space_id) {
      if (lm) this.problem(run, `The database made for list "${info.name}" was deleted, so the import made it again.`);
      const db = await this.databasesService.create(ctx.membership, { space_id: space.space_id, name: info.name.slice(0, 100) });
      if (folderId) await this.databasesService.update(ctx.membership, db.id, { folder_id: folderId });
      const idField = await this.createFieldFreeName(db.id, { display_name: 'ClickUp ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true }, description: 'The ClickUp task id this record was imported from. The import uses it to update this record instead of making a second one: leave it as it is.' });
      lm = { name: info.name, space_id: space.space_id, database_id: db.id, id_field_id: idField.id, id_api_name: idField.apiName, fields: {} };
      state.lists[info.id] = lm;
      for (const [k, r] of Object.entries(state.relations)) if (r.src_list === info.id || r.dst_list === info.id) delete state.relations[k];
    }
    lm.name = info.name;
    await this.ensureFields(plan, lm, run);
  }

  private async ensureSpace(ctx: ImportContext, info: ListInfo, state: ClickUpState, run: RunState): Promise<SpaceMap> {
    let sm = state.spaces[info.spaceId];
    const live = sm ? await this.db.query.spaces.findFirst({ where: and(eq(spaces.id, sm.space_id), isNull(spaces.deletedAt)), columns: { id: true } }) : null;
    if (!sm || !live) {
      if (sm) this.problem(run, `The space made for ClickUp space "${info.spaceName}" was deleted, so the import made it again (its lists are made again too).`);
      const created = await this.spacesService.create(ctx.workspaceId, { name: info.spaceName.slice(0, 100) }, { userId: ctx.userId });
      if (sm) for (const [id, l] of Object.entries(state.lists)) if (l.space_id === sm.space_id) delete state.lists[id];
      sm = { name: info.spaceName, space_id: created.id, folders: {} };
      state.spaces[info.spaceId] = sm;
    }
    sm.name = info.spaceName;
    return sm;
  }

  private async ensureFields(plan: ListPlan, lm: ListMap, run: RunState): Promise<void> {
    const mapped = plan.fields.filter((f) => f.how !== 'relation' && f.how !== 'dropped');
    const knownIds = Object.values(lm.fields).map((f) => f.field_id);
    const alive = new Set(knownIds.length ? (await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, knownIds), isNull(fieldsTable.deletedAt)), columns: { id: true } })).map((r) => r.id) : []);
    const idFieldAlive = (await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.id, lm.id_field_id), isNull(fieldsTable.deletedAt)), columns: { id: true } })) !== undefined;
    if (!idFieldAlive) {
      const idField = await this.createFieldFreeName(lm.database_id, { display_name: 'ClickUp ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true } });
      lm.id_field_id = idField.id;
      lm.id_api_name = idField.apiName;
      this.problem(run, `The "ClickUp ID" field of "${plan.info.name}" was deleted, so the import made it again. Records already imported are found by it again only after this run rewrites it.`);
    }
    for (const fp of mapped) {
      let fm = lm.fields[fp.key];
      if (!fm || !alive.has(fm.field_id)) {
        if (fm) this.problem(run, `The field "${fp.label}" of "${plan.info.name}" was deleted, so the import made it again.`);
        const created = await this.createFieldFreeName(lm.database_id, {
          display_name: fp.label.slice(0, 100),
          type: fp.type!,
          config: fp.config,
          ...(fp.description ? { description: fp.description.slice(0, 200) } : {}),
          ...(fp.options?.length ? { options: fp.options.map((o) => ({ label: o.label, color: o.color, ...(o.category ? { category: o.category } : {}) })) } : {}),
        } as Parameters<FieldsService['create']>[1]);
        fm = { field_id: created.id, api_name: created.apiName, type: fp.type! };
        lm.fields[fp.key] = fm;
      }
      if (fp.type === 'select' || fp.type === 'multi_select' || fp.type === 'workflow') await this.syncOptions(lm.database_id, fm, fp);
    }
  }

  /** The option ids of a select field by NAME, made from what the field really has; a choice ClickUp has and StoryOS lacks is added. */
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

  /** `fields.create`, retrying with " (ClickUp)" when the name is taken (the system fields ID, Name, Created at, Updated at and Created by are always there). */
  private async createFieldFreeName(databaseId: string, input: Parameters<FieldsService['create']>[1]): Promise<{ id: string; apiName: string }> {
    for (let attempt = 0; ; attempt++) {
      const display_name = attempt === 0 ? input.display_name : `${input.display_name.slice(0, 80)} (ClickUp${attempt > 1 ? ` ${attempt}` : ''})`;
      try {
        const created = await this.fieldsService.create(databaseId, { ...input, display_name });
        return { id: created.id, apiName: created.apiName };
      } catch (e) {
        if (attempt < 4 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) continue;
        throw e;
      }
    }
  }

  // ───── 2. the tasks ─────

  private async writeRecords(
    ctx: ImportContext, client: ClickUpClient, plans: ListPlan[], state: ClickUpState, run: RunState, memory: RunMemory, persist: () => Promise<void>,
  ): Promise<void> {
    const prog = run.progress;
    const wantComments = run.options['comments'] !== false;
    const personEnv = (): ConvertEnv => ({ member: (p) => memory.people.match({ name: p.username ?? p.email ?? 'Unnamed', email: p.email ?? null }) });
    for (const plan of plans) {
      const id = plan.info.id;
      if (prog.lists_done.includes(id)) continue;
      const lm = state.lists[id]!;
      const resumedHere = prog.cursor?.list_id === id;
      let page = resumedHere ? prog.cursor!.page : 0;
      const startedFromTop = page === 0;
      prog.expected[id] = plan.info.taskCount;
      const ids = new Map<string, string>();
      memory.idMaps.set(id, ids);
      if (startedFromTop) memory.edges.set(id, []);
      let last: boolean;
      do {
        const got = await client.getTasksPage(id, page);
        last = got.last;
        this.killPages++;
        if (this.seams.killAfterPages !== undefined && this.killPages === this.seams.killAfterPages) throw new SimulatedKill('killed after a page was read');
        for (const task of got.tasks) {
          await this.writeOneTask(ctx, client, plan, lm, task, run, memory, ids, personEnv(), wantComments);
          prog.written[id] = (prog.written[id] ?? 0) + 1;
          this.killRecords++;
          if (this.seams.killAfterRecords !== undefined && this.killRecords === this.seams.killAfterRecords) throw new SimulatedKill('killed part-way through a page');
        }
        page++;
        prog.cursor = last ? undefined : { list_id: id, page };
        if (last) {
          prog.lists_done.push(id);
          if (startedFromTop) memory.complete.add(id);
          const expected = plan.info.taskCount;
          const read = prog.written[id] ?? 0;
          if (expected !== null && expected !== read) {
            this.problem(run, `List "${plan.info.name}": ClickUp says it holds ${expected} tasks and the import read ${read}. Check the list in ClickUp (archived tasks are not read), then run the import again.`);
            run.counts['lists_count_mismatch'] = (run.counts['lists_count_mismatch'] ?? 0) + 1;
          }
        }
        await persist();
      } while (!last);
    }
  }

  private async ensureOptions(lm: ListMap, fp: FieldPlan, task: CuTask, memory: RunMemory): Promise<void> {
    if (!fp.optionsFor) return;
    const fm = lm.fields[fp.key];
    if (!fm) return;
    for (const o of fp.optionsFor(task)) {
      if (fm.options?.[o.label]) continue;
      fm.options = { ...(fm.options ?? {}), [o.label]: await this.addOption(lm.database_id, fm.field_id, o) };
      memory.optionsAdded++;
    }
  }

  private async writeOneTask(
    ctx: ImportContext, client: ClickUpClient, plan: ListPlan, lm: ListMap, task: CuTask, run: RunState, memory: RunMemory, ids: Map<string, string>, convertEnv: ConvertEnv, wantComments: boolean,
  ): Promise<void> {
    const values: Record<string, unknown> = { name: titleOf(task) };
    const files: Array<{ fieldId: string; fieldName: string; items: Array<{ filename: string; url: string; size?: number }> }> = [];
    const edges: Edge[] = [];
    try {
      for (const fp of plan.fields) {
        const fm = lm.fields[fp.key];
        if (fp.how === 'dropped') continue;
        if (fp.how === 'relation') continue; // its links are read by edgesOf below: a relation is never a column destination (ticket #477)
        if (!fm) continue;
        const raw = fp.read(task);
        if (fp.how === 'attachment') {
          const items = (Array.isArray(raw) ? raw : []).filter(isRecord).flatMap((a) => (typeof a['url'] === 'string' ? [{ filename: attachmentName(a), url: a['url'] as string, ...(typeof a['size'] === 'number' ? { size: a['size'] as number } : {}) }] : []));
          if (items.length) files.push({ fieldId: fm.field_id, fieldName: fp.label, items });
          continue;
        }
        await this.ensureOptions(lm, fp, task, memory);
        const fieldEnv = fp.type === 'select' || fp.type === 'multi_select' || fp.type === 'workflow' ? { ...convertEnv, optionIds: new Map(Object.entries(fm.options ?? {})) } : convertEnv;
        const out = fp.convert!(raw, fieldEnv);
        // An absent cell is written as an explicit clear, so a value removed in ClickUp is removed here on the next run.
        values[fm.api_name] = out.value === undefined ? null : out.value;
        if (out.warning) {
          const key = `${plan.info.name}.${fp.label}|${out.warning.replace(/"[^"]*"/g, '"…"')}`;
          memory.cells.set(key, (memory.cells.get(key) ?? 0) + 1);
        }
        if ((fp.key === 'due_date' && task['due_date_time'] === true) || (fp.key === 'start_date' && task['start_date_time'] === true)) memory.dateTimesDropped++;
      }
      edges.push(...edgesOf(task, plan));

      const { id, updated } = await this.externalIdUpsert.upsert(ctx.membership, lm.database_id, lm.id_api_name, task.id, values, ctx.userId, { source: 'import' });
      ids.set(task.id, id);
      run.counts[updated ? 'updated' : 'created'] = (run.counts[updated ? 'updated' : 'created'] ?? 0) + 1;
      const created = msToDate(task['date_created']);
      const changed = msToDate(task['date_updated']);
      if (created || changed) await this.importHistory.stampTimes(lm.database_id, id, { createdAt: created, updatedAt: changed });
      memory.edges.get(plan.info.id)?.push(...edges);
      await this.writeDescription(ctx, lm.database_id, id, task);
      for (const f of files) await this.copyFiles(ctx, plan, id, f, run);
      if (wantComments) await this.copyComments(ctx, client, id, task, run, memory);
    } catch (e) {
      if (e instanceof ClickUpApiError || e instanceof SimulatedKill) throw e; // a stop of the whole run is not one record's problem
      memory.failedRecords++;
      if (memory.failedRecords <= FAILED_RECORDS_CAP) this.problem(run, `The ${itemRef('task', task.name, task.id)} of "${reportTitle(plan.info.name)}" was not imported: ${this.safeMessage(e)}`);
      if (memory.failedRecords === FAILED_RECORDS_CAP + 1) this.problem(run, `More tasks were not imported; only the first ${FAILED_RECORDS_CAP} are listed. Start the import again to retry them.`);
    }
  }

  private safeMessage(e: unknown): string {
    const m = e instanceof Error ? e.message : 'unexpected error';
    return m.slice(0, 200);
  }

  /** The description (with the checklists) is written only into a record that has none yet, so a re-run never overwrites what a person edited in StoryOS. */
  private async writeDescription(ctx: ImportContext, databaseId: string, recordId: string, task: CuTask): Promise<void> {
    const blocks = descriptionBlocks(task);
    if (blocks.length === 0) return;
    const current = await this.documentsService.get(recordId);
    if (current.version !== 0) return;
    await this.documentsService.put(ctx.workspaceId, databaseId, recordId, blocks, 0, ctx.userId, 'import').catch(() => undefined);
  }

  private async copyComments(ctx: ImportContext, client: ClickUpClient, recordId: string, task: CuTask, run: RunState, memory: RunMemory): Promise<void> {
    const comments = await client.getComments(task.id);
    // Oldest first, so the thread reads in order.
    comments.sort((a, b) => Number(a.date ?? 0) - Number(b.date ?? 0));
    for (const c of comments) {
      const at = msToDate(c.date) ?? new Date();
      const author = c.user?.username ?? c.user?.email ?? 'Unknown author';
      const memberId = c.user ? memory.people.match({ name: author, email: c.user.email ?? null }) : null;
      const body = markdownToBlocks(c.text);
      const header = { type: 'paragraph', content: [{ type: 'text', text: `${author} · ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC (from ClickUp)`, styles: { bold: true } }] };
      const outcome = await this.commentsService.importExternal(recordId, ctx.userId, memberId ? body : [header, ...body], at, `https://app.clickup.com/t/${task.id}?comment=${encodeURIComponent(c.id)}`, memberId, 'ClickUp');
      if (outcome === 'created') run.report.comments.created++;
      else run.report.comments.already_there++;
    }
  }

  private async copyFiles(ctx: ImportContext, plan: ListPlan, recordId: string, a: { fieldId: string; fieldName: string; items: Array<{ filename: string; url: string; size?: number }> }, run: RunState): Promise<void> {
    const existing = await this.db.execute(sqlAttachments(recordId, a.fieldId));
    const have = new Set((existing.rows as Array<{ filename: string }>).map((r) => r.filename));
    const max = Math.min(env().ATTACHMENT_MAX_BYTES, importedFileMaxBytes());
    for (const item of a.items) {
      const label = `${plan.info.name}.${a.fieldName}: ${item.filename.slice(0, 120)}`;
      if (have.has(item.filename.slice(0, 255))) {
        run.report.attachments.skipped_existing++;
        continue;
      }
      const fail = (why: string) => {
        run.report.attachments.failed++;
        if (run.report.attachments.failures.length < REPORT_LINES_CAP) run.report.attachments.failures.push({ what: label, why });
      };
      const got = await fetchRemoteFile(item.url, clickupFilePolicy, { maxBytes: max, transport: this.seams.transport, sleep: this.seams.sleep, now: this.seams.now });
      if (!got.ok) { fail(FILE_FAILURE_WORDS[got.reason]); continue; }
      const stored = await this.filesService.storeImportedFile(ctx.workspaceId, { filename: item.filename, body: got.body, maxBytes: max }, ctx.userId);
      if (!stored.ok) {
        fail(stored.reason === 'too_large' ? FILE_FAILURE_WORDS.too_large : stored.reason === 'type_not_allowed' ? `this kind of file is not accepted (${stored.detected})` : 'the file could not be stored');
        continue;
      }
      try {
        await this.attachmentsService.adoptImportedFile(ctx.workspaceId, recordId, a.fieldId, stored.id, ctx.userId, 'import');
        run.report.attachments.stored++;
        have.add(item.filename.slice(0, 255));
      } catch {
        fail('the file could not be attached');
      }
    }
  }

  // ───── 3. the links ─────

  private async idMapFor(listId: string, state: ClickUpState, memory: RunMemory, userId: string): Promise<Map<string, string>> {
    const held = memory.idMaps.get(listId);
    if (held && (memory.complete.has(listId) || memory.idsLoaded.has(listId))) return held;
    const lm = state.lists[listId]!;
    const out = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const page = await this.recordsService.query(lm.database_id, { sorts: [], limit: 200, ...(cursor ? { cursor } : {}) } as never, userId);
      for (const row of page.data) {
        const at = (row.values as Record<string, unknown>)[lm.id_api_name];
        if (typeof at === 'string') out.set(at, row.id);
      }
      cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
    } while (cursor);
    memory.idMaps.set(listId, out);
    memory.idsLoaded.add(listId); // NOT `complete`: that says the EDGES in memory are the whole list's, which a resumed run's are not
    return out;
  }

  /** The edges of every task of a list: from memory when this process read the list from its first page, else read again (a resumed run). */
  private async edgesFor(client: ClickUpClient, plan: ListPlan, memory: RunMemory, run: RunState): Promise<Edge[]> {
    const id = plan.info.id;
    if (memory.complete.has(id) && memory.edges.has(id)) return memory.edges.get(id)!;
    const edges: Edge[] = [];
    let page = 0;
    let last = false;
    while (!last) {
      const got = await client.getTasksPage(id, page++);
      last = got.last;
      for (const task of got.tasks) edges.push(...edgesOf(task, plan));
    }
    memory.edges.set(id, edges);
    run.counts['link_pages_reread'] = (run.counts['link_pages_reread'] ?? 0) + page;
    return edges;
  }

  private specFor(edge: Edge, srcList: string, dstList: string, names: Map<string, string>): LinkSpec | null {
    const sName = names.get(srcList) ?? 'list';
    const dName = names.get(dstList) ?? 'list';
    const same = srcList === dstList;
    switch (edge.kind) {
      case 'parent':
        return same ? { key: `parent:${srcList}`, kind: 'parent', srcList, dstList, nameA: 'Parent task', nameB: 'Subtasks', cardinality: 'one_to_many', label: `Parent task / Subtasks in "${sName}"` } : null;
      case 'link':
        return { key: `link:${srcList}:${dstList}`, kind: 'link', srcList, dstList, nameA: same ? 'Linked tasks' : `Linked tasks (${dName})`.slice(0, 100), nameB: same ? 'Linked tasks (reverse)' : `Linked tasks (${sName})`.slice(0, 100), cardinality: 'many_to_many', label: `Linked tasks between "${sName}" and "${dName}"` };
      case 'dep':
        return { key: `dep:${srcList}:${dstList}`, kind: 'dep', srcList, dstList, nameA: same ? 'Blocked by' : `Blocked by (${dName})`.slice(0, 100), nameB: same ? 'Blocking' : `Blocking (${sName})`.slice(0, 100), cardinality: 'many_to_many', label: `Dependencies between "${sName}" and "${dName}"` };
      case 'cf': {
        const f = edge.field!;
        return { key: `cf:${f.id}:${srcList}:${dstList}`, kind: 'cf', srcList, dstList, nameA: f.name.slice(0, 100), nameB: same ? `${f.name} (reverse)`.slice(0, 100) : `${f.name} (from ${sName})`.slice(0, 100), cardinality: 'many_to_many', label: `Custom field "${f.name}" from "${sName}" to "${dName}"` };
      }
    }
  }

  private async writeLinks(ctx: ImportContext, client: ClickUpClient, plans: ListPlan[], state: ClickUpState, run: RunState, memory: RunMemory): Promise<void> {
    const names = new Map(plans.map((p) => [p.info.id, p.info.name]));
    const inRun = new Set(plans.map((p) => p.info.id));
    const index = new Map<string, { listId: string; recordId: string }>();
    for (const p of plans) for (const [taskId, recordId] of await this.idMapFor(p.info.id, state, memory, ctx.userId)) index.set(taskId, { listId: p.info.id, recordId });

    const groups = new Map<string, { spec: LinkSpec; links: Map<string, Set<string>> }>();
    const unresolved = new Map<string, number>();
    const miss = (label: string) => unresolved.set(label, (unresolved.get(label) ?? 0) + 1);
    for (const p of plans) {
      const taskEdges = await this.edgesFor(client, p, memory, run);
      for (const e of taskEdges) {
        const from = index.get(e.src);
        const to = index.get(e.dst);
        if (!from || !to) { miss(e.kind === 'parent' ? 'parent task' : e.kind === 'link' ? 'linked task' : e.kind === 'dep' ? 'dependency' : `custom field "${e.field?.name}"`); continue; }
        let [src, dst] = [e.src, e.dst];
        let [srcList, dstList] = [from.listId, to.listId];
        if (e.kind === 'link' && (srcList > dstList || (srcList === dstList && src > dst))) { [src, dst] = [dst, src]; [srcList, dstList] = [dstList, srcList]; }
        const spec = this.specFor(e, srcList, dstList, names);
        if (!spec) { miss('parent task in another list'); continue; }
        const g = groups.get(spec.key) ?? { spec, links: new Map<string, Set<string>>() };
        g.links.set(src, (g.links.get(src) ?? new Set()).add(dst));
        groups.set(spec.key, g);
      }
    }
    // A relation an earlier run made whose links are gone from ClickUp is cleared, not left stale.
    for (const [key, r] of Object.entries(state.relations)) {
      if (groups.has(key) || !inRun.has(r.src_list) || !inRun.has(r.dst_list)) continue;
      groups.set(key, { spec: { key, kind: r.kind as EdgeKind, srcList: r.src_list, dstList: r.dst_list, nameA: '', nameB: '', cardinality: 'many_to_many', label: r.label }, links: new Map() });
    }

    for (const { spec, links } of groups.values()) {
      const made = await this.ensureRelation(ctx, spec, state, run);
      const rm = state.relations[spec.key];
      if (!rm) continue;
      const srcDb = state.lists[spec.srcList]!.database_id;
      const fromIds = memory.idMaps.get(spec.srcList)!;
      for (const [taskId, recordId] of fromIds) {
        const wanted: string[] = [];
        for (const t of links.get(taskId) ?? []) {
          const target = index.get(t)?.recordId;
          if (target) wanted.push(target);
        }
        if (made && wanted.length === 0) continue;
        const warning = await this.relationLinker.set(ctx.workspaceId, srcDb, recordId, rm.src_field_id, wanted, ctx.userId);
        if (warning) this.problem(run, `Links of ${spec.label} on a record were not set: ${warning}`);
        else run.counts['links'] = (run.counts['links'] ?? 0) + wanted.length;
      }
    }
    for (const [what, n] of unresolved) this.problem(run, `${n} ${what} link(s) point at tasks that were not imported (in a list you did not choose, archived, or deleted), so they were left out.`);
  }

  /** Make the relation for a group of links if it is not there. Returns true when it was made in this call. */
  private async ensureRelation(ctx: ImportContext, spec: LinkSpec, state: ClickUpState, run: RunState): Promise<boolean> {
    const existing = state.relations[spec.key];
    if (existing) {
      const alive = await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, [existing.src_field_id, existing.dst_field_id]), isNull(fieldsTable.deletedAt)), columns: { id: true } });
      if (alive.length === 2) return false;
      this.problem(run, `A relation field made for ${existing.label} was deleted, so the import made the relation again.`);
    }
    if (!spec.nameA) return false; // nothing to name it: an old relation with no links this run
    const a = state.lists[spec.srcList]!;
    const b = state.lists[spec.dstList]!;
    let nameA = spec.nameA;
    let nameB = spec.nameB;
    for (let attempt = 0; ; attempt++) {
      try {
        const created = await this.relationsService.create(ctx.membership, { database_a_id: a.database_id, database_b_id: b.database_id, cardinality: spec.cardinality, field_a_name: nameA, field_b_name: nameB });
        const rm: RelationMap = { relation_id: created.id, kind: spec.kind, src_list: spec.srcList, dst_list: spec.dstList, src_field_id: created.field_a.id, dst_field_id: created.field_b.id, label: spec.label };
        state.relations[spec.key] = rm;
        run.counts['relations_made'] = (run.counts['relations_made'] ?? 0) + 1;
        return true;
      } catch (e) {
        if (attempt < 3 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) {
          nameA = `${spec.nameA.slice(0, 80)} (ClickUp${attempt ? ` ${attempt + 1}` : ''})`;
          nameB = `${spec.nameB.slice(0, 80)} (ClickUp${attempt ? ` ${attempt + 1}` : ''}${a.database_id === b.database_id ? ', reverse' : ''})`;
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

  private finishReport(plans: ListPlan[], run: RunState): void {
    const add = (list: Array<{ what: string; why: string }>, line: { what: string; why: string }) => {
      if (!list.some((l) => l.what === line.what)) list.push(line);
    };
    const dropped: DroppedField[] = droppedOf(plans);
    for (const d of dropped) add(run.report.did_not_come_across, { what: `${d.list} / ${d.field} (${d.source})`, why: d.why });
    for (const s of staticCopiesOf(plans)) add(run.report.static_copies, { what: `${s.list} / ${s.field} (${s.source})`, why: 'it does not recalculate in StoryOS' });
    for (const p of plans) for (const fp of p.fields) if (fp.how !== 'dropped' && fp.how !== 'static_copy' && fp.lost) add(run.report.did_not_come_across, { what: `${p.info.name} / ${fp.label} (${fp.source})`, why: fp.lost });
    run.report.lists = plans.map((p) => ({ space: p.info.spaceName, folder: p.info.folderName, list: p.info.name, tasks: run.progress.written[p.info.id] ?? 0, clickup_count: p.info.taskCount }));
    if (run.options['comments'] === false) add(run.report.did_not_come_across, { what: 'Task comments', why: 'the import was started with comments switched off' });
  }

  private finalCounts(run: RunState, memory: RunMemory): void {
    const people = memory.people.report();
    run.report.people = { seen: people.linear_people, matched: people.matched, unmatched: people.unmatched };
    run.report.cells_not_written = [...memory.cells.entries()].slice(0, CELLS_CAP).map(([key, count]) => {
      const [field, reason] = key.split('|') as [string, string];
      return { field, reason, count };
    });
    let tasks = 0;
    for (const n of Object.values(run.progress.written)) tasks += n;
    run.counts['tasks'] = tasks;
    run.counts['lists'] = run.list_ids.length;
    run.counts['attachments'] = run.report.attachments.stored;
    run.counts['comments'] = run.report.comments.created;
    run.counts['tasks_failed'] = memory.failedRecords;
    run.counts['options_added_while_reading'] = memory.optionsAdded;
    run.counts['fields_not_imported'] = run.report.did_not_come_across.length;
    run.counts['static_copy_fields'] = run.report.static_copies.length;
    if (memory.dateTimesDropped > 0) run.counts['dates_with_a_time_cut_to_the_day'] = memory.dateTimesDropped;
  }

  // ───── status and report ─────

  /**
   * Ticket #1558 - the StoryOS space ids this run's lists were written into, in the run's list order, once each. A list not reached yet has
   * no entry. Read from the list map (its `space_id` is the space map's `space_id`: a list is only reused while the two agree).
   */
  async spaceIdsOf(workspaceId: string, run: RunState): Promise<string[]> {
    const { lists } = await this.store.read(workspaceId);
    return [...new Set(run.list_ids.map((id) => lists[id]?.space_id).filter((id): id is string => Boolean(id)))];
  }

  async runOf(workspaceId: string, runId: string): Promise<RunState | null> {
    const state: ClickUpState = await this.store.read(workspaceId);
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
  readState(workspaceId: string): Promise<ClickUpState> {
    return this.store.read(workspaceId);
  }
}

/** A file name for an attachment: ClickUp's title, with its extension when the title lost it. */
function attachmentName(a: Record<string, unknown>): string {
  const title = typeof a['title'] === 'string' && a['title'].trim() ? a['title'].trim() : typeof a['id'] === 'string' ? a['id'] : 'file';
  const ext = typeof a['extension'] === 'string' && /^[A-Za-z0-9]{1,10}$/.test(a['extension']) ? a['extension'] : null;
  return ext && !title.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? `${title}.${ext}` : title;
}

/** The links one task names (the same reading `writeOneTask` does, for a list read again). */
function edgesOf(task: CuTask, plan: ListPlan): Edge[] {
  const edges: Edge[] = [];
  for (const fp of plan.fields) {
    if (fp.how !== 'relation' || !fp.relation) continue;
    const raw = fp.read(task);
    for (const t of Array.isArray(raw) ? raw.filter(isRecord) : []) if (typeof t['id'] === 'string') edges.push({ kind: 'cf', src: task.id, dst: t['id'], field: { id: fp.relation.fieldId, name: fp.relation.name } });
  }
  if (typeof task['parent'] === 'string' && task['parent']) edges.push({ kind: 'parent', src: task.id, dst: task['parent'] });
  for (const l of (Array.isArray(task['linked_tasks']) ? task['linked_tasks'] : []).filter(isRecord)) {
    const other = l['task_id'] === task.id ? l['link_id'] : l['task_id'];
    if (typeof other === 'string' && other !== task.id) edges.push({ kind: 'link', src: task.id, dst: other });
  }
  for (const d of (Array.isArray(task['dependencies']) ? task['dependencies'] : []).filter(isRecord)) {
    if (d['task_id'] === task.id && typeof d['depends_on'] === 'string') edges.push({ kind: 'dep', src: task.id, dst: d['depends_on'] });
  }
  return edges;
}

const sqlAttachments = (recordId: string, fieldId: string) => sql`SELECT filename FROM attachments WHERE record_id = ${recordId} AND field_id = ${fieldId}`;

