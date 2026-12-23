import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { AccessService } from '../access/access.service';
import { codedException } from '../common/coded-exception';
import type { Db } from '../db/client';
import { DB } from '../db/db.module';
import { activityEvents, agentWakes, records, user } from '../db/schema';
import { AgentWakesService } from '../runners/agent-wakes.service';
import type { RunStateName } from '../runners/run-state';
import type { Membership } from '../workspaces/workspace-access.guard';
import { AgentsService } from './agents.service';

/**
 * ticket #1498 — a person stops an agent run. The 200-with-`changed: false` convention is in docs/architecture/api-conventions.md; the response shape is `StopRunResult` below.
 *
 * WHO: whoever can edit the record the run is on, the agent's manager and admins; never a guest; a run on no record is the manager's and
 * admins' alone. One rule (`mayStopRun`), shared with the `can_stop` flag on the wake list.
 *
 * WHAT A PERSON WHO MAY NOT SEE THE RUN IS TOLD: the 404 an unknown run gets, byte for byte (`Run not found`). "May not see" is: the Runs
 * database is closed to them, or the run is on a record they cannot read. Someone who CAN see it but may not stop it is told so (403).
 *
 * THE RACE WITH THE RUNNER: stopping flips the run's wake in one locked compare-and-set (`AgentWakesService.stopForRun`), the same row the
 * Runner's completion flips. Exactly one wins: if the completion lands first this says the run is already finished and changes nothing; if
 * the stop lands first the Runner's next heartbeat or completion is told `lease_lost`. The Run record is written only by the winner.
 */
const OPEN_STATUSES = ['Queued', 'Running', 'Waiting approval'];
const FINISHED_STATE: Record<string, RunStateName> = { Succeeded: 'done', Failed: 'failed', Canceled: 'canceled' };
const WAKE_STATE: Record<string, RunStateName> = { done: 'done', failed: 'failed', canceled: 'canceled' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How many changed records the answer names; the rest are counted (`items_omitted`), never silently dropped. */
export const STOP_SUMMARY_ITEMS = 10;
const STOP_SUMMARY_GROUP_CAP = 2000;

const KIND_OF_EVENT: Record<string, 'created' | 'updated' | 'deleted' | 'commented' | 'linked'> = {
  'record.created': 'created',
  'record.updated': 'updated',
  'record.deleted': 'deleted',
  'comment.created': 'commented',
  'relation.linked': 'linked',
};
type ChangeKind = (typeof KIND_OF_EVENT)[string];

export interface AlreadyChanged {
  /** Changes this person may see (events, not records: five updates to one record are 5). */
  total: number;
  by_kind: Record<ChangeKind, number>;
  /** The first changes in time order, one entry per (record, kind): `count` says how many times. */
  items: Array<{ kind: ChangeKind; count: number; first_at: string; record: { id: string; database_id: string; number: number | null; title: string } }>;
  /** Entries beyond `items` that this person may see. */
  items_omitted: number;
  /** 'limited' = the run also changed something this person may not open; a yes/no, never a count, and never a name. */
  visibility: 'full' | 'limited';
  /** True when the run touched so many records that the read stopped early: every number above is then a floor. */
  truncated: boolean;
}

export interface StopRunResult {
  changed: boolean;
  /** What happened: 'canceled' = it had not started, nothing ran; 'stopping' = a Runner is working and is told on its next heartbeat (within ~30 s). null = nothing changed. */
  action: 'canceled' | 'stopping' | null;
  run_id: string;
  run_number: number | null;
  /** The run's derived state AFTER this call (`canceled` when changed; done|failed|canceled when it was already over). */
  state: RunStateName;
  stopped_by: { id: string; name: string } | null;
  stopped_at: string | null;
  message: string;
  already_changed: AlreadyChanged;
}

@Injectable()
export class AgentRunStopService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
    private readonly agents: AgentsService,
    private readonly wakes: AgentWakesService,
  ) {}

  async stop(membership: Membership, runRef: string, source: string | null = null): Promise<StopRunResult> {
    const notFound = () => new NotFoundException('Run not found');
    const found = await this.agents.readRunForStop(membership.workspaceId, runRef);
    if (!found) throw notFound();
    const { run, runsDb } = found;
    // The door: the Runs database must be open to this person.
    if ((await this.access.effectiveForDatabase(membership, { id: runsDb.id, spaceId: runsDb.spaceId })) === null) throw notFound();

    // The run's wake (if it has one) knows the agent and the record; a run made without a wake carries them on its own fields.
    const [wake] = await this.db
      .select()
      .from(agentWakes)
      .where(and(eq(agentWakes.workspaceId, membership.workspaceId), eq(agentWakes.runId, run.id)))
      .orderBy(sql`${agentWakes.createdAt} desc`)
      .limit(1);
    const agentId = wake?.agentId ?? this.agentIdOf(run.values['agent']);
    const inputRecord = typeof run.values['input_record'] === 'string' && UUID_RE.test(run.values['input_record']) ? run.values['input_record'] : null;
    const recordId = wake ? wake.recordId : inputRecord;

    // The room: a run on a record this person cannot read does not exist for them. A record that is GONE (trashed, or never existed) is
    // not in the map and the run is then treated as on no record.
    let onRecord: string | null = null;
    if (recordId) {
      const roles = await this.wakes.recordRoles(membership, [recordId]);
      if (roles.has(recordId)) {
        if (roles.get(recordId) === null) throw notFound();
        onRecord = recordId;
      }
    }

    const allowed = agentId ? (await this.wakes.canStop(membership, [{ agentId, recordId: onRecord }])).get(`${agentId}|${onRecord ?? ''}`) : membership.role === 'admin';
    if (!allowed) {
      throw codedException(403, 'not_allowed_to_stop', onRecord ? 'Only people who can edit this record, the agent\'s manager and admins can stop this run.' : 'Only the agent\'s manager and admins can stop this run.');
    }

    const statusLabels = new Map([...(await this.agents.optionIdsByLabel(runsDb.id, 'status'))].map(([label, id]) => [id, label]));
    const statusLabel = (r: { values: Record<string, unknown> }) => statusLabels.get(r.values['status'] as string) ?? null;
    const label = statusLabel(run);

    // Already over: nothing to stop, and it says so (200, never an error: stopping twice is safe).
    if (label && FINISHED_STATE[label]) return this.unchanged(membership, run, FINISHED_STATE[label]!, onRecord);

    const at = new Date();
    let was: 'queued' | 'running';
    const stopped = await this.wakes.stopForRun(membership.workspaceId, run.id);
    if (stopped) {
      was = stopped.was === 'claimed' ? 'running' : 'queued';
    } else if (wake) {
      // The run has a wake and none is open any more: the Runner's completion (or another stop) got there first.
      const current = (await this.db.select({ status: agentWakes.status }).from(agentWakes).where(eq(agentWakes.id, wake.id)))[0]?.status ?? wake.status;
      const fresh = await this.agents.readRunForStop(membership.workspaceId, run.id);
      return this.unchanged(membership, fresh?.run ?? run, WAKE_STATE[current] ?? 'done', onRecord);
    } else {
      // A run with no wake (one that ran in StoryOS itself): only an open one can be stopped; the Run record is the only thing to flip.
      if (!label || !OPEN_STATUSES.includes(label)) return this.unchanged(membership, run, 'canceled', onRecord);
      was = label === 'Queued' ? 'queued' : 'running';
    }

    const updated = await this.agents.markRunStopped(membership.workspaceId, runsDb.id, run, { userId: membership.userId, at, was });
    await this.db.insert(activityEvents).values({
      workspaceId: membership.workspaceId,
      // On the record the run was working on, so it shows in that record's Activity; a run on no record keeps it on the Run itself.
      recordId: onRecord ?? run.id,
      actorId: membership.userId,
      type: 'agent_run.stopped',
      payload: { run: { id: run.id, number: run.number }, agent_id: agentId, was },
      source: (source ?? 'human') as never,
    });
    return {
      changed: true,
      action: was === 'queued' ? 'canceled' : 'stopping',
      run_id: run.id,
      run_number: updated.number,
      state: 'canceled',
      stopped_by: await this.person(membership.userId),
      stopped_at: at.toISOString(),
      message:
        was === 'queued'
          ? 'The run was cancelled before it started. Nothing ran.'
          : 'The run is stopping. The Runner is told within about 30 seconds; what it had already changed stays as it is.',
      already_changed: await this.alreadyChanged(membership, run.id),
    };
  }

  private async unchanged(membership: Membership, run: { id: string; number: number | null; values: Record<string, unknown> }, state: RunStateName, _recordId: string | null): Promise<StopRunResult> {
    const by = typeof run.values['stopped_by'] === 'string' ? (run.values['stopped_by'] as string) : null;
    const at = run.values['stopped_at'];
    return {
      changed: false,
      action: null,
      run_id: run.id,
      run_number: run.number,
      state,
      stopped_by: by ? await this.person(by) : null,
      stopped_at: typeof at === 'string' ? new Date(at).toISOString() : at instanceof Date ? at.toISOString() : null,
      message:
        state === 'canceled' && by
          ? 'This run was already stopped. Nothing was changed.'
          : `This run has already finished (${state}). Nothing was changed.`,
      already_changed: await this.alreadyChanged(membership, run.id),
    };
  }

  private async person(userId: string): Promise<{ id: string; name: string }> {
    const row = await this.db.query.user.findFirst({ where: eq(user.id, userId), columns: { id: true, name: true } });
    return { id: userId, name: row?.name ?? '(deactivated)' };
  }

  /** The agent a Run record names (a relation value: ids, or `{id}` objects). */
  private agentIdOf(value: unknown): string | null {
    const first = Array.isArray(value) ? value[0] : value;
    const id = typeof first === 'string' ? first : first && typeof first === 'object' ? (first as { id?: unknown }).id : null;
    return typeof id === 'string' && UUID_RE.test(id) ? id : null;
  }

  /**
   * What the run had ALREADY changed, from the activity events its credential stamped. Only what the caller may open is named or counted;
   * `visibility: 'limited'` says some of it was left out, as a yes/no (never a count or a title: a number would say how much sits behind a
   * door they cannot open, ADR-0018 (b)). The Run record itself is never part of it.
   */
  private async alreadyChanged(membership: Membership, runId: string): Promise<AlreadyChanged> {
    const empty: AlreadyChanged = { total: 0, by_kind: { created: 0, updated: 0, deleted: 0, commented: 0, linked: 0 }, items: [], items_omitted: 0, visibility: 'full', truncated: false };
    const groups = await this.db
      .select({ recordId: activityEvents.recordId, type: activityEvents.type, n: sql<number>`count(*)::int`, firstAt: sql<Date>`min(${activityEvents.createdAt})` })
      .from(activityEvents)
      .where(and(eq(activityEvents.workspaceId, membership.workspaceId), eq(activityEvents.runId, runId), inArray(activityEvents.type, Object.keys(KIND_OF_EVENT)), sql`${activityEvents.recordId} is not null`, sql`${activityEvents.recordId} <> ${runId}`))
      .groupBy(activityEvents.recordId, activityEvents.type)
      .orderBy(asc(sql`min(${activityEvents.createdAt})`))
      .limit(STOP_SUMMARY_GROUP_CAP + 1);
    if (groups.length === 0) return empty;
    const truncated = groups.length > STOP_SUMMARY_GROUP_CAP;
    const shown = truncated ? groups.slice(0, STOP_SUMMARY_GROUP_CAP) : groups;
    const ids = [...new Set(shown.map((g) => g.recordId!))];
    const roles = await this.wakes.recordRoles(membership, ids, { includeDeleted: true });
    const readable = new Set(ids.filter((id) => roles.get(id)));
    const recs = readable.size
      ? await this.db.select({ id: records.id, databaseId: records.databaseId, number: records.number, title: records.title }).from(records).where(inArray(records.id, [...readable]))
      : [];
    const byId = new Map(recs.map((r) => [r.id, r]));
    const out = { ...empty, by_kind: { ...empty.by_kind }, truncated };
    const visibleItems: AlreadyChanged['items'] = [];
    for (const g of shown) {
      const rec = byId.get(g.recordId!);
      if (!rec || !readable.has(g.recordId!)) {
        out.visibility = 'limited';
        continue;
      }
      const kind = KIND_OF_EVENT[g.type]!;
      out.total += g.n;
      out.by_kind[kind] += g.n;
      visibleItems.push({ kind, count: g.n, first_at: new Date(g.firstAt).toISOString(), record: { id: rec.id, database_id: rec.databaseId, number: rec.number, title: rec.title } });
    }
    out.items = visibleItems.slice(0, STOP_SUMMARY_ITEMS);
    out.items_omitted = Math.max(0, visibleItems.length - STOP_SUMMARY_ITEMS);
    return out;
  }
}
