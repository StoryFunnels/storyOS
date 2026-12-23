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
 *   time_off.default_terms_changed / time_off.default_terms_reset - an admin changed the WORKSPACE default terms (object kind 'workspace')
 *   time_off.extra_days_added / time_off.extra_days_removed - an admin gave or took one-off days for a person (`year`, `days`, `note`)
 *   time_off.request_approved / time_off.request_declined (ticket #1436) - a decision on a booking; the object is the person it is for, the
 *     actor is who decided; `booking` (id, kind - never the days) and `note`. An `auto` flag marks the approval made by switching approvals off.
 *   time_off.approvals_switched (ticket #1436) - an admin turned "Bookings need approval" on or off (`on`, `approved_pending` = how many waiting
 *     requests were approved by turning it off)
 * The object is the person (or the leave type) with its id and name. The audit log is admin-only, so naming the person and the values
 * (their allowance, the days added or removed) is fine; no booking and no day away is ever in a payload.
 */
type TimeOffAuditType =
  | 'time_off.terms_changed'
  | 'time_off.terms_reset'
  | 'time_off.leave_type_created'
  | 'time_off.leave_type_renamed'
  | 'time_off.leave_type_deleted'
  | 'time_off.default_terms_changed'
  | 'time_off.default_terms_reset'
  | 'time_off.extra_days_added'
  | 'time_off.extra_days_removed'
  | 'time_off.request_approved'
  | 'time_off.request_declined'
  | 'time_off.approvals_switched';

/** The two audit types that ARE a decision (ticket #1451 reads them back: GET …/time-off/requests/decided). */
export const DECISION_EVENT_TYPES = { approved: 'time_off.request_approved', declined: 'time_off.request_declined' } as const satisfies Record<'approved' | 'declined', TimeOffAuditType>;

interface Event {
  workspaceId: string;
  object: { kind: 'person' | 'leave_type' | 'workspace'; id: string; name: string };
  extra?: Record<string, unknown>;
  /** The instant of the event when a row written in the same transaction must carry exactly the same one (ticket #1451: a decision's decided_at). Default: the database's now(). */
  at?: Date;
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
    ...(e.at ? { createdAt: e.at } : {}),
  });
}

// A literal `type: '...'` in each, because the web's audit-events test derives the vocabulary from those literals.
export const recordTermsChanged = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.terms_changed', ...e });
export const recordTermsReset = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.terms_reset', ...e });
export const recordLeaveTypeCreated = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.leave_type_created', ...e });
export const recordLeaveTypeRenamed = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.leave_type_renamed', ...e });
export const recordLeaveTypeDeleted = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.leave_type_deleted', ...e });
export const recordDefaultTermsChanged = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.default_terms_changed', ...e });
export const recordDefaultTermsReset = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.default_terms_reset', ...e });
export const recordExtraDaysAdded = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.extra_days_added', ...e });
export const recordExtraDaysRemoved = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.extra_days_removed', ...e });
export const recordRequestApproved = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.request_approved', ...e });
export const recordRequestDeclined = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.request_declined', ...e });
export const recordApprovalsSwitched = (db: Db | Tx, e: Event) => write(db, { type: 'time_off.approvals_switched', ...e });
