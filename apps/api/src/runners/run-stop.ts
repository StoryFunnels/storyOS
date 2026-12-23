/**
 * ticket #1498 — who may stop a run, as ONE pure function, so the stop endpoint and the `can_stop` flag on the wake list cannot
 * drift apart (the drift this repo's field-surface rule exists for: two places answering "can this person do X", written separately).
 *
 * Decided with the ticket's author: anyone who can EDIT THE RECORD the run is on, plus the agent's manager (the agent record's
 * creator) and workspace admins, but never a guest. "Edit" is the bar the record PATCH route sets (`contributor`), not `editor`:
 * the run is working on a record, and whoever may change that record may tell the agent to stop changing it.
 * A run that is not on a record has no "can edit it": manager and admins only.
 */
import { ACCESS_RANK } from '../access/access.service';
import type { EffectiveRole } from '../access/access.service';

export interface StopAuthorityInput {
  /** The caller's workspace role. */
  role: 'admin' | 'member' | 'guest';
  userId: string;
  /** `created_by` of the agent's record, or null when it is unknown. */
  agentManagerId: string | null;
  /** The caller's effective role on the run's record; null = cannot read it; `undefined` = the run is not on a record. */
  recordRole: EffectiveRole | null | undefined;
}

export function mayStopRun(input: StopAuthorityInput): boolean {
  if (input.role === 'guest') return false;
  if (input.role === 'admin') return true;
  if (input.agentManagerId !== null && input.agentManagerId === input.userId) return true;
  if (input.recordRole === undefined || input.recordRole === null) return false;
  return ACCESS_RANK[input.recordRole] >= ACCESS_RANK.contributor;
}
