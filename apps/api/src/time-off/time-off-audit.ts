import { currentActor } from '../common/credential-context';
import type { Db } from '../db/client';
import { activityEvents } from '../db/schema';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Ticket #1432 - audit events for Time off terms and leave types. Same table, same query and same attribution as every other
 * workspace-level event (`activity_events`, `record_id` null; actor = the admin, `source` as the call came), typed with a literal each so
 * the web's audit-events test holds a sentence for every one:
 *   time_off.terms_changed - an admin changed a person's terms; `changes` is `{ key: { from, to } }` for each key that moved
 *   time_off.terms_reset - an admin put a person back to the defaults
 *   time_off.leave_type_created / time_off.leave_type_renamed / time_off.leave_type_deleted - an admin-named leave type
 * The object is the person (or the leave type) with its id and name. The audit log is admin-only, so naming the person and the values
 * (their allowance, the days added or removed) is fine; no booking and no day away is ever in a payload.
 */
type TimeOffAuditType =
  | 'time_off.terms_changed'
  | 'time_off.terms_reset'
  | 'time_off.leave_type_created'
  | 'time_off.leave_type_renamed'
  | 'time_off.leave_type_deleted';

interface Event {
  workspaceId: string;
  object: { kind: 'person' | 'leave_type'; id: string; name: string };
  extra?: Record<string, unknown>;
}

async function write(db: Db | Tx, e: Event & { type: TimeOffAuditType }): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: e.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: e.type,
    payload: { object: e.object, ...(e.extra ?? {}) },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

// A literal `type: '...'` in each, because the web's audit-events test derives the vocabulary from those literals.
export const recordTermsChanged = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.terms_changed', ...e });
export const recordTermsReset = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.terms_reset', ...e });
export const recordLeaveTypeCreated = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.leave_type_created', ...e });
export const recordLeaveTypeRenamed = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.leave_type_renamed', ...e });
export const recordLeaveTypeDeleted = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.leave_type_deleted', ...e });
