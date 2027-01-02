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
import { AsanaApiError, AsanaClient, isAsanaGid } from './asana-client';
import { asanaFilePolicy, FILE_FAILURE_WORDS } from './asana-files';
import { asanaDate, descriptionBlocks, foreignCustomFields, membershipOf, NOT_IMPORTED, projectGidsOf, titleOf } from './asana-mapping';
import type { ConvertEnv, FieldPlan, PlannedOption } from './asana-mapping';
import { droppedOf, orderProjects, planProject, staticCopiesOf } from './asana-plan';
import type { DroppedField, ProjectInfo, ProjectPlan } from './asana-plan';
import { DEFAULT_MAX_API_CALLS } from './asana-options';
import { AsanaRunStore, LOCK_STALE_MS, RUNS_KEPT } from './asana-run-store';
import type { AsanaState, FieldMap, ListMap, ProjectsDbMap, RelationMap, RunState, SpaceMap } from './asana-run-store';
import { isRecord } from './asana-types';
import type { AsProject, AsTask } from './asana-types';
import { connectionTokenFor } from './asana-token';

/**
 * Ticket #1505 - the Asana importer: projects, sections, tasks and what hangs off them into StoryOS in one operation, safe to run again. The
 * same shape as the ClickUp importer (ticket #1504), and the same checkpointing: a run that dies resumes instead of starting over.
 *   1. SCHEMA. What the person chose is resolved into projects, each project's sections and custom fields are read, and the structure is made
 *      once: a space per Asana workspace, a folder per team, a database per project, a field per property, an "Asana projects" database with
 *      one record per project, a many-to-many "Projects" relation from every task database to it, and a hidden unique "Asana ID" field per
 *      database (the idempotency key: the task gid).
 *   2. TASKS, 100 to a page by the offset Asana returns, a project at a time, to the LAST page; the number read is checked against Asana's own
 *      count. A task in several projects is written ONCE, in the OLDEST selected project it belongs to (its HOME); the other projects only
 *      link to it. Each task's subtasks are read and written with it; its description, comments and files are written while the file
 *      addresses are fresh (they last about two minutes).
 *   3. LINKS, once every task exists: subtasks, dependencies and each task's projects become real relations.
 * NOBODY IS INVITED. THE TOKEN is read from the sealed connection for the run and is never stored, returned or logged, and never sent to
 * the file host (asana-files.ts).
 */

export class SimulatedKill extends Error {}

export interface AsanaSeams {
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
const SECTION_EXAMPLES = 10;
const CELLS_CAP = 200;
const REPORT_LINES_CAP = 300;
const MAX_DEPTH = 8;
export const MAX_PROJECTS = 100;

type EdgeKind = 'parent' | 'dep' | 'proj';
interface Edge {
  kind: EdgeKind;
  src: string;
  dst: string;
}

interface RunMemory {
  /** Task gid to StoryOS record id, per project (the project the task is HOMED in). */
  idMaps: Map<string, Map<string, string>>;
  edges: Map<string, Edge[]>;
  complete: Set<string>;
  idsLoaded: Set<string>;
  people: MemberMatcher;
  cells: Map<string, number>;
  failedRecords: number;
  optionsAdded: number;
  /** Project gid to its place in the selection (oldest first): the lowest decides a task's home. */
  rank: Map<string, number>;
  /** Asana project gid to the StoryOS record in the "Asana projects" database. */
  projectRecords: Map<string, string>;
  sharedSeen: number;
  orphanSubtasks: number;
  tasksInSeveralProjects: number;
  /** Project gid to its name, for the report. */
  projectNames: Map<string, string>;
  /** Task gid to the project it was ALREADY imported into by an earlier run (decided once: a later run never moves it). */
  placed: Map<string, string>;
  /** Tasks left where an earlier run put them, in a project this run does not include (not rewritten). */
  keptOutside: number;
  /** `task|project` pairs already counted as a section that does not drive Status (so a page read twice is counted once). */
  sectionKeys: Set<string>;
}

interface LinkSpec {
  key: string;
  kind: 'parent' | 'dep';
  srcList: string;
  dstList: string;
  nameA: string;
  nameB: string;
  cardinality: 'one_to_many' | 'many_to_many';
  label: string;
}

export interface ParsedItem {
  kind: 'workspace' | 'team' | 'project';
  id: string;
}

/** `workspace:123`, `team:456`, `project:789`: the ids `list` hands out. Anything else is refused before a call is made. */
export function parseItem(raw: string): ParsedItem {
  const m = /^(workspace|team|project):(\d{1,20})$/.exec(raw.trim());
  if (!m || !isAsanaGid(m[2]!)) throw new UnprocessableEntityException(`"${raw.slice(0, 40)}" is not an Asana workspace, team or project id. Use the ids from the list: workspace:123, team:456 or project:789.`);
  return { kind: m[1] as ParsedItem['kind'], id: m[2]! };
}

@Injectable()
export class AsanaImportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(AsanaImportService.name);
  /** Test seams: unset in production. */
  seams: AsanaSeams = {};
  private killPages = 0;
  private killRecords = 0;
  private readonly inflight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly connectionsService: ConnectionsService,
    private readonly store: AsanaRunStore,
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
      where: and(eq(connections.workspaceId, workspaceId), eq(connections.provider, 'asana'), eq(connections.status, 'active')),
      columns: { id: true },
    });
    return Boolean(row);
  }

  private async token(workspaceId: string): Promise<string> {
    const token = await connectionTokenFor(this.db, this.connectionsService, workspaceId);
    if (!token) throw new UnprocessableEntityException('Asana is not connected. Connect it first on the Asana page under Settings, Integrations.');
    return token;
  }

  private client(token: string, extra: { maxCalls?: number; sleep?: (ms: number) => Promise<void> } = {}): AsanaClient {
    return new AsanaClient({
      token,
      transport: this.seams.transport,
      sleep: extra.sleep ?? this.seams.sleep,
      now: this.seams.now,
      ...(this.seams.minIntervalMs !== undefined ? { minIntervalMs: this.seams.minIntervalMs } : {}),
      ...(this.seams.rateLimitFallbackMs !== undefined ? { rateLimitFallbackMs: this.seams.rateLimitFallbackMs } : {}),
      ...(extra.maxCalls !== undefined ? { maxCalls: extra.maxCalls } : {}),
    });
  }

  /** An Asana failure as the person should read it: the words are the client's own (fixed set), never the other side's. */
  private asHttp(error: unknown): never {
    if (error instanceof AsanaApiError) throw new UnprocessableEntityException(error.message);
    throw error;
  }

  // ───── reading (no writes) ─────

  /** Everything the token can see, as things to choose: workspaces, teams and projects. No task is counted (that costs a call a project; the preview does it). */
  async listItems(ctx: ImportContext): Promise<ImportListItem[]> {
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const out: ImportListItem[] = [];
      for (const ws of await api.getWorkspaces()) {
        const projects = await api.getWorkspaceProjects(ws.gid);
        out.push({ id: `workspace:${ws.gid}`, name: ws.name, kind: 'workspace', counts: { projects: projects.length, tasks: null } });
        if (ws.is_organization) {
          for (const t of await api.getTeams(ws.gid)) {
            const inTeam = projects.filter((p) => p.team?.gid === t.gid);
            out.push({ id: `team:${t.gid}`, name: `${ws.name} / ${t.name}`, kind: 'team', counts: { projects: inTeam.length, tasks: null } });
          }
        }
        for (const p of projects) out.push({ id: `project:${p.gid}`, name: `${ws.name} / ${p.team ? `${p.team.name} / ` : ''}${p.name}`, kind: 'project', counts: { tasks: null } });
      }
      return out;
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** The projects the chosen items are, as gids in the order that decides a task's home (oldest first). Reads the hierarchy only. */
  private async resolveGids(client: AsanaClient, items: string[]): Promise<string[]> {
    const gids = new Set<string>();
    for (const item of items.map(parseItem)) {
      if (item.kind === 'workspace') for (const p of await client.getWorkspaceProjects(item.id)) gids.add(p.gid);
      else if (item.kind === 'team') for (const p of await client.getTeamProjects(item.id)) gids.add(p.gid);
      else gids.add(item.id);
    }
    if (gids.size === 0) throw new UnprocessableEntityException('What you chose holds no projects, so there is nothing to import.');
    if (gids.size > MAX_PROJECTS) throw new UnprocessableEntityException(`What you chose holds ${gids.size} projects; one import takes at most ${MAX_PROJECTS}. Choose fewer workspaces or teams.`);
    return orderProjects([...gids].map((gid) => ({ gid }))).map((p) => p.gid);
  }

  /** Each project read in full for planning: itself, its sections and Asana's own task count (three calls). */
  private async loadInfos(client: AsanaClient, gids: string[]): Promise<ProjectInfo[]> {
    const out: ProjectInfo[] = [];
    for (const gid of gids) {
      const project: AsProject = await client.getProject(gid);
      if (!project.workspace) throw new UnprocessableEntityException(`Asana did not say which workspace project ${gid} is in.`);
      const sections = await client.getSections(gid);
      const taskCount = await client.getTaskCount(gid);
      out.push({
        gid, name: project.name, workspaceGid: project.workspace.gid, workspaceName: project.workspace.name || 'Asana',
        teamGid: project.team?.gid ?? null, teamName: project.team?.name ?? null, taskCount, sections: sections.map((s) => s.name), project,
      });
    }
    return out;
  }

  /** Reads the plan of each chosen project. Writes nothing. */
  async dryRun(ctx: ImportContext, items: string[]): Promise<{ plans: ProjectPlan[]; api_calls: number; hierarchy_calls: number }> {
    items.forEach(parseItem);
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const gids = await this.resolveGids(api, items);
      const hierarchy = api.callCount;
      const plans = (await this.loadInfos(api, gids)).map(planProject);
      return { plans, api_calls: api.callCount, hierarchy_calls: hierarchy };
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** What the chosen items hold now, by Asana's own counts (the shell's start-time growth check). */
  async currentTotal(ctx: ImportContext, items: string[]): Promise<number | null> {
    const api = this.client(await this.token(ctx.workspaceId));
    try {
      const counts: Array<number | null> = [];
      for (const gid of await this.resolveGids(api, items)) counts.push(await api.getTaskCount(gid));
      return counts.every((c) => c !== null) ? counts.reduce<number>((n, c) => n + (c ?? 0), 0) : null;
    } catch (e) {
      return this.asHttp(e);
    }
  }

  // ───── running ─────

  settled(workspaceId: string): Promise<void> | undefined {
    return this.inflight.get(workspaceId);
  }

  async start(ctx: ImportContext, items: string[], options: Record<string, string | number | boolean>): Promise<{ run_id: string; started_at: string }> {
    if (items.length === 0) throw new UnprocessableEntityException('Choose at least one workspace, team or project to import.');
    items.forEach(parseItem);
    await this.token(ctx.workspaceId);
    const wanted = [...new Set(items)].sort();
    const now = new Date(this.seams.now?.() ?? Date.now());

    const before = await this.store.read(ctx.workspaceId);
    const resumable = Object.values(before.runs)
      .filter((r) => r.state !== 'done' && [...r.items].sort().join(',') === wanted.join(','))
      .sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const runId = resumable?.run_id ?? randomUUID();

    const claim = await this.store.claim(ctx.workspaceId, runId, now);
    if (!claim.claimed) throw new ConflictException('An Asana import is already running in this workspace. Wait for it to finish, then start again.');

    const run: RunState = resumable
      ? { ...resumable, state: 'running', error: null, finished_at: null, heartbeat_at: now.toISOString(), options, started_by: ctx.userId }
      : {
          run_id: runId, state: 'running', items: wanted, list_ids: [], started_by: ctx.userId, options, started_at: now.toISOString(), heartbeat_at: now.toISOString(), finished_at: null, error: null,
          progress: { phase: 'schema', projects_done: [], written: {}, seen: {}, subtasks: {}, expected: {} }, counts: { created: 0, updated: 0 }, api_calls: 0, rate_limited: 0,
          report: {
            did_not_come_across: [], static_copies: [], problems: [], projects: [], people: { seen: 0, matched: 0, unmatched: [] },
            attachments: { stored: 0, skipped_existing: 0, failed: 0, external: 0, failures: [] }, comments: { created: 0, already_there: 0, skipped: 0 }, cells_not_written: [], sections_not_used_as_status: { count: 0, examples: [] },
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
        this.log.warn(`Could not resume the Asana import ${stale.run_id}: ${errorForLog(e)}`);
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
    let client: AsanaClient | undefined;
    const persist = async () => {
      run.api_calls = callsBefore + (client?.callCount ?? 0);
      run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
      run.heartbeat_at = new Date(this.seams.now?.() ?? Date.now()).toISOString();
      state = { ...state, runs: { ...state.runs, [runId]: run } };
      await this.store.merge(ws, { runs: this.trim(state.runs, runId), spaces: state.spaces, lists: state.lists, relations: state.relations });
      await this.store.heartbeat(ws, runId, new Date(run.heartbeat_at));
    };
    const memory: RunMemory = {
      idMaps: new Map(), edges: new Map(), complete: new Set(), idsLoaded: new Set(), cells: new Map(), failedRecords: 0, optionsAdded: 0,
      rank: new Map(), projectRecords: new Map(), sharedSeen: 0, orphanSubtasks: 0, tasksInSeveralProjects: 0, projectNames: new Map(), placed: new Map(), keptOutside: 0, sectionKeys: new Set(),
      people: new MemberMatcher(await this.memberDirectory(ws)),
    };
    try {
      const token = await this.token(ws);
      const api = this.client(token, { maxCalls: Math.max(0, maxCalls - callsBefore), sleep: sleepAlive });
      client = api;
      const gids = await this.resolveGids(api, run.items);
      run.list_ids = gids;
      const plans = (await this.loadInfos(api, gids)).map(planProject);
      const prog = run.progress;
      plans.forEach((p, i) => { memory.rank.set(p.info.gid, i); memory.projectNames.set(p.info.gid, p.info.name); });

      if (prog.phase === 'schema') {
        for (const plan of plans) await this.ensureStructure(ctx, plan, state, run);
        prog.phase = 'records';
        await persist();
      }
      if (prog.phase === 'records' || prog.phase === 'links') memory.placed = await this.loadPlacements(state, ctx.userId);
      if (prog.phase === 'records' || prog.phase === 'links') await this.writeProjectRecords(ctx, plans, state, run, memory);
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
      if (error instanceof SimulatedKill) return;
      run.state = 'failed';
      run.finished_at = new Date().toISOString();
      run.error = error instanceof AsanaApiError || error instanceof UnprocessableEntityException || error instanceof ConflictException
        ? error.message
        : 'The import stopped because of an unexpected error. Start it again to continue from where it stopped; if it stops again, the server log has the detail.';
      if (!(error instanceof AsanaApiError) && !(error instanceof UnprocessableEntityException)) this.log.error(`Asana import ${runId} failed: ${errorForLog(error)}`);
      try {
        this.finalCounts(run, memory);
        run.api_calls = callsBefore + (client?.callCount ?? 0);
        run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
        state = { ...state, runs: { ...state.runs, [runId]: run } };
        await this.store.merge(ws, { runs: this.trim(state.runs, runId), spaces: state.spaces, lists: state.lists, relations: state.relations });
      } catch (e) {
        this.log.error(`Could not save the failed state of Asana import ${runId}: ${errorForLog(e)}`);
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

  private async ensureStructure(ctx: ImportContext, plan: ProjectPlan, state: AsanaState, run: RunState): Promise<void> {
    const info = plan.info;
    const space = await this.ensureSpace(ctx, info, state, run);
    let folderId: string | null = null;
    if (info.teamGid) {
      const known = space.folders[info.teamGid];
      const alive = known ? await this.db.query.spaceFolders.findFirst({ where: eq(spaceFolders.id, known.folder_id), columns: { id: true } }) : null;
      if (known && alive) folderId = known.folder_id;
      else {
        if (known) this.problem(run, `The folder made for Asana team "${info.teamName}" was deleted, so the import made it again.`);
        const created = await this.foldersService.create(ctx.membership, space.space_id, { name: (info.teamName ?? 'Team').slice(0, 100) });
        space.folders[info.teamGid] = { folder_id: created.id, name: info.teamName ?? 'Team' };
        folderId = created.id;
      }
    }
    await this.ensureProjectsDb(ctx, space, info, run);

    let lm = state.lists[info.gid];
    const live = lm ? await this.db.query.databases.findFirst({ where: and(eq(databases.id, lm.database_id), isNull(databases.deletedAt)), columns: { id: true } }) : null;
    if (!lm || !live || lm.space_id !== space.space_id) {
      if (lm) this.problem(run, `The database made for project "${info.name}" was deleted, so the import made it again.`);
      const db = await this.databasesService.create(ctx.membership, { space_id: space.space_id, name: info.name.slice(0, 100) });
      if (folderId) await this.databasesService.update(ctx.membership, db.id, { folder_id: folderId });
      const idField = await this.createFieldFreeName(db.id, { display_name: 'Asana ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true }, description: 'The Asana task id this record was imported from. The import uses it to update this record instead of making a second one: leave it as it is.' });
      lm = { name: info.name, space_id: space.space_id, database_id: db.id, id_field_id: idField.id, id_api_name: idField.apiName, fields: {} };
      state.lists[info.gid] = lm;
      for (const [k, r] of Object.entries(state.relations)) if (r.src_list === info.gid || r.dst_list === info.gid) delete state.relations[k];
    }
    lm.name = info.name;
    await this.ensureFields(plan, lm, run);
    await this.ensureProjectRelation(ctx, info, lm, space, state, run);
  }

  private async ensureSpace(ctx: ImportContext, info: ProjectInfo, state: AsanaState, run: RunState): Promise<SpaceMap> {
    let sm = state.spaces[info.workspaceGid];
    const live = sm ? await this.db.query.spaces.findFirst({ where: and(eq(spaces.id, sm.space_id), isNull(spaces.deletedAt)), columns: { id: true } }) : null;
    if (!sm || !live) {
      if (sm) this.problem(run, `The space made for Asana workspace "${info.workspaceName}" was deleted, so the import made it again (its projects are made again too).`);
      const created = await this.spacesService.create(ctx.workspaceId, { name: info.workspaceName.slice(0, 100) }, { userId: ctx.userId });
      if (sm) for (const [id, l] of Object.entries(state.lists)) if (l.space_id === sm.space_id) delete state.lists[id];
      sm = { name: info.workspaceName, space_id: created.id, folders: {} };
      state.spaces[info.workspaceGid] = sm;
    }
    sm.name = info.workspaceName;
    return sm;
  }

  /** The "Asana projects" database of a space: one record per project, the thing every task is linked to. */
  private async ensureProjectsDb(ctx: ImportContext, space: SpaceMap, info: ProjectInfo, run: RunState): Promise<ProjectsDbMap> {
    let pm = space.projects_db;
    const live = pm ? await this.db.query.databases.findFirst({ where: and(eq(databases.id, pm.database_id), isNull(databases.deletedAt)), columns: { id: true } }) : null;
    if (!pm || !live) {
      if (pm) this.problem(run, `The "Asana projects" database of "${info.workspaceName}" was deleted, so the import made it again.`);
      const db = await this.databasesService.create(ctx.membership, { space_id: space.space_id, name: 'Asana projects' });
      const idField = await this.createFieldFreeName(db.id, { display_name: 'Asana ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true }, description: 'The Asana project id this record was imported from. Leave it as it is.' });
      pm = { database_id: db.id, id_field_id: idField.id, id_api_name: idField.apiName, fields: {} };
      space.projects_db = pm;
    }
    const defs: Array<{ key: string; name: string; type: 'text' | 'user' | 'date'; config: Record<string, unknown> }> = [
      { key: 'team', name: 'Team', type: 'text', config: {} },
      { key: 'owner', name: 'Owner', type: 'user', config: { multi: false } },
      { key: 'start_on', name: 'Start date', type: 'date', config: { include_time: false } },
      { key: 'due_on', name: 'Due date', type: 'date', config: { include_time: false } },
    ];
    const known = Object.values(pm.fields).map((f) => f.field_id);
    const alive = new Set(known.length ? (await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, known), isNull(fieldsTable.deletedAt)), columns: { id: true } })).map((r) => r.id) : []);
    for (const d of defs) {
      const fm = pm.fields[d.key];
      if (fm && alive.has(fm.field_id)) continue;
      const created = await this.createFieldFreeName(pm.database_id, { display_name: d.name, type: d.type, config: d.config } as Parameters<FieldsService['create']>[1]);
      pm.fields[d.key] = { field_id: created.id, api_name: created.apiName, type: d.type };
    }
    return pm;
  }

  private async ensureFields(plan: ProjectPlan, lm: ListMap, run: RunState): Promise<void> {
    const mapped = plan.fields.filter((f) => f.how !== 'dropped');
    const knownIds = Object.values(lm.fields).map((f) => f.field_id);
    const alive = new Set(knownIds.length ? (await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, knownIds), isNull(fieldsTable.deletedAt)), columns: { id: true } })).map((r) => r.id) : []);
    const idFieldAlive = (await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.id, lm.id_field_id), isNull(fieldsTable.deletedAt)), columns: { id: true } })) !== undefined;
    if (!idFieldAlive) {
      const idField = await this.createFieldFreeName(lm.database_id, { display_name: 'Asana ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true } });
      lm.id_field_id = idField.id;
      lm.id_api_name = idField.apiName;
      this.problem(run, `The "Asana ID" field of "${plan.info.name}" was deleted, so the import made it again. Records already imported are found by it again only after this run rewrites it.`);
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
      const display_name = attempt === 0 ? input.display_name : `${input.display_name.slice(0, 80)} (Asana${attempt > 1 ? ` ${attempt}` : ''})`;
      try {
        const created = await this.fieldsService.create(databaseId, { ...input, display_name });
        return { id: created.id, apiName: created.apiName };
      } catch (e) {
        if (attempt < 4 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) continue;
        throw e;
      }
    }
  }

  /** The many-to-many "Projects" relation from a project's task database to the "Asana projects" database of its space. */
  private async ensureProjectRelation(ctx: ImportContext, info: ProjectInfo, lm: ListMap, space: SpaceMap, state: AsanaState, run: RunState): Promise<void> {
    const key = `proj:${info.gid}`;
    const existing = state.relations[key];
    if (existing) {
      const alive = await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, [existing.src_field_id, existing.dst_field_id]), isNull(fieldsTable.deletedAt)), columns: { id: true } });
      if (alive.length === 2) return;
      this.problem(run, `The "Projects" relation of "${info.name}" was deleted, so the import made it again.`);
    }
    const pm = space.projects_db!;
    let nameA = 'Projects';
    let nameB = `Tasks (${info.name})`.slice(0, 100);
    for (let attempt = 0; ; attempt++) {
      try {
        const created = await this.relationsService.create(ctx.membership, { database_a_id: lm.database_id, database_b_id: pm.database_id, cardinality: 'many_to_many', field_a_name: nameA, field_b_name: nameB });
        state.relations[key] = { relation_id: created.id, kind: 'proj', src_list: info.gid, dst_list: `pdb:${info.workspaceGid}`, src_field_id: created.field_a.id, dst_field_id: created.field_b.id, label: `Projects of "${info.name}"` };
        run.counts['relations_made'] = (run.counts['relations_made'] ?? 0) + 1;
        return;
      } catch (e) {
        if (attempt < 3 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) {
          nameA = `Projects (Asana${attempt ? ` ${attempt + 1}` : ''})`;
          nameB = `Tasks (${info.name.slice(0, 70)}, Asana${attempt ? ` ${attempt + 1}` : ''})`;
          continue;
        }
        throw e;
      }
    }
  }

  // ───── 2. the project records and the tasks ─────

  /** One record per project in the space's "Asana projects" database, written (updated) on every run: the thing a task is linked to. No API call. */
  private async writeProjectRecords(ctx: ImportContext, plans: ProjectPlan[], state: AsanaState, run: RunState, memory: RunMemory): Promise<void> {
    for (const plan of plans) {
      const info = plan.info;
      const pm = state.spaces[info.workspaceGid]?.projects_db;
      if (!pm) continue;
      const p = info.project;
      const values: Record<string, unknown> = { name: titleOf({ gid: info.gid, name: info.name }) };
      const set = (key: string, v: unknown) => { const f = pm.fields[key]; if (f) values[f.api_name] = v; };
      set('team', info.teamName);
      set('owner', p.owner ? memory.people.match({ name: p.owner.name ?? p.owner.email ?? 'Unnamed', email: p.owner.email ?? null }) : null);
      set('start_on', p.start_on);
      set('due_on', p.due_on);
      const { id } = await this.externalIdUpsert.upsert(ctx.membership, pm.database_id, pm.id_api_name, info.gid, values, ctx.userId, { source: 'import' });
      memory.projectRecords.set(info.gid, id);
      if (p.notes.trim()) await this.writeDescription(ctx, pm.database_id, id, { gid: info.gid, name: info.name, notes: p.notes });
    }
    run.counts['project_records'] = plans.length;
  }

  private isFatal(e: unknown): boolean {
    if (e instanceof SimulatedKill) return true;
    if (!(e instanceof AsanaApiError)) return false;
    return !(e.failure === 'not_found' || e.failure === 'forbidden' || e.failure === 'bad_response');
  }

  private async writeRecords(
    ctx: ImportContext, client: AsanaClient, plans: ProjectPlan[], state: AsanaState, run: RunState, memory: RunMemory, persist: () => Promise<void>,
  ): Promise<void> {
    const prog = run.progress;
    const wantComments = run.options['comments'] !== false;
    const wantFiles = run.options['files'] !== false;
    const rank = new Map(plans.map((p, i) => [p.info.gid, i]));
    const planOf = new Map(plans.map((p) => [p.info.gid, p]));
    const personEnv = (): ConvertEnv => ({ member: (p) => memory.people.match({ name: p.name ?? p.email ?? 'Unnamed', email: p.email ?? null }) });
    for (const plan of plans) {
      const id = plan.info.gid;
      if (prog.projects_done.includes(id)) continue;
      const resumedHere = prog.cursor?.list_id === id;
      let offset: string | null = resumedHere ? prog.cursor!.offset : null;
      let startedFromTop = offset === null;
      prog.expected[id] = plan.info.taskCount;
      memory.idMaps.set(id, new Map());
      if (startedFromTop) memory.edges.set(id, []);
      let restarts = 0;
      for (;;) {
        let got;
        try {
          got = await client.getTasksPage(id, offset);
        } catch (e) {
          if (e instanceof AsanaApiError && e.failure === 'bad_offset' && offset !== null && restarts === 0) {
            restarts++;
            // The page marker expired while the run was stopped: start this project's tasks again from the top (the writes are updates, not duplicates).
            this.problem(run, `Project "${plan.info.name}": Asana's page marker expired while the import was stopped, so its tasks were read again from the start.`);
            offset = null;
            startedFromTop = true;
            prog.written[id] = 0;
            prog.seen[id] = 0;
            prog.subtasks[id] = 0;
            memory.idMaps.set(id, new Map());
            memory.edges.set(id, []);
            continue;
          }
          throw e;
        }
        const next: string | null = got.next;
        this.killPages++;
        if (this.seams.killAfterPages !== undefined && this.killPages === this.seams.killAfterPages) throw new SimulatedKill('killed after a page was read');
        for (const task of got.items) {
          prog.seen[id] = (prog.seen[id] ?? 0) + 1;
          const inSelection = projectGidsOf(task).filter((g) => rank.has(g));
          const { home: homeGid, outside } = this.homeOf(task, inSelection, memory, id);
          if (typeof (task['parent'] as { gid?: unknown } | null | undefined)?.gid === 'string') {
            // A subtask that was also put in a project: it is written through its parent, so it is not written a second time here.
            memory.orphanSubtasks++;
            continue;
          }
          if (outside) { if (id === inSelection[0]) memory.keptOutside++; continue; }
          if (homeGid !== id) { memory.sharedSeen++; continue; }
          if (inSelection.length > 1) memory.tasksInSeveralProjects++;
          const homePlan = planOf.get(homeGid)!;
          await this.writeTree(ctx, client, homePlan, state.lists[homeGid]!, task, run, memory, personEnv(), wantComments, wantFiles, null, inSelection, 0);
          prog.written[id] = (prog.written[id] ?? 0) + 1;
          this.killRecords++;
          if (this.seams.killAfterRecords !== undefined && this.killRecords === this.seams.killAfterRecords) throw new SimulatedKill('killed part-way through a page');
        }
        offset = next;
        prog.cursor = next ? { list_id: id, offset: next } : undefined;
        if (!next) {
          prog.projects_done.push(id);
          if (startedFromTop) memory.complete.add(id);
          const expected = plan.info.taskCount;
          const read = prog.seen[id] ?? 0;
          const subs = prog.subtasks[id] ?? 0;
          // Asana does not say whether its count includes subtasks, so either reading of it is accepted; only a number that fits neither is reported.
          if (expected !== null && expected !== read && expected !== read + subs) {
            this.problem(run, `Project "${plan.info.name}": Asana says it holds ${expected} tasks and the import read ${read} (and ${subs} subtasks under them). Check the project in Asana (archived or deleted tasks are not read), then run the import again.`);
            run.counts['projects_count_mismatch'] = (run.counts['projects_count_mismatch'] ?? 0) + 1;
          }
        }
        await persist();
        if (!next) break;
      }
    }
  }

  /**
   * Where a task lives. DECIDED ONCE: a task an earlier run imported into project B stays in B when a later run also includes a project with a
   * LOWER id (it only gains the extra "Projects" link); otherwise it goes to the lowest-id chosen project it is in. If the project it lives in is not
   * part of this run, it is left alone (`outside`), never copied into another database.
   */
  private homeOf(task: AsTask, inSelection: string[], memory: RunMemory, fallback: string): { home: string; outside: boolean } {
    const placed = memory.placed.get(task.gid);
    if (placed && projectGidsOf(task).includes(placed)) return { home: placed, outside: !memory.rank.has(placed) };
    return { home: inSelection.length ? inSelection.reduce((a, b) => (memory.rank.get(a)! <= memory.rank.get(b)! ? a : b)) : fallback, outside: false };
  }

  /** Every task an earlier run wrote, by Asana id, to the project's database it lives in (reads StoryOS only, no Asana call). */
  private async loadPlacements(state: AsanaState, userId: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const [projectGid, lm] of Object.entries(state.lists)) {
      let cursor: string | undefined;
      try {
        do {
          const page = await this.recordsService.query(lm.database_id, { sorts: [], limit: 200, ...(cursor ? { cursor } : {}) } as never, userId);
          for (const row of page.data) {
            const at = (row.values as Record<string, unknown>)[lm.id_api_name];
            if (typeof at === 'string' && !out.has(at)) out.set(at, projectGid);
          }
          cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
        } while (cursor);
      } catch {
        // a database that was deleted holds nothing to keep a task in; the structure step makes it again
      }
    }
    return out;
  }

  private async ensureOptions(lm: ListMap, fp: FieldPlan, task: AsTask, memory: RunMemory): Promise<void> {
    if (!fp.optionsFor) return;
    const fm = lm.fields[fp.key];
    if (!fm) return;
    for (const o of fp.optionsFor(task)) {
      if (fm.options?.[o.label]) continue;
      fm.options = { ...(fm.options ?? {}), [o.label]: await this.addOption(lm.database_id, fm.field_id, o) };
      memory.optionsAdded++;
    }
  }

  /** A task, then its subtasks one level at a time to MAX_DEPTH, all into the HOME project's database. */
  private async writeTree(
    ctx: ImportContext, client: AsanaClient, plan: ProjectPlan, lm: ListMap, task: AsTask, run: RunState, memory: RunMemory, convertEnv: ConvertEnv, wantComments: boolean, wantFiles: boolean,
    parent: { gid: string } | null, projects: string[], depth: number,
  ): Promise<void> {
    const wrote = await this.writeOneTask(ctx, client, plan, lm, task, run, memory, convertEnv, wantComments, wantFiles, parent, projects);
    const subtasks = typeof task['num_subtasks'] === 'number' ? task['num_subtasks'] : 0;
    if (!wrote || subtasks <= 0) return;
    if (depth >= MAX_DEPTH) {
      this.problem(run, `The ${itemRef('task', task.name, task.gid)} of "${reportTitle(plan.info.name)}" has subtasks nested more than ${MAX_DEPTH} levels deep; the deeper ones were not imported.`);
      return;
    }
    let children: AsTask[];
    try {
      children = await client.getSubtasks(task.gid);
    } catch (e) {
      if (this.isFatal(e)) throw e;
      this.problem(run, `The subtasks of the ${itemRef('task', task.name, task.gid)} of "${reportTitle(plan.info.name)}" could not be read: ${this.safeMessage(e)}`);
      return;
    }
    for (const child of children) {
      const own = projectGidsOf(child).filter((g) => memory.rank.has(g));
      run.progress.subtasks[plan.info.gid] = (run.progress.subtasks[plan.info.gid] ?? 0) + 1;
      await this.writeTree(ctx, client, plan, lm, child, run, memory, convertEnv, wantComments, wantFiles, { gid: task.gid }, own.length ? own : projects, depth + 1);
    }
  }

  private async writeOneTask(
    ctx: ImportContext, client: AsanaClient, plan: ProjectPlan, lm: ListMap, task: AsTask, run: RunState, memory: RunMemory, convertEnv: ConvertEnv, wantComments: boolean, wantFiles: boolean,
    parent: { gid: string } | null, projects: string[],
  ): Promise<boolean> {
    const values: Record<string, unknown> = { name: titleOf(task) };
    let attachmentsField: { fieldId: string; fieldName: string } | null = null;
    try {
      const declared = new Set<string>();
      for (const fp of plan.fields) {
        if (fp.key.startsWith('cf:')) declared.add(fp.key.slice(3));
        const fm = lm.fields[fp.key];
        if (fp.how === 'dropped' || !fm) continue;
        if (fp.how === 'attachment') { attachmentsField = { fieldId: fm.field_id, fieldName: fp.label }; continue; }
        const raw = fp.read(task);
        await this.ensureOptions(lm, fp, task, memory);
        const fieldEnv = fp.type === 'select' || fp.type === 'multi_select' || fp.type === 'workflow' ? { ...convertEnv, optionIds: new Map(Object.entries(fm.options ?? {})) } : convertEnv;
        const out = fp.convert!(raw, fieldEnv);
        // An absent cell is written as an explicit clear, so a value removed in Asana is removed here on the next run.
        values[fm.api_name] = out.value === undefined ? null : out.value;
        if (out.warning) {
          const key = `${plan.info.name}.${fp.label}|${out.warning.replace(/"[^"]*"/g, '"…"')}`;
          memory.cells.set(key, (memory.cells.get(key) ?? 0) + 1);
        }
      }
      for (const name of foreignCustomFields(task, declared)) {
        const key = `${plan.info.name}.${name}|the project this task is imported into does not use this custom field`;
        memory.cells.set(key, (memory.cells.get(key) ?? 0) + 1);
      }

      const { id, updated } = await this.externalIdUpsert.upsert(ctx.membership, lm.database_id, lm.id_api_name, task.gid, values, ctx.userId, { source: 'import' });
      memory.idMaps.get(plan.info.gid)?.set(task.gid, id);
      for (const other of projects) {
        const section = other === plan.info.gid ? null : membershipOf(task, other)?.sectionName;
        if (!section || memory.sectionKeys.has(`${task.gid}|${other}`)) continue;
        memory.sectionKeys.add(`${task.gid}|${other}`);
        const r = (run.report.sections_not_used_as_status ??= { count: 0, examples: [] });
        r.count++;
        if (r.examples.length < SECTION_EXAMPLES) r.examples.push({ task: titleOf(task), project: memory.projectNames.get(other) ?? other, section });
      }
      run.counts[updated ? 'updated' : 'created'] = (run.counts[updated ? 'updated' : 'created'] ?? 0) + 1;
      const created = asanaDate(task['created_at']);
      const changed = asanaDate(task['modified_at']);
      if (created || changed) await this.importHistory.stampTimes(lm.database_id, id, { createdAt: created, updatedAt: changed });
      memory.edges.get(plan.info.gid)?.push(...edgesOfTask(task, parent, projects));
      await this.writeDescription(ctx, lm.database_id, id, task);
      if (wantFiles && attachmentsField) await this.copyFiles(ctx, client, plan, id, task, attachmentsField, run);
      if (wantComments) await this.copyComments(ctx, client, id, task, run, memory);
      return true;
    } catch (e) {
      if (this.isFatal(e)) throw e; // a stop of the whole run is not one record's problem
      memory.failedRecords++;
      if (memory.failedRecords <= FAILED_RECORDS_CAP) this.problem(run, `The ${itemRef('task', task.name, task.gid)} of "${reportTitle(plan.info.name)}" was not imported${typeof task['num_subtasks'] === 'number' && task['num_subtasks'] > 0 ? ' (nor its subtasks)' : ''}: ${this.safeMessage(e)}`);
      if (memory.failedRecords === FAILED_RECORDS_CAP + 1) this.problem(run, `More tasks were not imported; only the first ${FAILED_RECORDS_CAP} are listed. Start the import again to retry them.`);
      return false;
    }
  }

  private safeMessage(e: unknown): string {
    const m = e instanceof Error ? e.message : 'unexpected error';
    return m.slice(0, 200);
  }

  /** The description is written only into a record that has none yet, so a re-run never overwrites what a person edited in StoryOS. */
  private async writeDescription(ctx: ImportContext, databaseId: string, recordId: string, task: AsTask): Promise<void> {
    const blocks = descriptionBlocks(task);
    if (blocks.length === 0) return;
    const current = await this.documentsService.get(recordId);
    if (current.version !== 0) return;
    await this.documentsService.put(ctx.workspaceId, databaseId, recordId, blocks, 0, ctx.userId, 'import').catch(() => undefined);
  }

  private async copyComments(ctx: ImportContext, client: AsanaClient, recordId: string, task: AsTask, run: RunState, memory: RunMemory): Promise<void> {
    const stories = await client.getComments(task.gid);
    stories.sort((a, b) => (asanaDate(a.created_at)?.getTime() ?? 0) - (asanaDate(b.created_at)?.getTime() ?? 0));
    for (const c of stories) {
      if (!c.text.trim()) { run.report.comments.skipped++; continue; }
      const at = asanaDate(c.created_at) ?? new Date();
      const author = c.created_by?.name ?? c.created_by?.email ?? 'Unknown author';
      const memberId = c.created_by ? memory.people.match({ name: author, email: c.created_by.email ?? null }) : null;
      const body = markdownToBlocks(c.text);
      const header = { type: 'paragraph', content: [{ type: 'text', text: `${author} · ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC (from Asana)`, styles: { bold: true } }] };
      const outcome = await this.commentsService.importExternal(recordId, ctx.userId, memberId ? body : [header, ...body], at, `https://app.asana.com/0/0/${task.gid}/f#comment-${encodeURIComponent(c.gid)}`, memberId, 'Asana');
      if (outcome === 'created') run.report.comments.created++;
      else run.report.comments.already_there++;
    }
  }

  /**
   * A task's files. The address Asana gives lasts about two minutes, so it is asked for in this call and fetched at once: it is never kept
   * in state, report or log. Files kept at another service (Drive, Dropbox, Box...) are not Asana's to hand over, so they are listed, not fetched.
   */
  private async copyFiles(ctx: ImportContext, client: AsanaClient, plan: ProjectPlan, recordId: string, task: AsTask, a: { fieldId: string; fieldName: string }, run: RunState): Promise<void> {
    const attachments = await client.getAttachments(task.gid);
    if (attachments.length === 0) return;
    const existing = await this.db.execute(sqlAttachments(recordId, a.fieldId));
    const have = new Set((existing.rows as Array<{ filename: string }>).map((r) => r.filename));
    const max = Math.min(env().ATTACHMENT_MAX_BYTES, importedFileMaxBytes());
    for (const att of attachments) {
      const filename = att.name.slice(0, 255);
      const label = `${plan.info.name}.${a.fieldName}: ${filename.slice(0, 120)}`;
      const fail = (why: string, kind: 'failed' | 'external' = 'failed') => {
        run.report.attachments[kind]++;
        if (run.report.attachments.failures.length < REPORT_LINES_CAP) run.report.attachments.failures.push({ what: label, why });
      };
      if (att.resource_subtype !== 'asana') { fail(`the file is kept at another service (${att.resource_subtype.slice(0, 20)}); only files Asana hosts itself are copied`, 'external'); continue; }
      if (have.has(filename)) { run.report.attachments.skipped_existing++; continue; }
      if (!att.download_url) { fail('Asana gave no download address for this file'); continue; }
      if (att.size !== null && att.size > max) { fail(FILE_FAILURE_WORDS.too_large); continue; }
      const got = await fetchRemoteFile(att.download_url, asanaFilePolicy, { maxBytes: max, transport: this.seams.transport, sleep: this.seams.sleep, now: this.seams.now });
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

  // ───── 3. the links ─────

  private async idMapFor(projectGid: string, state: AsanaState, memory: RunMemory, userId: string): Promise<Map<string, string>> {
    const held = memory.idMaps.get(projectGid);
    if (held && (memory.complete.has(projectGid) || memory.idsLoaded.has(projectGid))) return held;
    const lm = state.lists[projectGid]!;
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
    memory.idMaps.set(projectGid, out);
    memory.idsLoaded.add(projectGid); // NOT `complete`: that says the EDGES in memory are the whole project's, which a resumed run's are not
    return out;
  }

  /** The edges of every task homed in a project: from memory when this process read the project from its first page, else read again (a resumed run). */
  private async edgesFor(client: AsanaClient, plan: ProjectPlan, memory: RunMemory, run: RunState): Promise<Edge[]> {
    const id = plan.info.gid;
    if (memory.complete.has(id) && memory.edges.has(id)) return memory.edges.get(id)!;
    const edges: Edge[] = [];
    let offset: string | null = null;
    let pages = 0;
    const walk = async (task: AsTask, parent: { gid: string } | null, projects: string[], depth: number): Promise<void> => {
      edges.push(...edgesOfTask(task, parent, projects));
      const n = typeof task['num_subtasks'] === 'number' ? task['num_subtasks'] : 0;
      if (n <= 0 || depth >= MAX_DEPTH) return;
      for (const child of await client.getSubtasks(task.gid)) {
        const own = projectGidsOf(child).filter((g) => memory.rank.has(g));
        await walk(child, { gid: task.gid }, own.length ? own : projects, depth + 1);
      }
    };
    do {
      const got = await client.getTasksPage(id, offset);
      pages++;
      offset = got.next;
      for (const task of got.items) {
        if (typeof (task['parent'] as { gid?: unknown } | null | undefined)?.gid === 'string') continue;
        const inSelection = projectGidsOf(task).filter((g) => memory.rank.has(g));
        const { home, outside } = this.homeOf(task, inSelection, memory, id);
        if (!outside && home === id) await walk(task, null, inSelection, 0);
      }
    } while (offset !== null);
    memory.edges.set(id, edges);
    run.counts['link_pages_reread'] = (run.counts['link_pages_reread'] ?? 0) + pages;
    return edges;
  }

  private specFor(edge: Edge, srcList: string, dstList: string, names: Map<string, string>): LinkSpec | null {
    const sName = names.get(srcList) ?? 'project';
    const dName = names.get(dstList) ?? 'project';
    const same = srcList === dstList;
    switch (edge.kind) {
      case 'parent':
        return same ? { key: `parent:${srcList}`, kind: 'parent', srcList, dstList, nameA: 'Parent task', nameB: 'Subtasks', cardinality: 'one_to_many', label: `Parent task / Subtasks in "${sName}"` } : null;
      case 'dep':
        return { key: `dep:${srcList}:${dstList}`, kind: 'dep', srcList, dstList, nameA: same ? 'Blocked by' : `Blocked by (${dName})`.slice(0, 100), nameB: same ? 'Blocking' : `Blocking (${sName})`.slice(0, 100), cardinality: 'many_to_many', label: `Dependencies between "${sName}" and "${dName}"` };
      default:
        return null;
    }
  }

  private async writeLinks(ctx: ImportContext, client: AsanaClient, plans: ProjectPlan[], state: AsanaState, run: RunState, memory: RunMemory): Promise<void> {
    const names = new Map(plans.map((p) => [p.info.gid, p.info.name]));
    const inRun = new Set(plans.map((p) => p.info.gid));
    const index = new Map<string, { projectGid: string; recordId: string }>();
    for (const p of plans) for (const [taskGid, recordId] of await this.idMapFor(p.info.gid, state, memory, ctx.userId)) index.set(taskGid, { projectGid: p.info.gid, recordId });

    const groups = new Map<string, { spec: LinkSpec; links: Map<string, Set<string>> }>();
    const projectLinks = new Map<string, Map<string, Set<string>>>();
    const unresolved = new Map<string, number>();
    const miss = (label: string) => unresolved.set(label, (unresolved.get(label) ?? 0) + 1);
    for (const p of plans) {
      const taskEdges = await this.edgesFor(client, p, memory, run);
      for (const e of taskEdges) {
        if (e.kind === 'proj') {
          const m = projectLinks.get(p.info.gid) ?? new Map<string, Set<string>>();
          m.set(e.src, (m.get(e.src) ?? new Set()).add(e.dst));
          projectLinks.set(p.info.gid, m);
          continue;
        }
        const from = index.get(e.src);
        const to = index.get(e.dst);
        if (!from || !to) { miss(e.kind === 'parent' ? 'parent task' : 'dependency'); continue; }
        const spec = this.specFor(e, from.projectGid, to.projectGid, names);
        if (!spec) { miss('parent task in another project'); continue; }
        const g = groups.get(spec.key) ?? { spec, links: new Map<string, Set<string>>() };
        g.links.set(e.src, (g.links.get(e.src) ?? new Set()).add(e.dst));
        groups.set(spec.key, g);
      }
    }
    // A relation an earlier run made whose links are gone from Asana is cleared, not left stale.
    for (const [key, r] of Object.entries(state.relations)) {
      if (r.kind === 'proj' || groups.has(key) || !inRun.has(r.src_list) || !inRun.has(r.dst_list)) continue;
      groups.set(key, { spec: { key, kind: r.kind as 'parent' | 'dep', srcList: r.src_list, dstList: r.dst_list, nameA: '', nameB: '', cardinality: 'many_to_many', label: r.label }, links: new Map() });
    }

    for (const { spec, links } of groups.values()) {
      const made = await this.ensureRelation(ctx, spec, state, run);
      const rm = state.relations[spec.key];
      if (!rm) continue;
      const srcDb = state.lists[spec.srcList]!.database_id;
      const fromIds = memory.idMaps.get(spec.srcList)!;
      for (const [taskGid, recordId] of fromIds) {
        const wanted: string[] = [];
        for (const t of links.get(taskGid) ?? []) {
          const target = index.get(t)?.recordId;
          if (target) wanted.push(target);
        }
        if (made && wanted.length === 0) continue;
        const warning = await this.relationLinker.set(ctx.workspaceId, srcDb, recordId, rm.src_field_id, wanted, ctx.userId);
        if (warning) this.problem(run, `Links of ${spec.label} on a record were not set: ${warning}`);
        else run.counts['links'] = (run.counts['links'] ?? 0) + wanted.length;
      }
    }

    // Every task is linked to the record of EACH project it is in (that is how a task in two projects belongs to both).
    for (const p of plans) {
      const rm = state.relations[`proj:${p.info.gid}`];
      if (!rm) continue;
      const srcDb = state.lists[p.info.gid]!.database_id;
      const links = projectLinks.get(p.info.gid) ?? new Map<string, Set<string>>();
      for (const [taskGid, recordId] of memory.idMaps.get(p.info.gid) ?? []) {
        const wanted: string[] = [];
        for (const projGid of links.get(taskGid) ?? []) {
          const target = memory.projectRecords.get(projGid);
          if (target) wanted.push(target);
        }
        const warning = await this.relationLinker.set(ctx.workspaceId, srcDb, recordId, rm.src_field_id, wanted, ctx.userId);
        if (warning) this.problem(run, `The project links of a task of "${p.info.name}" were not set: ${warning}`);
        else run.counts['project_links'] = (run.counts['project_links'] ?? 0) + wanted.length;
      }
    }
    for (const [what, n] of unresolved) this.problem(run, `${n} ${what} link(s) point at tasks that were not imported (in a project you did not choose, archived, or deleted), so they were left out.`);
  }

  /** Make the relation for a group of links if it is not there. Returns true when it was made in this call. */
  private async ensureRelation(ctx: ImportContext, spec: LinkSpec, state: AsanaState, run: RunState): Promise<boolean> {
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
          nameA = `${spec.nameA.slice(0, 80)} (Asana${attempt ? ` ${attempt + 1}` : ''})`;
          nameB = `${spec.nameB.slice(0, 80)} (Asana${attempt ? ` ${attempt + 1}` : ''}${a.database_id === b.database_id ? ', reverse' : ''})`;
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

  private finishReport(plans: ProjectPlan[], run: RunState): void {
    const add = (list: Array<{ what: string; why: string }>, line: { what: string; why: string }) => {
      if (!list.some((l) => l.what === line.what)) list.push(line);
    };
    const dropped: DroppedField[] = droppedOf(plans);
    for (const d of dropped) add(run.report.did_not_come_across, { what: `${d.project} / ${d.field} (${d.source})`, why: d.why });
    for (const s of staticCopiesOf(plans)) add(run.report.static_copies, { what: `${s.project} / ${s.field} (${s.source})`, why: 'it does not recalculate in StoryOS' });
    for (const p of plans) for (const fp of p.fields) if (fp.how !== 'dropped' && fp.how !== 'static_copy' && fp.lost) add(run.report.did_not_come_across, { what: `${p.info.name} / ${fp.label} (${fp.source})`, why: fp.lost });
    run.report.projects = plans.map((p) => ({ space: p.info.workspaceName, folder: p.info.teamName, project: p.info.name, tasks: run.progress.written[p.info.gid] ?? 0, asana_count: p.info.taskCount }));
    if (run.options['comments'] === false) add(run.report.did_not_come_across, { what: 'Task comments', why: 'the import was started with comments switched off' });
    if (run.options['files'] === false) add(run.report.did_not_come_across, { what: 'Task files', why: 'the import was started with files switched off' });
    for (const n of NOT_IMPORTED) add(run.report.did_not_come_across, { what: n.what, why: n.why });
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
    let subtasks = 0;
    for (const n of Object.values(run.progress.subtasks)) subtasks += n;
    run.counts['tasks'] = tasks + subtasks; // from the saved progress, not created + updated: a page written again after a resume is not counted twice
    run.counts['top_level_tasks'] = tasks;
    run.counts['projects'] = run.list_ids.length;
    run.counts['attachments'] = run.report.attachments.stored;
    run.counts['comments'] = run.report.comments.created;
    run.counts['tasks_failed'] = memory.failedRecords;
    run.counts['tasks_in_several_projects'] = memory.tasksInSeveralProjects;
    run.counts['options_added_while_reading'] = memory.optionsAdded;
    run.counts['fields_not_imported'] = run.report.did_not_come_across.length;
    run.counts['static_copy_fields'] = run.report.static_copies.length;
    const sec = (run.report.sections_not_used_as_status ??= { count: 0, examples: [] });
    run.counts['sections_not_used_as_status'] = sec.count;
    if (sec.count > 0) {
      run.report.did_not_come_across = run.report.did_not_come_across.filter((l) => !l.what.endsWith('section(s) of tasks that are in several projects'));
      run.report.did_not_come_across.push({ what: `${sec.count} section(s) of tasks that are in several projects`, why: 'only the section in the project a task lives in drives its Status; the others are kept as text in "Sections in other projects" (examples are in the report detail)' });
    }
    if (memory.keptOutside > 0) {
      this.problem(run, `${memory.keptOutside} task(s) were imported earlier into a project this run does not include, so they stay there and were not updated now; add that project to update them.`);
    }
    if (memory.orphanSubtasks > 0) {
      this.problem(run, `${memory.orphanSubtasks} subtask(s) listed directly in a project were written through their parent task; any whose parent is not in what you chose were not imported.`);
    }
  }

  // ───── status and report ─────

  /**
   * Ticket #1564 - the StoryOS space ids this run's projects were written into, in the run's project order, once each (the same `detail.spaces` as
   * ticket #1558 gave ClickUp). A project not reached yet has no entry. Read from the project map, whose `space_id` is the space map's: a project
   * is only reused while the two agree. A run that is resumed reads the same maps, so a space is never listed twice.
   */
  async spaceIdsOf(workspaceId: string, run: RunState): Promise<string[]> {
    const { lists } = await this.store.read(workspaceId);
    return [...new Set(run.list_ids.map((id) => lists[id]?.space_id).filter((id): id is string => Boolean(id)))];
  }

  async runOf(workspaceId: string, runId: string): Promise<RunState | null> {
    const state: AsanaState = await this.store.read(workspaceId);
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
  readState(workspaceId: string): Promise<AsanaState> {
    return this.store.read(workspaceId);
  }
}

/** The links one task names: its projects, its parent, its dependencies (the same reading `writeOneTask` does, for a project read again). */
function edgesOfTask(task: AsTask, parent: { gid: string } | null, projects: string[]): Edge[] {
  const edges: Edge[] = [];
  for (const p of projects) edges.push({ kind: 'proj', src: task.gid, dst: p });
  if (parent) edges.push({ kind: 'parent', src: task.gid, dst: parent.gid });
  for (const d of (Array.isArray(task['dependencies']) ? task['dependencies'] : []).filter(isRecord)) {
    if (typeof d['gid'] === 'string' && d['gid'] !== task.gid) edges.push({ kind: 'dep', src: task.gid, dst: d['gid'] });
  }
  return edges;
}

const sqlAttachments = (recordId: string, fieldId: string) => sql`SELECT filename FROM attachments WHERE record_id = ${recordId} AND field_id = ${fieldId}`;
