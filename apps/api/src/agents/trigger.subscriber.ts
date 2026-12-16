import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DomainEventsService } from '../events/domain-events.service';
import type { DomainEvent } from '../events/domain-events.service';
import { RecordsService } from '../records/records.service';
import type { ProjectedRecord } from '../records/records.service';
import { AgentsService } from './agents.service';
import { READ_ONLY_SYSTEM_WRITERS } from '../common/system-databases';

/**
 * Loop guard (a): mirrors the automations engine. An agent's write carries the
 * triggering event's depth + 1, so a transition → run → write-back → transition
 * cycle dies after two hops instead of spinning (ADR-0010 §5).
 */
const MAX_DEPTH = 2;

/**
 * Loop guard (b): per-record, per-agent cooldown. Depth alone can't stop a
 * cycle that re-enters through a *fresh* user-depth event (e.g. an agent writing
 * through a path that resets lineage), so the same agent may not fire twice on
 * the same record inside this window regardless of depth.
 */
const DEFAULT_COOLDOWN_MS = 5_000;

/** How many binding records one workspace's dispatcher scans per event. */
const MAX_BINDINGS = 200;

/**
 * State-transition dispatcher (#212, ADR-0010 §5) — the core loop of the
 * Agentic OS: a record enters state S → the bound agent runs with that record
 * as context.
 *
 * Subscribes to the in-process domain-event bus exactly like AutomationsService.
 * The bus emits **once per write, after commit**, and we fire only when the
 * bound state field is among that write's changed fields — so one transition
 * dispatches exactly one run, and a re-save of a record already sitting in the
 * state dispatches nothing.
 */
/**
 * Ticket #1436 - whose action moved the record, for the wake's `requestedBy`. A write the SYSTEM made (the Time off projection moving a
 * request to Pending / Approved / Declined) has no person behind it: its actor is not a member, so passing it through would have every
 * such wake skipped as `requester_not_member`. null is "a system cause", which the wake queue already knows how to carry.
 */
function requesterOf(event: DomainEvent): string | null {
  return Object.values(READ_ONLY_SYSTEM_WRITERS).includes(event.actorId ?? '') ? null : event.actorId;
}

@Injectable()
export class AgentTriggerSubscriber implements OnModuleInit {
  private readonly logger = new Logger(AgentTriggerSubscriber.name);

  /** `${agentId}:${recordId}` → epoch ms until which that pair may not re-fire. */
  private readonly cooldowns = new Map<string, number>();

  /** Bindings whose unreadable condition has already been logged: one warning per binding, not one per event. */
  private readonly warnedInvalid = new Set<string>();

  /** Serializes handling per record, so runs for one record never interleave. */
  private readonly chains = new Map<string, Promise<void>>();

  /** Overridable so tests can exercise the cooldown without sleeping. */
  cooldownMs = DEFAULT_COOLDOWN_MS;

  constructor(
    private readonly agents: AgentsService,
    private readonly recordsService: RecordsService,
    private readonly domainEvents: DomainEventsService,
  ) {}

  onModuleInit() {
    this.domainEvents.subscribe((event) => this.dispatch(event));
  }

  dispatch(event: DomainEvent): void {
    const chain = this.chains.get(event.recordId) ?? Promise.resolve();
    const next = chain
      // A dispatch failure must never crash the subscriber or the write that
      // emitted the event — the bus isolates listeners, and this isolates the
      // async tail the bus can't see.
      .then(() => this.handle(event))
      .catch((error) => this.logger.warn(`agent trigger dispatch failed: ${String(error)}`))
      .finally(() => {
        if (this.chains.get(event.recordId) === next) this.chains.delete(event.recordId);
      });
    this.chains.set(event.recordId, next);
  }

  /** Test hook: awaits the record's chain so assertions see dispatch effects. */
  async settle(recordId: string): Promise<void> {
    await (this.chains.get(recordId) ?? Promise.resolve());
  }

  /**
   * ticket #1324 follow-up - the binding's CONDITION, decided at wake time against the record as it is NOW. True = go on and wake.
   * False = the record does not match, or the condition cannot be read or evaluated: the wake is NOT made (fail closed), and the skip is
   * recorded as a finished wake so `list_agent_wakes` says so. An unreadable condition is logged once per binding.
   *
   * It runs only for a binding that would otherwise have woken the agent (after the state, gate, enabled and owner checks), so a skip
   * is always "this one would have run".
   */
  private async conditionAllows(
    event: DomainEvent,
    binding: { id: string; values: Record<string, unknown> },
    agentId: string,
    reason: 'state_change' | 'assigned',
  ): Promise<boolean> {
    const condition = this.agents.triggerConditionOf(binding);
    if (condition.kind === 'none') return true;
    const verdict = await this.agents.conditionVerdict(event.databaseId, event.recordId, condition, event.actorId);
    if (verdict.wake) return true;
    if (verdict.code === 'condition_invalid' && !this.warnedInvalid.has(binding.id)) {
      this.warnedInvalid.add(binding.id);
      this.logger.warn(`agent trigger ${binding.id}: ${verdict.detail}: failing closed, waking nothing until it is fixed`);
    }
    try {
      await this.agents.recordConditionSkip({
        workspaceId: event.workspaceId,
        agentId,
        recordId: event.recordId,
        databaseId: event.databaseId,
        requestedBy: requesterOf(event),
        depth: event.depth,
        triggerId: binding.id,
        code: verdict.code,
        detail: verdict.detail,
        reason,
      });
    } catch (error) {
      // The skip stands even when it could not be written down; say so rather than let it vanish.
      this.logger.warn(`agent trigger ${binding.id}: skipped (${verdict.code}) but the skip could not be recorded: ${String(error)}`);
    }
    return false;
  }

  /**
   * ticket #1130 / ADR-0021 §1 — a RELATION binding: "when relation field F on database D links to this agent, wake it". It fires on
   * the `record_linked` event, which carries `relationFieldId`, `linkDirection` and the other side's ids (the agents now linked).
   * Only `link` fires (an unlink wakes nothing). The wake's author is the event's actor, so a person who cannot see the agent or the
   * record can never wake it (AgentWakesService.enqueue is the one place that rule lives).
   *
   * Honest limit: an inline write carries the SET attached to the record, not the delta, so a write that re-sends an unchanged
   * relation value looks like a link. The app sends only fields that changed, and the open wake coalesces a burst, so the cost is
   * at most one extra wake after the previous one finished.
   */
  private async handleLinked(event: DomainEvent): Promise<void> {
    if (event.linkDirection !== 'link' || !event.relationFieldId) return;
    const { agentsDb, runsDb, triggersDb } = await this.agents.findPackDbs(event.workspaceId);
    if (!agentsDb || !runsDb || !triggersDb) return;
    if (event.databaseId === runsDb.id || event.databaseId === triggersDb.id) return;

    const bindings = await this.recordsService.list(triggersDb.id, { limit: MAX_BINDINGS });
    const armed = bindings.data.filter(
      (b) => b.values['enabled'] === true && b.values['database'] === event.databaseId && b.values['relation_field'] === event.relationFieldId,
    );
    if (armed.length === 0) return;
    const linkedAgentIds = new Set(
      (event.linkedRelations ?? [])
        .filter((l) => l.fieldId === event.relationFieldId && l.otherDatabaseId === agentsDb.id)
        .flatMap((l) => l.otherRecordIds),
    );
    if (linkedAgentIds.size === 0) return;

    for (const binding of armed) {
      const agentRef = (binding.values['agent'] as Array<{ id: string }> | undefined)?.[0];
      if (!agentRef || !linkedAgentIds.has(agentRef.id)) continue;
      if (event.depth >= MAX_DEPTH) {
        this.logger.warn(`agent trigger ${binding.id}: depth ${event.depth} — loop guard, not dispatching`);
        continue;
      }
      const agentRecord = await this.recordsService.get(agentsDb.id, agentRef.id).catch(() => null);
      if (!agentRecord || agentRecord.values['enabled'] !== true) continue;
      const owner = await this.agents.resolveAgentOwner(event.workspaceId, agentRecord);
      if (!owner) {
        this.logger.warn(`agent ${agentRecord.id}: owner is not a member of this workspace — not dispatching`);
        continue;
      }
      if (!(await this.conditionAllows(event, binding, agentRecord.id, 'assigned'))) continue;
      try {
        await this.agents.dispatchRun({
          workspaceId: event.workspaceId,
          agentsDb,
          runsDb,
          agentRecord,
          // The Runs "Trigger" select has no label for this yet; a binding is a binding, so it reads like the state kind.
          trigger: 'State change',
          wakeReason: 'assigned',
          inputRecordId: event.recordId,
          owner,
          requestedBy: requesterOf(event),
          retries: 2,
          depth: event.depth + 1,
        });
      } catch (error) {
        // A refusal (the author cannot see the record or the agent) is the rule working; it must not stop the other bindings.
        this.logger.warn(`agent trigger ${binding.id}: not dispatched — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async handle(event: DomainEvent): Promise<void> {
    if (event.type === 'record_linked') return this.handleLinked(event);
    // A state transition is a create-into-a-state or an update-of-the-state.
    if (event.type !== 'record_created' && event.type !== 'record_updated') return;

    const { agentsDb, runsDb, triggersDb } = await this.agents.findPackDbs(event.workspaceId);
    // No pack → no agents → nothing to dispatch. The overwhelmingly common case,
    // and it costs one indexed query.
    if (!agentsDb || !runsDb || !triggersDb) return;
    // Never let the pack's own bookkeeping writes (creating a Run) feed back in.
    if (event.databaseId === runsDb.id || event.databaseId === triggersDb.id) return;

    const bindings = await this.recordsService.list(triggersDb.id, { limit: MAX_BINDINGS });
    const armed = bindings.data.filter(
      (b) => b.values['enabled'] === true && b.values['database'] === event.databaseId,
    );
    if (armed.length === 0) return;

    this.prune();

    const defs = await this.recordsService.fieldDefs(event.databaseId);
    let record: ProjectedRecord | null = null;

    for (const binding of armed) {
      const stateFieldId = binding.values['state_field'] as string | undefined;
      const stateOptionId = binding.values['state_option'] as string | undefined;
      if (!stateFieldId || !stateOptionId) continue;

      // ── Human gate (ADR-0010 §5) ────────────────────────────────────────────
      // A gated state never auto-fires an agent *out* of it. Checkpoints are
      // first-class: only a human move advances a gated state, so we skip
      // before doing any work at all.
      if (binding.values['human_gate'] === true) continue;

      // ── Exactly-once per transition ─────────────────────────────────────────
      // The bus emits once per write. Requiring the state field to be among the
      // *changed* fields is what makes this a transition rather than a re-save:
      // editing any other field on a record already in the state fires nothing.
      if (event.type === 'record_updated' && !event.changedFieldIds?.includes(stateFieldId)) {
        continue;
      }

      const def = defs.find((d) => d.id === stateFieldId);
      // Validated at create time (#211), but schema drifts — a deleted or
      // retyped field disarms the binding instead of throwing.
      if (!def || def.type !== 'select') continue;

      record ??= await this.recordsService.get(event.databaseId, event.recordId).catch(() => null);
      if (!record) return; // deleted between commit and dispatch

      // The transition must land *on the bound option*, not merely touch the field.
      if (record.values[def.api_name] !== stateOptionId) continue;

      const agentRef = (binding.values['agent'] as Array<{ id: string }> | undefined)?.[0];
      if (!agentRef) continue;

      // ── Loop guard (a): depth ───────────────────────────────────────────────
      if (event.depth >= MAX_DEPTH) {
        this.logger.warn(
          `agent trigger ${binding.id}: depth ${event.depth} — loop guard, not dispatching`,
        );
        continue;
      }

      const agentRecord = await this.recordsService
        .get(agentsDb.id, agentRef.id)
        .catch(() => null);
      // A disabled agent is a definition, not a runnable thing — and an unset
      // checkbox is not enabled either (same rule as the manual path).
      if (!agentRecord || agentRecord.values['enabled'] !== true) continue;

      const owner = await this.agents.resolveAgentOwner(event.workspaceId, agentRecord);
      if (!owner) {
        // The owner left the workspace: there is no identity to run as, and
        // running as anyone else would breach least privilege (ADR-0010 §2).
        this.logger.warn(
          `agent ${agentRecord.id}: owner is not a member of this workspace — not dispatching`,
        );
        continue;
      }

      // ── The binding's own condition (ticket #1324 follow-up) ────────────────
      // Before the cooldown is claimed, so a skipped record never burns the window.
      if (!(await this.conditionAllows(event, binding, agentRecord.id, 'state_change'))) continue;

      // ── Loop guard (b): per-record, per-agent cooldown ──────────────────────
      // Claimed last, and only for a dispatch we are actually about to make, so
      // a skipped run never burns the window.
      // ticket #1130 / ADR-0021 §1: for a Your-own-AI agent the in-memory cooldown is replaced by DURABLE coalescing (one open wake per
      // agent and record, which survives a restart and is shared between replicas), so a second transition inside the window merges
      // into the open wake instead of being dropped. Every other mode keeps the cooldown exactly as it was.
      if (!(await this.agents.isOwnAi(agentsDb.id, agentRecord))) {
        const key = `${agentRecord.id}:${event.recordId}`;
        const until = this.cooldowns.get(key);
        if (until !== undefined && until > Date.now()) continue;
        this.cooldowns.set(key, Date.now() + this.cooldownMs);
      }

      // Dispatch through the shared run path: run class stamped before any step
      // executes, failures land as a Failed Run with the error in Steps rather
      // than as an exception (ADR-0010 §3, §5).
      try {
        await this.agents.dispatchRun({
          workspaceId: event.workspaceId,
          agentsDb,
          runsDb,
          agentRecord,
          trigger: 'State change',
          inputRecordId: event.recordId,
          owner,
          // ticket #1130: whose action moved the record (a Your-own-AI wake is created only if they can see the record and the agent).
          requestedBy: requesterOf(event),
          // Unattended: retry a transient failure twice with backoff before the
          // Run lands as the dead-letter.
          retries: 2,
          depth: event.depth + 1,
        });
      } catch (error) {
        // A wake that is refused (the person who moved the record cannot see the agent or the record) must not stop the other bindings.
        this.logger.warn(`agent trigger ${binding.id}: not dispatched — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Drop expired cooldowns so the map can't grow without bound. */
  private prune() {
    const now = Date.now();
    for (const [key, until] of this.cooldowns) {
      if (until <= now) this.cooldowns.delete(key);
    }
  }
}
