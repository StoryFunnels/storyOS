'use client';

import { atLeast } from '@/lib/access';
import type { EffectiveRole } from '@/lib/access';
import { Button } from '@/components/ui/button';

/**
 * Ticket #1361 (AC6) — the "needs a new owner" flag on an automation rule, and the Take over action beside it.
 *
 * The flag itself is computed by the API on every read (`needsNewOwner` / `needsNewOwnerReason`, from the owner's CURRENT membership
 * and access, see the API's owner-refusal.ts); this file only draws it. Taking over is `POST .../automations/{id}/take-over`.
 */
export type NeedsNewOwnerReason = 'missing' | 'left' | 'lacks_access';

export interface OwnerFlagRule {
  id: string;
  enabled: boolean;
  createdBy?: string | null;
  needsNewOwner?: boolean;
  needsNewOwnerReason?: NeedsNewOwnerReason | null;
}

/** Why the rule needs a new owner, in the words a person reads next to the flag. */
export function ownerFlagSentence(reason: NeedsNewOwnerReason | null | undefined): string {
  switch (reason) {
    case 'missing':
      return 'This rule has no owner, so it cannot run.';
    case 'left':
      return 'Its owner has left the workspace, so it cannot run.';
    case 'lacks_access':
      return 'Its owner no longer has the access its actions need.';
    default:
      return 'This rule needs a new owner.';
  }
}

/**
 * Who is shown Take over. It mirrors the API route's first gate: `creator` on the rule's database (automations.controller.ts
 * `creator()`, the same rung creating a rule needs). The API also asks for write access on every database the rule writes into and
 * runs the run-time access guard as the caller; the client cannot see either, so a person who passes this gate can still be refused,
 * and the refusal's own message is shown under the button. The current owner is not offered it: taking over your own rule is a no-op.
 */
export function canTakeOver(params: {
  rule: OwnerFlagRule;
  myAccess: EffectiveRole | undefined;
  currentUserId: string | undefined;
}): boolean {
  const { rule, myAccess, currentUserId } = params;
  if (!rule.needsNewOwner) return false;
  if (!atLeast(myAccess, 'creator')) return false;
  if (currentUserId && rule.createdBy === currentUserId) return false;
  return true;
}

/** The slice of the SDK client the take-over call uses — so a test can hand in a fake and see the exact route and path params. */
export interface TakeOverClient {
  POST: (path: string, init: unknown) => Promise<{ data?: unknown; error?: unknown }>;
}

export const TAKE_OVER_PATH = '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/take-over';

/** Calls the take-over route. Resolves to the rule as the API returns it (owner = caller, flag cleared, `enabled` unchanged). */
export async function takeOverAutomation<R>(client: TakeOverClient, ws: string, db: string, id: string): Promise<R> {
  const { data, error } = await client.POST(TAKE_OVER_PATH, { params: { path: { ws, db, id } } });
  if (error) throw error;
  return data as R;
}

/**
 * The cached rule list with the taken-over rule swapped for the API's answer, so the flag clears at once rather than after the
 * refetch. The list is invalidated as well; this only closes the gap until the refetch lands.
 */
export function withTakenOver<R extends { id: string }>(rules: R[] | undefined, saved: R): R[] | undefined {
  return rules?.map((r) => (r.id === saved.id ? { ...r, ...saved } : r));
}

/**
 * The flag line, and the Take over button beside it for the people `canTakeOver` lets through. Draws nothing when the rule does not
 * need a new owner. AC4: taking over does not turn a switched-off rule back on, so a disabled rule says so up front.
 */
export function OwnerFlag({
  rule,
  allowed,
  busy = false,
  error,
  onTakeOver,
}: {
  rule: OwnerFlagRule;
  allowed: boolean;
  busy?: boolean;
  error?: string | null;
  onTakeOver: () => void;
}) {
  if (!rule.needsNewOwner) return null;
  return (
    <div className="mt-1 flex flex-col gap-1" data-testid="owner-flag">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-label text-warning-text">
          <span className="font-medium">Needs a new owner.</span> {ownerFlagSentence(rule.needsNewOwnerReason)}
          {allowed && !rule.enabled && ' Taking it over leaves it off; turn it back on when you are ready.'}
        </p>
        {allowed && (
          <Button variant="secondary" size="sm" onClick={onTakeOver} disabled={busy} data-testid="owner-flag-take-over">
            {busy ? 'Taking over…' : 'Take over'}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-label text-error">
          {error}
        </p>
      )}
    </div>
  );
}
