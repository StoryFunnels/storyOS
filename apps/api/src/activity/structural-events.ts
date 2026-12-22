import { currentActor } from '../common/credential-context';
import type { Db } from '../db/client';
import { activityEvents } from '../db/schema';

/** The transaction type `db.transaction(async (tx) => ...)` hands its callback. */
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * #1059 — structural audit events: a space, a database or a view deleted, restored, restricted or unrestricted. They live in the SAME
 * `activity_events` table the record events do (no second stream; `record_id` is null), typed `<kind>.<action>`, with the object in the
 * payload as `{ object: { kind, id, name } }`, so the workspace audit log reads them with the query it already has.
 *
 * `purged` is part of the vocabulary on purpose and is NOT emitted today: nothing in the codebase permanently removes a space, database
 * or view (everything is a soft delete, ticket #453). The day a purge path exists it MUST call `recordStructuralEvent` with `purged`;
 * `test/audit-structural.test.ts` lists every way a structural object can leave the tree so that path cannot be added silently.
 *
 * Attribution comes from the request's actor context (`common/credential-context.ts`): REST and MCP both arrive as an authenticated
 * request, so both are attributed, with the right `source` badge. No request (a job, a script) means null actor and null source:
 * recorded as absence, never as a person.
 */
export const STRUCTURAL_KINDS = ['space', 'database', 'view'] as const;
export const STRUCTURAL_ACTIONS = ['deleted', 'restored', 'purged', 'restricted', 'unrestricted'] as const;
export type StructuralKind = (typeof STRUCTURAL_KINDS)[number];
export type StructuralAction = (typeof STRUCTURAL_ACTIONS)[number];
export const STRUCTURAL_EVENT_TYPES: string[] = STRUCTURAL_KINDS.flatMap((k) => STRUCTURAL_ACTIONS.map((a) => `${k}.${a}`));

export async function recordStructuralEvent(
  db: Db | Tx,
  event: {
    workspaceId: string;
    kind: StructuralKind;
    action: StructuralAction;
    id: string;
    name: string;
    /** Extra facts about the event (what a space delete took with it, which database a view belonged to...). Never a person's private content. */
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: `${event.kind}.${event.action}`,
    payload: { object: { kind: event.kind, id: event.id, name: event.name }, ...(event.extra ?? {}) },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #536 — a portal recipient's link created, rotated or revoked. Same table, same query, same actor attribution as the
 * structural events above (actor = the member, `source` as the call came), typed `portal_recipient.<action>` with the object in
 * the payload. Deliberately NOT in STRUCTURAL_KINDS: that is the space/database/view vocabulary and is crossed with its actions to
 * build STRUCTURAL_EVENT_TYPES, which would mint `portal_recipient.deleted` and friends that never happen.
 *
 * The payload is the recipient's id and label ONLY. The token, its signature and its version are never written here: a log row
 * that carried the credential would make the audit log a second place to steal a live link from.
 */
export const PORTAL_RECIPIENT_ACTIONS = ['created', 'rotated', 'revoked'] as const;
export type PortalRecipientAction = (typeof PORTAL_RECIPIENT_ACTIONS)[number];
export const PORTAL_RECIPIENT_EVENT_TYPES: string[] = PORTAL_RECIPIENT_ACTIONS.map((a) => `portal_recipient.${a}`);

export async function recordPortalRecipientEvent(
  db: Db | Tx,
  event: { workspaceId: string; action: PortalRecipientAction; id: string; label: string },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: `portal_recipient.${event.action}`,
    payload: { object: { kind: 'portal_recipient', id: event.id, name: event.label } },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #1361 — an automation rule handed to a new owner. Same table, same query and same attribution as the events above (actor = the
 * member who took it over, `source` as the call came), typed `automation.taken_over` with the rule in `payload.object`, so the audit log's
 * `entity` filter on the rule's id IS the rule's history. `from` and `to` are the two owners' user ids (`from` null when the rule had none).
 * Not in STRUCTURAL_KINDS: that list is crossed with its actions, and `automation.deleted` is not an event that happens.
 *
 * The payload carries the rule's NAME (the audit log is read by admins, who can read every rule) and the database id; never its actions,
 * which can hold webhook headers, and never a record value.
 */
export async function recordAutomationTakenOver(
  db: Db | Tx,
  event: { workspaceId: string; id: string; name: string; databaseId: string; from: string | null; to: string },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    // A literal, not a template: apps/web's audit-events test derives every emitted code from `type: '...'` literals and wants a sentence for each.
    type: 'automation.taken_over',
    payload: { object: { kind: 'automation', id: event.id, name: event.name }, database_id: event.databaseId, from: event.from, to: event.to },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #456 - publishing turned on or paused for a database's social rules. Same table, same query, same attribution as the events above
 * (actor = the member, `source` as the call came), typed `publishing.<action>` with the rule in the payload. Not in STRUCTURAL_KINDS for
 * the reason the portal events are not: that vocabulary is crossed with its actions.
 *
 * The payload names WHICH connection and account the rule posts from, because that is the fact an audit needs ("who let this post as that
 * page"). It never carries a credential: ids and the rule's own name only.
 */
export const PUBLISHING_ACTIONS = ['enabled', 'disabled'] as const;
export type PublishingAction = (typeof PUBLISHING_ACTIONS)[number];
export const PUBLISHING_EVENT_TYPES: string[] = PUBLISHING_ACTIONS.map((a) => `publishing.${a}`);

export async function recordPublishingEvent(
  db: Db | Tx,
  event: {
    workspaceId: string;
    action: PublishingAction;
    ruleId: string;
    ruleName: string;
    databaseId: string;
    target: string;
    connectionId: string;
    accountId: string | null;
    requireApproval: boolean;
  },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: `publishing.${event.action}`,
    payload: {
      object: { kind: 'publishing', id: event.ruleId, name: event.ruleName },
      database_id: event.databaseId,
      target: event.target,
      connection_id: event.connectionId,
      account_id: event.accountId,
      require_approval: event.requireApproval,
    },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #1370 - a Linear team's records changed owner (Linear -> StoryOS at cutover, or back). Same table, same query, same actor
 * attribution as the events above: actor = the admin who threw the switch, `source` as the call came. Typed `linear_ownership.changed`
 * with the team as the object (kind `linear_team`, id = the team key) and the direction in the payload. Deliberately outside
 * STRUCTURAL_KINDS (that vocabulary is crossed with its actions to mint event types, and a team has no `deleted`/`restored`).
 * The payload names a team key and a space id, never a record, a title or a credential.
 */
export async function recordLinearOwnershipEvent(
  db: Db | Tx,
  event: { workspaceId: string; teamKey: string; from: 'linear' | 'storyos'; to: 'linear' | 'storyos'; spaceId?: string | null; extra?: Record<string, unknown> },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: 'linear_ownership.changed',
    payload: { object: { kind: 'linear_team', id: event.teamKey, name: `Linear team ${event.teamKey}` }, from: event.from, to: event.to, space_id: event.spaceId ?? null, ...(event.extra ?? {}) },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #1424 - a cutover whose final read did not complete. Same shape as `recordLinearOwnershipEvent`, but the owner did NOT change
 * (`from` is the owner it still has): an audit log that only ever showed the switches that worked could not answer "why is this team
 * still on Linear". The payload carries the reason (a count or a rate limit), never a record, a title or a credential.
 */
export async function recordLinearOwnershipFailure(
  db: Db | Tx,
  event: { workspaceId: string; teamKey: string; to: 'linear' | 'storyos'; spaceId?: string | null; error: string },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: 'linear_ownership.failed',
    payload: { object: { kind: 'linear_team', id: event.teamKey, name: `Linear team ${event.teamKey}` }, from: 'linear', to: event.to, space_id: event.spaceId ?? null, error: event.error },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #1390 - status write-back to Linear switched on or off for one team. Same table and attribution as `recordLinearOwnershipEvent`:
 * actor = the admin, the team key as the object. Names a team and a direction, never a record or a credential.
 */
export async function recordLinearStatusWriteBackEvent(
  db: Db | Tx,
  event: { workspaceId: string; teamKey: string; enabled: boolean; extra?: Record<string, unknown> },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: 'linear_status_write_back.changed',
    payload: { object: { kind: 'linear_team', id: event.teamKey, name: `Linear team ${event.teamKey}` }, enabled: event.enabled, ...(event.extra ?? {}) },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #1425 - TEAMS and who holds what on a space or database. Same table, same query, same attribution as the events above (actor = the
 * admin who made the change, `source` as the call came). Every code is spelled out as a `type: '...'` literal so the web's audit-events test
 * (which derives the vocabulary from these literals) holds a sentence for each:
 *   team.created / team.changed (renamed, members added or removed) / team.deleted
 *   team.grant_set / team.grant_removed   - a space or database shared with a team at a level, or taken away
 *   access.exception_set / access.exception_removed - a personal grant that overrides a person's team grants (the explicit exception)
 *
 * The payload names the team (id, name) and, for a grant or exception, WHAT it is on (`target`: kind, id, name), the `role`, and for an
 * exception the `user_id`. Names of spaces and databases are fine here: the audit log is admin-only and an admin sees every name.
 */
export interface AccessAuditEvent {
  workspaceId: string;
  type: 'team.created' | 'team.changed' | 'team.deleted' | 'team.grant_set' | 'team.grant_removed' | 'access.exception_set' | 'access.exception_removed';
  /** The team (id, name) for a team event; for an exception, the space or database it is on. */
  object: { kind: 'team' | 'space' | 'database'; id: string; name: string };
  extra?: Record<string, unknown>;
}

async function writeAccessEvent(db: Db | Tx, event: AccessAuditEvent): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: event.type,
    payload: { object: event.object, ...(event.extra ?? {}) },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

export const recordTeamCreated = (db: Db | Tx, e: Omit<AccessAuditEvent, 'type'>) => writeAccessEvent(db, { ...e, type: 'team.created' });
export const recordTeamChanged = (db: Db | Tx, e: Omit<AccessAuditEvent, 'type'>) => writeAccessEvent(db, { ...e, type: 'team.changed' });
export const recordTeamDeleted = (db: Db | Tx, e: Omit<AccessAuditEvent, 'type'>) => writeAccessEvent(db, { ...e, type: 'team.deleted' });
export const recordTeamGrantSet = (db: Db | Tx, e: Omit<AccessAuditEvent, 'type'>) => writeAccessEvent(db, { ...e, type: 'team.grant_set' });
export const recordTeamGrantRemoved = (db: Db | Tx, e: Omit<AccessAuditEvent, 'type'>) => writeAccessEvent(db, { ...e, type: 'team.grant_removed' });
export const recordExceptionSet = (db: Db | Tx, e: Omit<AccessAuditEvent, 'type'>) => writeAccessEvent(db, { ...e, type: 'access.exception_set' });
export const recordExceptionRemoved = (db: Db | Tx, e: Omit<AccessAuditEvent, 'type'>) => writeAccessEvent(db, { ...e, type: 'access.exception_removed' });

/**
 * Ticket #1439 - a sign request changed state. Same table and query as the events above (actor = the member and `source` as the call
 * came, for what a member did; null actor and null source for what a signer or the clock did, recorded as absence, never as a person),
 * typed `sign_request.<action>`, deliberately NOT record-scoped (`record_id` null): the record id is in the payload, so the record's
 * own activity timeline keeps the vocabulary it has and the web has nothing new to render there.
 *
 * The payload names the request, the record, the signer by id and name and the move (`from` -> `to`). It NEVER carries a link, a
 * code, a signature, an IP address or a user agent: those live on the sign request's own rows and in the sealed PDF.
 */
export const SIGN_REQUEST_ACTIONS = ['created', 'sent', 'opened', 'verified', 'signed', 'declined', 'completed', 'sealed', 'seal_failed', 'reminded', 'link_reissued', 'locked', 'revoked', 'voided', 'expired', 'erased'] as const;
export type SignRequestAction = (typeof SIGN_REQUEST_ACTIONS)[number];
export const SIGN_REQUEST_EVENT_TYPES: string[] = SIGN_REQUEST_ACTIONS.map((a) => `sign_request.${a}`);

export async function recordSignRequestEvent(
  db: Db | Tx,
  event: {
    workspaceId: string;
    action: SignRequestAction;
    id: string;
    title: string;
    recordId: string;
    signer?: { id: string; name: string } | null;
    from?: string | null;
    to?: string | null;
    /** A signer's or the system's own step: never attribute it to whoever's request context is ambient. */
    system?: boolean;
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  const actor = event.system ? null : currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: `sign_request.${event.action}`,
    payload: {
      object: { kind: 'sign_request', id: event.id, name: event.title },
      record_id: event.recordId,
      ...(event.signer ? { signer: event.signer } : {}),
      ...(event.from !== undefined || event.to !== undefined ? { from: event.from ?? null, to: event.to ?? null } : {}),
      ...(event.extra ?? {}),
    },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #1472 - a connection's key was replaced in place. Same table, same query and same actor attribution as the events above
 * (actor = the admin, `source` as the call came), typed `connection.key_replaced` with the connection in `payload.object`. Not in
 * STRUCTURAL_KINDS (that vocabulary is crossed with its actions). The payload is the connection's id, name and provider, how many
 * sources were put back to work and whether the account could be compared. NEVER the key, never any part or fingerprint of it, and
 * never the account's id: a log row that carried the credential would make the audit log a second place to steal it from.
 */
export async function recordConnectionKeyReplaced(
  db: Db | Tx,
  event: { workspaceId: string; id: string; name: string; provider: string; sourcesReactivated: number; identityChecked: boolean },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    // A literal, not a template: apps/web's audit-events test derives every emitted code from `type: '...'` literals and wants a sentence for each.
    type: 'connection.key_replaced',
    payload: {
      object: { kind: 'connection', id: event.id, name: event.name },
      provider: event.provider,
      sources_reactivated: event.sourcesReactivated,
      identity_checked: event.identityChecked,
    },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}

/**
 * Ticket #1478 - an admin copied (or tried to copy) the images a workspace still holds as Linear-hosted addresses into StoryOS. Same
 * table and attribution as `recordLinearOwnershipEvent`: actor = the admin, `source` as the call came. Typed `linear_images.copied`.
 * The payload is COUNTS ONLY: how many images were copied, already done and failed, how many documents and comments were rewritten,
 * and the failures by reason. Never an address (a Linear upload address can carry a token), a title or the credential.
 */
export async function recordLinearImageCopyEvent(
  db: Db | Tx,
  event: { workspaceId: string; counts: Record<string, number>; failuresByReason: Record<string, number>; complete: boolean },
): Promise<void> {
  const actor = currentActor();
  await db.insert(activityEvents).values({
    workspaceId: event.workspaceId,
    recordId: null,
    actorId: actor?.userId ?? null,
    type: 'linear_images.copied',
    payload: { object: { kind: 'linear_images', id: event.workspaceId, name: 'Linear-hosted images' }, ...event.counts, failures_by_reason: event.failuresByReason, complete: event.complete },
    source: actor?.source ?? null,
    agentId: actor?.agentId ?? null,
    agentName: actor?.agentName ?? null,
  });
}
