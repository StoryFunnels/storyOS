import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql, SQL } from 'drizzle-orm';
import { cursorTimestampSql, encodeKeysetCursor, keysetCondition } from '../activity/keyset-cursor';
import { historyWindowOpen, historyWindowStart } from '../activity/history-window';
import {
  activeFilter,
  applyFieldDefaults,
  describeUnresolvedLabels,
  resolveOptionLabels,
  evaluateFormula,
  formatIdentifier,
  formulaRefs,
  SORTABLE_FIELD_TYPES as SHARED_SORTABLE_FIELD_TYPES,
  systemFieldDefsFor,
  validateAgentSettings,
  validateRecordValues,
} from '@storyos/schemas';
import type { FormulaNode } from '@storyos/schemas';
import type { FieldDef, FilterNode } from '@storyos/schemas';
import { DB } from '../db/db.module';
import { chunk } from '../common/chunk';
import { looksLikeUuid } from '../common/uuid';
import { buildRenderContext, renderTypedValue } from '../activity/render-values';
import { assertOwnedAttachments, loadAttachmentChips, type AttachmentChip } from '../attachments/attachment-values';
import { AttachmentsService } from '../attachments/attachments.service';
import type { Db } from '../db/client';
import {
  activityEvents,
  apiTokens,
  comments,
  databases,
  documents,
  fields,
  memberships,
  recordFieldChanges,
  recordLinks,
  recordVersions,
  recordWatchers,
  records,
  relations,
  selectOptions,
  user,
  views,
} from '../db/schema';
import { boardGroupIsReadOnly } from '../views/views.service';
import type { ChangeSource } from '../db/schema';
import { isAgencySource } from './agency-source';
import type { AgentAvatar, LabelledField } from '@storyos/schemas';
import type { QueryRecordsInput } from '@storyos/schemas';
import { readTriggerCondition, TRIGGER_CONDITION_MAX_CHARS } from '../agents/trigger-condition';
import { builtinIdentifierPrefix, compileFilter, cursorCondition, filterReferencedFields, markBuiltinIdentifier, optionRank, sortExpr } from './query-compiler';
import type { CompilerContext, SortSpec } from './query-compiler';
import { keyBetween, keysAfter, keysBetween } from './rank';
import { withoutStalePending } from './ai-field-state';
import { diffSnapshots } from './record-diff';
import { initialStatusChanges, insertStatusChanges, statusChangesFromDiff } from '../status-history/capture';
import { diffBlocks, jsonEqual, type BlockChange } from '@storyos/schemas/block-diff';
import { EntitlementsService } from '../billing/entitlements.service';
import { summarizeChanges } from './record-change-summary';
import { isPickOneOp, pickOneRow, pickOneSortKey, rollupFieldValue } from './rollup-pick-one';
import type { PickOneOp } from './rollup-pick-one';
import type { ChangeSummaryField } from './record-change-summary';
import { NotificationsService } from '../notifications/notifications.service';
import { DomainEventsService } from '../events/domain-events.service';
import { MentionsService } from '../mentions/mentions.service';
import { AbuseFlagsService } from '../abuse/abuse-flags.service';
import { AccessService } from '../access/access.service';
import { derivedFieldTaint, relationFieldReach, type RelationReach } from './relation-reach';
import { WatcherEmailService } from './watcher-email.service';
import type { EffectiveRole } from '../access/access.service';
import { notDeleted } from '../db/soft-delete';
import type { Membership } from '../workspaces/workspace-access.guard';
import { memoizeForRequest } from '../access/request-memo';
import { ValidationEnforcer } from '../validation-rules/validation-enforcer';
import { RUNTIME_OWNED_RUN_FIELDS, isAgentRuntimeWrite } from './runtime-owned-fields';
import { RUNNER_IDENTITY_RUN_FIELDS, maskRunValues, maskRunnerStamp, redactRunnerInText, seesRunnerIdentity } from '../runners/runner-identity';
import { assertDatabaseInWorkspace } from './database-scope';
import { ActionGatesService, DELETE_RECORDS_ACTION_CLASS } from '../action-gates/action-gates.service';
import { AgentWriteGatesService, type AgentWriteOperation } from '../action-gates/agent-write-gates.service';
import { AgentDeleteHoldService } from '../action-gates/agent-delete-hold.service';
import { currentActor, currentEventOrigin } from '../common/credential-context';
import { BUDGET_FIELD_NAMES, budgetWriteProblem } from '../runners/agent-budget';
import { WriteHeldForApprovalException } from '../common/write-held-for-approval.exception';
import { currentActingAgent, isApprovedAgentWrite } from './agent-write-context';
import { assertAgentCreateWithinReach } from '../agents/agent-create-reach';
import { agentsDatabaseOf, loadAgentAvatars } from '../agents/agent-avatar';
import {
  AGENT_MANAGER_ONLY,
  AGENT_RESTORE_BY_AGENT,
  agentManagerOnlyMessage,
  agentPackKind,
  agentRecordsActorMayNotManage,
  assertAgentLinkTargetsManaged,
  assertMayManageAgentRecords,
} from './agent-manager';
import type { AgentCreator } from '../agents/agent-create-reach';
// #434 — type only (erased at compile time): RecordsService does not take a
// runtime dependency on CommentsService, so this can't create the module
// cycle a value import would (comments.module.ts already imports records).
import type { CommentSegment } from '../comments/comments.service';
import { ComputedFieldFailures, computeCellGuarded, nullCells } from './computed-field-guard';

type RecordRow = typeof records.$inferSelect;

/**
 * Ticket #1363 — the identifier prefix of the database a `fieldDefs()` result was read for. A WeakMap keyed by the defs array, so the
 * prefix cannot outlive them and a defs array that did not come from `fieldDefs()` reads as "no prefix" (identifier: null), never as
 * somebody else's prefix.
 */
const identifierPrefixByDefs = new WeakMap<object, string | null>();

/** Ids per statement when a rollup fetches its linked records (a statement allows 65,535 parameters). */
const ROLLUP_TARGET_CHUNK = 5000;

/** MN-080: a resolved relation write — validated targets plus which side we're on. */
interface LinkPlan {
  relationId: string;
  side: 'a' | 'b';
  apiName: string;
  /** MN-267: this record's own relation-field id — lets writeLinks() report exactly
   * which relation field changed, without re-deriving it from apiName later. */
  fieldId: string;
  /** MN-267: the database on the OTHER side of this relation — lets writeLinks()
   * report where the affected rollup-bearing records (if any) live. */
  targetDatabaseId: string;
  targets: Array<{ id: string; title: string }>;
}

export interface ProjectedRecord {
  id: string;
  /** Per-database sequential public id — the human handle in URLs (MN-087). */
  number: number | null;
  /** Ticket #1363 — `<PREFIX>-<number>` when the database carries an identifier prefix, else null. Derived on every read, never stored. */
  identifier: string | null;
  title: string;
  values: Record<string, unknown>;
  position: string;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  /** #1204, narrowed by #1294 — latest change made by an agent or MCP write (agency-source.ts); null = never. Automation and human writes do not stamp it. */
  last_ai_change_at: Date | null;
  /** Ticket #1525 - set only on a record OF the Agents database, on a read by a real caller: that agent's avatar (null = none). */
  avatar?: AgentAvatar | null;
  /**
   * #571 — carried through ONLY so attachAiFields can read a field's
   * persisted value without a second per-record fetch. Unlike rollup/
   * formula (recomputed fresh on every read, `computed_values` is just their
   * sort/filter shadow copy), an ai field's DISPLAY value has no "compute
   * fresh" option — that would mean an LLM call per page view, which the
   * ticket forbids — so its `computed_values` entry IS the value, not a copy
   * of one computed elsewhere in this same request.
   */
  computed_values?: Record<string, unknown>;
}

const TRASH_RETENTION_DAYS = 30;

/** #278: a relation target is either a real record uuid or a public number — never
 * anything else. Guards planLinks() from handing a non-uuid string to a uuid column,
 * which Postgres rejects with a raw syntax error (surfaced as an opaque 500). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * #542 Phase 2 — a delete method's alternative return: a workspace-declared
 * gate held this delete instead of performing it. Deliberately a return
 * value, not a thrown exception — `AllExceptionsFilter` reshapes any thrown
 * `HttpException`'s body into a fixed `{error:{code,message,...}}` envelope,
 * which would silently discard `approval_id`.
 */
export interface PendingApprovalResult {
  pending_approval: true;
  approval_id: string;
  message: string;
}

/**
 * The RecordsRepository seam (ADR-0002): every record read/write in the
 * system flows through this service. Storage strategy changes happen here,
 * behind an unchanged public API.
 */
@Injectable()
export class RecordsService implements OnModuleInit {
  private readonly logger = new Logger(RecordsService.name);
  /** Ticket #1314: one log line per broken computed field, however often its database is read. */
  private readonly computedFailures = new ComputedFieldFailures(this.logger);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notificationsService: NotificationsService,
    private readonly domainEvents: DomainEventsService,
    private readonly mentions: MentionsService,
    private readonly abuseFlags: AbuseFlagsService,
    private readonly entitlements: EntitlementsService,
    /** #469 — per-viewer database visibility for relation chips (attachLinks). */
    private readonly access: AccessService,
    /** #273 — mails a watcher's record_changed notification; split out rather
     *  than injecting EmailService/PreferencesService directly into an
     *  already-large service (see watcher-email.service.ts's own doc). */
    private readonly watcherEmail: WatcherEmailService,
    /** #599 — copies a duplicated record's files; forwardRef breaks the cycle
     *  (AttachmentsModule already imports RecordsModule for its own guards). */
    @Inject(forwardRef(() => AttachmentsService))
    private readonly attachmentsService: AttachmentsService,
    /** #542 Phase 2 — the action-class gate check for deletes. Called from
     *  INSIDE softDelete/batchDelete themselves (not only at the controller),
     *  so every current and future caller is covered by construction — most
     *  notably AgentsService.applyProposedAction's record_delete branch,
     *  which calls these methods directly and bypasses RecordsController. */
    private readonly actionGates: ActionGatesService,
    /** #231 — validation rules, evaluated INSIDE the write's own transaction (createBatch, update,
     *  restoreVersion) so a failing rule aborts it and every writer is covered by construction. */
    private readonly validation: ValidationEnforcer,
    /** #1104 — the per-agent create/update gate, checked INSIDE create/update for the same reason as the delete gate:
     *  REST, MCP and the run executor all arrive here, so no route can forget it. */
    private readonly agentWriteGates: AgentWriteGatesService,
    /** #1178 — the agent's own `delete` approval_policy, applied to a run credential's direct record delete (checkDeleteGate). */
    private readonly agentDeletes: AgentDeleteHoldService,
  ) {}

  onModuleInit(): void {
    // #1178 — THE access rule for a held delete's re-check at apply time: the acting member must still hold the role the route asserted.
    this.agentDeletes.setAccessCheck(async (membership, databaseId, recordId, min) => {
      if (recordId) return this.assertRecordAccess(membership, databaseId, recordId, min);
      const database = await this.db.query.databases.findFirst({
        where: and(eq(databases.id, databaseId), eq(databases.workspaceId, membership.workspaceId), notDeleted(databases.deletedAt)),
      });
      if (!database) throw new NotFoundException('Database not found');
      this.access.assertRank(await this.access.effectiveForDatabase(membership, database), min, 'Database');
    });
    // #1178 — applies an approved record delete as the acting member, through the same batchDelete a person's call reaches. The declared
    // #542 gate is re-checked inside it, so a gate declared since still holds.
    this.agentDeletes.registerApplier('record', async ({ workspaceId, actorId, databaseId, params }) => {
      const ids = (params['record_ids'] as string[] | undefined) ?? [];
      if (!databaseId || ids.length === 0) throw new UnprocessableEntityException('This held delete names no record; nothing was deleted');
      await this.batchDelete(workspaceId, databaseId, ids, actorId, 'agent');
    });
  }

  /**
   * #1104 — hold a gated agent's create/update for approval instead of performing it.
   *
   * Applies only to `source === 'agent'` with a known agent (the token's agent id, or the run executor's acting agent);
   * a person, an MCP client and an automation never reach the gate service. Skipped for the write a person just approved
   * (asApprovedAgentWrite), which would otherwise be held again forever. Throws WriteHeldForApprovalException (the API
   * answers 202); callers that run many writes (batchUpdate, the run executor) catch it.
   */
  private async holdIfAgentGated(
    workspaceId: string,
    databaseId: string,
    operation: AgentWriteOperation,
    source: ChangeSource,
    agentId: string | undefined,
    agentName: string | undefined,
    actorId: string | null,
    recordId: string | null,
    inputs: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (source !== 'agent' || isApprovedAgentWrite()) return;
    const acting = agentId ? { agentId, agentName: agentName ?? '' } : currentActingAgent();
    if (!acting) return;
    const result = await this.agentWriteGates.check({
      workspaceId,
      databaseId,
      operation,
      source,
      agentId: acting.agentId,
      agentName: acting.agentName,
      requesterActorId: actorId,
      recordId,
      inputs,
    });
    if (result.held) throw new WriteHeldForApprovalException(result.approvalId, result.message);
  }

  /**
   * #1104 — for writes that cannot be staged as plain values (a duplicate, a version restore, a bulk job): when a gate
   * would hold them, refuse with a clear 422 instead of letting them go through. Refusing is the safe direction; the agent
   * is told to make the change as an ordinary create/update, which is held and shown to the approver in full.
   */
  async refuseIfAgentGated(
    workspaceId: string,
    databaseId: string,
    operation: AgentWriteOperation,
    source: ChangeSource,
    agentId: string | undefined,
    what: string,
  ): Promise<void> {
    if (source !== 'agent' || isApprovedAgentWrite()) return;
    const acting = agentId ?? currentActingAgent()?.agentId;
    if (!acting) return;
    const gates = await this.agentWriteGates.matching(workspaceId, acting, databaseId, operation, 'all');
    if (gates.length > 0) {
      throw new UnprocessableEntityException(
        `${what} is not available to this agent: its ${operation}s on this database need a person's approval, and this operation cannot be shown to the approver as a single write. Make the change with an ordinary ${operation}, which is held for approval.`,
      );
    }
  }

  /**
   * #31 — days of history this workspace keeps. `0` means the feature is OFF
   * and nothing is captured; see docs/architecture/version-history.md.
   *
   * Cached per workspace for the life of the request-ish: this is consulted on
   * every record write, and a plan does not change mid-write. A stale read is
   * harmless in both directions — a just-upgraded workspace starts capturing a
   * moment later, a just-downgraded one captures a few rows the prune removes.
   */
  private historyWindowCache = new Map<string, { days: number; at: number }>();

  private async historyRetentionDays(workspaceId: string): Promise<number> {
    const cached = this.historyWindowCache.get(workspaceId);
    if (cached && Date.now() - cached.at < 30_000) return cached.days;
    const { historyRetentionDays: days } = await this.entitlements.getLimits(workspaceId);
    this.historyWindowCache.set(workspaceId, { days, at: Date.now() });
    return days;
  }

  /**
   * Ticket #1386 — the oldest instant a version or field change may be from and still be listed, previewed or restored: the
   * workspace's plan window (`historyRetentionDays`), from the not-before date on (activity/history-window.ts says why that date).
   * `null` = no limit: before that date, or on a deployment without plans. The date check comes first, so before it this costs
   * nothing, not even a lookup. Resolved from the RECORD's workspace, never from a caller-supplied one.
   */
  private async historyFloor(recordId: string): Promise<Date | null> {
    if (!historyWindowOpen()) return null;
    const [row] = await this.db
      .select({ workspaceId: databases.workspaceId })
      .from(records)
      .innerJoin(databases, eq(databases.id, records.databaseId))
      .where(eq(records.id, recordId))
      .limit(1);
    if (!row) return null;
    return historyWindowStart(await this.historyRetentionDays(row.workspaceId));
  }

  /** Live field definitions + valid option ids, in validator shape. */
  async fieldDefs(databaseId: string, reader: Db = this.db): Promise<FieldDef[]> {
    // Ticket #1449 — a TOTAL order (position, then id for equal positions), because `project()` emits a record's `values` keys in
    // the order of these defs. Without an ORDER BY Postgres answers by the (database_id, api_name) index (alphabetical) or by heap
    // order depending on table statistics, so the same record's keys came back in two orders across an auto-ANALYZE.
    const fieldRows = await reader.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)),
      orderBy: [asc(fields.position), asc(fields.id)],
    });
    const selectFieldIds = fieldRows
      .filter((f) => f.type === 'select' || f.type === 'multi_select' || f.type === 'workflow')
      .map((f) => f.id);
    const options = selectFieldIds.length
      ? await reader.query.selectOptions.findMany({
          where: inArray(selectOptions.fieldId, selectFieldIds),
        })
      : [];
    const optionsByField = new Map<string, string[]>();
    for (const option of options) {
      const list = optionsByField.get(option.fieldId) ?? [];
      list.push(option.id);
      optionsByField.set(option.fieldId, list);
    }
    // #961 — ids in the field's own option order (position, then id so equal positions are still a total order).
    // #1154 — option id → state category, so a `category_is` filter reads the LIVE categories.
    const categoriesByField = new Map<string, Record<string, string | null>>();
    for (const option of options) {
      const map = categoriesByField.get(option.fieldId) ?? {};
      map[option.id] = option.category ?? null;
      categoriesByField.set(option.fieldId, map);
    }
    const optionOrderByField = new Map<string, string[]>();
    for (const fieldId of optionsByField.keys()) {
      optionOrderByField.set(
        fieldId,
        options
          .filter((o) => o.fieldId === fieldId)
          .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map((o) => o.id),
      );
    }
    /**
     * #657 — a relation field's own stored config carries `relation_id`/`side`
     * but not whether IT is the single- or many-valued end; that lives on the
     * shared `relations` row's `cardinality`. Denormalized onto a synthetic
     * `config['multi']` here (never persisted — same pattern `option_ids`
     * above already uses) so every caller checking "can this be sorted" reads
     * ONE flag, the same shape `user`'s own `config['multi']` already is,
     * rather than re-deriving cardinality+side itself. Side 'a' of a
     * one_to_many relation is the "many" side's PARENT reference — each
     * record on it has at most one link (relations.service.ts's own "side A
     * is the many side: each record has at most one parent") — every other
     * combination (one_to_many's side b, or many_to_many either side) can
     * hold more than one.
     */
    const relationFields = fieldRows.filter((f) => f.type === 'relation');
    const relationIds = [...new Set(relationFields.map((f) => (f.config as Record<string, unknown>)['relation_id'] as string))];
    const relationRows = relationIds.length
      ? await reader.query.relations.findMany({ where: inArray(relations.id, relationIds) })
      : [];
    const cardinalityById = new Map(relationRows.map((r) => [r.id, r.cardinality]));
    const multiByFieldId = new Map<string, boolean>();
    for (const f of relationFields) {
      const config = f.config as Record<string, unknown>;
      const cardinality = cardinalityById.get(config['relation_id'] as string);
      const side = config['side'] as 'a' | 'b' | undefined;
      const isSingleValued = cardinality === 'one_to_many' && side === 'a';
      multiByFieldId.set(f.id, !isSingleValued);
    }
    const defs: FieldDef[] = fieldRows.map((f) => ({
      id: f.id,
      api_name: f.apiName,
      type: f.type,
      config:
        f.type === 'relation'
          ? { ...(f.config ?? {}), multi: multiByFieldId.get(f.id) }
          : ((f.config ?? {}) as Record<string, unknown>),
      option_ids: optionsByField.get(f.id),
      option_order: optionOrderByField.get(f.id),
      option_categories: categoriesByField.get(f.id),
    }));
    // Ticket #1363 — project() is synchronous and every read path already holds these defs, so the database's identifier prefix rides
    // along with them instead of costing each path its own lookup.
    const owner = await reader.query.databases.findFirst({ where: eq(databases.id, databaseId), columns: { identifierPrefix: true } });
    identifierPrefixByDefs.set(defs, owner?.identifierPrefix ?? null);
    // Ticket #1479 — a prefixed database has ONE identifier to filter on: the built-in one. The legacy text field named `identifier`
    // (the Linear import wrote ISSUE-n into it; records created in StoryOS never had it) is marked so the filter compiler answers it
    // from prefix + number, never from the stored text. Synthetic like `multi` above: never persisted.
    return markBuiltinIdentifier(defs, owner?.identifierPrefix ?? null);
  }

  /** Projects storage rows through live fields: api_name keys, dangling options → null. */
  project(row: RecordRow, defs: FieldDef[]): ProjectedRecord {
    const values: Record<string, unknown> = {};
    const stored = row.values as Record<string, unknown>;
    for (const def of defs) {
      if (def.type === 'title' || def.type === 'relation') continue;
      if (def.type === 'created_at' || def.type === 'updated_at' || def.type === 'created_by')
        continue;
      if (def.type === 'id') continue; // surfaced top-level as `number`, not in values
      // Ticket #1479 — the legacy `identifier` text field of a prefixed database READS as the built-in identifier, so a grid, an export
      // and a webhook show the same value the filter matches. The stored text is not consulted (it is empty on every record created in
      // StoryOS, and may disagree with the number on an imported one).
      const builtinPrefix = builtinIdentifierPrefix(def);
      if (builtinPrefix) {
        const builtin = formatIdentifier(builtinPrefix, row.number);
        if (builtin) values[def.api_name] = builtin;
        continue;
      }
      const raw = stored[def.id];
      if (raw === undefined || raw === null) continue;
      if (def.type === 'select' || def.type === 'workflow') {
        values[def.api_name] = def.option_ids?.includes(raw as string) ? raw : null;
      } else if (def.type === 'multi_select') {
        const kept = (raw as string[]).filter((id) => def.option_ids?.includes(id));
        if (kept.length) values[def.api_name] = kept;
      } else {
        values[def.api_name] = raw;
      }
    }
    return {
      id: row.id,
      number: row.number,
      identifier: formatIdentifier(identifierPrefixByDefs.get(defs), row.number),
      title: row.title,
      values,
      position: row.position,
      created_by: row.createdBy,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
      // #1204 — a stored column, so a list carries it with no extra query.
      last_ai_change_at: row.lastAiChangeAt,
      // #925: a stale `<field>:pending_at` marker (a worker that died mid-job) reads as not pending.
      computed_values: withoutStalePending(row.computedValues as Record<string, unknown>),
    };
  }

  /**
   * Fills relation-field values with {id, title} chips for a page of records
   * (MN-018).
   *
   * `membership` is the CALLER, optional and omitted by every internal/system
   * use (title recompute, automations, migrations, agent packs) that must see
   * every chip regardless of who eventually reads the result. Pass it from an
   * actual HTTP request so a chip pointing at a database the caller cannot see
   * is never attached (#469) — a guest granted "Wholesale Orders" but denied
   * "Roasts" read the denied database's record titles through the relation
   * chip on every order, on the query response, the CSV export (which reads
   * these same chips, `export/csv.ts`), and the links endpoint. Lookup and
   * rollup fields (`attachLookups`/`attachRollups` below) derive their linked
   * ids from the SAME chips this attaches, so withholding a chip here also
   * withholds the lookup value and zeroes the rollup for that relation — one
   * fix point, not three.
   */
  async attachLinks(
    projected: ProjectedRecord[],
    defs: FieldDef[],
    membership?: Membership,
  ): Promise<ProjectedRecord[]> {
    const out = await this.attachLinksUnnarrowed(projected, defs, membership);
    if (membership) await this.attachAgentAvatars(out, defs, membership); // ticket #1525
    // #884 — the exit for the record's own title AND for every relation chip it carries.
    if (membership?.role === 'guest') {
      const items: Array<{ id: string; title: string }> = [...out];
      for (const def of defs) {
        if (def.type !== 'relation') continue;
        for (const rec of out) {
          const chips = rec.values[def.api_name];
          if (Array.isArray(chips)) for (const c of chips) if (c && typeof c === 'object' && 'id' in c && 'title' in c) items.push(c as { id: string; title: string });
        }
      }
      await this.narrowTitles(membership, items);
      await this.maskRunnerIdentity(out, defs, membership); // ticket #1227
    }
    return out;
  }

  /**
   * ticket #1525 - an agent's avatar rides on every record read that names one: a relation chip whose far side is the Agents database
   * (an issue's `agents`, a run's `agent`, a trigger's agent) gets `avatar` beside `id`, `title` and `number`, and a record OF the Agents
   * database (the agents list, the @-mention picker, an agent's own page) gets a top-level `avatar`. null = no avatar set.
   *
   * ONE statement for the avatars of the whole page however many agents it names; the relation lookup is one more, memoised for the
   * request, and a database with neither an agent-pointing relation nor the agent pack's fields costs nothing beyond the memoised lookup of
   * the workspace's Agents database. Added only for a real caller (`membership`): an internal read keeps the chips exactly as they were.
   *
   * ACCESS: a chip exists only for a viewer who may read the agent (attachLinksUnnarrowed's own rule, record-scoped grants included), so the
   * avatar is attached to exactly the chips that survived it; an agents-database record is only on the page for a viewer who may read it.
   */
  private async attachAgentAvatars(projected: ProjectedRecord[], defs: FieldDef[], membership: Membership): Promise<void> {
    if (projected.length === 0) return;
    const relationDefs = defs.filter((d) => d.type === 'relation');
    const looksLikeAgents = defs.some((d) => d.api_name === 'ai_mode') && defs.some((d) => d.api_name === 'enabled');
    if (relationDefs.length === 0 && !looksLikeAgents) return;
    const agentsDb = await agentsDatabaseOf(this.db, membership.workspaceId);
    if (!agentsDb) return;

    // Which of this database's relation fields point AT the Agents database: memoised, one statement for the request.
    const toAgents = new Set<string>();
    if (relationDefs.length > 0) {
      const rels = await memoizeForRequest(`agent-relations:${agentsDb.id}`, () =>
        this.db.select({ id: relations.id, a: relations.databaseAId, b: relations.databaseBId }).from(relations).where(or(eq(relations.databaseAId, agentsDb.id), eq(relations.databaseBId, agentsDb.id))),
      );
      const byId = new Map(rels.map((r) => [r.id, r]));
      for (const def of relationDefs) {
        const rel = byId.get(String(def.config['relation_id']));
        if (!rel) continue;
        const far = def.config['side'] === 'a' ? rel.b : rel.a;
        if (far === agentsDb.id) toAgents.add(def.api_name);
      }
    }

    let ownPage = false;
    if (looksLikeAgents) {
      const [row] = await this.db.select({ databaseId: records.databaseId }).from(records).where(eq(records.id, projected[0]!.id)).limit(1);
      ownPage = row?.databaseId === agentsDb.id;
    }
    if (toAgents.size === 0 && !ownPage) return;

    const ids = new Set<string>();
    if (ownPage) for (const rec of projected) ids.add(rec.id);
    for (const rec of projected) for (const api of toAgents) {
      const chips = rec.values[api];
      if (Array.isArray(chips)) for (const c of chips) if (c && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string') ids.add((c as { id: string }).id);
    }
    const avatars = await loadAgentAvatars(this.db, membership.workspaceId, ids);
    if (ownPage) for (const rec of projected) rec.avatar = avatars.get(rec.id) ?? null;
    for (const rec of projected) for (const api of toAgents) {
      const chips = rec.values[api];
      if (Array.isArray(chips)) rec.values[api] = chips.map((c) => (c && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string' ? { ...(c as object), avatar: avatars.get((c as { id: string }).id) ?? null } : c));
    }
  }

  /**
   * ticket #1227 — the Agent runs database's Runner-identity fields, as THIS caller may see them: for a guest, the fields that name
   * the machine and tool (`runner`, `tool`, `tool_version`) and the Steps field that repeats them in its log lines. `hidden` is empty
   * for everyone else and for any other database, so the ordinary path costs nothing. Identity of the Runs database is the
   * `is_system` flag plus its system key (#1063), never its name. One lookup, memoised for the request.
   */
  async runnerIdentityGuard(membership: Membership | undefined, databaseId: string, defsIn?: FieldDef[]): Promise<{ hidden: FieldDef[]; steps: FieldDef | null }> {
    const none = { hidden: [] as FieldDef[], steps: null };
    if (seesRunnerIdentity(membership)) return none;
    return memoizeForRequest(`runner-identity:${databaseId}`, async () => {
      const [database] = await this.db.select({ isSystem: databases.isSystem, systemKey: databases.systemKey }).from(databases).where(eq(databases.id, databaseId)).limit(1);
      if (!database?.isSystem || database.systemKey !== 'agent_runs') return none;
      const defs = defsIn ?? (await this.fieldDefs(databaseId));
      return { hidden: defs.filter((d) => RUNNER_IDENTITY_RUN_FIELDS.includes(d.api_name)), steps: defs.find((d) => d.api_name === 'steps') ?? null };
    });
  }

  /** ticket #1227 — applies `runnerIdentityGuard` to a page of projected records (one database), in place. */
  private async maskRunnerIdentity(projected: ProjectedRecord[], defs: FieldDef[], membership: Membership | undefined): Promise<void> {
    if (projected.length === 0 || !defs.some((d) => RUNNER_IDENTITY_RUN_FIELDS.includes(d.api_name))) return; // every projected record shares one database
    const [row] = await this.db.select({ databaseId: records.databaseId }).from(records).where(eq(records.id, projected[0]!.id)).limit(1);
    if (!row) return;
    const guard = await this.runnerIdentityGuard(membership, row.databaseId, defs);
    if (guard.hidden.length === 0) return;
    for (const rec of projected) rec.values = maskRunValues(rec.values);
  }

  private async attachLinksUnnarrowed(
    projected: ProjectedRecord[],
    defs: FieldDef[],
    membership?: Membership,
  ): Promise<ProjectedRecord[]> {
    const relationDefs = defs.filter((d) => d.type === 'relation');
    if (relationDefs.length === 0 || projected.length === 0) {
      // #391 — attachments do NOT need relations, so they must be resolved on
      // this path too. Missing it meant a database with no relation field
      // returned raw attachment ids and every card rendered a uuid, which is
      // exactly how the six tests below failed the first time.
      const withAi = this.attachAiFields(await this.attachFiles(projected, defs), defs);
      const withFormulas = await this.attachFormulas(withAi, defs); // lookups need relations; formulas/ai fields don't
      this.narrowComputedValues(withFormulas, defs);
      return withFormulas;
    }
    const ids = projected.map((p) => p.id);

    for (const def of relationDefs) {
      const relationId = def.config['relation_id'] as string;
      const side = def.config['side'] as 'a' | 'b';

      // #474 phase 3 — non-null only for a guest with no broader (space/db)
      // grant on the target database; narrows the chip candidates below to
      // exactly the records a record-scoped grant names. null means either
      // an unrestricted caller (admin/member) or a guest with a broader
      // grant on the target — same "see everything here" as before #474.
      let recordScope: { ids: Set<string>; bestRole: unknown } | null = null;
      if (membership) {
        const relation = await this.db.query.relations.findFirst({
          where: eq(relations.id, relationId),
        });
        if (!relation) continue; // dangling — no chips
        const targetDatabaseId = side === 'a' ? relation.databaseBId : relation.databaseAId;
        const targetDb = await this.db.query.databases.findFirst({
          where: eq(databases.id, targetDatabaseId),
          columns: { id: true, spaceId: true },
        });
        if (targetDb && (await this.access.effectiveForDatabase(membership, targetDb)) === null) {
          // #474 phase 3 — effectiveForDatabase alone doesn't know about
          // record-scoped grants (#472); before #474 this unconditionally
          // meant "no chips", which also silently denied a guest whose
          // access to the target is one or more record-scoped grants. Fall
          // through to visibleRecordIds — the SAME fallback DatabasesService.
          // assertAccess already uses so a record-scoped-only guest can
          // reach the target database's records at all.
          recordScope = await this.access.visibleRecordIds(membership, targetDb);
          // No record grant at all on this database either — genuinely no
          // access, never a partial/redacted chip, an ABSENT one, exactly
          // like the direct route already 404s rather than reveal a shape.
          if (!recordScope || recordScope.ids.size === 0) continue;
        }
      }

      const myCol = side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
      const otherCol = side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;

      const rows = await this.db
        .select({ mine: myCol, id: records.id, title: records.title, number: records.number })
        .from(recordLinks)
        .innerJoin(records, eq(records.id, otherCol))
        .where(
          and(
            eq(recordLinks.relationId, relationId),
            inArray(myCol, ids),
            isNull(records.deletedAt),
            // #474 phase 3 — a guest whose only access to the target
            // database is one or more record-scoped grants sees a chip
            // only for a linked record one of those grants actually names.
            recordScope ? inArray(records.id, [...recordScope.ids]) : undefined,
          ),
        );

      const byRecord = new Map<
        string,
        Array<{ id: string; title: string; number: number | null }>
      >();
      for (const row of rows) {
        const list = byRecord.get(row.mine) ?? [];
        list.push({ id: row.id, title: row.title, number: row.number });
        byRecord.set(row.mine, list);
      }
      for (const record of projected) {
        const chips = byRecord.get(record.id);
        if (chips?.length) record.values[def.api_name] = chips;
      }
    }
    const withAttachments = await this.attachFiles(projected, defs);
    const withLookups = await this.attachLookups(withAttachments, defs);
    const withRollups = await this.attachRollups(withLookups, defs);
    const withAi = this.attachAiFields(withRollups, defs);
    const withFormulas = await this.attachFormulas(withAi, defs);
    this.narrowComputedValues(withFormulas, defs);
    return withFormulas;
  }

  /**
   * #778 — `project()` copies `row.computedValues` VERBATIM into
   * `computed_values`, before any of the caller-aware narrowing above runs.
   * For rollup/formula fields that narrowing already produces a correct,
   * per-caller `values[api_name]` (attachRollups/attachFormulas both derive
   * their result from the ALREADY-narrowed relation chips) — but nothing
   * synced that back onto `computed_values`, so the pre-narrowing raw
   * persisted value (the internal sort/filter shadow copy) rode along in the
   * SAME response body a caller-aware `values` sat next to. Response
   * serialization is the only thing this touches — the persisted column read
   * by recomputeRollupsForRelationField/materializeFormulas is untouched.
   *
   * ai fields need no narrowing here: FieldsService.AI_DEPENDABLE_FIELD_TYPES
   * excludes relation/rollup/lookup/formula from an ai field's own
   * dependency_field_ids (enforced on both create and update), and
   * changeType()'s CONVERTIBLE map never allows converting a field INTO one
   * of those types either — so an ai field's prompt can only ever read the
   * SAME record's own scalar fields. It has nothing cross-record to leak,
   * and its `computed_values` entry already equals its `values` entry
   * (attachAiFields sets one from the other), so this loop's sync is a no-op
   * for it in practice — included for symmetry, not because a gap was found.
   */
  private narrowComputedValues(projected: ProjectedRecord[], defs: FieldDef[]): void {
    const narrowedTypes = new Set(['rollup', 'formula', 'ai']);
    for (const record of projected) {
      record.computed_values ??= {};
      for (const def of defs) {
        if (narrowedTypes.has(def.type)) {
          record.computed_values[def.id] = record.values[def.api_name] ?? null;
        }
      }
    }
  }

  /**
   * #391 — turn an attachment field's stored id list into renderable chips.
   *
   * The stored value is an ordered array of attachment ids; a client cannot draw
   * a thumbnail from a uuid, so the projection resolves them the same way
   * relation chips are resolved — one batched query for the page, then a lookup
   * per value.
   *
   * ORDER comes from the stored array, not from the query. A gallery card shows
   * the FIRST file, and "first" has to mean what the user dragged to the front
   * rather than whatever `created_at` says.
   *
   * An id with no surviving row simply drops out. That is the same rule dangling
   * relation targets follow, and it means a half-finished delete degrades to a
   * shorter list rather than to a broken image.
   */
  private async attachFiles(
    projected: ProjectedRecord[],
    defs: FieldDef[],
  ): Promise<ProjectedRecord[]> {
    const attachmentDefs = defs.filter((d) => d.type === 'attachment');
    if (attachmentDefs.length === 0 || projected.length === 0) return projected;
    const chips = await loadAttachmentChips(
      this.db,
      projected.map((r) => r.id),
      attachmentDefs.map((d) => d.id),
    );
    for (const record of projected) {
      for (const def of attachmentDefs) {
        const ids = record.values[def.api_name];
        record.values[def.api_name] = Array.isArray(ids)
          ? ids.map((id) => chips.get(String(id))).filter(Boolean)
          : [];
      }
    }
    return projected;
  }

  /**
   * Ticket #1314 — the linked records a rollup reads, with the rollup's filter applied.
   *
   * It is a plain `select ... from records`, NEVER `db.query.records.findMany({ where })`. The relational query builder rewrites
   * every column inside a `where` to the root table's alias, including the columns of a subquery nested in the compiled filter:
   * a filter on a relation field compiles to `EXISTS (SELECT 1 FROM record_links WHERE record_links.relation_id = ...)`, which came
   * out as `records.relation_id` and failed with "column records.relation_id does not exist", so one filtered rollup failed every
   * listing of its database. The select builder keeps each column on its own table, which is also what every view/query path uses.
   *
   * The ids are fetched in chunks so a large page cannot exceed the 65,535-parameter limit of a single statement.
   */
  private async fetchRollupTargetRows(reader: Db, ids: string[], filterSql?: SQL): Promise<RecordRow[]> {
    const out: RecordRow[] = [];
    for (let i = 0; i < ids.length; i += ROLLUP_TARGET_CHUNK) {
      const chunk = ids.slice(i, i + ROLLUP_TARGET_CHUNK);
      const rows: RecordRow[] = await reader
        .select()
        .from(records)
        .where(and(inArray(records.id, chunk), isNull(records.deletedAt), filterSql));
      out.push(...rows);
    }
    return out;
  }

  /**
   * MN-064: aggregates related records through the already-attached relation
   * chips. One target-defs load + one records batch per rollup field. Empty
   * relation: 0 for count, null for the rest.
   *
   * MN-295: an optional `filter` on the rollup config scopes the aggregate to
   * only the linked records matching it — the SAME filter AST/compiler as
   * saved views (query-compiler's compileFilter), just compiled against the
   * RELATED database's fields and folded into the `targetRows` where-clause
   * below, so a filtered rollup fetches only the target rows that pass its
   * condition (rather than filtering an already-`SELECT *`ed batch in JS).
   */
  private async attachRollups(
    projected: ProjectedRecord[],
    defs: FieldDef[],
  ): Promise<ProjectedRecord[]> {
    const rollupDefs = defs.filter((d) => d.type === 'rollup');
    if (rollupDefs.length === 0 || projected.length === 0) return projected;

    for (const def of rollupDefs) {
      // Ticket #1314: a rollup that cannot be computed leaves ITS cells empty and the rest of the page intact.
      try {
      const rawOp = def.config['op'];
      // #286: first/last is argmax/argmin, not an aggregate — it orders the
      // linked records and reads a value off the ONE that wins, so it shares
      // nothing with the numeric path below beyond the relation + filter.
      if (isPickOneOp(rawOp)) {
        await this.attachPickOneRollup(def, defs, projected, rawOp);
        continue;
      }
      // #234 — collect gathers an attachment field across EVERY matching
      // related record (not the one winner pick-one resolves to), so it
      // shares nothing with either path above beyond the relation + filter.
      if (rawOp === 'collect') {
        await this.attachCollectRollup(def, defs, projected);
        continue;
      }
      const op = rawOp as 'count' | 'sum' | 'avg' | 'min' | 'max';
      const targetApiName = def.config['target_field_api_name'] as string | undefined | null;
      const filterNode = activeFilter(def.config['filter'] as FilterNode | undefined);
      const relationDef = defs.find((d) => d.id === def.config['relation_field_id']);
      if (!relationDef || relationDef.type !== 'relation') continue; // dangling — resolve to nothing

      let targetFieldId: string | null = null;
      let targetIsFormula = false;
      let filterSql: SQL | undefined;
      if (targetApiName || filterNode) {
        const side = relationDef.config['side'] as 'a' | 'b';
        const relation = await this.db.query.relations.findFirst({
          where: eq(relations.id, relationDef.config['relation_id'] as string),
        });
        if (!relation) continue;
        const targetDbId = side === 'a' ? relation.databaseBId : relation.databaseAId;
        const targetDefs = await this.fieldDefs(targetDbId);
        if (targetApiName) {
          const targetDef = targetDefs.find((d) => d.api_name === targetApiName);
          targetFieldId = targetDef?.id ?? null;
          // ticket #1200: a formula's value is never in `values`, only in `computed_values`.
          targetIsFormula = targetDef?.type === 'formula';
        }
        if (filterNode) {
          const ctx: CompilerContext = {
            defs: new Map(targetDefs.map((d) => [d.api_name, d])),
            currentUserId: '', // rollup filters may not reference "me" (validated at field-create time)
          };
          filterSql = compileFilter(filterNode, ctx);
        }
      }

      const numberById = new Map<string, number>();
      const passesFilter = new Set<string>();
      if (targetFieldId || filterSql) {
        const linkedIds = new Set<string>();
        for (const record of projected) {
          const chips = record.values[relationDef.api_name] as Array<{ id: string }> | undefined;
          chips?.forEach((chip) => linkedIds.add(chip.id));
        }
        if (linkedIds.size > 0) {
          const targetRows = await this.fetchRollupTargetRows(this.db, [...linkedIds], filterSql);
          for (const row of targetRows) {
            passesFilter.add(row.id);
            if (targetFieldId) {
              const raw = ((targetIsFormula ? row.computedValues : row.values) as Record<string, unknown>)[targetFieldId];
              if (typeof raw === 'number') numberById.set(row.id, raw);
            }
          }
        }
      }

      for (const record of projected) {
        const allChips =
          (record.values[relationDef.api_name] as Array<{ id: string }> | undefined) ?? [];
        const chips = filterSql ? allChips.filter((chip) => passesFilter.has(chip.id)) : allChips;
        if (!targetApiName) {
          record.values[def.api_name] = op === 'count' ? chips.length : null;
          continue;
        }
        const nums = chips
          .map((chip) => numberById.get(chip.id))
          .filter((v): v is number => typeof v === 'number');
        if (op === 'count') {
          record.values[def.api_name] = nums.length;
        } else if (nums.length === 0) {
          record.values[def.api_name] = null;
        } else if (op === 'sum') {
          record.values[def.api_name] = nums.reduce((a, b) => a + b, 0);
        } else if (op === 'avg') {
          record.values[def.api_name] = nums.reduce((a, b) => a + b, 0) / nums.length;
        } else if (op === 'min') {
          record.values[def.api_name] = Math.min(...nums);
        } else {
          record.values[def.api_name] = Math.max(...nums);
        }
      }
      } catch (err) {
        this.computedFailures.report(def, err);
        nullCells(projected, def.api_name);
      }
    }
    return projected;
  }

  /**
   * #286: resolves ONE `first`/`last` rollup for a page of records.
   *
   * Same shape as the aggregate path — one target-defs load and one batched
   * target-rows query per field, never per record — but the reduction is
   * `pickOneRow` (see rollup-pick-one.ts) instead of sum/avg/min/max, and the
   * returned value is whatever field the config names on the WINNING record.
   *
   * With no `target_field_api_name` the value is a relation-style chip
   * (`{ id, title }`) pointing AT that record, which is what the founder asked
   * for: "Last Ticket" should be clickable, not a dead string.
   */
  private async attachPickOneRollup(
    def: FieldDef,
    defs: FieldDef[],
    projected: ProjectedRecord[],
    op: PickOneOp,
  ): Promise<void> {
    const relationDef = defs.find((d) => d.id === def.config['relation_field_id']);
    if (!relationDef || relationDef.type !== 'relation') return; // dangling — resolve to nothing
    const orderByApiName = def.config['order_by_field_api_name'] as string | undefined | null;
    if (!orderByApiName) return; // config invariant, enforced at field-create time
    const targetApiName = def.config['target_field_api_name'] as string | undefined | null;
    const filterNode = activeFilter(def.config['filter'] as FilterNode | undefined);

    const side = relationDef.config['side'] as 'a' | 'b';
    const relation = await this.db.query.relations.findFirst({
      where: eq(relations.id, relationDef.config['relation_id'] as string),
    });
    if (!relation) return;
    const targetDbId = side === 'a' ? relation.databaseBId : relation.databaseAId;
    const storedDefs = await this.fieldDefs(targetDbId);
    // #351 overlay: `number` (and friends) have no stored `fields` row, and
    // ordering by the public #id is the ticket's headline case. Additive — a real
    // field of the same api_name always wins.
    const targetDefs = [...storedDefs, ...systemFieldDefsFor(storedDefs.map((d) => d.api_name))];
    const orderByDef = targetDefs.find((d) => d.api_name === orderByApiName);
    if (!orderByDef) return; // ordering field was deleted — no defensible winner
    const targetDef = targetApiName
      ? targetDefs.find((d) => d.api_name === targetApiName)
      : undefined;
    if (targetApiName && !targetDef) return;

    // Select ids are opaque uuids; both the ordering and the returned value want
    // the LABEL — ordering by option id is ordering by random bytes.
    const labelledDefs = [orderByDef, targetDef].filter(
      (d): d is FieldDef => !!d && ['select', 'workflow', 'multi_select'].includes(d.type),
    );
    const optionLabels = new Map<string, string>();
    if (labelledDefs.length > 0) {
      const options = await this.db.query.selectOptions.findMany({
        where: inArray(
          selectOptions.fieldId,
          labelledDefs.map((d) => d.id),
        ),
      });
      for (const option of options) optionLabels.set(option.id, option.label);
    }

    const linkedIds = new Set<string>();
    for (const record of projected) {
      const chips = record.values[relationDef.api_name] as Array<{ id: string }> | undefined;
      chips?.forEach((chip) => linkedIds.add(chip.id));
    }
    // Explicitly null rather than left undefined, so a record with no links
    // serializes as an empty cell instead of a missing key.
    for (const record of projected) record.values[def.api_name] = null;
    if (linkedIds.size === 0) return;

    let filterSql: SQL | undefined;
    if (filterNode) {
      const ctx: CompilerContext = {
        defs: new Map(targetDefs.map((d) => [d.api_name, d])),
        currentUserId: '', // rollup filters may not reference "me" (validated at field-create time)
      };
      filterSql = compileFilter(filterNode, ctx);
    }
    const targetRows = await this.fetchRollupTargetRows(this.db, [...linkedIds], filterSql);
    const rowById = new Map(targetRows.map((row) => [row.id, row]));

    for (const record of projected) {
      const chips =
        (record.values[relationDef.api_name] as Array<{ id: string }> | undefined) ?? [];
      // The filter is applied by the query above, so a chip with no row here was
      // either filtered out or deleted — both mean "not a candidate".
      const candidates = chips.flatMap((chip) => {
        const row = rowById.get(chip.id);
        return row ? [row] : [];
      });
      const winner = pickOneRow(candidates, op, (row) =>
        rollupFieldValue(row, orderByDef, optionLabels),
      );
      if (!winner) continue;
      record.values[def.api_name] = targetDef
        ? (rollupFieldValue(winner, targetDef, optionLabels) ?? null)
        : // Same shape as a relation chip PLUS `database_id`: a relation cell gets
          // the target db from its own field metadata, but a rollup's field has no
          // relation block, so the chip has to carry what the link needs or "Last
          // Ticket" renders as unclickable text — the opposite of the ask.
          { id: winner.id, title: winner.title, number: winner.number, database_id: targetDbId };
    }
  }

  /**
   * #234 — every attachment on the target field across EVERY related record
   * that matches the (optional) filter, flattened onto the parent as one
   * list. Unlike `attachPickOneRollup` there is no ordering field and no
   * single winner: "collect" is the fan-out counterpart to `first`/`last`'s
   * argmax/argmin, same as `count` is to `sum`/`avg`/`min`/`max`.
   *
   * Hydrated with the SAME `loadAttachmentChips` helper `attachFiles` uses
   * for a native attachment field — one batched query for the whole page's
   * matching child records, never per parent — so a collected file is a real
   * clickable/downloadable chip, not a bare stored id.
   */
  private async attachCollectRollup(
    def: FieldDef,
    defs: FieldDef[],
    projected: ProjectedRecord[],
  ): Promise<void> {
    for (const record of projected) record.values[def.api_name] = [];

    const relationDef = defs.find((d) => d.id === def.config['relation_field_id']);
    if (!relationDef || relationDef.type !== 'relation') return; // dangling — resolves to empty
    const targetApiName = def.config['target_field_api_name'] as string | undefined | null;
    if (!targetApiName) return; // config invariant (enforced at field-create time): collect always names a field
    const filterNode = activeFilter(def.config['filter'] as FilterNode | undefined);

    const side = relationDef.config['side'] as 'a' | 'b';
    const relation = await this.db.query.relations.findFirst({
      where: eq(relations.id, relationDef.config['relation_id'] as string),
    });
    if (!relation) return;
    const targetDbId = side === 'a' ? relation.databaseBId : relation.databaseAId;
    const targetDefs = await this.fieldDefs(targetDbId);
    const targetDef = targetDefs.find((d) => d.api_name === targetApiName);
    // Target field deleted or retyped since the rollup was configured —
    // degrade to empty, same rule a dangling relation follows above, rather
    // than throwing for every read of an otherwise-fine page.
    if (!targetDef || targetDef.type !== 'attachment') return;

    const linkedIds = new Set<string>();
    for (const record of projected) {
      const chips = record.values[relationDef.api_name] as Array<{ id: string }> | undefined;
      chips?.forEach((chip) => linkedIds.add(chip.id));
    }
    if (linkedIds.size === 0) return;

    let filterSql: SQL | undefined;
    if (filterNode) {
      const ctx: CompilerContext = {
        defs: new Map(targetDefs.map((d) => [d.api_name, d])),
        currentUserId: '', // rollup filters may not reference "me" (validated at field-create time)
      };
      filterSql = compileFilter(filterNode, ctx);
    }
    const targetRows = await this.fetchRollupTargetRows(this.db, [...linkedIds], filterSql);
    const rowById = new Map(targetRows.map((row) => [row.id, row]));
    const attachmentChips = await loadAttachmentChips(
      this.db,
      targetRows.map((row) => row.id),
      [targetDef.id],
    );

    for (const record of projected) {
      const relChips =
        (record.values[relationDef.api_name] as Array<{ id: string }> | undefined) ?? [];
      const collected: AttachmentChip[] = [];
      for (const relChip of relChips) {
        const row = rowById.get(relChip.id);
        if (!row) continue; // filtered out or deleted — not a candidate
        const ids = (row.values as Record<string, unknown> | null)?.[targetDef.id];
        if (!Array.isArray(ids)) continue;
        for (const id of ids) {
          const chip = attachmentChips.get(String(id));
          if (chip) collected.push(chip);
        }
      }
      record.values[def.api_name] = collected;
    }
  }

  /**
   * Resolves lookup values through the already-attached relation chips
   * (MN-040): one target-defs load + one records batch per lookup field —
   * never per record. select ids are projected as labels so clients can
   * render without the target schema.
   */
  /** MN-043: evaluates formula fields after lookups resolve; select ids become labels in the value bag. */
  /**
   * #298 — the related records' value bags for every relation a formula
   * aggregates over, for the WHOLE page at once.
   *
   * The shape that matters is the query count: one pass per referenced RELATION,
   * never one per record. A page of 200 projects with `count({Issues})` issues
   * the same number of round trips as a page of 1 — mirroring attachLookups /
   * attachRollups, which already batch this way.
   *
   * Returns recordId → { relationApiName → related bags }, ready to hand to
   * `evaluateFormula`.
   */
  /**
   * #300 — the link sets for a batch of records, shaped exactly like the
   * relation chips a projected record carries.
   *
   * loadRelatedBags() reads its input off `record.values[relationApiName]`,
   * which only exists after projection. Materialization runs before any
   * projection, so this reads the same edges straight from `record_links` and
   * hands loadRelatedBags the shape it already understands — rather than a
   * second bag-loading implementation that would drift from the read path's
   * select-label and soft-delete rules.
   *
   * One query per relation for the whole batch, matching loadRelatedBags' own
   * "never one query per record" property.
   */
  private async relationChipsFromLinks(
    defs: FieldDef[],
    relationApiNames: Set<string>,
    recordIds: string[],
  ): Promise<ProjectedRecord[]> {
    const byId = new Map<string, Record<string, unknown>>();
    for (const id of recordIds) byId.set(id, {});
    for (const apiName of relationApiNames) {
      const relationDef = defs.find((d) => d.api_name === apiName && d.type === 'relation');
      if (!relationDef) continue;
      const relationId = relationDef.config['relation_id'] as string | undefined;
      if (!relationId) continue;
      const side = relationDef.config['side'] as 'a' | 'b';
      const myCol = side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
      const otherCol = side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;
      const links = await this.db
        .select({ mine: myCol, other: otherCol })
        .from(recordLinks)
        .where(and(eq(recordLinks.relationId, relationId), inArray(myCol, recordIds)));
      for (const link of links) {
        const values = byId.get(link.mine);
        if (!values) continue;
        const chips = (values[apiName] as Array<{ id: string }> | undefined) ?? [];
        chips.push({ id: link.other });
        values[apiName] = chips;
      }
    }
    return [...byId.entries()].map(
      ([id, values]) => ({ id, values }) as unknown as ProjectedRecord,
    );
  }

  /**
   * #300 — the relation api_names a set of formula defs aggregates over, walked
   * through intermediate formulas so `{Total} * 2` (where Total is itself
   * `sum({Issues.Estimate})`) is recognised as needing the same related data.
   */
  private relationRefsOf(formulaDefs: FieldDef[], byApiName: Map<string, FieldDef>): Set<string> {
    const out = new Set<string>();
    const seen = new Set<string>();
    const walk = (ast: FormulaNode | undefined) => {
      if (!ast) return;
      for (const apiName of formulaRefs(ast)) {
        const target = byApiName.get(apiName);
        if (!target) continue;
        if (target.type === 'relation') out.add(apiName);
        if (target.type === 'formula' && !seen.has(apiName)) {
          seen.add(apiName);
          walk(target.config['ast'] as FormulaNode | undefined);
        }
      }
    };
    for (const def of formulaDefs) walk(def.config['ast'] as FormulaNode | undefined);
    return out;
  }

  private async loadRelatedBags(
    projected: ProjectedRecord[],
    defs: FieldDef[],
    relationApiNames: Set<string>,
  ): Promise<Map<string, Record<string, Array<Record<string, unknown>>>>> {
    const out = new Map<string, Record<string, Array<Record<string, unknown>>>>();
    if (relationApiNames.size === 0 || projected.length === 0) return out;

    for (const apiName of relationApiNames) {
      const relationDef = defs.find((d) => d.api_name === apiName && d.type === 'relation');
      if (!relationDef) continue; // not a relation (or gone) — resolves to nothing

      // Every linked id on this page, deduplicated: two projects sharing an
      // issue read it once.
      const linkedIds = new Set<string>();
      for (const record of projected) {
        const chips = record.values[apiName] as Array<{ id: string }> | undefined;
        chips?.forEach((chip) => linkedIds.add(chip.id));
      }
      if (linkedIds.size === 0) continue;

      const relation = await this.db.query.relations.findFirst({
        where: eq(relations.id, relationDef.config['relation_id'] as string),
      });
      if (!relation) continue;
      const side = relationDef.config['side'] as 'a' | 'b';
      const targetDbId = side === 'a' ? relation.databaseBId : relation.databaseAId;
      const targetDefs = await this.fieldDefs(targetDbId);

      // Formulas compare select LABELS, not option ids — same rule the
      // own-record bag follows below, so `{Issues.State} = "Done"` means what it
      // looks like.
      const selectDefs = targetDefs.filter((d) => d.type === 'select' || d.type === 'workflow');
      const labelByOption = new Map<string, string>();
      if (selectDefs.length > 0) {
        const options = await this.db.query.selectOptions.findMany({
          where: inArray(
            selectOptions.fieldId,
            selectDefs.map((d) => d.id),
          ),
        });
        for (const option of options) labelByOption.set(option.id, option.label);
      }

      const rows = await this.db.query.records.findMany({
        where: and(inArray(records.id, [...linkedIds]), isNull(records.deletedAt)),
      });
      const bagById = new Map<string, Record<string, unknown>>();
      for (const row of rows) {
        const stored = row.values as Record<string, unknown>;
        const bag: Record<string, unknown> = {};
        for (const def of targetDefs) {
          // `records.values` is keyed by FIELD ID; formulas address api_names.
          if (def.type === 'title') {
            bag[def.api_name] = row.title ?? null;
            continue;
          }
          let value = stored[def.id];
          if ((def.type === 'select' || def.type === 'workflow') && typeof value === 'string') {
            value = labelByOption.get(value) ?? value;
          }
          bag[def.api_name] = value ?? null;
        }
        bag['number'] = row.number ?? null;
        bagById.set(row.id, bag);
      }

      for (const record of projected) {
        const chips = record.values[apiName] as Array<{ id: string }> | undefined;
        if (!chips?.length) continue;
        // Soft-deleted targets simply drop out — the same way a dangling
        // reference resolves to nothing everywhere else.
        const bags = chips
          .map((chip) => bagById.get(chip.id))
          .filter((b): b is Record<string, unknown> => Boolean(b));
        const existing = out.get(record.id) ?? {};
        existing[apiName] = bags;
        out.set(record.id, existing);
      }
    }
    return out;
  }

  /**
   * #571 — surfaces an ai field's PERSISTED value for display, read straight
   * from `computed_values` (never computed here). Unlike attachRollups/
   * attachFormulas, which recompute fresh on every read and treat
   * `computed_values` as a secondary sort/filter shadow copy, an ai field has
   * no "compute fresh" option at read time — that would be an LLM call per
   * page view, which the ticket forbids. Runs BEFORE attachFormulas so a
   * formula referencing an ai field sees its value the same way it already
   * sees a rollup's (record.values[api_name], populated by an earlier pass).
   */
  private attachAiFields(projected: ProjectedRecord[], defs: FieldDef[]): ProjectedRecord[] {
    const aiDefs = defs.filter((d) => d.type === 'ai');
    if (aiDefs.length === 0 || projected.length === 0) return projected;
    for (const record of projected) {
      const computed = record.computed_values ?? {};
      for (const def of aiDefs) {
        const value = computed[def.id];
        if (value !== undefined) record.values[def.api_name] = value;
      }
    }
    return projected;
  }

  /**
   * Ticket #1314: formulas never fail the page. A cell whose evaluation throws is null (attachFormulasUnguarded), and so is
   * every cell of a formula whose page-level inputs (select labels, related records) could not be loaded.
   */
  private async attachFormulas(
    projected: ProjectedRecord[],
    defs: FieldDef[],
  ): Promise<ProjectedRecord[]> {
    try {
      return await this.attachFormulasUnguarded(projected, defs);
    } catch (err) {
      for (const def of defs) {
        if (def.type !== 'formula' || !def.config['ast']) continue;
        this.computedFailures.report(def, err);
        nullCells(projected, def.api_name);
      }
      return projected;
    }
  }

  private async attachFormulasUnguarded(
    projected: ProjectedRecord[],
    defs: FieldDef[],
  ): Promise<ProjectedRecord[]> {
    const formulaDefs = defs.filter((d) => d.type === 'formula' && (d.config['ast'] as unknown));
    if (formulaDefs.length === 0 || projected.length === 0) return projected;

    // Formulas compare select LABELS, not option ids.
    const selectDefs = defs.filter((d) => d.type === 'select' || d.type === 'workflow');
    const labelByOption = new Map<string, string>();
    if (selectDefs.length > 0) {
      const options = await this.db.query.selectOptions.findMany({
        where: inArray(
          selectOptions.fieldId,
          selectDefs.map((d) => d.id),
        ),
      });
      for (const option of options) labelByOption.set(option.id, option.label);
    }

    // Topological order so formula-over-formula chains resolve (save-time cap = 5).
    const ordered = orderFormulasByDependency(formulaDefs);

    /*
     * #298 — collect every relation the page's formulas aggregate over, then
     * load them ONCE for the whole page before the per-record loop below. Doing
     * it inside that loop would be one query per record per relation, which is
     * the thing the AC forbids.
     */
    const relationApiNames = new Set<string>();
    const relationDefApiNames = new Set(
      defs.filter((d) => d.type === 'relation').map((d) => d.api_name),
    );
    for (const def of ordered) {
      for (const ref of formulaRefs(def.config['ast'] as FormulaNode)) {
        if (relationDefApiNames.has(ref)) relationApiNames.add(ref);
      }
    }
    const relatedByRecord = await this.loadRelatedBags(projected, defs, relationApiNames);

    for (const record of projected) {
      const bag: Record<string, unknown> = { name: record.title };
      for (const def of defs) {
        // MN-129: the title lives in a column, not `values` — feed it under its own
        // api_name so name templates (`{Name}`, #130) resolve instead of clobbering
        // to null. Same for the #id below.
        if (def.type === 'title') {
          bag[def.api_name] = record.title ?? null;
          continue;
        }
        let value = record.values[def.api_name];
        if ((def.type === 'select' || def.type === 'workflow') && typeof value === 'string') {
          value = labelByOption.get(value) ?? value;
        }
        bag[def.api_name] = value ?? null;
      }
      // MN-129: the record's public #id lives in a column, not `values` — surface
      // it under both system handles so `{Number}`/`{ID}` resolve in formulas.
      bag.number = record.number ?? null;
      bag.id = record.number ?? null;
      const related = relatedByRecord.get(record.id);
      for (const def of ordered) {
        try {
          const result = evaluateFormula(def.config['ast'] as FormulaNode, bag, related);
          record.values[def.api_name] = result ?? null;
          bag[def.api_name] = result ?? null;
        } catch (err) {
          this.computedFailures.report(def, err);
          record.values[def.api_name] = null;
        }
      }
    }
    return projected;
  }

  /**
   * MN-260: persists formula values into `computed_values` so fieldExpr()/the
   * keyset-cursor ORDER BY can sort by them like any stored field, reusing
   * that machinery unchanged instead of a second (offset) pagination mode.
   *
   * Deliberately narrower than attachFormulas(): only formulas that pass
   * formulaDependsOnlyOnOwnRecord are computed here, straight off `row.values`
   * — no lookup resolution, no related-record query. A formula that reaches
   * into a LOOKUP, or across a RELATION (#298's `count({Issues})`), would freeze
   * against a related record we don't have in hand at this record's own write
   * time; it's simply not written here and stays excluded from SORTABLE, rather
   * than materializing a value that's wrong from the start.
   *
   * ROLLUPS are the exception and are deliberately included (MN-267): they have
   * an invalidation subscriber that recomputes them when a related record or a
   * link set changes, so their materialized value does not go stale. This
   * comment used to say "lookup or rollup"; that stopped being true when MN-267
   * landed, and the code has been correct since.
   *
   * Runs as a small follow-up transaction after the record's own write commits
   * — the displayed value (attachFormulas, called on every read) is untouched
   * and always fresh; this only feeds the persisted sort key.
   */
  private async materializeFormulas(defs: FieldDef[], rows: RecordRow[]): Promise<void> {
    const byApiName = new Map(defs.map((d) => [d.api_name, d]));
    const formulaDefs = defs.filter(
      (d) =>
        d.type === 'formula' &&
        (d.config['ast'] as unknown) &&
        formulaDependsOnlyOnOwnRecord(d, byApiName),
    );
    if (formulaDefs.length === 0 || rows.length === 0) return;

    const ordered = orderFormulasByDependency(formulaDefs);
    const labelByOption = new Map<string, string>();
    /*
     * Ticket #1319 — the inputs are loaded behind the shared guard. When they cannot be loaded, every formula of this batch is
     * stored as null (reported once per field) instead of the failure leaving the previous materialized value in place and the write
     * path to swallow it silently; the same choice the read path makes for a page whose formula inputs fail to load.
     */
    let relatedByRecord = new Map<string, Record<string, Array<Record<string, unknown>>>>();
    let inputsFailed = false;
    try {
      const selectDefs = defs.filter((d) => d.type === 'select' || d.type === 'workflow');
      if (selectDefs.length > 0) {
        const options = await this.db.query.selectOptions.findMany({
          where: inArray(
            selectOptions.fieldId,
            selectDefs.map((d) => d.id),
          ),
        });
        for (const option of options) labelByOption.set(option.id, option.label);
      }

      /*
       * #300: the related records a relation aggregate reduces over. Loaded ONCE
       * for the whole batch, through the same loader the read path uses, so a
       * materialized `count({Issues})` and the value printed in the cell are
       * computed from identical data.
       *
       * This is what makes materializing a cross-record formula defensible at all.
       * #298 deliberately refused to: a value frozen at this record's own write
       * time is stale the moment a linked record changes. It is safe now for the
       * same reason a rollup's is — invalidateRollupsForChange recomputes it when
       * the related record or the link set changes.
       */
      const relationApiNames = this.relationRefsOf(formulaDefs, byApiName);
      if (relationApiNames.size > 0) {
        const chips = await this.relationChipsFromLinks(
          defs,
          relationApiNames,
          rows.map((r) => r.id),
        );
        relatedByRecord = await this.loadRelatedBags(chips, defs, relationApiNames);
      }
    } catch (err) {
      inputsFailed = true;
      for (const def of ordered) this.computedFailures.report(def, err);
    }

    await this.db.transaction(async (tx) => {
      for (const row of rows) {
        const stored = row.values as Record<string, unknown>;
        // MN-267: a rollup field is never in `values` (it's purely computed) — its
        // materialized value lives in `computed_values`, written independently by
        // recomputeRollupsForRelationField. Reading it from there (rather than the
        // always-undefined `values` lookup below) is what makes a formula-over-rollup
        // safe to materialize at all now that formulaDependsOnlyOnOwnRecord allows it.
        const computed = row.computedValues as Record<string, unknown>;
        const bag: Record<string, unknown> = { name: row.title };
        for (const def of defs) {
          if (def.type === 'title') {
            bag[def.api_name] = row.title ?? null; // MN-129: title from its column, not `values`
            continue;
          }
          let value: unknown = def.type === 'rollup' ? computed[def.id] : stored[def.id];
          if ((def.type === 'select' || def.type === 'workflow') && typeof value === 'string') {
            value = labelByOption.get(value) ?? value;
          }
          bag[def.api_name] = value ?? null;
        }
        // MN-129: same as attachFormulas — the #id column feeds `{Number}`/`{ID}`.
        bag.number = row.number ?? null;
        bag.id = row.number ?? null;
        const patch: Record<string, unknown> = {};
        for (const def of ordered) {
          if (inputsFailed) {
            patch[def.id] = null;
            continue;
          }
          try {
            const result = evaluateFormula(
              def.config['ast'] as FormulaNode,
              bag,
              relatedByRecord.get(row.id),
            );
            patch[def.id] = result ?? null;
            bag[def.api_name] = result ?? null;
          } catch (err) {
            this.computedFailures.report(def, err);
            patch[def.id] = null;
          }
        }
        // MN-267: merge (jsonb `||`), never a full replace — recomputeRollupsForRelationField
        // writes into this SAME column independently (a rollup and a formula can both
        // materialize for the same record without racing to clobber each other's keys).
        await tx
          .update(records)
          .set({
            computedValues: sql`${records.computedValues} || ${JSON.stringify(patch)}::jsonb`,
          })
          .where(eq(records.id, row.id));
      }
    });
  }

  /**
   * MN-260: backfill for a single just-created (or just-edited) formula field
   * across every existing record in its database — without this, sorting by a
   * brand-new formula field would leave every pre-existing record's sort value
   * null until that record happened to be written again. Only runs when the
   * field itself qualifies (formulaDependsOnlyOnOwnRecord); a no-op otherwise.
   * Chunked to avoid holding thousands of rows in memory at once.
   */
  async materializeFormulaFieldForAllRecords(databaseId: string, fieldId: string): Promise<void> {
    const defs = await this.fieldDefs(databaseId);
    const def = defs.find((d) => d.id === fieldId);
    if (!def || def.type !== 'formula') return;
    const CHUNK = 500;
    let cursor: string | null = null;
    for (;;) {
      const conditions = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
      if (cursor) conditions.push(gt(records.id, cursor));
      const chunk: RecordRow[] = await this.db.query.records.findMany({
        where: and(...conditions),
        orderBy: [asc(records.id)],
        limit: CHUNK,
      });
      if (chunk.length === 0) break;
      await this.materializeFormulas(defs, chunk);
      cursor = chunk[chunk.length - 1]!.id;
      if (chunk.length < CHUNK) break;
    }
  }

  /**
   * MN-130: the title field iff it's in computed-name mode with a compiled
   * template. When present, `records.title` is always derived (never the
   * user-supplied title) — see computeTitle / the create+update write paths.
   */
  private computedTitleDef(defs: FieldDef[]): FieldDef | null {
    const titleDef = defs.find((d) => d.type === 'title');
    if (!titleDef) return null;
    if ((titleDef.config['name_mode'] as string | undefined) !== 'computed') return null;
    if (!titleDef.config['ast']) return null;
    return titleDef;
  }

  /** Option-id → label map for a database's select fields (formula/title templates
   *  compare against the visible LABEL, not the stored option id). */
  private async loadSelectLabels(defs: FieldDef[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const selectDefs = defs.filter((d) => d.type === 'select' || d.type === 'workflow');
    if (selectDefs.length === 0) return map;
    const options = await this.db.query.selectOptions.findMany({
      where: inArray(
        selectOptions.fieldId,
        selectDefs.map((d) => d.id),
      ),
    });
    for (const option of options) map.set(option.id, option.label);
    return map;
  }

  /**
   * MN-130: evaluate a computed-name template for one record and return the
   * string to store in `records.title`. `valuesById` is the record's field-id-
   * keyed `values` (the same shape materializeFormulas reads). `number` is the
   * record's already-allocated public #id, so a `{Number}`/#id template resolves
   * post-allocation. Never blank: an empty/whitespace result falls back to
   * `#<number>` so a record is never nameless.
   */
  private computeTitle(
    titleDef: FieldDef,
    defs: FieldDef[],
    valuesById: Record<string, unknown>,
    number: number | null,
    labelByOption: Map<string, string>,
    crossRecordByApiName?: Map<string, unknown>,
  ): string {
    const bag: Record<string, unknown> = {};
    for (const def of defs) {
      if (def.type === 'title') {
        bag[def.api_name] = null; // a {Name} self-ref is rejected at compile; never read here
        continue;
      }
      // #132: lookup/rollup/relation are cross-record — their value isn't in this
      // record's own `values`. A computed name may reference a lookup/rollup (its
      // related-record value is materialized ONTO this record); when resolved it
      // arrives via crossRecordByApiName (reactive recompute / read path).
      // Otherwise (own-record write path, or an unresolved ref) it's null. Direct
      // relation traversal is rejected at compile (#132), so relation stays null.
      if (def.type === 'lookup' || def.type === 'rollup' || def.type === 'relation') {
        bag[def.api_name] = crossRecordByApiName?.get(def.api_name) ?? null;
        continue;
      }
      let value: unknown = valuesById[def.id];
      if ((def.type === 'select' || def.type === 'workflow') && typeof value === 'string') {
        value = labelByOption.get(value) ?? value;
      }
      bag[def.api_name] = value ?? null;
    }
    bag.name = null;
    bag.number = number ?? null;
    bag.id = number ?? null;
    let result: unknown;
    try {
      result = evaluateFormula(titleDef.config['ast'] as FormulaNode, bag);
    } catch {
      result = null;
    }
    const text = result == null ? '' : String(result).trim();
    if (text.length > 0) return text;
    return number != null ? `#${number}` : '';
  }

  /**
   * #884 — `computeTitle`, twice: the FULL title (what is stored in `title`) and the LOCAL one a narrowed reader sees
   * (`titleLocal`): the same template with every lookup/rollup it references shown as "—", because those are exactly the
   * inputs that carry another database's data, which the reader may not be allowed to read. `titleLocal` is null when
   * the template references no lookup/rollup (then the full title already contains nothing cross-record).
   * Own-record inputs stay in the local title: if the record is readable, its own fields are.
   */
  private computeTitlePair(
    titleDef: FieldDef,
    defs: FieldDef[],
    valuesById: Record<string, unknown>,
    number: number | null,
    labelByOption: Map<string, string>,
    crossRecordByApiName?: Map<string, unknown>,
  ): { title: string; titleLocal: string | null } {
    const title = this.computeTitle(titleDef, defs, valuesById, number, labelByOption, crossRecordByApiName);
    if (!this.titleReferencesCrossRecord(titleDef, defs)) return { title, titleLocal: null };
    const redacted = new Map<string, unknown>();
    for (const d of defs) if (d.type === 'lookup' || d.type === 'rollup') redacted.set(d.api_name, '—');
    return { title, titleLocal: this.computeTitle(titleDef, defs, valuesById, number, labelByOption, redacted) };
  }

  /**
   * MN-130: recompute every record's title for a database whose title field just
   * switched to (or changed its) computed-name template. Chunked to bound memory
   * on large databases; skips rows whose title is already correct. A no-op when
   * the title field isn't in computed mode.
   */
  async recomputeTitlesForAllRecords(databaseId: string): Promise<void> {
    const defs = await this.fieldDefs(databaseId);
    const titleDef = this.computedTitleDef(defs);
    if (!titleDef) return;
    const labelByOption = await this.loadSelectLabels(defs);
    const CHUNK = 500;
    let cursor: string | null = null;
    for (;;) {
      const conditions = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
      if (cursor) conditions.push(gt(records.id, cursor));
      const chunk: RecordRow[] = await this.db.query.records.findMany({
        where: and(...conditions),
        orderBy: [asc(records.id)],
        limit: CHUNK,
      });
      if (chunk.length === 0) break;
      await this.db.transaction(async (tx) => {
        for (const row of chunk) {
          const { title, titleLocal } = this.computeTitlePair(
            titleDef,
            defs,
            row.values as Record<string, unknown>,
            row.number,
            labelByOption,
          );
          if (title !== row.title || titleLocal !== row.titleLocal) {
            await tx.update(records).set({ title, titleLocal }).where(eq(records.id, row.id));
          }
        }
      });
      cursor = chunk[chunk.length - 1]!.id;
      if (chunk.length < CHUNK) break;
    }
  }

  /**
   * #132: does this computed title's template reference a cross-record
   * lookup/rollup field? Own-record-only names (#130) never do, so their titles
   * are fully materialized synchronously in the write paths and need no reactive
   * pass — this gate keeps recomputeTitlesForRecords a fast no-op for them.
   */
  private titleReferencesCrossRecord(titleDef: FieldDef, defs: FieldDef[]): boolean {
    const byApi = new Map(defs.map((d) => [d.api_name, d]));
    return formulaRefs(titleDef.config['ast'] as FormulaNode).some((ref) => {
      const target = byApi.get(ref);
      return !!target && (target.type === 'lookup' || target.type === 'rollup');
    });
  }

  /**
   * #884 — one-off catch-up for rows written before `title_local` existed: every record of a database whose computed
   * title references a lookup/rollup and whose local title is still NULL gets it computed (through the same recompute the
   * reactive path uses, so the full title is refreshed alongside). Until a row is reached, a narrowed reader sees
   * `#<number>` for it, never the full title. Idempotent; safe to re-run.
   */
  async backfillLocalTitles(): Promise<{ databases: number; records: number }> {
    const computed = await this.db
      .select({ databaseId: fields.databaseId })
      .from(fields)
      .where(and(eq(fields.type, 'title'), isNull(fields.deletedAt), sql`${fields.config}->>'name_mode' = 'computed'`));
    let touched = 0;
    let dbCount = 0;
    for (const { databaseId } of computed) {
      const defs = await this.fieldDefs(databaseId);
      const titleDef = this.computedTitleDef(defs);
      if (!titleDef || !this.titleReferencesCrossRecord(titleDef, defs)) continue;
      const ids = (
        await this.db
          .select({ id: records.id })
          .from(records)
          .where(and(eq(records.databaseId, databaseId), isNull(records.deletedAt), isNull(records.titleLocal)))
      ).map((r) => r.id);
      if (ids.length === 0) continue;
      await this.recomputeTitlesForRecords(databaseId, ids);
      dbCount += 1;
      touched += ids.length;
    }
    return { databases: dbCount, records: touched };
  }

  /**
   * #132: the reactive half of cross-record computed names — recompute
   * `records.title` for a bounded set of records whose computed name references
   * a lookup/rollup, after the RELATED record (or a link edge) changed. Hung off
   * the SAME MN-267 invalidation path as rollup materialization
   * (invalidateRollupsForChange), so a name that depends on another record's
   * value refreshes LIVE without the dependent record being re-saved.
   *
   * Resolves the lookup/rollup values fresh through attachLinks (the read-time
   * resolver, always current) rather than trusting anything persisted, then
   * writes back only titles that actually changed. A no-op unless the database's
   * title is in computed mode AND references a cross-record field. Chunked and
   * always invoked fire-and-forget by the subscriber, exactly like
   * recomputeRollupsForRelationField.
   */
  async recomputeTitlesForRecords(databaseId: string, recordIds: string[]): Promise<void> {
    if (recordIds.length === 0) return;
    const defs = await this.fieldDefs(databaseId);
    const titleDef = this.computedTitleDef(defs);
    if (!titleDef || !this.titleReferencesCrossRecord(titleDef, defs)) return;
    const labelByOption = await this.loadSelectLabels(defs);
    const crossRecordDefs = defs.filter((d) => d.type === 'lookup' || d.type === 'rollup');
    const CHUNK = 500;
    for (let i = 0; i < recordIds.length; i += CHUNK) {
      const chunkIds = recordIds.slice(i, i + CHUNK);
      const rows: RecordRow[] = await this.db.query.records.findMany({
        where: and(
          eq(records.databaseId, databaseId),
          inArray(records.id, chunkIds),
          isNull(records.deletedAt),
        ),
      });
      if (rows.length === 0) continue;
      // attachLinks resolves relation chips → lookups → rollups (read-time, fresh),
      // giving each record its current cross-record values keyed by api_name.
      const projected = await this.attachLinks(
        rows.map((r) => this.project(r, defs)),
        defs,
      );
      const projectedById = new Map(projected.map((p) => [p.id, p]));
      await this.db.transaction(async (tx) => {
        for (const row of rows) {
          const p = projectedById.get(row.id);
          if (!p) continue;
          const crossRecord = new Map<string, unknown>();
          for (const def of crossRecordDefs)
            crossRecord.set(def.api_name, p.values[def.api_name] ?? null);
          const { title, titleLocal } = this.computeTitlePair(
            titleDef,
            defs,
            row.values as Record<string, unknown>,
            row.number,
            labelByOption,
            crossRecord,
          );
          if (title !== row.title || titleLocal !== row.titleLocal) {
            await tx.update(records).set({ title, titleLocal }).where(eq(records.id, row.id));
          }
        }
      });
    }
  }

  /**
   * MN-267: the cross-record half of rollup materialization. `attachRollups()`
   * (above) is read-time only — this is the genuinely new piece: given a
   * database, ONE of its relation fields, and a bounded set of record ids on
   * that database, recomputes every rollup field configured to read through
   * that relation field for exactly those records, and persists into
   * `computed_values` (merged, never a full replace — see materializeFormulas).
   *
   * Two callers feed this, both via RollupInvalidationSubscriber:
   *  - a RELATED record's own field changed (invalidateRollupsForChange case a)
   *  - this relation's link membership changed (case b, using writeLinks'
   *    precise before∪after ids — see DomainEvent.linkedRelations)
   *
   * Chunked (CHUNK) so a highly-connected relation's fan-out is bounded per
   * round trip — this method itself is always invoked fire-and-forget by the
   * subscriber, never awaited by the write that triggered the change, so the
   * chunking bounds memory/transaction size rather than request latency.
   *
   * Also re-materializes any formula that (transitively) depends on one of
   * these rollups, for the SAME chunk — otherwise a formula-over-rollup's
   * sort value would only ever refresh the next time that record happened to
   * be written directly, defeating the point of lifting
   * formulaDependsOnlyOnOwnRecord's rollup exclusion.
   */
  async recomputeRollupsForRelationField(
    databaseId: string,
    relationFieldId: string,
    recordIds: string[],
  ): Promise<void> {
    if (recordIds.length === 0) return;
    const defs = await this.fieldDefs(databaseId);
    const onThisRelation = defs.filter(
      (d) => d.type === 'rollup' && d.config['relation_field_id'] === relationFieldId,
    );
    const rollupDefs = onThisRelation.filter((d) => !isPickOneOp(d.config['op']));
    /*
     * #300: first/last rollups ARE materialized now. #286 shipped them read-time
     * only, which is why they could not be sorted or filtered — computed_values
     * was read through one numeric cast, and a pick-one value can be text, a
     * date, or a record chip.
     *
     * They travel the same invalidation path as the numeric ones (this method),
     * so a materialized winner cannot go stale: whatever change made the winner
     * change — an edit to a linked record, or a link added/removed — is exactly
     * what calls in here. What is stored is a SCALAR sort key, not the rich
     * value; the read path still returns the chip.
     */
    const pickOneDefs = onThisRelation.filter((d) => isPickOneOp(d.config['op']));
    /*
     * #300: this is also the link-change entry point for formula relation
     * aggregates, which need no rollup field to exist at all. Returning early on
     * "no rollups" left a database whose only cross-record field is a formula
     * with nothing recomputing it when a link was added or removed — the exact
     * staleness this ticket removes.
     */
    const hasFormulas = defs.some((d) => d.type === 'formula' && (d.config['ast'] as unknown));
    if (rollupDefs.length === 0 && pickOneDefs.length === 0 && !hasFormulas) return;

    const CHUNK = 500;
    for (let i = 0; i < recordIds.length; i += CHUNK) {
      const chunk = recordIds.slice(i, i + CHUNK);
      /*
       * #897 — compute AND persist under one per-record lock. This used to read the aggregate, then write it in a LATER transaction
       * with nothing ordering two recomputes of the same record: one that had read an older state could write last and leave a
       * stale materialized value (the sort key). Now the read happens only once the lock is held, so whichever recompute holds it
       * reads state at least as new as the change that triggered it, and the last writer is always the newest reader. Locks are
       * taken in sorted id order so two overlapping chunks cannot deadlock. Still fire-and-forget for the write that triggered it.
       *
       * EVERY read in here goes through `tx`, the connection that holds the lock: the compute helpers used to read through `this.db`, a
       * SECOND pool connection, so N concurrent recomputes held N connections inside their transactions and each waited for another
       * one. On the default 10-connection pool that deadlocks the API (Vera's rig: 40 parallel child PATCHes left GET /me timing out).
       * One recompute, one connection.
       */
      await this.db.transaction(async (tx) => {
        for (const recordId of [...chunk].sort()) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'rollup:' + recordId}, 0))`);
        }
        const patchByRecord = new Map<string, Record<string, unknown>>();
        /*
         * Ticket #1319 — each rollup is computed in its OWN savepoint, behind the shared computed-field guard. A rollup that cannot be
         * computed (a stored filter the engine rejects, a field it names that is gone) used to throw out of this transaction: every
         * healthy rollup of the same chunk kept the value it had before, the formulas over them were never re-materialized, and, for a
         * database error, Postgres had aborted the transaction so nothing after it could run anyway. Now the failing rollup's cell is
         * CLEARED (null: a stale number that looks right is worse than an empty cell, and a sort or filter would use it), the failure is
         * logged once per field, and every other field of the chunk is computed and written as usual.
         */
        for (const def of rollupDefs) {
          const outcome = await computeCellGuarded(this.computedFailures, def, () =>
            tx.transaction((sp) => this.computeRollupValuesForChunk(def, defs, chunk, sp as unknown as Db)),
          );
          for (const recordId of chunk) {
            const patch = patchByRecord.get(recordId) ?? {};
            patch[def.id] = !outcome.ok
              ? null
              : outcome.value.has(recordId)
                ? outcome.value.get(recordId)
                : def.config['op'] === 'count' || def.config['op'] === 'collect'
                  ? 0
                  : null;
            patchByRecord.set(recordId, patch);
          }
        }
        for (const def of pickOneDefs) {
          const outcome = await computeCellGuarded(this.computedFailures, def, () =>
            tx.transaction((sp) => this.computePickOneKeysForChunk(def, defs, chunk, sp as unknown as Db)),
          );
          for (const recordId of chunk) {
            const patch = patchByRecord.get(recordId) ?? {};
            // No winner is null — never 0. A pick-one has no "count" reading, and
            // 0 would sort as a real value below every genuine one.
            patch[def.id] = outcome.ok ? (outcome.value.get(recordId) ?? null) : null;
            patchByRecord.set(recordId, patch);
          }
        }
        for (const [recordId, patch] of patchByRecord) {
          await tx
            .update(records)
            .set({
              computedValues: sql`${records.computedValues} || ${JSON.stringify(patch)}::jsonb`,
            })
            .where(eq(records.id, recordId));
        }
      });
      if (defs.some((d) => d.type === 'formula')) {
        const freshRows = await this.db.query.records.findMany({
          where: inArray(records.id, chunk),
        });
        await this.materializeFormulas(defs, freshRows).catch(() => undefined);
      }
    }
  }

  /**
   * One grouped aggregate query per rollup field per chunk — never N+1 per record.
   *
   * MN-295: an optional `filter` on the rollup config is compiled (SAME
   * query-compiler.compileFilter as attachRollups/saved views) against the
   * RELATED database's fields and joined into the innerJoin's ON clause below,
   * so filtered-out related records never enter the aggregate — for `count`
   * as much as for sum/avg/min/max, which is why the relation lookup that used
   * to happen only in the non-count branch now happens up front whenever a
   * filter is present.
   */
  private async computeRollupValuesForChunk(
    def: FieldDef,
    defs: FieldDef[],
    recordIds: string[],
    reader: Db = this.db,
  ): Promise<Map<string, number | null>> {
    const op = def.config['op'] as 'count' | 'sum' | 'avg' | 'min' | 'max' | 'collect';
    const relationDef = defs.find((d) => d.id === def.config['relation_field_id']);
    const result = new Map<string, number | null>();
    if (!relationDef || relationDef.type !== 'relation') return result; // dangling — resolves to nothing, same as attachRollups

    const side = relationDef.config['side'] as 'a' | 'b';
    const relationId = relationDef.config['relation_id'] as string;
    const myCol = side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
    const otherCol = side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;

    const targetApiName = def.config['target_field_api_name'] as string | undefined | null;
    const filterNode = activeFilter(def.config['filter'] as FilterNode | undefined);

    let filterSql: SQL | undefined;
    let targetDefs: FieldDef[] | undefined;
    if (targetApiName || filterNode) {
      const relation = await reader.query.relations.findFirst({
        where: eq(relations.id, relationId),
      });
      if (!relation) return result;
      const targetDbId = side === 'a' ? relation.databaseBId : relation.databaseAId;
      targetDefs = await this.fieldDefs(targetDbId, reader);
      if (filterNode) {
        const ctx: CompilerContext = {
          defs: new Map(targetDefs.map((d) => [d.api_name, d])),
          currentUserId: '', // rollup filters may not reference "me" (validated at field-create time)
        };
        filterSql = compileFilter(filterNode, ctx);
      }
    }

    if (op === 'count') {
      const rows = await reader
        .select({ mine: myCol, n: sql<number>`count(*)` })
        .from(recordLinks)
        .innerJoin(records, and(eq(records.id, otherCol), isNull(records.deletedAt), filterSql))
        .where(and(eq(recordLinks.relationId, relationId), inArray(myCol, recordIds)))
        .groupBy(myCol);
      for (const r of rows) result.set(r.mine, Number(r.n));
      return result;
    }

    if (op === 'collect') {
      // #234 — the materialized value is the TOTAL attachment count across
      // every matching related record, not the rich list `attachCollectRollup`
      // resolves at read time (mirrors first/last: a scalar SORT KEY here, the
      // rich value only at read time). Unlike pick-one's sort key this is a
      // real, meaningful number — "which project has the most files" is a
      // sensible sort — so it needs no separate value_type discriminator: it
      // flows through the SAME generic numeric cast every other rollup already
      // gets in query-compiler.fieldExpr, and 0 (not null) for no matches is
      // what makes is_empty/not_empty read correctly.
      //
      // KNOWN GAP, shared with pick-one's sort key against an attachment
      // target: recompute here only runs off a LINK/field-change domain event
      // (RollupInvalidationSubscriber). Uploading/removing a file on an
      // ALREADY-linked related record writes straight to the DB
      // (attachments.service.ts) with no domain event at all, so this count
      // goes stale until something else re-links or re-materializes it. The
      // READ-time rich list (attachCollectRollup) is unaffected — it always
      // re-queries live. Fixing attachment writes to emit the domain event is
      // a broader, separate concern (it would also fix the identical gap for
      // pick-one), not scoped into this ticket.
      if (!targetApiName || !targetDefs) return result;
      const targetFieldId = targetDefs.find((d) => d.api_name === targetApiName)?.id;
      if (!targetFieldId) return result;
      const rows = await reader
        .select({
          mine: myCol,
          n: sql<number>`coalesce(sum(jsonb_array_length(${records.values}->${targetFieldId})), 0)`,
        })
        .from(recordLinks)
        .innerJoin(
          records,
          and(
            eq(records.id, otherCol),
            isNull(records.deletedAt),
            sql`jsonb_typeof(${records.values}->${targetFieldId}) = 'array'`,
            filterSql,
          ),
        )
        .where(and(eq(recordLinks.relationId, relationId), inArray(myCol, recordIds)))
        .groupBy(myCol);
      for (const r of rows) result.set(r.mine, Number(r.n));
      return result;
    }

    if (!targetApiName || !targetDefs) return result;
    const targetDef = targetDefs.find((d) => d.api_name === targetApiName);
    const targetFieldId = targetDef?.id;
    if (!targetFieldId) return result;
    // ticket #1200: a formula target is read from `computed_values` (where materializeFormulas writes it), every
    // other aggregate target from `values`. One column choice feeds both the cast and the typeof guard below, so the
    // two cannot disagree about where the number lives.
    const targetBag = targetDef.type === 'formula' ? records.computedValues : records.values;

    const numExpr = sql`((${targetBag}->>${targetFieldId})::numeric)`;
    const aggExpr =
      op === 'sum'
        ? sql<number>`sum(${numExpr})`
        : op === 'avg'
          ? sql<number>`avg(${numExpr})`
          : op === 'min'
            ? sql<number>`min(${numExpr})`
            : sql<number>`max(${numExpr})`;

    const rows = await reader
      .select({ mine: myCol, v: aggExpr })
      .from(recordLinks)
      .innerJoin(
        records,
        and(
          eq(records.id, otherCol),
          isNull(records.deletedAt),
          sql`jsonb_typeof(${targetBag}->${targetFieldId}) = 'number'`,
          filterSql,
        ),
      )
      .where(and(eq(recordLinks.relationId, relationId), inArray(myCol, recordIds)))
      .groupBy(myCol);
    for (const r of rows) result.set(r.mine, r.v === null ? null : Number(r.v));
    return result;
  }

  /**
   * #300 — the pick-one winner's SORT KEY for a chunk of parent records.
   *
   * The write-side twin of attachPickOneRollup. It resolves the winner by the
   * same rules — same pickOneRow, same rollupFieldValue, same option labels,
   * same optional filter — because two implementations of "which linked record
   * wins" would eventually disagree, and a sort that disagrees with the value
   * printed in the cell is worse than no sort at all.
   *
   * It differs in exactly one respect: the read path already has each parent's
   * relation chips in hand, while this runs before any projection, so the links
   * are read from `record_links` directly. One query for the whole chunk.
   */
  private async computePickOneKeysForChunk(
    def: FieldDef,
    defs: FieldDef[],
    recordIds: string[],
    reader: Db = this.db,
  ): Promise<Map<string, string | number | boolean | null>> {
    const result = new Map<string, string | number | boolean | null>();
    const op = def.config['op'];
    if (!isPickOneOp(op)) return result;
    const relationDef = defs.find((d) => d.id === def.config['relation_field_id']);
    if (!relationDef || relationDef.type !== 'relation') return result; // dangling
    const orderByApiName = def.config['order_by_field_api_name'] as string | undefined | null;
    if (!orderByApiName) return result; // config invariant, enforced at field-create time
    const targetApiName = def.config['target_field_api_name'] as string | undefined | null;
    const filterNode = activeFilter(def.config['filter'] as FilterNode | undefined);

    const side = relationDef.config['side'] as 'a' | 'b';
    const relation = await reader.query.relations.findFirst({
      where: eq(relations.id, relationDef.config['relation_id'] as string),
    });
    if (!relation) return result;
    const targetDbId = side === 'a' ? relation.databaseBId : relation.databaseAId;
    const storedDefs = await this.fieldDefs(targetDbId, reader);
    // #351 overlay, same as the read path — ordering by the public #id is the
    // headline case and `number` has no stored fields row.
    const targetDefs = [...storedDefs, ...systemFieldDefsFor(storedDefs.map((d) => d.api_name))];
    const orderByDef = targetDefs.find((d) => d.api_name === orderByApiName);
    if (!orderByDef) return result; // ordering field deleted — no defensible winner
    const targetDef = targetApiName
      ? targetDefs.find((d) => d.api_name === targetApiName)
      : undefined;
    if (targetApiName && !targetDef) return result;

    const labelledDefs = [orderByDef, targetDef].filter(
      (d): d is FieldDef => !!d && ['select', 'workflow', 'multi_select'].includes(d.type),
    );
    const optionLabels = new Map<string, string>();
    if (labelledDefs.length > 0) {
      const options = await reader.query.selectOptions.findMany({
        where: inArray(
          selectOptions.fieldId,
          labelledDefs.map((d) => d.id),
        ),
      });
      for (const option of options) optionLabels.set(option.id, option.label);
    }

    const myCol = side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
    const otherCol = side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;
    const links = await reader
      .select({ mine: myCol, other: otherCol })
      .from(recordLinks)
      .where(and(eq(recordLinks.relationId, relation.id), inArray(myCol, recordIds)));
    if (links.length === 0) return result;

    let filterSql: SQL | undefined;
    if (filterNode) {
      const ctx: CompilerContext = {
        defs: new Map(targetDefs.map((d) => [d.api_name, d])),
        currentUserId: '', // rollup filters may not reference "me" (validated at field-create time)
      };
      filterSql = compileFilter(filterNode, ctx);
    }
    const targetRows = await this.fetchRollupTargetRows(reader, [...new Set(links.map((l) => l.other))], filterSql);
    const rowById = new Map(targetRows.map((row) => [row.id, row]));

    const candidatesByParent = new Map<string, Array<(typeof targetRows)[number]>>();
    for (const link of links) {
      // A link whose row is missing here was filtered out or deleted — both mean
      // "not a candidate", exactly as on the read path.
      const row = rowById.get(link.other);
      if (!row) continue;
      const list = candidatesByParent.get(link.mine) ?? [];
      list.push(row);
      candidatesByParent.set(link.mine, list);
    }

    for (const [parentId, candidates] of candidatesByParent) {
      const winner = pickOneRow(candidates, op, (row) =>
        rollupFieldValue(row, orderByDef, optionLabels),
      );
      if (!winner) continue;
      const value = targetDef
        ? rollupFieldValue(winner, targetDef, optionLabels)
        : { id: winner.id, title: winner.title, number: winner.number, database_id: targetDbId };
      result.set(parentId, pickOneSortKey(value));
    }
    return result;
  }

  /**
   * MN-267: backfill for a newly-created rollup field across every existing
   * record on its database — mirrors materializeFormulaFieldForAllRecords'
   * reasoning exactly (without this, sorting by a brand-new rollup field
   * would show every pre-existing record as null until its relation next
   * changed). Chunked to avoid holding thousands of ids in memory at once.
   */
  async recomputeRollupFieldForAllRecords(databaseId: string, fieldId: string): Promise<void> {
    const defs = await this.fieldDefs(databaseId);
    const def = defs.find((d) => d.id === fieldId);
    if (!def || def.type !== 'rollup') return;
    const relationFieldId = def.config['relation_field_id'] as string | undefined;
    if (!relationFieldId) return;
    const CHUNK = 500;
    let cursor: string | null = null;
    for (;;) {
      const conditions = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
      if (cursor) conditions.push(gt(records.id, cursor));
      const chunk = await this.db.query.records.findMany({
        where: and(...conditions),
        orderBy: [asc(records.id)],
        limit: CHUNK,
        columns: { id: true },
      });
      if (chunk.length === 0) break;
      await this.recomputeRollupsForRelationField(
        databaseId,
        relationFieldId,
        chunk.map((r) => r.id),
      );
      cursor = chunk[chunk.length - 1]!.id;
      if (chunk.length < CHUNK) break;
    }
  }

  /**
   * MN-267: the reverse-lookup entry point RollupInvalidationSubscriber calls
   * for every record_created/record_updated domain event. Two independent,
   * additive cascades — a change can trigger either, both, or neither:
   *
   *  (a) `changedFieldIds` — a plain field on `recordId` changed. Walks every
   *      relation where `databaseId` participates, and for each one whose
   *      OTHER side has a rollup reading through the reverse relation field
   *      (a `count` rollup always qualifies — it cares about link membership,
   *      not field values; sum/avg/min/max only if the changed field is its
   *      target OR — MN-295 — referenced by its filter, since a filtered
   *      aggregate's result can flip when a filtered-on field changes even
   *      with no link change), recomputes that rollup for whichever
   *      other-side records are CURRENTLY linked to `recordId`.
   *  (b) `linkedRelations` — this record's own relation link-set changed.
   *      Uses writeLinks()'s precise before∪after ids (never reconstructed
   *      from record_links after the fact, so an unlink is never missed) to
   *      recompute both this record's own rollup through the field that
   *      changed, and the affected other-side records' rollup through the
   *      relation's reverse field (`relations.fieldAId`/`fieldBId` — the
   *      relation row already carries both sides' field ids directly, no
   *      extra field-table lookup needed).
   *
   * Always called fire-and-forget from the subscriber (bus-isolated, and
   * wrapped again there) — never lets a recompute failure surface on the
   * write that triggered it.
   */
  async invalidateRollupsForChange(event: {
    databaseId: string;
    recordId: string;
    changedFieldIds?: string[];
    /** #132: this record's title changed — a lookup/rollup targeting the title
     * (target_field_api_name = the title field's api_name) must invalidate too. */
    titleChanged?: boolean;
    linkedRelations?: Array<{
      relationId: string;
      fieldId: string;
      otherDatabaseId: string;
      otherRecordIds: string[];
    }>;
  }): Promise<void> {
    if (event.changedFieldIds?.length || event.titleChanged) {
      // target_field_api_name (rollup config) is an api_name; changedFieldIds are
      // field ids (Object.keys(diff) in update()) — resolve ids to api_names on
      // THIS database once, up front, so the per-relation filter below compares
      // like with like instead of an id against a name that never matches.
      const myDefs = await this.fieldDefs(event.databaseId);
      const idToApiName = new Map(myDefs.map((d) => [d.id, d.api_name]));
      const changedApiNames = new Set(
        (event.changedFieldIds ?? [])
          .map((id) => idToApiName.get(id))
          .filter((n): n is string => !!n),
      );
      // #132: a title change surfaces as the title field's api_name (e.g. `name`)
      // so a cross-record name that looks up this record's TITLE recomputes. This
      // can't false-cascade a rollup — a rollup's target is a number field, never
      // the title — so it's safe to fold into the same set.
      if (event.titleChanged) {
        const titleApiName = myDefs.find((d) => d.type === 'title')?.api_name;
        if (titleApiName) changedApiNames.add(titleApiName);
      }
      const rels = await this.db.query.relations.findMany({
        where: or(
          eq(relations.databaseAId, event.databaseId),
          eq(relations.databaseBId, event.databaseId),
        ),
      });
      for (const rel of rels) {
        /*
         * Ticket #1319 — one relation's cascade (a parent database whose cascade fails for a reason outside any one field: a lock or
         * connection error, a computed name that cannot be built) must not stop the cascade into the OTHER parents of this write. A
         * rollup that cannot be computed no longer reaches here at all (recomputeRollupsForRelationField clears it behind the shared
         * guard); this catches whatever else is left, once per relation, with ids only.
         */
        try {
          const mySide: 'a' | 'b' = rel.databaseAId === event.databaseId ? 'a' : 'b';
          const otherDbId = mySide === 'a' ? rel.databaseBId : rel.databaseAId;
          const reverseFieldId = mySide === 'a' ? rel.fieldBId : rel.fieldAId;
          const otherDefs = await this.fieldDefs(otherDbId);
          const relevantRollups = otherDefs.filter((d) => {
            if (d.type !== 'rollup' || d.config['relation_field_id'] !== reverseFieldId) return false;
            if (d.config['op'] === 'count') return true; // link-membership rollup — safe (if redundant) to always recompute
            if (changedApiNames.has(d.config['target_field_api_name'] as string)) return true;
            /*
             * ticket #1200: a rollup over a FORMULA names the formula as its target, but a write only ever lists the
             * fields that were typed into (qty, price) — never the formula that depends on them. Matching on the target's
             * name would therefore never fire, and a quote's total would go stale the moment a line's quantity changed.
             * So any change to a record whose database holds that formula can move the sum. Coarse on purpose, for the
             * reason formulaAggregateAffected below is: a formula can read several fields and an under-matching filter
             * leaves a wrong number on screen, which is the failure this exists to prevent.
             */
            if (myDefs.some((x) => x.type === 'formula' && x.api_name === d.config['target_field_api_name'])) return true;
            // MN-295: a filtered sum/avg/min/max also needs recompute when the
            // changed field is one the filter reads, not just the target field.
            const filterNode = activeFilter(d.config['filter'] as FilterNode | undefined);
            if (!filterNode) return false;
            return [...filterReferencedFields(filterNode)].some((f) => changedApiNames.has(f));
          });
          // #132: the other side's computed name may depend on this change too —
          // either through a rollup we're about to recompute, or through a lookup
          // that reads the very field that changed. Compute this alongside the
          // rollup set so a single linked-ids fetch feeds both cascades.
          const otherTitleDef = this.computedTitleDef(otherDefs);
          const titleAffected =
            !!otherTitleDef &&
            this.titleAffectedByRelatedChange(
              otherTitleDef,
              otherDefs,
              reverseFieldId,
              changedApiNames,
              relevantRollups,
            );
          /*
           * #300: a formula relation aggregate on the OTHER side reads this
           * record through the reverse field, so a change here can move it just
           * as it moves a rollup. Without this the materialized sort key would
           * only refresh the next time that record happened to be written — which
           * is precisely the staleness #298 refused to accept.
           *
           * Deliberately coarse: any formula aggregating over this relation is
           * recomputed, without checking WHICH related field the formula reads.
           * A rollup names one target field so it can be precise; a formula can
           * read several fields plus a condition over several more, and a filter
           * that under-matches leaves a wrong number on screen — the failure this
           * whole ticket exists to prevent. Over-recomputing is bounded by the
           * same chunked fan-out and costs a query.
           */
          const formulaAggregateAffected = otherDefs.some(
            (d) =>
              d.type === 'formula' &&
              (d.config['ast'] as unknown) &&
              [...this.relationRefsOf([d], new Map(otherDefs.map((x) => [x.api_name, x])))].some(
                (apiName) => otherDefs.find((x) => x.api_name === apiName)?.id === reverseFieldId,
              ),
          );
          if (relevantRollups.length === 0 && !titleAffected && !formulaAggregateAffected) continue;

          const myCol = mySide === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
          const otherCol = mySide === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;
          const links = await this.db
            .select({ other: otherCol })
            .from(recordLinks)
            .where(and(eq(recordLinks.relationId, rel.id), eq(myCol, event.recordId)));
          const otherIds = links.map((l) => l.other);
          if (otherIds.length === 0) continue;
          if (relevantRollups.length > 0)
            await this.recomputeRollupsForRelationField(otherDbId, reverseFieldId, otherIds);
          if (titleAffected) await this.recomputeTitlesForRecords(otherDbId, otherIds);
          // #300: recomputeRollupsForRelationField re-materializes formulas as its
          // last step, so this only needs to run when it did NOT run at all.
          if (formulaAggregateAffected && relevantRollups.length === 0) {
            const freshRows = await this.db.query.records.findMany({
              where: inArray(records.id, otherIds),
            });
            await this.materializeFormulas(otherDefs, freshRows).catch(() => undefined);
          }
        } catch (err) {
          this.computedFailures.reportStep(rel.id, 'rollup cascade for relation', err);
        }
      }
    }

    for (const link of event.linkedRelations ?? []) {
      try {
        await this.recomputeRollupsForRelationField(event.databaseId, link.fieldId, [event.recordId]);
        // #132: this record's OWN link-set changed, so its computed name (if it
        // references a lookup/rollup through this relation) may have changed too —
        // recompute it alongside its own rollup.
        await this.recomputeTitlesForRecords(event.databaseId, [event.recordId]);
        if (link.otherRecordIds.length === 0) continue;
        const relation = await this.db.query.relations.findFirst({
          where: eq(relations.id, link.relationId),
        });
        if (!relation) continue;
        const reverseFieldId =
          relation.fieldAId === link.fieldId ? relation.fieldBId : relation.fieldAId;
        await this.recomputeRollupsForRelationField(
          link.otherDatabaseId,
          reverseFieldId,
          link.otherRecordIds,
        );
        // #132: and the other side's names, if THEY look back through the reverse field.
        await this.recomputeTitlesForRecords(link.otherDatabaseId, link.otherRecordIds);
      } catch (err) {
        this.computedFailures.reportStep(link.relationId, 'rollup cascade for linked relation', err);
      }
    }
  }

  /**
   * #132: is `otherDb`'s computed name affected by a related record's field
   * change coming through `reverseFieldId`? Either (a) the name references a
   * rollup we're already recomputing for this change, or (b) it references a
   * lookup that reads through this relation whose target field is one that
   * changed. Anything else is not a false cascade to trigger.
   */
  private titleAffectedByRelatedChange(
    titleDef: FieldDef,
    defs: FieldDef[],
    reverseFieldId: string,
    changedApiNames: Set<string>,
    relevantRollups: FieldDef[],
  ): boolean {
    const refs = new Set(formulaRefs(titleDef.config['ast'] as FormulaNode));
    if (relevantRollups.some((r) => refs.has(r.api_name))) return true;
    const byApi = new Map(defs.map((d) => [d.api_name, d]));
    for (const ref of refs) {
      const target = byApi.get(ref);
      if (
        target?.type === 'lookup' &&
        target.config['relation_field_id'] === reverseFieldId &&
        changedApiNames.has(target.config['target_field_api_name'] as string)
      ) {
        return true;
      }
    }
    return false;
  }

  private async attachLookups(
    projected: ProjectedRecord[],
    defs: FieldDef[],
  ): Promise<ProjectedRecord[]> {
    const lookupDefs = defs.filter((d) => d.type === 'lookup');
    if (lookupDefs.length === 0 || projected.length === 0) return projected;

    for (const def of lookupDefs) {
      try {
      const relationDef = defs.find((d) => d.id === def.config['relation_field_id']);
      if (!relationDef || relationDef.type !== 'relation') continue; // dangling — resolve to nothing
      const side = relationDef.config['side'] as 'a' | 'b';
      const relation = await this.db.query.relations.findFirst({
        where: eq(relations.id, relationDef.config['relation_id'] as string),
      });
      if (!relation) continue;
      const targetDbId = side === 'a' ? relation.databaseBId : relation.databaseAId;
      const single = relation.cardinality === 'one_to_many' && side === 'a';

      const targetDefs = await this.fieldDefs(targetDbId);
      const targetDef = targetDefs.find((d) => d.api_name === def.config['target_field_api_name']);
      if (!targetDef) continue;

      const optionLabels = new Map<string, string>();
      if (targetDef.type === 'select' || targetDef.type === 'multi_select') {
        const options = await this.db.query.selectOptions.findMany({
          where: eq(selectOptions.fieldId, targetDef.id),
        });
        for (const option of options) optionLabels.set(option.id, option.label);
      }

      const linkedIds = new Set<string>();
      for (const record of projected) {
        const chips = record.values[relationDef.api_name] as Array<{ id: string }> | undefined;
        chips?.forEach((chip) => linkedIds.add(chip.id));
      }
      if (linkedIds.size === 0) continue;

      const targetRows = await this.fetchRollupTargetRows(this.db, [...linkedIds]);
      const valueOf = (row: (typeof targetRows)[number]): unknown => {
        if (targetDef.type === 'title') return row.title;
        const raw = (row.values as Record<string, unknown>)[targetDef.id];
        if (raw === undefined || raw === null) return null;
        if (targetDef.type === 'select') return optionLabels.get(raw as string) ?? null;
        if (targetDef.type === 'multi_select') {
          return (raw as string[]).map((id) => optionLabels.get(id)).filter(Boolean);
        }
        return raw;
      };
      const byId = new Map(targetRows.map((row) => [row.id, valueOf(row)]));

      for (const record of projected) {
        const chips = record.values[relationDef.api_name] as Array<{ id: string }> | undefined;
        if (!chips?.length) continue;
        const resolved = chips
          .map((chip) => byId.get(chip.id))
          .filter((v) => v !== undefined && v !== null);
        record.values[def.api_name] = single ? (resolved[0] ?? null) : resolved;
      }
      } catch (err) {
        this.computedFailures.report(def, err);
        nullCells(projected, def.api_name);
      }
    }
    return projected;
  }

  /** Active members of a workspace, for resolving a person by id / email / name. */
  private async userDirectory(workspaceId: string) {
    const rows = await this.db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(memberships)
      .innerJoin(user, eq(user.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, 'active')));
    return rows;
  }

  /**
   * MN-118: resolve people written to a user field.
   *
   * The validator accepted ANY string as a user id, so `assignee: "Ievgen"` was
   * stored verbatim and echoed back as success — the UI then rendered "(unknown)".
   * Silent corruption with a success receipt is the worst failure mode for an
   * agent-first product: an agent that verifies its own write by reading the echo
   * reports success.
   *
   * So a person may be written by id, email or display name, and anything that
   * doesn't resolve to exactly one active member throws — the raw string is never
   * stored. Runs before validation, so the validator still only ever sees ids.
   *
   * #1069 — the candidate list in the error is for a signed-in caller (an agent's next turn fixes itself from it).
   * An anonymous write (`actorId` null: a public form submit, its inline create, a portal recipient's edit) gets
   * the error without it — otherwise any visitor read every member's name and email out of one bad submit, where
   * the form definition deliberately hands out id + name only.
   *
   * #1334 — the same holds for a caller with partial access: a guest, or a credential bound to specific spaces or
   * databases (the access guard runs that as role 'guest', see WorkspaceAccessGuard). It is told the person was not
   * found, without the list. The list stays for a full member (admin/member session, unbound token) and for internal
   * writers that pass no membership. What a write ACCEPTS is unchanged for everyone.
   */
  private async resolveUserInputs(
    workspaceId: string,
    defs: FieldDef[],
    input: Record<string, unknown>,
    actorId: string | null,
    membership?: Membership,
  ): Promise<Record<string, unknown>> {
    const userKeys = Object.keys(input).filter(
      (k) => defs.find((d) => d.api_name === k)?.type === 'user',
    );
    if (userKeys.length === 0) return input;

    const directory = await this.userDirectory(workspaceId);
    const byId = new Map(directory.map((u) => [u.id, u]));
    const byEmail = new Map(directory.map((u) => [u.email.toLowerCase(), u]));
    const byName = new Map<string, Array<{ id: string; name: string }>>();
    for (const u of directory) {
      const key = (u.name ?? '').trim().toLowerCase();
      if (!key) continue;
      byName.set(key, [...(byName.get(key) ?? []), u]);
    }

    const resolveOne = (raw: unknown, apiName: string): string => {
      if (typeof raw !== 'string' || !raw.trim()) {
        throw new UnprocessableEntityException({
          message: 'Record values validation failed',
          details: [{ path: `values.${apiName}`, message: 'expected a user id, email or name' }],
        });
      }
      const value = raw.trim();
      if (byId.has(value)) return value;
      const email = byEmail.get(value.toLowerCase());
      if (email) return email.id;
      const named = byName.get(value.toLowerCase()) ?? [];
      if (named.length === 1) return named[0]!.id;

      // Name the candidates: the agent's next turn should be able to fix itself. Only to a full member: never to an
      // anonymous caller (#1069), a guest or a bound credential (#1334).
      const listCandidates = actorId !== null && membership?.role !== 'guest';
      const who = listCandidates ? ` Members: ${directory.map((u) => `${u.name} <${u.email}>`).join(', ')}` : '';
      throw new UnprocessableEntityException({
        message: 'Record values validation failed',
        details: [
          {
            path: `values.${apiName}`,
            message:
              named.length > 1
                ? `"${value}" matches ${named.length} people — use their email or id.${who}`
                : `no member "${value}" — use a user id, email, or exact name.${who}`,
          },
        ],
      });
    };

    const out = { ...input };
    for (const key of userKeys) {
      const raw = out[key];
      if (raw === null) continue; // explicit clear
      out[key] = Array.isArray(raw)
        ? [...new Set(raw.map((v) => resolveOne(v, key)))]
        : resolveOne(raw, key);
    }
    return out;
  }

  private validateOrThrow(defs: FieldDef[], input: Record<string, unknown>) {
    // MN-080: relations are accepted inline and written with the record, so a
    // seeding job doesn't need a second round-trip per record and never leaves a
    // record briefly unlinked.
    const result = validateRecordValues(defs, input, { relations: 'collect' });
    if (result.issues.length > 0) {
      throw new UnprocessableEntityException({
        message: 'Record values validation failed',
        details: result.issues,
      });
    }
    return result;
  }

  /**
   * #229 AC2/AC3 — every write path (UI edit, CSV import, REST, MCP) funnels
   * through create/createBatch/update, so one check here covers all of them.
   * This is the friendly, common-case guard: it runs before the transaction
   * opens and names the conflicting record in the same `details[]` shape
   * validateOrThrow uses. It is NOT the race-proof guarantee — two concurrent
   * writes can both pass this and both try to commit; FieldsService's partial
   * unique index is what actually stops that (AC5), and finishInsertOrThrow
   * below re-runs this same lookup after a 23505 to still name the record.
   */
  private async assertUniqueValuesOrThrow(
    databaseId: string,
    defs: FieldDef[],
    entries: Array<{ values: Record<string, unknown>; excludeRecordId?: string }>,
  ): Promise<void> {
    const uniqueFields = defs.filter((d) =>
      Boolean((d.config as Record<string, unknown>)['unique']),
    );
    if (uniqueFields.length === 0) return;
    for (const def of uniqueFields) {
      const normalize = (def.config as Record<string, unknown>)['unique_normalize'] !== false;
      for (const entry of entries) {
        const key = this.normalizedUniqueKey(entry.values[def.id], normalize);
        if (key === undefined) continue;
        const conflict = await this.findUniqueConflict(
          databaseId,
          def.id,
          key,
          normalize,
          entry.excludeRecordId,
        );
        if (conflict) throw this.uniqueConflictError(def, conflict);
      }
    }
  }

  /** Multiple empty/absent values are always permitted (#229 AC4) — only a real value can conflict. */
  private normalizedUniqueKey(raw: unknown, normalize: boolean): string | undefined {
    if (raw === null || raw === undefined || raw === '') return undefined;
    const key = normalize ? String(raw).trim().toLowerCase() : String(raw);
    return key === '' ? undefined : key;
  }

  private async findUniqueConflict(
    databaseId: string,
    fieldId: string,
    normalizedValue: string,
    normalize: boolean,
    excludeRecordId?: string,
  ): Promise<{ id: string; number: number | null; title: string } | undefined> {
    const expr = normalize
      ? sql`lower(trim(${records.values}->>${fieldId}))`
      : sql`${records.values}->>${fieldId}`;
    const row = await this.db.query.records.findFirst({
      where: and(
        eq(records.databaseId, databaseId),
        isNull(records.deletedAt),
        excludeRecordId ? sql`${records.id} != ${excludeRecordId}` : undefined,
        sql`${expr} = ${normalizedValue}`,
      ),
      columns: { id: true, number: true, title: true },
    });
    return row ?? undefined;
  }

  private uniqueConflictError(def: FieldDef, conflict: { number: number | null; title: string }) {
    return new ConflictException({
      message: 'Record values validation failed',
      details: [
        {
          path: `values.${def.api_name}`,
          message: `duplicate value — already used by record #${conflict.number} ("${conflict.title}")`,
        },
      ],
    });
  }

  /**
   * MN-080: turn `{ project: [3] | ['<uuid>'] }` into everything needed to write
   * record_links. Resolved and fully validated BEFORE the transaction opens, so a
   * bad target id fails the whole write instead of leaving an unlinked record.
   */
  private async planLinks(
    databaseId: string,
    defs: FieldDef[],
    links: Record<string, Array<string | number>>,
    /** #1070 — the caller; omitted by internal/system writers. See linkableTargets. */
    membership?: Membership,
    /** Ticket #1421 — who writes: a link into a read-only system database must come from its own writer (assertSystemWriter). */
    actorId: string | null = membership?.userId ?? null,
  ): Promise<LinkPlan[]> {
    const plans: LinkPlan[] = [];
    for (const [apiName, raw] of Object.entries(links)) {
      const def = defs.find((d) => d.api_name === apiName)!;
      const config = def.config as { relation_id?: string; side?: 'a' | 'b' };
      // #1070 — this database must be the relation's own side for this field, so
      // a relation_id naming some other database's (or tenant's) relation is
      // simply not found.
      const relation = config.relation_id
        ? await this.db.query.relations.findFirst({
            where: and(
              eq(relations.id, config.relation_id),
              eq(config.side === 'b' ? relations.databaseBId : relations.databaseAId, databaseId),
            ),
          })
        : undefined;
      if (!relation || !config.side) {
        throw new UnprocessableEntityException({
          message: 'Record values validation failed',
          details: [{ path: `values.${apiName}`, message: 'relation no longer exists' }],
        });
      }
      const side = config.side;
      const targetDatabaseId = side === 'a' ? relation.databaseBId : relation.databaseAId;
      // Ticket #1421 — nobody but its own writer moves links into or out of a read-only system database (the Members "Time off"
      // field): not a person, and not a public form, an import or a source writing with no membership.
      await this.access.assertSystemWriter([relation.databaseAId, relation.databaseBId], actorId);

      // Ids and public numbers both allowed; numbers are the friendly form. A JSON
      // payload (e.g. from create_record, where relations are written inline with
      // the rest of the record) may carry a public number as a numeric string like
      // "1" rather than a JS number — that's treated the same as the number 1, never
      // as a raw id lookup. Anything that is neither a real uuid nor a number/numeric
      // string is rejected here, by field and value, instead of reaching the uuid
      // column and failing as a raw Postgres syntax error the caller sees as an
      // opaque 500 (#278).
      const isNumericString = (v: string) => /^\d+$/.test(v.trim());
      const toNumber = (v: string | number) =>
        typeof v === 'number' ? v : Number.parseInt(v.trim(), 10);
      const invalid = raw.find(
        (v) =>
          !(
            typeof v === 'number' ||
            (typeof v === 'string' && (isNumericString(v) || UUID_RE.test(v.trim())))
          ),
      );
      if (invalid !== undefined) {
        throw new UnprocessableEntityException({
          message: 'Record values validation failed',
          details: [
            {
              path: `values.${apiName}`,
              message: `expected a record id or number, got ${JSON.stringify(invalid)}`,
            },
          ],
        });
      }
      const ids = raw.filter((v): v is string => typeof v === 'string' && !isNumericString(v));
      const numbers = raw
        .filter((v) => typeof v === 'number' || (typeof v === 'string' && isNumericString(v)))
        .map(toNumber);
      const candidates = raw.length
        ? await this.db.query.records.findMany({
            where: and(
              eq(records.databaseId, targetDatabaseId),
              isNull(records.deletedAt),
              numbers.length && ids.length
                ? or(inArray(records.id, ids), inArray(records.number, numbers))
                : numbers.length
                  ? inArray(records.number, numbers)
                  : inArray(records.id, ids),
            ),
            columns: { id: true, title: true, number: true },
          })
        : [];
      const found = membership ? await this.linkableTargets(membership, targetDatabaseId, candidates) : candidates;

      const targets: Array<{ id: string; title: string }> = [];
      for (const v of raw) {
        const numeric = typeof v === 'number' || (typeof v === 'string' && isNumericString(v));
        const hit = found.find((r) => (numeric ? r.number === toNumber(v) : r.id === v));
        if (!hit) {
          throw new UnprocessableEntityException({
            message: 'Record values validation failed',
            details: [
              {
                path: `values.${apiName}`,
                message: `no record "${v}" in the target database — links are not created`,
              },
            ],
          });
        }
        if (!targets.some((t) => t.id === hit.id)) targets.push({ id: hit.id, title: hit.title });
      }

      if (relation.cardinality === 'one_to_many' && side === 'a' && targets.length > 1) {
        throw new ConflictException(
          `"${apiName}" can link to only one target (one-to-many); got ${targets.length}`,
        );
      }
      plans.push({
        relationId: relation.id,
        side,
        apiName,
        fieldId: def.id,
        targetDatabaseId,
        targets,
      });
    }
    return plans;
  }

  /**
   * #1070 — #238 access-checked the target side of POST/PUT .../links, but
   * record create/update write links through planLinks, which checked nothing:
   * anyone who could write a record could link (and by trying ids/numbers,
   * enumerate) records of a database they hold no grant on. Narrowed to what the
   * caller can read — the database, or for a record-scoped guest the records it
   * names (same fallback attachLinks uses) — and a record outside that is
   * reported exactly like one that does not exist.
   */
  private async linkableTargets<T extends { id: string }>(
    membership: Membership,
    targetDatabaseId: string,
    candidates: T[],
  ): Promise<T[]> {
    if (candidates.length === 0) return candidates;
    const targetDb = await this.db.query.databases.findFirst({
      where: eq(databases.id, targetDatabaseId),
      columns: { id: true, spaceId: true },
    });
    if (!targetDb) return [];
    if ((await this.access.effectiveForDatabase(membership, targetDb)) !== null) return candidates;
    const scope = await this.access.visibleRecordIds(membership, targetDb);
    return scope ? candidates.filter((c) => scope.ids.has(c.id)) : [];
  }

  /**
   * Writes a plan's links inside an existing transaction. `replace` clears the
   * record's current targets first — an update naming a relation means "set it to
   * exactly this", the same semantics as PUT /links.
   *
   * MN-267: also returns, per plan, the before∪after set of other-side record ids —
   * captured HERE, before the replace-delete runs, because that's the only place an
   * unlinked id is still visible. This feeds RollupInvalidationSubscriber: a rollup
   * on either side of this relation may need to recompute for exactly these ids.
   */
  private async writeLinks(
    tx: Db,
    workspaceId: string,
    actorId: string | null,
    record: { id: string; title: string },
    plans: LinkPlan[],
    replace: boolean,
    source: ChangeSource = 'human',
  ): Promise<
    Array<{
      relationId: string;
      fieldId: string;
      otherDatabaseId: string;
      otherRecordIds: string[];
    }>
  > {
    const affected: Array<{
      relationId: string;
      fieldId: string;
      otherDatabaseId: string;
      otherRecordIds: string[];
    }> = [];
    for (const plan of plans) {
      const myCol = plan.side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
      const otherCol = plan.side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;
      let beforeIds: string[] = [];
      if (replace) {
        const existing = await tx
          .select({ other: otherCol })
          .from(recordLinks)
          .where(and(eq(recordLinks.relationId, plan.relationId), eq(myCol, record.id)));
        beforeIds = existing.map((r) => r.other);
        await tx
          .delete(recordLinks)
          .where(and(eq(recordLinks.relationId, plan.relationId), eq(myCol, record.id)));
      }
      if (plan.targets.length) {
        await tx
          .insert(recordLinks)
          .values(
            plan.targets.map((t) => ({
              relationId: plan.relationId,
              fromRecordId: plan.side === 'a' ? record.id : t.id,
              toRecordId: plan.side === 'a' ? t.id : record.id,
            })),
          )
          .onConflictDoNothing();
        await tx.insert(activityEvents).values(
          plan.targets.flatMap((target) => [
            {
              workspaceId,
              recordId: record.id,
              actorId,
              type: 'relation.linked',
              payload: { relation_id: plan.relationId, other: target },
              source,
            },
            {
              workspaceId,
              recordId: target.id,
              actorId,
              type: 'relation.linked',
              payload: {
                relation_id: plan.relationId,
                other: { id: record.id, title: record.title },
              },
              source,
            },
          ]),
        );
      }
      const otherIds = new Set([...beforeIds, ...plan.targets.map((t) => t.id)]);
      if (otherIds.size > 0) {
        affected.push({
          relationId: plan.relationId,
          fieldId: plan.fieldId,
          otherDatabaseId: plan.targetDatabaseId,
          otherRecordIds: [...otherIds],
        });
      }
    }
    return affected;
  }

  private async lastPosition(databaseId: string): Promise<string | null> {
    const [last] = await this.db
      .select({ position: records.position })
      .from(records)
      .where(eq(records.databaseId, databaseId))
      .orderBy(desc(records.position))
      .limit(1);
    return last?.position ?? null;
  }

  /**
   * ticket #1333 — keeps only the view-derived defaults that the SAME checks a caller's own values go through would accept.
   *
   * A default the server filled in must never turn a create the caller could make into a failure: a filter can name a member who
   * has since left, a record the caller cannot read, an option that was deleted, or a field marked unique. Each derived key is run
   * through user resolution, the value validator and (for a relation) the link planner with the caller's access, and is simply
   * dropped when any of them refuses it. The field then stays at its usual default and the match check reports it as unmet.
   */
  async creatableViewDefaults(
    workspaceId: string,
    databaseId: string,
    defs: FieldDef[],
    derived: Record<string, unknown>,
    actorId: string | null,
    membership?: Membership,
  ): Promise<Record<string, unknown>> {
    const kept: Record<string, unknown> = {};
    for (const [apiName, value] of Object.entries(derived)) {
      const def = defs.find((d) => d.api_name === apiName);
      if (!def || (def.config as Record<string, unknown>)['unique']) continue; // a second "New" would 409 on a unique value
      try {
        const resolved = await this.resolveUserInputs(workspaceId, defs, { [apiName]: value }, actorId);
        const checked = validateRecordValues(defs, resolved, { relations: 'collect' });
        if (checked.issues.length > 0) continue;
        if (checked.links) await this.planLinks(databaseId, defs, checked.links, membership, actorId);
        kept[apiName] = value;
      } catch {
        // refused: leave this field to its usual default
      }
    }
    return kept;
  }

  async create(
    workspaceId: string,
    databaseId: string,
    input: Record<string, unknown>,
    actorId: string | null,
    depth = 0,
    /** #481 — same contract as update()'s `source`: defaults to 'human' so a
     *  caller that hasn't been updated yet still succeeds, but every write
     *  site that KNOWS its real source should pass it explicitly. */
    source: ChangeSource = 'human',
    /** #541 — see createBatch's `options.agentId`/`agentName` doc. */
    agentId?: string,
    agentName?: string,
    /** #1070 — see createBatch's `options.membership`. */
    membership?: Membership,
  ): Promise<ProjectedRecord> {
    const [created] = await this.createBatch(workspaceId, databaseId, [input], actorId, depth, {
      source,
      agentId,
      agentName,
      membership,
    });
    return created!;
  }

  /**
   * #230 — match-or-create on a designated unique key. `keyField` must be
   * marked `unique` (#229); `input[keyField]` is the value looked up via the
   * SAME `findUniqueConflict` helper the ordinary create/update path already
   * uses to name a conflict, so "found" here means exactly what a 409 there
   * would have meant. A concurrent creation of the same key between the
   * lookup and the write below still 409s from create()/update()'s own
   * unique-index check (#229 AC5) rather than silently duplicating — this
   * method makes the common case a single call, it does not add a second
   * locking mechanism.
   */
  async upsert(
    workspaceId: string,
    databaseId: string,
    keyField: string,
    input: Record<string, unknown>,
    actorId: string,
    source: ChangeSource = 'human',
    agentId?: string,
    agentName?: string,
    /**
     * #230 — the automation create_record step's own "updates-or-skips per
     * config" AC needs a match to leave the existing record untouched rather
     * than always updating it. The REST/MCP upsert endpoint has no such
     * config surface and always wants 'update' (its whole point is
     * match-or-create-with-fresh-values), so this stays an optional trailing
     * param rather than a required one every caller must decide on.
     */
    onMatch: 'update' | 'skip' = 'update',
    /** #1070 — see createBatch's `options.membership`. */
    membership?: Membership,
  ): Promise<{ record: ProjectedRecord; created: boolean }> {
    const defs = await this.fieldDefs(databaseId);
    const def = defs.find((d) => d.api_name === keyField);
    if (!def) {
      throw new UnprocessableEntityException(`unknown field "${keyField}"`);
    }
    if (!(def.config as Record<string, unknown>)['unique']) {
      throw new UnprocessableEntityException(
        `field "${keyField}" is not marked unique — only a unique field (#229) can be used as an upsert key`,
      );
    }
    const normalize = (def.config as Record<string, unknown>)['unique_normalize'] !== false;
    const key = this.normalizedUniqueKey(input[keyField], normalize);
    if (key === undefined) {
      throw new UnprocessableEntityException(`upsert requires a non-empty value for "${keyField}"`);
    }
    const existing = await this.findUniqueConflict(databaseId, def.id, key, normalize);
    if (existing) {
      if (onMatch === 'skip') {
        const record = await this.get(databaseId, existing.id);
        return { record, created: false };
      }
      const record = await this.update(workspaceId, databaseId, existing.id, input, actorId, 0, source, agentId, agentName, membership);
      return { record, created: false };
    }
    const record = await this.create(workspaceId, databaseId, input, actorId, 0, source, agentId, agentName, membership);
    return { record, created: true };
  }

  /**
   * Duplicate a record (MN-074): scalar values + description document + the
   * record's single references and many-to-many links. Owned collections
   * (one_to_many where this record is the "one" side) are NOT copied — a child
   * can only have one parent, so we never reparent them. Title gets " (copy)".
   */
  async duplicate(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    actorId: string,
    source: ChangeSource = 'human',
    /** #1104 — see refuseIfAgentGated. */
    agentId?: string,
    /** #1334 — the caller's effective membership, passed on to create() so an unresolvable person copied from the source
     *  record is reported under the same candidate-list rule as a direct write. Omitted = an internal writer. */
    membership?: Membership,
  ): Promise<ProjectedRecord> {
    await this.refuseIfAgentGated(workspaceId, databaseId, 'create', source, agentId, 'Duplicating a record');
    // ticket #1401 — a duplicated trigger is bound to the same agent (its link is copied below, bypassing writeLinks), so it is a new binding
    // to that agent. (A duplicated AGENT is a new agent the copier manages, which stays open to anyone, as #1389 decided.)
    if ((await agentPackKind(this.db, databaseId)) === 'agent_triggers') {
      await this.assertMayManageAgentRecords(workspaceId, databaseId, [recordId], actorId);
    }
    const src = await this.get(databaseId, recordId);
    const defs = await this.fieldDefs(databaseId);
    const SKIP = new Set([
      'id',
      'relation',
      'lookup',
      'rollup',
      'formula',
      'button',
      'title',
      'created_at',
      'updated_at',
      'created_by',
    ]);
    const input: Record<string, unknown> = {
      name: `${(src.title ?? '').trim() || 'Untitled'} (copy)`,
    };
    for (const def of defs) {
      if (SKIP.has(def.type)) continue;
      const v = src.values[def.api_name];
      if (v !== undefined && v !== null) input[def.api_name] = v;
    }
    const created = await this.create(workspaceId, databaseId, input, actorId, 0, source, undefined, undefined, membership);

    // Copy links: single references (one_to_many side a) and many-to-many; skip owned collections.
    for (const def of defs.filter((d) => d.type === 'relation')) {
      const relation = await this.db.query.relations.findFirst({
        where: eq(relations.id, def.config['relation_id'] as string),
      });
      if (!relation) continue;
      const side = def.config['side'] as 'a' | 'b';
      if (relation.cardinality === 'one_to_many' && side === 'b') continue;
      if (side === 'a') {
        const rows = await this.db
          .select({ to: recordLinks.toRecordId })
          .from(recordLinks)
          .where(
            and(eq(recordLinks.relationId, relation.id), eq(recordLinks.fromRecordId, recordId)),
          );
        if (rows.length) {
          await this.db
            .insert(recordLinks)
            .values(
              rows.map((r) => ({
                relationId: relation.id,
                fromRecordId: created.id,
                toRecordId: r.to,
              })),
            )
            .onConflictDoNothing();
          // MN-287: duplicate() copies links via raw inserts (bypassing writeLinks()
          // entirely — the whole point is copying without re-running link resolution),
          // the same gap auto-link had before it emitted its own record_linked. Same
          // event shape RelationsService's addLinks emits: RollupInvalidationSubscriber
          // recomputes the new record's own rollup through this field AND (via the
          // relation's reverse field) every copied target's rollup.
          this.domainEvents.emit({
            type: 'record_linked',
            workspaceId,
            databaseId,
            recordId: created.id,
            relationFieldId: def.id,
            linkDirection: 'link', // #1139 — copying links is a pure link
            actorId,
            depth: 0,
            linkedRelations: [
              {
                relationId: relation.id,
                fieldId: def.id,
                otherDatabaseId: relation.databaseBId,
                otherRecordIds: rows.map((r) => r.to),
              },
            ],
          });
        }
      } else {
        const rows = await this.db
          .select({ from: recordLinks.fromRecordId })
          .from(recordLinks)
          .where(
            and(eq(recordLinks.relationId, relation.id), eq(recordLinks.toRecordId, recordId)),
          );
        if (rows.length) {
          await this.db
            .insert(recordLinks)
            .values(
              rows.map((r) => ({
                relationId: relation.id,
                fromRecordId: r.from,
                toRecordId: created.id,
              })),
            )
            .onConflictDoNothing();
          this.domainEvents.emit({
            type: 'record_linked',
            workspaceId,
            databaseId,
            recordId: created.id,
            relationFieldId: def.id,
            linkDirection: 'link', // #1139 — copying links is a pure link
            actorId,
            depth: 0,
            linkedRelations: [
              {
                relationId: relation.id,
                fieldId: def.id,
                otherDatabaseId: relation.databaseAId,
                otherRecordIds: rows.map((r) => r.from),
              },
            ],
          });
        }
      }
    }

    // Copy the description document, if any.
    const doc = await this.db.query.documents.findFirst({
      where: eq(documents.recordId, recordId),
    });
    if (doc?.content) {
      await this.db
        .insert(documents)
        .values({
          recordId: created.id,
          content: doc.content,
          contentText: doc.contentText,
          version: 1,
        });
    }

    // #599 — the source record's comment thread history, copied onto the new
    // record. A RAW insert, deliberately bypassing CommentsService.create():
    // that method re-runs mention validation/notification, and nobody
    // mentioned in the ORIGINAL thread should be pinged again just because
    // the record got duplicated — the mention already fired once, and this
    // is not new activity by the people it names. `authorId` is preserved
    // from the source comment (thread history, not attributed to whoever
    // duplicated the record); soft-deleted comments are not copied.
    const sourceComments = await this.db.query.comments.findMany({
      where: and(eq(comments.recordId, recordId), isNull(comments.deletedAt)),
      orderBy: [asc(comments.createdAt)],
    });
    if (sourceComments.length) {
      await this.db.insert(comments).values(
        sourceComments.map((c) => ({
          recordId: created.id,
          authorId: c.authorId,
          body: c.body,
          mentions: c.mentions,
          // #734 — this copies an EXISTING comment's history, so its
          // provenance is copied too, same as authorId above; it must not
          // read as posted by whoever triggered the duplicate.
          source: c.source,
          agentId: c.agentId,
          agentName: c.agentName,
          // #434 — without this, every copied comment silently defaults to
          // createdAt=now() (the column's own default), which is exactly
          // the "restamped to now" AC4 explicitly forbids: the original
          // chronological order between comments is lost the moment two or
          // more share (near enough) the same insert timestamp, since
          // list()'s own ordering has no secondary tiebreak. `editedAt` is
          // copied too — silently dropping "this was edited" would
          // misrepresent the carried comment's real history.
          createdAt: c.createdAt,
          editedAt: c.editedAt,
        })),
      );
    }
    // #434 AC6 — a system note stating how many comments were carried and
    // from which record, so a reader of the copy's thread is never left
    // thinking the conversation happened here. Inserted AFTER the carried
    // comments (and left to its own default createdAt = now), so it sorts
    // to the top under comments.service.ts's own newest-first ordering
    // without needing to know what "top" means on every rendering surface.
    // A second raw insert, same reasoning as the block above: this is not a
    // notification-worthy event on its own (nobody is @mentioned), and using
    // CommentsService.create() here would add a dependency RecordsService
    // does not otherwise have, for no behavior this ticket's AC asks for.
    if (sourceComments.length) {
      await this.db.insert(comments).values({
        recordId: created.id,
        authorId: actorId,
        body: [
          {
            type: 'text',
            text: `${sourceComments.length} comment${sourceComments.length === 1 ? '' : 's'} copied from #${src.number}`,
          },
        ] as CommentSegment[],
        mentions: [],
        // #1181: StoryOS's own note, not a person's comment: 'automation' keeps it out of every external mirror
        source: 'automation',
      });
    }

    // #599 — the source record's attachments (files), physically copied.
    // See AttachmentsService.duplicateAll's own doc comment for why this is
    // a real byte-for-byte storage copy rather than sharing storage keys.
    await this.attachmentsService.duplicateAll(workspaceId, recordId, created.id, actorId);

    return this.get(databaseId, created.id);
  }

  /**
   * #719 — an automation writes the values an admin typed into the rule, and what a person types for a select, workflow or multi-select
   * field is its LABEL ("Done"), not the option id storage holds. Resolve the labels to ids, by the same shared rule the MCP layer uses
   * (`@storyos/schemas` `resolveOptionLabels`). A value that is neither an id nor a label is refused HERE, naming the field and every
   * valid label, instead of reaching the validator as an anonymous "unknown option id". Ids pass through untouched.
   */
  async resolveSelectLabels(databaseId: string, values: Record<string, unknown>): Promise<Record<string, unknown>> {
    const keys = Object.keys(values);
    if (keys.length === 0) return values;
    const fieldRows = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt), inArray(fields.type, ['select', 'multi_select', 'workflow'])),
    });
    const wanted = fieldRows.filter((f) => keys.includes(f.apiName));
    if (wanted.length === 0) return values;
    const optionRows = await this.db.query.selectOptions.findMany({ where: inArray(selectOptions.fieldId, wanted.map((f) => f.id)) });
    const labelled: LabelledField[] = wanted.map((f) => ({
      apiName: f.apiName,
      displayName: f.displayName,
      type: f.type,
      options: optionRows.filter((o) => o.fieldId === f.id).sort((a, b) => a.position - b.position).map((o) => ({ id: o.id, label: o.label })),
    }));
    const { values: resolved, unresolved } = resolveOptionLabels(labelled, values);
    if (unresolved.length > 0) throw new UnprocessableEntityException(describeUnresolvedLabels(unresolved));
    return resolved;
  }

  /**
   * #1062 — a member (REST, MCP, batch, undo) may not write the Agent Runs fields the runtime owns. The check is in-memory
   * first, so a write that names none of those keys never costs a query. Identity is the is_system FLAG plus the fixed system key (#1063).
   */
  private async assertNotRuntimeOwned(databaseId: string, keys: string[]): Promise<void> {
    if (isAgentRuntimeWrite()) return;
    const hits = keys.filter((k) => RUNTIME_OWNED_RUN_FIELDS.includes(k));
    if (hits.length === 0) return;
    const [db] = await this.db
      .select({ isSystem: databases.isSystem, systemKey: databases.systemKey })
      .from(databases)
      .where(eq(databases.id, databaseId))
      .limit(1);
    if (db?.isSystem && db.systemKey === 'agent_runs') {
      throw new UnprocessableEntityException(
        `${hits.map((k) => `"${k}"`).join(', ')} on an agent run ${hits.length === 1 ? 'is' : 'are'} set by the agent runtime and cannot be written directly.`,
      );
    }
  }

  /**
   * ticket #1180 — the two settings a manager puts on an agent that runs on a Runner: `tools` (extra MCP tool names) and `model`.
   *  - WHO: never an agent. A write with source `agent` (a run credential, or any agent-origin token) to either field of an agent
   *    record is refused: an agent must not widen its own tool list or pick its own (more expensive) model. A person who may edit the
   *    Agents database may set them, the same bar as the agent's instructions.
   *  - WHAT: `tools` must be names in the live MCP registry, `model` a plain model name (no leading dash, no shell or flag characters).
   * The key check is in-memory first, so a write that names neither key never costs a query. Identity is the is_system FLAG plus the
   * fixed system key 'agents' (#1063), never the name: a person's own database with a `tools` field is not touched by this.
   * `values` is absent for a restore, where the values come from an old version: for an agent source that is refused outright.
   */
  private async assertAgentSettingsWritable(
    databaseId: string,
    keys: string[],
    source: ChangeSource,
    values?: Record<string, unknown>,
    /** True for an update or a restore of a record that exists. See `scopeKeys` below: only then are target_databases and scopes guarded. */
    existingRecord = false,
  ): Promise<void> {
    // ticket #1138: the monthly budget is the same kind of setting. An agent that could raise its own budget would have no budget.
    const budgetKeys = BUDGET_FIELD_NAMES.filter((k) => keys.includes(k));
    // ticket #1195: the spaces an agent works in are the same kind of setting. An agent that could widen its own spaces would have no scope.
    // Only target_spaces: target_databases is the agent's brief and is written with source 'agent' by pack/architect builds, so guarding it
    // here refused every pack install that has an agent (the four test-api shard failures on PR #1442).
    // ticket #1336: on an EXISTING agent record an agent may not rewrite target_databases or scopes either (an agent that can reach the Agents
    // database could otherwise widen its own reach). A CREATE keeps target_databases open for a source 'agent' caller, because pack and architect
    // builds create agents that way. An agent CREDENTIAL's create is held to "no wider than the creator" by assertAgentCreateWithinReach (ticket #1338).
    const scopeKeys = (existingRecord ? ['target_spaces', 'target_databases', 'scopes'] : ['target_spaces']).filter((k) => keys.includes(k));
    // A write a PERSON just approved (the approvals executor's one-shot marker, set only after it re-validated the staged write, and approving is
    // person-only, #859) is replayed with source 'agent' for provenance. It may carry target_databases/scopes: the rule is "an agent must not
    // widen its own scope", not "no scope change ever happens through an agent-sourced write". Every other guarded key keeps refusing it.
    const approvableKeys = ['target_databases', 'scopes'];
    const approvedByPerson = existingRecord && isApprovedAgentWrite() && scopeKeys.every((k) => approvableKeys.includes(k)) && !keys.includes('tools') && !keys.includes('model') && budgetKeys.length === 0;
    if (!keys.includes('tools') && !keys.includes('model') && budgetKeys.length === 0 && scopeKeys.length === 0) return;
    const [db] = await this.db.select({ isSystem: databases.isSystem, systemKey: databases.systemKey }).from(databases).where(eq(databases.id, databaseId)).limit(1);
    if (!db?.isSystem || db.systemKey !== 'agents') return;
    // ticket #1352: keyed on the credential the work ORIGINATED with, never on the `source` label alone. A path that writes under another label
    // (the CSV importer, a bulk job, an automation an agent's write set off) used to reach here as a non-agent and rewrite scopes unchecked.
    if ((source === 'agent' || this.originatingAgentCreator(source, undefined) !== null) && !approvedByPerson) {
      throw new ForbiddenException('An agent cannot change an agent\'s Tools, Model, budget, scopes or target spaces and databases: they are set by the person who manages the agent.');
    }
    const problems = validateAgentSettings({ tools: values?.['tools'], model: values?.['model'] });
    if (problems.length > 0) throw new UnprocessableEntityException(problems.map((p) => p.message).join(' '));
    for (const k of budgetKeys) {
      const problem = budgetWriteProblem(values?.[k]);
      if (problem) throw new UnprocessableEntityException(problem);
    }
  }

  /**
   * ticket #1352 — would an UPDATE of these fields on this database be refused because an AGENT credential is behind it? The message the
   * write itself would throw (a 403), or null. For dry runs and pre-commit checks that must say "refused" instead of previewing a success:
   * the guard is keyed on field names and the credential, so it can be asked before any row is written.
   */
  async agentUpdateRefusal(databaseId: string, keys: string[], source: ChangeSource = 'automation'): Promise<string | null> {
    try {
      await this.assertAgentSettingsWritable(databaseId, keys, source, undefined, true);
      return null;
    } catch (error) {
      if (error instanceof ForbiddenException) return error.message;
      return null; // a validation problem with the values is the write's to report, not this check's
    }
  }

  /**
   * ticket #1352 — the CREATE twin of `agentUpdateRefusal`: would creating a record from `input` be refused because an AGENT credential is
   * behind it? The message the write itself would throw (a 403), or null. Lets a copy's dry run say "refused" per record.
   */
  async agentCreateRefusal(workspaceId: string, databaseId: string, input: Record<string, unknown>, source: ChangeSource = 'automation'): Promise<string | null> {
    try {
      await this.assertAgentSettingsWritable(databaseId, Object.keys(input), source, input);
      await this.assertAgentCreateWithinReach(workspaceId, databaseId, [input], source, undefined);
      return null;
    } catch (error) {
      if (error instanceof ForbiddenException) return error.message;
      return null; // a validation problem with the values is the write's to report, not this check's
    }
  }

  /**
   * ticket #1389 — who may change an agent that EXISTS: a workspace admin, or the person who hired the agent (its record's creator, the same
   * "manager" `agent-identity.ts` resolves and the Runner assignment and wake-sources checks use). The Agents database is a system database
   * and cannot be restricted, so every member reaches it with creator access; without this rule any member could rewrite another person's
   * agent (its budget, scopes, model, tools, target databases, instructions, AI mode). Every field counts: an agent record IS the agent's
   * settings, and a list of "settings fields" would drift the day a field is added. Creating an agent (hiring one) is unchanged.
   *
   * Keyed on the ACTOR, the person every write is attributed to: an agent's own credential writes as its manager, so an agent can reach
   * only its own manager's agents (and is then held to `assertAgentSettingsWritable`). An anonymous write (a portal form) never may.
   * Returns the ids in `recordIds` the actor may NOT change: empty when every one is allowed or the database is not the Agents database.
   */
  async agentRecordsActorMayNotManage(workspaceId: string, databaseId: string, recordIds: string[], actorId: string | null): Promise<string[]> {
    // ticket #1401: the same rule now also covers the Agent Triggers database (a trigger bound to an agent is that agent's). See agent-manager.ts.
    return agentRecordsActorMayNotManage(this.db, workspaceId, databaseId, recordIds, actorId);
  }

  /** ticket #1389 — the 403 a write gets when `agentRecordsActorMayNotManage` names one of its records. */
  static readonly AGENT_MANAGER_ONLY = AGENT_MANAGER_ONLY;

  /** ticket #1401 — the 403 sentence for a refusal on this database: a change (the agent's settings, or its triggers) or a delete/restore. */
  async agentManagerOnlyMessage(databaseId: string, op: 'change' | 'remove' = 'change'): Promise<string> {
    return agentManagerOnlyMessage((await agentPackKind(this.db, databaseId)) ?? 'agents', op);
  }

  /**
   * ticket #1389 / #1401 — refuse (403) a change, or a delete/restore (`op` 'remove'), of any agent or trigger record the actor does not
   * manage. See `agentRecordsActorMayNotManage`.
   */
  private async assertMayManageAgentRecords(workspaceId: string, databaseId: string, recordIds: string[], actorId: string | null, op: 'change' | 'remove' = 'change'): Promise<void> {
    await assertMayManageAgentRecords(this.db, workspaceId, databaseId, recordIds, actorId, op);
  }

  /** ticket #1401 — a write that LINKS a trigger and an agent binds them: the far side must be managed too. See agent-manager.ts. */
  private async assertAgentLinkPlansManaged(workspaceId: string, databaseId: string, plans: LinkPlan[], actorId: string | null): Promise<void> {
    for (const plan of plans) {
      await assertAgentLinkTargetsManaged(this.db, workspaceId, databaseId, plan.targetDatabaseId, plan.targets.map((t) => t.id), actorId);
    }
  }

  /**
   * ticket #1338 / #1352 — the AGENT credential a write originated with, or null when it is a person's session or an internal build.
   * One resolution for both the create guard (assertAgentCreateWithinReach) and the update guard (assertAgentSettingsWritable), so
   * the two cannot drift. In order:
   *  1. a run executor acting as an agent (`asActingAgent`), else
   *  2. the request's own credential when it is an agent's (run credential, agent-bound token, agent-origin token), else
   *  3. the originating run credential an event or job carried (`currentEventOrigin`: an automation or a job an agent's write set off), else
   *  4. the agent id a direct caller passed with source 'agent'.
   * It never reads the per-path `source` label for anything but (4): an importer or a copy writes with 'automation' whatever started it.
   */
  private originatingAgentCreator(source: ChangeSource, agentIdParam: string | undefined): AgentCreator | null {
    const acting = currentActingAgent();
    const ambient = currentActor();
    const origin = currentEventOrigin();
    if (acting) return { agentId: acting.agentId, ceiling: null, resourceScope: undefined };
    if (ambient?.source === 'agent') return { agentId: ambient.agentId, ceiling: ambient.tokenScope ?? 'read', resourceScope: ambient.resourceScope ?? null };
    if (origin) return { agentId: origin.agentId, ceiling: null, resourceScope: undefined };
    if (source === 'agent' && agentIdParam) return { agentId: agentIdParam, ceiling: null, resourceScope: undefined };
    return null;
  }

  /**
   * ticket #1338 — a CREATE of an agent record by an AGENT credential may not mint an agent wider than the creator (see `agent-create-reach.ts`
   * for the rule). Who the creator is comes from the credential the work ORIGINATED with, never from the `source` label the write path
   * happens to use (an importer or a copy writes with 'automation' whatever started it) and never from a parameter a caller could leave off:
   *  1. a run executor acting as an agent (`asActingAgent`), else
   *  2. the request's own credential when it is an agent's (run credential, agent-bound token, agent-origin token), else
   *  3. the originating run credential an event or job carried (`currentEventOrigin`: an automation or a job an agent's write set off), else
   *  4. the agent id a direct caller passed with source 'agent'.
   * None of those = a person's session or an internal build (a pack install or an architect build run as the signed-in member and write
   * with source 'agent' for provenance): untouched, as before. The write a person approved (the approvals marker) is untouched too.
   * Called once per batch: the Agents-database lookup is only paid when an agent credential is behind the write.
   */
  private async assertAgentCreateWithinReach(workspaceId: string, databaseId: string, inputs: Array<Record<string, unknown>>, source: ChangeSource, agentIdParam: string | undefined): Promise<void> {
    if (isApprovedAgentWrite()) return;
    const creator = this.originatingAgentCreator(source, agentIdParam);
    if (!creator) return;
    const [db] = await this.db.select({ isSystem: databases.isSystem, systemKey: databases.systemKey }).from(databases).where(eq(databases.id, databaseId)).limit(1);
    if (!db?.isSystem || db.systemKey !== 'agents') return;
    for (const input of inputs) {
      await assertAgentCreateWithinReach(this.db, { workspaceId, agentsDatabaseId: databaseId, input, creator }, (message) => new ForbiddenException(message));
    }
  }

  /**
   * ticket #1324 follow-up - a trigger's `condition` written through the records API (the edit a person makes on the Agent Triggers database)
   * goes through the same gate as one created through `POST /agents/triggers`: it must be a valid filter, and it must COMPILE against the
   * binding's database. A write that cannot is a 422 here, not a trigger that silently fails closed later. Identity is the is_system flag
   * plus the fixed key 'agent_triggers' (#1063), never the name. Clearing it (empty) is allowed: that is removing the guard on purpose.
   * `bindingDatabaseId` is the database the binding watches: the record's own `database` value, or the stored one on an update.
   */
  private async assertTriggerConditionWritable(databaseId: string, input: Record<string, unknown>, actorId: string | null, storedBindingDatabase?: () => Promise<string | undefined>): Promise<void> {
    if (!('condition' in input)) return;
    const [db] = await this.db.select({ isSystem: databases.isSystem, systemKey: databases.systemKey }).from(databases).where(eq(databases.id, databaseId)).limit(1);
    if (!db?.isSystem || db.systemKey !== 'agent_triggers') return;
    const condition = readTriggerCondition(input['condition']);
    if (condition.kind === 'none') return;
    if (condition.kind === 'invalid') throw new UnprocessableEntityException(`The trigger's condition is not usable: ${condition.reason}.`);
    if (typeof input['condition'] === 'string' && input['condition'].length > TRIGGER_CONDITION_MAX_CHARS) {
      throw new UnprocessableEntityException(`The trigger's condition is longer than ${TRIGGER_CONDITION_MAX_CHARS} characters.`);
    }
    const bound = typeof input['database'] === 'string' ? (input['database'] as string) : await storedBindingDatabase?.();
    if (!bound || !/^[0-9a-f-]{36}$/i.test(bound)) return; // nothing to compile against yet: the evaluator still fails closed
    const defs = await this.fieldDefs(bound);
    try {
      compileFilter(condition.filter, { defs: new Map(defs.map((d) => [d.api_name, d])), currentUserId: actorId ?? '' });
    } catch (error) {
      throw new UnprocessableEntityException(`The trigger's condition cannot be used on that database: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Batch create (≤100, enforced by the DTO), one transaction, one activity event each. */
  async createBatch(
    workspaceId: string,
    databaseId: string,
    inputs: Array<Record<string, unknown>>,
    actorId: string | null,
    depth = 0,
    options: {
      suppressAutomations?: boolean;
      source?: ChangeSource;
      /**
       * #541 — set when `source: 'agent'` and the acting token was minted
       * for a specific Agent record (auth.guard.ts resolves and verifies
       * this fresh, per request — never trust a value from anywhere else).
       * `agentName` is the snapshot to store, not a live name to re-resolve.
       */
      agentId?: string;
      agentName?: string;
      /** #1070 — the caller, so link targets are access-checked (planLinks). */
      membership?: Membership;
      /**
       * Ticket #1363 — IMPORT ONLY: the public number each input must be written at (parallel to `inputs`), instead of taking the next
       * one from the counter. Never reachable from an HTTP route (a client choosing numbers is a collision machine); the migration
       * framework's externalIdUpsert is the one caller. A number that is already held refuses the WHOLE batch naming the holder, and
       * never overwrites; afterwards `record_counter = GREATEST(record_counter, highest number written)` in the same transaction, so
       * records made later continue after the highest imported number.
       */
      numbers?: number[];
      /**
       * Ticket #1511 — what the STATUS HISTORY rows of this batch say made them, when that differs from `source` (the CSV import is
       * written as `automation`, which the audit trail has always said; its status history says `import`). Omitted: the write's source.
       */
      statusSource?: ChangeSource;
    } = {},
  ): Promise<ProjectedRecord[]> {
    const source: ChangeSource = options.source ?? 'human';
    if (options.numbers && options.numbers.length !== inputs.length) {
      throw new BadRequestException('numbers must have one entry per input');
    }
    const agentId = options.agentId;
    const agentName = options.agentName;
    await this.access.assertSystemWriter([databaseId], actorId); // ticket #1421: a read-only system database is written by its writer alone
    for (const input of inputs) {
      await this.assertNotRuntimeOwned(databaseId, Object.keys(input));
      await this.assertAgentSettingsWritable(databaseId, Object.keys(input), source, input);
      await this.assertTriggerConditionWritable(databaseId, input, actorId);
    }
    await this.assertAgentCreateWithinReach(workspaceId, databaseId, inputs, source, agentId); // ticket #1338
    const defs = await this.fieldDefs(databaseId);
    /*
     * #203 — field defaults are applied BEFORE validation, so a default goes
     * through exactly the same checks as a caller-supplied value; a
     * misconfigured default fails loudly here instead of landing as an
     * unvalidated value in the row.
     *
     * One `now` for the whole batch: importing 500 rows should stamp one
     * creation date, not a spread across however long the insert took.
     */
    const now = new Date();
    const withDefaults = inputs.map((input) => applyFieldDefaults(defs, input, now));
    // MN-118: people resolve to real ids before validation, so a name can never be
    // stored verbatim and reported as success.
    const resolved = await Promise.all(
      withDefaults.map((input) => this.resolveUserInputs(workspaceId, defs, input, actorId, options.membership)),
    );
    const validated = resolved.map((input) => this.validateOrThrow(defs, input));
    // #1104 — a gated agent's create is staged, never written. After validation (an invalid write is a 422 now, not an
    // approval that can never apply) and before anything is inserted. The RAW inputs are staged: approval re-runs this path.
    await this.holdIfAgentGated(workspaceId, databaseId, 'create', source, agentId, agentName, actorId, null, inputs);
    // #229 — before any record is inserted, same "resolve everything up front" shape as linkPlans below.
    await this.assertUniqueValuesOrThrow(
      databaseId,
      defs,
      validated.map((v) => ({ values: v.values })),
    );
    // Resolved up front: an unknown target must fail before any record is inserted.
    const linkPlans = await Promise.all(
      validated.map((v) => (v.links ? this.planLinks(databaseId, defs, v.links, options.membership, actorId) : Promise.resolve([]))),
    );
    // ticket #1401 — creating a trigger bound to an agent (or an agent that takes a trigger over) needs that agent managed.
    for (const plans of linkPlans) await this.assertAgentLinkPlansManaged(workspaceId, databaseId, plans, actorId);
    const positions = await keysAfter(await this.lastPosition(databaseId), inputs.length);

    // MN-130: when the title is a computed name, it's derived from each record's
    // own values + its public #id — never the caller-supplied title. Prepared
    // here so the compute inside the transaction (post-number-allocation) is
    // synchronous; a no-op (null) leaves the classic freetext title untouched.
    const titleDef = this.computedTitleDef(defs);
    const labelByOption = titleDef ? await this.loadSelectLabels(defs) : new Map<string, string>();

    // MN-267: keyed by record index — writeLinks() runs inside the transaction below
    // and reports which other-side records may need a rollup recompute; carried out
    // to the record_created emit after commit, same pattern update() uses.
    const linkedRelationsByIndex = new Map<
      number,
      Array<{
        relationId: string;
        fieldId: string;
        otherDatabaseId: string;
        otherRecordIds: string[];
      }>
    >();

    let rows: RecordRow[];
    try {
      rows = await this.db.transaction(async (tx) => {
        // Allocate a contiguous block of public numbers atomically (MN-087): bump the
        // per-database counter by N and take the returned high-water mark. Gap-tolerant.
        const explicit = options.numbers;
        let firstNumber = 0;
        if (explicit) {
          await this.assertNumbersFree(tx as unknown as Db, databaseId, explicit);
          // The counter row update takes the row lock, so two concurrent imports serialise here; GREATEST never moves it backwards.
          await tx
            .update(databases)
            .set({ recordCounter: sql`GREATEST(${databases.recordCounter}, ${Math.max(...explicit)})` })
            .where(eq(databases.id, databaseId));
        } else {
          const [db] = await tx
            .update(databases)
            .set({ recordCounter: sql`${databases.recordCounter} + ${inputs.length}` })
            .where(eq(databases.id, databaseId))
            .returning({ counter: databases.recordCounter });
          firstNumber = (db!.counter as number) - inputs.length + 1;
        }
        const numberAt = (i: number) => (explicit ? explicit[i]! : firstNumber + i);
        const inserted = await tx
          .insert(records)
          .values(
            validated.map((v, i) => {
              const values = stripNulls(v.values);
              // #id-post-allocation: firstNumber+i is this record's public number,
              // already allocated above, so a `{Number}`/#id template resolves.
              const pair = titleDef
                ? this.computeTitlePair(titleDef, defs, values, numberAt(i), labelByOption)
                : { title: v.title ?? '', titleLocal: null };
              return {
                databaseId,
                number: numberAt(i),
                title: pair.title,
                titleLocal: pair.titleLocal,
                values,
                position: positions[i]!,
                createdBy: actorId,
                updatedBy: actorId,
                ...(isAgencySource(source) ? { lastAiChangeAt: sql`now()` } : {}), // #1204
              };
            }),
          )
          .returning();
        await tx.insert(activityEvents).values(
          inserted.map((row) => ({
            workspaceId,
            recordId: row.id,
            actorId,
            type: 'record.created',
            payload: { title: row.title },
            source,
            agentId,
            agentName,
          })),
        );
        // Ticket #1511 — a new record's first status (a field default included) is a change from "no status": that is what makes
        // "when did it enter this status" known for a card that never moves again.
        await insertStatusChanges(
          tx as unknown as Db,
          { workspaceId, databaseId, source: options.statusSource ?? source },
          inserted.flatMap((row) => initialStatusChanges(row.id, defs, row.values as Record<string, unknown>)),
        );
        for (const [i, row] of inserted.entries()) {
          const plans = linkPlans[i]!;
          if (plans.length) {
            const linked = await this.writeLinks(
              tx as unknown as Db,
              workspaceId,
              actorId,
              row,
              plans,
              false,
              source,
            );
            if (linked.length) linkedRelationsByIndex.set(i, linked);
          }
        }
        // #231 — validation rules, against each row as the write has left it (links included), inside the
        // transaction: a failing rule aborts the WHOLE batch, so nothing here is persisted.
        for (const row of inserted) {
          await this.validation.enforce(tx as unknown as Db, {
            databaseId,
            recordId: row.id,
            defs,
            event: 'create',
            before: null,
            after: row.values as Record<string, unknown>,
            changedFieldIds: new Set<string>(),
            actorId,
          });
        }
        return inserted;
      });
    } catch (err) {
      // #229 AC5 — the pre-check above raced and lost; re-resolve the SAME
      // conflict now that the winner has committed, so the caller still gets a
      // named record instead of a raw 23505.
      // Ticket #1363 — an import that lost a race for an explicit number: the pre-check could not see the winner, the index can.
      if (options.numbers && JSON.stringify(err).includes('records_db_number_uq')) {
        throw new ConflictException('One of the numbers in this import was taken by another write at the same moment; nothing was written');
      }
      const fieldId = uniqueFieldIdFromViolation(err);
      if (fieldId === undefined) throw err;
      const def = defs.find((d) => d.id === fieldId);
      if (!def) throw err;
      await this.assertUniqueValuesOrThrow(
        databaseId,
        [def],
        validated.map((v) => ({ values: v.values })),
      );
      throw err;
    }
    // MN-195: fire-and-forget, after the write already succeeded — never lets
    // an abuse-detection failure turn into a failed write. Counts every
    // create path (including bulk import), never blocks or slows any of them.
    void this.abuseFlags.recordWrites(workspaceId, rows.length).catch(() => undefined);
    // MN-260: materialize formula sort values off the freshly-written rows —
    // best-effort/isolated the same way domain events are: a failure here must
    // never fail the create the user is waiting on.
    if (defs.some((d) => d.type === 'formula')) {
      await this.materializeFormulas(defs, rows).catch(() => undefined);
    }
    if (!options.suppressAutomations) {
      for (const [i, row] of rows.entries()) {
        this.domainEvents.emit({
          type: 'record_created',
          workspaceId,
          databaseId,
          recordId: row.id,
          actorId,
          depth,
          linkedRelations: linkedRelationsByIndex.get(i),
          source, // #1377: lets an outward consumer say "via agent"
          agentName,
        });
      }
    }
    return rows.map((row) => this.project(row, defs));
  }

  /**
   * Ticket #1363 — refuse, naming the holder, when any of `numbers` is already a record's number in this database. Soft-deleted records
   * still hold theirs (records_db_number_uq does not exclude them, which is right for an identifier that must never be reused).
   * Duplicates inside the batch itself refuse too. The unique index remains the real guard for a concurrent writer.
   */
  async assertNumbersFree(reader: Db, databaseId: string, numbers: number[]): Promise<void> {
    const dup = numbers.find((n, i) => numbers.indexOf(n) !== i);
    if (dup !== undefined) throw new ConflictException(`Number ${dup} appears twice in this import batch`);
    const holders = await reader
      .select({ number: records.number, title: records.title, deletedAt: records.deletedAt })
      .from(records)
      .where(and(eq(records.databaseId, databaseId), inArray(records.number, numbers)))
      .limit(1);
    const holder = holders[0];
    if (holder) {
      throw new ConflictException(
        `Number ${holder.number} is already held by the record "${holder.title}"${holder.deletedAt ? ' (in the trash; a number is never reused)' : ''}. An import never overwrites a record's number.`,
      );
    }
  }

  /**
   * Which of `numbers` are already a record's number in this database, and whose: read only, nothing refused. For an importer that
   * must LEAVE such an issue out rather than let `assertNumbersFree` stop its whole run. Trashed records are included, for the same
   * reason they are above: a number is never reused.
   */
  async numberHolders(databaseId: string, numbers: number[]): Promise<Map<number, { title: string; inTrash: boolean }>> {
    const held = new Map<number, { title: string; inTrash: boolean }>();
    if (numbers.length === 0) return held;
    const rows = await this.db
      .select({ number: records.number, title: records.title, deletedAt: records.deletedAt })
      .from(records)
      .where(and(eq(records.databaseId, databaseId), inArray(records.number, numbers)));
    for (const row of rows) if (row.number !== null) held.set(row.number, { title: row.title, inTrash: row.deletedAt !== null });
    return held;
  }

  async getRow(databaseId: string, recordId: string): Promise<RecordRow> {
    const row = await this.db.query.records.findFirst({
      where: and(
        eq(records.id, recordId),
        eq(records.databaseId, databaseId),
        isNull(records.deletedAt),
      ),
    });
    if (!row) throw new NotFoundException('Record not found');
    return row;
  }

  /**
   * #472 — record-scoped access grants. `RecordsController`'s ordinary guard
   * (`DatabasesService.assertAccess`) only ever checks the space/database
   * grant; a guest holding NOTHING there but a direct grant on this ONE
   * record would 404 before this ticket. This is the record-aware check for
   * the three routes the ticket actually asks for — read and write of the
   * named record — via `AccessService.effectiveForRecord`, which itself
   * folds in the space/database result too ("highest grant wins" unchanged,
   * just extended to a third scope rather than replaced).
   */
  async assertRecordAccess(
    membership: Membership,
    databaseId: string,
    recordId: string,
    min: EffectiveRole,
  ): Promise<void> {
    await this.access.assertBoundDatabaseReach(membership, databaseId);
    // #613 — by the time :rec gets here it is a uuid: WorkspaceAccessGuard
    // already turned a public number into one (ticket #1295, common/record-ref.ts;
    // by-number/:number stays as the explicit form). What is left is junk, and
    // without this check a non-uuid string reached
    // `eq(records.id, recordId)` below and the driver's own
    // "invalid input syntax for type uuid" escaped as a bare 500, the same
    // shape #458 already fixed for the links/buttons routes' :field param —
    // reusing that fix's helper (common/uuid.ts) rather than a third inline
    // regex here.
    if (!looksLikeUuid(recordId)) throw new NotFoundException('Record not found');
    const database = await this.db.query.databases.findFirst({
      where: and(
        eq(databases.id, databaseId),
        eq(databases.workspaceId, membership.workspaceId),
        notDeleted(databases.deletedAt),
      ),
      columns: { id: true, spaceId: true },
    });
    if (!database) throw new NotFoundException('Database not found');
    const record = await this.db.query.records.findFirst({
      where: and(
        eq(records.id, recordId),
        eq(records.databaseId, databaseId),
        isNull(records.deletedAt),
      ),
      columns: { id: true },
    });
    if (!record) {
      // ticket #1098 / ADR-0018 (b) — a record that is not there, in a database the caller cannot read at all, is answered as the
      // DATABASE not being there: "Record not found" would tell them the database exists (the same absent-record request against a
      // database id that does not exist says "Database not found"). A caller who can read the database still hears "Record not found".
      if ((await this.access.effectiveForDatabase(membership, database)) === null) throw new NotFoundException('Database not found');
      throw new NotFoundException('Record not found');
    }
    const effective = await this.access.effectiveForRecord(membership, {
      id: recordId,
      databaseId: database.id,
      spaceId: database.spaceId,
    });
    // ticket #1117 — the same rule for a record that DOES exist: a caller with no reach to the record AND none to its database (a guest
    // granted a different database in the space, or a member without a grant on a restricted one) hears "Database not found", exactly
    // what the same request against a database id that does not exist says. "Record not found" here confirmed the record exists.
    if (effective === null && (await this.access.effectiveForDatabase(membership, database)) === null) throw new NotFoundException('Database not found');
    if (effective !== null) await this.access.assertNotReadOnly(membership, databaseId, min); // ticket #1421: say why, in words
    this.access.assertRank(effective, min, 'Record');
  }

  async get(
    databaseId: string,
    recordId: string,
    membership?: Membership,
  ): Promise<ProjectedRecord> {
    const [row, defs] = await Promise.all([
      this.getRow(databaseId, recordId),
      this.fieldDefs(databaseId),
    ]);
    const [projected] = await this.attachLinks([this.project(row, defs)], defs, membership);
    return projected!;
  }

  /**
   * Ticket #1429 — a record as a PERSON may read it, for code that acts as that person without being one of their HTTP requests (an
   * automation run: the rule's owner, a button's presser, an agent's owner). `get()` with no membership is the system view and carries
   * every relation chip, so a template token reaching across a relation (`{Group}`, `{Group Tier}`) copied the related record's title
   * into a comment, a notification or an outbound request for people who cannot open that database. This runs the SAME `attachLinks`
   * the read routes run, so the answer is whatever those routes would show this person: a chip to a database or record they cannot
   * read is absent, and a lookup, rollup or formula derived from it is withheld with it.
   *
   * `null` is "nobody": no active membership (the owner left, or the rule has no owner), so nothing across a relation is readable.
   * Fails closed; the run itself is refused by the action access guard before an action renders anything.
   */
  async getForReader(databaseId: string, recordId: string, membership: Membership | null): Promise<ProjectedRecord> {
    if (membership) return this.get(databaseId, recordId, membership);
    const [row, defs] = await Promise.all([this.getRow(databaseId, recordId), this.fieldDefs(databaseId)]);
    const [projected] = await this.attachLinks([this.project(row, defs)], defs);
    const reach: RelationReach = new Map(defs.filter((d) => d.type === 'relation').map((d) => [d.id, 'none' as const]));
    const tainted = derivedFieldTaint(defs, new Map(defs.map((d) => [d.api_name, d])), reach);
    for (const def of defs) {
      if (def.type === 'relation' || tainted(def)) {
        delete projected!.values[def.api_name];
        if (projected!.computed_values) delete projected!.computed_values[def.id];
      }
    }
    return projected!;
  }

  /** Ticket #1429 — can this person open this record at all (a grant on its database or space, or on the record itself)? `null` is nobody. */
  async canReadRecord(membership: Membership | null, databaseId: string, recordId: string): Promise<boolean> {
    if (!membership) return false;
    const [database] = await this.db.select({ id: databases.id, spaceId: databases.spaceId }).from(databases).where(eq(databases.id, databaseId)).limit(1);
    if (!database) return false;
    return (await this.access.effectiveForRecord(membership, { id: recordId, databaseId, spaceId: database.spaceId })) !== null;
  }

  /**
   * Resolve a record by its public per-database number (MN-087, pretty URLs).
   *
   * #474 — the controller's own gate (`assertDb`) only checks database-level
   * access, unlike `GET /:rec`'s `assertRecordAccess`. That used to be fine
   * because a database grant meant the whole database anyway; now that
   * `assertDb` also lets a record-scoped-only guest through (this ticket's
   * phase 1), a bare database-level pass here would let that guest enumerate
   * every number 1, 2, 3, ... and read any record in the database, not just
   * the one they were granted. Checked here, after resolving the row,
   * because `effectiveForRecord` needs the row's id — the number is not
   * useful for an access check on its own.
   */
  async getByNumber(
    databaseId: string,
    number: number,
    membership?: Membership,
  ): Promise<ProjectedRecord> {
    const row = await this.db.query.records.findFirst({
      where: and(
        eq(records.databaseId, databaseId),
        eq(records.number, number),
        isNull(records.deletedAt),
      ),
    });
    if (!row) throw new NotFoundException('Record not found');
    if (membership) {
      const database = await this.db.query.databases.findFirst({
        where: eq(databases.id, databaseId),
        columns: { spaceId: true },
      });
      const effective = database
        ? await this.access.effectiveForRecord(membership, {
            id: row.id,
            databaseId,
            spaceId: database.spaceId,
          })
        : null;
      if (!effective) throw new NotFoundException('Record not found');
    }
    const defs = await this.fieldDefs(databaseId);
    const [projected] = await this.attachLinks([this.project(row, defs)], defs, membership);
    return projected!;
  }

  async update(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    input: Record<string, unknown>,
    /** #538 — nullable like create()'s actorId: a portal-recipient's form edit
     *  is an anonymous write (the recipient is tracked separately, on the
     *  portal access log — see FormsService.submit), not a member's. Every
     *  column this flows into (updatedBy, activityEvents.actorId,
     *  recordVersions.actorId, recordFieldChanges.actorUserId) is already
     *  nullable, and writeLinks already accepts `string | null` for create's
     *  identical anonymous case. */
    actorId: string | null,
    depth = 0,
    /**
     * #390 — WHAT made this change: typed by a person, generated by an agent,
     * fired by an automation, or written over MCP.
     *
     * An explicit argument, never sniffed from inside the writer. A writer that
     * guesses its own caller is the thing that goes quietly wrong when a fifth
     * caller appears; an argument makes a new call site CHOOSE, and makes
     * forgetting visible in review.
     *
     * Defaults to `human` deliberately. A missing source must not become
     * `unknown`: the overwhelming majority of writes really are human, and an
     * `unknown` bucket would grow silently and mean nothing.
     *
     * This is the SECOND axis, not a replacement for the first. `actorUserId`
     * stays the person in every case (ADR-0010 §2, and #357's founder decision:
     * "it's always a person that ran the AI agent, never the agent himself").
     * A fix that set `actorUserId` to an agent id would satisfy a naive reading
     * of "distinguish agent writes" and destroy the accountability trail.
     */
    source: ChangeSource = 'human',
    /** #541 — see createBatch's `options.agentId`/`agentName` doc; same rule. */
    agentId?: string,
    agentName?: string,
    /** #1070 — see createBatch's `options.membership`. */
    membership?: Membership,
  ): Promise<ProjectedRecord> {
    await assertDatabaseInWorkspace(this.db, workspaceId, databaseId); // #1029
    await this.assertMayManageAgentRecords(workspaceId, databaseId, [recordId], actorId); // ticket #1389
    await this.access.assertSystemWriter([databaseId], actorId); // ticket #1421: a read-only system database is written by its writer alone
    await this.assertNotRuntimeOwned(databaseId, Object.keys(input));
    await this.assertAgentSettingsWritable(databaseId, Object.keys(input), source, input, true);
    await this.assertTriggerConditionWritable(databaseId, input, actorId, async () => {
      const stored = await this.get(databaseId, recordId).catch(() => null);
      return typeof stored?.values['database'] === 'string' ? (stored.values['database'] as string) : undefined;
    });
    const defs = await this.fieldDefs(databaseId);
    const row = await this.getRow(databaseId, recordId);
    const validated = this.validateOrThrow(
      defs,
      await this.resolveUserInputs(workspaceId, defs, input, actorId, membership),
    );
    // #1104 — a gated agent's update is staged, never written (see holdIfAgentGated). The RAW patch is staged, so an
    // approval re-runs this whole path: validation, links, rules and history all apply at approval time as they would now.
    await this.holdIfAgentGated(workspaceId, databaseId, 'update', source, agentId, agentName, actorId, recordId, [input]);
    /*
     * #391 — an attachment value may only point at files already on THIS record
     * and THIS field. Checked before the transaction, for the same reason link
     * targets are: a forged id must be a clean 422, not a half-applied write.
     *
     * Files arrive through the upload endpoint, which checks access on the way
     * in. This value can reorder or remove; it can never introduce.
     */
    for (const def of defs.filter((d) => d.type === 'attachment')) {
      const next = validated.values[def.id];
      if (Array.isArray(next)) {
        await assertOwnedAttachments(this.db, recordId, def.id, next.map(String));
      }
    }
    // MN-080: resolved before the transaction — a bad target must not half-apply.
    const linkPlans = validated.links ? await this.planLinks(databaseId, defs, validated.links, membership, actorId) : [];
    await this.assertAgentLinkPlansManaged(workspaceId, databaseId, linkPlans, actorId); // ticket #1401
    // #31: resolved OUTSIDE the transaction — a plan lookup must not hold a row
    // lock, and it cannot change mid-write. 0 ⇒ capture nothing (no plan is 0 since ticket #1385; Free is 14).
    const historyDays = await this.historyRetentionDays(workspaceId);

    const before = row.values as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...before };
    const diff: Record<string, { from: unknown; to: unknown; blocks?: BlockChange[] }> = {};
    // #796 — this method's own diff was written before #595's block-level
    // detail existed and never learned about it: restoreVersion (below) picked
    // it up via diffSnapshots, but this everyday edit path — the one that
    // actually fires for a normal rich_text field edit — never called
    // diffBlocks at all, so activity.service.ts's `changes[].blocks` was
    // always undefined for a live edit, only ever populated by a restore.
    // ActivityPanel's own fmt() fallback then rendered the raw BlockNote
    // block array as "[object Object]" — a frontend rendering gap layered
    // on top of a backend data gap the ticket's own investigation missed.
    const richTextFieldIds = new Set(defs.filter((d) => d.type === 'rich_text').map((d) => d.id));

    for (const [fieldId, value] of Object.entries(validated.values)) {
      const previous = before[fieldId] ?? null;
      // #840 — key-order-insensitive: `previous` was read back from jsonb (keys
      // re-sorted) and `value` is in the caller's order, so a plain
      // JSON.stringify comparison called an unchanged field changed.
      if (jsonEqual(previous, value)) continue;
      diff[fieldId] = { from: previous, to: value };
      if (richTextFieldIds.has(fieldId)) diff[fieldId]!.blocks = diffBlocks(previous, value);
      if (value === null) delete merged[fieldId];
      else merged[fieldId] = value;
    }
    // MN-130: a computed name is read-only — a direct title write is ignored,
    // and the title is re-derived from the (now merged) values whenever a
    // referenced field changed. When there's no value diff, no referenced field
    // moved, so the title can't have changed either (skip the recompute).
    const titleDef = this.computedTitleDef(defs);
    let nextTitle = row.title;
    let nextTitleLocal: string | null = row.titleLocal;
    if (titleDef) {
      if (Object.keys(diff).length > 0) {
        const labelByOption = await this.loadSelectLabels(defs);
        const pair = this.computeTitlePair(titleDef, defs, merged, row.number, labelByOption);
        nextTitle = pair.title;
        nextTitleLocal = pair.titleLocal;
        if (nextTitle !== row.title) diff['title'] = { from: row.title, to: nextTitle };
      }
    } else {
      nextTitle = validated.title ?? row.title;
      if (validated.title !== undefined && validated.title !== row.title) {
        diff['title'] = { from: row.title, to: validated.title };
      }
    }

    // A relation-only update has no value diff, but is still a real change.
    if (Object.keys(diff).length === 0 && linkPlans.length === 0) return this.project(row, defs);

    // #229 — before the transaction opens, same "resolve everything up front"
    // shape as linkPlans/attachment ownership above. `merged` (not just the
    // diff) so an unchanged-but-now-colliding value would still be caught, but
    // excludeRecordId means this record's own unchanged value never conflicts
    // with itself.
    await this.assertUniqueValuesOrThrow(databaseId, defs, [
      { values: merged, excludeRecordId: recordId },
    ]);

    // MN-267: populated inside the transaction below (writeLinks' before∪after
    // report), read after commit to feed the record_updated event.
    let linkedRelations: Array<{
      relationId: string;
      fieldId: string;
      otherDatabaseId: string;
      otherRecordIds: string[];
    }> = [];

    let updated: RecordRow;
    try {
      updated = await this.db.transaction(async (tx) => {
        const [next] = await tx
          .update(records)
          .set({
            values: merged,
            title: nextTitle,
            titleLocal: nextTitleLocal,
            updatedBy: actorId,
            // #1204 — stamped from the write's stored provenance, in this transaction; a no-op write (empty diff) stamps nothing.
            ...(Object.keys(diff).length > 0 && isAgencySource(source) ? { lastAiChangeAt: sql`now()` } : {}),
          })
          .where(eq(records.id, recordId))
          .returning();
        if (Object.keys(diff).length > 0) {
          await tx.insert(activityEvents).values({
            workspaceId,
            recordId,
            actorId,
            type: 'record.updated',
            payload: { diff },
            source,
            agentId,
            agentName,
          });
          // MN-231: snapshot the FULL pre-write state (not just the diff) so a
          // later restore can write it straight back without replaying a chain
          // of diffs. Same transaction as the write it's capturing — never
          // captured without the change it precedes actually landing.
          await tx.insert(recordVersions).values({
            workspaceId,
            recordId,
            actorId,
            source,
            agentId,
            agentName,
            title: row.title,
            values: before,
          });
          /*
           * #31 (C2) — fan the SAME diff out to one row per changed field.
           *
           * record_versions above answers "what did this record look like then".
           * This answers "who changed the status, and from what" — the question
           * the history UI is actually built around. Same transaction, so a
           * captured change always corresponds to a write that landed.
           *
           * `historyDays === 0` means capture NOTHING rather than
           * capture-then-prune. The window is zero, so those rows could never be
           * read by anyone — pure write amplification plus pruning load
           * (docs/architecture/version-history.md, "Retention"). No plan has a
           * zero window since ticket #1385 (Free is 14), so this guard is dormant.
           */
          if (historyDays > 0) {
            const rows = Object.entries(diff).map(([key, change]) => ({
              workspaceId,
              databaseId,
              recordId,
              // record-diff.ts denotes the promoted title column with the literal
              // "title"; the table stores that as a null field_id.
              fieldId: key === 'title' ? null : key,
              actorUserId: actorId,
              /*
               * Explicitly JSON-encoded so a bare scalar can't be re-parsed as
               * JSON source text on its way into jsonb. What is stored here is
               * exactly what the WRITE stored — note the record READ path coerces
               * some values (a text field holding 3 reads back as "3"), so the
               * timeline and the record can render the same change differently.
               * That is a presentation gap for the history UI to close (#335),
               * not a reason to make capture lie about what was written.
               */
              oldValue: sql`${JSON.stringify((change as { from: unknown }).from ?? null)}::jsonb`,
              newValue: sql`${JSON.stringify((change as { to: unknown }).to ?? null)}::jsonb`,
              /*
               * #390 — the column and the enum have existed since #31; nothing
               * ever wrote a non-default value, so every row in the product said
               * 'human' including rows written by automations and by MCP. The
               * badge was decorative: it rendered whatever the default said.
               */
              source,
              agentId,
              agentName,
            }));
            if (rows.length > 0) await tx.insert(recordFieldChanges).values(rows);
          }
          /*
           * Ticket #1511 — a change of a STATUS field is also kept in `record_status_changes`, for the life of the record. Deliberately
           * OUTSIDE the `historyDays` guard above: that guard decides whether the plan-gated version history is written, and this
           * table exists so progress at a glance (ticket #1492) has the answer on every plan, however short the history window.
           */
          await insertStatusChanges(
            tx as unknown as Db,
            { workspaceId, databaseId, source },
            statusChangesFromDiff(recordId, defs, diff),
          );
        }
        // Naming a relation in an update sets it to exactly these targets.
        if (linkPlans.length) {
          linkedRelations = await this.writeLinks(
            tx as unknown as Db,
            workspaceId,
            actorId,
            { id: next!.id, title: next!.title },
            linkPlans,
            true,
            source,
          );
        }
        // #231 — validation rules, inside the transaction, against the row as it now stands. A rule fires only if a
        // field it REFERENCES changed (a stored value, a written relation, or the title), so an unrelated edit to a
        // record that already breaks a rule is never blocked by it.
        const changedFieldIds = new Set<string>(Object.keys(diff).filter((k) => k !== 'title'));
        for (const plan of linkPlans) changedFieldIds.add(plan.fieldId);
        if (diff['title'] !== undefined) {
          const titleField = defs.find((d) => d.type === 'title');
          if (titleField) changedFieldIds.add(titleField.id);
        }
        await this.validation.enforce(tx as unknown as Db, {
          databaseId,
          recordId,
          defs,
          event: 'update',
          before,
          after: next!.values as Record<string, unknown>,
          changedFieldIds,
          actorId,
        });
        return next!;
      });
    } catch (err) {
      // #229 AC5 — see createBatch's identical catch for why this re-resolves
      // instead of just rethrowing.
      const fieldId = uniqueFieldIdFromViolation(err);
      const def = fieldId !== undefined ? defs.find((d) => d.id === fieldId) : undefined;
      if (!def) throw err;
      await this.assertUniqueValuesOrThrow(
        databaseId,
        [def],
        [{ values: merged, excludeRecordId: recordId }],
      );
      throw err;
    }

    // MN-260: recompute this record's own formula sort values off the just-
    // written row. Awaited (not fire-and-forget) so a query issued right after
    // this update already sees the fresh materialized value — same "near-
    // immediate" staleness bound the event bus gives everything else here.
    // Isolated like the mentions re-sync below: a failure here must never fail
    // the update the user is waiting on.
    if (defs.some((d) => d.type === 'formula')) {
      await this.materializeFormulas(defs, [updated]).catch(() => undefined);
    }
    // #132: a computed name that references a lookup/rollup can't be resolved by
    // the synchronous computeTitle above (it only sees own-record values, so the
    // cross-record part comes out null) — re-derive it here off the committed
    // links. A no-op unless the name is computed AND cross-record; awaited (like
    // the formula materialize) so a read right after this update sees the fresh
    // title, isolated so it never fails the write.
    if (titleDef && this.titleReferencesCrossRecord(titleDef, defs)) {
      await this.recomputeTitlesForRecords(databaseId, [recordId]).catch(() => undefined);
    }

    this.domainEvents.emit({
      type: 'record_updated',
      workspaceId,
      databaseId,
      recordId,
      changedFieldIds: Object.keys(diff).filter((k) => k !== 'title'),
      changedValues: diff, // #273 — feeds the {changesSummary} automation token
      titleChanged: diff['title'] !== undefined, // #132: drives cross-record name recompute for records that look this up
      actorId,
      depth,
      source, // #1377: lets an outward consumer say "via agent"
      agentName,
      linkedRelations: linkedRelations.length ? linkedRelations : undefined,
    });

    /*
     * #324 — a relation set INLINE on a record update now also fires
     * `record_linked` rules, exactly as the dedicated Links API does.
     *
     * Before this, the same user action fired a rule or didn't depending on
     * which path the UI happened to take, which is invisible from the screen —
     * so "when a sub-task is attached, comment on the parent" looked flaky.
     * Rollups already treated both paths identically, so automations diverging
     * was an inconsistency rather than a design.
     *
     * One event PER relation, because `relationFieldId` is what the trigger
     * filters on and what {linked.Field} resolves through. Marked
     * derivedAlreadyHandled so the rollup cascade — which consumes both event
     * types — does not run twice for one edit.
     *
     * Direction is always 'link' here: `linkedRelations` on this path carries
     * the ids that ended up ATTACHED. An inline write that removes links is a
     * set-operation with no single direction, which is exactly the case #270
     * already leaves undefined.
     */
    for (const link of linkedRelations) {
      if (link.otherRecordIds.length === 0) continue;
      this.domainEvents.emit({
        type: 'record_linked',
        workspaceId,
        databaseId,
        recordId,
        relationFieldId: link.fieldId,
        linkDirection: 'link',
        linkedRelations: [link],
        actorId,
        depth,
        derivedAlreadyHandled: true,
      });
    }

    // #140: a rich_text field can carry @/# mentions — re-sync backlinks +
    // notifications when one changed. Fire-and-forget: never fails the write.
    // #538 — skipped for a null actorId (a portal recipient's anonymous
    // edit): there is no human to attribute a mention notification to.
    if (actorId && defs.some((d) => d.type === 'rich_text' && d.id in diff)) {
      void this.mentions
        .syncRecordMentions(workspaceId, databaseId, recordId, actorId, {}, source)
        .catch(() => undefined);
    }

    // MN-049: newly-added people on user fields get an "assigned" notification.
    const addedUsers = new Set<string>();
    for (const def of defs) {
      if (def.type !== 'user' || !(def.id in diff)) continue;
      const prev = new Set<string>([].concat((before[def.id] as never) ?? []));
      const next = [].concat((merged[def.id] as never) ?? []) as string[];
      next.forEach((id) => {
        if (!prev.has(id)) addedUsers.add(id);
      });
    }
    // #538 — `actorId` guard: a portal recipient's anonymous edit has no
    // human actor these notifications could be "from".
    if (actorId && addedUsers.size > 0) {
      await this.notificationsService.notify({
        workspaceId,
        databaseId,
        recordId,
        actorId,
        type: 'assigned',
        recipients: [...addedUsers],
      });
    }

    // MN-073: a status/priority (any select) change pings the record's assignees —
    // the people carried on its user fields — so triage state is pushed, not polled.
    // #172: a workflow (status) change pings assignees just like any select change.
    const changedSelects = defs.filter(
      (d) => (d.type === 'select' || d.type === 'workflow') && d.id in diff,
    );
    if (changedSelects.length > 0) {
      const assignees = new Set<string>();
      for (const def of defs) {
        if (def.type !== 'user') continue;
        ([] as string[]).concat((merged[def.id] as never) ?? []).forEach((id) => {
          if (id) assignees.add(id);
        });
      }
      if (actorId && assignees.size > 0) {
        await this.notificationsService.notify({
          workspaceId,
          databaseId,
          recordId,
          actorId,
          type: 'state_changed',
          recipients: [...assignees],
          snippet: `${changedSelects.map((d) => d.api_name).join(', ')} changed`,
        });
      }
    }

    // #236 — anyone WATCHING this record hears about ANY change (not only
    // assignees on a select change), carrying a "what changed" summary. Never
    // fails the write.
    await this.notifyWatchers(
      workspaceId,
      databaseId,
      recordId,
      actorId,
      updated.title,
      defs,
      before,
      merged,
      diff,
    ).catch(() => undefined);
    return this.project(updated, defs);
  }

  // ── watch / subscribe (#236) ─────────────────────────────────────────────

  /** Subscribe the user to this record's changes (idempotent). */
  /**
   * #945 — the watch routes were checked against the database in the URL but acted on the record id alone, so any readable
   * database id reached any record. The record must live in THAT database (404 otherwise, same answer as a missing record).
   */
  async assertRecordInDatabase(databaseId: string, recordId: string): Promise<void> {
    const row = await this.db.query.records.findFirst({
      where: and(eq(records.id, recordId), eq(records.databaseId, databaseId)),
      columns: { id: true },
    });
    if (!row) throw new NotFoundException('Record not found');
  }

  async watch(workspaceId: string, recordId: string, userId: string): Promise<{ watching: true }> {
    await this.db
      .insert(recordWatchers)
      .values({ workspaceId, recordId, userId })
      .onConflictDoNothing();
    return { watching: true };
  }

  /** Unsubscribe the user (idempotent). */
  async unwatch(recordId: string, userId: string): Promise<{ watching: false }> {
    await this.db
      .delete(recordWatchers)
      .where(and(eq(recordWatchers.recordId, recordId), eq(recordWatchers.userId, userId)));
    return { watching: false };
  }

  /** The record's watchers + whether the caller is one (for the watch toggle UI). */
  async listWatchers(
    recordId: string,
    callerId: string,
  ): Promise<{ watching: boolean; watchers: string[] }> {
    const rows = await this.db.query.recordWatchers.findMany({
      where: eq(recordWatchers.recordId, recordId),
      columns: { userId: true },
    });
    const watchers = rows.map((r) => r.userId);
    return { watching: watchers.includes(callerId), watchers };
  }

  /** #236 — fan a `record_changed` notification out to every watcher (minus the
   * actor), with a resolved "what changed" summary as the snippet. */
  private async notifyWatchers(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    /** #538 — nullable: a portal recipient's edit has no actor to exclude
     *  from the watcher fan-out, and `eq(user.id, null)` below simply finds
     *  no actor row, same as any other deleted/missing user id. */
    actorId: string | null,
    recordTitle: string,
    defs: FieldDef[],
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    diff: Record<string, unknown>,
  ): Promise<void> {
    const rows = await this.db.query.recordWatchers.findMany({
      where: eq(recordWatchers.recordId, recordId),
      columns: { userId: true },
    });
    const recipients = rows.map((r) => r.userId).filter((id) => id !== actorId);
    if (recipients.length === 0) return;

    const summary = await this.renderChangeSummary(
      databaseId,
      Object.fromEntries(
        Object.keys(diff)
          .filter((k) => k !== 'title')
          .map((id) => [id, { from: before[id], to: after[id] }]),
      ),
      defs,
    );

    // #273 — mailed alongside the in-app notify below; a separate lookup
    // (mirrors `comments.service.ts`'s `notifyMentions`) rather than
    // threading the actor's name through every `update()` call site.
    // #538 — no lookup at all for a null actorId (a portal recipient's
    // anonymous edit); watchers still hear about the change, unattributed.
    const actor = actorId
      ? await this.db.query.user.findFirst({
          where: eq(user.id, actorId),
          columns: { name: true },
        })
      : undefined;
    await this.watcherEmail
      .notify(workspaceId, databaseId, recordId, recordTitle, actor?.name ?? null, summary, recipients)
      .catch(() => undefined);

    // #538 — in-app notifications key off a real actorUserId (NotifyInput
    // requires one); an anonymous portal edit skips this one but keeps the
    // email fan-out above, which needs no actor.
    if (actorId) {
      await this.notificationsService.notify({
        workspaceId,
        databaseId,
        recordId,
        actorId,
        type: 'record_changed',
        recipients,
        snippet: summary || undefined,
      });
    }
  }

  /**
   * #236/#273 — render a human "Field: from → to · …" line for a set of changed
   * values (keyed by field id, as `RecordsService.update()`'s own diff is). Shared
   * by the watcher notification (#236) and the `{changesSummary}` automation token
   * (#273) so both read identically. `defs` is optional — pass it when the caller
   * already has them to save a lookup.
   */
  async renderChangeSummary(
    databaseId: string,
    changedValues: Record<string, { from: unknown; to: unknown }>,
    defs?: FieldDef[],
  ): Promise<string> {
    const changedIds = Object.keys(changedValues).filter((k) => k !== 'title');
    if (changedIds.length === 0) return '';
    const allDefs = defs ?? (await this.fieldDefs(databaseId));
    const changedDefs = allDefs.filter((d) => changedIds.includes(d.id));
    if (changedDefs.length === 0) return '';

    const nameRows = await this.db.query.fields.findMany({
      where: and(
        eq(fields.databaseId, databaseId),
        inArray(
          fields.id,
          changedDefs.map((d) => d.id),
        ),
      ),
      columns: { id: true, displayName: true },
    });
    const nameById = new Map(nameRows.map((r) => [r.id, r.displayName]));
    const optionFieldIds = changedDefs
      .filter((d) => d.type === 'select' || d.type === 'workflow' || d.type === 'multi_select')
      .map((d) => d.id);
    const optionLabels = new Map<string, string>();
    if (optionFieldIds.length) {
      const opts = await this.db.query.selectOptions.findMany({
        where: inArray(selectOptions.fieldId, optionFieldIds),
      });
      for (const o of opts) optionLabels.set(o.id, o.label);
    }
    const changed: ChangeSummaryField[] = changedDefs.map((d) => ({
      id: d.id,
      label: nameById.get(d.id) ?? d.api_name,
      type: d.type,
    }));
    const before = Object.fromEntries(changedIds.map((id) => [id, changedValues[id]!.from]));
    const after = Object.fromEntries(changedIds.map((id) => [id, changedValues[id]!.to]));
    return summarizeChanges(changed, before, after, optionLabels);
  }

  /** MN-231: version history, newest first (cursor-paginated like ActivityService.listForRecord). */
  async listVersions(recordId: string, limit: number, cursor?: string, viewer?: { membership: Membership; databaseId: string }) {
    const redact = viewer ? await this.titleHistoryRedacted(viewer.membership, viewer.databaseId) : false; // #884
    const conditions = [eq(recordVersions.recordId, recordId)];
    const floor = await this.historyFloor(recordId); // ticket #1386: nothing older than the plan window is listed
    if (floor) conditions.push(gte(recordVersions.createdAt, floor));
    // #851 — (created_at, id), not created_at alone (see activity/keyset-cursor.ts).
    const after = keysetCondition(recordVersions.createdAt, recordVersions.id, cursor);
    if (after) conditions.push(after);
    const rows = await this.db
      .select({ ...getTableColumns(recordVersions), cursorTs: cursorTimestampSql(recordVersions.createdAt) })
      .from(recordVersions)
      .where(and(...conditions))
      .orderBy(desc(recordVersions.createdAt), desc(recordVersions.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    return {
      data: page.map((v) => maskRunnerStamp({
        id: v.id,
        title: redact ? '—' : v.title,
        actor_id: v.actorId,
        // #677 — visible-at-a-glance human/agent attribution, same shape
        // record_field_changes already exposes (source) plus the display
        // name a UI badge needs without a second lookup (agent_name).
        source: v.source,
        agent_id: v.agentId,
        agent_name: v.agentName,
        run_id: v.runId, // ticket #1132
        runner_id: v.runnerId,
        runner_name: v.runnerName,
        created_at: v.createdAt,
      }, viewer?.membership)), // ticket #1227: a guest reads "a Runner", never the id or machine name
      next_cursor:
        hasMore && page.length > 0
          ? encodeKeysetCursor({ t: page[page.length - 1]!.cursorTs, id: page[page.length - 1]!.id })
          : null,
      has_more: hasMore,
    };
  }

  /**
   * #39 — a single version's diff PREVIEW against the record's CURRENT
   * values, for the web UI's "confirm before restoring" dialog. Reuses the
   * exact diff/render machinery `restoreVersion` and `listFieldChanges`
   * already use, so a version naming a field that has since been deleted or
   * renamed renders safely (the same '(deleted field)' fallback) rather than
   * the client needing its own diffing logic. Read-only — computing a
   * preview never writes a row.
   */
  async getVersion(databaseId: string, recordId: string, versionId: string, membership?: Membership) {
    const redact = await this.titleHistoryRedacted(membership, databaseId); // #884
    // Ticket #1386: a version outside the plan window is a version that does not exist: the same 404, never a hint that it was there.
    const floor = await this.historyFloor(recordId);
    const version = await this.db.query.recordVersions.findFirst({
      where: and(eq(recordVersions.id, versionId), eq(recordVersions.recordId, recordId), ...(floor ? [gte(recordVersions.createdAt, floor)] : [])),
    });
    if (!version) throw new NotFoundException('Version not found');

    const defs = await this.fieldDefs(databaseId);
    const row = await this.getRow(databaseId, recordId);
    const richTextFieldIds = new Set(defs.filter((d) => d.type === 'rich_text').map((d) => d.id));
    const diff = diffSnapshots(
      { values: version.values as Record<string, unknown>, title: version.title },
      { values: row.values as Record<string, unknown>, title: row.title },
      richTextFieldIds,
    );

    const ctx = await buildRenderContext(this.db, databaseId);
    const identity = await this.runnerIdentityGuard(membership, databaseId, defs); // ticket #1227
    const hiddenIds = new Set(identity.hidden.map((d) => d.id));
    const preview = Object.entries(diff).filter(([fieldId]) => !hiddenIds.has(fieldId)).map(([fieldId, { from: rawFrom, to: rawTo }]) => {
      const redactSteps = identity.steps?.id === fieldId;
      const from = redactSteps ? redactRunnerInText(rawFrom, null, null) : rawFrom;
      const to = redactSteps ? redactRunnerInText(rawTo, null, null) : rawTo;
      const isTitle = fieldId === 'title';
      const fieldType = isTitle ? 'title' : (ctx.fieldType.get(fieldId) ?? null);
      return {
        field_id: isTitle ? null : fieldId,
        field_name: isTitle ? 'Name' : (ctx.fieldName.get(fieldId) ?? '(deleted field)'),
        field_type: fieldType,
        // #39 — named from the CURRENT record's perspective, matching the
        // restore action's own framing ("this field will go from X to Y"),
        // the reverse of diffSnapshots' (before=version, after=current) args.
        // #884 — a computed title: the past one is shown as "—", the current one as this caller's live local title.
        current_display: isTitle && redact ? (row.titleLocal ?? (row.number != null ? `#${row.number}` : '—')) : renderTypedValue(to, fieldType, ctx),
        restored_display: isTitle && redact ? '—' : renderTypedValue(from, fieldType, ctx),
      };
    });

    return {
      id: version.id,
      created_at: version.createdAt,
      actor_id: version.actorId,
      preview,
    };
  }

  /**
   * #31 (C2) — the per-record FIELD timeline: who changed what, from what, when.
   *
   * Sibling to listVersions() and deliberately separate: that one answers "what
   * did this record look like then" (whole snapshots, for restore); this one
   * answers "who changed the status, and from what" (per-field events, for
   * reading). Same cursor scheme so the two paginate identically.
   *
   * Field ids are resolved to display names here rather than in the UI, so a
   * DELETED field still renders as something a human can read instead of a bare
   * uuid — the history of a field outliving the field is the whole point.
   */
  async listFieldChanges(databaseId: string, recordId: string, limit: number, cursor?: string, membership?: Membership) {
    const redact = await this.titleHistoryRedacted(membership, databaseId); // #884
    const conditions = [eq(recordFieldChanges.recordId, recordId)];
    const floor = await this.historyFloor(recordId); // ticket #1386: the same plan window as the version list
    if (floor) conditions.push(gte(recordFieldChanges.createdAt, floor));
    // ticket #1227 — the changes to the Runner's machine and tool never leave the history of a Run for a guest (excluded IN the
    // query, so a page stays full and `has_more` stays honest); the Steps field's lines that name them are redacted below.
    const identity = await this.runnerIdentityGuard(membership, databaseId);
    if (identity.hidden.length > 0) conditions.push(or(isNull(recordFieldChanges.fieldId), notInArray(recordFieldChanges.fieldId, identity.hidden.map((d) => d.id)))!);
    const stepsId = identity.steps?.id ?? null;
    const maybeRedactSteps = <T,>(fieldId: string | null, v: T): T => (fieldId !== null && fieldId === stepsId ? (redactRunnerInText(v, null, null) as T) : v);
    if (cursor) {
      const created = new Date(Buffer.from(cursor, 'base64url').toString());
      if (!Number.isNaN(created.getTime()))
        conditions.push(lt(recordFieldChanges.createdAt, created));
    }
    const rows = await this.db.query.recordFieldChanges.findMany({
      where: and(...conditions),
      orderBy: [desc(recordFieldChanges.createdAt)],
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;

    /*
     * #335 — the same resolution the activity feed already did.
     *
     * Include soft-deleted fields: a change to a field someone later removed is
     * still real history, and rendering it as a uuid would be useless. Since
     * #335 that also covers select OPTION ids, which capture stores raw (and
     * must — a change log that echoed a projection would be recording something
     * other than what the write stored).
     *
     * `old_value`/`new_value` stay exactly as captured. `old_display`/
     * `new_display` are the same values rendered, and `field_type` lets a client
     * render per type without re-fetching a schema that may no longer contain
     * the field at all. That is what #335's "project the values or hand the UI
     * enough type information" asks for; this does both, and keeps the faithful
     * pair so nothing is lost.
     */
    const ctx = await buildRenderContext(this.db, databaseId);

    return {
      data: page.map((c) => ({
        id: c.id,
        field_id: c.fieldId,
        // null field_id is the promoted title column (record-diff.ts's "title").
        field_name: c.fieldId ? (ctx.fieldName.get(c.fieldId) ?? '(deleted field)') : 'Name',
        field_type: c.fieldId ? (ctx.fieldType.get(c.fieldId) ?? null) : 'title',
        actor_id: c.actorUserId,
        source: c.source,
        agent_id: c.source === 'agent' ? c.agentId : null, // #1226
        agent_name: c.source === 'agent' ? c.agentName : null,
        // #884 — a change to the computed TITLE (field_id null) carries the full title, hidden inputs included.
        old_value: redact && !c.fieldId ? '—' : maybeRedactSteps(c.fieldId, c.oldValue),
        new_value: redact && !c.fieldId ? '—' : maybeRedactSteps(c.fieldId, c.newValue),
        old_display: redact && !c.fieldId ? '—' : renderTypedValue(
          maybeRedactSteps(c.fieldId, c.oldValue),
          c.fieldId ? ctx.fieldType.get(c.fieldId) : 'title',
          ctx,
        ),
        new_display: redact && !c.fieldId ? '—' : renderTypedValue(
          maybeRedactSteps(c.fieldId, c.newValue),
          c.fieldId ? ctx.fieldType.get(c.fieldId) : 'title',
          ctx,
        ),
        created_at: c.createdAt,
      })),
      next_cursor:
        hasMore && page.length > 0
          ? Buffer.from(page[page.length - 1]!.createdAt.toISOString()).toString('base64url')
          : null,
      has_more: hasMore,
    };
  }

  /**
   * MN-231: restore a record's values + title to a previously captured
   * snapshot (record_versions). Writes back the FULL snapshot (not a merge)
   * — this is "go back to exactly this point", not a field patch.
   *
   * Deliberately narrower than update(): it does NOT re-run mentions re-sync
   * or the "assigned"/"state_changed" notification side effects update()
   * fires for genuine user edits. Restoring an old snapshot re-triggering a
   * notification storm for changes that already happened once would be
   * confusing, not helpful. It DOES write the same activity_events shape
   * (so the restore shows up in the existing MN-027 trail) and recomputes
   * formulas, so read paths stay consistent.
   *
   * The pre-restore state is itself snapshotted first, so a restore is never
   * a one-way door — restoring "to version N" can always be undone by
   * restoring to the version captured immediately before it ran.
   */
  async restoreVersion(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    versionId: string,
    actorId: string,
    source: ChangeSource = 'human',
    // #677 — same optional trailing pair update()/create() already accept;
    // a restore driven by an agent should be attributed like any other write.
    agentId?: string,
    agentName?: string,
  ): Promise<ProjectedRecord> {
    await this.refuseIfAgentGated(workspaceId, databaseId, 'update', source, agentId, 'Restoring a version');
    // ticket #1389: a restore rewrites the agent's settings to an old version, so it is held to the same "admin or manager" rule as a PATCH.
    await this.assertMayManageAgentRecords(workspaceId, databaseId, [recordId], actorId);
    // #1180: a restore writes old values by field id, so it cannot be key-checked; an agent restoring an agent record could re-set Tools/Model.
    // ticket #1352: any agent-ORIGIN restore, whatever label the path writes under. The origin check is in-memory, so a person's restore costs nothing.
    if (source === 'agent' || this.originatingAgentCreator(source, agentId) !== null) {
      await this.assertAgentSettingsWritable(databaseId, ['tools', 'target_databases', 'scopes', ...BUDGET_FIELD_NAMES], source, undefined, true);
    }
    // Ticket #1386: outside the plan window is not restorable, and is the same 404 as a version that never existed.
    const floor = await this.historyFloor(recordId);
    const version = await this.db.query.recordVersions.findFirst({
      where: and(eq(recordVersions.id, versionId), eq(recordVersions.recordId, recordId), ...(floor ? [gte(recordVersions.createdAt, floor)] : [])),
    });
    if (!version) throw new NotFoundException('Version not found');

    const defs = await this.fieldDefs(databaseId);
    const row = await this.getRow(databaseId, recordId);
    const target: { values: Record<string, unknown>; title: string; titleLocal: string | null } = {
      values: version.values as Record<string, unknown>,
      title: version.title,
      titleLocal: row.titleLocal,
    };
    // MN-130: a computed name is always derived — restore the snapshot's values,
    // but re-derive the title from them rather than trusting the snapshot's
    // (possibly pre-computed-mode) stored title.
    const titleDef = this.computedTitleDef(defs);
    if (titleDef) {
      const labelByOption = await this.loadSelectLabels(defs);
      const pair = this.computeTitlePair(titleDef, defs, target.values, row.number, labelByOption);
      target.title = pair.title;
      target.titleLocal = pair.titleLocal;
    }
    // #595 — block-level diff for rich_text fields; every other field type's
    // diff is untouched (diffSnapshots only enriches ids in this set).
    const richTextFieldIds = new Set(defs.filter((d) => d.type === 'rich_text').map((d) => d.id));
    const diff = diffSnapshots(
      { values: row.values as Record<string, unknown>, title: row.title },
      target,
      richTextFieldIds,
    );

    if (Object.keys(diff).length === 0) return this.project(row, defs);

    const updated = await this.db.transaction(async (tx) => {
      await tx.insert(recordVersions).values({
        workspaceId,
        recordId,
        actorId,
        source,
        agentId,
        agentName,
        title: row.title,
        values: row.values,
      });
      const [next] = await tx
        .update(records)
        .set({
          values: target.values,
          title: target.title,
          titleLocal: target.titleLocal,
          updatedBy: actorId,
          ...(isAgencySource(source) ? { lastAiChangeAt: sql`now()` } : {}), // #1204 (diff is non-empty here)
        })
        .where(eq(records.id, recordId))
        .returning();
      await tx.insert(activityEvents).values({
        workspaceId,
        recordId,
        actorId,
        type: 'record.updated',
        payload: { diff, restored_from_version_id: versionId },
        source,
        agentId,
        agentName,
      });
      // Ticket #1511 — a restore can move a record's status like any edit (restoring writes no `record_field_changes` row today; this
      // table is written regardless).
      await insertStatusChanges(tx as unknown as Db, { workspaceId, databaseId, source }, statusChangesFromDiff(recordId, defs, diff));
      // #231 — restoring an old snapshot is a write like any other: it must not be a way around a rule.
      const restoredChanged = new Set<string>(Object.keys(diff).filter((k) => k !== 'title'));
      if (diff['title'] !== undefined) {
        const titleField = defs.find((d) => d.type === 'title');
        if (titleField) restoredChanged.add(titleField.id);
      }
      await this.validation.enforce(tx as unknown as Db, {
        databaseId,
        recordId,
        defs,
        event: 'update',
        before: row.values as Record<string, unknown>,
        after: next!.values as Record<string, unknown>,
        changedFieldIds: restoredChanged,
        actorId,
      });
      return next!;
    });

    if (defs.some((d) => d.type === 'formula')) {
      await this.materializeFormulas(defs, [updated]).catch(() => undefined);
    }
    // #132: re-derive a cross-record computed name off the restored record's
    // committed links (the synchronous computeTitle above resolved only its
    // own-record part). No-op unless the name is computed AND cross-record.
    if (titleDef && this.titleReferencesCrossRecord(titleDef, defs)) {
      await this.recomputeTitlesForRecords(databaseId, [recordId]).catch(() => undefined);
    }

    this.domainEvents.emit({
      type: 'record_updated',
      workspaceId,
      databaseId,
      recordId,
      changedFieldIds: Object.keys(diff).filter((k) => k !== 'title'),
      changedValues: diff, // #273 — feeds the {changesSummary} automation token
      titleChanged: diff['title'] !== undefined, // #132: restore may change the title too
      actorId,
      depth: 0,
    });

    return this.project(updated, defs);
  }

  /**
   * Atomic move (ADR-0005 / MN-022): new fractional position between the given
   * neighbor and its adjacent record, plus an optional value patch (kanban
   * drops change group field + position in ONE call). Position changes emit
   * no activity noise; value changes reuse the normal update path.
   */
  async move(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    input: {
      before_record_id?: string;
      after_record_id?: string;
      values?: Record<string, unknown>;
      view_id?: string;
    },
    actorId: string,
    source: ChangeSource = 'human',
    /** #1070 — see createBatch's `options.membership`. */
    membership?: Membership,
    /** #1104 — the acting agent: a drop that carries `values` is an UPDATE, so a gated agent's is held like any other. */
    agentId?: string,
    agentName?: string,
  ): Promise<ProjectedRecord> {
    await this.getRow(databaseId, recordId);
    // #1104 — decided BEFORE the reposition below writes anything: a held drop must not move the card and then report "held".
    if (input.values && Object.keys(input.values).length > 0) {
      // ticket #1389 — refused before the reposition writes anything, the same way a held drop is.
      await this.assertMayManageAgentRecords(workspaceId, databaseId, [recordId], actorId);
      await this.holdIfAgentGated(workspaceId, databaseId, 'update', source, agentId, agentName, actorId, recordId, [input.values]);
    }

    // #499 — a board grouped by a read-only-for-grouping field (text/lookup)
    // renders cards in columns but a drag can never change which one: the
    // client marks those columns non-draggable, and this is the same rule
    // enforced server-side so a hand-crafted call can't do what the UI
    // deliberately refuses to offer. Only checked when the caller names the
    // view the drop came from — a plain reorder or an edit from elsewhere
    // never sends `view_id` and is unaffected.
    if (input.view_id && input.values) {
      const view = await this.db.query.views.findFirst({ where: eq(views.id, input.view_id) });
      const groupFieldId = (view?.config as { group_by_field_id?: string } | null)
        ?.group_by_field_id;
      if (view?.type === 'board' && groupFieldId) {
        const groupField = await this.db.query.fields.findFirst({
          where: eq(fields.id, groupFieldId),
        });
        // Values are keyed by api_name (as everywhere else in the write path),
        // not the field's id — resolve before checking.
        if (
          groupField &&
          groupField.apiName in input.values &&
          boardGroupIsReadOnly(groupField.type)
        ) {
          throw new UnprocessableEntityException(
            `this board is grouped by a "${groupField.type}" field — dragging a card can reorder it but can never change its group`,
          );
        }
      }
    }

    let newPosition: string | undefined;
    if (input.before_record_id || input.after_record_id) {
      const anchorId = (input.before_record_id ?? input.after_record_id)!;
      const anchor = await this.getRow(databaseId, anchorId);

      if (input.after_record_id) {
        // Place directly after the anchor: between anchor and its successor.
        const [next] = await this.db
          .select({ position: records.position })
          .from(records)
          .where(
            and(
              eq(records.databaseId, databaseId),
              isNull(records.deletedAt),
              sql`(${records.position}, ${records.id}) > (${anchor.position}, ${anchor.id})`,
            ),
          )
          .orderBy(asc(records.position), asc(records.id))
          .limit(1);
        newPosition = await keyBetween(anchor.position, next?.position ?? null);
      } else {
        // Place directly before the anchor: between its predecessor and anchor.
        const [prev] = await this.db
          .select({ position: records.position })
          .from(records)
          .where(
            and(
              eq(records.databaseId, databaseId),
              isNull(records.deletedAt),
              sql`(${records.position}, ${records.id}) < (${anchor.position}, ${anchor.id})`,
            ),
          )
          .orderBy(desc(records.position), desc(records.id))
          .limit(1);
        newPosition = await keyBetween(prev?.position ?? null, anchor.position);
      }
    }

    if (newPosition !== undefined) {
      await this.db.update(records).set({ position: newPosition }).where(eq(records.id, recordId));
      // Rebalance fallback: fractional keys grow on repeated same-gap inserts.
      if (newPosition.length > 40) await this.rebalance(databaseId);
    }

    if (input.values && Object.keys(input.values).length > 0) {
      return this.update(workspaceId, databaseId, recordId, input.values, actorId, 0, source, agentId, agentName, membership);
    }
    return this.get(databaseId, recordId);
  }

  /**
   * #487 — repair records whose `position` collided with another record's,
   * written before the collation fix (migration 0082) stopped new collisions
   * from happening. `lastPosition()` anchored a new batch's keys off the row
   * the DATABASE thought was greatest, under the wrong collation — so a
   * multi-chunk bulk create could hand out keys a later chunk had already
   * used, leaving two records sharing one position with no gap between them.
   *
   * Walks the database's records ordered by (position, number, id), and
   * re-keys every row PAST THE FIRST in a tied group into the gap between the
   * shared key and whatever the next DISTINCT key is (or open-ended, for the
   * last group in the table). The first member of a tie keeps its key
   * untouched. Tiebreak is `number` rather than `createdAt`: every record in
   * one bulk-create shares the same insert timestamp (createdAt cannot
   * distinguish them), but `number` is allocated atomically in array order
   * (createBatch's `firstNumber + i`) and so is the one column that actually
   * encodes which row of a tied group came first. A tied group never had a
   * real order to preserve — sharing a key is precisely the absence of one —
   * so lowest-number-first is the closest honest proxy for original intent
   * available, not an arbitrary pick.
   *
   * Bounds for every group are read from the ORIGINAL (pre-repair) position
   * values before any write happens, so groups never see each other's new
   * keys and cannot be regenerated into overlapping ranges.
   *
   * Idempotent: a second run against already-distinct positions finds no
   * groups and changes nothing. Returns the number of rows re-keyed.
   */
  async repairDuplicatePositions(databaseId: string): Promise<number> {
    const rows = await this.db.query.records.findMany({
      where: eq(records.databaseId, databaseId),
      orderBy: [asc(records.position), asc(records.number), asc(records.id)],
      columns: { id: true, position: true },
    });
    const updates: Array<{ id: string; position: string }> = [];
    let i = 0;
    while (i < rows.length) {
      let j = i + 1;
      while (j < rows.length && rows[j]!.position === rows[i]!.position) j++;
      const groupSize = j - i;
      if (groupSize > 1) {
        const lowerBound = rows[i]!.position;
        const upperBound = j < rows.length ? rows[j]!.position : null;
        const newKeys = await keysBetween(lowerBound, upperBound, groupSize - 1);
        for (let k = 1; k < groupSize; k++) {
          updates.push({ id: rows[i + k]!.id, position: newKeys[k - 1]! });
        }
      }
      i = j;
    }
    if (updates.length === 0) return 0;
    await this.db.transaction(async (tx) => {
      for (const u of updates) {
        await tx.update(records).set({ position: u.position }).where(eq(records.id, u.id));
      }
    });
    return updates.length;
  }

  /** Rewrites all positions with fresh evenly-spaced keys (key-length exhaustion). */
  private async rebalance(databaseId: string) {
    const rows = await this.db.query.records.findMany({
      where: eq(records.databaseId, databaseId),
      orderBy: [asc(records.position), asc(records.id)],
      columns: { id: true },
    });
    const keys = await keysAfter(null, rows.length);
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < rows.length; i++) {
        await tx.update(records).set({ position: keys[i]! }).where(eq(records.id, rows[i]!.id));
      }
    });
  }

  /**
   * #542 Phase 2 — checked from INSIDE softDelete/batchDelete (not only at
   * the controller) so every caller is covered by construction, including
   * AgentsService.applyProposedAction's direct in-process call. Returns a
   * `PendingApprovalResult` (never throws — this codebase's global exception
   * filter reshapes any thrown HttpException's body into a fixed
   * `{error:{code,message,...}}` envelope, which would silently discard the
   * approval id) when a declared gate holds this delete; the caller must
   * check the return value and skip the actual write in that case.
   * `source === 'human'` short-circuits inside ActionGatesService itself —
   * a person at the keyboard is never held.
   */
  private async checkDeleteGate(
    workspaceId: string,
    databaseId: string,
    recordIds: string[],
    actorId: string,
    source: ChangeSource,
  ): Promise<PendingApprovalResult | null> {
    const result = await this.actionGates.check({
      workspaceId,
      databaseId,
      actionClass: DELETE_RECORDS_ACTION_CLASS,
      source,
      requesterActorId: actorId,
      recordIds,
      previewText:
        recordIds.length === 1
          ? `Delete record ${recordIds[0]} in database ${databaseId}`
          : `Delete ${recordIds.length} records in database ${databaseId}`,
    });
    if (result.held) {
      return {
        pending_approval: true,
        approval_id: result.approvalId,
        message: 'This delete is held for approval by a workspace-declared gate — it has not happened yet.',
      };
    }
    // #1178 — a gate the manager declared is checked FIRST and wins (one delete, one approval); the agent's OWN `delete` policy holds
    // what no gate held, but only for a run credential. Throws WriteHeldForApprovalException (202) when it holds.
    await this.agentDeletes.holdIfAgentPolicy({
      workspaceId,
      kind: 'record',
      actorId,
      databaseId,
      recordId: recordIds.length === 1 ? recordIds[0]! : null,
      label: await this.describeDeleteTarget(databaseId, recordIds),
      params: { record_ids: recordIds },
    });
    return null;
  }

  /**
   * #1178 — WHICH agent a delete made with an agent credential was, for the audit row (`record.deleted` carried only `source: 'agent'`,
   * so "which agent deleted this" was unanswerable). Read from the request's actor, which is the run credential's agent; empty for a
   * person, and for a server-run agent's in-process delete (no request, so no actor: absence recorded as absence).
   */
  private ambientAgent(source: ChangeSource): { agentId?: string; agentName?: string } {
    const actor = source === 'agent' ? currentActor() : null;
    return actor?.agentId ? { agentId: actor.agentId, agentName: actor.agentName ?? undefined } : {};
  }

  /** What a card says is being deleted: the record's title (as a caller who cannot read its inputs may see it) and its database. */
  private async describeDeleteTarget(databaseId: string, recordIds: string[]): Promise<string> {
    const dbName = (await this.agentDeletes.databaseName(databaseId)) ?? 'a database';
    if (recordIds.length !== 1) return `${recordIds.length} records in ${dbName}`;
    const row = await this.db.query.records.findFirst({ where: eq(records.id, recordIds[0]!), columns: { title: true, titleLocal: true } });
    const title = row?.titleLocal ?? row?.title ?? '';
    return title ? `record "${title}" in ${dbName}` : `a record in ${dbName}`;
  }

  /**
   * ticket #1356 — an AGENT-ORIGIN credential (an agent-bound token, a run credential, Tyron's turn token: judged by the credential the work
   * originated with, never by the `source` label alone, as #1352) may not restore an agent record from the trash. An agent credential acts as
   * its manager, so the manager rule (#1401) passes it, yet the record it would revive can hold wider settings than the credential. Only a
   * person restores an agent. The in-memory origin check comes first, so a person's restore costs no query.
   */
  private async assertAgentCredentialMayNotRestoreAgents(databaseId: string, source: ChangeSource): Promise<void> {
    if (source !== 'agent' && this.originatingAgentCreator(source, undefined) === null) return;
    if ((await agentPackKind(this.db, databaseId)) !== 'agents') return;
    throw new ForbiddenException(AGENT_RESTORE_BY_AGENT);
  }

  /**
   * ticket #1373 — trashing an agent revokes every credential minted for it (`api_tokens.agent_id`: its tokens and any live per-run
   * credential). Until now a trashed agent's token merely failed to resolve while the record sat in the trash, and a restore revived it,
   * with every leaked copy. Inside the delete's own transaction, so a delete that did not commit revokes nothing.
   */
  private async revokeAgentCredentialsIn(tx: Pick<Db, 'update'>, workspaceId: string, agentIds: string[]): Promise<void> {
    await tx
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiTokens.workspaceId, workspaceId), inArray(apiTokens.agentId, agentIds), isNull(apiTokens.revokedAt)));
  }

  /**
   * ticket #1373 — a restored agent comes back SWITCHED OFF (its `enabled` checkbox cleared) in the restore's own transaction, so the access
   * its stored settings describe (scopes, target spaces and databases, budget, triggers) is granted again by a person on purpose, not by the
   * undelete. Only an agent that was on is touched (an agent that was off stays as it is, nothing else is written). Returns the ids switched
   * off, so the restore's activity event can say so.
   */
  private async switchOffRestoredAgentsIn(tx: Pick<Db, 'update'>, agentsDatabaseId: string, ids: string[]): Promise<Set<string>> {
    const [enabled] = await this.db.select({ id: fields.id }).from(fields).where(and(eq(fields.databaseId, agentsDatabaseId), eq(fields.apiName, 'enabled'))).limit(1);
    if (!enabled) return new Set();
    const switched = await tx
      .update(records)
      .set({ values: sql`jsonb_set(${records.values}, ARRAY[${enabled.id}::text], 'false'::jsonb)`, updatedAt: new Date() })
      .where(and(inArray(records.id, ids), sql`${records.values} -> ${enabled.id}::text = 'true'::jsonb`))
      .returning({ id: records.id });
    return new Set(switched.map((r) => r.id));
  }

  async softDelete(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    actorId: string,
    depth = 0,
    source: ChangeSource = 'human',
  ): Promise<{ deleted: true } | PendingApprovalResult> {
    await assertDatabaseInWorkspace(this.db, workspaceId, databaseId); // #1029
    await this.getRow(databaseId, recordId);
    // ticket #1401 — an agent, or a trigger bound to one, is deleted only by an admin or the agent's manager. Before the gate: never stage a refused delete.
    await this.assertMayManageAgentRecords(workspaceId, databaseId, [recordId], actorId, 'remove');
    const held = await this.checkDeleteGate(workspaceId, databaseId, [recordId], actorId, source);
    if (held) return held;
    const isAgentsDb = (await agentPackKind(this.db, databaseId)) === 'agents';
    await this.db.transaction(async (tx) => {
      await tx.update(records).set({ deletedAt: new Date() }).where(eq(records.id, recordId));
      if (isAgentsDb) await this.revokeAgentCredentialsIn(tx, workspaceId, [recordId]); // ticket #1373
      await tx.insert(activityEvents).values({
        workspaceId,
        recordId,
        actorId,
        type: 'record.deleted',
        payload: {},
        source,
        ...this.ambientAgent(source),
      });
    });
    this.domainEvents.emit({
      type: 'record_deleted',
      workspaceId,
      databaseId,
      recordId,
      actorId,
      depth,
    });
    return { deleted: true };
  }

  /**
   * #653 — bound a single pass at this many records rather than one unbounded
   * loop/transaction over the caller's whole (now up to 5000-record)
   * selection. Chosen to match the PRIOR per-request cap (200), which #686's
   * own reproduction already proved comfortably fast — raising the ceiling
   * without changing the unit of work that was already known-safe.
   */
  private static readonly BULK_OP_CHUNK_SIZE = 200;

  /**
   * MN-050: one values patch applied to many records; per-record validation,
   * partial failures reported.
   *
   * #653 — processed in chunks of BULK_OP_CHUNK_SIZE. Each record write is
   * already its own independent `update()` call (no enclosing transaction,
   * unchanged from before), so chunking here doesn't change per-record
   * atomicity — what it buys is a safe RETRY story: applying the same patch
   * to a record twice is a no-op difference, so a caller whose request was
   * interrupted mid-selection can simply resend the same record_ids and
   * pick up where it left off, re-touching already-applied records
   * harmlessly rather than needing the server to remember where it stopped.
   * A durable, pollable job with live per-chunk progress is real, separate
   * work — split to a follow-up ticket (#680's sibling gap, tracked
   * separately), since it needs new job-tracking tables and this codebase
   * allows only one drizzle migration in flight across all open PRs.
   *
   * Undo does NOT need a new table, though: `update()` already snapshots the
   * FULL pre-write state into `record_versions` on every real value change
   * (MN-231), in the same transaction as the write. `restorable` reports the
   * version id captured for each record that actually changed, so a caller
   * can undo the whole batch via `undoBatchUpdate` without this codebase
   * inventing a second snapshot mechanism.
   */
  /**
   * #1070 — for a write that runs later without the caller (the durable bulk job,
   * #694): resolve `values`' link targets now, against the caller's access, so an
   * unreadable target is refused at enqueue time instead of linked by the worker.
   */
  async assertLinkTargetsReadable(
    membership: Membership,
    databaseId: string,
    values: Record<string, unknown>,
  ): Promise<void> {
    const defs = await this.fieldDefs(databaseId);
    const validated = this.validateOrThrow(
      defs,
      await this.resolveUserInputs(membership.workspaceId, defs, values, membership.userId, membership),
    );
    if (validated.links) await this.planLinks(databaseId, defs, validated.links, membership);
  }

  async batchUpdate(
    workspaceId: string,
    databaseId: string,
    recordIds: string[],
    input: Record<string, unknown>,
    actorId: string,
    source: ChangeSource = 'human',
    /** #1070 — see createBatch's `options.membership`. */
    membership?: Membership,
    /** #1104 — the acting agent, so a gated agent's batch is held per record rather than slipping past the gate. */
    agentId?: string,
    agentName?: string,
  ) {
    const failed: Array<{ record_id: string; message: string }> = [];
    // #1104 — records whose update a per-agent gate staged for approval: neither updated nor failed.
    const held: Array<{ record_id: string; approval_id: string }> = [];
    const restorable: Array<{ record_id: string; version_id: string }> = [];
    let updated = 0;
    for (const batch of chunk(recordIds, RecordsService.BULK_OP_CHUNK_SIZE)) {
      for (const recordId of batch) {
        try {
          await this.update(workspaceId, databaseId, recordId, input, actorId, 0, source, agentId, agentName, membership);
          updated++;
          // The version row (if any) was just committed inside update()'s own
          // transaction — a no-op patch (value already equal) creates none,
          // which is correctly nothing to undo.
          const [version] = await this.db
            .select({ id: recordVersions.id })
            .from(recordVersions)
            .where(eq(recordVersions.recordId, recordId))
            .orderBy(desc(recordVersions.createdAt))
            .limit(1);
          if (version) restorable.push({ record_id: recordId, version_id: version.id });
        } catch (error) {
          if (error instanceof WriteHeldForApprovalException) {
            held.push({ record_id: recordId, approval_id: error.approvalId });
            continue;
          }
          failed.push({
            record_id: recordId,
            message: error instanceof Error ? (error as { message: string }).message : 'failed',
          });
        }
      }
    }
    return { updated, failed, restorable, held };
  }

  /**
   * #653 — undo a `batchUpdate` call by restoring each affected record to the
   * pre-edit snapshot `batchUpdate` reported in its `restorable` list.
   * Deliberately takes the caller's own `{record_id, version_id}` pairs
   * rather than re-deriving "the version right before now": re-deriving
   * would restore the WRONG snapshot if the record was edited again after
   * the batch ran, and `restoreVersion` already refuses a version id that
   * doesn't belong to the named record (a stale or forged pair 404s that one
   * entry rather than silently restoring an unrelated point in history).
   */
  async undoBatchUpdate(
    workspaceId: string,
    databaseId: string,
    restorable: Array<{ record_id: string; version_id: string }>,
    actorId: string,
    source: ChangeSource = 'human',
    /** #1104 — so a gated agent cannot undo its way around its gate (restoreVersion refuses it). */
    agentId?: string,
    agentName?: string,
  ) {
    const failed: Array<{ record_id: string; message: string }> = [];
    let restored = 0;
    for (const batch of chunk(restorable, RecordsService.BULK_OP_CHUNK_SIZE)) {
      for (const { record_id: recordId, version_id: versionId } of batch) {
        try {
          await this.restoreVersion(workspaceId, databaseId, recordId, versionId, actorId, source, agentId, agentName);
          restored++;
        } catch (error) {
          failed.push({
            record_id: recordId,
            message: error instanceof Error ? (error as { message: string }).message : 'failed',
          });
        }
      }
    }
    return { restored, failed };
  }

  /**
   * #653 — deleted in chunks of BULK_OP_CHUNK_SIZE, each its own transaction,
   * rather than one transaction spanning the caller's whole (now up to
   * 5000-record) selection. Soft-delete is idempotent per record (the
   * `isNull(deletedAt)` filter below excludes anything already gone), so a
   * caller whose request was interrupted mid-selection can safely resend the
   * same record_ids — already-deleted rows are silently skipped rather than
   * erroring or double-processing.
   */
  async batchDelete(
    workspaceId: string,
    databaseId: string,
    recordIds: string[],
    actorId: string,
    source: ChangeSource = 'human',
    /**
     * #542 Phase 2 — internal only, set exclusively by
     * ApprovalsService's own apply-on-approve job executor: an already-
     * approved gate calling back into this same method must not re-trigger
     * the check it just cleared (the policy is still enabled, so a second
     * check would stage a second approval forever rather than ever
     * deleting anything). No REST/MCP/agent caller passes this — they all
     * go through the public 5-arg signature, so this can only be reached
     * from code inside this codebase that explicitly opts in.
     */
    skipGate = false,
  ): Promise<{ deleted: number; record_ids: string[] } | PendingApprovalResult> {
    // Gated on the WHOLE requested selection, once, before any chunk runs —
    // per #542's own adversarial framing this is exactly the vector that
    // makes a single-record gate decorative if a bulk endpoint skips it.
    // batchDelete's chunking (see its own doc above) is a transaction-size/
    // idempotency concern only; the record set doesn't need a second,
    // per-chunk check for correctness.
    // ticket #1401 — the whole selection is refused (403) when it names an agent or a bound trigger the actor does not manage, before anything is deleted.
    await this.assertMayManageAgentRecords(workspaceId, databaseId, recordIds, actorId, 'remove');
    if (!skipGate) {
      const held = await this.checkDeleteGate(workspaceId, databaseId, recordIds, actorId, source);
      if (held) return held;
    }
    const allIds: string[] = [];
    const isAgentsDb = (await agentPackKind(this.db, databaseId)) === 'agents';
    for (const batch of chunk(recordIds, RecordsService.BULK_OP_CHUNK_SIZE)) {
      const rows = await this.db.query.records.findMany({
        where: and(
          eq(records.databaseId, databaseId),
          inArray(records.id, batch),
          isNull(records.deletedAt),
        ),
        columns: { id: true },
      });
      const ids = rows.map((r) => r.id);
      if (ids.length === 0) continue;
      await this.db.transaction(async (tx) => {
        await tx.update(records).set({ deletedAt: new Date() }).where(inArray(records.id, ids));
        if (isAgentsDb) await this.revokeAgentCredentialsIn(tx, workspaceId, ids); // ticket #1373
        await tx
          .insert(activityEvents)
          .values(
            ids.map((id) => ({
              workspaceId,
              recordId: id,
              actorId,
              type: 'record.deleted',
              payload: {},
              source,
              ...this.ambientAgent(source),
            })),
          );
      });
      ids.forEach((recordId) =>
        this.domainEvents.emit({
          type: 'record_deleted',
          workspaceId,
          databaseId,
          recordId,
          actorId,
          depth: 0,
        }),
      );
      allIds.push(...ids);
    }
    return { deleted: allIds.length, record_ids: allIds };
  }

  /**
   * #653 — chunked to match batchDelete's own treatment: each chunk is its
   * own transaction rather than one transaction spanning the whole (now up
   * to 5000-record) selection. Restore is idempotent per record (the
   * `isNotNull(deletedAt)` filter excludes anything already restored), so a
   * retry with the same record_ids is safe, same as batchDelete.
   */
  async batchRestore(
    workspaceId: string,
    databaseId: string,
    recordIds: string[],
    actorId: string,
    source: ChangeSource = 'human',
  ) {
    // ticket #1401 — restoring an agent (or a trigger bound to one) brings it back to work: the same "admin or manager" rule as deleting it.
    await this.assertMayManageAgentRecords(workspaceId, databaseId, recordIds, actorId, 'remove');
    await this.assertAgentCredentialMayNotRestoreAgents(databaseId, source); // ticket #1356
    const isAgentsDb = (await agentPackKind(this.db, databaseId)) === 'agents';
    const allIds: string[] = [];
    for (const batch of chunk(recordIds, RecordsService.BULK_OP_CHUNK_SIZE)) {
      const rows = await this.db.query.records.findMany({
        where: and(
          eq(records.databaseId, databaseId),
          inArray(records.id, batch),
          isNotNull(records.deletedAt),
        ),
        columns: { id: true },
      });
      const ids = rows.map((r) => r.id);
      if (ids.length === 0) continue;
      await this.db.transaction(async (tx) => {
        await tx.update(records).set({ deletedAt: null }).where(inArray(records.id, ids));
        const switchedOff = isAgentsDb ? await this.switchOffRestoredAgentsIn(tx, databaseId, ids) : new Set<string>(); // ticket #1373
        await tx
          .insert(activityEvents)
          .values(
            ids.map((id) => ({
              workspaceId,
              recordId: id,
              actorId,
              type: 'record.restored',
              payload: switchedOff.has(id) ? { agent_switched_off: true } : {},
              source,
            })),
          );
      });
      allIds.push(...ids);
    }
    return { restored: allIds.length };
  }

  async restore(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    actorId: string,
    source: ChangeSource = 'human',
  ) {
    const row = await this.db.query.records.findFirst({
      where: and(
        eq(records.id, recordId),
        eq(records.databaseId, databaseId),
        isNotNull(records.deletedAt),
      ),
    });
    if (!row) throw new NotFoundException('Record not found in trash');
    await this.assertMayManageAgentRecords(workspaceId, databaseId, [recordId], actorId, 'remove'); // ticket #1401
    await this.assertAgentCredentialMayNotRestoreAgents(databaseId, source); // ticket #1356
    const isAgentsDb = (await agentPackKind(this.db, databaseId)) === 'agents';
    await this.db.transaction(async (tx) => {
      await tx.update(records).set({ deletedAt: null }).where(eq(records.id, recordId));
      const switchedOff = isAgentsDb ? await this.switchOffRestoredAgentsIn(tx, databaseId, [recordId]) : new Set<string>(); // ticket #1373
      await tx.insert(activityEvents).values({
        workspaceId,
        recordId,
        actorId,
        type: 'record.restored',
        payload: switchedOff.has(recordId) ? { agent_switched_off: true } : {},
        source,
      });
    });
    // Re-read an agent: it comes back switched off (ticket #1373) and the answer must show the stored state.
    const restored = isAgentsDb ? ((await this.db.query.records.findFirst({ where: eq(records.id, recordId) })) ?? row) : row;
    const defs = await this.fieldDefs(databaseId);
    return this.project({ ...restored, deletedAt: null }, defs);
  }

  async listTrash(databaseId: string) {
    const cutoff = new Date(Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const rows = await this.db.query.records.findMany({
      where: and(
        eq(records.databaseId, databaseId),
        isNotNull(records.deletedAt),
        gt(records.deletedAt, cutoff),
      ),
      orderBy: [desc(records.deletedAt)],
      limit: 200,
    });
    /*
     * #406 — `number` is returned, not just id/title.
     *
     * /records/by-number filters `deletedAt IS NULL`, so once a record is in the
     * trash its public number resolves to a 404 everywhere. Without the number
     * here there was no path from "restore #42" to a record id at all — the id
     * only existed in a response nobody had a reason to keep. The restore
     * endpoints take uuids; this is what lets a caller find the uuid.
     */
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      title: r.title,
      deleted_at: r.deletedAt,
    }));
  }

  /**
   * The workhorse: POST /records/query (MN-012). Filter AST → SQL via the
   * compiler; multi-key sorts with NULLS FIRST/LAST (MN-252 — `input.nulls`,
   * default 'last'); keyset cursors with id tiebreaker; no sorts = manual
   * (position) order.
   */
  /**
   * The WHERE every count/aggregate over a database shares: not deleted, the optional title search, the compiled filter (the SAME
   * `compileFilter` the query path uses) and the caller's record-level narrowing (#474). ONE place, so a count that is built on top
   * of it (ticket #1152's catch-up count and its id selection) can never mean something other than what `aggregate` means.
   */
  async aggregateWhere(
    databaseId: string,
    input: { filter?: unknown; q?: string },
    currentUserId: string,
    membership?: Membership,
    defsIn?: FieldDef[],
    surfaceIn?: Awaited<ReturnType<RecordsService['narrowedQuerySurface']>>,
  ): Promise<SQL> {
    const defs = defsIn ?? (await this.fieldDefs(databaseId));
    let surface = surfaceIn;
    if (!surface) {
      const byApiName = new Map(defs.map((d) => [d.api_name, d]));
      for (const def of systemFieldDefsFor(byApiName.keys())) byApiName.set(def.api_name, def);
      surface = await this.narrowedQuerySurface(membership, defs, byApiName, databaseId); // #881
    }
    const titleExpr = await this.titleSqlFor(membership, databaseId); // #884

    const conditions: unknown[] = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
    if (input.q) conditions.push(sql`${titleExpr ?? records.title} ILIKE ${'%' + input.q + '%'}`);
    if (input.filter) {
      conditions.push(
        compileFilter(input.filter as FilterNode, { defs: surface.filterDefs, currentUserId, linkScope: surface.linkScope, titleExpr }),
      );
    }
    // #474 — the same narrowing list/query apply. Without this, a count/sum
    // over a database a guest only holds record-scoped grants in would
    // aggregate every record, not just theirs — a count leak on top of a
    // row-visibility leak, and #474's own routing explicitly named the
    // aggregate paths as required, not optional.
    const visibility = await this.recordVisibilityCondition(membership, databaseId);
    if (visibility) conditions.push(visibility);
    return and(...(conditions as SQL[])) as SQL;
  }

  /**
   * Count or aggregate WITHOUT pulling rows (#404).
   *
   * "How many contacts do we have?" was answered by fetching every row and
   * counting them in the model's head. On a 148-row x 22-column database that
   * produced 136,922 tokens against a 128,000-token window and simply failed —
   * and the shape is wrong twice over even when it fits:
   *
   *  1. A whole table crosses the context window to compute a single integer.
   *  2. It can only count what fits in ONE PAGE. If the query paginates, the
   *     model counts page one and reports it as the total — a confidently wrong
   *     number, which is #401's failure arriving by a different route.
   *
   * A bigger model does not fix this. The growth is in the DATA, so any fixed
   * window loses eventually; the shape has to change, not the ceiling.
   *
   * The filter is compiled by the SAME `compileFilter` the query path uses. That
   * is the point: a filtered count has to mean exactly what a filtered query
   * means, or the two disagree and the count becomes another thing nobody can
   * trust. Reimplementing the predicate here would be a second copy of the
   * hardest rule in the file.
   *
   * `count` needs no field. Every other op aggregates the numeric values of a
   * target field, in SQL, matching the rollup engine's semantics: non-numeric
   * and absent values are skipped rather than counted as zero, because a zero
   * would silently drag an average down.
   */
  async aggregate(
    databaseId: string,
    input: {
      op: 'count' | 'sum' | 'avg' | 'min' | 'max';
      field?: string;
      filter?: unknown;
      q?: string;
    },
    currentUserId: string,
    membership?: Membership,
  ): Promise<{
    op: string;
    field: string | null;
    value: number | null;
    filtered: boolean;
    /**
     * #360a — this number is EXACT, and that claim travels as data.
     *
     * "Here are 4 that look relevant" and "there are exactly 4" are different
     * claims, and a user cannot tell them apart unless we say which one they
     * got. The AC is explicit that it must be a FIELD rather than a phrasing
     * instruction: a model told to caveat its answers will sometimes forget, and
     * the one time it forgets is indistinguishable from a wrong count.
     *
     * Always true here, because this endpoint counts in SQL over the whole
     * matching set — there is no sampling and no pagination to be wrong about.
     * It is stated anyway rather than left implicit, so that when the semantic
     * half (#421) lands it returns the same SHAPE with `exact: false`, and a
     * caller reads one field instead of knowing which endpoint it called.
     */
    exact: true;
  }> {
    const defs = await this.fieldDefs(databaseId);
    const byApiName = new Map(defs.map((d) => [d.api_name, d]));
    for (const def of systemFieldDefsFor(byApiName.keys())) byApiName.set(def.api_name, def);
    const surface = await this.narrowedQuerySurface(membership, defs, byApiName, databaseId); // #881
    const where = await this.aggregateWhere(databaseId, { filter: input.filter, q: input.q }, currentUserId, membership, defs, surface);

    if (input.op === 'count') {
      const [row] = await this.db
        .select({ value: sql<number>`count(*)::int` })
        .from(records)
        .where(where);
      return {
        op: 'count',
        field: null,
        value: row?.value ?? 0,
        filtered: Boolean(input.filter || input.q),
        exact: true,
      };
    }

    // #750 — shared with groupedAggregate() via buildAggExpr(): same field
    // lookup, same computed_values-vs-values source, same numeric guard.
    // Read the value the same way the rest of the read path does: stored
    // values are keyed by field UUID (ADR-0002), and formulas/rollups live
    // in computed_values. A non-numeric value is SKIPPED, not zero — zero
    // would drag an average down and report a total that is quietly wrong.
    const expr = await this.buildAggExpr(input.op, input.field, surface.strictDefs);

    const [row] = await this.db
      .select({ value: sql<string | null>`${expr}` })
      .from(records)
      .where(and(where, expr.guard));
    return {
      op: input.op,
      field: input.field ?? null,
      value: row?.value == null ? null : Number(row.value),
      filtered: Boolean(input.filter || input.q),
      exact: true,
    };
  }

  /**
   * #750 — ONE value per group, in one query, rather than the caller running
   * `aggregate` once per column (which is what a board without this had to
   * do client-side against a single paginated page — undercounting every
   * column that didn't fit on it, per the ticket's own measurement).
   *
   * The per-op aggregate EXPRESSION (count/sum/avg/min/max — field lookup,
   * computed_values-vs-values source, the non-numeric guard) is shared with
   * `aggregate()` via `buildAggExpr()`, extracted from this ticket's own
   * work rather than left duplicated a second time. The filter/visibility
   * CONDITIONS are still built here, not shared — this method additionally
   * validates and compiles a group-by field, which `aggregate()` has no
   * concept of, so folding the two into one shared builder would hide that
   * difference behind a parameter neither call site's reader would expect.
   *
   * Grouping is supported for the field types a board can group by
   * (`boardGroupError` in views.service.ts) — select, workflow, single user,
   * date (with a required `group_by_granularity`), a binned number, the
   * single ("a") side of a one-to-many relation, text, and lookup — because
   * those are the types where "one column per value" has a single meaning.
   * A multi-person field and a many-sided relation are still refused with the
   * same reasoning `boardGroupError` states.
   *
   * #795 adds two the DASHBOARD widgets already offered and could therefore
   * only compute by paging the whole database into the browser:
   *  - `checkbox`: keys `'true'` / `'false'`; a record that never had the box
   *    set has no stored value and lands in the `null` group, exactly as the
   *    client's `groupKeysForRecord` has always bucketed it.
   *  - `multi_select`: ONE GROUP PER OPTION, and a record counts in EVERY one of
   *    its options' groups — so per-group counts can add up to MORE than the
   *    number of records. A record with no options goes in the `null` group.
   *    That is deliberate and is not what a board column means, which is why a
   *    board still refuses it.
   *
   * Group keys are the RAW stored value (an option id, a user id, a linked
   * record id, a bin index as a string, or a bucket's start date as
   * `YYYY-MM-DD` for a date field) and they stay that. Since ticket #1484 a
   * group also carries what the key stands for, ADDED next to it: `label`
   * (+ `category`) for an option, `name` for a person or a linked record, and
   * a number field's bin `label` (see `groupNames`). `created_at` and
   * `updated_at` group like a date field, in UTC, and need the granularity.
   */
  async groupedAggregate(
    databaseId: string,
    input: {
      op: 'count' | 'sum' | 'avg' | 'min' | 'max';
      field?: string;
      group_by: string;
      group_by_granularity?: 'week' | 'month' | 'quarter' | 'year';
      filter?: unknown;
      q?: string;
    },
    currentUserId: string,
    membership?: Membership,
  ): Promise<{
    op: string;
    field: string | null;
    group_by: string;
    groups: Array<{ key: string | null; label?: string; category?: string; name?: string; value: number | null }>;
    filtered: boolean;
    exact: true;
  }> {
    const defs = await this.fieldDefs(databaseId);
    const byApiName = new Map(defs.map((d) => [d.api_name, d]));
    for (const def of systemFieldDefsFor(byApiName.keys())) byApiName.set(def.api_name, def);
    const surface = await this.narrowedQuerySurface(membership, defs, byApiName, databaseId); // #881
    const titleExpr = await this.titleSqlFor(membership, databaseId); // #884

    const groupDef = surface.strictDefs.get(input.group_by);
    if (!groupDef) throw new UnprocessableEntityException(`unknown field "${input.group_by}"`);

    const numberBins = (groupDef.config?.['bins'] as Array<{ label: string; min: number | null; max: number | null }> | undefined) ?? [];
    if (
      groupDef.type === 'select' ||
      groupDef.type === 'workflow' ||
      groupDef.type === 'text' ||
      groupDef.type === 'lookup' ||
      groupDef.type === 'checkbox' ||
      groupDef.type === 'multi_select'
    ) {
      // groupable — one column per raw value (a multi_select: per option, see below).
    } else if (groupDef.type === 'date') {
      if (!input.group_by_granularity) {
        throw new UnprocessableEntityException(`grouping by a date field ("${input.group_by}") needs group_by_granularity`);
      }
    } else if (groupDef.type === 'created_at' || groupDef.type === 'updated_at') {
      // ticket #1484 — the two system timestamps bucket like a date field and ask for the same granularity.
      if (!input.group_by_granularity) {
        throw new UnprocessableEntityException(`grouping by "${input.group_by}" needs group_by_granularity`);
      }
    } else if (groupDef.type === 'user') {
      if (groupDef.config?.['multi'] === true) {
        throw new UnprocessableEntityException(
          `cannot group by "${input.group_by}" — a multi-person field would put one record in several groups`,
        );
      }
    } else if (groupDef.type === 'relation') {
      if (groupDef.config?.['multi'] !== false) {
        throw new UnprocessableEntityException(
          `cannot group by "${input.group_by}" — only the single side of a one-to-many relation can group (a many-to-many or the many side would put a record in several groups)`,
        );
      }
    } else if (groupDef.type === 'number') {
      if (numberBins.length === 0) {
        throw new UnprocessableEntityException(`configure bins on "${input.group_by}" before grouping by it`);
      }
    } else {
      throw new UnprocessableEntityException(
        `cannot group by a "${groupDef.type}" field — use a select, a multi-select, a checkbox, a single user, a date, a binned number, or a one-to-many relation`,
      );
    }

    const conditions: unknown[] = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
    if (input.q) conditions.push(sql`${titleExpr ?? records.title} ILIKE ${'%' + input.q + '%'}`);
    if (input.filter) {
      conditions.push(compileFilter(input.filter as FilterNode, { defs: surface.filterDefs, currentUserId, linkScope: surface.linkScope, titleExpr }));
    }
    // #474 — same narrowing the single-value aggregate() applies; a grouped
    // count is still a count, and must not leak rows (or whole GROUPS) a
    // guest with record-scoped access wouldn't otherwise see.
    const visibility = await this.recordVisibilityCondition(membership, databaseId);
    if (visibility) conditions.push(visibility);
    const where = and(...(conditions as SQL[]));

    // The group key expression, used for both the SELECT list and (via its
    // "key" alias, see below) the GROUP BY clause.
    let keyExpr: SQL;
    if (groupDef.type === 'relation') {
      const relationId = groupDef.config['relation_id'] as string;
      const side = (groupDef.config['side'] as 'a' | 'b' | undefined) ?? 'a';
      const myCol = side === 'a' ? 'from_record_id' : 'to_record_id';
      const otherCol = side === 'a' ? 'to_record_id' : 'from_record_id';
      // Scalar subquery, not a JOIN — a JOIN here would fan out one row per
      // link before the GROUP BY ever runs, over-counting every group. Same
      // "plain SQL aliasing, not drizzle's alias()" reasoning #657 already
      // documents on the sibling sort expression in query-compiler.ts.
      // `${records.id}` (rather than `sql.raw('"records"."id"')`) rendered
      // as a BARE `"id"` here — correct in the outer query's own SELECT
      // list, where "records" is the sole FROM table and needs no
      // qualifier, but WRONG inside this correlated subquery, where
      // unqualified `"id"` resolves to `record_links`'s own `id` column
      // instead of the outer row. That silently turned the correlation into
      // `rl.from_record_id = rl.id` — never true, so every group read NULL.
      // Explicit qualification, not a column reference, sidesteps drizzle's
      // context-dependent rendering entirely.
      keyExpr = sql`(SELECT rl.${sql.raw(otherCol)} FROM ${recordLinks} rl WHERE rl.relation_id = ${relationId} AND rl.${sql.raw(myCol)} = "records"."id" LIMIT 1)`;
    } else if (groupDef.type === 'date') {
      // Truncated to the first 10 chars before casting: a date field stores
      // either `YYYY-MM-DD` or a full ISO timestamp (`include_time`), and
      // bucketing only ever needs the date part. Casting the DATE-only
      // substring to `::date` (never `::timestamptz`) sidesteps timezone
      // entirely — a bare date has none, matching the client's own UTC-only
      // bucketing (date-buckets.ts) without needing to force a session
      // timezone here. The key returned is the bucket's START date, not the
      // client's compact key format ("2026-Q3") — unambiguous and directly
      // usable without a second parse.
      const raw = sql`(${records.values}->>${groupDef.id})`;
      const asDate = sql`NULLIF(substring(${raw} from 1 for 10), '')::date`;
      keyExpr = sql`(date_trunc(${input.group_by_granularity}, ${asDate}))::date`;
    } else if (groupDef.type === 'created_at' || groupDef.type === 'updated_at') {
      // ticket #1484 — a timestamptz column, bucketed in UTC whatever the session time zone is: `AT TIME ZONE 'UTC'` turns it into a
      // plain timestamp first, so date_trunc('week') starts on the ISO Monday (00:00 UTC) and 'month' on the 1st, the same buckets the
      // date-field branch above gives a stored date.
      const column = groupDef.type === 'created_at' ? records.createdAt : records.updatedAt;
      keyExpr = sql`(date_trunc(${input.group_by_granularity}, ${column} AT TIME ZONE 'UTC'))::date`;
    } else if (groupDef.type === 'number') {
      const source = sql`(${records.values}->>${groupDef.id})`;
      const numeric = sql`NULLIF(${source}, '')::numeric`;
      const cases = numberBins.map((bin, i) => {
        const lower = bin.min === null ? sql`TRUE` : sql`${numeric} >= ${bin.min}`;
        const upper = bin.max === null ? sql`TRUE` : sql`${numeric} < ${bin.max}`;
        return sql`WHEN ${numeric} IS NOT NULL AND ${lower} AND ${upper} THEN ${String(i)}`;
      });
      keyExpr = sql`(CASE ${sql.join(cases, sql` `)} ELSE NULL END)`;
      // The label is resolved AFTER the query returns, from `numberBins` in
      // JS, keyed by the same bin index — not a second SQL CASE. A SQL
      // label expression would need to either repeat this whole range-CASE
      // a second time (each repetition binds its embedded values to FRESH
      // `$n` parameters, so Postgres no longer sees it as the same
      // expression as the GROUP BY key — see the .as('key') comment below)
      // or reference the "key" output column from a sibling SELECT-list
      // expression, which plain SQL does not allow. `numberBins` is already
      // loaded from the field's own config with no extra query, so a JS
      // lookup is both simpler and correct.
    } else if (groupDef.type === 'lookup') {
      keyExpr = sql`(${records.computedValues}->>${groupDef.id})`;
    } else {
      // select, workflow, user (single), text — plain stored scalar.
      keyExpr = sql`(${records.values}->>${groupDef.id})`;
    }

    const aggExpr = await this.buildAggExpr(input.op, input.field, surface.strictDefs);

    // `.as(alias)` is what actually gives the SELECT list a real output
    // column name — passing a bare `sql` fragment as an object value gives
    // drizzle nothing to alias it with, so the column comes back unnamed and
    // `GROUP BY "key"` below has no column to find.
    let rows: Array<{ key: string | null; value: string | number | null }>;
    if (groupDef.type === 'multi_select') {
      // One row per (record, option): the option array is expanded in a LATERAL
      // subquery, so a record with three options is aggregated three times — once
      // into each option's group. DISTINCT keeps a (corrupt) duplicate option in
      // one record from counting that record twice. An empty, absent or non-array
      // value expands to a single NULL, i.e. the "no value" group, matching the
      // client's groupKeysForRecord.
      //
      // Explicit "records"."values" rather than `${records.values}`: drizzle drops
      // the table qualifier for a column inside its own SELECT list and renders it
      // inside a correlated subquery as something else (see the relation branch
      // above, which was bitten by exactly this), so the qualification is spelled out.
      const optionsJson = sql`("records"."values" -> ${groupDef.id})`;
      const grouped = await this.db.execute(sql`
        SELECT k.key AS key, ${aggExpr} AS value
        FROM "records"
        CROSS JOIN LATERAL (
          SELECT DISTINCT e AS key FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(${optionsJson}) = 'array' AND jsonb_array_length(${optionsJson}) > 0
                 THEN ${optionsJson} ELSE '[null]'::jsonb END
          ) AS e
        ) AS k
        WHERE ${input.op === 'count' ? where : and(where, aggExpr.guard)}
        GROUP BY k.key`);
      rows = grouped.rows as Array<{ key: string | null; value: string | number | null }>;
    } else {
      rows = (await this.db
        .select({ key: keyExpr.as('key'), value: aggExpr.as('value') })
        .from(records)
        .where(input.op === 'count' ? where : and(where, aggExpr.guard))
        // GROUP BY the output ALIAS ("key"), not keyExpr itself: passing the
        // same SQL object to both .select() and .groupBy() serializes it
        // TWICE, each time binding its embedded values (the field id) to a
        // fresh, separate `$n` parameter — so Postgres sees two syntactically
        // different expressions and refuses with "must appear in the GROUP BY
        // clause", even though they're identical at execution time. Grouping
        // by the SELECT list's own alias is one expression, unambiguous, and
        // exactly what a hand-written query would do here.
        .groupBy(sql`"key"`)) as Array<{ key: string | null; value: string | number | null }>;
    }

    const names = await this.groupNames(groupDef, rows.map((r) => r.key), databaseId, membership);
    return {
      op: input.op,
      field: input.op === 'count' ? null : (input.field ?? null),
      group_by: input.group_by,
      groups: rows.map((r) => {
        // Number bins: the key IS the bin index ("0", "1", ...) — resolved
        // to its human label here, from the field's own config, rather than
        // a second SQL expression (see the comment where keyExpr is built).
        const label = groupDef.type === 'number' && r.key != null ? numberBins[Number(r.key)]?.label : undefined;
        return {
          key: r.key,
          ...(label != null ? { label } : {}),
          // ticket #1484 — what the key stands for, ADDED next to it (the key is still the raw id).
          ...(r.key != null ? names.get(r.key) : {}),
          value: r.value == null ? null : Number(r.value),
        };
      }),
      filtered: Boolean(input.filter || input.q),
      exact: true,
    };
  }

  /**
   * ticket #1484 — what each group KEY of a grouped aggregate stands for, so a caller need not match an option id against
   * `describe_database` or a user id against `list_members` itself. Additive: the key stays the raw id and these ride next to it.
   *  - select / workflow / multi_select: `label`, and `category` when the option has one (a state's kind).
   *  - single user: `name` (the member's display name), for a caller who may list members. A guest, which includes a token bound to
   *    specific spaces or databases, cannot (`GET /members` is member-only), so it gets the id alone; the name is not a way round that.
   *  - relation: `name` (the linked record's title), narrowed like every other title this caller reads (#884). A target that is not a
   *    live record of the relation's far database gets no name.
   * A key with nothing to resolve (a deleted option, a removed user) simply has no extra field: never a made-up one.
   */
  private async groupNames(
    groupDef: FieldDef,
    keys: Array<string | null>,
    databaseId: string,
    membership: Membership | undefined,
  ): Promise<Map<string, { label?: string; category?: string; name?: string }>> {
    const out = new Map<string, { label?: string; category?: string; name?: string }>();
    const ids = [...new Set(keys.filter((k): k is string => k !== null))];
    if (ids.length === 0) return out;
    const uuids = ids.filter((id) => UUID_RE.test(id));
    if (groupDef.type === 'select' || groupDef.type === 'workflow' || groupDef.type === 'multi_select') {
      if (uuids.length === 0) return out;
      const options = await this.db.query.selectOptions.findMany({
        where: and(eq(selectOptions.fieldId, groupDef.id), inArray(selectOptions.id, uuids)),
      });
      for (const o of options) out.set(o.id, { label: o.label, ...(o.category ? { category: o.category } : {}) });
    } else if (groupDef.type === 'user') {
      if (membership?.role === 'guest') return out;
      const database = await this.db.query.databases.findFirst({ where: eq(databases.id, databaseId), columns: { workspaceId: true } });
      if (!database) return out;
      const people = await this.db
        .select({ id: user.id, name: user.name })
        .from(memberships)
        .innerJoin(user, eq(user.id, memberships.userId))
        .where(and(eq(memberships.workspaceId, database.workspaceId), inArray(memberships.userId, ids)));
      for (const p of people) out.set(p.id, { name: p.name });
    } else if (groupDef.type === 'relation') {
      if (uuids.length === 0) return out;
      const relation = await this.db.query.relations.findFirst({ where: eq(relations.id, groupDef.config['relation_id'] as string) });
      if (!relation) return out;
      const targetDatabaseId = groupDef.config['side'] === 'b' ? relation.databaseAId : relation.databaseBId;
      const targets = await this.db
        .select({ id: records.id, title: records.title })
        .from(records)
        .where(and(inArray(records.id, uuids), eq(records.databaseId, targetDatabaseId), isNull(records.deletedAt)));
      await this.narrowTitles(membership, targets);
      for (const t of targets) out.set(t.id, { name: t.title });
    }
    return out;
  }

  /**
   * The aggregate SELECT expression for `aggregate()`/`groupedAggregate()`
   * — count(*) needs no field and no numeric guard; sum/avg/min/max need
   * both, extracted here so the two callers can't drift on how a field's
   * raw stored value becomes a number (formula/rollup live in
   * computed_values, everything else in values; a non-numeric value is
   * SKIPPED via `guard`, never coerced to zero, which would drag an average
   * down and report a total that is quietly wrong).
   */
  private async buildAggExpr(
    op: 'count' | 'sum' | 'avg' | 'min' | 'max',
    field: string | undefined,
    byApiName: Map<string, FieldDef>,
  ): Promise<SQL & { guard: SQL }> {
    if (op === 'count') {
      const expr = sql`count(*)::int` as SQL & { guard: SQL };
      expr.guard = sql`TRUE`;
      return expr;
    }
    if (!field) {
      throw new UnprocessableEntityException(`"${op}" needs a field to aggregate; only "count" works without one`);
    }
    const def = byApiName.get(field);
    if (!def) throw new UnprocessableEntityException(`unknown field "${field}"`);
    const source =
      def.type === 'formula' || def.type === 'rollup' ? sql`${records.computedValues}->>${def.id}` : sql`${records.values}->>${def.id}`;
    const numeric = sql`NULLIF(${source}, '')::numeric`;
    const guard = sql`${source} ~ '^-?[0-9]+(\.[0-9]+)?$'`;
    const expr = (
      op === 'sum' ? sql`sum(${numeric})` : op === 'avg' ? sql`avg(${numeric})` : op === 'min' ? sql`min(${numeric})` : sql`max(${numeric})`
    ) as SQL & { guard: SQL };
    expr.guard = guard;
    return expr;
  }

  /**
   * #474 — the record-level narrowing `list`/`query` need alongside
   * `attachLinks`' existing chip-withholding. `DatabasesService.assertAccess`
   * already let a record-scoped-only guest THROUGH the gate (see its own
   * #474 comment); this is what stops the actual ROWS from including
   * anything beyond what they were granted, once they're past it.
   *
   * Returns `null` for the common case (admin/member, or a guest with a
   * space/database grant here) — no extra query, no extra condition, and
   * `list`/`query` behave exactly as before this existed (AC #5/#6). Only
   * pays the extra `visibleRecordIds` lookup for a guest with no broader
   * grant on this database.
   */
  private async recordVisibilityCondition(
    membership: Membership | undefined,
    databaseId: string,
  ): Promise<SQL | null> {
    if (!membership || membership.role !== 'guest') return null;
    const database = await this.db.query.databases.findFirst({
      where: eq(databases.id, databaseId),
      columns: { id: true, spaceId: true },
    });
    if (!database) return null;
    const scoped = await this.access.visibleRecordIds(membership, database);
    if (!scoped) return null; // broader grant here — unrestricted, as today
    // Empty ids: a grant reaches this database (assertAccess already
    // required one), but resolved to nothing live (e.g. every granted
    // record was since soft-deleted) — match nothing rather than everything.
    return inArray(records.id, [...scoped.ids]);
  }

  /**
   * #884 — does THIS caller see the LOCAL title (hidden inputs shown as "—") for records of this database?
   *
   * True for a narrowed caller (a guest, which includes a token bound to specific spaces/databases) when the database's
   * computed title references a lookup/rollup whose far side the caller cannot read in full: the stored `title` then
   * contains another database's data. Everyone else (admin, member, a guest with a grant on every input's database) sees
   * the full title. Two callers seeing different titles for ONE record is DELIBERATE, the same as a rollup value
   * (#824/#937): a computed value is a function of the caller's access, and the title is a computed value nobody
   * treated as one. Do not "fix" the inconsistency by serving the full title.
   */
  private titleNarrowedFor(membership: Membership, databaseId: string): Promise<boolean> {
    return memoizeForRequest(`title-narrowed:${membership.workspaceId}:${membership.userId}:${membership.bound ? 'b' : 'g'}:${databaseId}`, async () => {
      const defs = await this.fieldDefs(databaseId);
      const titleDef = this.computedTitleDef(defs);
      if (!titleDef || !this.titleReferencesCrossRecord(titleDef, defs)) return false;
      const surface = await this.narrowedQuerySurface(membership, defs, new Map(defs.map((d) => [d.api_name, d])), databaseId);
      const refs = new Set(formulaRefs(titleDef.config['ast'] as FormulaNode));
      return [...surface.hiddenDerived].some((name) => refs.has(name));
    });
  }

  /**
   * #884 — HISTORY of a computed title. The stored trail (activity events, record versions, field changes) holds the FULL
   * title at the moment each change was made, hidden inputs included, and the local variant of a PAST title was never
   * stored, so for a caller who sees the local title the past values are shown as "—" and the CURRENT one is the live
   * local title. Narrowed at READ time only: the stored rows are never rewritten (the trail is the real history and an
   * admin keeps seeing it; the same ruling as #845). Returns true when the caller's titles for this database are narrowed.
   */
  async titleHistoryRedacted(membership: Membership | undefined, databaseId: string): Promise<boolean> {
    return membership?.role === 'guest' ? this.titleNarrowedFor(membership, databaseId) : false;
  }

  /**
   * #884 — the SQL a query must use for the title column: the local title for a caller who sees it, else undefined (the
   * column itself). A `#<number>` fallback covers rows the backfill has not reached, so "not computed yet" never matches,
   * sorts or reveals the full title.
   */
  private async titleSqlFor(membership: Membership | undefined, databaseId: string): Promise<SQL | undefined> {
    if (!membership || membership.role !== 'guest') return undefined;
    if (!(await this.titleNarrowedFor(membership, databaseId))) return undefined;
    return sql`COALESCE(${records.titleLocal}, '#' || ${records.number}::text)`;
  }

  /**
   * #884 — the title column for a query that spans DATABASES (global search): a CASE that yields the local title for every
   * database this caller sees the local title of, and the stored title elsewhere. undefined when nothing is narrowed
   * (everyone but a guest, and a guest with no such database), so the ordinary query is untouched.
   */
  async titleSqlForWorkspace(membership: Membership | undefined, workspaceId: string): Promise<SQL | undefined> {
    if (!membership || membership.role !== 'guest') return undefined;
    const computed = await this.db
      .select({ databaseId: fields.databaseId })
      .from(fields)
      .innerJoin(databases, eq(databases.id, fields.databaseId))
      .where(
        and(
          eq(databases.workspaceId, workspaceId),
          eq(fields.type, 'title'),
          isNull(fields.deletedAt),
          sql`${fields.config}->>'name_mode' = 'computed'`,
        ),
      );
    const narrowed: string[] = [];
    for (const { databaseId } of computed) if (await this.titleNarrowedFor(membership, databaseId)) narrowed.push(databaseId);
    if (narrowed.length === 0) return undefined;
    return sql`CASE WHEN ${inArray(records.databaseId, narrowed)} THEN COALESCE(${records.titleLocal}, '#' || ${records.number}::text) ELSE ${records.title} END`;
  }

  /**
   * #884 — `narrowTitles` for a RESPONSE: walks the value and narrows every `{ id, title }` it finds (the record itself,
   * its relation chips, a list of them). For the write endpoints (create, update, upsert, duplicate, move, restore) and
   * trash, whose return values are built in the service without a caller and so were serving the full title back to
   * the guest who wrote the record. A no-op for anyone but a guest.
   */
  async narrowTitlesDeep<T>(membership: Membership | undefined, value: T): Promise<T> {
    if (!membership || membership.role !== 'guest') return value;
    const items: Array<{ id: string; title: string }> = [];
    const walk = (v: unknown, depth: number) => {
      if (depth > 4 || v === null || typeof v !== 'object') return;
      if (Array.isArray(v)) {
        for (const x of v) walk(x, depth + 1);
        return;
      }
      const o = v as Record<string, unknown>;
      if (typeof o['id'] === 'string' && typeof o['title'] === 'string') items.push(o as { id: string; title: string });
      for (const x of Object.values(o)) walk(x, depth + 1);
    };
    walk(value, 0);
    await this.narrowTitles(membership, items);
    return value;
  }

  /**
   * #909 — the titles a PUBLIC or PORTAL view serves: computed from the fields the share PUBLISHES, and nothing else (Otto,
   * 2026-10-14). An anonymous viewer has no member access to compute against, so the share's own field allowlist is the access
   * model: an input the share does not publish is shown as "—" (the way #884 redacts), never blanked, because the record itself
   * is legitimately shown. Returns the overrides only (record id → title); empty when the database's title is not computed or
   * every input it references is published, so an author who published the field sees no change.
   *
   * `published` is every api_name the share serves (columns and relation columns). `rows` are the query rows as the view
   * resolved them: a published lookup/rollup input is taken from the row's own resolved value.
   */
  async titlesForShare(
    databaseId: string,
    rows: ReadonlyArray<{ id: string; number: number | null; values: Record<string, unknown> }>,
    published: ReadonlySet<string>,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (rows.length === 0) return out;
    const defs = await this.fieldDefs(databaseId);
    const titleDef = this.computedTitleDef(defs);
    if (!titleDef) return out;
    const byApi = new Map(defs.map((d) => [d.api_name, d]));
    const hidden = new Set(
      formulaRefs(titleDef.config['ast'] as FormulaNode).filter((ref) => {
        const def = byApi.get(ref);
        return !!def && def.type !== 'title' && !published.has(ref);
      }),
    );
    if (hidden.size === 0) return out;
    const raw = await this.db.query.records.findMany({ where: inArray(records.id, rows.map((r) => r.id)), columns: { id: true, values: true } });
    const rawById = new Map(raw.map((r) => [r.id, r.values as Record<string, unknown>]));
    const labelByOption = await this.loadSelectLabels(defs);
    for (const row of rows) {
      const valuesById = { ...(rawById.get(row.id) ?? {}) };
      const cross = new Map<string, unknown>();
      for (const def of defs) {
        if (def.type === 'lookup' || def.type === 'rollup' || def.type === 'relation') {
          cross.set(def.api_name, hidden.has(def.api_name) ? '—' : (row.values[def.api_name] ?? null));
        } else if (hidden.has(def.api_name)) {
          valuesById[def.id] = '—';
        }
      }
      out.set(row.id, this.computeTitle(titleDef, defs, valuesById, row.number, labelByOption, cross));
    }
    return out;
  }

  /**
   * #909 — `narrowTitles` for an ANONYMOUS reader (a public or portal share): a relation chip carries the TARGET record's title,
   * and a viewer with no membership can read nothing outside the share, so a target whose computed title is built from a
   * lookup/rollup shows its local title (the lookup input as "—"), the same value a guest with no grant on the far side sees.
   * A target whose title references nothing cross-record is left alone.
   */
  async narrowTitlesForAnonymous(items: Array<{ id: string; title: string }>): Promise<void> {
    if (items.length === 0) return;
    const ids = [...new Set(items.map((i) => i.id))];
    const rows = await this.db
      .select({ id: records.id, databaseId: records.databaseId, number: records.number, titleLocal: records.titleLocal })
      .from(records)
      .where(inArray(records.id, ids));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const decided = new Map<string, boolean>();
    for (const item of items) {
      const row = byId.get(item.id);
      if (!row) continue;
      let narrowed = decided.get(row.databaseId);
      if (narrowed === undefined) {
        const defs = await this.fieldDefs(row.databaseId);
        const titleDef = this.computedTitleDef(defs);
        narrowed = !!titleDef && this.titleReferencesCrossRecord(titleDef, defs);
        decided.set(row.databaseId, narrowed);
      }
      if (narrowed) item.title = row.titleLocal ?? (row.number != null ? `#${row.number}` : '');
    }
  }

  /**
   * #884 — replace each item's `title` with what THIS caller may see, in place. A no-op for anyone but a guest (admin,
   * member and system callers are untouched), so the ordinary path costs nothing. Called at every exit that serves a
   * record's title: the record itself, relation chips, search, recent, favourites, trash, history.
   * A record whose local title has not been computed yet (a row from before #884 that the boot backfill has not reached)
   * shows `#<number>`: never the full title, because the safe answer to "not computed yet" is "not shown".
   */
  async narrowTitles(membership: Membership | undefined, items: Array<{ id: string; title: string }>): Promise<void> {
    if (!membership || membership.role !== 'guest' || items.length === 0) return;
    const ids = [...new Set(items.map((i) => i.id))];
    const rows = await this.db
      .select({ id: records.id, databaseId: records.databaseId, number: records.number, titleLocal: records.titleLocal })
      .from(records)
      .where(inArray(records.id, ids));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const decided = new Map<string, boolean>();
    for (const item of items) {
      const row = byId.get(item.id);
      if (!row) continue;
      let narrowed = decided.get(row.databaseId);
      if (narrowed === undefined) {
        narrowed = await this.titleNarrowedFor(membership, row.databaseId);
        decided.set(row.databaseId, narrowed);
      }
      if (narrowed) item.title = row.titleLocal ?? (row.number != null ? `#${row.number}` : '');
    }
  }

  /**
   * #881 — narrowing was applied to what a RESPONSE contains and never to what a QUERY can ask, so
   * a rollup whose value a guest was correctly shown as 0 still filtered and sorted on its true
   * value (a binary search recovered it), and `has [id]` on a relation confirmed a link to a record
   * the guest cannot read. This is the query-side counterpart of `attachLinks`' narrowing.
   *
   * For a NARROWED caller (a guest, which includes a token bound to specific spaces or databases):
   *  - a rollup, lookup or formula derived from a relation whose target the caller cannot read in
   *    full is REMOVED from the set of fields a query may name. It then goes down the very same
   *    "unknown field" path as a field that does not exist, so the refusal is not an oracle: the
   *    messages are identical down to the "Available fields" list, which cannot name it either.
   *  - a relation field is kept for filtering but evaluated over ONLY the links the caller can
   *    read (`linkScope`), so `has [hidden id]` answers exactly what `has [id that does not exist]`
   *    answers. It is removed from the sort / group-by / aggregate set, which would order or
   *    bucket by the far side's titles.
   * Everyone else (admin, member, a guest with a space or database grant on the target) gets the
   * maps back unchanged: ordinary filtering and sorting are not touched.
   */
  private async narrowedQuerySurface(
    membership: Membership | undefined,
    defs: FieldDef[],
    byApiName: Map<string, FieldDef>,
    databaseId: string,
  ): Promise<{
    filterDefs: Map<string, FieldDef>;
    strictDefs: Map<string, FieldDef>;
    linkScope: Map<string, 'none' | string[]> | undefined;
    /** #884 — api_names of the lookups/rollups whose far side this caller cannot read in full. */
    hiddenDerived: Set<string>;
  }> {
    if (!membership || membership.role !== 'guest') {
      return { filterDefs: byApiName, strictDefs: byApiName, linkScope: undefined, hiddenDerived: new Set() };
    }
    // Per relation field: 'full' (the caller reads the whole target), or what they may see of it (#1308: shared with the usage counter).
    const reach = await relationFieldReach(this.db, this.access, membership, defs);
    const isFull = (fieldId: string) => reach.get(fieldId) === 'full';
    const tainted = derivedFieldTaint(defs, byApiName, reach);

    const filterDefs = new Map(byApiName);
    const strictDefs = new Map(byApiName);
    // ticket #1227 — a field the caller may not read is not one they may filter, sort or group by either: the machine name is
    // recoverable one letter at a time through `contains`. Removed from the set, so the refusal is the same "unknown field" as for
    // a field that does not exist.
    for (const def of (await this.runnerIdentityGuard(membership, databaseId, defs)).hidden) {
      filterDefs.delete(def.api_name);
      strictDefs.delete(def.api_name);
    }
    for (const def of defs) {
      if (def.type === 'relation') {
        if (!isFull(def.id)) strictDefs.delete(def.api_name);
      } else if (tainted(def)) {
        filterDefs.delete(def.api_name);
        strictDefs.delete(def.api_name);
      }
    }
    const linkScope = new Map<string, 'none' | string[]>();
    for (const [fieldId, r] of reach) if (r !== 'full') linkScope.set(fieldId, r);
    const hiddenDerived = new Set<string>();
    for (const def of defs) if ((def.type === 'lookup' || def.type === 'rollup') && tainted(def)) hiddenDerived.add(def.api_name);
    return { filterDefs, strictDefs, linkScope: linkScope.size ? linkScope : undefined, hiddenDerived };
  }

  async query(
    databaseId: string,
    input: QueryRecordsInput,
    currentUserId: string,
    membership?: Membership,
  ) {
    const defs = await this.fieldDefs(databaseId);
    const byApiName = new Map(defs.map((d) => [d.api_name, d]));
    // #351: overlay the canonical system-field registry so built-in columns
    // (number, updated_by, …) are addressable in filter+sort by their canonical
    // api_names — ADDITIVELY, so a real user/stored field of the same name (e.g. a
    // database with its own `number` field) always wins and is never shadowed.
    for (const def of systemFieldDefsFor(byApiName.keys())) byApiName.set(def.api_name, def);
    const surface = await this.narrowedQuerySurface(membership, defs, byApiName, databaseId);
    const titleExpr = await this.titleSqlFor(membership, databaseId); // #884
    const nullsFirst = input.nulls === 'first';
    const sorts: SortSpec[] = validateSorts(input.sorts, surface.strictDefs);

    const conditions: unknown[] = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
    if (input.q) conditions.push(sql`${titleExpr ?? records.title} ILIKE ${'%' + input.q + '%'}`);
    if (input.filter) {
      conditions.push(compileFilter(input.filter, { defs: surface.filterDefs, currentUserId, linkScope: surface.linkScope, titleExpr }));
    }
    const visibility = await this.recordVisibilityCondition(membership, databaseId);
    if (visibility) conditions.push(visibility);

    if (input.cursor) {
      const decoded = decodeQueryCursor(input.cursor, sorts.length);
      if (sorts.length > 0) {
        conditions.push(
          cursorCondition(
            sorts,
            (decoded.v ?? []).map((value, i) => reviveSortValue(value, sorts[i]!.def.type)),
            decoded.id,
            nullsFirst,
            titleExpr,
          ),
        );
      } else {
        const after = or(
          gt(records.position, String(decoded.p)),
          and(eq(records.position, String(decoded.p)), gt(records.id, decoded.id)),
        );
        conditions.push(after!);
      }
    }

    const nullsClause = nullsFirst ? sql`NULLS FIRST` : sql`NULLS LAST`;
    const orderBy =
      sorts.length > 0
        ? [
            ...sorts.map((s) =>
              s.direction === 'asc'
                ? sql`${sortExpr(s.def, titleExpr)} ASC ${nullsClause}`
                : sql`${sortExpr(s.def, titleExpr)} DESC ${nullsClause}`,
            ),
            asc(records.id),
          ]
        : [asc(records.position), asc(records.id)];

    const rows = await this.db
      .select()
      .from(records)
      .where(and(...(conditions as Parameters<typeof and>)))
      .orderBy(...(orderBy as SQL[]))
      .limit(input.limit + 1);

    const page = rows.slice(0, input.limit);
    const hasMore = rows.length > input.limit;
    const last = page[page.length - 1];

    let nextCursor: string | null = null;
    if (hasMore && last) {
      nextCursor =
        sorts.length > 0
          ? encodeQueryCursor({
              // #884 — the cursor is client-readable: for a caller on the LOCAL title it must carry the local title, never the full one.
              v: sorts.map((s) => extractSortValue(titleExpr ? { ...last, title: last.titleLocal ?? (last.number != null ? `#${last.number}` : '') } : last, s.def)),
              id: last.id,
            })
          : encodeQueryCursor({ p: last.position, id: last.id });
    }

    return {
      data: await this.attachLinks(
        page.map((r) => this.project(r, defs)),
        defs,
        membership,
      ),
      next_cursor: nextCursor,
      has_more: hasMore,
    };
  }

  /** Simple list: manual (position) order, optional q title search, keyset cursor. */
  /**
   * Ticket #1263 — the value a CANDIDATE formula would have on up to `limit` of the caller's most recent records. READ-ONLY by
   * construction: it selects rows and evaluates, and nothing here writes a record, a field or a computed value.
   *
   * It does not re-implement evaluation. The candidate is appended to the database's real field defs as a transient formula def and
   * the page goes through the same `attachLinks` the list/get routes use, so the preview sees exactly what a read would: lookups and
   * rollups resolved first, relation chips narrowed to what `membership` can read (#469), guest record scope (#474) and title
   * narrowing (#884). A second evaluator would pass for the cases it copied and drift on the rest.
   */
  async previewFormulaSamples(
    databaseId: string,
    ast: FormulaNode,
    resultType: string,
    limit: number,
    membership?: Membership,
  ): Promise<Array<{ record_id: string; number: number | null; title: string; value: unknown }>> {
    const PREVIEW_API_NAME = '__formula_preview__';
    const defs = await this.fieldDefs(databaseId);
    const candidate: FieldDef = {
      id: '00000000-0000-0000-0000-000000000000',
      api_name: PREVIEW_API_NAME,
      type: 'formula',
      config: { ast, result_type: resultType },
    };
    const conditions = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
    const visibility = await this.recordVisibilityCondition(membership, databaseId);
    if (visibility) conditions.push(visibility);
    const rows = await this.db.query.records.findMany({
      where: and(...conditions),
      orderBy: [desc(records.createdAt), desc(records.id)],
      limit,
    });
    const projected = await this.attachLinks(
      rows.map((r) => this.project(r, defs)),
      [...defs, candidate],
      membership,
    );
    return projected.map((r) => ({
      record_id: r.id,
      number: r.number ?? null,
      title: r.title,
      value: r.values[PREVIEW_API_NAME] ?? null,
    }));
  }

  async list(
    databaseId: string,
    opts: { limit: number; cursor?: string; q?: string },
    membership?: Membership,
  ) {
    const defs = await this.fieldDefs(databaseId);
    const conditions = [eq(records.databaseId, databaseId), isNull(records.deletedAt)];
    const listTitleExpr = await this.titleSqlFor(membership, databaseId); // #884
    if (opts.q) conditions.push(sql`${listTitleExpr ?? records.title} ILIKE ${'%' + opts.q + '%'}`);
    const visibility = await this.recordVisibilityCondition(membership, databaseId);
    if (visibility) conditions.push(visibility);

    if (opts.cursor) {
      const decoded = decodeCursor(opts.cursor);
      const after = or(
        gt(records.position, decoded.position),
        and(eq(records.position, decoded.position), gt(records.id, decoded.id)),
      );
      conditions.push(after!);
    }

    const rows = await this.db.query.records.findMany({
      where: and(...conditions),
      orderBy: [asc(records.position), asc(records.id)],
      limit: opts.limit + 1,
    });

    const page = rows.slice(0, opts.limit);
    const hasMore = rows.length > opts.limit;
    const lastRow = page[page.length - 1];
    return {
      data: await this.attachLinks(
        page.map((r) => this.project(r, defs)),
        defs,
        membership,
      ),
      next_cursor: hasMore && lastRow ? encodeCursor(lastRow.position, lastRow.id) : null,
      has_more: hasMore,
    };
  }
}

function stripNulls(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
}

/**
 * #229 AC5 — true iff `err` is a Postgres unique-violation (SQLSTATE 23505)
 * raised by one of FieldsService's dynamic `field_unique_<id>` indexes; this is
 * the race assertUniqueValuesOrThrow's pre-check can't close (two concurrent
 * writes both pass the pre-check, then race to insert). Mirrors
 * DatabasesService's isSlugUniqueViolation: match on `code` AND a `constraint`
 * of the expected shape so an unrelated 23505 is never swallowed, walking
 * `.cause` since drizzle wraps the original pg DatabaseError.
 */
function uniqueFieldIdFromViolation(err: unknown): string | undefined {
  for (let cur: unknown = err; cur != null; cur = (cur as { cause?: unknown }).cause) {
    if (typeof cur !== 'object') break;
    const e = cur as { code?: unknown; constraint?: unknown };
    if (
      e.code === '23505' &&
      typeof e.constraint === 'string' &&
      e.constraint.startsWith('field_unique_')
    ) {
      const hex = e.constraint.slice('field_unique_'.length);
      if (/^[0-9a-f]{32}$/.test(hex)) {
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      }
    }
  }
  return undefined;
}

/**
 * Topological order so formula-over-formula chains resolve (save-time cap = 5).
 * Shared by attachFormulas (read-time, page-scoped) and materializeFormulas
 * (write-time, persisted) — same ordering, two different destinations.
 */
function orderFormulasByDependency(formulaDefs: FieldDef[]): FieldDef[] {
  const ordered: FieldDef[] = [];
  const remaining = new Set(formulaDefs);
  for (let pass = 0; pass < 6 && remaining.size > 0; pass++) {
    for (const def of [...remaining]) {
      const refs = new Set<string>();
      const walk = (n: {
        kind: string;
        api_name?: string;
        operand?: unknown;
        left?: unknown;
        right?: unknown;
        args?: unknown[];
      }) => {
        if (n.kind === 'ref' && n.api_name) refs.add(n.api_name);
        if (n.operand) walk(n.operand as never);
        if (n.left) walk(n.left as never);
        if (n.right) walk(n.right as never);
        (n.args as never[] | undefined)?.forEach((a) => walk(a));
      };
      walk(def.config['ast'] as never);
      const blocked = [...remaining].some((other) => other !== def && refs.has(other.api_name));
      if (!blocked) {
        ordered.push(def);
        remaining.delete(def);
      }
    }
  }
  ordered.push(...remaining); // defensive: cycles saved before the guard still evaluate (to null)
  return ordered;
}

/**
 * MN-260 spike finding, resolved for rollup by MN-267: rollups had NO
 * recompute-on-related-record-change plumbing when this was first written
 * (attachRollups was purely a read-time, per-fetched-page computation, and no
 * subscriber on DomainEventsService touched rollups at all). That plumbing now
 * exists — RollupInvalidationSubscriber + RecordsService.invalidateRollupsForChange/
 * recomputeRollupsForRelationField, persisting into the same `computed_values`
 * column formula already uses — so a formula that depends on a rollup is safe
 * to materialize: the rollup's own materialized value is what gets read (see
 * materializeFormulas' `computed` lookup), not a value computed as if the
 * related record's total were always null.
 *
 * `lookup` stays excluded — it has no materialization/invalidation plumbing of
 * its own (a separate ticket, if ever addressed), so a formula reaching into
 * one would still silently compute as if the looked-up value were always
 * null. This walks the formula's full dependency chain (through other
 * formulas, and now through rollups too) and excludes it from
 * materialization/SORTABLE only if it ever reaches a lookup.
 */
/**
 * #392 — every field type query()'s sort accepts. Extracted to module scope
 * (was a local inside query()) so validateSorts() below is the ONE place a
 * sort spec is validated — a scheduled automation's top-N selection (#392)
 * reuses this exact function rather than a second, drifting copy of the same
 * rules (#375/#380/#383/#399/#408/#422's pattern).
 *
 * #657 — the SET itself now comes from @storyos/schemas (SORTABLE_FIELD_TYPES),
 * the one list apps/web's own `SORTABLE` (view-toolbar.tsx) should import too
 * instead of hand-copying — that hand-copy is exactly how `user` (and, before
 * this ticket, `relation`) drifted out of sync between the two.
 */
const SORTABLE_FIELD_TYPES = new Set<string>(SHARED_SORTABLE_FIELD_TYPES);

/**
 * Validate a caller's sort spec against a database's real fields, exactly as
 * query() has always done, and resolve each to its FieldDef (#392). Throws
 * UnprocessableEntityException naming the offending field — never a silent
 * reorder or a silent drop, whether the caller is a saved view's query() or a
 * scheduled automation's top-N selection.
 */
export function validateSorts(
  sorts: Array<{ field: string; direction: 'asc' | 'desc' }>,
  byApiName: Map<string, FieldDef>,
): SortSpec[] {
  return sorts.map((s) => {
    const def = byApiName.get(s.field);
    if (!def) throw new UnprocessableEntityException(`unknown sort field "${s.field}"`);
    if (
      !SORTABLE_FIELD_TYPES.has(def.type) ||
      ((def.type === 'user' || def.type === 'relation') && def.config['multi'] === true)
    ) {
      throw new UnprocessableEntityException(`cannot sort by ${def.type} field "${s.field}"`);
    }
    // MN-260/MN-267: a formula is only sortable if its materialized value can
    // be trusted — i.e. it never (transitively) reaches a `lookup` field.
    // `rollup` is no longer excluded here (see formulaDependsOnlyOnOwnRecord's
    // doc comment) — it has real invalidation plumbing now, same as a formula
    // referencing another formula.
    // #300: first/last rollups are materialized and invalidated now, so the
    // #286 refusal here is gone. The refusal was correct while the premise
    // held — sorting by a value that was never stored orders the page by null
    // and reads as a sort that was ignored.
    if (def.type === 'formula' && !formulaDependsOnlyOnOwnRecord(def, byApiName)) {
      throw new UnprocessableEntityException(
        `cannot sort by formula field "${s.field}" — it depends on a related record (through a lookup), which isn't materialized yet`,
      );
    }
    return { def, direction: s.direction };
  });
}

export function formulaDependsOnlyOnOwnRecord(def: FieldDef, byApiName: Map<string, FieldDef>): boolean {
  const visited = new Set<string>();
  const walk = (ast: FormulaNode): boolean => {
    for (const apiName of formulaRefs(ast)) {
      if (visited.has(apiName)) continue; // already cleared, or mid-cycle (cycles are save-time rejected anyway)
      visited.add(apiName);
      const target = byApiName.get(apiName);
      if (!target) continue; // dangling ref resolves to null at eval time — not a cross-record concern
      if (target.type === 'lookup') return false;
      /*
       * #300 — a relation ref (`count({Issues})`) is no longer excluded.
       *
       * #298 kept it out for the right reason: a cross-record value frozen at
       * this record's own write time is stale the moment a linked record
       * changes. What changed is not the reasoning but the plumbing —
       * invalidateRollupsForChange now recomputes these on exactly the events
       * that can move them, the same guarantee that earned rollups (MN-267)
       * their place here.
       *
       * A LOOKUP is still excluded above: lookups are resolved purely at read
       * time and nothing recomputes a materialized copy of one.
       */
      if (target.type === 'formula') {
        const targetAst = target.config['ast'] as FormulaNode | undefined;
        if (targetAst && !walk(targetAst)) return false;
      }
    }
    return true;
  };
  const ast = def.config['ast'] as FormulaNode | undefined;
  return ast ? walk(ast) : true;
}

function extractSortValue(row: RecordRow, def: { id: string; type: string; option_order?: string[] }): unknown {
  if (def.type === 'id') return row.number;
  if (def.type === 'title') return row.title;
  if (def.type === 'created_at') return row.createdAt.toISOString();
  if (def.type === 'updated_at') return row.updatedAt.toISOString();
  if (def.type === 'created_by') return row.createdBy;
  if (def.type === 'updated_by') return row.updatedBy;
  if (def.type === 'formula' || def.type === 'rollup') {
    const raw = (row.computedValues as Record<string, unknown>)[def.id];
    return raw === undefined ? null : raw;
  }
  const raw = (row.values as Record<string, unknown>)[def.id];
  // #961 — a choice field sorts by the RANK of its option (see sortExpr), so the keyset cursor must carry the rank, not the id.
  if (def.type === 'select' || def.type === 'workflow' || def.type === 'multi_select') {
    return optionRank(def.option_order, def.type === 'multi_select' ? (Array.isArray(raw) ? raw[0] : undefined) : raw);
  }
  return raw === undefined ? null : raw;
}

function reviveSortValue(value: unknown, type: string): unknown {
  if (value === null) return null;
  if (type === 'created_at' || type === 'updated_at') return new Date(String(value));
  return value;
}

interface QueryCursor {
  v?: unknown[];
  p?: string;
  id: string;
}

function encodeQueryCursor(cursor: QueryCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function decodeQueryCursor(
  cursor: string,
  expectedSortCount: number,
): Required<Pick<QueryCursor, 'id'>> & QueryCursor {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as QueryCursor;
    if (typeof parsed.id !== 'string') throw new Error();
    if (expectedSortCount > 0) {
      if (!Array.isArray(parsed.v) || parsed.v.length !== expectedSortCount) throw new Error();
    } else if (typeof parsed.p !== 'string') {
      throw new Error();
    }
    return parsed as Required<Pick<QueryCursor, 'id'>> & QueryCursor;
  } catch {
    throw new UnprocessableEntityException('Invalid cursor');
  }
}

function encodeCursor(position: string, id: string): string {
  return Buffer.from(JSON.stringify({ position, id })).toString('base64url');
}

function decodeCursor(cursor: string): { position: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as {
      position: string;
      id: string;
    };
    if (typeof parsed.position !== 'string' || typeof parsed.id !== 'string') throw new Error();
    return parsed;
  } catch {
    throw new UnprocessableEntityException('Invalid cursor');
  }
}
