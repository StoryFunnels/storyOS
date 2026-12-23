import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { agentRunSteps, agentWakes, databases, records, spaceDocuments } from '../db/schema';
import { AccessService } from '../access/access.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { AgentWakesService } from './agent-wakes.service';
import type { RunnerRow } from './runner-present';
import {
  cleanStep,
  RUN_STEPS_MAX_PER_RUN,
  RUN_STEPS_PURGE_BATCH,
  RUN_STEPS_PURGE_MAX_BATCHES,
  RUN_STEPS_READ_DEFAULT,
  RUN_STEPS_READ_MAX,
  RUN_STEPS_TTL_MS,
  unreadableLabel,
  verbOf,
} from './run-steps';
import type { StepsQuery, StepTargetKind, WakeStepsInput } from './run-steps';

type StepRow = typeof agentRunSteps.$inferSelect;

export interface StepTargetView {
  kind: StepTargetKind;
  /** null when this viewer cannot open the target: the id is as much of a leak as the name. */
  id: string | null;
  name: string | null;
  /** `Quarterly plan`, or `a document you can't open`: what to show in the target's place. */
  label: string;
  readable: boolean;
}

/**
 * Ticket #1497 — the steps of a Runner run: stored while it goes, read while it goes, deleted after 30 days.
 *
 * What a step IS is decided in `run-steps.ts` (a verb and a target reference, nothing else). What this file decides is WHO MAY
 * READ ONE: the run itself is behind the same door as the wake queue (`AgentWakesService.readableWake`), and each step's target
 * is checked against THIS viewer, so a viewer who may read the run but not a document it touched is told "a document you can't
 * open" with neither its name nor its id. The name is looked up at read time and never stored, so there is nothing stale to leak.
 */
@Injectable()
export class RunStepsService {
  private readonly logger = new Logger(RunStepsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
    private readonly wakes: AgentWakesService,
  ) {}

  // ---------------------------------------------------------------- the Runner reports

  /**
   * Stores a batch of steps for a wake this Runner holds. Idempotent per (wake, nonce, the Runner's own seq): a retried post stores
   * nothing twice. Past the per-run cap a step is dropped and the wake says so (`steps_capped`), never silently.
   *
   * The wake row is locked for the batch, so two posts for one wake (a retry racing its original) cannot both read the same "last
   * seq" and collide.
   */
  async record(runner: RunnerRow, wakeId: string, body: WakeStepsInput) {
    await this.wakes.assertOwnClaim(runner, wakeId, body.nonce);
    const steps = body.steps.map(cleanStep).sort((a, b) => a.clientSeq - b.clientSeq);
    return this.db.transaction(async (tx) => {
      const [wake] = await tx
        .select({ id: agentWakes.id, workspaceId: agentWakes.workspaceId, runId: agentWakes.runId, stepsCount: agentWakes.stepsCount, stepsCapped: agentWakes.stepsCapped })
        .from(agentWakes)
        .where(eq(agentWakes.id, wakeId))
        .for('update');
      if (!wake) return { accepted: 0, duplicate: 0, dropped: steps.length, capped: true };
      const [{ last } = { last: 0 }] = await tx
        .select({ last: sql<number>`coalesce(max(${agentRunSteps.seq}), 0)::int` })
        .from(agentRunSteps)
        .where(eq(agentRunSteps.wakeId, wakeId));
      let lastSeq = last;
      let stored = wake.stepsCount;
      let accepted = 0;
      let duplicate = 0;
      let dropped = 0;
      let capped = wake.stepsCapped;
      for (const step of steps) {
        if (stored >= RUN_STEPS_MAX_PER_RUN) {
          dropped++;
          capped = true;
          continue;
        }
        // The Runner's number when it is ahead of what is stored, else the next free one: strictly increasing, so the reader's
        // `after_seq` never skips or repeats a step even if the Runner restarted its own count after losing a lease.
        const seq = Math.max(step.clientSeq, lastSeq + 1);
        const inserted = await tx
          .insert(agentRunSteps)
          .values({
            workspaceId: wake.workspaceId,
            wakeId,
            runId: wake.runId,
            seq,
            claimNonce: body.nonce,
            clientSeq: step.clientSeq,
            tool: step.tool,
            targetKind: step.target?.kind ?? null,
            targetId: step.target?.id ?? null,
          })
          .onConflictDoNothing({ target: [agentRunSteps.wakeId, agentRunSteps.claimNonce, agentRunSteps.clientSeq] })
          .returning({ id: agentRunSteps.id });
        if (inserted.length === 0) {
          duplicate++;
          continue;
        }
        lastSeq = seq;
        stored++;
        accepted++;
      }
      if (stored !== wake.stepsCount || capped !== wake.stepsCapped) {
        await tx.update(agentWakes).set({ stepsCount: stored, stepsCapped: capped }).where(eq(agentWakes.id, wakeId));
      }
      return { accepted, duplicate, dropped, capped };
    });
  }

  // ---------------------------------------------------------------- a viewer reads

  /**
   * The steps of one run, in order, after `after_seq`. `null` (the caller 404s) for a run this viewer may not see: the same answer as
   * a run that does not exist. Poll with `next_after_seq` while `run.run_state.state` is still going.
   */
  async read(membership: Membership, idOrRunId: string, q: StepsQuery, now = new Date()) {
    const found = await this.wakes.readableWake(membership, idOrRunId, now);
    if (!found) return null;
    const { wake, row } = found;
    const limit = Math.max(1, Math.min(q.limit ?? RUN_STEPS_READ_DEFAULT, RUN_STEPS_READ_MAX));
    const after = q.after_seq ?? 0;
    const page = await this.db
      .select()
      .from(agentRunSteps)
      .where(and(eq(agentRunSteps.wakeId, wake.id), gt(agentRunSteps.seq, after)))
      .orderBy(asc(agentRunSteps.seq), asc(agentRunSteps.createdAt), asc(agentRunSteps.id))
      .limit(limit + 1);
    const shown = page.slice(0, limit);
    const targets = await this.targetViews(membership, shown);
    const last = shown[shown.length - 1];
    return {
      run: { wake_id: wake.id, run_id: wake.runId, status: wake.status, run_state: row.run_state },
      agent: row.agent,
      data: shown.map((s) => ({
        seq: s.seq,
        verb: verbOf(s.tool),
        target: s.targetKind && s.targetId ? (targets.get(`${s.targetKind}:${s.targetId}`) ?? this.closed(s.targetKind as StepTargetKind)) : null,
        at: s.createdAt,
      })),
      /** Pass as `after_seq` to get the next steps. Equals the request's `after_seq` when nothing new has arrived. */
      next_after_seq: last ? last.seq : after,
      has_more: page.length > limit,
      /** True when the run reached the per-run step cap and later steps were dropped: the list is a floor, say so. */
      capped: wake.stepsCapped,
      steps_cap: RUN_STEPS_MAX_PER_RUN,
    };
  }

  private closed(kind: StepTargetKind): StepTargetView {
    return { kind, id: null, name: null, label: unreadableLabel(kind), readable: false };
  }

  /** Each distinct target of the page, resolved ONCE against this viewer. Keyed `kind:id`. A missing or unreadable one is `closed`. */
  private async targetViews(membership: Membership, rows: StepRow[]): Promise<Map<string, StepTargetView>> {
    const out = new Map<string, StepTargetView>();
    const ids = (kind: StepTargetKind) => [...new Set(rows.filter((r) => r.targetKind === kind && r.targetId).map((r) => r.targetId!))];
    const open = (kind: StepTargetKind, id: string, name: string) => out.set(`${kind}:${id}`, { kind, id, name, label: name || `an untitled ${kind}`, readable: true });

    const recordIds = ids('record');
    if (recordIds.length) {
      const recs = await this.db
        .select({ id: records.id, title: records.title, databaseId: records.databaseId, spaceId: databases.spaceId })
        .from(records)
        .innerJoin(databases, eq(databases.id, records.databaseId))
        .where(and(inArray(records.id, recordIds), eq(databases.workspaceId, membership.workspaceId), isNull(records.deletedAt), isNull(databases.deletedAt)));
      // (A personal space holds documents and views only, never a database, so no record is in one: nothing to exclude here. A personal
      // DOCUMENT is covered below, by `effectiveForSpace`'s own owner-only rule.)
      const roles = await this.access.effectiveForRecords(membership, recs);
      for (const r of recs) if (roles.get(r.id)) open('record', r.id, r.title ?? '');
    }

    const databaseIds = ids('database');
    if (databaseIds.length) {
      const dbs = await this.db
        .select({ id: databases.id, name: databases.name, spaceId: databases.spaceId })
        .from(databases)
        .where(and(inArray(databases.id, databaseIds), eq(databases.workspaceId, membership.workspaceId), isNull(databases.deletedAt)));
      const roles = await this.access.effectiveForDatabases(membership, dbs);
      for (const d of dbs) if (roles.get(d.id)) open('database', d.id, d.name);
    }

    const documentIds = ids('document');
    if (documentIds.length) {
      const docs = await this.db
        .select({ id: spaceDocuments.id, title: spaceDocuments.title, spaceId: spaceDocuments.spaceId })
        .from(spaceDocuments)
        .where(and(inArray(spaceDocuments.id, documentIds), eq(spaceDocuments.workspaceId, membership.workspaceId), isNull(spaceDocuments.deletedAt)));
      const bySpace = new Map<string, boolean>();
      for (const d of docs) {
        if (!bySpace.has(d.spaceId)) bySpace.set(d.spaceId, (await this.access.effectiveForSpace(membership, d.spaceId)) !== null);
        if (bySpace.get(d.spaceId)) open('document', d.id, d.title);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- retention

  /**
   * Deletes steps stored more than 30 days ago (`RUN_STEPS_TTL_MS`, the wake history's own clock), in batches that skip rows another
   * worker already holds, at most `RUN_STEPS_PURGE_MAX_BATCHES` per call (the next sweep continues). Idempotent: a second run finds
   * nothing. `now` is a parameter so a test sets the clock instead of waiting a month.
   */
  async purge(now = new Date(), opts: { batchSize?: number; maxBatches?: number } = {}): Promise<number> {
    const batchSize = opts.batchSize ?? RUN_STEPS_PURGE_BATCH;
    const maxBatches = opts.maxBatches ?? RUN_STEPS_PURGE_MAX_BATCHES;
    const cutoff = new Date(now.getTime() - RUN_STEPS_TTL_MS);
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
      const res = (await this.db.execute(sql`
        WITH picked AS (
          SELECT id FROM agent_run_steps WHERE created_at < ${cutoff.toISOString()}::timestamptz
          ORDER BY created_at, id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
        ), gone AS (
          DELETE FROM agent_run_steps s USING picked p WHERE s.id = p.id RETURNING s.id
        )
        SELECT count(*)::int AS n FROM gone
      `)) as unknown as { rows: Array<{ n: number }> };
      const n = Number(res.rows[0]?.n ?? 0);
      total += n;
      if (n < batchSize) break;
    }
    if (total > 0) this.logger.log(`purged ${total} run steps older than 30 days`);
    return total;
  }
}
