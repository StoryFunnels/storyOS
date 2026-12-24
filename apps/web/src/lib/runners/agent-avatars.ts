import { useMemo } from 'react';
import { useAgents } from './queries';
import type { AgentAvatarValue } from './personality';

/**
 * Ticket #1544 - every agent's own picture by id, from the agents list that is already read (and cached) for the sidebar and the
 * agents page, so a surface that names an agent (a mention, an approval, a comment, a Usage row) draws its raven with NO request of its
 * own and none per row. Empty until the list arrives, and for a viewer who may not read the Agents database: then `avatarOf` is null and
 * the general agent mark is drawn, never a broken one.
 */
export function useAgentAvatars(ws: string): ReadonlyMap<string, AgentAvatarValue> {
  const { agents } = useAgents(ws, ws !== '');
  return useMemo(() => {
    const m = new Map<string, AgentAvatarValue>();
    for (const a of agents) if (a.avatar) m.set(a.id, a.avatar);
    return m;
  }, [agents]);
}

/** The picture the data itself brought, else the one in the agents list, else null. */
export function pickAvatar(own: AgentAvatarValue | null | undefined, byId: ReadonlyMap<string, AgentAvatarValue>, id: string | null | undefined): AgentAvatarValue | null {
  return own ?? (id ? (byId.get(id) ?? null) : null);
}
