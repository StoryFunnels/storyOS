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
import { ExternalIdUpsertService } from '../migration-framework/external-id-upsert.service';
import { RelationLinkerService } from '../migration-framework/relation-linker.service';
import { ImportHistoryService } from '../migration-framework/import-history.service';
import { FilesService, importedFileMaxBytes } from '../files/files.service';
import { fetchRemoteFile } from '../files/remote-file-fetch';
import { AttachmentsService } from '../attachments/attachments.service';
import { MemberMatcher } from '../integrations/linear-import-support';
import type { ImportContext } from '../imports/import-source';
import { AirtableApiError, AirtableClient, isAirtableBaseId } from './airtable-client';
import { airtableFilePolicy, FILE_FAILURE_WORDS } from './airtable-files';
import { titleOf } from './airtable-mapping';
import type { ConvertEnv, FieldPlan } from './airtable-mapping';
import { planBase, sourceSide } from './airtable-plan';
import type { BasePlan, RelationPlan, TablePlan } from './airtable-plan';
import { DEFAULT_MAX_API_CALLS } from './airtable-options';
import { AirtableRunStore, LOCK_STALE_MS, RUNS_KEPT } from './airtable-run-store';
import type { AirtableState, BaseMap, BaseProgress, RelationMap, RunState, TableMap } from './airtable-run-store';
import type { AtAttachment, AtBase, AtRecord } from './airtable-types';
import { isRecord } from './airtable-types';
import { connectionTokenFor } from './airtable-token';

/**
 * Ticket #548 - the Airtable importer: a base's tables, fields, relations and data into StoryOS in one operation, safe to run again.
 *
 * HOW A RUN GOES (each step is checkpointed, so a run that dies resumes instead of starting over, and the result of a resumed run is the
 * result of a clean one):
 *   1. SCHEMA, one API call per base. The plan (airtable-plan.ts) says what every table and field becomes; the structure is made once:
 *      a space per base, a database per table, a field per Airtable field, a hidden unique "Airtable ID" field per table (the idempotency
 *      key), and ONE relation per linked-record pair. What was made is remembered by Airtable id (airtable-run-store.ts), so a second run
 *      finds it and updates it. Nothing is made twice.
 *   2. RECORDS, one API call per 100 records, a table at a time. Each record is an upsert on its Airtable record id, so a re-run (or a page
 *      replayed after a crash) updates the record it already made. Attachments are copied while their signed addresses are fresh.
 *   3. LINKS, once every table's records exist: the relation links are set from the one real side of each pair. No API call is spent here
 *      in a clean run (the links were read with the records); a resumed run re-reads only the link fields of a table it no longer holds.
 *
 * NOTHING IS INVITED. A collaborator is matched to an existing member by email; anyone else is listed in the report and left empty.
 * THE TOKEN is read from the sealed connection by `connectionTokenFor` for the run and is never stored, returned or logged here.
 */

/** Thrown by the test seam that stands in for the server being killed: the run stops dead, with its lock and checkpoint as they are. */
export class SimulatedKill extends Error {}

export interface AirtableSeams {
  /** The network (the address guard still runs on it). */
  transport?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  rateLimitWaitMs?: number;
  /** Test only: die after this many record pages (counted across the process), or after this many records written. */
  killAfterPages?: number;
  killAfterRecords?: number;
}

const FAILED_RECORDS_CAP = 25;
const CELLS_CAP = 200;
const REPORT_LINES_CAP = 300;

interface RunMemory {
  /** Airtable record id to StoryOS record id, for tables read in full by THIS process. */
  idMaps: Map<string, Map<string, string>>;
  /** Per relation key: source record id to target Airtable record ids, for tables read in full by this process. */
  edges: Map<string, Map<string, string[]>>;
  /** Tables read from their FIRST page by this process: their ids and their links in memory are the whole table's. */
  complete: Set<string>;
  /** Tables whose Airtable-id map was loaded from StoryOS (a resumed run): the ids are whole, the links in memory are NOT. */
  idsLoaded: Set<string>;
  people: MemberMatcher;
  cells: Map<string, number>;
  failedRecords: number;
}

@Injectable()
export class AirtableImportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(AirtableImportService.name);
  /** Test seams: unset in production. */
  seams: AirtableSeams = {};
  private killPages = 0;
  private killRecords = 0;
  private readonly inflight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly connectionsService: ConnectionsService,
    private readonly store: AirtableRunStore,
    private readonly spacesService: SpacesService,
    private readonly databasesService: DatabasesService,
    private readonly fieldsService: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly relationsService: RelationsService,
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
      where: and(eq(connections.workspaceId, workspaceId), eq(connections.provider, 'airtable'), eq(connections.status, 'active')),
      columns: { id: true },
    });
    return Boolean(row);
  }

  private async token(workspaceId: string): Promise<string> {
    const token = await connectionTokenFor(this.db, this.connectionsService, workspaceId);
    if (!token) throw new UnprocessableEntityException('Airtable is not connected. Connect it first on the Airtable page under Settings, Integrations.');
    return token;
  }

  private client(token: string, extra: { maxCalls?: number; onCall?: (c: { calls: number; rate_limited: number }) => void; sleep?: (ms: number) => Promise<void> } = {}): AirtableClient {
    return new AirtableClient({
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

  /** An Airtable failure as the person should read it: the words are the client's own (fixed set), never the other side's. */
  private asHttp(error: unknown): never {
    if (error instanceof AirtableApiError) throw new UnprocessableEntityException(error.message);
    throw error;
  }

  // ───── reading (no writes) ─────

  async listBases(ctx: ImportContext): Promise<AtBase[]> {
    try {
      return await this.client(await this.token(ctx.workspaceId)).listBases();
    } catch (e) {
      return this.asHttp(e);
    }
  }

  /** Reads the plan of each base and, unless told not to, counts its rows. Writes nothing. */
  async dryRun(ctx: ImportContext, baseIds: string[], countRows: boolean): Promise<{
    plans: Array<{ plan: BasePlan; rows: Record<string, number | null> }>;
    api_calls: number;
  }> {
    for (const id of baseIds) if (!isAirtableBaseId(id)) throw new UnprocessableEntityException(`"${id.slice(0, 40)}" is not an Airtable base id (they look like appXXXXXXXXXXXXXX). List the bases first.`);
    const client = this.client(await this.token(ctx.workspaceId));
    try {
      const bases = await client.listBases();
      const out: Array<{ plan: BasePlan; rows: Record<string, number | null> }> = [];
      for (const baseId of baseIds) {
        const base = bases.find((b) => b.id === baseId);
        if (!base) throw new UnprocessableEntityException(`The connected token cannot see base ${baseId}. Add the base to the token on Airtable's token page.`);
        const tables = await client.getSchema(baseId);
        const plan = planBase(base, tables);
        const rows: Record<string, number | null> = {};
        for (const tp of plan.tables) {
          if (!countRows) { rows[tp.table.id] = null; continue; }
          let count = 0;
          let offset: string | undefined;
          do {
            const page = await client.listRecords(baseId, tp.table.id, { fields: [tp.primary.id], ...(offset ? { offset } : {}) });
            count += page.records.length;
            offset = page.offset;
          } while (offset);
          rows[tp.table.id] = count;
        }
        out.push({ plan, rows });
      }
      return { plans: out, api_calls: client.callCount };
    } catch (e) {
      return this.asHttp(e);
    }
  }

  // ───── running ─────

  /** Awaits the run that is going in this workspace (tests). */
  settled(workspaceId: string): Promise<void> | undefined {
    return this.inflight.get(workspaceId);
  }

  async start(ctx: ImportContext, baseIds: string[], options: Record<string, string | number | boolean>): Promise<{ run_id: string; started_at: string }> {
    for (const id of baseIds) if (!isAirtableBaseId(id)) throw new UnprocessableEntityException(`"${id.slice(0, 40)}" is not an Airtable base id.`);
    if (baseIds.length === 0) throw new UnprocessableEntityException('Choose at least one base to import.');
    await this.token(ctx.workspaceId); // refuses before anything is claimed when Airtable is not connected
    const wanted = [...new Set(baseIds)].sort();
    const now = new Date(this.seams.now?.() ?? Date.now());

    const before = await this.store.read(ctx.workspaceId);
    // A run that stopped before it finished (a failure, a restart) for THESE bases is continued, not begun again: same run id, same checkpoint.
    const resumable = Object.values(before.runs)
      .filter((r) => r.state !== 'done' && [...r.base_ids].sort().join(',') === wanted.join(','))
      .sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const runId = resumable?.run_id ?? randomUUID();

    const claim = await this.store.claim(ctx.workspaceId, runId, now);
    if (!claim.claimed) throw new ConflictException('An Airtable import is already running in this workspace. Wait for it to finish, then start again.');

    const run: RunState = resumable
      ? { ...resumable, state: 'running', error: null, finished_at: null, heartbeat_at: now.toISOString(), options, started_by: ctx.userId }
      : {
          run_id: runId, state: 'running', base_ids: wanted, started_by: ctx.userId, options, started_at: now.toISOString(), heartbeat_at: now.toISOString(), finished_at: null, error: null,
          progress: {}, counts: { created: 0, updated: 0 }, api_calls: 0, rate_limited: 0,
          report: { did_not_come_across: [], static_copies: [], problems: [], tables: [], people: { seen: 0, matched: 0, unmatched: [] }, attachments: { stored: 0, skipped_existing: 0, failed: 0, failures: [] }, cells_not_written: [] },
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
        await this.start({ membership: member, workspaceId: stale.workspace_id, userId: run.started_by }, run.base_ids, run.options);
        resumed++;
      } catch (e) {
        this.log.warn(`Could not resume the Airtable import ${stale.run_id}: ${(e as Error).message}`);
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
    const bases = state.bases;
    const callsBefore = run.api_calls;
    const rateBefore = run.rate_limited;
    const maxCalls = typeof run.options['max_api_calls'] === 'number' ? (run.options['max_api_calls'] as number) : DEFAULT_MAX_API_CALLS;
    const realSleep = this.seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const sleepAlive = async (ms: number) => {
      await this.store.heartbeat(ws, runId, new Date(this.seams.now?.() ?? Date.now()));
      await realSleep(ms);
    };
    let client: AirtableClient | undefined;
    const persist = async () => {
      run.api_calls = callsBefore + (client?.callCount ?? 0);
      run.rate_limited = rateBefore + (client?.rateLimitedCount ?? 0);
      run.heartbeat_at = new Date(this.seams.now?.() ?? Date.now()).toISOString();
      state = { ...state, runs: { ...state.runs, [runId]: run }, bases };
      await this.store.merge(ws, { runs: this.trim(state.runs, runId), bases });
      await this.store.heartbeat(ws, runId, new Date(run.heartbeat_at));
    };
    const memory: RunMemory = {
      idMaps: new Map(), edges: new Map(), complete: new Set(), idsLoaded: new Set(), cells: new Map(), failedRecords: 0,
      people: new MemberMatcher(await this.memberDirectory(ws)),
    };
    try {
      const token = await this.token(ws);
      const api = this.client(token, { maxCalls: Math.max(0, maxCalls - callsBefore), sleep: sleepAlive });
      client = api;
      const known = await api.listBases();
      for (const baseId of run.base_ids) {
        const prog = (run.progress[baseId] ??= { phase: 'schema', tables_done: [], written: {} });
        if (prog.phase === 'done') continue;
        const base = known.find((b) => b.id === baseId);
        if (!base) throw new UnprocessableEntityException(`The connected token cannot see base ${baseId} any more.`);
        const tables = await api.getSchema(baseId);
        const plan = planBase(base, tables);
        const baseMap = (bases[baseId] ??= { name: base.name, space_id: '', tables: {}, relations: {} });
        await this.ensureStructure(ctx, plan, baseMap, run);
        await persist();
        await this.writeRecords(ctx, api, plan, baseMap, prog, run, memory, persist);
        prog.phase = 'links';
        await persist();
        await this.writeLinks(ctx, api, plan, baseMap, run, memory);
        prog.phase = 'done';
        this.finishBaseReport(plan, run);
        await persist();
      }
      this.finalCounts(run, memory);
      run.state = 'done';
      run.finished_at = new Date().toISOString();
      await persist();
    } catch (error) {
      if (error instanceof SimulatedKill) return; // the process "died": the lock and the checkpoint stay as they are
      run.state = 'failed';
      run.finished_at = new Date().toISOString();
      run.error = error instanceof AirtableApiError || error instanceof UnprocessableEntityException || error instanceof ConflictException
        ? error.message
        : 'The import stopped because of an unexpected error. Start it again to continue from where it stopped; if it stops again, the server log has the detail.';
      if (!(error instanceof AirtableApiError) && !(error instanceof UnprocessableEntityException)) this.log.error(`Airtable import ${runId} failed: ${(error as Error).stack ?? (error as Error).message}`);
      try {
        this.finalCounts(run, memory);
        // `client` can be unset when the failure came before it was made.
        run.api_calls = callsBefore + (client?.callCount ?? 0);
        state = { ...state, runs: { ...state.runs, [runId]: run }, bases };
        await this.store.merge(ws, { runs: this.trim(state.runs, runId), bases });
      } catch (e) {
        this.log.error(`Could not save the failed state of Airtable import ${runId}: ${(e as Error).message}`);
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

  /** Make what is missing and keep what is there. Every id comes from `baseMap`, so a second run finds the first run's work. */
  private async ensureStructure(ctx: ImportContext, plan: BasePlan, baseMap: BaseMap, run: RunState): Promise<void> {
    const ws = ctx.workspaceId;
    baseMap.name = plan.base.name;
    const space = baseMap.space_id ? await this.db.query.spaces.findFirst({ where: and(eq(spaces.id, baseMap.space_id), isNull(spaces.deletedAt)), columns: { id: true } }) : null;
    if (!space) {
      if (baseMap.space_id) this.problem(run, `The space made for Airtable base "${plan.base.name}" was deleted, so the import made it again (its tables and links are made again too).`);
      const created = await this.spacesService.create(ws, { name: plan.base.name.slice(0, 100) }, { userId: ctx.userId });
      baseMap.space_id = created.id;
      baseMap.tables = {};
      baseMap.relations = {};
    }

    for (const tp of plan.tables) {
      let tm = baseMap.tables[tp.table.id];
      const live = tm ? await this.db.query.databases.findFirst({ where: and(eq(databases.id, tm.database_id), isNull(databases.deletedAt)), columns: { id: true } }) : null;
      if (!tm || !live) {
        if (tm) this.problem(run, `The database made for "${tp.table.name}" was deleted, so the import made it again.`);
        const db = await this.databasesService.create(ctx.membership, { space_id: baseMap.space_id, name: tp.table.name.slice(0, 100) });
        const idField = await this.createFieldFreeName(db.id, { display_name: 'Airtable ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true }, description: 'The Airtable record id this record was imported from. The import uses it to update this record instead of making a second one: leave it as it is.' });
        tm = { database_id: db.id, id_field_id: idField.id, id_api_name: idField.apiName, fields: {} };
        baseMap.tables[tp.table.id] = tm;
        for (const rel of Object.keys(baseMap.relations)) if (baseMap.relations[rel]!.a_table === tp.table.id || baseMap.relations[rel]!.b_table === tp.table.id) delete baseMap.relations[rel];
      }
      await this.ensureFields(tp, tm, run);
    }
    for (const r of plan.relations) await this.ensureRelation(ctx, r, baseMap, run);
  }

  private async ensureFields(tp: TablePlan, tm: TableMap, run: RunState): Promise<void> {
    const mapped = tp.fields.filter((f) => f.how !== 'relation' && f.how !== 'dropped');
    const knownIds = Object.values(tm.fields).map((f) => f.field_id);
    const alive = new Set(knownIds.length ? (await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, knownIds), isNull(fieldsTable.deletedAt)), columns: { id: true } })).map((r) => r.id) : []);
    const idFieldAlive = (await this.db.query.fields.findFirst({ where: and(eq(fieldsTable.id, tm.id_field_id), isNull(fieldsTable.deletedAt)), columns: { id: true } })) !== undefined;
    if (!idFieldAlive) {
      const idField = await this.createFieldFreeName(tm.database_id, { display_name: 'Airtable ID', type: 'text', config: { unique: true, unique_normalize: false, entity_hidden: true } });
      tm.id_field_id = idField.id;
      tm.id_api_name = idField.apiName;
      this.problem(run, `The "Airtable ID" field of "${tp.table.name}" was deleted, so the import made it again. Records already imported are found by it again only after this run rewrites it.`);
    }
    for (const fp of mapped) {
      let fm = tm.fields[fp.airtable.id];
      if (!fm || !alive.has(fm.field_id)) {
        if (fm) this.problem(run, `The field "${fp.airtable.name}" of "${tp.table.name}" was deleted, so the import made it again.`);
        const created = await this.createFieldFreeName(tm.database_id, {
          display_name: fp.airtable.name.slice(0, 100),
          type: fp.type!,
          config: fp.config,
          ...(fp.description ? { description: fp.description.slice(0, 200) } : {}),
          ...(fp.options?.length ? { options: fp.options.map((o) => ({ label: o.label, color: o.color })) } : {}),
        });
        fm = { field_id: created.id, api_name: created.apiName, type: fp.type! };
        tm.fields[fp.airtable.id] = fm;
      }
      if (fp.type === 'select' || fp.type === 'multi_select') await this.syncOptions(tm.database_id, fm, fp);
    }
  }

  /** The option ids of a select field by NAME, made from what the field really has; a choice Airtable has and StoryOS lacks is added. */
  private async syncOptions(databaseId: string, fm: { field_id: string; options?: Record<string, string> }, fp: FieldPlan): Promise<void> {
    const rows = await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fm.field_id) });
    const byName = new Map(rows.map((o) => [o.label, o.id]));
    for (const opt of fp.options ?? []) {
      if (byName.has(opt.label)) continue;
      const added = await this.fieldsService.addOption(databaseId, fm.field_id, { label: opt.label, color: opt.color });
      byName.set(opt.label, (added as { id: string }).id);
    }
    fm.options = Object.fromEntries(byName);
  }

  /** `fields.create`, retrying with " (Airtable)" when the name is taken (the system fields ID, Name, Created at, Updated at and Created by are always there). */
  private async createFieldFreeName(databaseId: string, input: Parameters<FieldsService['create']>[1]): Promise<{ id: string; apiName: string }> {
    for (let attempt = 0; ; attempt++) {
      const display_name = attempt === 0 ? input.display_name : `${input.display_name.slice(0, 80)} (Airtable${attempt > 1 ? ` ${attempt}` : ''})`;
      try {
        const created = await this.fieldsService.create(databaseId, { ...input, display_name });
        return { id: created.id, apiName: created.apiName };
      } catch (e) {
        if (attempt < 4 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) continue;
        throw e;
      }
    }
  }

  private async ensureRelation(ctx: ImportContext, r: RelationPlan, baseMap: BaseMap, run: RunState): Promise<void> {
    const existing = baseMap.relations[r.key];
    if (existing) {
      const ids = [existing.a_field_id, existing.b_field_id];
      const alive = await this.db.query.fields.findMany({ where: and(inArray(fieldsTable.id, ids), isNull(fieldsTable.deletedAt)), columns: { id: true } });
      if (alive.length === 2) return;
      this.problem(run, `A relation field made for "${r.a.fieldName}" was deleted, so the import made the relation again.`);
    }
    const a = baseMap.tables[r.a.tableId]!;
    const b = baseMap.tables[r.b.tableId]!;
    let nameA = r.a.fieldName.slice(0, 100);
    let nameB = r.b.fieldName.slice(0, 100);
    if (a.database_id === b.database_id && nameA.toLowerCase() === nameB.toLowerCase()) nameB = `${nameB.slice(0, 80)} (reverse)`;
    for (let attempt = 0; ; attempt++) {
      try {
        const created = await this.relationsService.create(ctx.membership, { database_a_id: a.database_id, database_b_id: b.database_id, cardinality: r.cardinality, field_a_name: nameA, field_b_name: nameB });
        baseMap.relations[r.key] = { relation_id: created.id, a_table: r.a.tableId, b_table: r.b.tableId, a_field_id: created.field_a.id, b_field_id: created.field_b.id };
        return;
      } catch (e) {
        if (attempt < 3 && e instanceof UnprocessableEntityException && /already exists/.test(e.message)) {
          nameA = `${r.a.fieldName.slice(0, 80)} (Airtable${attempt ? ` ${attempt + 1}` : ''})`;
          nameB = `${r.b.fieldName.slice(0, 80)} (Airtable${attempt ? ` ${attempt + 1}` : ''}${a.database_id === b.database_id ? ', reverse' : ''})`;
          continue;
        }
        throw e;
      }
    }
  }

  // ───── 2. the records ─────

  private async writeRecords(
    ctx: ImportContext, client: AirtableClient, plan: BasePlan, baseMap: BaseMap, prog: BaseProgress, run: RunState, memory: RunMemory, persist: () => Promise<void>,
  ): Promise<void> {
    prog.phase = 'records';
    const matcherEnv = (): ConvertEnv => ({ member: (p) => memory.people.match({ name: p.name ?? p.email ?? 'Unnamed', email: p.email ?? null }) });
    for (const tp of plan.tables) {
      if (prog.tables_done.includes(tp.table.id)) continue;
      const tm = baseMap.tables[tp.table.id]!;
      const resumedHere = prog.cursor?.table_id === tp.table.id;
      let offset = resumedHere ? prog.cursor?.offset : undefined;
      const ids = new Map<string, string>();
      memory.idMaps.set(tp.table.id, ids);
      const startedFromTop = !resumedHere || offset === undefined;
      for (const rel of plan.relations) if (sourceSide(rel).tableId === tp.table.id) memory.edges.set(rel.key, memory.edges.get(rel.key) ?? new Map());
      do {
        const page = await client.listRecords(plan.base.id, tp.table.id, offset ? { offset } : {});
        this.killPages++;
        if (this.seams.killAfterPages !== undefined && this.killPages === this.seams.killAfterPages) throw new SimulatedKill('killed after a page was read');
        for (const rec of page.records) {
          await this.writeOneRecord(ctx, plan, tp, tm, baseMap, rec, run, memory, ids, matcherEnv());
          prog.written[tp.table.id] = (prog.written[tp.table.id] ?? 0) + 1;
          this.killRecords++;
          if (this.seams.killAfterRecords !== undefined && this.killRecords === this.seams.killAfterRecords) throw new SimulatedKill('killed part-way through a page');
        }
        offset = page.offset;
        prog.cursor = offset ? { table_id: tp.table.id, offset } : undefined;
        if (!offset) {
          prog.tables_done.push(tp.table.id);
          if (startedFromTop) memory.complete.add(tp.table.id);
        }
        await persist();
      } while (offset);
    }
  }

  private async writeOneRecord(
    ctx: ImportContext, plan: BasePlan, tp: TablePlan, tm: TableMap, baseMap: BaseMap, rec: AtRecord, run: RunState, memory: RunMemory, ids: Map<string, string>, convertEnv: ConvertEnv,
  ): Promise<void> {
    const values: Record<string, unknown> = { name: titleOf(rec.fields[tp.primary.id]) || 'Untitled' };
    const attachmentsToCopy: Array<{ fieldId: string; fieldName: string; items: AtAttachment[] }> = [];
    for (const fp of tp.fields) {
      const fm = tm.fields[fp.airtable.id];
      if (!fm || fp.how === 'relation' || fp.how === 'dropped') continue;
      const raw = rec.fields[fp.airtable.id];
      if (fp.how === 'attachment') {
        const items = (Array.isArray(raw) ? raw : []).filter(isRecord).filter((a) => typeof a['url'] === 'string' && typeof a['filename'] === 'string').map((a) => a as unknown as AtAttachment);
        if (items.length) attachmentsToCopy.push({ fieldId: fm.field_id, fieldName: fp.airtable.name, items });
        continue;
      }
      const env = fp.type === 'select' || fp.type === 'multi_select' ? { ...convertEnv, optionIds: new Map(Object.entries(fm.options ?? {})) } : convertEnv;
      const out = fp.convert!(raw, env);
      // An absent cell is written as an explicit clear, so a value removed in Airtable is removed here on the next run.
      values[fm.api_name] = out.value === undefined ? null : out.value;
      if (out.warning) {
        const key = `${tp.table.name}.${fp.airtable.name}|${out.warning.replace(/"[^"]*"/g, '"…"')}`;
        memory.cells.set(key, (memory.cells.get(key) ?? 0) + 1);
      }
    }
    try {
      const { id, updated } = await this.externalIdUpsert.upsert(ctx.membership, tm.database_id, tm.id_api_name, rec.id, values, ctx.userId, { source: 'import' });
      ids.set(rec.id, id);
      run.counts[updated ? 'updated' : 'created'] = (run.counts[updated ? 'updated' : 'created'] ?? 0) + 1;
      if (rec.createdTime) {
        const at = new Date(rec.createdTime);
        if (!Number.isNaN(at.getTime())) await this.importHistory.stampTimes(tm.database_id, id, { createdAt: at, updatedAt: null });
      }
      for (const rel of plan.relations) {
        const src = sourceSide(rel);
        if (src.tableId !== tp.table.id) continue;
        const raw = rec.fields[src.fieldId];
        memory.edges.get(rel.key)?.set(rec.id, Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
      }
      for (const a of attachmentsToCopy) await this.copyAttachments(ctx, tp, id, a, run);
    } catch (e) {
      memory.failedRecords++;
      if (memory.failedRecords <= FAILED_RECORDS_CAP) this.problem(run, `A record of "${tp.table.name}" (${rec.id}) was not imported: ${this.safeMessage(e)}`);
      if (memory.failedRecords === FAILED_RECORDS_CAP + 1) this.problem(run, `More records were not imported; only the first ${FAILED_RECORDS_CAP} are listed. Start the import again to retry them.`);
    }
  }

  private safeMessage(e: unknown): string {
    const m = e instanceof Error ? e.message : 'unexpected error';
    return m.slice(0, 200);
  }

  private async copyAttachments(ctx: ImportContext, tp: TablePlan, recordId: string, a: { fieldId: string; fieldName: string; items: AtAttachment[] }, run: RunState): Promise<void> {
    const existing = await this.db.execute(sqlAttachments(recordId, a.fieldId));
    const have = new Set((existing.rows as Array<{ filename: string; size: number }>).map((r) => `${r.filename}|${r.size}`));
    const max = Math.min(env().ATTACHMENT_MAX_BYTES, importedFileMaxBytes());
    for (const item of a.items) {
      const label = `${tp.table.name}.${a.fieldName}: ${item.filename.slice(0, 120)}`;
      if (typeof item.size === 'number' && have.has(`${item.filename.slice(0, 255)}|${item.size}`)) {
        run.report.attachments.skipped_existing++;
        continue;
      }
      const fail = (why: string) => {
        run.report.attachments.failed++;
        if (run.report.attachments.failures.length < REPORT_LINES_CAP) run.report.attachments.failures.push({ what: label, why });
      };
      const got = await fetchRemoteFile(item.url, airtableFilePolicy, {
        maxBytes: max, transport: this.seams.transport, sleep: this.seams.sleep, now: this.seams.now,
      });
      if (!got.ok) { fail(FILE_FAILURE_WORDS[got.reason]); continue; }
      const stored = await this.filesService.storeImportedFile(ctx.workspaceId, { filename: item.filename, body: got.body, maxBytes: max }, ctx.userId);
      if (!stored.ok) {
        fail(stored.reason === 'too_large' ? FILE_FAILURE_WORDS.too_large : stored.reason === 'type_not_allowed' ? `this kind of file is not accepted (${stored.detected})` : 'the file could not be stored');
        continue;
      }
      try {
        await this.attachmentsService.adoptImportedFile(ctx.workspaceId, recordId, a.fieldId, stored.id, ctx.userId, 'import');
        run.report.attachments.stored++;
        have.add(`${item.filename.slice(0, 255)}|${stored.size}`);
      } catch {
        fail('the file could not be attached');
      }
    }
  }

  // ───── 3. the links ─────

  private async idMapFor(tableId: string, baseMap: BaseMap, memory: RunMemory, userId: string): Promise<Map<string, string>> {
    const held = memory.idMaps.get(tableId);
    if (held && (memory.complete.has(tableId) || memory.idsLoaded.has(tableId))) return held;
    const tm = baseMap.tables[tableId]!;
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
    memory.idMaps.set(tableId, out);
    memory.idsLoaded.add(tableId); // NOT `complete`: that says the LINKS in memory are the whole table's, which a resumed run's are not
    return out;
  }

  private async edgesFor(client: AirtableClient, plan: BasePlan, rel: RelationPlan, memory: RunMemory, run: RunState): Promise<Map<string, string[]>> {
    const src = sourceSide(rel);
    if (memory.complete.has(src.tableId) && memory.edges.has(rel.key)) return memory.edges.get(rel.key)!;
    // This process does not hold the table's links (the run was resumed): read the link field alone, 100 records a call.
    const edges = new Map<string, string[]>();
    let offset: string | undefined;
    do {
      const page = await client.listRecords(plan.base.id, src.tableId, { fields: [src.fieldId], ...(offset ? { offset } : {}) });
      for (const rec of page.records) {
        const raw = rec.fields[src.fieldId];
        edges.set(rec.id, Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
      }
      offset = page.offset;
    } while (offset);
    memory.edges.set(rel.key, edges);
    run.counts['link_pages_reread'] = (run.counts['link_pages_reread'] ?? 0) + 1;
    return edges;
  }

  private async writeLinks(ctx: ImportContext, client: AirtableClient, plan: BasePlan, baseMap: BaseMap, run: RunState, memory: RunMemory): Promise<void> {
    for (const rel of plan.relations) {
      const rm: RelationMap | undefined = baseMap.relations[rel.key];
      if (!rm) continue;
      const src = sourceSide(rel);
      const targetTableId = src.side === 'a' ? rel.b.tableId : rel.a.tableId;
      const fieldId = src.side === 'a' ? rm.a_field_id : rm.b_field_id;
      const databaseId = baseMap.tables[src.tableId]!.database_id;
      const edges = await this.edgesFor(client, plan, rel, memory, run);
      const from = await this.idMapFor(src.tableId, baseMap, memory, ctx.userId);
      const to = await this.idMapFor(targetTableId, baseMap, memory, ctx.userId);
      let unresolved = 0;
      for (const [atId, storyId] of from) {
        const wanted: string[] = [];
        for (const t of edges.get(atId) ?? []) {
          const target = to.get(t);
          if (target) wanted.push(target);
          else unresolved++;
        }
        const warning = await this.relationLinker.set(ctx.workspaceId, databaseId, storyId, fieldId, wanted, ctx.userId);
        if (warning) this.problem(run, `Links of "${rel.a.fieldName}" on a record were not set: ${warning}`);
        else run.counts['links'] = (run.counts['links'] ?? 0) + wanted.length;
      }
      if (unresolved > 0) this.problem(run, `${unresolved} link(s) of "${rel.a.fieldName}" point at records that were not imported (deleted in Airtable, or not written this run), so they were left out.`);
    }
  }

  // ───── the report ─────

  private problem(run: RunState, text: string): void {
    if (run.report.problems.length < REPORT_LINES_CAP && !run.report.problems.includes(text)) run.report.problems.push(text);
  }

  private finishBaseReport(plan: BasePlan, run: RunState): void {
    const add = (list: Array<{ what: string; why: string }>, line: { what: string; why: string }) => {
      if (!list.some((l) => l.what === line.what)) list.push(line);
    };
    for (const d of plan.dropped) add(run.report.did_not_come_across, { what: `${plan.base.name} / ${d.table}.${d.field} (${d.type})`, why: d.why });
    for (const tp of plan.tables) for (const fp of tp.fields) {
      if (fp.how === 'static_copy') add(run.report.static_copies, { what: `${plan.base.name} / ${tp.table.name}.${fp.airtable.name} (${fp.airtable.type})`, why: fp.lost ?? 'copied once as plain values; it does not recalculate' });
      else if (fp.how !== 'dropped' && fp.lost) add(run.report.did_not_come_across, { what: `${plan.base.name} / ${tp.table.name}.${fp.airtable.name} (${fp.airtable.type})`, why: fp.lost });
    }
    for (const n of plan.notes) this.problem(run, n);
    run.report.tables = run.report.tables.filter((t) => t.base !== plan.base.name);
    for (const tp of plan.tables) run.report.tables.push({ base: plan.base.name, table: tp.table.name, records: run.progress[plan.base.id]?.written[tp.table.id] ?? 0 });
  }

  private finalCounts(run: RunState, memory: RunMemory): void {
    const people = memory.people.report();
    run.report.people = { seen: people.linear_people, matched: people.matched, unmatched: people.unmatched };
    run.report.cells_not_written = [...memory.cells.entries()].slice(0, CELLS_CAP).map(([key, count]) => {
      const [field, reason] = key.split('|') as [string, string];
      return { field, reason, count };
    });
    let records = 0;
    for (const p of Object.values(run.progress)) for (const n of Object.values(p.written)) records += n;
    run.counts['records'] = records;
    run.counts['tables'] = run.report.tables.length;
    run.counts['attachments'] = run.report.attachments.stored;
    run.counts['records_failed'] = memory.failedRecords;
    run.counts['fields_not_imported'] = run.report.did_not_come_across.length;
    run.counts['static_copy_fields'] = run.report.static_copies.length;
  }

  // ───── status and report ─────

  /** Ticket #1533 — the ids of the spaces this run's bases have made so far, in the run's base order, once each. A base not reached yet has none. */
  async spaceIdsOf(workspaceId: string, run: RunState): Promise<string[]> {
    const { bases } = await this.store.read(workspaceId);
    return [...new Set(run.base_ids.map((id) => bases[id]?.space_id).filter((id): id is string => Boolean(id)))];
  }

  async runOf(workspaceId: string, runId: string): Promise<RunState | null> {
    const state: AirtableState = await this.store.read(workspaceId);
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
  readState(workspaceId: string): Promise<AirtableState> {
    return this.store.read(workspaceId);
  }
}

const sqlAttachments = (recordId: string, fieldId: string) => sql`SELECT filename, size FROM attachments WHERE record_id = ${recordId} AND field_id = ${fieldId}`;
