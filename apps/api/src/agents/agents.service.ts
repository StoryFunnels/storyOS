import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { assertDatabaseInWorkspace } from '../records/database-scope';
import { and, asc, desc, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { blocksToMarkdown, markdownToBlocks, TOKEN_SCOPE_RANK } from '@storyos/schemas';
import type { AutomationAction, FilterNode, TokenScope } from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import {
  activityEvents,
  automations as automationsTable,
  databases as databasesTable,
  fields as fieldsTable,
  memberships as membershipsTable,
  recordFieldChanges,
  records as recordsTable,
  relations as relationsTable,
  selectOptions,
} from '../db/schema';
import type { ChangeSource } from '../db/schema';
import { spaceCanHoldDatabases } from '../access/access.service';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { compileFilter } from '../records/query-compiler';
import { RecordsService } from '../records/records.service';
import { readTriggerCondition, writeTriggerCondition } from './trigger-condition';
import type { TriggerCondition } from './trigger-condition';
import type { ProjectedRecord } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { SpacesService } from '../workspaces/spaces.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { AutomationActionsService } from '../automations/actions.service';
import { JobRunnerService } from '../automations/job-runner.service';
import { ApprovalsService } from '../automations/approvals.service';
import { agentProposedActionOf } from '../automations/approval-snapshot';
import { NotificationsService } from '../notifications/notifications.service';
import { EntitlementsService } from '../billing/entitlements.service';
import { ActivationService } from '../workspaces/activation.service';
import { AiCreditsService } from '../billing/ai-credits.service';
import { CommentsService } from '../comments/comments.service';
import type { CommentSegment } from '../comments/comments.service';
import {
  AI_CREDIT_MARKUP_MULTIPLIER,
  STORYOS_AI_RUN_PLACEHOLDER_COST_CENTS,
} from '../billing/plans';
import { asAgentRuntime } from '../records/runtime-owned-fields';
import { asActingAgent } from '../records/agent-write-context';
import { WriteHeldForApprovalException } from '../common/write-held-for-approval.exception';
import { deriveAgentPrincipal, scopeForRole } from './agent-principal';
import type { AgentPrincipal } from './agent-principal';
import { defaultManagedAiClient } from './managed-ai-client';
import {
  pickRuntime,
  proposedActionPayloadSchema,
  RUN_CLASS_BY_LABEL,
  RUN_CLASS_LABEL,
  skillsLoadStep,
  stepsToMarkdown,
} from './agent-runtime';
import { AgentPersonalityStore } from './agent-personality.store';
import { AgentContractStore } from './agent-contract.store';
import { effectiveApprovals, effectiveTargets, targetEntriesText } from './agent-contract.logic';
import { parseTargetList } from './agent-contract.targets';
import type { AgentRuntime, AgentRunAgent, AgentRunSkill, AgentStep, ProposedAction } from './agent-runtime';
import { SkillsService } from '../skills/skills.service';
import { formatSkillRefs, parseSkillRefs, skillRefDisplay } from '../skills/skill-refs';
import { AgentWakesService } from '../runners/agent-wakes.service';
import type { EnqueueResult, WakeRow } from '../runners/agent-wakes.service';
import type { WakeReason } from '../runners/wake.constants';
import { BUDGET_FIELD_NAMES } from '../runners/agent-budget';
import { EXIT_LABEL, RUNNER_RUN_FIELD_NAMES, addCost, addUsage, capSummary } from '../runners/run-record';
import type { RunResult } from '../runners/run-record';

type Database = typeof databasesTable.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Base backoff between run-execution retries; doubles per attempt (#212). */
const DEFAULT_RETRY_DELAY_MS = 50;

/** The Run record's "Trigger" select labels — how a run came to be.
 * 'Automation' (MN-109 Phase A) is a regular automation rule or button —
 * schedule / record event / button — as opposed to the Architect's
 * state-transition bindings ('State change', #212). */
export type RunTrigger = 'Manual' | 'State change' | 'Automation';

/**
 * Guardrails a caller can layer onto a dispatch (MN-109 Phase A). All optional
 * and additive — omitting this object entirely (every pre-existing caller)
 * preserves dispatchRun's exact prior behavior.
 */
export interface DispatchRunGuardrails {
  /** Further caps the agent's own declared Scopes for this run only — can
   * only narrow, never widen (ADR-0010 §2). */
  scopeCap?: string[];
  /** If set, any proposed action whose kind isn't listed here is staged for
   * approval regardless of the agent's own Approval policy. */
  allowedActionKinds?: string[];
  /** Hard cap on steps executed this attempt. Exceeding it fails the run with
   * a clear reason rather than truncating it silently. */
  maxSteps?: number;
  /** Refuse to execute (Failed immediately, before any step runs) if the run's
   * classified cost would exceed this many cents. Only meaningful for a
   * 'storyos_ai'-classified run — non_ai/your_own_ai runs have no cost to
   * compare against yet. */
  maxCostCents?: number;
  /** Never apply a proposed action for real — log what would happen instead. */
  dryRun?: boolean;
}

/**
 * What the Run's `Pending action` holds while a run is Waiting approval (#210).
 *
 * The staged action, plus the steps that led to it. The steps ride along because
 * approve/reject have to re-render the whole log with their verdict appended,
 * and `Steps` is a rendered BlockNote document — parsing markdown back out of
 * blocks to append one line would be a lossy round trip. This blob is the run's
 * suspended state; `Steps` is its human-readable projection.
 */
interface StagedAction {
  action: ProposedAction;
  steps: AgentStep[];
  /** The immutable dispatch-time ceiling. Approval can preserve or narrow it, never widen it. */
  principal?: AgentPrincipal;
  /** Provider usage already incurred before this run parked. */
  usage?: { tokensIn: number; tokensOut: number };
}

/** Parse a Run's `Pending action` JSON, or null if it isn't staged/parseable. */
function parseStaged(raw: unknown): StagedAction | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as StagedAction;
    return parsed && typeof parsed === 'object' && parsed.action ? parsed : null;
  } catch {
    return null;
  }
}

/** Everything the shared run path needs, independent of how it was triggered. */
export interface DispatchRunInput {
  workspaceId: string;
  agentsDb: Database;
  runsDb: Database;
  /** The agent record to run. Callers decide what `Enabled: false` means. */
  agentRecord: ProjectedRecord;
  trigger: RunTrigger;
  /** The record that triggered this run — the agent's context (ADR-0010 §5). */
  inputRecordId?: string;
  /**
   * The identity the run acts as: the agent's owner and their scope ceiling.
   * `deriveAgentPrincipal` can only narrow it, never widen it (ADR-0010 §2).
   */
  owner: { userId: string; scope: TokenScope };
  /** Extra execution attempts after the first (ADR-0010 §5). Default 0. */
  retries?: number;
  retryDelayMs?: number;
  /** The triggering event's depth, carried into the agent's own writes. */
  depth?: number;
  /** MN-109 Phase A: a run_agent action's `prompt` — overrides the agent's own
   * Goal for this run only. Undefined for every pre-existing caller. */
  promptOverride?: string;
  /** MN-109 Phase A guardrails — see DispatchRunGuardrails. */
  guardrails?: DispatchRunGuardrails;
  /**
   * ticket #1130: the person whose action caused this run, for the wake's access check (they must be able to read the record
   * and the agent). Defaults to `owner` (a person at their keyboard); null is a system cause with nobody to check.
   */
  requestedBy?: string | null;
  /** ticket #1130: why, when the trigger's own label is not the reason (a relation binding is `assigned`). */
  wakeReason?: WakeReason;
  /** ticket #1130: idempotency for a replay of the same event. */
  sourceKey?: string;
  /**
   * ticket #1175 / ADR-0021 §1: this dispatch is one firing of a scheduled rule. A `Your own AI` agent is then woken ONCE per
   * firing with NO record (the rule's selection is the agent's to read), keyed by this string so a second tick, a second replica
   * or a retried job re-delivers the same wake instead of making another. Other AI modes ignore it: they run per record, as before.
   */
  scheduleSlot?: string;
  /** ticket #1130: a wake that already exists for this dispatch (a mention or a decided approval): only its Run is made here. */
  wake?: WakeRow;
}

/**
 * Agents + Runs system databases (MN-214a / #209, ADR-0010 —
 * docs/decisions/ADR-0010-agentic-os-engine.md).
 *
 * The keystone of the Agentic OS foundation: an agent is a first-class *record*
 * in an ordinary StoryOS database, not a bespoke drizzle table. Making agents
 * records means views, filters, comments, permissions and export all work on
 * them for free (ADR-0010 §1). This service provisions those databases the same
 * way the GitHub integration provisions its pack — idempotently, found-by-name,
 * with no migration.
 */
@Injectable()
export class AgentsService implements OnModuleInit {
  private readonly logger = new Logger(AgentsService.name);

  /**
   * The dispatch-time runtime choice (#205). Swappable in tests, like
   * GithubService.fetcher — it is the seam a managed/BYO driver plugs into.
   */
  runtimeFor: (agent: AgentRunAgent) => AgentRuntime = (agent) =>
    pickRuntime(agent, defaultManagedAiClient());

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly spaces: SpacesService,
    private readonly databasesService: DatabasesService,
    private readonly fields: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly relationsService: RelationsService,
    /** #210: applies an approved action — the executor buttons/automations use. */
    private readonly actions: AutomationActionsService,
    /** #210: asks the owner, through the Inbox they already watch. */
    private readonly notifications: NotificationsService,
    /** MN-168: the non-AI allowance a run_class='non_ai' run is checked and counted against. */
    private readonly entitlements: EntitlementsService,
    /** #980: the ONE definition of "an AI client is connected" (a person's token OR a hosted-MCP OAuth connection). */
    private readonly activation: ActivationService,
    /** MN-188/MN-189: the prepaid-credit ledger a run_class='storyos_ai' run decrements. */
    private readonly aiCredits: AiCreditsService,
    /** #44: posts a delegated run's outcome back onto the record it was delegated on. */
    private readonly comments: CommentsService,
    /** MN-109 Phase A: the durable queue a run_agent automation action runs
     * through — an agent run is long-running like the external kinds MN-253
     * built this for, so it registers 'run_agent' the same way MN-256/257/
     * 258/259/263's provider modules register theirs. */
    private readonly jobs: JobRunnerService,
    /** #603 — the shared approval-gate storage/lifecycle both this service
     * and automation actions now create/resolve through. AgentsModule
     * already imports AutomationsModule (one-way), so this needs no new
     * module wiring. */
    private readonly approvals: ApprovalsService,
    /** ticket #1106: resolves the skills an agent names, at run time, as its owner sees them. */
    private readonly skillsService: SkillsService,
    /** ticket #1130 / ADR-0021: the wake queue a `Your own AI` dispatch enqueues into instead of producing a finished handoff Run. */
    private readonly wakes: AgentWakesService,
    /** ticket #1515: the agent's personality, read fresh when a run STARTS (never cached), so an edit is used by the next run. */
    private readonly personalities: AgentPersonalityStore,
    /** ticket #1517: the signed contract a run is held to (read fresh at dispatch; an unsigned draft is never read). */
    private readonly contractStore: AgentContractStore,
  ) {}

  /**
   * ticket #1106 / #1110 — the skills an agent's "Skills" field names (one line each: a name, or a name plus the id it is linked to),
   * resolved AT RUN TIME as the agent's owner. A line with an id is followed by id (a renamed skill is still found); a name-only line is
   * matched by name once and the id is then written onto the line (`linkByName`), so the next rename is survived too. `missing` lists
   * every named skill that cannot be found, so the caller fails the run naming it.
   */
  private async resolveAgentSkills(
    workspaceId: string,
    ownerUserId: string,
    raw: string,
    agentsDbId?: string,
    agentId?: string,
  ): Promise<{ loaded: AgentRunSkill[]; missing: string[] }> {
    const refs = parseSkillRefs(raw);
    if (refs.length === 0) return { loaded: [], missing: [] };
    const membership = await this.db.query.memberships.findFirst({
      where: and(eq(membershipsTable.workspaceId, workspaceId), eq(membershipsTable.userId, ownerUserId)),
    });
    // dispatch only runs for an active owner (resolveAgentOwner), so this is defensive: with no membership nothing is visible.
    if (!membership) return { loaded: [], missing: refs.map(skillRefDisplay) };
    const { loaded, missing, linked } = await this.skillsService.resolveRefs(membership, ownerUserId, refs);
    if (linked.length > 0 && agentsDbId && agentId) {
      // Best effort: a failed write-back must never fail a run that has everything it needs; the name still resolves next time.
      await this.linkByName(workspaceId, agentsDbId, agentId, ownerUserId, raw, linked).catch((e) => this.logger.warn(`Could not record skill ids on agent ${agentId}: ${String(e)}`));
    }
    return {
      loaded: loaded.map((k) => ({ id: k.id, name: k.name, whenToUse: k.when_to_use, instructions: k.instructions })),
      missing,
    };
  }

  /**
   * ticket #1110 — record the id of each skill a name-only line resolved to, so a later rename does not break the agent. Only the lines
   * that matched are rewritten (the label is kept as typed); every other line, a skill a person attached by hand included, is left
   * exactly as it is. The pack's "was this agent edited" hash is over labels only, so this write never reads as an edit.
   */
  private async linkByName(
    workspaceId: string,
    agentsDbId: string,
    agentId: string,
    ownerUserId: string,
    raw: string,
    linked: Array<{ label: string; id: string }>,
  ): Promise<void> {
    const byLabel = new Map(linked.map((l) => [l.label, l.id] as const));
    const next = formatSkillRefs(parseSkillRefs(raw).map((r) => (!r.id && byLabel.has(r.label) ? { label: r.label, id: byLabel.get(r.label)! } : r)));
    if (next === raw.trim()) return;
    await asAgentRuntime(() => this.recordsService.update(workspaceId, agentsDbId, agentId, { skills: next }, ownerUserId));
  }

  /** MN-109 Phase A: register the run_agent job kind at bootstrap. The moment
   * this runs, actions.service.ts's execute() routes any `run_agent` action
   * through the durable queue automatically (JobRunnerService.hasExecutor) —
   * no change needed there. */
  onModuleInit(): void {
    this.registerWakeRunHooks();
    this.jobs.registerExecutor(
      'run_agent',
      async (payload) => {
        const action = payload['action'] as Extract<AutomationAction, { type: 'run_agent' }>;
        const ctx = payload['ctx'] as {
          workspaceId: string;
          databaseId: string;
          recordId: string | null;
          actorId: string;
          depth?: number;
          schedule?: { ruleId: string; firedFor: string; actionIndex: number };
          ruleId?: string | null;
        };
        const run = await this.runFromAutomation({
          // #1074: whose decision this run is — the rule's author (a button has no rule: the person who pressed it).
          authorId: await this.automationAuthor(ctx.ruleId ?? ctx.schedule?.ruleId ?? null, ctx.actorId),
          workspaceId: ctx.workspaceId,
          agentRef: action.agent,
          // Phase A's only supported target: the record that fired the rule
          // or button (absent for a webhook_received rule, but run_agent is
          // never in WEBHOOK_SAFE_ACTIONS, so that combination 422s at save
          // time before it ever reaches here).
          inputRecordId: ctx.recordId ?? undefined,
          // Carries the SAME depth the rule's own actions.execute() call used
          // (already incremented past the triggering event) — without this an
          // agent's write-back through a job would always look like depth 0
          // and the automations loop guard could never bound a cycle.
          depth: ctx.depth ?? 0,
          prompt: action.prompt,
          toolScope: action.tool_scope,
          maxSteps: action.max_steps,
          maxCostCents: action.max_cost_cents,
          dryRun: action.dry_run,
          // ticket #1130: the person behind the rule's firing, for a Your-own-AI agent's wake access check.
          requestedBy: ctx.actorId ?? null,
          // ticket #1175: one firing of one action of one rule = one wake, however many records the rule selected or times this job runs.
          scheduleSlot: ctx.schedule ? `schedule:${ctx.schedule.ruleId}:${ctx.schedule.actionIndex}:${ctx.schedule.firedFor}` : undefined,
        });
        return { runId: run.id, status: run.values['status'] };
      },
      { timeoutClass: 'long' },
    );
  }

  /**
   * The pack's databases, as far as they have been provisioned. Public because
   * the trigger subscriber (#212) resolves the pack from a bare workspace id —
   * a domain event carries no membership.
   */
  async findPackDbs(workspaceId: string) {
    // #318: only FLAGGED databases are candidates. Matching on name alone meant
    // a user's own database called "Runs" could be handed to the agent runtime,
    // which would then write run records into it and mutate its schema.
    // Deterministic order so a duplicated flag can't make the pack move between
    // calls.
    // #1063: found by the fixed KEY, not the display name, so a system database can be renamed or relabelled safely.
    const all = await this.db.query.databases.findMany({
      where: and(eq(databasesTable.workspaceId, workspaceId), eq(databasesTable.isSystem, true), inArray(databasesTable.systemKey, ['agents', 'agent_runs', 'agent_triggers'])),
      orderBy: [asc(databasesTable.createdAt), asc(databasesTable.id)],
    });
    return {
      agentsDb: all.find((d) => d.systemKey === 'agents'),
      runsDb: all.find((d) => d.systemKey === 'agent_runs'),
      triggersDb: all.find((d) => d.systemKey === 'agent_triggers'),
    };
  }

  /**
   * Ticket #1096 — the pack for a caller that ACTS ON an existing agent or run (run, delegate, approve/reject, activity, bindings).
   * Provisioning belongs to whatever creates the first agent (`ensurePack`: setup_agents, a pack/Architect build with agents). A
   * workspace with no Agents database cannot hold an agent, so the answer is the same 404 a missing agent gives, WITHOUT
   * creating a space and three databases as a side effect of asking. With an Agents database it is exactly `ensurePack`, which
   * still back-fills Runs / Agent Triggers on an older workspace.
   */
  private async ensurePackForExisting(membership: Membership, what = 'Agent'): Promise<{ agentsDb: Database; runsDb: Database; triggersDb: Database; created: boolean }> {
    const { agentsDb, runsDb } = await this.findPackDbs(membership.workspaceId);
    if (!agentsDb && !runsDb) throw new NotFoundException(`${what} not found`);
    return this.ensurePack(membership);
  }

  /** Add a field to a pack database if it isn't there yet, found by api_name. */
  private async ensureField(
    databaseId: string,
    apiName: string,
    spec: Parameters<FieldsService['create']>[1],
  ): Promise<void> {
    const existing = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, apiName)),
    });
    if (!existing) await this.fields.create(databaseId, spec);
  }

  /**
   * ticket #1180: what a manager can set on an agent that runs on a Runner. `tools` = extra MCP tool names (comma-separated; the default
   * record-work set is always offered), `model` = the model the tool runs it on (empty = the customer's own default). Validated on write
   * (records.service.ts assertAgentSettingsWritable) and read at claim (agent-wakes.service.ts). No migration: a field is a row, added
   * for a new workspace and for one whose Agents database predates it alike. ONE query once both exist (this runs on every ensure).
   */
  private async ensureAgentSettingsFields(agentsDbId: string): Promise<void> {
    const have = new Set(
      (await this.db.select({ apiName: fieldsTable.apiName }).from(fieldsTable).where(and(eq(fieldsTable.databaseId, agentsDbId), inArray(fieldsTable.apiName, ['tools', 'model', 'target_spaces', ...BUDGET_FIELD_NAMES])))).map((r) => r.apiName),
    );
    if (!have.has('tools')) await this.fields.create(agentsDbId, { display_name: 'Tools', type: 'text', config: { multiline: true } });
    if (!have.has('model')) await this.fields.create(agentsDbId, { display_name: 'Model', type: 'text', config: {} });
    // ticket #1195: the spaces an agent works in (names or ids, comma-separated). Resolved to the space's databases AT CALL TIME
    // (agents/agent-scope.ts), never expanded at hire. Back-filled like Tools and Model: a field is a row, no migration.
    if (!have.has('target_spaces')) await this.fields.create(agentsDbId, { display_name: 'Target spaces', type: 'text', config: {} });
    // ticket #1138: the monthly budget, in tokens and in runs. Empty = no limit. Whole numbers; the write guard (records.service.ts) refuses anything else.
    if (!have.has('monthly_token_budget')) await this.fields.create(agentsDbId, { display_name: 'Monthly token budget', type: 'number', config: {} });
    if (!have.has('monthly_run_cap')) await this.fields.create(agentsDbId, { display_name: 'Monthly run cap', type: 'number', config: {} });
  }

  /**
   * #1133 / ADR-0021 §5-6: the run record a Runner run leaves. No migration: a field is a row, added here for a new workspace and for
   * a workspace whose Runs database predates it alike. Idempotent and ONE query once they all exist (this runs on every ensure,
   * which every dispatch calls), and a run that predates a field simply has no value for it, the honest answer, never a guessed one.
   * All of them are runtime-owned (records/runtime-owned-fields.ts). `Agent` and `Input record` (the agent and the record),
   * `Started at` and `Finished at` are the fields created with the database.
   */
  async ensureRunnerRunFields(runsDbId: string): Promise<void> {
    const have = new Set(
      (await this.db.select({ apiName: fieldsTable.apiName }).from(fieldsTable).where(and(eq(fieldsTable.databaseId, runsDbId), inArray(fieldsTable.apiName, [...RUNNER_RUN_FIELD_NAMES])))).map((r) => r.apiName),
    );
    const specs: Record<(typeof RUNNER_RUN_FIELD_NAMES)[number], Parameters<FieldsService['create']>[1]> = {
      wake_reason: { display_name: 'Wake reason', type: 'text', config: {} },
      runner: { display_name: 'Runner', type: 'text', config: {} },
      tool: { display_name: 'Tool', type: 'text', config: {} },
      tool_version: { display_name: 'Tool version', type: 'text', config: {} },
      exit: {
        display_name: 'Exit',
        type: 'select',
        config: {},
        options: [
          { label: EXIT_LABEL.ok, color: 'green' },
          { label: EXIT_LABEL.error, color: 'red' },
          { label: EXIT_LABEL.limit_reached, color: 'gold' },
          { label: EXIT_LABEL.aborted, color: 'brown' },
          { label: EXIT_LABEL.timeout, color: 'red' },
        ],
      },
      // Tokens as the tool reported them. EMPTY when it did not: never zero-filled (CLAUDE.md, never guess numbers).
      tokens_in: { display_name: 'Tokens in', type: 'number', config: {} },
      tokens_out: { display_name: 'Tokens out', type: 'number', config: {} },
      // ticket #1486: what the tool says the tokens would have cost at API prices. An ESTIMATE, not a bill (a subscription is not billed per
      // token), and EMPTY when the tool did not say: never 0. The Runs database's older `cost` field is what StoryOS charged, a different thing.
      estimated_cost_usd: { display_name: 'Estimated cost (USD)', type: 'number', config: { format: 'currency', currency_code: 'USD', precision: 4 } },
      // The model exactly as the tool named it, version and all. Never mapped, shortened or guessed; empty when the tool did not say.
      model: { display_name: 'Model', type: 'text', config: {} },
      summary: { display_name: 'Summary', type: 'text', config: { multiline: true } },
      session_id: { display_name: 'Session id', type: 'text', config: {} },
      limit_resumes_at: { display_name: 'Limit resumes at', type: 'date', config: { include_time: true } },
      // ticket #1498: the person who stopped the run (a user field, so it reads as a name) and when.
      stopped_by: { display_name: 'Stopped by', type: 'user', config: {} },
      stopped_at: { display_name: 'Stopped at', type: 'date', config: { include_time: true } },
    };
    for (const name of RUNNER_RUN_FIELD_NAMES) if (!have.has(name)) await this.fields.create(runsDbId, specs[name]);
  }

  /**
   * #114: mark Runs."Pending action" hidden-by-default on an existing pack.
   * Idempotent — reads the current config and only writes when `entity_hidden`
   * isn't already set, so re-ensuring a pack costs nothing. Config merges, so
   * this preserves whatever else lives in the field's config.
   */
  private async hidePendingActionField(runsDbId: string): Promise<void> {
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, runsDbId), eq(fieldsTable.apiName, 'pending_action')),
    });
    if (!field) return; // pre-#210 pack without the field — ensureField created it above with the flag
    const config = (field.config ?? {}) as Record<string, unknown>;
    if (config['entity_hidden'] === true) return;
    await this.fields.update(runsDbId, field.id, { config: { entity_hidden: true } });
  }

  /** Add an option to a select/multi_select field if it isn't there yet, by
   * label — the same idempotent-backfill shape ensureField() uses, one level
   * down (MN-109 Phase A's "Automation" Trigger option on pre-existing packs). */
  private async ensureSelectOption(
    databaseId: string,
    apiName: string,
    label: string,
    color: string,
  ): Promise<void> {
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, apiName)),
    });
    if (!field) return; // field doesn't exist on this pack version — nothing to add the option to
    const existingOptions = await this.db.query.selectOptions.findMany({
      where: eq(selectOptions.fieldId, field.id),
    });
    if (existingOptions.some((o) => o.label === label)) return;
    await this.fields.addOption(databaseId, field.id, { label, color });
  }

  /**
   * Ticket #1056 — "Schedule" was a label nothing dispatched with: a run on a schedule is a rule's run_agent action, recorded as
   * 'Automation'. A pack provisioned before this still offers it on the Agents and Runs "Trigger" fields; retire it where no record uses it.
   */
  private async retireScheduleTrigger(agentsDbId: string, runsDbId: string): Promise<void> {
    await this.retireSelectOption(agentsDbId, 'trigger', 'Schedule');
    await this.retireSelectOption(runsDbId, 'trigger', 'Schedule');
  }

  /**
   * Remove a select option by label from a pre-existing pack, but ONLY where nothing uses it (no confirm, so a record or a rule that
   * does keeps it and this stays silent). Idempotent, and best-effort: ensuring a pack must never fail because of a retired label.
   */
  private async retireSelectOption(databaseId: string, apiName: string, label: string): Promise<void> {
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, apiName)),
    });
    if (!field) return;
    const option = (await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, field.id) })).find(
      (o) => o.label === label,
    );
    if (!option) return;
    try {
      await this.fields.removeOption(databaseId, field.id, option.id, { confirm: false });
    } catch {
      /* in use (or a rule leans on it): leave it; there is nothing wrong with a label that something still uses */
    }
  }

  /** label → option id for a select/multi_select field, for writing values. */
  async optionIdsByLabel(
    databaseId: string,
    apiName: string,
  ): Promise<Map<string, string>> {
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, apiName)),
    });
    const options = field
      ? await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, field.id) })
      : [];
    return new Map(options.map((o) => [o.label, o.id]));
  }

  /** option id → label, for reading multi_select values back off a record. */
  private async optionLabelsById(
    databaseId: string,
    apiName: string,
  ): Promise<Map<string, string>> {
    const byLabel = await this.optionIdsByLabel(databaseId, apiName);
    return new Map([...byLabel].map(([label, id]) => [id, label]));
  }

  /**
   * Find-or-create the "Agentic OS" space + the "Agents" and "Runs" databases
   * and their fields. Idempotent by database name: a second call returns the
   * same databases and adds nothing (mirrors GithubService.ensurePack).
   *
   * Each database is provisioned independently, so a workspace provisioned
   * before #209 (Agents only) gains Runs on its next ensure.
   */
  async ensurePack(
    membership: Membership,
  ): Promise<{ agentsDb: Database; runsDb: Database; triggersDb: Database; created: boolean }> {
    const existing = await this.findPackDbs(membership.workspaceId);
    if (existing.agentsDb && existing.runsDb && existing.triggersDb) {
      // A complete pack skips every back-fill below; the retired "Schedule" label must still go (ticket #1056).
      await this.retireScheduleTrigger(existing.agentsDb.id, existing.runsDb.id);
      // ticket #1130: and a pack provisioned before relation bindings gains their field (idempotent, one lookup once it exists).
      await this.ensureField(existing.triggersDb.id, 'relation_field', { display_name: 'Relation field', type: 'text', config: {} });
      // ticket #1324 follow-up: and a trigger's condition (a record filter, JSON text). A field is a row: no migration.
      await this.ensureField(existing.triggersDb.id, 'condition', { display_name: 'Condition', type: 'text', config: { multiline: true } });
      await this.ensureRunnerRunFields(existing.runsDb.id); // ticket #1133: and the run record's fields
      await this.ensureAgentSettingsFields(existing.agentsDb.id); // ticket #1180: and the agent's Tools and Model
      return {
        agentsDb: existing.agentsDb,
        runsDb: existing.runsDb,
        triggersDb: existing.triggersDb,
        created: false,
      };
    }

    const allSpaces = await this.spaces.list(membership);
    const space =
      // Ticket #1173: a personal space is never where the Agentic OS databases go, whatever it is named.
      allSpaces.find((s) => spaceCanHoldDatabases(s) && s.name === 'Agentic OS') ??
      (await this.spaces.create(membership.workspaceId, { name: 'Agentic OS', icon: '🤖' }));

    let agentsDb = existing.agentsDb;
    if (!agentsDb) {
      agentsDb = (await this.databasesService.create(membership, {
        space_id: space.id,
        name: 'Agents',
        // #318/#1063: flagged and keyed at creation — this is how findPackDbs locates it.
        is_system: true,
        system_key: 'agents',
        icon: '🤖',
      })) as Database;

      // The record title is the agent name (the auto title field). Everything else
      // is the agent's definition per ADR-0010 §1.
      const agentFields: Array<Parameters<FieldsService['create']>[1]> = [
        { display_name: 'Goal', type: 'rich_text', config: {} },
        { display_name: 'Instructions', type: 'rich_text', config: {} },
        {
          display_name: 'Scopes',
          type: 'multi_select',
          config: {},
          options: [
            { label: 'read', color: 'blue' },
            { label: 'write', color: 'orange' },
            { label: 'admin', color: 'red' },
          ],
        },
        {
          display_name: 'Trigger',
          type: 'select',
          config: {},
          // "Manual" is the default concept — the manual run ships before the
          // state/schedule runtimes exist (ADR-0010 §3). "Automation" (MN-109
          // Phase A) is a regular rule/button, as opposed to "State change"'s
          // dedicated bindings (#211).
          options: [
            { label: 'Manual', color: 'gray' },
            { label: 'State change', color: 'green' },
            { label: 'Automation', color: 'teal' },
          ],
        },
        // TODO(#206): a relation to "databases" isn't possible while databases
        // aren't records, so target databases are stored as text (names/ids) for
        // now. Replace with a richer target-picker once databases are addressable.
        { display_name: 'Target databases', type: 'text', config: {} },
        {
          // #205 item 1: the owner's own choice of driver — the field
          // pickRuntime reads via dispatchRun's runtimeFor(agent) call. Same
          // three labels as Runs."Run class" (RUN_CLASS_LABEL) so a run's
          // stamped class always reads back as what the agent asked for.
          // Unset (or missing on a workspace whose Agents database predates
          // this field) means exactly what every agent has always done:
          // Non-AI.
          display_name: 'AI mode',
          type: 'select',
          config: {},
          options: [
            { label: 'Non-AI', color: 'gray' },
            { label: 'Your own AI', color: 'green' },
            { label: 'StoryOS AI', color: 'purple' },
          ],
        },
        {
          display_name: 'Approval policy',
          type: 'multi_select',
          config: {},
          options: [
            { label: 'delete', color: 'red' },
            { label: 'webhook', color: 'orange' },
            { label: 'email', color: 'gold' },
            { label: 'run_button', color: 'blue' },
            { label: 'outward', color: 'purple' },
          ],
        },
        { display_name: 'Enabled', type: 'checkbox', config: {} },
      ];
      for (const f of agentFields) await this.fields.create(agentsDb.id, f);
    }

    // #205 ships after the Agents database (MN-214a), so a pack provisioned
    // before it has every field above except "AI mode". Back-fill it the same
    // way Runs."Pending action" is back-filled below — idempotent, and a
    // no-op on an agentsDb just created above.
    await this.ensureField(agentsDb.id, 'ai_mode', {
      display_name: 'AI mode',
      type: 'select',
      config: {},
      options: [
        { label: 'Non-AI', color: 'gray' },
        { label: 'Your own AI', color: 'green' },
        { label: 'StoryOS AI', color: 'purple' },
      ],
    });

    // ticket #1106: the skills (by name) an agent loads at run time. A plain text field rather than a relation: a skill is a workspace-wide
    // table row, not a record in a pack database, and the pack manifest names skills the same way. Back-filled like "AI mode" above.
    await this.ensureField(agentsDb.id, 'skills', {
      display_name: 'Skills',
      type: 'text',
      config: { multiline: true },
    });

    await this.ensureAgentSettingsFields(agentsDb.id); // ticket #1180

    let runsDb = existing.runsDb;
    if (!runsDb) {
      runsDb = (await this.databasesService.create(membership, {
        space_id: space.id,
        name: 'Runs',
        // #318/#1063: flagged and keyed at creation — this is how findPackDbs locates it.
        is_system: true,
        system_key: 'agent_runs',
        icon: '▶️',
      })) as Database;

      // The Run record (ADR-0010 §1): what ran, how it was driven, what it cost,
      // and the step log. The title is "<agent> — <trigger>".
      const runFields: Array<Parameters<FieldsService['create']>[1]> = [
        {
          display_name: 'Trigger',
          type: 'select',
          config: {},
          options: [
            { label: 'Manual', color: 'gray' },
            { label: 'State change', color: 'green' },
            { label: 'Automation', color: 'teal' },
          ],
        },
        {
          display_name: 'Status',
          type: 'select',
          config: {},
          options: [
            { label: 'Queued', color: 'gray' },
            { label: 'Running', color: 'blue' },
            { label: 'Waiting approval', color: 'gold' },
            { label: 'Succeeded', color: 'green' },
            { label: 'Failed', color: 'red' },
            { label: 'Canceled', color: 'brown' },
          ],
        },
        {
          // MN-188: the metering boundary. Stamped at dispatch, before any step
          // executes, so "your own AI is never metered" is a property of the code.
          display_name: 'Run class',
          type: 'select',
          config: {},
          options: [
            { label: 'Non-AI', color: 'gray' },
            { label: 'Your own AI', color: 'green' },
            { label: 'StoryOS AI', color: 'purple' },
          ],
        },
        // TODO(#209): the input record can live in any database, so it is stored
        // as an id (text) rather than a relation — a relation needs a single fixed
        // target database. Revisit with the state-change dispatcher (#215).
        { display_name: 'Input record', type: 'text', config: {} },
        { display_name: 'Cost', type: 'number', config: {} },
        { display_name: 'Started at', type: 'date', config: { include_time: true } },
        { display_name: 'Finished at', type: 'date', config: { include_time: true } },
        /*
         * #544 — what surface a verification claim about this run was measured
         * against, structured rather than prose in Steps. "Unknown" is a real,
         * selectable option, deliberately distinct from the field being left
         * EMPTY: absent means nobody recorded a surface at all; Unknown means
         * someone tried to and couldn't tell. Conflating the two is exactly how
         * this information gets lost again (the incident this ticket answers).
         * An enum alone can't say "Vera's local rig" or "commit abc123 on the
         * frozen build" — Commit/image below carries that free-text half.
         */
        {
          display_name: 'Surface',
          type: 'select',
          config: {},
          options: [
            { label: 'Local rig', color: 'gray' },
            { label: 'Staging', color: 'gold' },
            { label: 'Production', color: 'red' },
            { label: 'Test suite', color: 'green' },
            { label: 'Unknown', color: 'brown' },
          ],
        },
        // #544 — the commit sha or image tag verified against, and/or a free
        // text detail (e.g. "Vera's local rig at commit abc123") the Surface
        // enum alone can't express. Optional like every field here: recording
        // a run's completion stays a single write with no new required key.
        // Named "Commit or image" (not "Commit / image") deliberately — the
        // slugified api_name must be `commit_or_image` for ensureField's
        // idempotency lookup below to find it; a "/" collapses differently.
        { display_name: 'Commit or image', type: 'text', config: {} },
        { display_name: 'Steps', type: 'rich_text', config: {} },
        // #210 / ADR-0010 §4: the staged action, as DATA. Text holding JSON, not
        // rich_text — this is machine state read back by approve/reject, and a
        // BlockNote document would mangle a payload on the round trip. Cleared
        // the moment the gate is resolved either way, so a non-empty value means
        // exactly "this run is blocked on a human".
        //
        // #114: hidden-by-default in the record view. It's machine state, not a
        // human-facing field — a raw JSON blob helps nobody reading a Run, and
        // the Inbox renders the same payload readably (getStagedAction). The
        // value is still stored and served; `entity_hidden` only drops it from
        // the default record layout (a viewer can still reveal it).
        { display_name: 'Pending action', type: 'text', config: { entity_hidden: true } },
      ];
      for (const f of runFields) await this.fields.create(runsDb.id, f);

      // An agent has many runs: each Run points at exactly one Agent ("Agent"),
      // each Agent owns a collection of them ("Runs"). Side A is the "many" side
      // that carries the single reference.
      await this.relationsService.create(membership, {
        database_a_id: runsDb.id,
        database_b_id: agentsDb.id,
        cardinality: 'one_to_many',
        field_a_name: 'Agent',
        field_b_name: 'Runs',
      });
    }

    // #210 ships after Runs (#209), so a Runs database provisioned by the
    // previous release has every field above except "Pending action". Back-fill
    // it rather than only creating it with the database: without somewhere to
    // stage, the gate would have to either fail the run or — far worse — let the
    // action through. Idempotent, and a no-op on a database just created above.
    await this.ensureField(runsDb.id, 'pending_action', {
      display_name: 'Pending action',
      type: 'text',
      config: { entity_hidden: true },
    });
    // #114: a pack provisioned before this change created "Pending action"
    // without `entity_hidden`, so it still shows its raw JSON in the record
    // view. ensureField only creates-if-missing, so hide it here too —
    // idempotent (a no-op once the flag is already set, or on a field just
    // created above with it).
    await this.hidePendingActionField(runsDb.id);

    // #544 ships after Runs (#209), so a Runs database provisioned before this
    // change has every field above except Surface/Commit-or-image. Back-fill
    // idempotently, same shape as Pending action above — a no-op on a
    // database just created with these fields already, and never a guessed
    // value written onto any EXISTING run: ensureField only creates the field
    // going forward, so every run that predates it simply has no value
    // (absent), which is the honest answer this ticket's AC requires.
    await this.ensureField(runsDb.id, 'surface', {
      display_name: 'Surface',
      type: 'select',
      config: {},
      options: [
        { label: 'Local rig', color: 'gray' },
        { label: 'Staging', color: 'gold' },
        { label: 'Production', color: 'red' },
        { label: 'Test suite', color: 'green' },
        { label: 'Unknown', color: 'brown' },
      ],
    });
    await this.ensureField(runsDb.id, 'commit_or_image', {
      display_name: 'Commit or image',
      type: 'text',
      config: {},
    });

    await this.ensureRunnerRunFields(runsDb.id); // #1133

    // MN-109 Phase A ships after Runs (#209) and Agents (#209), so a pack
    // provisioned by an earlier release has a "Trigger" field on both Agents
    // and Runs with only three options — back-fill "Automation" onto both,
    // the same reasoning as "Pending action" above: without the option, a
    // run_agent dispatch would write a null Trigger rather than a Run nobody
    // can tell came from an automation. Idempotent, and a no-op immediately
    // after either database was just created above (the option is already there).
    await this.ensureSelectOption(agentsDb.id, 'trigger', 'Automation', 'teal');
    await this.ensureSelectOption(runsDb.id, 'trigger', 'Automation', 'teal');
    await this.retireScheduleTrigger(agentsDb.id, runsDb.id);

    let triggersDb = existing.triggersDb;
    if (!triggersDb) {
      triggersDb = (await this.databasesService.create(membership, {
        space_id: space.id,
        name: 'Agent Triggers',
        // #318/#1063: flagged and keyed at creation — this is how findPackDbs locates it.
        is_system: true,
        system_key: 'agent_triggers',
        icon: '⚡',
      })) as Database;

      // The binding record (#211, ADR-0010 §5): `(database, state, agent)` — the
      // core loop's declaration that "a record entering state S runs agent A".
      const triggerFields: Array<Parameters<FieldsService['create']>[1]> = [
        // TODO(#206): a relation to the target database isn't possible while
        // databases aren't records, so the target is stored as its id (text).
        // Same constraint as Agents."Target databases" and Runs."Input record".
        { display_name: 'Database', type: 'text', config: {} },
        // Likewise the select field and the option that fires it: ids, resolved
        // and validated against the target database by validateBinding().
        { display_name: 'State field', type: 'text', config: {} },
        { display_name: 'State option', type: 'text', config: {} },
        // ticket #1130 / ADR-0021 §1: the OTHER kind of binding. Instead of a state, a RELATION field on the database that points at the
        // Agents database: "when this field links to the agent, wake it" (how a `Next` field wakes an agent). Stored as the field's id,
        // like the state field, and validated against live schema. A binding has EITHER the state pair OR this, never both.
        { display_name: 'Relation field', type: 'text', config: {} },
        // ticket #1324 follow-up: the record filter that must MATCH for the binding to wake its agent (JSON text, validated on write).
        { display_name: 'Condition', type: 'text', config: { multiline: true } },
        // ADR-0010 §5: a human-gate state never auto-fires an agent *out* of it.
        // Checkpoints are first-class — only a human move advances a gated state.
        { display_name: 'Human gate', type: 'checkbox', config: {} },
        { display_name: 'Enabled', type: 'checkbox', config: {} },
      ];
      for (const f of triggerFields) await this.fields.create(triggersDb.id, f);

      // An agent has many bindings: each binding fires exactly one Agent
      // ("Agent"), each Agent owns its collection of them ("Triggers"). Side A
      // is the "many" side that carries the single reference.
      await this.relationsService.create(membership, {
        database_a_id: triggersDb.id,
        database_b_id: agentsDb.id,
        cardinality: 'one_to_many',
        field_a_name: 'Agent',
        field_b_name: 'Triggers',
      });
    }

    return { agentsDb, runsDb, triggersDb, created: true };
  }

  /**
   * Summary of the pack's databases if provisioned, else `{ exists: false }`.
   * Agent and Run records themselves are read/created through the normal records
   * API on these databases — this service does not duplicate record CRUD.
   */
  async getPack(membership: Membership): Promise<
    | {
        exists: true;
        id: string;
        name: string;
        runs: { id: string; name: string } | null;
        triggers: { id: string; name: string } | null;
      }
    | { exists: false }
  > {
    const { agentsDb, runsDb, triggersDb } = await this.findPackDbs(membership.workspaceId);
    if (!agentsDb) return { exists: false };
    return {
      exists: true,
      id: agentsDb.id,
      name: agentsDb.name,
      // Provisioned separately, so a pre-#209 workspace reports Agents without Runs
      // until its next ensure — likewise Agent Triggers before #211.
      runs: runsDb ? { id: runsDb.id, name: runsDb.name } : null,
      triggers: triggersDb ? { id: triggersDb.id, name: triggersDb.name } : null,
    };
  }

  /**
   * MN-188 — the other half of MN-189's ledger: decrement prepaid credits for
   * a completed StoryOS-AI run, via AiCreditsService.recordUsage (never a
   * parallel mechanism). Called from both places a run can reach a final,
   * successful outcome: the immediate Succeeded path in dispatchRun, and the
   * approve path in resolveGate (a storyos_ai run can stage a gated action
   * exactly like a non_ai one can).
   *
   * Idempotent per run: guarded by the Run's own `cost` field. That field is
   * set in the very same call that charges the ledger, so re-invoking this
   * for a run that already has a `cost` is a no-op — mirrors how
   * `pending_action` being cleared guards resolveGate's approve branch against
   * a replay. This re-reads the run rather than trusting the caller's
   * (possibly stale) copy, so calling it twice in a row for the same run id
   * only ever decrements once.
   *
   * The cost charged is still STORYOS_AI_RUN_PLACEHOLDER_COST_CENTS until the
   * pricing table is model-aware. ManagedAiRuntime supplies its real provider
   * token counts now, so attribution is factual even while price is flat.
   */
  private async chargeStoryOsAiRun(
    workspaceId: string,
    runsDbId: string,
    run: ProjectedRecord,
    actorId: string,
    usage: { tokensIn: number; tokensOut: number } = { tokensIn: 0, tokensOut: 0 },
  ): Promise<ProjectedRecord> {
    const current = await this.recordsService.get(runsDbId, run.id);
    if (current.values['cost'] != null) return current; // already charged — idempotent no-op

    const ourCostCents = STORYOS_AI_RUN_PLACEHOLDER_COST_CENTS;
    const creditsChargedCents = ourCostCents * AI_CREDIT_MARKUP_MULTIPLIER;

    await this.aiCredits.recordUsage(workspaceId, {
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      ourCostCents,
      creditsChargedCents,
    });

    return asAgentRuntime(() => this.recordsService.update(
      workspaceId,
      runsDbId,
      run.id,
      { cost: creditsChargedCents },
      actorId,
    ));
  }


  /**
   * Re-check a parked run's original owner against current membership and
   * intersect it with the immutable dispatch-time scope. A human approval is
   * never an authority upgrade.
   */
  private async currentPrincipal(
    workspaceId: string,
    staged: AgentPrincipal,
  ): Promise<AgentPrincipal> {
    const membership = await this.db.query.memberships.findFirst({
      where: and(
        eq(membershipsTable.workspaceId, workspaceId),
        eq(membershipsTable.userId, staged.userId),
      ),
    });
    if (!membership || membership.status !== 'active') {
      throw new UnprocessableEntityException(
        'Cannot apply this action — the agent owner is no longer an active workspace member',
      );
    }
    const currentScope = scopeForRole(membership.role);
    return {
      userId: staged.userId,
      scope:
        TOKEN_SCOPE_RANK[currentScope] < TOKEN_SCOPE_RANK[staged.scope]
          ? currentScope
          : staged.scope,
    };
  }

  /**
   * #541 AC — "given any record change made by an agent, the API can answer:
   * which agent, under whose authority, at what time" and "queryable in bulk
   * for a date range." Reads `record_field_changes` (field-level edits) and
   * `activity_events` (creates + relation/other events) filtered by this
   * agent's id — both already carry `agentId`/`agentName` per-row (auth.guard
   * .ts resolves and stamps them at request time), so no join back to the
   * live agent record is needed and none of this is affected by a rename or
   * delete since. `from`/`to` bound the query — required in effect by the
   * bulk-use-case this exists for, defaulted to "last 30 days" if omitted so
   * an empty query can't accidentally become "every row ever."
   *
   * Deliberately NOT "via which run": that link doesn't exist for the
   * dominant BYO-AI/MCP write path today (agent-runtime.ts's own doc comment
   * — the external client drives tools directly, never through a `Run`
   * record) — a known, separate gap, not silently pretended away here.
   */
  async getAgentActivity(
    membership: Membership,
    agentRef: string,
    range: { from?: string; to?: string } = {},
  ) {
    const { agentsDb } = await this.ensurePackForExisting(membership);
    const agentRecord = await this.resolveAgent(agentsDb.id, agentRef);

    const from = range.from ? new Date(range.from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const to = range.to ? new Date(range.to) : new Date();

    const [fieldChanges, events] = await Promise.all([
      this.db.query.recordFieldChanges.findMany({
        where: and(
          eq(recordFieldChanges.workspaceId, membership.workspaceId),
          eq(recordFieldChanges.agentId, agentRecord.id),
          gte(recordFieldChanges.createdAt, from),
          lte(recordFieldChanges.createdAt, to),
        ),
        orderBy: [desc(recordFieldChanges.createdAt)],
        limit: 500,
      }),
      this.db.query.activityEvents.findMany({
        where: and(
          eq(activityEvents.workspaceId, membership.workspaceId),
          eq(activityEvents.agentId, agentRecord.id),
          gte(activityEvents.createdAt, from),
          lte(activityEvents.createdAt, to),
        ),
        orderBy: [desc(activityEvents.createdAt)],
        limit: 500,
      }),
    ]);

    return {
      agent: { id: agentRecord.id, name: agentRecord.title },
      field_changes: fieldChanges.map((c) => ({
        id: c.id,
        record_id: c.recordId,
        field_id: c.fieldId,
        actor_user_id: c.actorUserId,
        source: c.source,
        agent_id: c.agentId,
        agent_name: c.agentName,
        old_value: c.oldValue,
        new_value: c.newValue,
        created_at: c.createdAt,
      })),
      events: events.map((e) => ({
        id: e.id,
        record_id: e.recordId,
        actor_id: e.actorId,
        type: e.type,
        payload: e.payload,
        source: e.source,
        agent_id: e.agentId,
        agent_name: e.agentName,
        created_at: e.createdAt,
      })),
    };
  }

  /** Ticket #1195: the agent's record id from a uuid or public number, or a 404. The scope endpoint resolves through here, like activity. */
  async resolveAgentId(membership: Membership, agentRef: string): Promise<string> {
    const { agentsDb } = await this.ensurePackForExisting(membership);
    return (await this.resolveAgent(agentsDb.id, agentRef)).id;
  }

  /**
   * Ticket #1289: the agent RECORD (owner included) and the Agent Triggers database, for a READ by a caller who is not necessarily an
   * admin. Unlike `resolveAgentId` this never provisions anything (`ensurePack` would write with a member's authority), and a workspace
   * with no Agents database, an unknown agent and another workspace's agent are all the same 404.
   */
  async readAgentRecord(workspaceId: string, agentRef: string): Promise<{ agent: ProjectedRecord; triggersDbId: string | null }> {
    const { agentsDb, triggersDb } = await this.findPackDbs(workspaceId);
    if (!agentsDb) throw new NotFoundException('Agent not found');
    const agent = await this.resolveAgent(agentsDb.id, agentRef);
    return { agent, triggersDbId: triggersDb?.id ?? null };
  }

  /** Resolve an agent record by uuid or public number (MN-087 pretty handles). */
  private async resolveAgent(agentsDbId: string, ref: string): Promise<ProjectedRecord> {
    if (UUID_RE.test(ref)) return this.recordsService.get(agentsDbId, ref);
    const number = Number(ref);
    if (!Number.isInteger(number) || number <= 0) throw new NotFoundException('Agent not found');
    return this.recordsService.getByNumber(agentsDbId, number);
  }

  /**
   * The identity a run acts as when there is no calling human (ADR-0010 §2):
   * the agent record's own creator, re-checked against CURRENT membership so
   * a demoted or departed owner narrows or blocks the run rather than one
   * being run under stale privilege. Shared by the state-transition
   * dispatcher (AgentTriggerSubscriber, #212) and the run_agent automation
   * action (MN-109 Phase A) — both dispatch with nobody at the keyboard.
   */
  /** ticket #1130: whether this agent's AI mode is "Your own AI" (the mode a Runner serves, which wakes instead of running in-process). */
  async isOwnAi(agentsDbId: string, agentRecord: ProjectedRecord): Promise<boolean> {
    const labels = await this.optionLabelsById(agentsDbId, 'ai_mode');
    return labels.get((agentRecord.values['ai_mode'] as string | undefined) ?? '') === RUN_CLASS_LABEL.your_own_ai;
  }

  async resolveAgentOwner(
    workspaceId: string,
    agentRecord: ProjectedRecord,
  ): Promise<{ userId: string; scope: TokenScope } | null> {
    const ownerUserId = agentRecord.created_by;
    if (!ownerUserId) return null;
    const membership = await this.db.query.memberships.findFirst({
      where: and(
        eq(membershipsTable.workspaceId, workspaceId),
        eq(membershipsTable.userId, ownerUserId),
      ),
    });
    if (!membership || membership.status !== 'active') return null;
    return { userId: ownerUserId, scope: scopeForRole(membership.role) };
  }

  /**
   * MN-109 Phase A — the run_agent automation action's entry point. Called
   * from the job-runner executor registered in onModuleInit, once per queued
   * `run_agent` action. Deliberately thin: resolve the agent + owner, then
   * hand off to the SAME dispatchRun() every other trigger uses — this is a
   * new entry surface, not a new engine.
   *
   * Unlike run()/delegate(), there is no admin session to authorize against:
   * the caller is the automations engine itself, so authority comes from the
   * agent's own owner (resolveAgentOwner), exactly like the state-transition
   * dispatcher.
   */
  async runFromAutomation(input: {
    /**
     * #1074: the person who decided this run — the rule's author, or the presser of a button. The run acts with the agent OWNER's
     * authority, so it is allowed only when that person is the owner or a workspace admin (whose access already covers the owner's):
     * otherwise a member's rule could make an admin's agent act with the admin's access.
     */
    authorId: string | null;
    /** ticket #1130: whose action fired the rule (the wake's access subject). */
    requestedBy?: string | null;
    workspaceId: string;
    agentRef: string;
    inputRecordId?: string;
    depth?: number;
    prompt?: string;
    toolScope?: string[];
    maxSteps?: number;
    maxCostCents?: number;
    dryRun?: boolean;
    /** ticket #1175: set when a scheduled rule's firing ran this; see DispatchRunInput.scheduleSlot. */
    scheduleSlot?: string;
  }): Promise<ProjectedRecord> {
    const { agentsDb, runsDb } = await this.findPackDbs(input.workspaceId);
    if (!agentsDb || !runsDb) {
      throw new UnprocessableEntityException(
        'The Agents pack is not provisioned in this workspace yet — run an agent manually ' +
          '(or POST /agents/ensure) before wiring a run_agent automation to it.',
      );
    }
    const agentRecord = await this.resolveAgent(agentsDb.id, input.agentRef);
    if (agentRecord.values['enabled'] !== true) {
      throw new UnprocessableEntityException(
        'This agent is disabled — enable it before running it from an automation',
      );
    }
    const owner = await this.resolveAgentOwner(input.workspaceId, agentRecord);
    if (!owner) {
      throw new UnprocessableEntityException(
        "This agent's owner is no longer an active member of this workspace",
      );
    }
    await this.assertMayRunAs(input.workspaceId, input.authorId, owner.userId);

    return this.dispatchRun({
      workspaceId: input.workspaceId,
      agentsDb,
      runsDb,
      agentRecord,
      trigger: 'Automation',
      inputRecordId: input.inputRecordId,
      owner,
      // Unattended, same as state-change dispatch: retry a transient failure
      // twice with backoff before the Run lands as the dead-letter.
      retries: 2,
      depth: input.depth ?? 0,
      requestedBy: input.requestedBy,
      scheduleSlot: input.scheduleSlot,
      promptOverride: input.prompt,
      guardrails: {
        scopeCap: input.toolScope,
        maxSteps: input.maxSteps,
        maxCostCents: input.maxCostCents,
        dryRun: input.dryRun,
      },
    });
  }

  /** #1074: the author of the rule behind a run_agent job; without a rule (a button press, an old job) the person who fired it. */
  private async automationAuthor(ruleId: string | null, actorId: string): Promise<string | null> {
    if (ruleId) {
      const rule = await this.db.query.automations.findFirst({ where: eq(automationsTable.id, ruleId), columns: { createdBy: true } });
      if (rule?.createdBy) return rule.createdBy;
    }
    return actorId ?? null;
  }

  /**
   * #1074: a run_agent action acts with the agent owner's authority, so only the owner or an active workspace admin may be the one
   * deciding it. Re-checked at run time, so a rule written by someone who has since been demoted or removed stops working.
   */
  private async assertMayRunAs(workspaceId: string, authorId: string | null, ownerUserId: string): Promise<void> {
    if (authorId === ownerUserId) return;
    if (authorId) {
      const m = await this.db.query.memberships.findFirst({
        where: and(eq(membershipsTable.workspaceId, workspaceId), eq(membershipsTable.userId, authorId)),
      });
      if (m?.status === 'active' && m.role === 'admin') return;
    }
    throw new ForbiddenException(
      "Only this agent's owner or a workspace admin can run it from an automation or button — ask its owner to set this up",
    );
  }

  /**
   * The one path that turns "run this agent" into a Run record (#208, #212).
   *
   * Manual runs and state-change dispatch share it deliberately: the run-class
   * stamp (ADR-0010 §3), the least-privilege principal (§2) and the
   * failure-lands-in-the-Run contract are exactly the invariants that must not
   * fork per trigger. It takes a bare `workspaceId` + owner rather than a
   * Membership because a domain event carries no membership (#212).
   *
   * It deliberately does NOT check `Enabled` — the two callers want different
   * answers for a disabled agent (manual: 422; dispatch: silently skip).
   */
  async dispatchRun(dispatchInput: DispatchRunInput): Promise<ProjectedRecord> {
    let input = dispatchInput;
    const { workspaceId, agentsDb, runsDb, agentRecord, trigger, owner } = input;

    // ticket #1517: the contract a person signed for this agent, if any. Everything below that a signature can hold back (the level, what it
    // asks first, where it works, its goal and instructions) is read as the live setting NARROWED by the signed one, through the same
    // pure functions the contract page uses; with no signed contract nothing changes. A draft (an unsigned change) is not read at all.
    const signedContract = await this.contractStore.signedSnapshot(workspaceId, agentRecord.id);

    // Scopes are stored as multi_select option ids; the principal reasons in labels.
    const scopeLabels = await this.optionLabelsById(agentsDb.id, 'scopes');
    const liveScopes = ((agentRecord.values['scopes'] as string[] | undefined) ?? [])
      .map((id) => scopeLabels.get(id))
      .filter((label): label is string => Boolean(label));
    // A signature can only LOWER the level: labels above the signed level are dropped (an agent that declares none is `read`, as ever).
    const signedRank = signedContract ? TOKEN_SCOPE_RANK[signedContract.access.level] : null;
    const declaredScopes =
      signedRank === null ? liveScopes : liveScopes.filter((label) => label in TOKEN_SCOPE_RANK && TOKEN_SCOPE_RANK[label as keyof typeof TOKEN_SCOPE_RANK] <= signedRank);

    // #210 / ADR-0010 §4: the owner's gate list, read off the agent record.
    // multi_select stores option ids, so it is resolved to labels the same way
    // scopes are — the policy is compared against a step's `action.kind`.
    const policyLabels = await this.optionLabelsById(agentsDb.id, 'approval_policy');
    const livePolicy = ((agentRecord.values['approval_policy'] as string[] | undefined) ?? [])
      .map((id) => policyLabels.get(id))
      .filter((label): label is string => Boolean(label));
    const approvalPolicy = new Set(signedContract ? [...livePolicy, ...effectiveApprovals(livePolicy, signedContract.approvals.ask_first)] : livePolicy);

    // MN-109 Phase A: a guardrail-supplied tool_scope further caps what the
    // agent declared for THIS run only — intersection, never union, so it can
    // only narrow (ADR-0010 §2 still holds: the ceiling is owner ∩ agent ∩ this).
    const scopeCeiling = input.guardrails?.scopeCap;
    const effectiveScopes = scopeCeiling
      ? declaredScopes.filter((s) => scopeCeiling.includes(s))
      : declaredScopes;

    // #207 / ADR-0010 §2: the run acts as its owner, capped by what the agent declares.
    const principal = deriveAgentPrincipal(owner.userId, owner.scope, effectiveScopes);

    // #205 item 1: the owner's own driver choice, read the same way scopes and
    // approval_policy are — a select stores an option id, resolved to its
    // label, then mapped back to the RunClass pickRuntime switches on. Missing
    // entirely (unset field, or a pre-#205 Agents database that hasn't been
    // re-ensured yet) falls through to undefined, which pickRuntime treats as
    // non_ai — the behavior every agent has always had.
    const aiModeLabels = await this.optionLabelsById(agentsDb.id, 'ai_mode');
    const aiModeLabel = aiModeLabels.get(
      (agentRecord.values['ai_mode'] as string | undefined) ?? '',
    );
    const aiMode = aiModeLabel ? RUN_CLASS_BY_LABEL[aiModeLabel] : undefined;

    // ticket #1106: the skills this agent loads, resolved NOW (at run time) by name from the skills table, never copied at install —
    // so an edited skill is what the next run uses, and one that was removed or renamed is reported instead of silently skipped.
    const { loaded: loadedSkills, missing: missingSkills } = await this.resolveAgentSkills(
      workspaceId,
      owner.userId,
      (agentRecord.values['skills'] as string | undefined) ?? '',
      agentsDb.id,
      agentRecord.id,
    );

    // ticket #1517: with a signed contract the role is the SIGNED one (the goal a person signed, not an unsigned edit), and the databases the
    // agent is told it works in are the live list narrowed by the signed one (the enforcement itself is the credential's scope: agent-scope.ts).
    const roleGoal = signedContract ? signedContract.role.goal : agentRecord.values['goal'];
    const roleInstructions = signedContract ? signedContract.role.instructions : agentRecord.values['instructions'];
    const liveTargetDatabases = (agentRecord.values['target_databases'] as string | undefined) ?? undefined;
    const effectiveTargetDatabases = signedContract
      ? targetEntriesText(effectiveTargets({ databases: parseTargetList(liveTargetDatabases), spaces: parseTargetList(agentRecord.values['target_spaces']) }, signedContract.access).databases) || undefined
      : liveTargetDatabases;

    const agent: AgentRunAgent = {
      id: agentRecord.id,
      name: agentRecord.title,
      // MN-109 Phase A: a run_agent action's `prompt` overrides the agent's
      // own Goal for this run only. Otherwise use the agent's stored Goal.
      // rich_text fields store BlockNote documents — flattened to plain text so
      // a runtime (and, for BYO-AI, an external AI client reading the handoff)
      // gets the same goal/instructions a person reading the record would.
      goal: input.promptOverride ?? (roleGoal ? blocksToMarkdown(roleGoal) : undefined),
      instructions: roleInstructions ? blocksToMarkdown(roleInstructions) : undefined,
      scopes: effectiveScopes,
      targetDatabases: effectiveTargetDatabases,
      aiMode,
      skills: loadedSkills,
      personalityBlock: (await this.personalities.blockFor(workspaceId, agentRecord.id))?.text ?? null,
    };

    // ── Dispatch ──────────────────────────────────────────────────────────────
    // CRITICAL (ADR-0010 §3): the runtime — and therefore the run class — is
    // decided HERE, before a single step executes, and stamped on the Run record
    // at creation. Classification can never drift as a consequence of what the
    // run does, which is what makes "your own AI is never metered" provable.
    // This holds for state-change dispatch exactly as it does for manual runs.
    const runtime = this.runtimeFor(agent);
    const runClassLabel = RUN_CLASS_LABEL[runtime.runClass];

    // #205 item 1: the real precondition a your_own_ai run's step log reports
    // on (YourOwnAiRuntime). Only queried for that runtime — every other run
    // class has no use for it, so it never costs them a query.
    const aiConnected =
      runtime.runClass === 'your_own_ai' ? await this.activation.aiConnected(workspaceId) : false;

    const triggerIds = await this.optionIdsByLabel(runsDb.id, 'trigger');
    const statusIds = await this.optionIdsByLabel(runsDb.id, 'status');
    const runClassIds = await this.optionIdsByLabel(runsDb.id, 'run_class');
    const actorId = owner.userId;

    // MN-168: gate BEFORE execution, same moment as classification. Only
    // non_ai runs are ever checked or counted — your_own_ai/storyos_ai have no
    // call site into EntitlementsService at all (MN-188's structural proof).
    // A blocked run still becomes a real, visible Run record (graceful
    // degradation, never a silent no-op) — it just never invokes the runtime.
    const overAllowance =
      runtime.runClass === 'non_ai' &&
      !(await this.entitlements.can(workspaceId, 'automation_run'));

    // MN-109 Phase A cost-cap guardrail: refuse to even start a run whose
    // classified cost is already known to exceed the configured ceiling.
    // Today only 'storyos_ai' runs have a known cost (the flat MN-214r
    // placeholder) — non_ai/your_own_ai runs have nothing to compare a cap
    // against yet, so the guardrail is a no-op for them rather than a false
    // block.
    const costCapExceeded =
      runtime.runClass === 'storyos_ai' &&
      input.guardrails?.maxCostCents !== undefined &&
      STORYOS_AI_RUN_PLACEHOLDER_COST_CENTS * AI_CREDIT_MARKUP_MULTIPLIER >
        input.guardrails.maxCostCents;

    const managedCreditsUnavailable =
      runtime.requiresManagedAiCredits === true &&
      !(await this.aiCredits.canUseManagedAi(workspaceId));

    // ticket #1106: a run that was supposed to use a skill that is gone must not quietly run without it. The Run is still created and
    // stamped (visible where the owner looks) and fails before any runtime starts, naming each skill.
    const skillsMissing = missingSkills.length > 0;

    const blockedBeforeExecution =
      overAllowance || costCapExceeded || managedCreditsUnavailable || skillsMissing;

    // ── ticket #1130 / ADR-0021 §1, §11: a `Your own AI` dispatch ENQUEUES A WAKE ─────────────────────────────────────────
    // This used to produce a Run that ended Succeeded straight away: a handoff page for an AI client a person had to open by
    // hand. It is now a Queued Run attached to a wake, which a Runner claims. The step log is the same one (the runtime still
    // runs and still stamps the class before any step), so everything that read that log still does; only the status word
    // differs. Repeats for the same agent and record coalesce into ONE wake (and ONE Run): the existing Run is returned.
    let wake: WakeRow | undefined = input.wake;
    // ticket #1175: a scheduled firing wakes a Your-own-AI agent once, with no record (ADR-0021 §1), however many records the rule selected.
    if (runtime.runClass === 'your_own_ai' && input.scheduleSlot) input = { ...input, inputRecordId: undefined, sourceKey: input.scheduleSlot };
    // ticket #1214: ensure-on-dispatch. A trigger fires with the Runs database it found, and ensure runs only when somebody opens the
    // Agents page or presses Run: a workspace whose Runs database predates ticket #1133 (JCM) has no `wake_reason`, `runner`, `tokens_in`
    // ..., so the Run's create failed ("Record values validation failed") AFTER the wake was queued. One query once they all exist.
    if (runtime.runClass === 'your_own_ai') await this.ensureRunnerRunFields(runsDb.id);
    if (runtime.runClass === 'your_own_ai' && !blockedBeforeExecution && !wake) {
      const queued = await this.enqueueOwnAiWake(input, runsDb.id);
      if ('run' in queued) return queued.run;
      wake = queued.wake;
    } else if (wake && runtime.runClass !== 'your_own_ai') {
      // The agent stopped being a Your-own-AI agent between the wake and its Run: that wake has nothing to wait for.
      await this.wakes.failUnstarted(wake.id);
      wake = undefined;
    }

    let run: ProjectedRecord;
    try {
      run = await asAgentRuntime(() => this.recordsService.create(
      workspaceId,
      runsDb.id,
      {
        name: `${agent.name} — ${trigger}`,
        trigger: triggerIds.get(trigger) ?? null,
        status: statusIds.get(blockedBeforeExecution ? 'Failed' : wake ? 'Queued' : 'Running') ?? null,
        run_class: runClassIds.get(runClassLabel) ?? null,
        started_at: new Date().toISOString(),
        // #1133: why the agent was woken, as the wake queue knows it ('assigned', 'mention', 'must_comment' ...).
        ...(wake ? { wake_reason: wake.reason } : {}),
        ...(blockedBeforeExecution
          ? {
              finished_at: new Date().toISOString(),
              steps: markdownToBlocks(
                skillsMissing
                  ? `- **skills.missing** — ${missingSkills.map((n) => `Skill "${n}"`).join(', ')} ${missingSkills.length === 1 ? 'is' : 'are'} attached to this agent but cannot be found (removed, or not visible to the agent's owner). The run did not start. To fix it: restore the skill, or re-attach the one you want by editing this agent's Skills field. A skill that was only renamed is still found; one that was deleted is not replaced by another skill with the same name.`
                  : overAllowance
                  ? '- **entitlements.blocked** — Plan automation-run allowance reached for this month'
                  : costCapExceeded
                    ? `- **guardrail.cost_cap** — Estimated run cost exceeds the configured max_cost_cents (${input.guardrails?.maxCostCents})`
                    : '- **ai_credits.blocked** — StoryOS AI needs a saved payment method and a positive prepaid credit balance',
              ),
            }
          : {}),
        // The record that triggered the run — the agent's context (ADR-0010 §5).
        // Text, not a relation: the input record can live in any database.
        input_record: input.inputRecordId ?? null,
        // MN-080: the link is written with the record, so a Run is never
        // briefly unattributed.
        agent: [agentRecord.id],
      },
      actorId,
      // Run lineage: an agent's own writes inherit the triggering event's depth,
      // so a write-back that re-triggers is bounded by the max-depth counter.
      input.depth ?? 0,
      'agent',
    ));
    } catch (error) {
      // ticket #1214: a wake that was queued for this dispatch and whose Run could not be written must not stay queued with no Run: a
      // Runner would claim it, do the work and finish it `done` with nothing on the agent page. It fails here, in words, and the
      // error goes to the caller (the trigger logs it) instead of being the only trace.
      if (wake) {
        await this.wakes.failUnstarted(wake.id);
        this.logger.error(`wake ${wake.id} for agent ${agentRecord.id} failed: its Run record could not be created: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
    if (blockedBeforeExecution) {
      // A wake that was already made for this dispatch (a mention) has no Run that will ever be served: end it with the failed Run.
      if (wake) await this.wakes.failUnstarted(wake.id);
      return run;
    }
    if (wake) await this.wakes.attachRun(wake.id, run.id);

    // ── Execute ───────────────────────────────────────────────────────────────
    // A runtime failure is a *run* outcome, not a request failure: it lands in
    // the Run record as Failed with the error in the step log, and the caller
    // still gets 200 + the run to inspect. For state-change dispatch that Run IS
    // the dead-letter (ADR-0010 §5) — visible where the user already looks.
    const attempts = (input.retries ?? 0) + 1;
    const steps: AgentStep[] = [];
    // ticket #1106: say in the run record which skills this run loaded (and that the instructions are what the runtime is given).
    if (loadedSkills.length > 0) steps.push(skillsLoadStep(loadedSkills, runtime.runClass));
    let failure: string | null = null;
    let staged: ProposedAction | null = null;
    let backoffMs = input.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const attemptSteps: AgentStep[] = [];
      failure = null;
      try {
        for await (const step of runtime.execute({
          workspaceId,
          agent,
          principal,
          inputRecordId: input.inputRecordId,
          aiConnected,
        })) {
          attemptSteps.push(step);

          // MN-109 Phase A step-cap guardrail: stop dead rather than let an
          // unbounded loop run forever. Treated as a run failure (not a silent
          // truncation) so it is loud where the owner will actually look.
          if (input.guardrails?.maxSteps && attemptSteps.length > input.guardrails.maxSteps) {
            failure = `guardrail: exceeded max_steps (${input.guardrails.maxSteps})`;
            break;
          }

          if (!step.action) continue;
          const kind = step.action.kind;

          // MN-109 Phase A dry-run guardrail: never apply anything for real —
          // log what WOULD have happened and keep going. Takes priority over
          // the approval gate below: a preview has nothing to ask approval for.
          if (input.guardrails?.dryRun) {
            attemptSteps.push({
              tool: 'action.dry_run',
              summary: `Would apply (${kind}): ${step.action.summary}`,
              detail: 'dry_run guardrail — nothing was applied',
            });
            continue;
          }

          // #330: approval policy can decide whether a permitted action needs a
          // human, but it can never turn an out-of-scope action into a permitted
          // one. Check before staging as well as again at the apply boundary.
          this.assertActionAllowed(principal, step.action);

          // MN-109 Phase A allowed-action guardrail: an action kind outside the
          // configured allowlist is treated exactly like an owner-gated one —
          // staged for approval rather than refused outright, so a narrower
          // run_agent action can still make forward progress under supervision.
          const blockedByAllowlist = Boolean(
            input.guardrails?.allowedActionKinds &&
            !input.guardrails.allowedActionKinds.includes(kind),
          );

          // ── The gate (ADR-0010 §4) ──────────────────────────────────────────
          // The one place a proposal becomes a fact. A step carrying an action
          // whose kind the owner gated is STAGED — written down, never run — and
          // the run stops dead here. Everything else the trust layer promises is
          // downstream of this: reject can guarantee "no side effects" only
          // because nothing was ever applied, and undo is possible only because
          // the apply happens later, under a human's say-so.
          if (approvalPolicy.has(kind) || blockedByAllowlist) {
            staged = step.action;
            // `break` inside for-await calls the generator's .return(), so the
            // runtime is disposed and its remaining steps never execute. Halting
            // has to be real: a gated action that the run "asks about" and then
            // carries on past would be theatre, not a seatbelt.
            break;
          }
          // Ungated: the owner did not ask to be consulted about this class, so
          // it applies inline and the run continues. A failure here is a run
          // failure like any other — it falls through to the catch below.
          // #1104 — this inline apply IS the agent writing, so RecordsService must know WHICH agent (its per-agent write gate
          // keys on it). Deliberately only here: the approve path below applies a write a person already approved.
          attemptSteps.push(
            await asActingAgent({ agentId: agent.id, agentName: agent.name }, () =>
              this.applyProposedAction(
                workspaceId,
                step.action!,
                principal,
                owner.userId,
                input.depth ?? 0,
              ),
            ),
          );
        }
        steps.push(...attemptSteps);
        break;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        // Steps from the failed attempt are kept: half a run is still evidence.
        steps.push(...attemptSteps);
        if (attempt < attempts) {
          steps.push({
            tool: 'runtime.retry',
            summary: `Attempt ${attempt} failed: ${failure} — retrying in ${backoffMs}ms`,
          });
          await delay(backoffMs);
          backoffMs *= 2; // exponential backoff (ADR-0010 §5)
        }
      }
    }

    // ── Staged: park the run and ask ──────────────────────────────────────────
    // The action is persisted as data, the run parks in Waiting approval, and
    // the owner is asked in the Inbox with the exact proposal in front of them.
    // Nothing has been applied — approve/reject decides whether it ever is.
    if (staged) {
      // #603 — the gate's DECISION AUTHORITY is now the shared `approvals`
      // table (same one automation actions use — one place to list, expire,
      // and access-scope every pending gate, not two). `pending_action` on
      // the run record stays a write-through DISPLAY copy for
      // `getPendingApproval()` and the run row's own "what's blocking this"
      // read — resolveGate below reads the AUTHORITATIVE copy from the
      // approvals row, never this one, so the two can never disagree about
      // which is the source of truth.
      const previewText = `${agent.name} wants to ${staged.summary} — approve or reject (${staged.kind})`;
      await this.approvals.createRow({
        workspaceId,
        databaseId: runsDb.id,
        ruleId: null,
        runId: run.id,
        recordId: run.id,
        actionIndex: 0,
        action: {
          type: 'agent_proposed_action',
          runs_db_id: runsDb.id,
          run_id: run.id,
          proposed: staged,
          steps,
          principal,
          usage: runtime.usage,
        },
        previewText,
        // No rule ⇒ approverFor() falls back to this actor — exactly the
        // "ask the owner" rule #210 always applied, now expressed through
        // the shared resolver instead of a literal `[owner.userId]` here.
        requesterActorId: owner.userId,
        notification: { type: 'approval_requested', snippet: previewText },
      });

      let waiting = await asAgentRuntime(() => this.recordsService.update(
        workspaceId,
        runsDb.id,
        run.id,
        {
          status: statusIds.get('Waiting approval') ?? null,
          steps: markdownToBlocks(stepsToMarkdown(steps)),
          pending_action: JSON.stringify({
            action: staged,
            steps,
            principal,
            usage: runtime.usage,
          } satisfies StagedAction),
          // Deliberately no `finished_at`: the run isn't finished, it's blocked.
        },
        actorId,
      ));

      // The provider work has already happened even though a proposed mutation
      // is waiting for a human. Charge it now; approval remains idempotent.
      if (runtime.runClass === 'storyos_ai') {
        waiting = await this.chargeStoryOsAiRun(
          workspaceId,
          runsDb.id,
          waiting,
          actorId,
          runtime.usage,
        );
      }
      return waiting;
    }

    // ticket #1130: a Your-own-AI Run that executed cleanly is NOT finished: it is waiting for a Runner. Write the step log, say so,
    // and leave it Queued (the Runner's completion, the lease reaper, the 7-day expiry or an admin cancel moves it on).
    if (wake && !failure) {
      steps.push({
        tool: 'wake.queued',
        summary: `Queued (${wake.reason}) — a Runner picks this up as soon as one is available for this agent`,
        detail:
          'This agent runs on your own AI through a Runner. Until a Runner is assigned and online it waits here; nothing is lost.' +
          (input.promptOverride ? ` Prompt override for this run: ${input.promptOverride}` : ''),
      });
      return this.recordsService.update(
        workspaceId,
        runsDb.id,
        run.id,
        { steps: markdownToBlocks(stepsToMarkdown(steps)) },
        actorId,
      );
    }
    if (wake && failure) await this.wakes.failUnstarted(wake.id);

    const log = failure
      ? `${steps.length ? `${stepsToMarkdown(steps)}\n` : ''}- **error** — Run failed: ${failure}`
      : stepsToMarkdown(steps);

    run = await this.recordsService.update(
      workspaceId,
      runsDb.id,
      run.id,
      {
        status: statusIds.get(failure ? 'Failed' : 'Succeeded') ?? null,
        finished_at: new Date().toISOString(),
        steps: markdownToBlocks(log),
      },
      actorId,
    );
    // MN-168: count only a run that actually succeeded and was classified
    // non_ai — mirrors automations.service.ts's choice not to charge the
    // allowance for a run that errored out before doing anything useful.
    if (!failure && runtime.runClass === 'non_ai')
      await this.entitlements.recordNonAiRun(workspaceId);
    // MN-188: the storyos_ai mirror of the above — only a run that actually
    // succeeded is charged. A run that errored out cost nothing worth billing.
    if (!failure && runtime.runClass === 'storyos_ai') {
      run = await this.chargeStoryOsAiRun(
        workspaceId,
        runsDb.id,
        run,
        actorId,
        runtime.usage,
      );
    } else if (
      failure &&
      runtime.runClass === 'storyos_ai' &&
      (runtime.usage?.tokensIn || runtime.usage?.tokensOut)
    ) {
      // Invalid model output still consumed provider tokens. Meter actual use,
      // without pretending the failed run succeeded.
      run = await this.chargeStoryOsAiRun(
        workspaceId,
        runsDb.id,
        run,
        actorId,
        runtime.usage,
      );
    }
    return run;
  }

  /**
   * ticket #1130 — enqueue (or coalesce into) the wake for a `Your own AI` dispatch. A new wake returns `{ wake }` and the caller makes
   * its Run; a repeat returns `{ run }`, the Run the open wake already has, so five triggers in a minute are one Run. A wake that
   * cannot be created (the person cannot see the record or the agent, a loop guard) is refused in words and creates nothing.
   */
  private async enqueueOwnAiWake(input: DispatchRunInput, runsDbId: string): Promise<{ wake: WakeRow } | { run: ProjectedRecord }> {
    const reason: WakeReason = input.wakeReason ?? (input.trigger === 'Manual' ? 'manual' : input.trigger === 'State change' ? 'state_change' : 'automation');
    const res: EnqueueResult = await this.wakes.enqueue({
      workspaceId: input.workspaceId,
      agentId: input.agentRecord.id,
      reason,
      recordId: input.inputRecordId ?? null,
      requestedBy: input.requestedBy === undefined ? input.owner.userId : input.requestedBy,
      depth: input.depth ?? 0,
      sourceKey: input.sourceKey ?? null,
      context: input.promptOverride ? { prompt: input.promptOverride } : null,
    });
    if (res.outcome === 'skipped') {
      const notFound = res.code === 'record_not_found' || res.code === 'record_not_visible' || res.code === 'agent_not_visible' || res.code === 'agent_not_found';
      if (notFound) throw new NotFoundException(res.message);
      throw new UnprocessableEntityException(res.message);
    }
    if (res.outcome === 'created') return { wake: res.wake };
    // Coalesced (or a replay): the Run is the one the open wake already carries. It may be a moment away if its creator is mid-write.
    for (let i = 0; i < 20; i++) {
      const wake = i === 0 ? res.wake : await this.wakes.get(res.wake.id);
      if (wake?.runId) return { run: await this.recordsService.get(runsDbId, wake.runId) };
      await delay(100);
    }
    throw new UnprocessableEntityException('This agent already has this queued; its Run is still being written. Try again in a moment.');
  }

  /**
   * ticket #1130 — how the wake queue reaches the Run record, registered like a job executor: the queue (and the comment and
   * approval paths that feed it) cannot import this service. `createRun` makes the Queued Run for a wake a mention or an approval
   * created; `setRunStatus` moves a Run along as its wake does (claimed, finished, returned, expired).
   */
  private registerWakeRunHooks(): void {
    this.wakes.registerRunHooks({
      createRun: async (wake) => {
        const { agentsDb, runsDb } = await this.findPackDbs(wake.workspaceId);
        if (!agentsDb || !runsDb) throw new UnprocessableEntityException('The Agents pack is not provisioned in this workspace.');
        const agentRecord = await this.resolveAgent(agentsDb.id, wake.agentId);
        const owner = await this.resolveAgentOwner(wake.workspaceId, agentRecord);
        if (!owner) throw new UnprocessableEntityException("This agent's owner is no longer an active member of this workspace");
        const run = await this.dispatchRun({
          workspaceId: wake.workspaceId,
          agentsDb,
          runsDb,
          agentRecord,
          trigger: wake.reason === 'state_change' || wake.reason === 'assigned' ? 'State change' : 'Manual',
          inputRecordId: wake.recordId ?? undefined,
          owner,
          depth: wake.depth,
          requestedBy: wake.requestedBy,
          wakeReason: wake.reason as WakeReason,
          wake,
        });
        return run.id;
      },
      setRunStatus: (wake, status, note, result) => this.setWakeRunStatus(wake, status, note, result),
    });
  }

  private async setWakeRunStatus(
    wake: WakeRow,
    status: 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Canceled',
    note?: string,
    result?: RunResult,
  ): Promise<void> {
    if (!wake.runId) {
      // ticket #1214: this used to return without a word, which is how a wake finished `done` with no Run and no trace.
      this.logger.error(`wake ${wake.id} (agent ${wake.agentId}) has no Run record, so "${status}" could not be written anywhere`);
      return;
    }
    const { agentsDb, runsDb } = await this.findPackDbs(wake.workspaceId);
    if (!agentsDb || !runsDb) return;
    const run = await this.recordsService.get(runsDb.id, wake.runId).catch(() => null);
    if (!run) {
      this.logger.error(`wake ${wake.id}: its Run ${wake.runId} cannot be read, so "${status}" could not be written`);
      return;
    }
    // ticket #1214: a Run made before the Runner's fields existed is updated with them: ensure first (one query once they exist).
    if (result) await this.ensureRunnerRunFields(runsDb.id);
    const statusIds = await this.optionIdsByLabel(runsDb.id, 'status');
    const ownerRow = await this.db.query.records.findFirst({ where: eq(recordsTable.id, wake.agentId), columns: { createdBy: true } });
    const actorId = ownerRow?.createdBy ?? wake.requestedBy;
    if (!actorId) return;
    const values: Record<string, unknown> = { status: statusIds.get(status) ?? null };
    if (status === 'Succeeded' || status === 'Failed' || status === 'Canceled') values['finished_at'] = new Date().toISOString();
    // #1133: the run record. Written only for what the Runner actually told us; an absent number stays absent.
    if (result) {
      const prev = run.values;
      const prevRunner = typeof prev['runner'] === 'string' && prev['runner'] !== '';
      if (result.runner !== undefined) values['runner'] = result.runner;
      if (result.tool !== undefined) values['tool'] = result.tool;
      // The Run STARTED when a Runner first took it (until then `Started at` is the time it was queued).
      if (result.startedAt && !prevRunner) values['started_at'] = result.startedAt.toISOString();
      if (result.toolVersion) values['tool_version'] = result.toolVersion;
      if (result.sessionId) values['session_id'] = result.sessionId;
      const summary = capSummary(result.summary);
      if (summary) values['summary'] = summary;
      if (result.exit) {
        const exitIds = await this.optionIdsByLabel(runsDb.id, 'exit');
        values['exit'] = exitIds.get(EXIT_LABEL[result.exit]) ?? null;
      }
      if (result.limitResumesAt) values['limit_resumes_at'] = result.limitResumesAt.toISOString();
      const asNumber = (v: unknown) => (typeof v === 'number' ? v : null);
      if (result.attemptEnded && result.usage) {
        values['tokens_in'] = addUsage(asNumber(prev['tokens_in']), result.usage.tokensIn);
        values['tokens_out'] = addUsage(asNumber(prev['tokens_out']), result.usage.tokensOut);
      }
      // ticket #1486: only what the tool reported. Cost is added up over the attempts like tokens; the model is the latest one named.
      if (result.attemptEnded && result.estimatedCostUsd != null) values['estimated_cost_usd'] = addCost(asNumber(prev['estimated_cost_usd']), result.estimatedCostUsd);
      if (result.attemptEnded && result.model) values['model'] = result.model;
    }
    if (note) {
      const before = run.values['steps'] ? blocksToMarkdown(run.values['steps']) : '';
      values['steps'] = markdownToBlocks(`${before ? `${before}\n` : ''}- **wake.${status.toLowerCase()}** — ${note}`);
    }
    await asAgentRuntime(() => this.recordsService.update(wake.workspaceId, runsDb.id, run.id, values, actorId));
  }

  /**
   * Run an agent by hand (#208, ADR-0010 §3).
   *
   * The manual run is the whole point of the runtime seam: it works with no LLM
   * at all, so the data model, the least-privilege principal and the run-class
   * stamp are shippable and dogfoodable before any managed runtime exists.
   */
  async run(membership: Membership, agentRef: string): Promise<ProjectedRecord> {
    // Idempotent, and it back-fills Runs/Agent Triggers for older workspaces.
    const { agentsDb, runsDb } = await this.ensurePackForExisting(membership);
    const agentRecord = await this.resolveAgent(agentsDb.id, agentRef);

    // A disabled agent is a definition, not a runnable thing. An unset checkbox
    // is not enabled either — least privilege beats convenience here.
    if (agentRecord.values['enabled'] !== true) {
      throw new UnprocessableEntityException(
        'This agent is disabled — enable it before running it',
      );
    }

    return this.dispatchRun({
      workspaceId: membership.workspaceId,
      agentsDb,
      runsDb,
      agentRecord,
      trigger: 'Manual',
      owner: { userId: membership.userId, scope: scopeForRole(membership.role) },
      // No retry on the manual path: a person is watching, and the failure IS
      // the answer they asked for. Retry belongs to unattended dispatch (#212).
      retries: 0,
    });
  }

  // ── Delegate to agent (#44, the flagship integrations-directory card) ──────

  /**
   * "Delegate to agent" on a record: a manual run exactly like `run()` above,
   * except the record the admin was looking at becomes the run's context
   * (`inputRecordId`), and once the run finishes — succeeded, failed, or
   * parked waiting for approval — a comment is posted back on THAT record
   * (not just the Run) linking to the Run so its full step log is one click
   * away. That comment-back is the whole feature: everything else here is
   * `run()`'s existing dispatch path with a record attached.
   *
   * Deliberately the minimal version of "mention/assign the agent on a
   * record": no new @mention affordance in the comment composer, no chat
   * surface (#39) or skills catalog (#40) — just the smallest path from
   * "pick an agent for this record" to "it worked and told me here", so the
   * integrations-directory card is real rather than a mockup. A richer
   * assign-by-@mention UX can replace this call site later without changing
   * what it calls.
   */
  async delegate(
    membership: Membership,
    agentRef: string,
    recordId: string,
  ): Promise<ProjectedRecord> {
    const { agentsDb, runsDb } = await this.ensurePackForExisting(membership);
    const agentRecord = await this.resolveAgent(agentsDb.id, agentRef);

    if (agentRecord.values['enabled'] !== true) {
      throw new UnprocessableEntityException(
        'This agent is disabled — enable it before delegating to it',
      );
    }
    await this.requireLiveRecord(membership.workspaceId, recordId);

    const run = await this.dispatchRun({
      workspaceId: membership.workspaceId,
      agentsDb,
      runsDb,
      agentRecord,
      trigger: 'Manual',
      inputRecordId: recordId,
      owner: { userId: membership.userId, scope: scopeForRole(membership.role) },
      retries: 0,
    });

    await this.postDelegationComment(
      membership.workspaceId,
      runsDb.id,
      run,
      agentRecord.id,
      agentRecord.title,
      recordId,
      membership.userId,
    );
    return run;
  }

  /** A record must exist, undeleted, in THIS workspace — same check comments.service.ts's #record mentions use. */
  private async requireLiveRecord(workspaceId: string, recordId: string): Promise<void> {
    const [row] = await this.db
      .select({ id: recordsTable.id })
      .from(recordsTable)
      .innerJoin(databasesTable, eq(databasesTable.id, recordsTable.databaseId))
      .where(
        and(
          eq(recordsTable.id, recordId),
          eq(databasesTable.workspaceId, workspaceId),
          isNull(recordsTable.deletedAt),
        ),
      )
      .limit(1);
    if (!row) throw new NotFoundException('Record not found in this workspace');
  }

  /**
   * The "posts progress back to the record" half of delegate(). Best-effort —
   * mirrors every other notify()-style producer in this file: a run that
   * finished is the result the admin asked for, and a failure to comment
   * about it must never turn that into a failed request.
   *
   * The comment carries a `record` segment pointing at the Run itself, so its
   * full step log renders as a navigable chip rather than being flattened
   * into comment text (the Run's `Steps` field is a rendered BlockNote
   * document — round-tripping it to plain text here would be lossy, the same
   * reasoning `StagedAction` above documents for `Pending action`).
   */
  private async postDelegationComment(
    workspaceId: string,
    runsDbId: string,
    run: ProjectedRecord,
    agentId: string,
    agentName: string,
    recordId: string,
    actorId: string,
  ): Promise<void> {
    const statusLabels = await this.optionLabelsById(runsDbId, 'status');
    const status = statusLabels.get(run.values['status'] as string) ?? 'done';
    const body: CommentSegment[] = [
      { type: 'text', text: `🤖 Delegated to ${agentName} — ${status}. ` },
      { type: 'record', record_id: run.id, database_id: runsDbId },
    ];
    // #734 — this comment IS the agent's own progress update; carrying its
    // real id/name means the thread no longer needs the "🤖 Delegated to
    // {name}" text prefix to establish who posted it (kept here anyway since
    // rendering surfaces haven't caught up yet — see the ticket's AC2).
    // #1181: a delegation/run status line is StoryOS's own notice, not the agent speaking: 'automation' keeps it out of the Linear
    // outbox (the agent id and name stay on the row, so provenance is not lost).
    await this.comments.create(workspaceId, recordId, body, actorId, 'automation', agentId, agentName).catch(() => undefined);
  }

  // ── Approval gates (#210, ADR-0010 §4) ──────────────────────────────────────

  /**
   * #330: authorize the parsed operation against the derived principal. The
   * proposal's display `kind` is not trusted for authorization because a model
   * could label a delete as `set_values`.
   */
  private assertActionAllowed(principal: AgentPrincipal, action: ProposedAction): void {
    const parsed = proposedActionPayloadSchema.safeParse(action.payload);
    if (!parsed.success) return; // applyProposedAction reports the detailed shape error

    const required: TokenScope = parsed.data.apply === 'record_delete' ? 'admin' : 'write';
    if (TOKEN_SCOPE_RANK[principal.scope] < TOKEN_SCOPE_RANK[required]) {
      throw new UnprocessableEntityException(
        `Cannot apply this action — it requires ${required} scope but the agent principal has ${principal.scope}`,
      );
    }
  }

  /**
   * Apply a proposed action for real, and describe what happened as a step.
   *
   * The ONLY place a ProposedAction stops being data. Both callers route through
   * it — the ungated inline path and approve — so "applied" means exactly one
   * thing regardless of whether a human was consulted.
   *
   * It executes nothing itself: `automation_action` hands off to the shared
   * AutomationActionsService (MN-046/MN-047 — the same executor buttons and
   * automations use, so agents inherit its validation, token resolution and
   * loop-guard depth), and `record_delete` is the records service's soft delete.
   */
  private async applyProposedAction(
    workspaceId: string,
    action: ProposedAction,
    principal: AgentPrincipal,
    actorId: string,
    depth: number,
  ): Promise<AgentStep> {
    // The payload crosses two untyped boundaries — an arbitrary runtime made it,
    // and it may have been round-tripped through `Pending action` JSON — so it is
    // validated here, at the apply boundary, rather than trusted at either end.
    const parsed = proposedActionPayloadSchema.safeParse(action.payload);
    if (!parsed.success) {
      throw new UnprocessableEntityException(
        `Cannot apply this ${action.kind} action — its payload is malformed: ${parsed.error.issues
          .map((i) => `${i.path.join('.')} ${i.message}`)
          .join('; ')}`,
      );
    }
    const payload = parsed.data;
    this.assertActionAllowed(principal, action);
    // #1029 — the ids in a staged payload are DATA, not authority: re-authorise the target against the workspace the
    // approval is being decided in, before anything is read, deleted or executed. (The apply paths below read by
    // record id alone, so without this a foreign workspace's ids work.)
    await assertDatabaseInWorkspace(this.db, workspaceId, payload.database_id);

    if (payload.apply === 'record_delete') {
      const result = await this.recordsService.softDelete(
        workspaceId,
        payload.database_id,
        payload.record_id,
        actorId,
        depth,
        // #542 Phase 2 — this used to default to 'human' by omission, which
        // meant an agent's own delete was indistinguishable from a person's
        // at the keyboard: a naive "skip the gate for source==='human'"
        // check (which is exactly what a workspace-declared action-class
        // gate needs) would have been fooled by this exact call into never
        // gating an agent-proposed delete at all. `actorId` above is still
        // the human OWNER for attribution (ADR-0010 §2); `source` is what
        // the gate and the change log actually key on.
        'agent',
      );
      if ('pending_approval' in result) {
        // A WORKSPACE-declared gate (separate from this agent's own
        // approval_policy field, already checked above by the caller) held
        // this delete. Nothing was applied — report that plainly rather than
        // claiming success.
        return {
          tool: 'action.pending_approval',
          summary: `Held for approval (${action.kind}): ${action.summary}`,
          detail: result.message,
        };
      }
      return {
        tool: 'action.applied',
        summary: `Applied (${action.kind}): ${action.summary}`,
        // Undo (ADR-0010 §4): the delete is soft (ADR-0009), so this is
        // recoverable — but only if the run view knows WHICH record to offer
        // back. The id is the whole undo affordance, so it goes in the log.
        detail:
          `Soft-deleted record ${payload.record_id} in database ${payload.database_id}. ` +
          `Undo: POST /workspaces/{ws}/databases/${payload.database_id}/records/${payload.record_id}/restore`,
      };
    }

    const record = await this.recordsService.get(payload.database_id, payload.record_id);
    let effects: Awaited<ReturnType<typeof this.actions.execute>>;
    try {
      effects = await this.actions.execute([payload.action], {
        workspaceId,
        databaseId: payload.database_id,
        record,
        actorId,
        /*
         * #390 — an AGENT applied this, not a rule.
         *
         * The executor is shared with automations, so without this every agent
         * write would be stamped 'automation'. `actorId` above is still the
         * OWNER: ADR-0010 §2 and #357's founder decision — "it's always a person
         * that ran the AI agent, never the agent himself".
         */
        source: 'agent',
        depth,
      });
    } catch (error) {
      // #1104 — a per-agent write gate held this record write. Nothing was applied: report that plainly, as the delete
      // gate does above, rather than failing the run or claiming success. The approval is in the Inbox.
      if (error instanceof WriteHeldForApprovalException) {
        return {
          tool: 'action.pending_approval',
          summary: `Held for approval (${action.kind}): ${action.summary}`,
          detail: `${error.detail} (approval ${error.approvalId})`,
        };
      }
      throw error;
    }
    return {
      tool: 'action.applied',
      summary: `Applied (${action.kind}): ${action.summary}`,
      detail: effects.map((e) => e.summary).join('; ') || undefined,
    };
  }

  /**
   * ticket #1498: the Run a person asks to stop, by uuid or public number, with the Runs database it lives in. Any failure is the same
   * `Run not found`, so the caller can answer one 404 for "no such run" and "a run you may not see".
   */
  async readRunForStop(workspaceId: string, runRef: string): Promise<{ run: ProjectedRecord; runsDb: { id: string; spaceId: string } } | null> {
    const { runsDb } = await this.findPackDbs(workspaceId);
    if (!runsDb) return null;
    const run = await this.resolveRun(runsDb.id, runRef).catch(() => null);
    return run ? { run, runsDb: { id: runsDb.id, spaceId: runsDb.spaceId } } : null;
  }

  /**
   * ticket #1498: write what a stop leaves on the Run record: Canceled, when it ended, WHO stopped it and WHEN (runtime-owned fields, so
   * nobody can type a name onto a run they did not stop) and one Steps line. The step line carries no name: the run is read by people
   * who may not be allowed to see who is in the workspace, and `Stopped by` is the field that names the person.
   */
  async markRunStopped(workspaceId: string, runsDbId: string, run: ProjectedRecord, by: { userId: string; at: Date; was: 'queued' | 'running' }): Promise<ProjectedRecord> {
    await this.ensureRunnerRunFields(runsDbId);
    const statusIds = await this.optionIdsByLabel(runsDbId, 'status');
    const before = run.values['steps'] ? blocksToMarkdown(run.values['steps']) : '';
    const line =
      by.was === 'queued'
        ? '- **run.stopped** — A person stopped this run before a Runner picked it up: it was cancelled and nothing ran.'
        : '- **run.stopped** — A person stopped this run while it was running. The Runner is told within about 30 seconds; what it had already changed stays changed.';
    return asAgentRuntime(() =>
      this.recordsService.update(
        workspaceId,
        runsDbId,
        run.id,
        {
          status: statusIds.get('Canceled') ?? null,
          finished_at: by.at.toISOString(),
          stopped_by: by.userId,
          stopped_at: by.at.toISOString(),
          steps: markdownToBlocks(`${before ? `${before}\n` : ''}${line}`),
        },
        by.userId,
      ),
    );
  }

  /** Resolve a Run record by uuid or public number, like resolveAgent. */
  private async resolveRun(runsDbId: string, ref: string): Promise<ProjectedRecord> {
    if (UUID_RE.test(ref)) return this.recordsService.get(runsDbId, ref);
    const number = Number(ref);
    if (!Number.isInteger(number) || number <= 0) throw new NotFoundException('Run not found');
    return this.recordsService.getByNumber(runsDbId, number);
  }

  /**
   * The shared half of approve/reject: both resolve the same run, insist on the
   * same state, close the gate the same way, and differ only in whether they
   * apply. Forking that would be how the two verdicts drift out of sync.
   */
  private async resolveGate(
    membership: Membership,
    runRef: string,
    verdict: 'approve' | 'reject',
    reason?: string,
  ): Promise<ProjectedRecord> {
    const { runsDb } = await this.ensurePackForExisting(membership, 'Run');
    const run = await this.resolveRun(runsDb.id, runRef);

    const statusIds = await this.optionIdsByLabel(runsDb.id, 'status');
    const waitingId = statusIds.get('Waiting approval');
    // Only a parked run has a gate to resolve. Approving a Succeeded run would
    // re-apply its action; approving a Failed one would apply an action its run
    // never reached. Both are 422, not 404 — the run exists, its state is wrong.
    if (!waitingId || run.values['status'] !== waitingId) {
      throw new UnprocessableEntityException('This run is not waiting for approval');
    }

    // #603 — the AUTHORITATIVE staged data now lives on the shared `approvals`
    // row (same table automation actions use); `run.values['pending_action']`
    // is kept only as a display copy (see dispatchRun's staging comment) and
    // is the fallback here purely for a run staged before this change
    // deployed — one still `Waiting approval` with no approvals row to its
    // name. Once every pre-deploy run has drained, this fallback is dead code
    // (worth deleting then, not now — it costs nothing while it's rare).
    const approvalRow = await this.approvals.findByRunId(membership.workspaceId, run.id);
    const snapshotAction = agentProposedActionOf(approvalRow);
    const serverStaged: StagedAction | null = snapshotAction
      ? {
          action: snapshotAction.proposed,
          steps: snapshotAction.steps,
          principal: snapshotAction.principal,
          usage: snapshotAction.usage,
        }
      : null;
    // #1029 — an APPROVE acts only on the server-side approvals row. `pending_action` is an ordinary, user-editable text
    // field on the run record (any contributor can PATCH it), so a run record forged with status "Waiting approval" and a
    // hand-written payload + principal used to be applied as if the server had staged it. It is a display copy and is
    // never trusted to decide what runs. A REJECT applies nothing, so it may still read it to close a legacy parked run.
    const stagedFromRecord = snapshotAction ? null : parseStaged(run.values['pending_action']);
    if (verdict === 'approve' && !serverStaged) {
      throw new UnprocessableEntityException(
        'This run has no server-side approval to apply — reject it and run the agent again',
      );
    }
    const staged = serverStaged ?? stagedFromRecord;
    if (!staged) {
      throw new UnprocessableEntityException(
        'This run is waiting for approval but has no staged action to resolve',
      );
    }
    // #603 — `expireStale()` (piggybacked on AutomationsService.tick(), same
    // as automation approvals) only touches the approvals row, never this
    // run record's own status — so the guard above (`run.values['status']
    // !== waitingId`) stays true for a run whose gate expired a week ago.
    // Without this second check, re-approving a long-stale run would still
    // apply the now-ancient action. `decide()` below would itself refuse a
    // non-pending row, but only AFTER the apply already ran — too late.
    if (approvalRow && approvalRow.status !== 'pending') {
      throw new UnprocessableEntityException(
        `This approval is no longer pending (${approvalRow.status}) and cannot be resolved`,
      );
    }
    // A row can be `status: 'pending'` and still be PAST its expiry — nothing
    // has swept it yet (the sweep piggybacks a tick, same as the automation
    // case). Checked here too, not only inside `decide()` below, for the
    // same reason as the status check above: `decide()` runs AFTER apply,
    // so its own expiry check alone would apply the stale action first and
    // only fail afterward — the worst of both outcomes.
    if (approvalRow && approvalRow.expiresAt < new Date()) {
      throw new UnprocessableEntityException('This approval expired before it was decided');
    }

    const actorId = membership.userId;
    const steps = [...staged.steps];

    if (verdict === 'approve') {
      // NOW the action happens — the first and only time. If applying throws, the
      // run stays parked and the gate stays open: the caller gets the error and
      // can retry, rather than the run being marked Succeeded over a no-op.
      if (!staged.principal) {
        throw new UnprocessableEntityException(
          'This approval predates scoped principals and cannot be applied safely — reject it and run the agent again',
        );
      }
      const principal = await this.currentPrincipal(membership.workspaceId, staged.principal);
      steps.push(
        await this.applyProposedAction(
          membership.workspaceId,
          staged.action,
          principal,
          actorId,
          0,
        ),
      );
    } else {
      // Reject applies NOTHING. There is no rollback here and there is nothing to
      // roll back — the action never left the `Pending action` blob. That is the
      // whole payoff of staging (ADR-0010 §4).
      //
      // #115: an optional reject reason rides in the step log, mirroring how the
      // automation-action gate records it (approvals.service.ts appends
      // `— ${reason}` to its rejection line). Agent runs keep their outcome in
      // `Steps`, not a `reason` column, so this is the same mechanism, not a new
      // one — no schema change needed.
      const trimmedReason = reason?.trim();
      steps.push({
        tool: 'action.rejected',
        summary: `Rejected (${staged.action.kind}): ${staged.action.summary}${
          trimmedReason ? ` — ${trimmedReason}` : ''
        }`,
        detail: 'The proposed action was not applied. The run was canceled with no side effects.',
      });
    }

    // #603 — flip the shared approvals row (notify/audit-comment included)
    // AFTER apply/reject succeeds above, never before: applying is what can
    // fail, and the existing contract is that a failed apply leaves the gate
    // open for a retry. Flipping first would mark the row "approved" against
    // an action that was never actually applied — worse than today, not an
    // upgrade. No row exists for a run staged before this change deployed
    // (the `parseStaged` fallback above) — nothing to flip then, skip it.
    if (approvalRow) {
      await this.approvals.decide(
        membership.workspaceId,
        approvalRow.id,
        actorId,
        verdict === 'approve' ? 'approved' : 'rejected',
        reason,
      );
    }

    let resolved = await asAgentRuntime(() => this.recordsService.update(
      membership.workspaceId,
      runsDb.id,
      run.id,
      {
        status: statusIds.get(verdict === 'approve' ? 'Succeeded' : 'Canceled') ?? null,
        finished_at: new Date().toISOString(),
        steps: markdownToBlocks(stepsToMarkdown(steps)),
        // The gate is closed. Clearing this is what stops a second approve from
        // applying the action twice — the state check above then reads Succeeded,
        // and there is no payload left to replay either way.
        pending_action: null,
      },
      actorId,
    ));

    // MN-168/MN-188: an approved run only truly succeeds now, so this is where
    // a staged non_ai run counts, or a staged storyos_ai run is charged — not
    // at staging time. run_class was already stamped at dispatch (before this
    // gate ever existed), so this only reads it back; it never re-classifies.
    if (verdict === 'approve') {
      const runClassIds = await this.optionIdsByLabel(runsDb.id, 'run_class');
      if (run.values['run_class'] === runClassIds.get('Non-AI')) {
        await this.entitlements.recordNonAiRun(membership.workspaceId);
      } else if (run.values['run_class'] === runClassIds.get('StoryOS AI')) {
        resolved = await this.chargeStoryOsAiRun(
          membership.workspaceId,
          runsDb.id,
          resolved,
          actorId,
          staged.usage,
        );
      }
    }
    return resolved;
  }

  /** Approve a parked run: apply the staged action, then Succeed it (#210). */
  async approveRun(membership: Membership, runRef: string): Promise<ProjectedRecord> {
    return this.resolveGate(membership, runRef, 'approve');
  }

  /** Reject a parked run: apply nothing, Cancel it (#210). Optional reason (#115). */
  async rejectRun(
    membership: Membership,
    runRef: string,
    reason?: string,
  ): Promise<ProjectedRecord> {
    return this.resolveGate(membership, runRef, 'reject', reason);
  }

  /**
   * The parsed staged action + step log of a parked run (#115/#114). Lets the
   * Inbox render exactly what is being approved — the proposal and the steps
   * that led to it — inline and human-readably, instead of only a one-line
   * snippet or the raw `Pending action` JSON. Returns null when the run isn't
   * staged (already resolved, failed, or never gated), so the caller can fall
   * back to the snippet without a special-cased error.
   */
  async getStagedAction(
    membership: Membership,
    runRef: string,
  ): Promise<{ action: ProposedAction; steps: AgentStep[] } | null> {
    const { runsDb } = await this.ensurePackForExisting(membership, 'Run');
    const run = await this.resolveRun(runsDb.id, runRef);
    // #1029 — show what the SERVER staged (the approvals row), not the editable display copy: what a person is asked to
    // approve must be what would actually run.
    const approvalRow = await this.approvals.findByRunId(membership.workspaceId, run.id);
    const proposed = approvalRow?.status === 'pending' ? agentProposedActionOf(approvalRow) : null;
    if (proposed) return { action: proposed.proposed, steps: proposed.steps };
    const staged = parseStaged(run.values['pending_action']);
    if (!staged) return null;
    return { action: staged.action, steps: staged.steps };
  }

  /**
   * Superadmin kill-switch (#300, MN-216c) — cancel a run in ANY workspace,
   * not just one the caller belongs to. This is the one piece #158/MN-216 was
   * still missing (see #300's own split note): every other run mutation
   * above is workspace-scoped, membership-gated. This one is neither — the
   * caller is AdminController, already behind PlatformAdminGuard, reaching
   * across workspaces by design.
   *
   * A pure status flip to Canceled, same status-id lookup as resolveGate
   * above — nothing else changes. Deliberately does NOT run reject's "apply
   * nothing" step-log entry and does NOT clear `pending_action`: this is an
   * operator stopping a runaway/abusive run from outside the workspace, not
   * its owner resolving their own gate, and the ticket is explicit that this
   * is a status flip, not a mutation of what the run already applied. Leaving
   * `pending_action` untouched is still safe: resolveGate's own guard only
   * resolves a run whose status IS "Waiting approval", so a Canceled run can
   * never be approved/rejected afterward and double-apply its staged action.
   */
  async adminCancelRun(
    workspaceId: string,
    runRef: string,
    actorId: string,
  ): Promise<ProjectedRecord> {
    const { runsDb } = await this.findPackDbs(workspaceId);
    if (!runsDb) throw new NotFoundException('This workspace has no Runs database');
    const run = await this.resolveRun(runsDb.id, runRef);

    const statusIds = await this.optionIdsByLabel(runsDb.id, 'status');
    const cancelableIds = new Set(
      ['Queued', 'Running', 'Waiting approval']
        .map((label) => statusIds.get(label))
        .filter((id): id is string => Boolean(id)),
    );
    const currentStatus = run.values['status'];
    if (typeof currentStatus !== 'string' || !cancelableIds.has(currentStatus)) {
      throw new UnprocessableEntityException(
        'This run is not queued, running, or waiting for approval — it cannot be canceled',
      );
    }

    const canceled = await this.recordsService.update(
      workspaceId,
      runsDb.id,
      run.id,
      { status: statusIds.get('Canceled') ?? null },
      actorId,
    );
    // ticket #1130: a Queued/Running Your-own-AI Run has a wake behind it; cancelling the Run must cancel that too, or a Runner
    // could still claim (or keep working on) a Run an operator stopped. A Runner mid-run learns on its next heartbeat: 409 lease_lost.
    await this.wakes.cancelForRun(workspaceId, run.id);
    return canceled;
  }

  // ── Trigger bindings (#211, ADR-0010 §5) ────────────────────────────────────

  /**
   * Validate a `(database, state, agent)` binding against live schema.
   *
   * The binding stores ids as text (databases and their fields aren't records),
   * so nothing else would catch a state field on the wrong database, a field
   * that isn't a select, or an option lifted from a different field. Without
   * this the dispatcher would simply never fire and the user would have no idea
   * why — so it is a 422 at create time, not a silent no-op at dispatch time.
   */
  async validateBinding(
    workspaceId: string,
    binding: { database_id: string; state_field_id: string; state_option_id: string },
  ) {
    const database = await this.db.query.databases.findFirst({
      where: and(
        eq(databasesTable.id, binding.database_id),
        eq(databasesTable.workspaceId, workspaceId),
      ),
    });
    if (!database) {
      throw new UnprocessableEntityException('That database does not exist in this workspace');
    }

    const field = await this.db.query.fields.findFirst({
      where: and(
        eq(fieldsTable.id, binding.state_field_id),
        eq(fieldsTable.databaseId, binding.database_id),
      ),
    });
    if (!field) {
      throw new UnprocessableEntityException(
        `That state field does not exist on "${database.name}"`,
      );
    }
    // A state is a select — that is what makes "entering a state" a discrete,
    // observable transition rather than an arbitrary value change.
    if (field.type !== 'select') {
      throw new UnprocessableEntityException(
        `A state field must be a select field — "${field.displayName}" is ${field.type}`,
      );
    }

    const option = await this.db.query.selectOptions.findFirst({
      where: and(
        eq(selectOptions.id, binding.state_option_id),
        eq(selectOptions.fieldId, field.id),
      ),
    });
    if (!option) {
      throw new UnprocessableEntityException(
        `That state option does not belong to "${field.displayName}"`,
      );
    }

    return { database, field, option };
  }

  /**
   * ticket #1130 — validate a RELATION binding: a relation field on the database that points at the Agents database. Without this a
   * binding on the wrong field would simply never fire and nobody would know why, so it is a 422 at create time.
   */
  async validateRelationBinding(workspaceId: string, agentsDbId: string, binding: { database_id: string; relation_field_id: string }) {
    const database = await this.db.query.databases.findFirst({
      where: and(eq(databasesTable.id, binding.database_id), eq(databasesTable.workspaceId, workspaceId)),
    });
    if (!database) throw new UnprocessableEntityException('That database does not exist in this workspace');
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.id, binding.relation_field_id), eq(fieldsTable.databaseId, binding.database_id)),
    });
    if (!field) throw new UnprocessableEntityException(`That relation field does not exist on "${database.name}"`);
    if (field.type !== 'relation') {
      throw new UnprocessableEntityException(`An agent field must be a relation field — "${field.displayName}" is ${field.type}`);
    }
    const config = (field.config ?? {}) as { relation_id?: string; side?: 'a' | 'b' };
    const relation = config.relation_id
      ? await this.db.query.relations.findFirst({ where: and(eq(relationsTable.id, config.relation_id), eq(relationsTable.workspaceId, workspaceId)) })
      : null;
    const otherDatabaseId = relation ? (config.side === 'b' ? relation.databaseAId : relation.databaseBId) : null;
    if (otherDatabaseId !== agentsDbId) {
      throw new UnprocessableEntityException(`"${field.displayName}" does not point at the Agents database, so linking it cannot wake an agent`);
    }
    return { database, field };
  }

  /**
   * Create a binding record after validating it (#211).
   *
   * Only *create* is a bespoke endpoint, and only because validation has to
   * happen somewhere. List/read/update/remove go through the normal records API
   * on the Agent Triggers database — record CRUD is not duplicated here.
   *
   * Two kinds (ticket #1130): a STATE binding (`state_field_id` + `state_option_id`, unchanged) or a RELATION binding
   * (`relation_field_id`: "when this field links to the agent, wake it"). Exactly one kind per binding.
   */
  async createBinding(
    membership: Membership,
    input: {
      agent: string;
      database_id: string;
      state_field_id?: string;
      state_option_id?: string;
      relation_field_id?: string;
      human_gate?: boolean;
      enabled?: boolean;
      /** ticket #1324 follow-up: a record filter that must match for the binding to wake the agent. Validated to compile against the database. */
      condition?: FilterNode;
    },
    source: ChangeSource = 'human',
  ): Promise<ProjectedRecord> {
    const { agentsDb, triggersDb } = await this.ensurePackForExisting(membership);
    const agentRecord = await this.resolveAgent(agentsDb.id, input.agent);
    if (input.condition) await this.assertConditionCompiles(input.database_id, input.condition, membership.userId);
    const conditionText = input.condition ? { condition: writeTriggerCondition(input.condition) } : {};
    if (input.relation_field_id) {
      if (input.state_field_id || input.state_option_id) {
        throw new UnprocessableEntityException('A binding is either a state binding or a relation binding, not both');
      }
      if (input.human_gate) {
        throw new UnprocessableEntityException('human_gate belongs to state bindings: a relation binding has no state to be gated out of');
      }
      const { database, field } = await this.validateRelationBinding(membership.workspaceId, agentsDb.id, {
        database_id: input.database_id,
        relation_field_id: input.relation_field_id,
      });
      return this.recordsService.create(
        membership.workspaceId,
        triggersDb.id,
        {
          name: `${agentRecord.title} ← ${database.name}.${field.displayName} links it`,
          agent: [agentRecord.id],
          database: input.database_id,
          relation_field: input.relation_field_id,
          ...conditionText,
          enabled: input.enabled ?? true,
        },
        membership.userId,
        0,
        source,
      );
    }
    if (!input.state_field_id || !input.state_option_id) {
      throw new UnprocessableEntityException('A binding needs a state field and option, or a relation field');
    }
    const { database, field, option } = await this.validateBinding(membership.workspaceId, {
      database_id: input.database_id,
      state_field_id: input.state_field_id,
      state_option_id: input.state_option_id,
    });

    return this.recordsService.create(
      membership.workspaceId,
      triggersDb.id,
      {
        name: `${agentRecord.title} ← ${database.name}.${field.displayName} = ${option.label}`,
        agent: [agentRecord.id],
        database: input.database_id,
        state_field: input.state_field_id,
        state_option: input.state_option_id,
        human_gate: input.human_gate ?? false,
        ...conditionText,
        // A binding you just created is one you meant to arm.
        enabled: input.enabled ?? true,
      },
      membership.userId,
      0,
      source,
    );
  }

  /**
   * ticket #1324 follow-up - a binding's condition must COMPILE against the binding's database (the same compiler a saved view's filter
   * goes through), so a misspelt field or an op the field cannot take is a clean 422 at create, not a trigger that fails closed later.
   */
  async assertConditionCompiles(databaseId: string, condition: FilterNode, actorId: string): Promise<void> {
    const defs = await this.recordsService.fieldDefs(databaseId);
    try {
      compileFilter(condition, { defs: new Map(defs.map((d) => [d.api_name, d])), currentUserId: actorId });
    } catch (error) {
      throw new UnprocessableEntityException(`The trigger's condition cannot be used on this database: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The verdict of a trigger's condition on ONE record: wake (no condition, or it matches), or a skip with a code: `condition_not_met`
   * (it does not match) or `condition_invalid` (it could not be read, compiled or evaluated). Anything but a clean "matches" is a skip:
   * FAIL CLOSED, so a broken guard never turns into "wake for everyone".
   */
  async conditionVerdict(
    databaseId: string,
    recordId: string,
    condition: TriggerCondition,
    actorId: string | null,
  ): Promise<{ wake: true } | { wake: false; code: 'condition_not_met' | 'condition_invalid'; detail: string }> {
    if (condition.kind === 'none') return { wake: true };
    if (condition.kind === 'invalid') return { wake: false, code: 'condition_invalid', detail: condition.reason };
    try {
      const defs = await this.recordsService.fieldDefs(databaseId);
      const where = compileFilter(condition.filter, { defs: new Map(defs.map((d) => [d.api_name, d])), currentUserId: actorId ?? '' });
      const [row] = await this.db.select({ id: recordsTable.id }).from(recordsTable).where(and(eq(recordsTable.id, recordId), where)).limit(1);
      return row ? { wake: true } : { wake: false, code: 'condition_not_met', detail: "the record does not match the trigger's condition" };
    } catch (error) {
      return { wake: false, code: 'condition_invalid', detail: `the condition could not be evaluated: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** Read a binding's stored condition (see trigger-condition.ts). */
  triggerConditionOf(binding: { values: Record<string, unknown> }): TriggerCondition {
    return readTriggerCondition(binding.values['condition']);
  }

  /** A wake the trigger's condition refused, kept as a visible, finished wake (never a silent drop). See AgentWakesService.recordSkip. */
  recordConditionSkip(input: Parameters<AgentWakesService['recordSkip']>[0]) {
    return this.wakes.recordSkip(input);
  }

}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
