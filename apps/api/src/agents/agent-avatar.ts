import { and, eq, inArray, isNull } from 'drizzle-orm';
import { AGENT_AVATAR_KEYS, type AgentAvatar } from '@storyos/schemas';
import type { Db } from '../db/client';
import { agentPersonalities, databases } from '../db/schema';
import { memoizeForRequest } from '../access/request-memo';
import type { AccessService } from '../access/access.service';
import type { Membership } from '../workspaces/workspace-access.guard';

/**
 * ticket #1525 - the ONE place an agent's avatar is read for every response that names an agent (the wake queue, a comment's author, an
 * approval, a relation chip that points at an agent, the Agents database's own records).
 *
 * Two rules, both enforced here so no surface has to remember them:
 *
 *  1. ONE QUERY PER LIST. `loadAgentAvatars` takes every agent id a response names and reads them in a single statement
 *     (`agent_id IN (...)`), never one per row. A surface collects the ids first, then calls it once.
 *  2. WHO MAY SEE IT. An avatar is part of the agent, so the person who cannot read the Agents database does not get it, whatever else the
 *     surface shows about the agent. `avatarsForViewer` applies that door (the same one the personality read uses); a surface whose own
 *     visibility rule is already stricter (a relation chip, which exists only for a viewer who may read the agent) uses `loadAgentAvatars`
 *     directly.
 *
 * The shape is the one the personality read returns: null | {kind:'builtin', key} | {kind:'upload', file_id, url}. An upload's `url` is the
 * same safe file route (`/api/v1/files/{id}`: nosniff, sandbox CSP) the personality read serves.
 */

/** The stored jsonb (`{kind:'builtin', key}` | `{kind:'upload', file_id}`) as the API shows it. Anything unrecognised reads as no avatar, never a guess. */
export function presentAvatar(raw: unknown): AgentAvatar | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as { kind?: unknown; key?: unknown; file_id?: unknown };
  if (a.kind === 'builtin' && typeof a.key === 'string' && (AGENT_AVATAR_KEYS as readonly string[]).includes(a.key)) return { kind: 'builtin', key: a.key as (typeof AGENT_AVATAR_KEYS)[number] };
  if (a.kind === 'upload' && typeof a.file_id === 'string' && a.file_id) return { kind: 'upload', file_id: a.file_id, url: `/api/v1/files/${a.file_id}` };
  return null;
}

/** Every agent id asked for, each with its avatar or null. ONE statement however many ids (none at all: no statement). */
export async function loadAgentAvatars(db: Db, workspaceId: string, agentIds: Iterable<string>): Promise<Map<string, AgentAvatar | null>> {
  const ids = [...new Set(agentIds)].filter(Boolean);
  const out = new Map<string, AgentAvatar | null>(ids.map((id) => [id, null]));
  if (ids.length === 0) return out;
  const rows = await db.select({ agentId: agentPersonalities.agentId, avatar: agentPersonalities.avatar }).from(agentPersonalities).where(and(eq(agentPersonalities.workspaceId, workspaceId), inArray(agentPersonalities.agentId, ids)));
  for (const r of rows) out.set(r.agentId, presentAvatar(r.avatar));
  return out;
}

/** The workspace's Agents database (identified by the `is_system` flag and its system key, never its name), or null. Memoised for the request. */
export function agentsDatabaseOf(db: Db, workspaceId: string): Promise<{ id: string; spaceId: string } | null> {
  return memoizeForRequest(`agents-db:${workspaceId}`, async () => {
    const row = await db.query.databases.findFirst({
      where: and(eq(databases.workspaceId, workspaceId), eq(databases.isSystem, true), eq(databases.systemKey, 'agents'), isNull(databases.deletedAt)),
      columns: { id: true, spaceId: true },
    });
    return row ?? null;
  });
}

/** Can this viewer read the Agents database at all (the door the personality read, the wake queue and the agent's own page all use)? */
export function mayReadAgents(db: Db, access: AccessService, membership: Membership): Promise<boolean> {
  return memoizeForRequest(`agents-readable:${membership.workspaceId}:${membership.userId}`, async () => {
    const agentsDb = await agentsDatabaseOf(db, membership.workspaceId);
    return Boolean(agentsDb && (await access.effectiveForDatabase(membership, agentsDb)) !== null);
  });
}

/**
 * The avatars of `agentIds` as THIS viewer may see them: all null when there is no viewer (an internal read) or the viewer cannot read the
 * Agents database, so a surface that names an agent to someone who cannot see it still says nothing more about it than it did before. At most
 * one statement for the avatars (plus the memoised door).
 */
export async function avatarsForViewer(db: Db, access: AccessService, membership: Membership | undefined, agentIds: Iterable<string>): Promise<Map<string, AgentAvatar | null>> {
  const ids = [...new Set(agentIds)].filter(Boolean);
  if (!membership || ids.length === 0 || !(await mayReadAgents(db, access, membership))) return new Map(ids.map((id) => [id, null]));
  return loadAgentAvatars(db, membership.workspaceId, ids);
}
