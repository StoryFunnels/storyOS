import { loadAgentAvatars } from '../agents/agent-avatar';
import { parseSkillRefs, skillLabelsText, skillRefDisplay } from '../skills/skill-refs';
import { AGENT_TOOLS_ALL, MCP_TOOL_NAMES, parseAgentTools, validateAgentSettings } from '@storyos/schemas';
import type { AgentAvatar, TokenScope } from '@storyos/schemas';
import { RunCredentialsService } from '../tokens/run-credentials.service';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { user as userTable } from '../db/schema';
import { agentWakes, comments, databases, fields, memberships, records, runnerAgents, runners, selectOptions, spaces, workspaces } from '../db/schema';
import { codedException } from '../common/coded-exception';
import { AgentScopeService } from '../agents/agent-scope';
import { AccessService } from '../access/access.service';
import type { EffectiveRole } from '../access/access.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SkillsService } from '../skills/skills.service';
import { AgentPersonalityStore } from '../agents/agent-personality.store';
import { effectiveTargets, targetEntriesText } from '../agents/agent-contract.logic';
import { loadSignedSnapshot } from '../agents/agent-contract.store';
import { parseTargetList } from '../agents/agent-contract.targets';
import { RECORD_CONTENT_RULE, SKILL_TEXT_CAP } from '../agents/agent-runtime';
import type { Membership } from '../workspaces/workspace-access.guard';
import { runnerConnection, offlineSince } from './runner-present';
import { AgentBudgetService } from './agent-budget.service';
import type { BudgetStatus } from './agent-budget';
import { holdFor } from './runner-sharing';
import type { Hold } from './runner-sharing';
import type { RunnerRow } from './runner-present';
import {
  WAKE_CLAIM_MAX,
  WAKE_HISTORY_TTL_MS,
  WAKE_LEASE_SECONDS,
  WAKE_LONG_POLL_MAX_SECONDS,
  WAKE_LONG_POLL_TICK_MS,
  WAKE_MAX_ATTEMPTS,
  WAKE_MAX_DEPTH,
  WAKE_QUEUE_TTL_MS,
  WAKE_RUN_CEILING_MS,
} from './wake.constants';
import type { WakeReason, WakeStatus } from './wake.constants';
import { deriveRunState, maskRunState, MASKED_RUNNER_NAME } from './run-state';
import { mayStopRun } from './run-stop';
import type { RunState } from './run-state';
import type { WakeCompleteInput } from './runner.dto';
import { attemptLine, capSummary, describeLimitSource, resolveLimitUntil } from './run-record';
import type { RunResult } from './run-record';

export type WakeRow = typeof agentWakes.$inferSelect;

/** One entry of `reasons`: a distinct reason merged into a wake, how many times it arrived, and what it carried (never record text). */
export interface WakeReasonEntry {
  reason: string;
  count: number;
  last_at: string;
  detail?: Record<string, unknown>;
}

export interface EnqueueInput {
  workspaceId: string;
  agentId: string;
  reason: WakeReason;
  recordId?: string | null;
  /** The person whose action caused the wake (the access check's subject). null = nobody (a system cause); then only the owner is checked. */
  requestedBy: string | null;
  depth?: number;
  /** Idempotency for a REPLAY of the same event (a comment id, an approval id). */
  sourceKey?: string | null;
  /** What the cause carries that is not record text (a `run_agent` prompt override). Last writer wins. */
  context?: Record<string, unknown> | null;
  /** What goes on this reason's entry in `reasons` (an approval's verdict). */
  detail?: Record<string, unknown>;
  /** Create the Run for a NEW wake through the registered hook. `dispatchRun` passes false: it makes its own Run (and has already stamped the class). */
  materialize?: boolean;
}

export type SkipCode =
  | 'loop_guard'
  | 'agent_not_found'
  | 'agent_disabled'
  | 'not_own_ai'
  | 'owner_inactive'
  | 'requester_not_member'
  | 'agent_not_visible'
  | 'record_not_found'
  | 'personal_content'
  | 'record_not_visible'
  | 'owner_cannot_read';

/**
 * ticket #1324 follow-up - why a trigger did NOT wake its agent although the record reached the bound state: the trigger's condition
 * refused it. Recorded as a finished wake (see `recordSkip`) so the skip is on the record, never a silent drop.
 */
export type ConditionSkipCode = 'condition_not_met' | 'condition_invalid';

const CONDITION_SKIP_MESSAGES: Record<ConditionSkipCode, string> = {
  condition_not_met: "Not woken: the record does not match this trigger's condition.",
  condition_invalid: "Not woken: this trigger's condition could not be read or evaluated, so it failed closed.",
};

export interface RecordSkipInput {
  workspaceId: string;
  agentId: string;
  recordId: string;
  databaseId: string;
  requestedBy: string | null;
  depth: number;
  /** The Agent Triggers record whose condition refused. */
  triggerId: string;
  code: ConditionSkipCode;
  /** Why, in words (no record text: it names the rule, never the data). */
  detail: string;
  reason: 'state_change' | 'assigned';
}

export type EnqueueResult =
  | { outcome: 'created'; wake: WakeRow }
  | { outcome: 'coalesced'; wake: WakeRow }
  | { outcome: 'duplicate'; wake: WakeRow }
  | { outcome: 'skipped'; code: SkipCode; message: string };

/** The Run record side of a wake, registered by AgentsService (the `jobs.registerExecutor` pattern): this module cannot import it. */
export interface WakeRunHooks {
  /** Create the Queued Run for a new wake (mention, approval): the same Run `dispatchRun` makes for its own wakes. Returns the Run's id. */
  createRun(wake: WakeRow): Promise<string>;
  /** Move the Run along. `note` is appended to its step log. Best-effort: a Run that cannot be updated never undoes a wake transition. */
  setRunStatus(wake: WakeRow, status: 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Canceled', note?: string, result?: RunResult): Promise<void>;
}

const SKIP_MESSAGES: Record<SkipCode, string> = {
  loop_guard: 'This agent was woken by another agent too many times in a row, so it was not woken again.',
  agent_not_found: 'Agent not found.',
  agent_disabled: 'This agent is disabled — enable it first.',
  not_own_ai: 'Only an agent whose AI mode is "Your own AI" is woken through the queue.',
  owner_inactive: "This agent's owner is no longer an active member of this workspace.",
  requester_not_member: 'Not a member of this workspace.',
  agent_not_visible: 'Agent not found.',
  record_not_found: 'Record not found in this workspace.',
  personal_content: 'Personal content never wakes an agent.',
  record_not_visible: 'Record not found in this workspace.',
  owner_cannot_read: "This agent's owner cannot read that record, so the agent cannot act on it.",
};

function skip(code: SkipCode): EnqueueResult {
  return { outcome: 'skipped', code, message: SKIP_MESSAGES[code] };
}

/**
 * ticket #1184 — one attached skill as a Runner run receives it: the manager's own text (like the agent's goal and instructions),
 * resolved by name when the wake is claimed. `truncated` is set whenever the text was cut, with the original and kept sizes, so a
 * run never works from a silently shortened skill (CLAUDE.md: capped results say so).
 */
export interface ClaimedSkill {
  name: string;
  when_to_use: string;
  instructions: string;
  truncated: { chars: number; kept: number } | null;
}

/** The most skill text ONE claim carries across all the agent's skills (each skill is also capped at SKILL_TEXT_CAP). */
export const SKILL_TOTAL_CAP = 24_000;

/** What the claim hands the Runner for one wake: ids, a reason and counts. NEVER record text (ADR-0021 §7). */
export interface ClaimedWake {
  id: string;
  nonce: string;
  lease_expires_at: Date;
  lease_seconds: number;
  heartbeat_seconds: number;
  reason: string;
  reasons: WakeReasonEntry[];
  depth: number;
  run_id: string | null;
  agent: { id: string; name: string; goal: string | null; instructions: string | null; skills: string | null; skill_instructions: ClaimedSkill[]; personality_block: string | null; content_rule: string; target_databases: string | null; scope: { enforced: boolean; spaces: Array<{ id: string; name: string }>; databases: Array<{ id: string; name: string; space_id: string; via: 'database' | 'space' }>; unresolved: string[] }; model: string | null; tools: string[] };
  record: { id: string; database_id: string; number: number | null } | null;
  context: unknown;
  /**
   * ticket #1132 / ADR-0021 §4 — the per-run credential, minted by the server at claim and shown ONCE here (only its hash is stored).
   * It acts as the agent (never above `write`), expires with the lease and is revoked at completion, lease loss, cancel and Runner removal.
   * The Runner never chooses it, never keeps it past the run and never sends it to a `/runner/v1/*` route (those refuse it).
   */
  credential: { token: string; scope: TokenScope; expires_at: Date };
}

/** Plain text of a rich_text value (BlockNote block array) without importing the schemas package's markdown converter into this module. */
function plainText(value: unknown): string | null {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === 'string') return void out.push(node);
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node === 'object') {
      const o = node as Record<string, unknown>;
      if (typeof o.text === 'string') out.push(o.text);
      if (o.content) walk(o.content);
      if (o.children) walk(o.children);
      if (Array.isArray(o.content) || Array.isArray(o.children)) out.push('\n');
    }
  };
  walk(value);
  const text = out.join('').replace(/\n{3,}/g, '\n\n').trim();
  return text || null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Returns a Runner's claimed wakes to the queue. Called INSIDE `RunnersService.revoke`'s transaction (ADR-0021 §3: removing a
 * Runner returns its claimed wakes), so a Runner is never revoked while its wakes still say they are being worked on. The attempt
 * counter is NOT bumped: losing a wake because a person removed the machine is not the wake's failure.
 */
export async function returnClaimedWakesTx(tx: Pick<Db, 'update'>, runnerId: string): Promise<WakeRow[]> {
  const rows = await tx
    .update(agentWakes)
    .set({ status: 'queued', runnerId: null, claimNonce: null, leaseExpiresAt: null, claimedAt: null, updatedAt: new Date() })
    .where(and(eq(agentWakes.runnerId, runnerId), eq(agentWakes.status, 'claimed')))
    .returning();
  return rows;
}

@Injectable()
export class AgentWakesService {
  private readonly logger = new Logger(AgentWakesService.name);
  private hooks: WakeRunHooks | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
    private readonly notifications: NotificationsService,
    private readonly runCredentials: RunCredentialsService,
    /** ticket #1184: resolves the skills an agent names, as its owner, for the claim. */
    private readonly skillsService: SkillsService,
    /** ticket #1138: the agent's monthly budget. A paused agent is not given a wake; a run's usage may owe its manager a notice. */
    private readonly budgets: AgentBudgetService,
    /** ticket #1195: the ONE resolver of where an agent works (its databases plus its spaces' databases, read now). */
    private readonly agentScope: AgentScopeService,
    /** ticket #1515: the agent's personality, read fresh at EVERY claim (never cached), so an edit is what the next run is handed. */
    private readonly personalities: AgentPersonalityStore,
  ) {}

  registerRunHooks(hooks: WakeRunHooks): void {
    this.hooks = hooks;
  }

  // ---------------------------------------------------------------- the agent, read straight off its record

  /** The Agents database and the three field ids this module reads off an agent record. Null when the workspace has no Agents database. */
  private async agentsDbInfo(workspaceId: string) {
    const db = await this.db.query.databases.findFirst({
      where: and(eq(databases.workspaceId, workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agents'), isNull(databases.deletedAt)),
      columns: { id: true, spaceId: true },
    });
    if (!db) return null;
    const fieldRows = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, db.id), inArray(fields.apiName, ['enabled', 'ai_mode', 'goal', 'instructions', 'skills', 'target_databases', 'target_spaces', 'tools', 'model'])),
      columns: { id: true, apiName: true },
    });
    const byName = new Map(fieldRows.map((f) => [f.apiName, f.id]));
    const aiModeFieldId = byName.get('ai_mode');
    const ownAiOption = aiModeFieldId
      ? await this.db.query.selectOptions.findFirst({ where: and(eq(selectOptions.fieldId, aiModeFieldId), eq(selectOptions.label, 'Your own AI')), columns: { id: true } })
      : null;
    return { id: db.id, spaceId: db.spaceId, fieldIds: byName, ownAiOptionId: ownAiOption?.id ?? null };
  }

  private async claimScope(workspaceId: string, agentId: string): Promise<ClaimedWake['agent']['scope']> {
    const d = await this.agentScope.describe(workspaceId, agentId);
    return d ? { enforced: d.enforced, spaces: d.spaces, databases: d.databases, unresolved: d.unresolved } : { enforced: false, spaces: [], databases: [], unresolved: [] };
  }

  /** The agent's `model` setting as the claim sends it: text that passes the write-time rule, else null (= the customer's own default). */
  private agentModel(raw: unknown): string | null {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const model = raw.trim();
    return validateAgentSettings({ model }).length === 0 ? model : null;
  }

  private async workspaceDefaultModel(workspaceId: string): Promise<string | null> {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId), columns: { settings: true } });
    const v = (ws?.settings as Record<string, unknown> | undefined)?.['default_agent_model'];
    return typeof v === 'string' ? v : null;
  }

  /** [] = the essentials only; names = extras added to them; ['all'] = every tool the credential's role allows. Names that left the registry are dropped. */
  private agentTools(raw: unknown): string[] {
    const saved = parseAgentTools(raw);
    if (saved.includes(AGENT_TOOLS_ALL)) return [AGENT_TOOLS_ALL];
    return saved.filter((t) => MCP_TOOL_NAMES.includes(t));
  }

  private agentFacts(info: NonNullable<Awaited<ReturnType<AgentWakesService['agentsDbInfo']>>>, values: Record<string, unknown>) {
    const enabledId = info.fieldIds.get('enabled');
    const aiModeId = info.fieldIds.get('ai_mode');
    return {
      enabled: enabledId ? values[enabledId] === true : false,
      ownAi: Boolean(aiModeId && info.ownAiOptionId && values[aiModeId] === info.ownAiOptionId),
    };
  }

  private async activeMembership(workspaceId: string, userId: string) {
    return this.db.query.memberships.findFirst({
      where: and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId), eq(memberships.status, 'active')),
    });
  }

  /**
   * ticket #1152: what the catch-up needs to know about an agent, read straight off its record. `owner` is the agent's active
   * membership (the identity it reads as); null when the owner left, in which case nothing may be woken.
   */
  async catchUpFacts(workspaceId: string, agentId: string) {
    const info = await this.agentsDbInfo(workspaceId);
    if (!info) return null;
    const agent = await this.db.query.records.findFirst({
      where: and(eq(records.id, agentId), eq(records.databaseId, info.id), isNull(records.deletedAt)),
      columns: { id: true, values: true, createdBy: true },
    });
    if (!agent) return null;
    const facts = this.agentFacts(info, agent.values as Record<string, unknown>);
    const owner = agent.createdBy ? await this.activeMembership(workspaceId, agent.createdBy) : null;
    return { ...facts, owner: owner ?? null };
  }

  // ---------------------------------------------------------------- a refused wake, kept visible

  /**
   * ticket #1324 follow-up: a trigger's condition refused this record, so no wake was queued. That is recorded as a wake that is ALREADY
   * finished (`canceled`, with `reasons[0].detail.skipped` = the code), so `list_agent_wakes` shows "this record reached the state, the
   * agent was NOT woken, and why" instead of a silence a person can only explain by reading the trigger. It never takes the open-wake slot
   * (that index covers queued and claimed only), is never claimed, and is swept with other finished wakes. It carries ids and a rule's
   * name, never record text (ADR-0021 section 7).
   */
  async recordSkip(input: RecordSkipInput, now = new Date()): Promise<WakeRow> {
    const detail = { skipped: input.code, trigger_id: input.triggerId, why: input.detail };
    const [row] = await this.db
      .insert(agentWakes)
      .values({
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        recordId: input.recordId,
        databaseId: input.databaseId,
        reason: input.reason,
        requestedBy: input.requestedBy,
        depth: input.depth,
        status: 'canceled',
        finishedAt: now,
        reasons: [{ reason: input.reason, count: 1, last_at: now.toISOString(), detail }],
      })
      .returning();
    return row!;
  }

  // ---------------------------------------------------------------- enqueue (the ONE entry every wake source calls)

  /**
   * Creates a wake, or merges the event into the open wake for the same agent and record (ADR-0021 §1).
   *
   * Every source goes through here so the access rule cannot be forgotten at one of them: a wake is created ONLY if the person
   * whose action caused it can read the record AND the agent, and the agent's OWNER (whom it acts as) can read the record too.
   * Nothing is created otherwise, and the caller is told only a code (the 404-style answer for a record or agent it cannot see).
   * Personal content never wakes anything: this is the emit-time suppression CLAUDE.md requires, not a read-time filter.
   */
  async enqueue(input: EnqueueInput, now = new Date()): Promise<EnqueueResult> {
    const depth = input.depth ?? 0;
    if (depth > WAKE_MAX_DEPTH) return skip('loop_guard');

    const info = await this.agentsDbInfo(input.workspaceId);
    const agent = info
      ? await this.db.query.records.findFirst({
          where: and(eq(records.id, input.agentId), eq(records.databaseId, info.id), isNull(records.deletedAt)),
          columns: { id: true, title: true, values: true, createdBy: true },
        })
      : null;
    if (!info || !agent) return skip('agent_not_found');
    const facts = this.agentFacts(info, agent.values as Record<string, unknown>);
    if (!facts.enabled) return skip('agent_disabled');
    if (!facts.ownAi) return skip('not_own_ai');

    const owner = agent.createdBy ? await this.activeMembership(input.workspaceId, agent.createdBy) : null;
    if (!owner) return skip('owner_inactive');

    const requester = input.requestedBy ? await this.activeMembership(input.workspaceId, input.requestedBy) : null;
    if (input.requestedBy && !requester) return skip('requester_not_member');

    const asRecord = (r: { id: string; databaseId: string; spaceId: string }) => r;
    // The author must be able to see the AGENT. A guest holding a grant on the record but none on the Agents database cannot.
    if (requester && (await this.access.effectiveForRecord(requester, asRecord({ id: agent.id, databaseId: info.id, spaceId: info.spaceId }))) === null) {
      return skip('agent_not_visible');
    }

    let databaseId: string | null = null;
    if (input.recordId) {
      const [rec] = await this.db
        .select({ id: records.id, databaseId: records.databaseId, spaceId: databases.spaceId, personal: spaces.personal })
        .from(records)
        .innerJoin(databases, eq(databases.id, records.databaseId))
        .innerJoin(spaces, eq(spaces.id, databases.spaceId))
        .where(and(eq(records.id, input.recordId), eq(databases.workspaceId, input.workspaceId), isNull(records.deletedAt), isNull(databases.deletedAt)))
        .limit(1);
      if (!rec) return skip('record_not_found');
      if (rec.personal) return skip('personal_content');
      if (requester && (await this.access.effectiveForRecord(requester, rec)) === null) return skip('record_not_visible');
      if ((await this.access.effectiveForRecord(owner, rec)) === null) return skip('owner_cannot_read');
      databaseId = rec.databaseId;
    }

    const recordId = input.recordId ?? null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (input.sourceKey) {
        const dup = await this.db.query.agentWakes.findFirst({ where: eq(agentWakes.sourceKey, input.sourceKey) });
        if (dup) return { outcome: 'duplicate', wake: dup };
      }
      const first: WakeReasonEntry[] = [{ reason: input.reason, count: 1, last_at: now.toISOString(), ...(input.detail ? { detail: input.detail } : {}) }];
      const inserted = await this.db
        .insert(agentWakes)
        .values({
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          recordId,
          databaseId,
          reason: input.reason,
          requestedBy: input.requestedBy,
          sourceKey: input.sourceKey ?? null,
          depth,
          reasons: first,
          context: input.context ?? null,
          expiresAt: new Date(now.getTime() + WAKE_QUEUE_TTL_MS),
        })
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) {
        const wake = inserted[0];
        if (input.materialize && this.hooks) {
          try {
            const runId = await this.hooks.createRun(wake);
            await this.attachRun(wake.id, runId);
            wake.runId = runId;
          } catch (error) {
            // A wake with no Run is a queue entry nothing can show: take it back rather than leave it.
            await this.db.update(agentWakes).set({ status: 'canceled', finishedAt: new Date() }).where(eq(agentWakes.id, wake.id));
            throw error;
          }
        }
        return { outcome: 'created', wake };
      }
      const merged = await this.mergeIntoOpen(input, recordId, depth, now);
      if (merged) return { outcome: 'coalesced', wake: merged };
      // The open wake finished between the conflict and the merge: the next insert succeeds.
    }
    return skip('loop_guard');
  }

  /** Folds a repeat into the open wake for the same agent and record, under a row lock so two repeats never lose each other's count. */
  private async mergeIntoOpen(input: EnqueueInput, recordId: string | null, depth: number, now: Date): Promise<WakeRow | null> {
    return this.db.transaction(async (tx) => {
      const [open] = await tx
        .select()
        .from(agentWakes)
        .where(
          and(
            eq(agentWakes.agentId, input.agentId),
            recordId ? eq(agentWakes.recordId, recordId) : isNull(agentWakes.recordId),
            inArray(agentWakes.status, ['queued', 'claimed']),
          ),
        )
        .for('update');
      if (!open) return null;
      const reasons = [...((open.reasons as WakeReasonEntry[]) ?? [])];
      const mine = reasons.find((r) => r.reason === input.reason);
      if (mine) {
        mine.count += 1;
        mine.last_at = now.toISOString();
        if (input.detail) mine.detail = input.detail;
      } else {
        reasons.push({ reason: input.reason, count: 1, last_at: now.toISOString(), ...(input.detail ? { detail: input.detail } : {}) });
      }
      const claimed = open.status === 'claimed';
      const [updated] = await tx
        .update(agentWakes)
        .set({
          reasons,
          coalescedCount: sql`${agentWakes.coalescedCount} + 1`,
          context: input.context ? { ...((open.context as Record<string, unknown> | null) ?? {}), ...input.context } : open.context,
          // A repeat that lands while the wake is being worked on is never lost and never runs concurrently: one fresh wake follows.
          ...(claimed ? { rewake: true, rewakeRequestedBy: input.requestedBy, rewakeDepth: depth, rewakeReason: input.reason } : {}),
          updatedAt: now,
        })
        .where(eq(agentWakes.id, open.id))
        .returning();
      return updated ?? null;
    });
  }

  /** After a Runner's removal committed: the Runs of the wakes it held read Queued again, and their credentials (#1132) are revoked. */
  async afterReturned(rows: WakeRow[]): Promise<void> {
    for (const wake of rows) {
      await this.revokeRunCredential(wake);
      await this.hooks?.setRunStatus(wake, 'Queued', 'The Runner was removed; this was returned to the queue.').catch(() => undefined);
    }
  }

  async attachRun(wakeId: string, runId: string): Promise<void> {
    await this.db.update(agentWakes).set({ runId, updatedAt: new Date() }).where(eq(agentWakes.id, wakeId));
  }

  /** `dispatchRun` could not finish the Run it started for a wake: the wake must not stay queued for a Run that failed. */
  async failUnstarted(wakeId: string): Promise<void> {
    await this.db
      .update(agentWakes)
      .set({ status: 'failed', finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentWakes.id, wakeId), eq(agentWakes.status, 'queued')));
  }

  async get(wakeId: string): Promise<WakeRow | null> {
    return (await this.db.query.agentWakes.findFirst({ where: eq(agentWakes.id, wakeId) })) ?? null;
  }

  /** An admin cancelled a Queued/Running Run (the kill-switch): its open wake goes with it, so a Runner can never claim a cancelled Run. */
  async cancelForRun(workspaceId: string, runId: string): Promise<number> {
    const rows = await this.db
      .update(agentWakes)
      .set({ status: 'canceled', finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentWakes.workspaceId, workspaceId), eq(agentWakes.runId, runId), inArray(agentWakes.status, ['queued', 'claimed'])))
      .returning();
    for (const wake of rows) await this.revokeRunCredential(wake);
    return rows.length;
  }

  /**
   * ticket #1498: a PERSON stops a run. The same effect as the kill-switch above, but it says which of the two things happened and it is
   * the compare-and-set a race with the Runner's own completion needs: the wake row is locked (`FOR UPDATE`), so a `complete` that
   * arrives at the same moment either commits first (this finds no open wake and reports "nothing to stop") or waits and then finds
   * the wake cancelled (the Runner is told `lease_lost`, the same answer a stopped run always gives). Exactly one of the two wins.
   * `queued` = no Runner had started it (the run is CANCELLED, nothing ran); `claimed` = a Runner is mid-run (it learns on its next
   * heartbeat, within about 30 seconds). null = no open wake: the run is not Queued/Running on a wake any more.
   */
  async stopForRun(workspaceId: string, runId: string): Promise<{ was: 'queued' | 'claimed'; wakeId: string } | null> {
    const stopped = await this.db.transaction(async (tx) => {
      const [open] = await tx
        .select()
        .from(agentWakes)
        .where(and(eq(agentWakes.workspaceId, workspaceId), eq(agentWakes.runId, runId), inArray(agentWakes.status, ['queued', 'claimed'])))
        .limit(1)
        .for('update');
      if (!open) return null;
      await tx.update(agentWakes).set({ status: 'canceled', finishedAt: new Date(), updatedAt: new Date() }).where(eq(agentWakes.id, open.id));
      return open;
    });
    if (!stopped) return null;
    await this.revokeRunCredential(stopped);
    return { was: stopped.status === 'claimed' ? 'claimed' : 'queued', wakeId: stopped.id };
  }

  /** The agent record's creator (its manager), by agent id: the person `mayStopRun` lets stop it regardless of the record. */
  async agentManagers(agentIds: string[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(agentIds)];
    if (ids.length === 0) return new Map();
    const rows = await this.db.select({ id: records.id, createdBy: records.createdBy }).from(records).where(inArray(records.id, ids));
    return new Map(rows.map((r) => [r.id, r.createdBy ?? null]));
  }

  /**
   * ticket #1498: can this person stop each of these runs? `agentId` + `recordId` are the wake's. ONE rule (`mayStopRun`), asked in
   * bulk, so the wake list's `can_stop` and the stop endpoint cannot disagree.
   */
  async canStop(membership: Membership, items: Array<{ agentId: string; recordId: string | null }>): Promise<Map<string, boolean>> {
    const key = (i: { agentId: string; recordId: string | null }) => `${i.agentId}|${i.recordId ?? ''}`;
    const out = new Map<string, boolean>();
    if (items.length === 0) return out;
    if (membership.role === 'guest') {
      for (const i of items) out.set(key(i), false);
      return out;
    }
    const managers = await this.agentManagers(items.map((i) => i.agentId));
    const roles = await this.recordRoles(membership, items.map((i) => i.recordId).filter((id): id is string => Boolean(id)));
    for (const i of items) {
      out.set(
        key(i),
        mayStopRun({
          role: membership.role as 'admin' | 'member',
          userId: membership.userId,
          agentManagerId: managers.get(i.agentId) ?? null,
          recordRole: i.recordId ? (roles.get(i.recordId) ?? null) : undefined,
        }),
      );
    }
    return out;
  }

  /**
   * The caller's effective role on each of these records (null = cannot read it; a deleted record, or one in someone else's personal
   * space, is null too; a record that does not exist is simply absent from the map, `includeDeleted` keeps a trashed one in it). The one place that rule lives: `partition` (which wakes may this viewer see) and `canStop` both read it.
   */
  async recordRoles(membership: Membership, recordIds: string[], opts: { includeDeleted?: boolean } = {}): Promise<Map<string, EffectiveRole | null>> {
    const out = new Map<string, EffectiveRole | null>();
    const ids = [...new Set(recordIds)];
    if (ids.length === 0) return out;
    const recs = await this.db
      .select({ id: records.id, databaseId: records.databaseId, spaceId: databases.spaceId, personal: spaces.personal, ownerUserId: spaces.ownerUserId })
      .from(records)
      .innerJoin(databases, eq(databases.id, records.databaseId))
      .innerJoin(spaces, eq(spaces.id, databases.spaceId))
      .where(and(inArray(records.id, ids), eq(databases.workspaceId, membership.workspaceId), opts.includeDeleted ? sql`true` : isNull(records.deletedAt)));
    const roles = await this.access.effectiveForRecords(membership, recs.filter((r) => !r.personal || r.ownerUserId === membership.userId));
    for (const r of recs) out.set(r.id, roles.get(r.id) ?? null);
    return out;
  }

  /**
   * ticket #1132 (the per-run credential): minted at claim, revoked the moment the lease ends, the wake completes or is cancelled, or
   * its Runner is removed (that one in `RunnersService.revoke`'s transaction); a disabled agent's is refused by the guard live
   * (ADR-0021 §2: "the fence is the credential, not the nonce"). Awaited at every call site, so the revocation has happened before the
   * response that caused it.
   */
  protected async revokeRunCredential(wake: Pick<WakeRow, 'id' | 'runId'>): Promise<void> {
    await this.runCredentials.revokeForWake(wake.id);
  }

  // ---------------------------------------------------------------- claim (the Runner)

  /**
   * One atomic claim, held open up to `waitSeconds` (the long poll). Two concurrent claims never receive the same wake: it is ONE
   * `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING`, the shape automations/job-runner.service.ts uses, over
   * this table. A claim only ever returns wakes for agents assigned to THIS Runner; for anyone else's it answers the same empty.
   */
  async claim(first: RunnerRow, opts: { max?: number; waitSeconds?: number; wakeId?: string; now?: Date }): Promise<ClaimedWake[]> {
    const max = Math.max(1, Math.min(opts.max ?? 1, WAKE_CLAIM_MAX));
    const wait = Math.max(0, Math.min(opts.waitSeconds ?? WAKE_LONG_POLL_MAX_SECONDS, WAKE_LONG_POLL_MAX_SECONDS));
    if (first.status !== 'active') {
      throw codedException(409, 'runner_not_active', 'This Runner is not turned on yet. Press Done in StoryOS to let it run your agents.');
    }
    // ticket #1137: a Runner that may not claim (limit pause, outside working hours, reserve) is told at once and sleeps until the time
    // the answer carries (the controller adds it to the 204), instead of being held on the line for 25 s for nothing.
    let runner = first;
    const deadline = Date.now() + wait * 1000;
    for (let round = 0; ; round++) {
      // The Runner's rules can change while a poll is open (the person edits working hours or the reserve, a window closes, a tool
      // reports more usage on its heartbeat). Re-read the row EVERY round and decide again, so a wake that arrives mid-poll is never
      // claimed on the strength of a hold that was checked 20 seconds ago. A hold ends the poll: the 204 carries the fresh reason.
      if (round > 0) {
        const [fresh] = await this.db.select().from(runners).where(eq(runners.id, first.id)).limit(1);
        if (!fresh || fresh.status !== 'active') return [];
        runner = fresh;
      }
      if (holdFor(runner, opts.now ?? new Date())) return [];
      const claimed = await this.claimOnce(runner, max, opts.wakeId, opts.now ?? new Date());
      if (claimed.length > 0) return claimed;
      if (opts.wakeId) {
        // A specific wake asked for and not given: say WHY, but only for a wake of this Runner's own agents.
        const row = await this.ownWake(runner, opts.wakeId);
        if (row?.status === 'claimed') {
          throw codedException(409, 'wake_already_claimed', 'That wake is already claimed (by this Runner or another claim). Nothing to do.', { wake_id: row.id });
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return [];
      await sleep(Math.min(WAKE_LONG_POLL_TICK_MS, remaining));
    }
  }

  private async ownWake(runner: RunnerRow, wakeId: string): Promise<WakeRow | null> {
    if (!/^[0-9a-f-]{36}$/i.test(wakeId)) return null;
    const [row] = await this.db
      .select({ w: agentWakes })
      .from(agentWakes)
      .innerJoin(runnerAgents, and(eq(runnerAgents.agentId, agentWakes.agentId), eq(runnerAgents.runnerId, runner.id)))
      .where(and(eq(agentWakes.id, wakeId), eq(agentWakes.workspaceId, runner.workspaceId)))
      .limit(1);
    return row?.w ?? null;
  }

  private async claimOnce(runner: RunnerRow, maxWanted: number, wakeId: string | undefined, now: Date): Promise<ClaimedWake[]> {
    // A held Runner (limit pause, outside its working hours, reserve) and one whose chosen tool is gone claim nothing: the wakes wait.
    if (holdFor(runner, now)) return [];
    if (runner.chosenTool && !runner.tools.some((t) => t.id === runner.chosenTool && t.installed)) return [];
    const info = await this.agentsDbInfo(runner.workspaceId);
    const enabledId = info?.fieldIds.get('enabled');
    if (!info || !enabledId) return [];
    if (wakeId && !/^[0-9a-f-]{36}$/i.test(wakeId)) return [];
    // ticket #1138: an agent over its monthly budget is not given a wake (it stays queued and shows "waiting for its budget"), and a
    // claim of several wakes may not walk past a run cap in one step: it takes no more than the fewest runs any budgeted agent has left.
    // Decided FRESH on every poll round (this runs each time), so raising the budget resumes the agent on the next poll.
    const assigned = await this.db.select({ agentId: runnerAgents.agentId }).from(runnerAgents).where(eq(runnerAgents.runnerId, runner.id));
    const gate = await this.budgets.claimGate(runner.workspaceId, assigned.map((a) => a.agentId), now);
    const max = gate.runsLeft.size > 0 ? Math.max(1, Math.min(maxWanted, ...gate.runsLeft.values())) : maxWanted;
    const notBlocked = gate.blocked.size > 0 ? sql`AND w.agent_id NOT IN (${sql.join([...gate.blocked].map((id) => sql`${id}::uuid`), sql`, `)})` : sql``;
    const lease = new Date(now.getTime() + WAKE_LEASE_SECONDS * 1000);
    const only = wakeId ? sql`AND w.id = ${wakeId}::uuid` : sql``;
    // The picked ids are a MATERIALIZED CTE on purpose. As a plain `id IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)` the planner may turn
    // the subquery into a semi-join and run it again per row, and then LIMIT n does not bound the rows updated: ticket #1138's run-cap test
    // saw a claim of max 1 hand out 4 wakes (only on a fresh database, where the planner has no statistics). MATERIALIZED evaluates it once.
    const res = (await this.db.execute(sql`
      WITH picked AS MATERIALIZED (
        SELECT w.id FROM agent_wakes w
          JOIN runner_agents ra ON ra.agent_id = w.agent_id AND ra.runner_id = ${runner.id}::uuid
          JOIN records a ON a.id = w.agent_id AND a.deleted_at IS NULL AND (a.values ->> ${enabledId}) = 'true'
          JOIN memberships m ON m.workspace_id = w.workspace_id AND m.user_id = a.created_by AND m.status = 'active' AND m.role <> 'guest'
        WHERE w.workspace_id = ${runner.workspaceId}::uuid AND w.status = 'queued' AND w.not_before <= ${now.toISOString()}::timestamptz ${only} ${notBlocked}
        ORDER BY w.created_at, w.id
        LIMIT ${max}
        FOR UPDATE OF w SKIP LOCKED
      )
      UPDATE agent_wakes SET status = 'claimed', runner_id = ${runner.id}::uuid, claim_nonce = gen_random_uuid()::text,
        lease_expires_at = ${lease.toISOString()}::timestamptz, claimed_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz
      WHERE status = 'queued' AND id IN (SELECT id FROM picked) RETURNING id`)) as unknown as { rows?: Array<{ id: string }> };
    const ids = (res.rows ?? []).map((r) => r.id);
    if (ids.length === 0) return [];
    const rows = await this.db.select().from(agentWakes).where(inArray(agentWakes.id, ids)).orderBy(asc(agentWakes.createdAt));
    const out: ClaimedWake[] = [];
    for (const wake of rows) {
      // ticket #1132: the server mints this run's credential at the moment of the claim, bound to (agent, run, Runner, depth) and to
      // the lease. When none may exist (the agent or its owner went away between the eligibility check and here) the wake goes
      // back to the queue instead of being handed over without the only thing a session can act with.
      // ticket #1184: the agent's skills, by name, as its owner sees them. One it cannot deliver fails the wake BEFORE a credential is
      // minted: a run that was supposed to use a skill must not quietly run without it (the dispatch does the same for a server run).
      // ticket #1214: a wake reaches a claim with no Run only if something wrote it that way (a trigger whose Run create failed in an
      // older build, a wake from before ensure-on-dispatch). It is given its Run NOW, so the credential (bound to the run) and the
      // completion have somewhere to write; when the Run cannot be made the wake FAILS in words. Never handed over without one.
      if (!wake.runId && !(await this.ensureRunForClaim(wake, runner))) continue;
      const skills = await this.skillsForClaim(wake, runner, info);
      if (skills.missing.length > 0) {
        await this.failForMissingSkills(wake, runner, skills.missing);
        continue;
      }
      const credential = await this.runCredentials.mint({
        workspaceId: wake.workspaceId,
        agentId: wake.agentId,
        wakeId: wake.id,
        runId: wake.runId,
        runnerId: runner.id,
        depth: wake.depth,
        expiresAt: wake.leaseExpiresAt!,
      });
      if (!credential) {
        await this.db
          .update(agentWakes)
          .set({ status: 'queued', runnerId: null, claimNonce: null, leaseExpiresAt: null, claimedAt: null, updatedAt: new Date() })
          .where(and(eq(agentWakes.id, wake.id), eq(agentWakes.status, 'claimed'), eq(agentWakes.runnerId, runner.id)));
        continue;
      }
      await this.hooks?.setRunStatus(wake, 'Running', undefined, { runner: runner.name, tool: runner.chosenTool ?? undefined, startedAt: now }).catch((e) => this.logger.warn(`could not mark Run running for wake ${wake.id}: ${String(e)}`));
      out.push(await this.present(wake, info, skills.loaded, { token: credential.token, scope: credential.scope, expires_at: credential.expires_at }));
    }
    // ticket #1138: a run just STARTED, which may be the one that crosses 80% or 100% of a run cap.
    for (const agentId of new Set(out.map((w) => w.agent.id))) await this.budgets.afterUsageChange(runner.workspaceId, agentId, now);
    return out;
  }

  /**
   * ticket #1214 — a claimed wake with no Run record gets one now (the same Run a mention's wake gets at enqueue). When that fails
   * the wake is `failed`, its owner is told once and the log says why: a Runner must never do the work and finish `done` with
   * `run_id` null and nothing on the agent page. Returns whether the wake now has a Run (and may be handed over).
   */
  private async ensureRunForClaim(wake: WakeRow, runner: RunnerRow): Promise<boolean> {
    let why = 'no Run record can be written in this workspace right now';
    try {
      if (this.hooks) {
        const runId = await this.hooks.createRun(wake);
        await this.attachRun(wake.id, runId);
        wake.runId = runId;
        this.logger.warn(`wake ${wake.id} was claimed with no Run record; Run ${runId} was created for it`);
        return true;
      }
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
    const now = new Date();
    const [row] = await this.db
      .update(agentWakes)
      .set({ status: 'failed', finishedAt: now, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(agentWakes.id, wake.id), eq(agentWakes.runnerId, runner.id), eq(agentWakes.status, 'claimed')))
      .returning();
    this.logger.error(`wake ${wake.id} (agent ${wake.agentId}) failed at claim: it has no Run record and one could not be created: ${why}`);
    if (row) {
      await this.notifyFailed(row, 'run_record');
      await this.afterTerminal(row);
    }
    return false;
  }

  /**
   * ticket #1184 — the instructions of the skills the agent's `Skills` field names (one name per line), resolved NOW, by name, as the
   * agent's owner (never as the run credential and never as the Runner), then capped. `missing` names every skill that is gone or that
   * the owner may not read, or a `personal` one that may not leave its author's own agent and machine (`resolveForRunner`).
   */
  private async skillsForClaim(
    wake: WakeRow,
    runner: RunnerRow,
    info: NonNullable<Awaited<ReturnType<AgentWakesService['agentsDbInfo']>>>,
  ): Promise<{ loaded: ClaimedSkill[]; missing: string[] }> {
    const agent = await this.db.query.records.findFirst({ where: eq(records.id, wake.agentId), columns: { values: true, createdBy: true } });
    const raw = ((agent?.values ?? {}) as Record<string, unknown>)[info.fieldIds.get('skills') ?? ''];
    const refs = parseSkillRefs(raw);
    if (refs.length === 0) return { loaded: [], missing: [] };
    const ownerId = agent?.createdBy ?? null;
    const membership = ownerId ? await this.activeMembership(wake.workspaceId, ownerId) : undefined;
    if (!ownerId || !membership) return { loaded: [], missing: refs.map(skillRefDisplay) };
    const { loaded, missing } = await this.skillsService.resolveForRunner(membership, ownerId, runner.userId, refs);
    let budget = SKILL_TOTAL_CAP;
    const out = loaded.map((k): ClaimedSkill => {
      const allowed = Math.max(0, Math.min(SKILL_TEXT_CAP, budget));
      const kept = k.instructions.length > allowed ? k.instructions.slice(0, allowed) : k.instructions;
      budget -= kept.length;
      return { name: k.name, when_to_use: k.when_to_use, instructions: kept, truncated: kept.length < k.instructions.length ? { chars: k.instructions.length, kept: kept.length } : null };
    });
    return { loaded: out, missing };
  }

  /** The wake claimed a moment ago cannot be served: its Run says which skill and why, its owner is told, and nothing is handed over. */
  private async failForMissingSkills(wake: WakeRow, runner: RunnerRow, missing: string[]): Promise<void> {
    const now = new Date();
    const [row] = await this.db
      .update(agentWakes)
      .set({ status: 'failed', finishedAt: now, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(agentWakes.id, wake.id), eq(agentWakes.runnerId, runner.id), eq(agentWakes.status, 'claimed')))
      .returning();
    if (!row) return;
    const named = missing.map((n) => `Skill "${n}"`).join(', ');
    await this.hooks
      ?.setRunStatus(row, 'Failed', `- **skills.missing** — ${named} ${missing.length === 1 ? 'is' : 'are'} attached to this agent but cannot be sent to a Runner (removed, renamed, not readable by the agent's owner, or a personal skill that only its author's own agent on its author's own Runner may receive). The run did not start.`)
      .catch((e) => this.logger.warn(`Run update failed for wake ${wake.id}: ${String(e)}`));
    await this.notifyFailed(row, 'skills');
    await this.afterTerminal(row);
  }

  private async present(
    wake: WakeRow,
    info: NonNullable<Awaited<ReturnType<AgentWakesService['agentsDbInfo']>>>,
    skills: ClaimedSkill[],
    credential: ClaimedWake['credential'],
  ): Promise<ClaimedWake> {
    const agent = await this.db.query.records.findFirst({ where: eq(records.id, wake.agentId), columns: { title: true, values: true } });
    const values = (agent?.values ?? {}) as Record<string, unknown>;
    const text = (apiName: string) => {
      const id = info.fieldIds.get(apiName);
      return id ? values[id] : undefined;
    };
    // ticket #1517: the signed contract (null = none: the live settings as ever). A Runner is handed the SIGNED role, and the databases it is
    // told it works in are narrowed by the signed list, the same rule a server run follows (agents.service.ts dispatchRun).
    const signed = await loadSignedSnapshot(this.db, wake.workspaceId, wake.agentId);
    const liveTargets = typeof text('target_databases') === 'string' ? (text('target_databases') as string) : null;
    const targetDatabases = signed
      ? targetEntriesText(effectiveTargets({ databases: parseTargetList(liveTargets), spaces: parseTargetList(text('target_spaces')) }, signed.access).databases) || null
      : liveTargets;
    const rec = wake.recordId ? await this.db.query.records.findFirst({ where: eq(records.id, wake.recordId), columns: { id: true, databaseId: true, number: true } }) : null;
    return {
      id: wake.id,
      nonce: wake.claimNonce!,
      lease_expires_at: wake.leaseExpiresAt!,
      lease_seconds: WAKE_LEASE_SECONDS,
      heartbeat_seconds: 30,
      reason: wake.reason,
      reasons: wake.reasons as WakeReasonEntry[],
      depth: wake.depth,
      run_id: wake.runId,
      agent: {
        id: wake.agentId,
        name: agent?.title ?? '',
        goal: plainText(signed ? signed.role.goal : text('goal')),
        instructions: plainText(signed ? signed.role.instructions : text('instructions')),
        // ticket #1110: the names only. The ids a line may carry are the server's own link, not something a Runner's tool needs to read.
        skills: typeof text('skills') === 'string' ? skillLabelsText(text('skills')) : null,
        skill_instructions: skills,
        // ticket #1515: the personality block, built by agent-runtime.ts (`personalityBlock`) - the very text a server-run model gets, so a
        // Runner run and a server run are handed one and the same block. null = the agent has none (the Runner then adds no section).
        personality_block: (await this.personalities.blockFor(wake.workspaceId, wake.agentId))?.text ?? null,
        // ticket #1526: the record content rule (agent-runtime.ts RECORD_CONTENT_RULE): the very text a server-run model gets.
        content_rule: RECORD_CONTENT_RULE,
        target_databases: targetDatabases,
        // ticket #1195: where the agent works, resolved at THIS claim (a space target includes databases added since the hire). When
        // `enforced`, the credential minted above is bound to exactly this set; the list is what the manager can open.
        scope: await this.claimScope(wake.workspaceId, wake.agentId),
        // ticket #1180: the manager's settings. MODEL: the agent's own, else the workspace default, else null (= send nothing: the
        // customer's own tool default); a stored value that no longer passes the write-time rule is skipped, never sent.
        model: this.agentModel(text('model')) ?? this.agentModel(await this.workspaceDefaultModel(wake.workspaceId)),
        // TOOLS: [] = the 8 essentials (the default); names = extras added to them; ['all'] = every tool the credential's role allows.
        tools: this.agentTools(text('tools')),
      },
      record: rec ? { id: rec.id, database_id: rec.databaseId, number: rec.number } : null,
      context: wake.context,
      credential,
    };
  }

  // ---------------------------------------------------------------- lease heartbeat and completion (the Runner)

  /**
   * Renews a lease and doubles as the Runner's liveness signal. A stale nonce, a wake that is no longer claimed (the lease lapsed,
   * an admin cancelled the Run, the Runner was removed) or one that is not this Runner's is `409 lease_lost`: the Runner must kill
   * the session and discard its result. The 30-minute ceiling is measured from the claim, so a session that heartbeats forever ends.
   */
  async heartbeat(runner: RunnerRow, wakeId: string, nonce: string, now = new Date()) {
    await this.markSeen(runner.id, now);
    const wake = await this.ownClaim(runner, wakeId, nonce);
    if (!wake) throw this.leaseLost(wakeId);
    if (wake.claimedAt && now.getTime() - wake.claimedAt.getTime() >= WAKE_RUN_CEILING_MS) {
      throw codedException(409, 'run_ceiling', 'This run reached the 30-minute ceiling and its lease will not be renewed. Stop the session.', { wake_id: wake.id });
    }
    const lease = new Date(now.getTime() + WAKE_LEASE_SECONDS * 1000);
    const [row] = await this.db
      .update(agentWakes)
      .set({ leaseExpiresAt: lease, updatedAt: now })
      .where(and(eq(agentWakes.id, wake.id), eq(agentWakes.runnerId, runner.id), eq(agentWakes.claimNonce, nonce), eq(agentWakes.status, 'claimed')))
      .returning();
    if (!row) throw this.leaseLost(wakeId);
    await this.runCredentials.extendForWake(row.id, lease); // the credential's expiry slides with the lease (ADR-0021 §4)
    return { wake_id: row.id, lease_expires_at: lease, lease_seconds: WAKE_LEASE_SECONDS };
  }

  /**
   * ticket #1497: the wake this Runner holds under this nonce, or `409 lease_lost` (the same answer, for the same reasons, as a
   * heartbeat). Reporting steps for a wake you do not hold must look exactly like reporting for one that does not exist.
   */
  async assertOwnClaim(runner: RunnerRow, wakeId: string, nonce: string): Promise<WakeRow> {
    const wake = await this.ownClaim(runner, wakeId, nonce);
    if (!wake) throw this.leaseLost(wakeId);
    return wake;
  }

  private leaseLost(wakeId: string) {
    return codedException(409, 'lease_lost', 'This Runner no longer holds that wake (the lease lapsed, the run was cancelled or the wake was taken back). Stop the session and discard its result.', {
      wake_id: wakeId,
    });
  }

  private async ownClaim(runner: RunnerRow, wakeId: string, nonce: string): Promise<WakeRow | null> {
    if (!/^[0-9a-f-]{36}$/i.test(wakeId)) return null;
    const row = await this.db.query.agentWakes.findFirst({ where: and(eq(agentWakes.id, wakeId), eq(agentWakes.runnerId, runner.id), eq(agentWakes.claimNonce, nonce), eq(agentWakes.status, 'claimed')) });
    return row ?? null;
  }

  /** A claim or heartbeat is hearing from the Runner: the liveness write, throttled the way `RunnersService.heartbeat` is. */
  private async markSeen(runnerId: string, now: Date): Promise<void> {
    await this.db
      .update(runners)
      .set({ lastSeenAt: now, offlineNotifiedAt: null })
      .where(and(eq(runners.id, runnerId), eq(runners.status, 'active'), sql`(${runners.lastSeenAt} IS NULL OR ${runners.lastSeenAt} < ${new Date(now.getTime() - 30_000).toISOString()}::timestamptz OR ${runners.offlineNotifiedAt} IS NOT NULL)`));
  }

  /** The hold from the Runner's CURRENT row (not the one a long poll started with): what the 204 reports. */
  async currentHold(runnerId: string, now = new Date()): Promise<Hold | null> {
    const [row] = await this.db.select().from(runners).where(eq(runners.id, runnerId)).limit(1);
    return row ? holdFor(row, now) : null;
  }

  /** Why this Runner may not claim at `now` (and until when), or null. The controller puts it on the 204 so the Runner sleeps until then. */
  claimHold(runner: RunnerRow, now = new Date()): Hold | null {
    return holdFor(runner, now);
  }

  /** Liveness for a claim poll (called by the controller for every claim, including one that returns nothing). */
  async touch(runner: RunnerRow, now = new Date()): Promise<void> {
    await this.markSeen(runner.id, now);
  }

  /**
   * Completion. Idempotent on (id, nonce): a retry after a dropped response gets the same answer, whatever the first one did (a wake
   * requeued BY a completion keeps the last holder's Runner and nonce for exactly this; the next claim overwrites both). It writes the
   * run record (ticket #1133), revokes the credential, ends the wake and, if a repeat arrived mid-run, enqueues the one fresh wake.
   *
   * Three ways a completion does not simply end the wake:
   *  - `limit_reached`: back to the queue, not claimable before the time the tool gave (or the named fallback), the Runner paused.
   *  - the must-comment backstop (ADR-0021 §6): an `ok` run on a wake WITH a record whose Run never commented on that record is woken
   *    ONCE more (reason `must_comment`, same wake, same Run); the second time it fails visibly and its owner is told once.
   *  - otherwise: done / failed / canceled by the exit.
   */
  async complete(runner: RunnerRow, wakeId: string, input: WakeCompleteInput, now = new Date()) {
    if (!/^[0-9a-f-]{36}$/i.test(wakeId)) throw this.leaseLost(wakeId);
    const existing = await this.db.query.agentWakes.findFirst({ where: and(eq(agentWakes.id, wakeId), eq(agentWakes.runnerId, runner.id), eq(agentWakes.claimNonce, input.nonce)) });
    if (existing && existing.status !== 'claimed') return this.repeatedAnswer(existing);
    if (!existing) throw this.leaseLost(wakeId);

    const limit = input.exit === 'limit_reached';
    const resolved = limit ? resolveLimitUntil(input.limit_reached_until, now) : null;
    const until = resolved?.until ?? null;
    const hadMustComment = (existing.reasons as WakeReasonEntry[]).some((r) => r.reason === 'must_comment');
    const silent = input.exit === 'ok' && Boolean(existing.recordId) && !(await this.runCommented(existing));
    const mustComment: 'rewoken' | 'failed' | null = silent ? (hadMustComment ? 'failed' : 'rewoken') : null;
    const terminal: WakeStatus = mustComment === 'failed' ? 'failed' : input.exit === 'ok' ? 'done' : input.exit === 'aborted' ? 'canceled' : 'failed';
    // ticket #1520: the tool's login on the Runner's computer needs renewing. That is not this wake's fault and it is not an attempt: the
    // wake goes back to the queue untouched (attempts are only counted when a lease lapses, never here) and the Runner stops claiming
    // until it says the login works (`runners.tools[].login`, see `holdsFor`). Only an `error` exit can carry it.
    const loginExpired = input.exit === 'error' && input.reason === 'login_expired';
    const requeue = limit || mustComment === 'rewoken' || loginExpired;

    const tool = runner.chosenTool ?? null;
    const toolVersion = input.tool_version ?? runner.tools.find((t) => t.id === tool)?.version ?? null;
    const usage = input.usage ? { tokensIn: input.usage.tokens_in, tokensOut: input.usage.tokens_out } : null;
    const line = attemptLine({ exit: input.exit, runner: runner.name, tool, toolVersion, usage, summary: capSummary(input.summary), error: input.error });
    const note = limit
      ? `${line} It resumes at ${until!.toISOString()}.${describeLimitSource(resolved!.source)}`
      : loginExpired
        ? `${line} The login on that computer needs renewing, so this run is back in the queue and starts again once the Runner is signed in.`
      : mustComment === 'rewoken'
        ? `${line} It ended without commenting on its record, so it is woken once more (must_comment) to say what it did.`
        : mustComment === 'failed'
          ? `${line} It ended without commenting on its record for the second time, so it is marked failed and its owner has been told.`
          : line;
    const result: RunResult = {
      runner: runner.name,
      ...(tool ? { tool } : {}),
      toolVersion,
      exit: input.exit,
      usage,
      // ticket #1486: absent from an older Runner, which leaves the Run's cost and model EMPTY (never 0, never a guess).
      ...(input.estimated_cost_usd != null ? { estimatedCostUsd: input.estimated_cost_usd } : {}),
      ...(input.model ? { model: input.model } : {}),
      // ticket #1520: only a run that SUCCEEDED has a session worth continuing (ticket #1509); a failed run's id is dropped here even if
      // a Runner sends it, so nothing downstream can pick it up as "the session to resume".
      sessionId: input.exit === 'ok' ? input.session_id : undefined,
      summary: input.summary,
      ...(until ? { limitResumesAt: until } : {}),
      attemptEnded: true,
    };

    const flipped = await this.db.transaction(async (tx) => {
      // A wake sent back to the queue by a completion keeps `runner_id` and `claim_nonce`: the Runner's retry of THIS completion must
      // find it. The next claim overwrites both; the reaper and a Runner's removal (not completions) still clear them.
      const back = { status: 'queued', leaseExpiresAt: null, claimedAt: null, updatedAt: now };
      const patch = limit
        ? { ...back, notBefore: until! }
        : loginExpired
          ? back
          : mustComment === 'rewoken'
          ? {
              ...back,
              notBefore: now,
              reasons: sql`${agentWakes.reasons} || ${JSON.stringify([{ reason: 'must_comment', count: 1, last_at: now.toISOString() } satisfies WakeReasonEntry])}::jsonb`,
            }
          : { status: terminal, finishedAt: now, leaseExpiresAt: null, updatedAt: now };
      const [row] = await tx
        .update(agentWakes)
        .set(patch)
        .where(and(eq(agentWakes.id, wakeId), eq(agentWakes.runnerId, runner.id), eq(agentWakes.claimNonce, input.nonce), eq(agentWakes.status, 'claimed')))
        .returning();
      if (row && limit) {
        // The ONE source of "waiting for limit" (ADR-0021 §11): the Runner is paused until then, so no claim is handed out meanwhile.
        // Only ever LATER: a shorter limit reported by another run must not shorten a longer pause the Runner already has.
        await tx
          .update(runners)
          .set({ pausedUntil: sql`GREATEST(COALESCE(${runners.pausedUntil}, ${until!.toISOString()}::timestamptz), ${until!.toISOString()}::timestamptz)`, pauseReason: 'limit_reached' })
          .where(eq(runners.id, runner.id));
      }
      return row ?? null;
    });
    if (!flipped) {
      const again = await this.db.query.agentWakes.findFirst({ where: and(eq(agentWakes.id, wakeId), eq(agentWakes.runnerId, runner.id), eq(agentWakes.claimNonce, input.nonce)) });
      if (again && again.status !== 'claimed') return this.repeatedAnswer(again);
      throw this.leaseLost(wakeId);
    }

    await this.revokeRunCredential(flipped);
    const runStatus = requeue ? 'Queued' : terminal === 'done' ? 'Succeeded' : terminal === 'canceled' ? 'Canceled' : 'Failed';
    await this.hooks?.setRunStatus(flipped, runStatus, note, result).catch((e) => this.logger.warn(`Run update failed for wake ${wakeId}: ${String(e)}`));
    // ticket #1138: the attempt's tokens are on the Run now, so this is where a token budget crosses 80% or 100%.
    await this.budgets.afterUsageChange(flipped.workspaceId, flipped.agentId, now);
    if (requeue) {
      return { wake_id: flipped.id, status: 'queued' as WakeStatus, requeued: true, repeated: false, ...(limit ? { not_before: until } : loginExpired ? { reason: 'login_expired' as const } : { must_comment: 'rewoken' as const }) };
    }
    if (mustComment === 'failed') await this.notifyFailed(flipped, 'must_comment');
    await this.afterTerminal(flipped);
    return { wake_id: flipped.id, status: terminal, requeued: false, repeated: false, ...(mustComment ? { must_comment: mustComment } : {}) };
  }

  /** The answer to a completion that was already applied: the wake's state now, flagged as a repeat. Never writes anything. */
  private repeatedAnswer(wake: WakeRow) {
    const queued = wake.status === 'queued';
    return { wake_id: wake.id, status: wake.status as WakeStatus, requeued: queued, repeated: true, ...(queued ? { not_before: wake.notBefore } : {}) };
  }

  /**
   * Did this Run comment on the record it was woken for? The comment carries the Run's id since #1132 (stamped from the run
   * credential, never from anything the Runner sends), so a person's comment, the agent's comment on another record, a deleted
   * comment and an EARLIER run's comment do not count. A wake with no Run record falls back to "the agent, on that record, since the
   * claim". Counts across the whole Run: a comment written before a limit stop still counts. A wake with no record has nothing to
   * comment on and is exempt.
   */
  private async runCommented(wake: WakeRow): Promise<boolean> {
    if (!wake.recordId) return true;
    const mine = wake.runId ? eq(comments.runId, wake.runId) : and(eq(comments.agentId, wake.agentId), gte(comments.createdAt, wake.claimedAt ?? wake.createdAt));
    const [row] = await this.db
      .select({ id: comments.id })
      .from(comments)
      .where(and(eq(comments.recordId, wake.recordId), isNull(comments.deletedAt), mine))
      .limit(1);
    return Boolean(row);
  }

  /** A repeat arrived while the wake ran: enqueue the ONE fresh wake that carries it (the full access check runs again). */
  private async afterTerminal(wake: WakeRow): Promise<void> {
    if (!wake.rewake) return;
    try {
      await this.enqueue({
        workspaceId: wake.workspaceId,
        agentId: wake.agentId,
        reason: (wake.rewakeReason as WakeReason | null) ?? 'retry',
        recordId: wake.recordId,
        requestedBy: wake.rewakeRequestedBy,
        depth: wake.rewakeDepth ?? wake.depth,
        materialize: true,
      });
    } catch (error) {
      this.logger.warn(`rewake after wake ${wake.id} failed: ${String(error)}`);
    }
  }

  // ---------------------------------------------------------------- the sweeper's work

  /**
   * Returns every expired lease to the queue (attempts + 1) and fails a wake that has lost its lease WAKE_MAX_ATTEMPTS times: its
   * Run says the Runner stopped answering and the agent's owner is told once. The UPDATE is the de-duplication: whoever's statement
   * returns the row does the follow-up, so two sweeps or two replicas cannot both.
   */
  async reapExpiredLeases(now = new Date()): Promise<{ returned: number; failed: number }> {
    const rows = await this.db
      .update(agentWakes)
      .set({
        attempts: sql`${agentWakes.attempts} + 1`,
        status: sql`CASE WHEN ${agentWakes.attempts} + 1 >= ${WAKE_MAX_ATTEMPTS} THEN 'failed' ELSE 'queued' END`,
        finishedAt: sql`CASE WHEN ${agentWakes.attempts} + 1 >= ${WAKE_MAX_ATTEMPTS} THEN ${now.toISOString()}::timestamptz ELSE NULL END`,
        runnerId: null,
        claimNonce: null,
        leaseExpiresAt: null,
        claimedAt: null,
        updatedAt: now,
      })
      .where(and(eq(agentWakes.status, 'claimed'), lt(agentWakes.leaseExpiresAt, now)))
      .returning();
    let failed = 0;
    for (const wake of rows) {
      // The credential dies with the lease (ADR-0021 §2): a stale Runner's next tool call must be a 401.
      await this.revokeRunCredential(wake);
      if (wake.status === 'failed') {
        failed++;
        await this.hooks
          ?.setRunStatus(wake, 'Failed', `The Runner stopped answering: ${WAKE_MAX_ATTEMPTS} attempts lost their lease.`)
          .catch((e) => this.logger.warn(`Run update failed for wake ${wake.id}: ${String(e)}`));
        await this.notifyFailed(wake, 'lease');
        await this.afterTerminal(wake);
      } else {
        await this.hooks?.setRunStatus(wake, 'Queued', 'The Runner stopped answering; this was returned to the queue.').catch(() => undefined);
      }
    }
    return { returned: rows.length - failed, failed };
  }

  /** The agent's owner (its manager) is told once why a job failed. `lease`: the Runner stopped answering. `must_comment`: it twice ended without a comment. */
  private async notifyFailed(wake: WakeRow, why: 'lease' | 'must_comment' | 'skills' | 'run_record'): Promise<void> {
    try {
      const owner = (await this.db.query.records.findFirst({ where: eq(records.id, wake.agentId), columns: { createdBy: true, title: true } })) ?? null;
      if (!owner?.createdBy) return;
      await this.notifications.notify({
        workspaceId: wake.workspaceId,
        databaseId: wake.databaseId ?? undefined,
        recordId: wake.recordId ?? undefined,
        actorId: owner.createdBy,
        type: 'agent_wake_failed',
        recipients: [owner.createdBy],
        allowSelf: true,
        snippet:
          why === 'lease'
            ? `${owner.title} could not finish a job: its Runner stopped answering ${WAKE_MAX_ATTEMPTS} times.`
            : why === 'skills'
              ? `${owner.title} could not start a job: a skill attached to it cannot be sent to its Runner. The Run names it.`
              : why === 'run_record'
                ? `${owner.title} could not start a job: StoryOS could not create its Run record, so nothing was handed to the Runner.`
                : `${owner.title} could not finish a job: it ended twice without commenting on its record, so nobody can see what it did.`,
      });
    } catch (error) {
      this.logger.warn(`failure notification for wake ${wake.id} failed: ${String(error)}`);
    }
  }

  /** A wake nobody could serve for 7 days is cancelled with a reason on its Run, so a forgotten agent does not hoard a queue. */
  async expireQueued(now = new Date()): Promise<number> {
    const rows = await this.db
      .update(agentWakes)
      .set({ status: 'canceled', finishedAt: now, updatedAt: now })
      .where(and(eq(agentWakes.status, 'queued'), lt(agentWakes.expiresAt, now)))
      .returning();
    for (const wake of rows) {
      await this.hooks?.setRunStatus(wake, 'Canceled', 'Nothing picked this up within 7 days (no Runner was available for this agent), so it was cancelled.').catch(() => undefined);
    }
    return rows.length;
  }

  async pruneHistory(now = new Date()): Promise<void> {
    await this.db.delete(agentWakes).where(and(inArray(agentWakes.status, ['done', 'failed', 'canceled']), lte(agentWakes.finishedAt, new Date(now.getTime() - WAKE_HISTORY_TTL_MS))));
  }

  // ---------------------------------------------------------------- the app-facing read (ADR-0021 §11 g, h)

  /**
   * Which wakes this viewer may see: the agent must be in a database they can read AND the record (if any) must be readable.
   * Anything else is omitted AND not counted, so a count never reveals what a 404 would hide (ADR-0018 (b)).
   *
   * ticket #1228: it also says whether any were left out. A viewer who cannot read a wake's record gets an empty
   * list from the queue, and "empty" reads as "nothing happened": a falsehood. `hidden` is a yes/no, never a number, so the answer
   * does not count what the viewer may not open.
   */
  private async partition(membership: Membership, rows: WakeRow[]): Promise<{ visible: WakeRow[]; hidden: boolean }> {
    if (rows.length === 0) return { visible: rows, hidden: false };
    const info = await this.agentsDbInfo(membership.workspaceId);
    if (!info) return { visible: [], hidden: true };
    if ((await this.access.effectiveForDatabase(membership, { id: info.id, spaceId: info.spaceId })) === null) return { visible: [], hidden: true };
    const recordIds = [...new Set(rows.map((r) => r.recordId).filter((id): id is string => Boolean(id)))];
    const readable = new Set<string>();
    for (const [id, role] of await this.recordRoles(membership, recordIds)) if (role) readable.add(id);
    const visible = rows.filter((r) => !r.recordId || readable.has(r.recordId));
    return { visible, hidden: visible.length < rows.length };
  }

  /** Can this viewer read the Agents database at all (the door to every wake)? */
  private async agentsReadable(membership: Membership): Promise<boolean> {
    const info = await this.agentsDbInfo(membership.workspaceId);
    return Boolean(info && (await this.access.effectiveForDatabase(membership, { id: info.id, spaceId: info.spaceId })) !== null);
  }

  /**
   * Each Run's status label and, for a stopped one, who stopped it and when (ticket #1498), for a PAGE of wake rows: one query for the
   * run records, one for the fields of each Runs database (one in practice) and one for the options of its status field. No per-row query.
   */
  private async runFacts(runIds: string[]): Promise<Map<string, { status: string | null; stoppedBy: string | null; stoppedAt: string | null }>> {
    const out = new Map<string, { status: string | null; stoppedBy: string | null; stoppedAt: string | null }>();
    if (runIds.length === 0) return out;
    const rows = await this.db.select({ id: records.id, values: records.values, databaseId: records.databaseId }).from(records).where(inArray(records.id, runIds));
    const dbIds = [...new Set(rows.map((r) => r.databaseId))];
    for (const dbId of dbIds) {
      const defs = await this.db.query.fields.findMany({ where: and(eq(fields.databaseId, dbId), inArray(fields.apiName, ['status', 'stopped_by', 'stopped_at'])), columns: { id: true, apiName: true } });
      const idOf = (name: string) => defs.find((d) => d.apiName === name)?.id;
      const statusId = idOf('status');
      const labels = new Map<string, string>();
      if (statusId) for (const o of await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, statusId), columns: { id: true, label: true } })) labels.set(o.id, o.label);
      for (const r of rows.filter((x) => x.databaseId === dbId)) {
        const v = r.values as Record<string, unknown>;
        const by = idOf('stopped_by') ? v[idOf('stopped_by')!] : null;
        const at = idOf('stopped_at') ? v[idOf('stopped_at')!] : null;
        out.set(r.id, {
          status: statusId ? (labels.get((v[statusId] as string) ?? '') ?? null) : null,
          stoppedBy: typeof by === 'string' && by ? by : null,
          stoppedAt: typeof at === 'string' && at ? new Date(at).toISOString() : null,
        });
      }
    }
    return out;
  }

  /** Every enabled Your-own-AI agent's Runner, and the Runner each wake's agent is assigned to. */
  private async assignments(workspaceId: string) {
    const rows = await this.db
      .select({ agentId: runnerAgents.agentId, runner: runners })
      .from(runnerAgents)
      .innerJoin(runners, eq(runners.id, runnerAgents.runnerId))
      .where(eq(runnerAgents.workspaceId, workspaceId));
    return new Map(rows.map((r) => [r.agentId, r.runner]));
  }

  async list(membership: Membership, q: { agent?: string; record?: string; cursor?: string; limit?: number }, now = new Date()) {
    const limit = Math.max(1, Math.min(q.limit ?? 50, 200));
    let after: { t: Date; id: string } | null = null;
    if (q.cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8')) as { t: string; id: string };
        after = { t: new Date(parsed.t), id: parsed.id };
        if (Number.isNaN(after.t.getTime()) || !/^[0-9a-f-]{36}$/i.test(after.id)) after = null;
      } catch {
        after = null;
      }
    }
    const uuid = /^[0-9a-f-]{36}$/i;
    const conds = [eq(agentWakes.workspaceId, membership.workspaceId)];
    if (q.agent) conds.push(uuid.test(q.agent) ? eq(agentWakes.agentId, q.agent) : sql`false`);
    if (q.record) conds.push(uuid.test(q.record) ? eq(agentWakes.recordId, q.record) : sql`false`);
    const visible: WakeRow[] = [];
    let anyHidden = !(await this.agentsReadable(membership));
    let exhausted = false;
    for (let batch = 0; batch < 6 && visible.length < limit + 1 && !exhausted; batch++) {
      const page = await this.db
        .select()
        .from(agentWakes)
        .where(and(...conds, after ? sql`(${agentWakes.createdAt}, ${agentWakes.id}) < (${after.t.toISOString()}::timestamptz, ${after.id}::uuid)` : sql`true`))
        .orderBy(desc(agentWakes.createdAt), desc(agentWakes.id))
        .limit(limit * 2);
      if (page.length < limit * 2) exhausted = true;
      const part = await this.partition(membership, page);
      visible.push(...part.visible);
      if (part.hidden) anyHidden = true;
      const last = page[page.length - 1];
      if (last) after = { t: last.createdAt, id: last.id };
    }
    const shown = visible.slice(0, limit);
    const hasMore = visible.length > limit || !exhausted;
    const last = shown[shown.length - 1];
    const next = hasMore && last ? Buffer.from(JSON.stringify({ t: last.createdAt.toISOString(), id: last.id })).toString('base64url') : null;
    const data = await this.presentRows(membership, shown, now);
    // ticket #1215: a guest is told THAT a Runner serves the agent, never which machine or tool (the web's `canSeeRunnerDetails`).
    // ticket #1228: `visibility` says whether this list is everything the queue holds ('full') or only what THIS viewer may read
    // ('limited': a wake about a record, or an Agents database, they cannot open was left out). An empty list is only "nothing has
    // woken it" when this is 'full'. A yes/no, never a count: a number would reveal how much sits behind a door they cannot open.
    const visibility: WakeVisibility = anyHidden ? 'limited' : 'full';
    return { data: membership.role === 'guest' ? data.map((w) => ({ ...w, run_state: maskRunState(w.run_state) })) : data, next_cursor: next, visibility };
  }

  private async presentRows(membership: Membership, rows: WakeRow[], now: Date) {
    const workspaceId = membership.workspaceId;
    const facts = await this.runFacts(rows.map((r) => r.runId).filter((id): id is string => Boolean(id)));
    // ticket #1498: who stopped each run, named in ONE query for the page. Anyone who reaches this queue is a member (guests cannot, ticket
    // #1331) and every member may read the member list, so the name is shown; a person who has since left reads '(deactivated)', as in Activity.
    const stoppers = [...new Set([...facts.values()].map((f) => f.stoppedBy).filter((id): id is string => Boolean(id)))];
    const stopperName = new Map((stoppers.length ? await this.db.select({ id: userTable.id, name: userTable.name }).from(userTable).where(inArray(userTable.id, stoppers)) : []).map((u) => [u.id, u.name]));
    const assigned = await this.assignments(workspaceId);
    const agentIds = [...new Set(rows.map((r) => r.agentId))];
    const agents = agentIds.length ? await this.db.select({ id: records.id, title: records.title }).from(records).where(inArray(records.id, agentIds)) : [];
    const agentName = new Map(agents.map((a) => [a.id, a.title]));
    // ticket #1525: every agent on the page, avatars in ONE statement. The queue's own door (the Agents database readable) already stood
    // before this ran, so the avatar is shown to exactly the viewer who is shown the agent's name.
    const avatars = await loadAgentAvatars(this.db, workspaceId, agentIds);
    const recIds = [...new Set(rows.map((r) => r.recordId).filter((id): id is string => Boolean(id)))];
    const recs = recIds.length ? await this.db.select({ id: records.id, title: records.title, number: records.number }).from(records).where(inArray(records.id, recIds)) : [];
    const recById = new Map(recs.map((r) => [r.id, r]));
    const claimedRunners = new Map<string, RunnerRow>();
    const claimedIds = [...new Set(rows.filter((r) => r.runnerId).map((r) => r.runnerId!))];
    if (claimedIds.length) for (const r of await this.db.select().from(runners).where(inArray(runners.id, claimedIds))) claimedRunners.set(r.id, r);
    const busy = await this.db.select({ agentId: agentWakes.agentId, runnerId: agentWakes.runnerId }).from(agentWakes).where(and(eq(agentWakes.workspaceId, workspaceId), eq(agentWakes.status, 'claimed')));
    const busyAgents = new Set(busy.map((b) => b.agentId));
    const busyRunners = new Set(busy.map((b) => b.runnerId).filter((id): id is string => Boolean(id)));
    const queuedAgents = [...new Set(rows.filter((r) => r.status === 'queued').map((r) => r.agentId))];
    const budgets = queuedAgents.length ? await this.budgets.statuses(workspaceId, queuedAgents, now, { onlyBudgeted: true }) : new Map();
    // ticket #1498: whether THIS viewer may press Stop, from the same rule the stop endpoint enforces. Only a wake that is still open has one.
    const openRows = rows.filter((r) => r.runId && (r.status === 'queued' || r.status === 'claimed'));
    const stoppable = await this.canStop(membership, openRows.map((r) => ({ agentId: r.agentId, recordId: r.recordId })));
    return rows.map((w) => {
      const runner = (w.runnerId ? claimedRunners.get(w.runnerId) : null) ?? assigned.get(w.agentId) ?? null;
      const paused = budgets.get(w.agentId)?.status;
      const state = deriveRunState({
        budgetPause: paused?.paused_reason && paused.resumes_at ? { metric: paused.paused_reason, resumesAt: paused.resumes_at } : null,
        wakeStatus: w.status as WakeStatus,
        claimedAt: w.claimedAt,
        runStatus: w.runId ? (facts.get(w.runId)?.status ?? null) : null,
        runner,
        agentBusy: busyAgents.has(w.agentId) || (runner ? busyRunners.has(runner.id) : false),
        notBefore: w.notBefore,
        now,
      });
      const rec = w.recordId ? recById.get(w.recordId) : undefined;
      return {
        id: w.id,
        agent: { id: w.agentId, name: agentName.get(w.agentId) ?? null, avatar: avatars.get(w.agentId) ?? null },
        record: w.recordId ? { id: w.recordId, database_id: w.databaseId, title: rec?.title ?? null, number: rec?.number ?? null } : null,
        reason: w.reason,
        reasons: w.reasons as WakeReasonEntry[],
        // ticket #1324 follow-up: set when the trigger's condition refused this record (the wake never ran); null for every other wake.
        skipped: skippedOf(w),
        coalesced_count: w.coalescedCount,
        status: w.status,
        run_id: w.runId,
        run_state: state,
        // ticket #1498: who stopped this run and when, from the Run record; both null for a run nobody stopped.
        stopped_by: w.runId && facts.get(w.runId)?.stoppedBy ? { id: facts.get(w.runId)!.stoppedBy!, name: stopperName.get(facts.get(w.runId)!.stoppedBy!) ?? '(deactivated)' } : null,
        stopped_at: w.runId ? (facts.get(w.runId)?.stoppedAt ?? null) : null,
        can_stop: Boolean(w.runId && (w.status === 'queued' || w.status === 'claimed') && stoppable.get(`${w.agentId}|${w.recordId ?? ''}`)),
        created_at: w.createdAt,
        finished_at: w.finishedAt,
        expires_at: w.expiresAt,
      };
    });
  }

  /**
   * ticket #1497: ONE wake, by its own id or by the id of its Run, as THIS viewer may see it: the same door as the queue (the Agents
   * database readable AND the wake's record readable, `partition`), the same derived `run_state` the queue shows, masked for a guest
   * the same way. `null` (the caller 404s) for a wake that does not exist, is not in this workspace, or sits behind a door the viewer
   * cannot open: the answers are the same, so a 404 never says which.
   */
  async readableWake(membership: Membership, idOrRunId: string, now = new Date()) {
    if (!/^[0-9a-f-]{36}$/i.test(idOrRunId)) return null;
    const [byId] = await this.db.select().from(agentWakes).where(and(eq(agentWakes.workspaceId, membership.workspaceId), eq(agentWakes.id, idOrRunId))).limit(1);
    const wake =
      byId ??
      (await this.db.select().from(agentWakes).where(and(eq(agentWakes.workspaceId, membership.workspaceId), eq(agentWakes.runId, idOrRunId))).orderBy(desc(agentWakes.createdAt)).limit(1))[0];
    if (!wake) return null;
    const { visible } = await this.partition(membership, [wake]);
    if (visible.length === 0) return null;
    const [row] = await this.presentRows(membership, [wake], now);
    if (!row) return null;
    return { wake, row: membership.role === 'guest' ? { ...row, run_state: maskRunState(row.run_state) } : row };
  }

  /** Can this viewer read the Runs database (the source of every usage number in a budget)? A guest with only an Agents grant cannot. */
  async mayReadRuns(membership: Membership): Promise<boolean> {
    const runsDb = await this.db.query.databases.findFirst({
      where: and(eq(databases.workspaceId, membership.workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agent_runs'), isNull(databases.deletedAt)),
      columns: { id: true, spaceId: true },
    });
    return Boolean(runsDb && (await this.access.effectiveForDatabase(membership, { id: runsDb.id, spaceId: runsDb.spaceId })) !== null);
  }

  /**
   * ticket #1138: one agent's budget for the agent's page: its limits, this month's usage, and whether it is paused. `null` (the
   * caller 404s) unless the viewer can read BOTH the agent and the Runs the numbers come from, so the answer for an agent they cannot
   * see is the one a nonexistent id gets.
   */
  async budgetFor(membership: Membership, agentId: string, now = new Date()) {
    if (!/^[0-9a-f-]{36}$/i.test(agentId)) return null;
    const info = await this.agentsDbInfo(membership.workspaceId);
    if (!info || (await this.access.effectiveForDatabase(membership, { id: info.id, spaceId: info.spaceId })) === null) return null;
    if (!(await this.mayReadRuns(membership))) return null;
    const agent = await this.db.query.records.findFirst({ where: and(eq(records.id, agentId), eq(records.databaseId, info.id), isNull(records.deletedAt)), columns: { id: true, title: true } });
    if (!agent) return null;
    const b = await this.budgets.statusFor(membership.workspaceId, agentId, now);
    return b ? { agent: { id: agent.id, name: agent.title, avatar: (await loadAgentAvatars(this.db, membership.workspaceId, [agent.id])).get(agent.id) ?? null }, limits: b.limits, ...b.status } : null;
  }

  /** The waiting counts the web and MCP show ("N waiting", the sidebar number). Hidden wakes are not counted. */
  async summary(membership: Membership) {
    const info = await this.agentsDbInfo(membership.workspaceId);
    const empty = { agents: [] as Array<{ agent_id: string; name: string; avatar: AgentAvatar | null; runner: { id: string | null; name: string } | null; can_run: boolean; waiting: number; waiting_visibility: WakeVisibility; budget: BudgetStatus | null }>, waiting_total: 0, agents_that_cannot_run: 0, visibility: 'limited' as WakeVisibility };
    if (!info || (await this.access.effectiveForDatabase(membership, { id: info.id, spaceId: info.spaceId })) === null) return empty;
    const allQueued = await this.db.select().from(agentWakes).where(and(eq(agentWakes.workspaceId, membership.workspaceId), eq(agentWakes.status, 'queued')));
    const { visible: queued } = await this.partition(membership, allQueued);
    const waiting = new Map<string, number>();
    for (const w of queued) waiting.set(w.agentId, (waiting.get(w.agentId) ?? 0) + 1);
    // ticket #1228: an agent whose queue holds a wake this viewer cannot read has a `waiting` that is a floor, not a measurement.
    const shownIds = new Set(queued.map((w) => w.id));
    const limitedAgents = new Set(allQueued.filter((w) => !shownIds.has(w.id)).map((w) => w.agentId));
    const agentRows = await this.db.select({ id: records.id, title: records.title, values: records.values }).from(records).where(and(eq(records.databaseId, info.id), isNull(records.deletedAt)));
    const assigned = await this.assignments(membership.workspaceId);
    const out = [];
    let cannot = 0;
    // ticket #1525: one statement for every agent listed (the Agents database was checked readable at the top of this method).
    const avatars = await loadAgentAvatars(this.db, membership.workspaceId, agentRows.map((a) => a.id));
    // ticket #1138: each agent's month so far, for the ones that HAVE a budget (null = none set; the page shows usage via GET /agents/{agent}/budget).
    // Usage is counted from the Runs database, so a viewer who cannot read it is not shown numbers derived from it (null, as for a count they could not see).
    const budgets = (await this.mayReadRuns(membership))
      ? await this.budgets.statuses(membership.workspaceId, agentRows.map((a) => a.id), new Date(), { onlyBudgeted: true })
      : new Map<string, { status: BudgetStatus }>();
    for (const a of agentRows) {
      const facts = this.agentFacts(info, a.values as Record<string, unknown>);
      const w = waiting.get(a.id) ?? 0;
      if (!(facts.enabled && facts.ownAi) && w === 0) continue;
      const runner = assigned.get(a.id) ?? null;
      const canRun = facts.enabled && facts.ownAi && runner?.status === 'active';
      if (facts.enabled && facts.ownAi && !canRun) cannot++;
      // ticket #1215: a guest learns that the agent HAS a Runner (so "can it run" still reads right), not whose machine it is.
      const shownRunner = runner ? (membership.role === 'guest' ? { id: null, name: MASKED_RUNNER_NAME } : { id: runner.id, name: runner.name }) : null;
      out.push({ agent_id: a.id, name: a.title, avatar: avatars.get(a.id) ?? null, runner: shownRunner, can_run: canRun, waiting: w, waiting_visibility: (limitedAgents.has(a.id) ? 'limited' : 'full') as WakeVisibility, budget: budgets.get(a.id)?.status ?? null });
    }
    return { agents: out, waiting_total: queued.length, agents_that_cannot_run: cannot, visibility: (limitedAgents.size > 0 ? 'limited' : 'full') as WakeVisibility };
  }

  /** Test/diagnostic: the run_state a Runner's connection implies, without a wake. */
  describeConnection(runner: RunnerRow, now = new Date()) {
    return { connection: runnerConnection(runner, now), offline_since: offlineSince(runner, now) };
  }
}

/** The skip a finished wake records (a trigger's condition refused it), or null: read from `reasons[0].detail`, which `recordSkip` wrote. */
function skippedOf(w: WakeRow): { code: ConditionSkipCode; message: string; trigger_id: string | null } | null {
  const detail = (w.reasons as WakeReasonEntry[] | null)?.[0]?.detail;
  const code = detail?.['skipped'];
  if (code !== 'condition_not_met' && code !== 'condition_invalid') return null;
  return { code, message: CONDITION_SKIP_MESSAGES[code], trigger_id: typeof detail?.['trigger_id'] === 'string' ? (detail['trigger_id'] as string) : null };
}

/** ticket #1228: 'full' = everything the queue holds; 'limited' = only what this viewer may read (an omitted wake is never counted). */
export type WakeVisibility = 'full' | 'limited';
export type { RunState };
